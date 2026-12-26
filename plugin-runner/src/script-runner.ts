import fs from "fs";
import path from "path";
import { execFileSync, spawn } from "child_process";

export const TOOL_TIMEOUT_MS = 30_000;
export const ASYNC_TIMEOUT_MS = 300_000; // 5 minutes for async scripts.
export const APP_BASE_URL = "http://app:3000";
const APP_INTERNAL_URL = `${APP_BASE_URL}/chat`;
export const MAX_FILE_TRANSPORT_BYTES = 25 * 1024 * 1024; // 25MB
export const RUN_TEMP_DIR_PREFIX = "stavrobot-run-";
const RUN_INPUT_DIR_NAME = "input";
const RUN_OUTPUT_DIR_NAME = "output";
const DEFAULT_TEMP_BASE_DIR = "/tmp";

// Delays before each retry of postCallback, in milliseconds. The initial attempt
// is immediate and each entry here is one additional retry, so the whole array
// is consumed. The app may be briefly unreachable during a restart and there is
// no persistent outbox, so without these retries an async plugin tool result
// would be silently lost forever.
const CALLBACK_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000];

// The plugins directory is needed to derive the plugin name from a cwd path.
const PLUGINS_DIR = "/plugins";

// appPassword is set by the main module after loading config. The setter is
// called once at startup before any requests are handled.
let appPassword: string | undefined;

export function setAppPassword(password: string): void {
  appPassword = password;
}

export interface ScriptResult {
  success: boolean;
  output: string;
  error?: string;
  timedOut?: boolean;
  spawnFailed?: boolean;
}

export interface TransportedFile {
  filename: string;
  data: string;
}

export function isTransportedFile(value: unknown): value is TransportedFile {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const keys = Object.keys(value);
  if (keys.length !== 2) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record["filename"] === "string" && typeof record["data"] === "string";
}

