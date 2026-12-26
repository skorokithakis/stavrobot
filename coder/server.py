"""HTTP server that receives coding task requests and spawns claude -p as a subprocess."""

import base64
import errno
import hmac
import http.client
import http.server
import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import time
import tomllib
import urllib.error
import urllib.request
from threading import Thread
from http import HTTPStatus


APP_CHAT_URL = "http://app:3000/chat"
CONFIG_PATH = "/root/config/config.toml"
SYSTEM_PROMPT_PATH = "/app/system-prompt.txt"
PLUGINS_DIR = "/plugins/"
TASK_TIMEOUT_SECONDS = 600
MAX_USERNAME_LENGTH = 32
CODER_UID = 9999
CODER_GID = 9999
CODER_USERNAME = "coder"
CODER_HOME = "/home/coder"
CODER_BIN_DIR = "/home/coder/.local/bin"
CODER_CREDENTIALS_PATH = "/home/coder/.claude/.credentials.json"
CLAUDE_UPDATE_INTERVAL_SECONDS = 24 * 60 * 60
CLAUDE_UPDATE_TIMEOUT_SECONDS = 600
PLUGIN_NAME_RE = re.compile(r"^[a-z0-9-]+$")
# O_NOFOLLOW makes opening a symlink fail with ELOOP, so an entry is never
# followed outside the directory whose descriptor it is opened relative to.
DIRECTORY_OPEN_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
# Claude credentials are a small JSON object, so anything much larger is not a
# credentials refresh.
MAX_CREDENTIALS_BYTES = 1_000_000

# Delays before each retry of post_result, in seconds. The initial attempt is
# immediate and each entry here is one additional retry, so the whole array is
# consumed. The app may be briefly unreachable during a restart and there is no
# persistent outbox, so without these retries a coding task result would be
# silently lost forever.
CALLBACK_RETRY_DELAYS_SECONDS = [5, 15, 30, 60, 120]


def read_config() -> dict[str, object]:
    """Read and parse config.toml."""
    with open(CONFIG_PATH, "rb") as f:
        try:
            return tomllib.load(f)
        except ValueError:
            # The parser's message can quote the file, and task errors reach the
            # LLM agent, which must not see config values.
            raise ValueError("config.toml is not valid TOML.") from None


def load_password() -> str:
    """Return the password from config.toml.

    Raises SystemExit if the password is missing, since the server must not
    start without authentication configured.
    """
    password = read_config().get("password")
    if not password:
        print("[stavrobot-coder] Fatal: 'password' is missing from config.toml")
        raise SystemExit(1)
    return password


def load_coder_settings() -> tuple[str, str | None, str | None, str | None]:
    """Read the [coder] section and return (model, api_key, base_url, oauth_token).

    Raises ValueError if the section is invalid. The messages reach the LLM
    agent, so they never include config values.
    """
    coder_section = read_config().get("coder", {})
    if not isinstance(coder_section, dict):
        raise ValueError("Config 'coder' must be a [coder] section.")
    if "model" not in coder_section:
        raise ValueError("Config [coder] section must specify model.")
    for key in ("model", "apiKey", "baseUrl", "oauthToken"):
        if not isinstance(coder_section.get(key, ""), str):
            raise ValueError(f"Config [coder] {key} must be a string.")

    model: str = coder_section["model"]
    api_key: str | None = coder_section.get("apiKey") or None
    base_url: str | None = coder_section.get("baseUrl") or None
    if (api_key is None) != (base_url is None):
        raise ValueError("Config [coder] must set both apiKey and baseUrl, or neither.")
    if base_url is not None and base_url.endswith("/v1"):
        base_url = base_url[:-3]

    oauth_token: str | None = coder_section.get("oauthToken") or None
    if oauth_token is not None and api_key is not None:
        raise ValueError("Config [coder] must set either oauthToken or apiKey/baseUrl, not both.")

    return model, api_key, base_url, oauth_token


PASSWORD = load_password()


