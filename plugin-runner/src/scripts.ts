import fs from "fs";
import path from "path";
import http from "http";
import { execFile, execFileSync, spawn, spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { promisify } from "util";

import { MAX_UNIX_USERNAME_LENGTH, ensureUnixUser, removeUnixUser, getUnixUserIds, findUnixUserIds } from "./unix-user.js";
import { APP_BASE_URL, buildScriptEnv, prepareCacheDirectories, removeIfSymlink } from "./script-runner.js";

const SCRIPTS_DIR = "/scripts";
const SCRIPTS_CACHE_DIR = path.join(SCRIPTS_DIR, ".cache");
// Root owns the module directory so script users cannot replace the helper.
// Only standalone scripts get this path; plugin runs keep their existing environment.
export const SCRIPT_PYTHON_MODULE_DIR = "/usr/local/lib/stavrobot";

export const SCRIPT_USER_PREFIX = "script_";
export const MAX_SCRIPT_NAME_LENGTH = MAX_UNIX_USERNAME_LENGTH - SCRIPT_USER_PREFIX.length;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 300;
export const MAX_OUTPUT_BYTES = 1024 * 1024;
const SYNTAX_CHECK_TIMEOUT_MS = 5_000;
const PYTHON_CHECK_INTERPRETER = "/usr/local/bin/python3.14-check";
const PYTHON_SYNTAX_CHECK_SCRIPT =
  "import sys; compile(open(sys.argv[1], 'rb').read(), sys.argv[1], 'exec')";

const runningScriptNames = new Set<string>();

// Root owns the directory and entrypoint so a script user cannot modify or
// replace them; only the data directory belongs to the script user.
const SCRIPT_DIR_MODE = 0o750;
const SCRIPT_ENTRYPOINT_MODE = 0o550;
const SCRIPT_DATA_DIR_MODE = 0o700;
const SCRIPT_CACHE_DIR_MODE = 0o700;
const SHARED_PARENT_MODE = 0o711;

export function isValidScriptName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_SCRIPT_NAME_LENGTH && /^[a-z0-9-]+$/.test(name);
}

// The name is validated before deriving, so the username is never truncated and
// two distinct names can never map to the same Unix user.
export function deriveScriptUsername(scriptName: string): string {
  if (!isValidScriptName(scriptName)) {
    throw new Error(`Invalid script name "${scriptName}"`);
  }
  return `${SCRIPT_USER_PREFIX}${scriptName.replace(/-/g, "_")}`;
}

function isValidTimeoutSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) &&
    value >= MIN_TIMEOUT_SECONDS && value <= MAX_TIMEOUT_SECONDS;
}

function scriptPath(scriptName: string, ...parts: string[]): string {
  return path.join(SCRIPTS_DIR, scriptName, ...parts);
}

function scriptCacheDirPath(scriptName: string): string {
  return path.join(SCRIPTS_CACHE_DIR, scriptName);
}

export function buildStoredScriptEnv(cacheDir: string): NodeJS.ProcessEnv {
  const env = buildScriptEnv(path.join(cacheDir, "uv"), path.join(cacheDir, "home"));
  env.PYTHONPATH = SCRIPT_PYTHON_MODULE_DIR;
  return env;
}

function ensureScriptsDirectory(): void {
  for (const directory of [SCRIPTS_DIR, SCRIPTS_CACHE_DIR]) {
    fs.mkdirSync(directory, { recursive: true });
    // Root must own the shared parents before anything below them is trusted.
    fs.chownSync(directory, 0, 0);
    // Script users need to traverse by name, but must not list or rename others.
    fs.chmodSync(directory, SHARED_PARENT_MODE);
  }
}

