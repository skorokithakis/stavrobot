"""HTTP server that accepts Python code and executes it via uv run."""

import base64
import http.server
import json
import os
import pwd
import shutil
import signal
import stat as stat_module
import subprocess
import sys
import tempfile
import tomllib
from http import HTTPStatus


PORT = 3003
TIMEOUT_SECONDS = 30
SIGKILL_GRACE_SECONDS = 5
KILLED_PROCESS_WAIT_SECONDS = 3
CONFIG_PATH = "/root/config/config.toml"
MAX_FILE_TRANSFER_BYTES = 25 * 1024 * 1024  # 25 MB
RUN_TEMP_DIR_PREFIX = "python-runner-run-"
INPUT_DIR_NAME = "input"
OUTPUT_DIR_NAME = "output"
SCRIPT_NAME = "script.py"


def load_config() -> str:
    """Read config.toml and return the password.

    Raises SystemExit if the password is missing, since the server must not
    start without authentication configured.
    """
    with open(CONFIG_PATH, "rb") as config_file:
        config = tomllib.load(config_file)

    password = config.get("password")
    if not password:
        print("[python-runner] Fatal: 'password' is missing from config.toml", file=sys.stderr)
        raise SystemExit(1)

    return password


PASSWORD = load_config()


def check_auth(auth_header: str | None) -> bool:
    """Return True if the Authorization header contains the correct Basic Auth password."""
    if not auth_header:
        return False
    if not auth_header.startswith("Basic "):
        return False
    try:
        decoded = base64.b64decode(auth_header[len("Basic "):]).decode()
    except Exception:
        return False
    # The format is ":password" (empty username).
    _, _, provided_password = decoded.partition(":")
    return provided_password == PASSWORD


def get_pythonrunner_ids() -> tuple[int, int]:
    """Return the uid and gid of the pythonrunner system user."""
    entry = pwd.getpwnam("pythonrunner")
    return entry.pw_uid, entry.pw_gid


def build_script_content(code: str, dependencies: list[str]) -> str:
    """Prepend a PEP 723 inline script metadata block if dependencies are given."""
    if not dependencies:
        return code
    dep_list = ", ".join(f'"{dep}"' for dep in dependencies)
    metadata = f"# /// script\n# dependencies = [{dep_list}]\n# ///\n"
    return metadata + code


def create_run_temp_dir(uid: int, gid: int) -> str:
    """Create a fresh run directory with input/ and output/ subdirectories.

    The parent is root-owned with mode 0711: the pythonrunner user can traverse
    into the subdirectories but cannot create, rename or remove entries in the
    parent, so it cannot swap a subdirectory for a symlink that root would later
    follow. Every run gets its own random directory, so a process left behind by
    an earlier run finds no path it could have prepared in advance.
    """
    run_dir = tempfile.mkdtemp(prefix=RUN_TEMP_DIR_PREFIX)
    try:
        os.chmod(run_dir, 0o711)
        input_dir = os.path.join(run_dir, INPUT_DIR_NAME)
        output_dir = os.path.join(run_dir, OUTPUT_DIR_NAME)
        os.mkdir(input_dir, 0o700)
        # mkdir's mode is filtered by the umask, so set it explicitly.
        os.chmod(input_dir, 0o700)
        os.mkdir(output_dir, 0o700)
        os.chmod(output_dir, 0o700)
        os.chown(output_dir, uid, gid)
    except BaseException:
        shutil.rmtree(run_dir, ignore_errors=True)
        raise
    return run_dir


def write_input_file(input_dir: str, filename: str, data: bytes, uid: int, gid: int) -> None:
    """Write one input file as root, then hand its ownership to the pythonrunner user."""
    file_path = os.path.join(input_dir, filename)
    # O_EXCL and O_NOFOLLOW make the kernel refuse to follow a symlink or to open
    # anything that already exists, so root writes only to a file it has just
    # created. A plain open() would follow a symlink and let root overwrite or,
    # with the chown below, take ownership of an arbitrary root-owned file.
    descriptor = os.open(
        file_path,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o644,
    )
    with os.fdopen(descriptor, "wb") as input_file:
        input_file.write(data)
        # fchown acts on the already open file, so it cannot be redirected to
        # another path between the write and the ownership change.
        os.fchown(input_file.fileno(), uid, gid)
        os.fchmod(input_file.fileno(), 0o644)