def ensure_plugin_user(plugin_name: str, uid: int, gid: int) -> None:
    """Create a system user matching the plugin-runner's user for this plugin.

    The plugin directory is owned by a user created in the plugin-runner container.
    This container needs a matching passwd entry so subprocess.run(user=uid) works
    correctly and the claude CLI can resolve the running user.
    """
    username = f"plug_{plugin_name.replace('-', '_')}"[:MAX_USERNAME_LENGTH]
    try:
        group_result = subprocess.run(
            ["groupadd", "--system", "--gid", str(gid), username],
            capture_output=True, check=False,
        )
        # Exit code 9 means the group already exists, which is fine.
        if group_result.returncode not in (0, 9):
            print(f"[stavrobot-coder] Warning: groupadd exited with code {group_result.returncode} for {username}: {group_result.stderr.decode(errors='replace').strip()}")

        user_result = subprocess.run(
            ["useradd", "--system", "--no-create-home", "--uid", str(uid), "--gid", str(gid), username],
            capture_output=True, check=False,
        )
        # Exit code 9 means the user already exists, which is fine.
        if user_result.returncode not in (0, 9):
            print(f"[stavrobot-coder] Warning: useradd exited with code {user_result.returncode} for {username}: {user_result.stderr.decode(errors='replace').strip()}")
    except FileNotFoundError:
        print(f"[stavrobot-coder] Warning: useradd/groupadd not available, skipping user creation for {username}")


def open_claude_dir(plugin_dir_fd: int, create: bool) -> int | None:
    """Open the plugin's .claude directory without following symlinks, relative to the plugin directory descriptor.

    With create, a missing entry is created and a non-directory one (a symlink to a
    directory is rejected by O_NOFOLLOW, so it counts as non-directory) is replaced
    by a fresh directory. Without create, a missing or non-directory entry yields
    None: the plugin user may have removed or replaced it, and there is nothing to
    copy back from.
    """
    try:
        claude_dir_fd = os.open(".claude", DIRECTORY_OPEN_FLAGS, dir_fd=plugin_dir_fd)
    except OSError as error:
        if error.errno not in (errno.ENOENT, errno.ELOOP, errno.ENOTDIR):
            raise
        # The except clause unbinds its name once the block ends, so the reason is
        # kept in a name of its own.
        failure = error.errno
    else:
        return claude_dir_fd
    if not create:
        print("[stavrobot-coder] Warning: the plugin's .claude is missing or not a directory; keeping the existing credentials")
        return None
    if failure != errno.ENOENT:
        os.unlink(".claude", dir_fd=plugin_dir_fd)
    os.mkdir(".claude", mode=0o700, dir_fd=plugin_dir_fd)
    return os.open(".claude", DIRECTORY_OPEN_FLAGS, dir_fd=plugin_dir_fd)


def setup_plugin_credentials(plugin_dir: str, uid: int, gid: int) -> None:
    """Copy claude credentials into the plugin directory so claude can run as the plugin user.

    The plugin user owns the plugin directory and can swap an entry for a symlink
    between a path-based check and the operation that follows it, so every step
    below the plugin directory is resolved relative to an open descriptor with
    O_NOFOLLOW instead of by path.
    """
    plugin_dir_fd = os.open(plugin_dir, DIRECTORY_OPEN_FLAGS)
    try:
        claude_dir_fd = open_claude_dir(plugin_dir_fd, create=True)
        try:
            os.fchown(claude_dir_fd, uid, gid)
            os.fchmod(claude_dir_fd, 0o700)
            with open(CODER_CREDENTIALS_PATH, "rb") as source:
                try:
                    os.unlink(".credentials.json", dir_fd=claude_dir_fd)
                except FileNotFoundError:
                    pass
                credentials_fd = os.open(
                    ".credentials.json",
                    os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                    mode=0o600,
                    dir_fd=claude_dir_fd,
                )
                with open(credentials_fd, "wb") as target:
                    shutil.copyfileobj(source, target)
                    os.fchown(credentials_fd, uid, gid)
        finally:
            os.close(claude_dir_fd)
    finally:
        os.close(plugin_dir_fd)