function readScriptEntries(): fs.Dirent[] {
  try {
    return fs.readdirSync(SCRIPTS_DIR, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

// Create or repair a script's directory tree. Root owns the directory and
// entrypoint; only data/ and the cache belong to the script user.
function ensureScriptTree(scriptName: string, repairDataOwner: boolean): { uid: number; gid: number } {
  const username = deriveScriptUsername(scriptName);
  if (ensureUnixUser(username)) {
    console.log(`[stavrobot-plugin-runner] Created system user "${username}" for script "${scriptName}"`);
  }
  const { uid, gid } = getUnixUserIds(username);
  ensureScriptsDirectory();
  const scriptDir = scriptPath(scriptName);
  fs.mkdirSync(scriptDir, { recursive: true });
  fs.chmodSync(scriptDir, SCRIPT_DIR_MODE);
  fs.chownSync(scriptDir, 0, gid);
  const entrypoint = scriptPath(scriptName, "entrypoint");
  if (fs.existsSync(entrypoint)) {
    fs.chownSync(entrypoint, 0, gid);
    fs.chmodSync(entrypoint, SCRIPT_ENTRYPOINT_MODE);
  }
  const dataDir = scriptPath(scriptName, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  if (repairDataOwner) {
    // A script user controls data/, including symlinks, so -h keeps chown from
    // following them.
    execFileSync("chown", ["-R", "-h", `${uid}:${gid}`, dataDir], { stdio: "pipe" });
  }
  fs.chmodSync(dataDir, SCRIPT_DATA_DIR_MODE);
  fs.chownSync(dataDir, uid, gid);
  const cacheDir = scriptCacheDirPath(scriptName);
  removeIfSymlink(cacheDir);
  fs.mkdirSync(cacheDir, { recursive: true });
  const descriptor = fs.openSync(cacheDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    fs.fchmodSync(descriptor, SCRIPT_CACHE_DIR_MODE);
  } finally {
    fs.closeSync(descriptor);
  }
  prepareCacheDirectories(cacheDir, uid, gid);
  return { uid, gid };
}

// Recreate the script users and restore the root/user ownership split after a
// container is recreated, following the same startup migration pattern as
// plugins.
export function migrateExistingScripts(): void {
  const entries = readScriptEntries();
  ensureScriptsDirectory();

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) {
      continue;
    }
    if (!isValidScriptName(entry.name)) {
      console.warn(`[stavrobot-plugin-runner] Skipping script migration for "${entry.name}": invalid name`);
      continue;
    }
    // Unlike the plugin migration, a single script's failure must stop startup:
    // after UIDs are reassigned, leaving a script tree owned by another account
    // would let that account read or modify it.
    ensureScriptTree(entry.name, true);
    console.log(`[stavrobot-plugin-runner] Migrated script "${entry.name}" to user "${deriveScriptUsername(entry.name)}"`);
  }
}

function sendJson(response: http.ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readScriptRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  readRequestBody: (request: http.IncomingMessage) => Promise<string>,
  bodyErrorMessage = "Body must have a 'name' string field",
): Promise<{ body: Record<string, unknown>; scriptName: string } | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readRequestBody(request));
  } catch {
    parsed = null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    sendJson(response, 400, { error: bodyErrorMessage });
    return null;
  }
  const body = parsed as Record<string, unknown>;
  const scriptName = body["name"];
  if (typeof scriptName !== "string") {
    sendJson(response, 400, { error: bodyErrorMessage });
    return null;
  }
  if (!isValidScriptName(scriptName)) {
    sendJson(response, 400, { error: `Invalid script name "${scriptName}": only lowercase letters, digits, and hyphens are allowed, up to ${MAX_SCRIPT_NAME_LENGTH} characters` });
    return null;
  }
  return { body, scriptName };
}

export function handleListScripts(response: http.ServerResponse): void {
  const scripts = readScriptEntries()
    .filter((entry) => entry.isDirectory() && isValidScriptName(entry.name))
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(scriptPath(name, "entrypoint")))
    .sort();

  sendJson(response, 200, { scripts });
}

export async function handleReadScript(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  readRequestBody: (request: http.IncomingMessage) => Promise<string>,
): Promise<void> {
  const requestBody = await readScriptRequest(request, response, readRequestBody);
  if (requestBody === null) {
    return;
  }
  const { scriptName } = requestBody;
  const entrypointPath = scriptPath(scriptName, "entrypoint");
  if (!fs.existsSync(entrypointPath)) {
    sendJson(response, 404, { error: `Script "${scriptName}" not found` });
    return;
  }
  const content = fs.readFileSync(entrypointPath, "utf-8");
  sendJson(response, 200, { content });
}