def hand_off_input_dir(input_dir: str, uid: int, gid: int) -> None:
    """Give the input directory and everything in it to the pythonrunner user.

    This runs after all input files are written. Until then the directory is
    root-owned with mode 0700, so no other user can create entries in it.
    """
    for name in os.listdir(input_dir):
        # lchown does not follow symlinks, unlike chown.
        os.lchown(os.path.join(input_dir, name), uid, gid)
    os.chown(input_dir, uid, gid)


def collect_output_files(output_dir: str) -> tuple[list[dict[str, str]], str]:
    """Scan the run's output/ directory for regular files and base64-encode them.

    Returns a tuple of (files list, warning message). The warning is non-empty
    only when the total size exceeds the limit, in which case files is empty.
    """
    entries = os.listdir(output_dir)

    # Open with O_NOFOLLOW so the kernel refuses to follow symlinks atomically.
    # This prevents a TOCTOU race where a background process left behind by the
    # script could swap a regular file for a symlink between a check and the open.
    # Without this, the root process would follow the symlink and read arbitrary files.
    # O_NONBLOCK stops the open itself from blocking: opening a named pipe for
    # reading normally waits for a writer, and a leftover process could open the
    # pipe for writing to keep the root thread waiting forever.
    safe_files: list[tuple[str, int]] = []
    for name in entries:
        file_path = os.path.join(output_dir, name)
        try:
            fd = os.open(file_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            continue
        stat = os.fstat(fd)
        if not stat_module.S_ISREG(stat.st_mode):
            os.close(fd)
            continue
        safe_files.append((file_path, fd))

    # The size limit is enforced on the bytes actually read, not on the sizes
    # reported before reading: a process left behind by the script shares the
    # pythonrunner user and can grow a file after it has been checked. Each read
    # stops one byte past what is still allowed, which is enough to tell that the
    # limit was crossed without reading an unbounded amount.
    result = []
    remaining = MAX_FILE_TRANSFER_BYTES
    for index, (file_path, fd) in enumerate(safe_files):
        with os.fdopen(fd, "rb") as file_handle:
            data = file_handle.read(remaining + 1)
        if len(data) > remaining:
            for _, unclosed_fd in safe_files[index + 1 :]:
                os.close(unclosed_fd)
            warning = "Output files exceed the 25 MB limit and were not returned."
            print(f"[python-runner] {warning}", file=sys.stderr)
            return [], warning
        remaining -= len(data)
        encoded = base64.b64encode(data).decode()
        result.append({"filename": os.path.basename(file_path), "data": encoded})

    return result, ""


def collect_output_after_kill(process: subprocess.Popen[bytes]) -> tuple[bytes, bytes]:
    """Return the output of a SIGKILLed process group without waiting indefinitely.

    A descendant that called setsid is not in the group, so the SIGKILL did not
    reach it, and it may keep the stdout or stderr pipe open. Reading until end
    of file would then never finish and the request thread would never release
    the run directory. After a short wait the pipes are closed instead, and
    whatever was read until then is returned.
    """
    try:
        return process.communicate(timeout=KILLED_PROCESS_WAIT_SECONDS)
    except subprocess.TimeoutExpired as expired:
        print(
            "[python-runner] A process outside the killed group still holds the output pipes, "
            "returning the output collected so far",
            file=sys.stderr,
        )
        # The exception carries what was read before the wait ran out.
        stdout_bytes = expired.stdout or b""
        stderr_bytes = expired.stderr or b""
        process.stdout.close()
        process.stderr.close()
        return stdout_bytes, stderr_bytes


def signal_process_group(process: subprocess.Popen[bytes], signal_number: int) -> None:
    """Send a signal to every process in the run's process group.

    ProcessLookupError means no process is left in the group, which is the normal
    case once the script and anything it spawned have exited. A process that calls
    setsid leaves the group and is not reached.
    """
    try:
        os.killpg(process.pid, signal_number)
    except ProcessLookupError:
        pass


def run_script(
    code: str,
    dependencies: list[str],
    files: list[dict[str, str]],
) -> tuple[str, list[dict[str, str]]]:
    """Execute code via uv run in a fresh run directory and return its output and output files."""
    try:
        uid, gid = get_pythonrunner_ids()
    except KeyError:
        return "Failed to spawn process: pythonrunner user not found.", []

    run_dir = create_run_temp_dir(uid, gid)
    input_dir = os.path.join(run_dir, INPUT_DIR_NAME)
    output_dir = os.path.join(run_dir, OUTPUT_DIR_NAME)
    script_path = os.path.join(run_dir, SCRIPT_NAME)

    try:
        for file_entry in files:
            data = base64.b64decode(file_entry["data"])
            write_input_file(input_dir, file_entry["filename"], data, uid, gid)
        hand_off_input_dir(input_dir, uid, gid)

        with open(script_path, "x") as script_file:
            script_file.write(build_script_content(code, dependencies))
        # The script must be readable by the pythonrunner user.
        os.chmod(script_path, 0o644)

        print(
            f"[python-runner] Spawning uv run in {run_dir} as uid={uid} gid={gid}",
            file=sys.stderr,
        )

        env = {
            "PATH": os.environ.get("PATH", ""),
            "UV_CACHE_DIR": "/tmp/uv-cache",
            "UV_PYTHON_INSTALL_DIR": "/opt/uv/python",
            "SSL_CERT_FILE": "/etc/ssl/certs/ca-certificates.crt",
            "REQUESTS_CA_BUNDLE": "/etc/ssl/certs/ca-certificates.crt",
        }

        try:
            process = subprocess.Popen(
                ["uv", "run", script_path],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                cwd=run_dir,
                env=env,
                user=uid,
                group=gid,
                extra_groups=[],
                # The script becomes the leader of its own process group, so
                # background processes it spawns share that group and can be
                # killed together with it.
                start_new_session=True,
            )
        except (OSError, subprocess.SubprocessError) as error:
            print(f"[python-runner] Failed to spawn process: {error}", file=sys.stderr)
            return f"Failed to spawn process: {error}", []

        timed_out = False
        try:
            try:
                stdout_bytes, stderr_bytes = process.communicate(timeout=TIMEOUT_SECONDS)
            except subprocess.TimeoutExpired:
                timed_out = True
                signal_process_group(process, signal.SIGTERM)
                try:
                    stdout_bytes, stderr_bytes = process.communicate(timeout=SIGKILL_GRACE_SECONDS)
                except subprocess.TimeoutExpired:
                    signal_process_group(process, signal.SIGKILL)
                    stdout_bytes, stderr_bytes = collect_output_after_kill(process)
        finally:
            # Anything the script left behind must not outlive the run, whether it
            # succeeded, failed or timed out. The earlier group signals do not
            # guarantee that: a process may ignore SIGTERM, and the kill above runs
            # only when the script itself was still alive at the end of the grace
            # period.
            signal_process_group(process, signal.SIGKILL)

        stdout = stdout_bytes.decode(errors="replace")
        stderr = stderr_bytes.decode(errors="replace")
        exit_code = process.returncode

        output = stdout
        if stderr:
            output += ("\n" if output else "") + f"stderr:\n{stderr}"

        if timed_out:
            timeout_message = f"Process timed out after {TIMEOUT_SECONDS} seconds."
            output += ("\n" if output else "") + timeout_message
            print(
                f"[python-runner] Script timed out, partial output length={len(output)}",
                file=sys.stderr,
            )
            return output if output else timeout_message, []

        output_files, size_warning = collect_output_files(output_dir)
        if size_warning:
            output += ("\n" if output else "") + size_warning

        if exit_code != 0:
            exit_message = f"Exit code: {exit_code}."
            output += ("\n" if output else "") + exit_message
            print(
                f"[python-runner] Script failed with exit code {exit_code}, output length={len(output)}",
                file=sys.stderr,
            )
            return output if output else f"Script exited with code {exit_code} and produced no output.", output_files

        if not output and not output_files:
            print("[python-runner] Script succeeded with no output", file=sys.stderr)
            return "Script produced no output.", []

        print(
            f"[python-runner] Script succeeded, output length={len(output)}, output files={len(output_files)}",
            file=sys.stderr,
        )
        return output, output_files

    finally:
        shutil.rmtree(run_dir, ignore_errors=True)


class RequestHandler(http.server.BaseHTTPRequestHandler):
    """HTTP request handler for the python-runner server."""

    def log_message(self, format: str, *args: object) -> None:
        """Override to use the project log prefix."""
        print(f"[python-runner] {format % args}", file=sys.stderr)

    def do_POST(self) -> None:
        """Handle POST /run requests."""
        if not check_auth(self.headers.get("Authorization")):
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "unauthorized"})
            return

        if self.path != "/run":
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})
            return

        try:
            content_length = int(self.headers.get("Content-Length", 0))
        except ValueError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid Content-Length"})
            return
        body = self.rfile.read(content_length)

        try:
            payload = json.loads(body)
        except json.JSONDecodeError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid JSON"})
            return

        if not isinstance(payload, dict) or "code" not in payload:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "missing required field: code"})
            return

        code = payload["code"]
        if not isinstance(code, str):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "field 'code' must be a string"})
            return

        raw_dependencies = payload.get("dependencies") or []
        if not isinstance(raw_dependencies, list):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "field 'dependencies' must be a list"})
            return
        if not all(isinstance(dep, str) for dep in raw_dependencies):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "every element of 'dependencies' must be a string"})
            return
        dependencies: list[str] = raw_dependencies

        raw_files = payload.get("files") or []
        if not isinstance(raw_files, list):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "field 'files' must be a list"})
            return

        files: list[dict[str, str]] = []
        # Input files are created with O_EXCL, so two files with the same
        # basename would otherwise fail the whole run instead of the last one
        # silently winning.
        filenames: set[str] = set()
        total_decoded_size = 0
        for index, file_entry in enumerate(raw_files):
            if not isinstance(file_entry, dict):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": f"files[{index}] must be an object"})
                return
            if "filename" not in file_entry or "data" not in file_entry:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": f"files[{index}] must have 'filename' and 'data' fields"},
                )
                return
            filename = file_entry["filename"]
            if not isinstance(filename, str) or not isinstance(file_entry["data"], str):
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": f"files[{index}]: 'filename' and 'data' must be strings"},
                )
                return
            # Reject filenames with path separators or that reduce to empty after basename.
            safe_name = os.path.basename(filename)
            if not safe_name:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": f"files[{index}]: unsafe or empty filename"},
                )
                return
            try:
                decoded_data = base64.b64decode(file_entry["data"])
            except Exception:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": f"files[{index}]: 'data' is not valid base64"},
                )
                return
            if safe_name in filenames:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": f"files[{index}]: duplicate filename {safe_name}"},
                )
                return
            filenames.add(safe_name)
            total_decoded_size += len(decoded_data)
            if total_decoded_size > MAX_FILE_TRANSFER_BYTES:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": "total size of input files exceeds the 25 MB limit"},
                )
                return
            files.append({"filename": safe_name, "data": file_entry["data"]})

        print(
            f"[python-runner] POST /run: code length={len(code)}, dependencies={len(dependencies)}, input files={len(files)}",
            file=sys.stderr,
        )

        output, output_files = run_script(code, dependencies, files)
        self._send_json(HTTPStatus.OK, {"output": output, "files": output_files})

    def do_GET(self) -> None:
        """Return 404 for all GET requests."""
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def do_PUT(self) -> None:
        """Return 404 for all PUT requests."""
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def do_DELETE(self) -> None:
        """Return 404 for all DELETE requests."""
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def do_PATCH(self) -> None:
        """Return 404 for all PATCH requests."""
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def do_OPTIONS(self) -> None:
        """Return 404 for all OPTIONS requests."""
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def do_HEAD(self) -> None:
        """Return 404 for all HEAD requests."""
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def do_TRACE(self) -> None:
        """Return 404 for all TRACE requests."""
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def do_CONNECT(self) -> None:
        """Return 404 for all CONNECT requests."""
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def _send_json(self, status: HTTPStatus, data: dict[str, object]) -> None:
        """Send a JSON response with the given status code and data."""
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main() -> None:
    """Start the HTTP server on PORT."""
    server = http.server.ThreadingHTTPServer(("", PORT), RequestHandler)
    print(f"[python-runner] Listening on port {PORT}", file=sys.stderr)
    server.serve_forever()


if __name__ == "__main__":
    main()