def read_plugin_credentials(claude_dir_fd: int) -> bytes | None:
    """Return the plugin's .credentials.json content, or None when it must not be copied back.

    The task ran untrusted code as the plugin user, so the entry may be a symlink,
    a hard link or a non-file planted to make this root process read something that
    is not credentials, or a file that claude did not write. Only a regular file
    with a single link, a small size and valid JSON content is returned; the caller
    keeps the old credentials for anything else.
    """

    def warn(reason: str) -> None:
        print(f"[stavrobot-coder] Warning: the plugin's .credentials.json is {reason}; keeping the existing credentials")

    try:
        credentials_fd = os.open(
            ".credentials.json",
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
            dir_fd=claude_dir_fd,
        )
    except OSError as error:
        # Any failure to open is a rejection rather than an error, since the
        # plugin user can put any kind of entry here (a symlink gives ELOOP, a
        # Unix socket gives ENXIO) and none of them is something to copy back.
        warn(f"missing or could not be opened as a regular file ({error.strerror})")
        return None
    try:
        info = os.fstat(credentials_fd)
        if not stat.S_ISREG(info.st_mode):
            warn("not a regular file")
            return None
        if info.st_nlink != 1:
            warn(f"hard-linked ({info.st_nlink} links)")
            return None
        if info.st_size >= MAX_CREDENTIALS_BYTES:
            warn(f"too large ({info.st_size} bytes)")
            return None
        # Read one byte more than the limit, because the plugin user may still be
        # writing to the file after the size was checked.
        content = b""
        while len(content) <= MAX_CREDENTIALS_BYTES:
            chunk = os.read(credentials_fd, MAX_CREDENTIALS_BYTES + 1 - len(content))
            if not chunk:
                break
            content += chunk
    finally:
        os.close(credentials_fd)
    if len(content) > MAX_CREDENTIALS_BYTES:
        warn("too large")
        return None
    try:
        json.loads(content)
    except (ValueError, RecursionError):
        warn("not valid JSON")
        return None
    return content


def replace_coder_credentials(content: bytes) -> None:
    """Atomically replace the coder's credentials file with content.

    The replacement keeps the ownership and mode of the file it replaces, since
    os.replace would otherwise leave a root-owned 0600 file where the user may have
    had a readable one. When there is no file to keep them from, the coder user
    gets a 0600 file, as that is the account the credentials belong to.
    """
    temp_fd, temp_path = tempfile.mkstemp(prefix=".credentials.", dir=os.path.dirname(CODER_CREDENTIALS_PATH))
    try:
        try:
            old_info = os.stat(CODER_CREDENTIALS_PATH)
        except FileNotFoundError:
            old_info = None
        with open(temp_fd, "wb") as target:
            target.write(content)
            if old_info is None:
                os.fchown(temp_fd, CODER_UID, CODER_GID)
                os.fchmod(temp_fd, 0o600)
            else:
                os.fchown(temp_fd, old_info.st_uid, old_info.st_gid)
                os.fchmod(temp_fd, stat.S_IMODE(old_info.st_mode))
        os.replace(temp_path, CODER_CREDENTIALS_PATH)
    except BaseException:
        os.unlink(temp_path)
        raise


def teardown_plugin_credentials(plugin_dir: str) -> None:
    """Copy refreshed credentials back to the coder home and clean up the plugin copy."""
    plugin_dir_fd = os.open(plugin_dir, DIRECTORY_OPEN_FLAGS)
    try:
        claude_dir_fd = open_claude_dir(plugin_dir_fd, create=False)
        if claude_dir_fd is not None:
            try:
                content = read_plugin_credentials(claude_dir_fd)
            finally:
                os.close(claude_dir_fd)
            if content is not None:
                replace_coder_credentials(content)
    finally:
        shutil.rmtree(".claude", dir_fd=plugin_dir_fd, ignore_errors=True)
        os.close(plugin_dir_fd)


def make_auth_header() -> str:
    """Return the Basic Auth header value for outbound requests to the app.

    The format is Basic Auth with an empty username: base64(":password").
    """
    token = base64.b64encode(f":{PASSWORD}".encode()).decode()
    return f"Basic {token}"