export async function handleWriteScript(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  readRequestBody: (request: http.IncomingMessage) => Promise<string>,
): Promise<void> {
  const requestBody = await readScriptRequest(request, response, readRequestBody, "Body must have 'name' and 'content' string fields");
  if (requestBody === null) {
    return;
  }
  const { body, scriptName } = requestBody;
  if (typeof body["content"] !== "string") {
    sendJson(response, 400, { error: "Body must have 'name' and 'content' string fields" });
    return;
  }
  const content = body["content"];

  const { uid, gid } = ensureScriptTree(scriptName, false);
  const tempEntrypointPath = path.join(scriptPath(scriptName), `.entrypoint-${randomUUID()}`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  try {
    const descriptor = fs.openSync(tempEntrypointPath, flags, SCRIPT_ENTRYPOINT_MODE);
    try {
      fs.writeFileSync(descriptor, content);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.chmodSync(tempEntrypointPath, SCRIPT_ENTRYPOINT_MODE);
    fs.chownSync(tempEntrypointPath, 0, gid);
    fs.renameSync(tempEntrypointPath, scriptPath(scriptName, "entrypoint"));
  } catch (error) {
    fs.rmSync(tempEntrypointPath, { force: true });
    throw error;
  }

  const cacheDir = scriptCacheDirPath(scriptName);
  const env = buildStoredScriptEnv(cacheDir);
  // The script directory is root-owned and not writable by the script user,
  // so checkers cannot load files from a writable working directory.
  const syntaxError = await checkScriptSyntax(scriptPath(scriptName, "entrypoint"), content, {
    uid,
    gid,
    cwd: scriptPath(scriptName),
    env,
  });

  console.log(`[stavrobot-plugin-runner] Wrote script "${scriptName}" (${Buffer.byteLength(content)} bytes)`);
  if (syntaxError !== null) {
    console.warn(`[stavrobot-plugin-runner] Script "${scriptName}" has a syntax error: ${syntaxError}`);
  }
  const responseBody: Record<string, unknown> = { message: `Script '${scriptName}' written successfully.` };
  if (syntaxError !== null) {
    responseBody.syntaxError = syntaxError;
  }
  sendJson(response, 200, responseBody);
}

export function syntaxCheckerForContent(content: string): "python" | "node" | "bash" | "sh" | null {
  const newlineIndex = content.indexOf("\n");
  const firstLine = (newlineIndex === -1 ? content : content.slice(0, newlineIndex)).replace(/\r$/, "");
  if (!firstLine.startsWith("#!")) {
    return null;
  }
  const tokens = firstLine.slice(2).trim().split(/\s+/).filter((token) => token.length > 0);
  let interpreterIndex = 0;
  if (tokens.length > 0 && path.basename(tokens[0]) === "env") {
    interpreterIndex = 1;
    while (interpreterIndex < tokens.length && tokens[interpreterIndex].startsWith("-")) {
      interpreterIndex++;
    }
  }
  const interpreter = interpreterIndex < tokens.length ? path.basename(tokens[interpreterIndex]) : "";
  if (/^python[\d.]*$/.test(interpreter) || (interpreter === "uv" && tokens[interpreterIndex + 1] === "run")) {
    return "python";
  }
  if (interpreter === "node") {
    return "node";
  }
  if (interpreter === "bash") {
    return "bash";
  }
  if (interpreter === "sh") {
    return "sh";
  }
  return null;
}

const execFileAsync = promisify(execFile);

interface SyntaxCheckOptions {
  uid: number;
  gid: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  pythonInterpreter?: string;
}

type SyntaxCommandResult = { stdout: string } | { error: string };

async function runSyntaxCommand(
  label: string,
  command: string,
  args: string[],
  options: SyntaxCheckOptions,
): Promise<SyntaxCommandResult> {
  const timeoutMs = options.timeoutMs ?? SYNTAX_CHECK_TIMEOUT_MS;
  try {
    const { stdout } = await execFileAsync(command, args, {
      cwd: options.cwd,
      env: options.env,
      uid: options.uid,
      gid: options.gid,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    return { stdout };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { killed?: boolean; stdout?: string; stderr?: string };
    if (failure.killed === true) {
      return { error: `${label} timed out after ${timeoutMs / 1000} seconds.` };
    }
    const output = [failure.stderr, failure.stdout]
      .map((stream) => (stream ?? "").trim())
      .filter((stream) => stream.length > 0)
      .join("\n");
    return { error: output.length > 0 ? output : `${label} failed: ${failure.message}` };
  }
}

function failureMessage(result: SyntaxCommandResult): string | null {
  return "error" in result ? result.error : null;
}

export async function checkScriptSyntax(
  entrypointPath: string,
  content: string,
  options: SyntaxCheckOptions,
): Promise<string | null> {
  switch (syntaxCheckerForContent(content)) {
    case null:
      return null;
    case "python": {
      // -I -S isolate the interpreter from user environment, site hooks and
      // writable paths; -B keeps bytecode out of the root-owned directory.
      const pythonInterpreter = options.pythonInterpreter ?? PYTHON_CHECK_INTERPRETER;
      return failureMessage(
        await runSyntaxCommand(
          "Python syntax check",
          pythonInterpreter,
          ["-I", "-S", "-B", "-c", PYTHON_SYNTAX_CHECK_SCRIPT, entrypointPath],
          options,
        ),
      );
    }
    case "node":
      return failureMessage(await runSyntaxCommand("Node syntax check", process.execPath, ["--check", entrypointPath], options));
    case "bash":
      return failureMessage(await runSyntaxCommand("Bash syntax check", "/bin/bash", ["-n", entrypointPath], options));
    case "sh":
      return failureMessage(await runSyntaxCommand("Shell syntax check", "/bin/sh", ["-n", entrypointPath], options));
  }
}

export interface ScriptRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function killProcessesByUser(uid: number, gid: number): void {
  // The helper runs with the script's identity and signals -1, which reaches
  // every process that user owns even after setsid. Running it as the script
  // user instead of root keeps the kill confined to that user's processes.
  const result = spawnSync("/bin/sh", ["-c", "kill -9 -1"], {
    uid,
    gid,
    env: {},
    stdio: "ignore",
  });
  // spawnSync reports a failure to start the helper as result.error, and a
  // helper killed by a signal (for example by a surviving process of the script
  // user) as result.signal. Both are errors because the kill did not complete.
  // Exit status 0 and non-zero are both normal: when the script user has no
  // process left to signal, kill(-1) skips process 1 and the caller and exits
  // with ESRCH.
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.signal !== null) {
    throw new Error(`Failed to kill processes for uid ${uid}: helper was killed by signal ${result.signal}`);
  }
}

function appendOutputLimitLine(stderr: string): string {
  const line = `Output limit exceeded: each stream is capped at ${MAX_OUTPUT_BYTES} bytes.`;
  return stderr.length === 0
    ? `${line}\n`
    : stderr.endsWith("\n") ? `${stderr}${line}\n` : `${stderr}\n${line}\n`;
}

export function runScriptProcess(
  entrypointPath: string,
  workingDirectory: string,
  uid: number,
  gid: number,
  env: NodeJS.ProcessEnv,
  timeoutSeconds: number,
  killProcesses: (uid: number, gid: number) => void = killProcessesByUser,
): Promise<ScriptRunResult> {
  return new Promise<ScriptRunResult>((resolve, reject) => {
    const child = spawn(entrypointPath, [], {
      cwd: workingDirectory,
      uid,
      gid,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const bytes = { stdout: 0, stderr: 0 };
    let timedOut = false;
    let settled = false;
    let killed = false;
    let timer: NodeJS.Timeout | undefined;
    let exitCode: number | null = null;
    let leaderExited = false;
    const text = (stream: "stdout" | "stderr"): string => Buffer.concat(chunks[stream]).toString("utf-8");
    const killOnce = (): void => {
      if (!killed) {
        killed = true;
        killProcesses(uid, gid);
      }
    };
    const finish = (result: ScriptRunResult | null, error?: unknown): void => {
      if (settled) {
        return;
      }
      if (result !== null) {
        try {
          killOnce();
        } catch (killError) {
          finish(null, killError);
          return;
        }
      }
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (error !== undefined) reject(error);
      else resolve(result as ScriptRunResult);
    };
    const collect = (stream: "stdout" | "stderr", chunk: Buffer): void => {
      if (settled) {
        return;
      }
      const remaining = MAX_OUTPUT_BYTES - bytes[stream];
      if (chunk.length > remaining) {
        if (remaining > 0) {
          chunks[stream].push(chunk.subarray(0, remaining));
          bytes[stream] += remaining;
        }
        finish({
          exitCode: null,
          stdout: text("stdout"),
          stderr: appendOutputLimitLine(text("stderr")),
          timedOut,
        });
        return;
      }
      chunks[stream].push(chunk);
      bytes[stream] += chunk.length;
    };
    timer = setTimeout(() => {
      timedOut = true;
      finish({ exitCode: null, stdout: text("stdout"), stderr: text("stderr"), timedOut: true });
    }, timeoutSeconds * 1000);
    child.stdout.on("data", (chunk: Buffer) => collect("stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => collect("stderr", chunk));
    child.on("exit", (code: number | null) => {
      exitCode = code;
      leaderExited = true;
      // Killing every process of the script's uid closes any pipe a
      // descendant was holding, so close can deliver all buffered output. The
      // deadline timer remains armed in case a pipe still does not close.
      try {
        killOnce();
      } catch (error) {
        finish(null, error);
      }
    });
    child.on("error", (error: Error) => {
      const message = `Failed to spawn script: ${error.message}`;
      const stderr = text("stderr");
      finish({
        exitCode: null,
        stdout: text("stdout"),
        stderr: stderr.length > 0 ? `${stderr}\n${message}` : message,
        timedOut,
      });
    });
    child.on("close", (code: number | null) => {
      finish({
        exitCode: leaderExited ? exitCode : code,
        stdout: text("stdout"),
        stderr: text("stderr"),
        timedOut,
      });
    });
  });
}

export async function handleRunStoredScript(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  readRequestBody: (request: http.IncomingMessage) => Promise<string>,
): Promise<void> {
  const requestBody = await readScriptRequest(request, response, readRequestBody);
  if (requestBody === null) {
    return;
  }
  const { body, scriptName } = requestBody;

  const timeoutSeconds = body["timeoutSeconds"];
  if (!isValidTimeoutSeconds(timeoutSeconds)) {
    sendJson(response, 400, { error: `timeoutSeconds must be a number between ${MIN_TIMEOUT_SECONDS} and ${MAX_TIMEOUT_SECONDS}` });
    return;
  }
  const token = body["token"];
  if (token !== undefined && typeof token !== "string") {
    sendJson(response, 400, { error: "token must be a string" });
    return;
  }
  const entrypointPath = scriptPath(scriptName, "entrypoint");
  if (!fs.existsSync(entrypointPath)) {
    sendJson(response, 404, { error: `Script "${scriptName}" not found` });
    return;
  }
  if (runningScriptNames.has(scriptName)) {
    sendJson(response, 409, { error: `Script "${scriptName}" is already running` });
    return;
  }

  runningScriptNames.add(scriptName);
  try {
    const { uid, gid } = getUnixUserIds(deriveScriptUsername(scriptName));
    const cacheDir = scriptCacheDirPath(scriptName);
    const env = buildStoredScriptEnv(cacheDir);
    if (token !== undefined) {
      Object.assign(env, { STAVROBOT_TOKEN: token, STAVROBOT_API_URL: APP_BASE_URL });
    }
    console.log(`[stavrobot-plugin-runner] Running script "${scriptName}" with timeout ${timeoutSeconds}s`);
    const result = await runScriptProcess(entrypointPath, scriptPath(scriptName, "data"), uid, gid, env, timeoutSeconds);
    console.log(
      `[stavrobot-plugin-runner] Script "${scriptName}" finished: exitCode=${result.exitCode}, ` +
        `timedOut=${result.timedOut}, stdout=${result.stdout.length} bytes, stderr=${result.stderr.length} bytes`
    );
    sendJson(response, 200, result);
  } finally {
    runningScriptNames.delete(scriptName);
  }
}

export async function handleDeleteScript(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  readRequestBody: (request: http.IncomingMessage) => Promise<string>,
): Promise<void> {
  const requestBody = await readScriptRequest(request, response, readRequestBody);
  if (requestBody === null) {
    return;
  }
  const { scriptName } = requestBody;
  if (runningScriptNames.has(scriptName)) {
    sendJson(response, 409, { error: `Script "${scriptName}" is already running` });
    return;
  }
  const scriptDir = scriptPath(scriptName);
  const cacheDir = scriptCacheDirPath(scriptName);
  const username = deriveScriptUsername(scriptName);
  const scriptUser = findUnixUserIds(username);
  if (!fs.existsSync(scriptDir) && !fs.existsSync(cacheDir) && scriptUser === null) {
    sendJson(response, 404, { error: `Script "${scriptName}" not found` });
    return;
  }
  console.log(`[stavrobot-plugin-runner] Removing script "${scriptName}"`);
  if (scriptUser !== null) {
    killProcessesByUser(scriptUser.uid, scriptUser.gid);
  }
  fs.rmSync(scriptDir, { recursive: true, force: true });
  fs.rmSync(cacheDir, { recursive: true, force: true });
  if (removeUnixUser(username)) {
    console.log(`[stavrobot-plugin-runner] Removed system user "${username}" for script "${scriptName}"`);
  }
  console.log(`[stavrobot-plugin-runner] Removed script "${scriptName}"`);
  sendJson(response, 200, { message: `Script '${scriptName}' deleted successfully.` });
}