// Remove a path if it is currently a symlink, so that subsequent writes
// create a regular file rather than following the link to an attacker-chosen
// target. Uses lstatSync (not statSync) because statSync follows symlinks and
// would defeat the purpose. ENOENT is silently ignored — the file simply
// doesn't exist yet and no guard is needed.
export function removeIfSymlink(filePath: string): void {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      fs.unlinkSync(filePath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

function mimeTypeFromFilename(filename: string): string {
  const ext = filename.slice(filename.lastIndexOf(".")).toLowerCase();
  switch (ext) {
    case ".mp3": return "audio/mpeg";
    case ".wav": return "audio/wav";
    case ".ogg": return "audio/ogg";
    case ".m4a": return "audio/mp4";
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".gif": return "image/gif";
    case ".webp": return "image/webp";
    case ".pdf": return "application/pdf";
    case ".json": return "application/json";
    case ".csv": return "text/csv";
    case ".txt": return "text/plain";
    default: return "application/octet-stream";
  }
}

export async function postCallback(source: string, message: string, files?: TransportedFile[]): Promise<void> {
  console.log(`[stavrobot-plugin-runner] Posting callback from "${source}" to ${APP_INTERNAL_URL}`);

  const body: Record<string, unknown> = { source, message };
  if (files !== undefined && files.length > 0) {
    body.files = files.map((file) => ({
      data: file.data,
      filename: file.filename,
      mimeType: mimeTypeFromFilename(file.filename),
    }));
  }
  const credentials = Buffer.from(`:${appPassword}`).toString("base64");

  // postCallback is the boundary between the plugin-runner and the app: there is
  // no caller that can recover from a delivery failure, so we retry here on any
  // network error, non-2xx response, truncated body or error body before logging
  // a final give-up error.
  let attempt = 0;
  while (true) {
    attempt++;
    try {
      const response = await fetch(APP_INTERNAL_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Basic ${credentials}`,
        },
        body: JSON.stringify(body),
      });
      if (response.ok) {
        // The app sends 200 before the turn ends when the turn is slow, so only
        // the complete body tells whether the result was processed. json()
        // throws if the body is cut short.
        const result = (await response.json()) as Record<string, unknown>;
        if (!("error" in result)) {
          console.log(`[stavrobot-plugin-runner] Callback posted (attempt ${attempt}), status: ${response.status}`);
          return;
        }
        console.error(
          `[stavrobot-plugin-runner] Callback from "${source}" got an error body on attempt ${attempt}: ${String(result.error)}`,
        );
      } else {
        console.error(
          `[stavrobot-plugin-runner] Callback from "${source}" got non-2xx status ${response.status} on attempt ${attempt}`,
        );
      }
    } catch (error) {
      const message_ = error instanceof Error ? error.message : String(error);
      console.error(`[stavrobot-plugin-runner] Callback from "${source}" failed on attempt ${attempt}: ${message_}`);
    }

    const delayIndex = attempt - 1;
    if (delayIndex >= CALLBACK_RETRY_DELAYS_MS.length) {
      console.error(
        `[stavrobot-plugin-runner] Giving up on callback from "${source}" after ${attempt} attempts`,
      );
      return;
    }
    const delayMs = CALLBACK_RETRY_DELAYS_MS[delayIndex];
    console.log(`[stavrobot-plugin-runner] Retrying callback from "${source}" in ${delayMs / 1000}s`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

// Create a fresh per-run directory with a root-owned, 0711 parent and 0700
// input/ and output/ subdirectories. The parent must not be owned by the plugin
// user: if it were, the plugin could rename the subdirectories and replace them
// with symlinks that the root runner would later follow when writing inputs or
// scanning outputs. Mode 0711 lets the plugin traverse into its subdirectories
// without being able to list or modify the parent.
//
// Separate random directories keep overlapping runs of the same plugin from
// accidentally colliding. They do not isolate those runs from each other: all
// runs of a plugin share one Unix user, so a process can deliberately reach
// another run's directories if it can guess or discover the name.
//
// Inputs and outputs live in separate subdirectories because the output
// directory is scanned wholesale: if inputs shared it, every input file would
// be transported back as if the tool had produced it and would count against
// the output size limit.
//
// input/ is created root-owned and only handed to the plugin user by
// handOffRunInputDir after all input files have been written, so a lingering
// process from an earlier run cannot plant symlinks for the root runner to
// follow.
export function createRunTempDir(
  uid: number,
  gid: number,
  baseDir: string = DEFAULT_TEMP_BASE_DIR,
): string {
  const runTempDir = fs.mkdtempSync(path.join(baseDir, RUN_TEMP_DIR_PREFIX));
  try {
    fs.chmodSync(runTempDir, 0o711);
    const inputDir = path.join(runTempDir, RUN_INPUT_DIR_NAME);
    const outputDir = path.join(runTempDir, RUN_OUTPUT_DIR_NAME);
    fs.mkdirSync(inputDir, { mode: 0o700 });
    // mkdir's mode is filtered by the umask, so set it explicitly.
    fs.chmodSync(inputDir, 0o700);
    fs.mkdirSync(outputDir, { mode: 0o700 });
    fs.chmodSync(outputDir, 0o700);
    fs.chownSync(outputDir, uid, gid);
  } catch (error) {
    fs.rmSync(runTempDir, { recursive: true, force: true });
    throw error;
  }
  return runTempDir;
}

export function getRunInputDir(runTempDir: string): string {
  return path.join(runTempDir, RUN_INPUT_DIR_NAME);
}

export function getRunOutputDir(runTempDir: string): string {
  return path.join(runTempDir, RUN_OUTPUT_DIR_NAME);
}

export function handOffRunInputDir(runTempDir: string, uid: number, gid: number): void {
  const inputDir = getRunInputDir(runTempDir);
  // Use lchown so that a symlink planted by anything else is not followed.
  for (const entry of fs.readdirSync(inputDir)) {
    fs.lchownSync(path.join(inputDir, entry), uid, gid);
  }
  fs.chownSync(inputDir, uid, gid);
}

export function removeRunTempDir(runTempDir: string): void {
  fs.rmSync(runTempDir, { recursive: true, force: true });
}

// Clean up the directory used by older plugin-runner versions. Files written
// there are not transported: plugins must use STAVROBOT_OUTPUT_DIR now, and
// silently copying from the legacy path would let a stale run leak files into
// an unrelated run.
export function removeLegacyPluginTempDir(
  bundleName: string,
  baseDir: string = DEFAULT_TEMP_BASE_DIR,
): void {
  const legacyTempDir = path.join(baseDir, bundleName);
  // Use lstat so a symlink created by the plugin user is treated as a symlink,
  // not followed to its target.
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(legacyTempDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    return;
  }

  if (stats.isDirectory()) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(legacyTempDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      return;
    }

    if (entries.length > 0) {
      console.warn(
        `[stavrobot-plugin-runner] Plugin "${bundleName}" wrote files to the legacy temp directory ${legacyTempDir}. ` +
        `Plugins must write output files to the directory in the STAVROBOT_OUTPUT_DIR environment variable. ` +
        `Deleting ${legacyTempDir} without transporting its files.`
      );
    }
  } else {
    console.warn(
      `[stavrobot-plugin-runner] Plugin "${bundleName}" created ${legacyTempDir} as a file or symlink. ` +
      `Plugins must write output files to the directory in the STAVROBOT_OUTPUT_DIR environment variable. ` +
      `Deleting ${legacyTempDir}.`
    );
  }

  fs.rmSync(legacyTempDir, { recursive: true, force: true });
}

// Remove run temp directories left behind by a previous process that crashed
// mid-run. Only directories with the per-run prefix are touched.
export function removeStaleRunTempDirs(baseDir: string = DEFAULT_TEMP_BASE_DIR): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(RUN_TEMP_DIR_PREFIX)) {
      continue;
    }
    const staleDir = path.join(baseDir, entry.name);
    console.warn(`[stavrobot-plugin-runner] Removing leftover run temp directory ${staleDir}`);
    fs.rmSync(staleDir, { recursive: true, force: true });
  }
}

export function buildScriptEnv(
  uvCacheDir: string,
  homeDir: string,
  runTempDir?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    UV_CACHE_DIR: uvCacheDir,
    UV_PYTHON_INSTALL_DIR: "/opt/uv/python",
    SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
    REQUESTS_CA_BUNDLE: "/etc/ssl/certs/ca-certificates.crt",
    HOME: homeDir,
  };
  if (runTempDir !== undefined) {
    env.STAVROBOT_INPUT_DIR = getRunInputDir(runTempDir);
    env.STAVROBOT_OUTPUT_DIR = getRunOutputDir(runTempDir);
    // Deprecated alias, kept permanently: the runner cannot see which
    // environment variables a plugin reads, so removing it would silently break
    // local plugins that were written against the old name.
    env.STAVROBOT_TEMP_DIR = env.STAVROBOT_OUTPUT_DIR;
  }
  return env;
}

export function prepareCacheDirectories(
  cacheDir: string,
  uid: number,
  gid: number,
): { uvCacheDir: string; homeDir: string } {
  const uvCacheDir = path.join(cacheDir, "uv");
  const homeDir = path.join(cacheDir, "home");
  removeIfSymlink(uvCacheDir);
  fs.mkdirSync(uvCacheDir, { recursive: true });
  removeIfSymlink(homeDir);
  fs.mkdirSync(homeDir, { recursive: true });
  // The user owns the cache directory, so it can swap the directory for a
  // symlink between the checks above and here. chmod follows symlinks, which
  // would let the user change the mode of any directory; changing the mode
  // of the directory the descriptor points to cannot be redirected that way.
  const homeDescriptor = fs.openSync(
    homeDir,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
  );
  try {
    fs.fchmodSync(homeDescriptor, 0o700);
  } finally {
    fs.closeSync(homeDescriptor);
  }
  execFileSync("chown", ["-R", "-h", `${uid}:${gid}`, cacheDir], { stdio: "pipe" });
  return { uvCacheDir, homeDir };
}

// Init scripts (run during install/update) do not get STAVROBOT_INPUT_DIR or
// STAVROBOT_OUTPUT_DIR because they do not produce transported files and take
// no file parameters; only tool runs do.
export async function runScript(
  entrypoint: string,
  cwd: string,
  uid: number,
  gid: number,
  stdin: string,
  timeoutMs: number,
  runTempDir?: string,
): Promise<ScriptResult> {
  const pluginName = path.relative(PLUGINS_DIR, cwd).split(path.sep)[0];
  const { uvCacheDir, homeDir } = prepareCacheDirectories(`/cache/${pluginName}`, uid, gid);

  return new Promise<ScriptResult>((resolve) => {
    const child = spawn(entrypoint, [], {
      cwd,
      uid,
      gid,
      env: buildScriptEnv(uvCacheDir, homeDir, runTempDir),
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });

    child.stdin.on("error", (error: Error) => {
      // EPIPE means the child exited before reading stdin. This is not fatal
      // since the child's exit handler will report the actual error.
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") {
        console.error(`[stavrobot-plugin-runner] Stdin error for ${entrypoint}: ${error.message}`);
      }
    });

    child.stdin.write(stdin);
    child.stdin.end();

    child.on("error", (error: Error) => {
      clearTimeout(timer);
      resolve({ success: false, output: "", error: `Failed to spawn script: ${error.message}`, spawnFailed: true });
    });

    child.on("close", (code: number | null) => {
      clearTimeout(timer);

      if (timedOut) {
        resolve({
          success: false,
          output: "",
          error: `Script timed out after ${timeoutMs / 1000} seconds`,
          timedOut: true,
        });
        return;
      }

      if (code !== 0) {
        const combinedOutput = [stderr, stdout].filter(Boolean).join("\n");
        resolve({ success: false, output: combinedOutput, error: combinedOutput });
        return;
      }

      resolve({ success: true, output: stdout });
    });
  });
}

// Scan the run's output directory for top-level regular files, base64-encode
// them, and return the array. Returns an empty array if the directory doesn't
// exist or is empty. If the total size of all files exceeds
// MAX_FILE_TRANSPORT_BYTES, logs a warning and returns an empty array rather
// than a partial result.
//
// The output directory belongs to the plugin user, so entries are opened with
// O_NOFOLLOW and checked with fstat on the resulting descriptor. Using the
// descriptor for both the size and the read means the entry type cannot change
// between the check and the read, and a symlink planted by the plugin cannot
// redirect the root runner to a file outside the run. Reads are capped at the
// fstat size so that a lingering process growing the file cannot exceed the
// transport budget.
export function scanRunOutputDir(outputDir: string, bundleName: string): TransportedFile[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(outputDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const openedFiles: { filename: string; fd: number; size: number }[] = [];
  try {
    for (const entry of entries) {
      const filePath = path.join(outputDir, entry.name);
      let fd: number;
      try {
        // O_NONBLOCK stops a FIFO left in the directory from blocking this
        // synchronous open, and with it the whole runner. It has no effect on
        // regular files.
        fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ELOOP" && code !== "ENOENT") {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
          `[stavrobot-plugin-runner] Plugin "${bundleName}" left output entry "${entry.name}" that could not be opened as a regular file; skipping it: ${message}`
        );
        continue;
      }

      let stat: fs.Stats;
      try {
        stat = fs.fstatSync(fd);
      } catch (error) {
        fs.closeSync(fd);
        throw error;
      }
      if (!stat.isFile()) {
        fs.closeSync(fd);
        console.warn(
          `[stavrobot-plugin-runner] Plugin "${bundleName}" left output entry "${entry.name}" that is not a regular file; skipping it`
        );
        continue;
      }
      openedFiles.push({ filename: entry.name, fd, size: stat.size });
    }

    let totalBytes = 0;
    for (const file of openedFiles) {
      totalBytes += file.size;
    }

    if (totalBytes > MAX_FILE_TRANSPORT_BYTES) {
      console.warn(
        `[stavrobot-plugin-runner] Plugin "${bundleName}" produced ${totalBytes} bytes of files, exceeding the ${MAX_FILE_TRANSPORT_BYTES}-byte limit; skipping file transport`
      );
      return [];
    }

    return openedFiles.map((file) => {
      const buffer = Buffer.alloc(file.size);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const chunkBytes = fs.readSync(file.fd, buffer, bytesRead, buffer.length - bytesRead, null);
        if (chunkBytes === 0) {
          break;
        }
        bytesRead += chunkBytes;
      }
      const data = buffer.subarray(0, bytesRead).toString("base64");
      return { filename: file.filename, data };
    });
  } finally {
    for (const file of openedFiles) {
      fs.closeSync(file.fd);
    }
  }
}