def post_result(message: str) -> None:
    """Post the coding task result back to the main app's internal /chat endpoint.

    Retries on network errors, non-2xx responses, truncated bodies and error
    bodies with growing backoff. The app sends 200 before the turn ends when the
    turn is slow, so only the complete body tells whether the result was
    processed. The caller (run_coding_task) runs in a daemon thread and its
    outer except would swallow any error that escaped here, so retries must live
    inside this function for the result to actually be delivered.
    """
    body = json.dumps({
        "message": message,
        "source": "coder",
        "sender": "coder-agent",
    }).encode()

    headers = {
        "Content-Type": "application/json",
        "Authorization": make_auth_header(),
    }

    attempt = 0
    while True:
        attempt += 1
        request = urllib.request.Request(
            APP_CHAT_URL,
            data=body,
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(request) as response:
                status = response.status
                result = json.loads(response.read())
            if "error" not in result:
                print(f"[stavrobot-coder] Result posted (attempt {attempt}), HTTP {status}")
                return
            print(f"[stavrobot-coder] Result got an error body on attempt {attempt}: {result['error']}")
        except urllib.error.HTTPError as error:
            print(f"[stavrobot-coder] Result got HTTP {error.code} on attempt {attempt}: {error.reason}")
        except urllib.error.URLError as error:
            print(f"[stavrobot-coder] Result post failed on attempt {attempt}: {error.reason}")
        # urllib wraps only errors from sending the request in URLError. A body
        # cut short raises IncompleteRead or fails to parse, and a reset while
        # reading raises a plain OSError.
        except (http.client.HTTPException, OSError, json.JSONDecodeError) as error:
            print(f"[stavrobot-coder] Result post failed on attempt {attempt}: {error!r}")

        delay_index = attempt - 1
        if delay_index >= len(CALLBACK_RETRY_DELAYS_SECONDS):
            print(f"[stavrobot-coder] Giving up on result post after {attempt} attempts")
            return
        delay = CALLBACK_RETRY_DELAYS_SECONDS[delay_index]
        print(f"[stavrobot-coder] Retrying result post in {delay}s")
        time.sleep(delay)


def run_coding_task(task_id: str, message: str, plugin: str) -> None:
    """Run claude -p in a subprocess and post the result back to the app."""
    if not PLUGIN_NAME_RE.match(plugin):
        raise ValueError(f"Invalid plugin name: {plugin!r}")

    print(f"[stavrobot-coder] Starting coding task {task_id} for plugin {plugin!r}")

    cwd = os.path.join(PLUGINS_DIR, plugin)

    credentials_set_up = False
    result_text = ""

    try:
        model, api_key, base_url, oauth_token = load_coder_settings()
        use_api_key_auth = api_key is not None and base_url is not None

        stat = os.stat(cwd)
        uid = stat.st_uid
        gid = stat.st_gid

        # The plugin directory is owned by a system user created in the plugin-runner
        # container. Create a matching user in this container so the claude subprocess
        # has a valid passwd entry.
        ensure_plugin_user(plugin, uid, gid)

        if use_api_key_auth:
            print(f"[stavrobot-coder] Using API key auth for task {task_id}")
        elif oauth_token is not None:
            print(f"[stavrobot-coder] Using OAuth token auth for task {task_id}")
        else:
            # Copy credentials into the plugin directory so claude can authenticate when
            # running as the plugin user. HOME is set to the plugin directory so claude
            # finds .claude/.credentials there.
            setup_plugin_credentials(cwd, uid, gid)
            credentials_set_up = True

        # Ensure the per-plugin cache directory exists and is owned by the plugin user.
        cache_dir = f"/cache/{plugin}/uv"
        os.makedirs(cache_dir, exist_ok=True)
        # The -h flag makes chown change ownership of symlinks themselves rather than
        # following them, preventing a plugin from using a symlink in its cache directory
        # to cause root to chown an arbitrary file.
        subprocess.run(["chown", "-R", "-h", f"{uid}:{gid}", f"/cache/{plugin}"], check=True)

        username = f"plug_{plugin.replace('-', '_')}"[:MAX_USERNAME_LENGTH]
        subprocess_env = {
            "HOME": cwd,
            "PATH": "/home/coder/.local/bin:/usr/local/bin:/usr/bin:/bin",
            "USER": username,
            "LOGNAME": username,
            "SHELL": "/bin/bash",
            "UV_CACHE_DIR": f"/cache/{plugin}/uv",
            "UV_PYTHON_INSTALL_DIR": "/opt/uv/python",
            "SSL_CERT_FILE": "/etc/ssl/certs/ca-certificates.crt",
            "REQUESTS_CA_BUNDLE": "/etc/ssl/certs/ca-certificates.crt",
        }

        if use_api_key_auth:
            assert api_key is not None and base_url is not None
            subprocess_env["ANTHROPIC_API_KEY"] = api_key
            subprocess_env["ANTHROPIC_BASE_URL"] = base_url
        elif oauth_token is not None:
            subprocess_env["CLAUDE_CODE_OAUTH_TOKEN"] = oauth_token

        print(f"[stavrobot-coder] Running as uid={uid} gid={gid} in {cwd}")

        result = subprocess.run(
            [
                "claude",
                "-p", message,
                "--output-format", "json",
                "--dangerously-skip-permissions",
                "--append-system-prompt-file", SYSTEM_PROMPT_PATH,
                "--no-session-persistence",
                "--model", model,
            ],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=TASK_TIMEOUT_SECONDS,
            user=uid,
            group=gid,
            env=subprocess_env,
        )

        print(f"[stavrobot-coder] Task {task_id} subprocess exited with code {result.returncode}")
        print(f"[stavrobot-coder] Task {task_id} stdout: {result.stdout}")
        if result.stderr:
            print(f"[stavrobot-coder] Task {task_id} stderr: {result.stderr}")

        if not result.stdout.strip():
            stderr_snippet = result.stderr.strip()[:500] if result.stderr else "no output"
            result_text = f"Coding task failed: claude produced no output (exit code {result.returncode}). stderr: {stderr_snippet}"
        else:
            output = json.loads(result.stdout)
            subtype = output.get("subtype", "")
            is_error = output.get("is_error", False)

            if subtype != "success" or is_error:
                errors = output.get("errors", [])
                error_detail = "\n".join(str(e) for e in errors) if errors else output.get("result", "unknown error")
                result_text = "Coding task failed: " + error_detail
            else:
                result_text = output.get("result", "")
                usage_footer = (
                    "\n\n---\n"
                    "To use this plugin:\n"
                    "- list_plugins: see all available plugins\n"
                    "- show_plugin(name): see tools in a plugin and their parameters\n"
                    "- run_plugin_tool(plugin, tool, parameters): run a tool"
                )
                result_text = result_text + usage_footer

    except subprocess.TimeoutExpired:
        print(f"[stavrobot-coder] Task {task_id} timed out after {TASK_TIMEOUT_SECONDS}s")
        result_text = f"Coding task failed: timed out after {TASK_TIMEOUT_SECONDS} seconds."
    except Exception as error:
        print(f"[stavrobot-coder] Task {task_id} raised an exception: {error}")
        result_text = f"Coding task failed: {error}"
    finally:
        if credentials_set_up:
            try:
                teardown_plugin_credentials(cwd)
            except Exception as error:
                # This runs in a finally block, so an exception here would replace
                # the task's result and the app would never hear that the task
                # finished. A failed cleanup leaves the plugin's credentials copy
                # behind, which is worth a warning but not a lost result.
                print(f"[stavrobot-coder] Warning: credential cleanup for task {task_id} failed: {error}")

    print(f"[stavrobot-coder] Posting result for task {task_id}, length: {len(result_text)}")
    post_result(result_text)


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
    # compare_digest raises TypeError on non-ASCII str values, so compare the
    # UTF-8 encoded bytes directly.
    return hmac.compare_digest(provided_password.encode("utf-8"), PASSWORD.encode("utf-8"))


class RequestHandler(http.server.BaseHTTPRequestHandler):
    """HTTP request handler for the claude-code server."""

    def log_message(self, format: str, *args: object) -> None:
        """Override to use the project log prefix."""
        print(f"[stavrobot-coder] {format % args}")

    def do_GET(self) -> None:
        """Handle GET requests."""
        if self.path == "/health":
            self._send_json(HTTPStatus.OK, {"status": "ok"})
        else:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def do_POST(self) -> None:
        """Handle POST requests."""
        if self.path == "/code":
            if not check_auth(self.headers.get("Authorization")):
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "unauthorized"})
                return

            content_length = int(self.headers.get("Content-Length", 0))
            body = self.rfile.read(content_length)
            payload = json.loads(body)
            task_id = payload["taskId"]
            message = payload["message"]
            plugin = payload["plugin"]

            if not PLUGIN_NAME_RE.match(plugin):
                print(f"[stavrobot-coder] Rejecting task {task_id}: invalid plugin name: {plugin!r}")
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": f"Invalid plugin name: {plugin!r}"})
                return

            plugin_dir = os.path.join(PLUGINS_DIR, plugin)
            if not os.path.isdir(plugin_dir):
                print(f"[stavrobot-coder] Rejecting task {task_id}: plugin directory not found: {plugin_dir}")
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": f"Plugin directory not found: {plugin!r}"})
                return

            print(f"[stavrobot-coder] Received coding task {task_id} for plugin {plugin!r}: {message[:100]}")

            thread = Thread(
                target=run_coding_task,
                args=(task_id, message, plugin),
                daemon=True,
            )
            thread.start()

            self._send_json(HTTPStatus.ACCEPTED, {"taskId": task_id})
        else:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def _send_json(self, status: HTTPStatus, data: dict[str, str]) -> None:
        """Send a JSON response with the given status code and data."""
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def run_claude_update() -> None:
    """Run 'claude update' as the coder user to keep the CLI current.

    This is the only process allowed to write under /home/coder/.local; plugin
    users only read and execute the installed binary. The native installer
    stages the new version and atomically renames it and the launcher symlink
    into place, so a concurrently running claude task keeps using the version
    it started with. Any failure is logged and swallowed: the caller retries at
    the next interval and the server must keep serving tasks.
    """
    update_env = {
        "HOME": CODER_HOME,
        "PATH": f"{CODER_BIN_DIR}:/usr/local/bin:/usr/bin:/bin",
        "USER": CODER_USERNAME,
        "LOGNAME": CODER_USERNAME,
        "SHELL": "/bin/bash",
    }
    try:
        result = subprocess.run(
            ["claude", "update"],
            capture_output=True,
            text=True,
            timeout=CLAUDE_UPDATE_TIMEOUT_SECONDS,
            user=CODER_UID,
            group=CODER_GID,
            env=update_env,
        )
        print(f"[stavrobot-coder] claude update exited with code {result.returncode}")
        if result.stdout.strip():
            print(f"[stavrobot-coder] claude update stdout: {result.stdout.strip()}")
        if result.stderr.strip():
            print(f"[stavrobot-coder] claude update stderr: {result.stderr.strip()}")
    except subprocess.TimeoutExpired:
        print(f"[stavrobot-coder] claude update timed out after {CLAUDE_UPDATE_TIMEOUT_SECONDS}s")
    except Exception as error:
        print(f"[stavrobot-coder] claude update raised an exception: {error}")


def claude_update_loop() -> None:
    """Update claude at startup and then every CLAUDE_UPDATE_INTERVAL_SECONDS."""
    while True:
        run_claude_update()
        time.sleep(CLAUDE_UPDATE_INTERVAL_SECONDS)


def main() -> None:
    """Start the HTTP server."""
    port = int(os.environ.get("PORT", "3002"))
    server = http.server.ThreadingHTTPServer(("", port), RequestHandler)
    update_thread = Thread(target=claude_update_loop, daemon=True)
    update_thread.start()
    print(f"[stavrobot-coder] Listening on port {port}")
    server.serve_forever()


if __name__ == "__main__":
    main()
