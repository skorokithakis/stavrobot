import { randomBytes } from "crypto";
import http from "http";
import type pg from "pg";
import { Type } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { encodeToToon } from "./toon.js";
import { log } from "./log.js";
import { internalFetch, internalHttpRequest } from "./internal-fetch.js";
import { toolError, toolSuccess } from "./tool-result.js";
import { listCronEntryIdsByScript } from "./database.js";
import { isValidPluginName, isValidToolName, preparePluginToolCall, runPreparedPluginTool } from "./plugin-tools.js";

const PLUGIN_RUNNER_BASE_URL = "http://plugin-runner:3003";
export const DEFAULT_SCRIPT_TIMEOUT_SECONDS = 30;
export const MIN_SCRIPT_TIMEOUT_SECONDS = 1;
export const MAX_SCRIPT_TIMEOUT_SECONDS = 300;
const MAX_TOOL_CALL_BODY_BYTES = 1024 * 1024;

// Live per-run tokens, mapping the bearer token a script presents to the agent
// whose run owns it and the script that is running. In memory only, so a restart
// forgets them and a running script gets 401 until the next run.
export interface ScriptRunToken {
  agentId: number;
  scriptName: string;
}

const runTokens = new Map<string, ScriptRunToken>();

export function findRunForToken(token: string): ScriptRunToken | undefined {
  return runTokens.get(token);
}

export interface ScriptRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
  errorStatus?: number;
}

export function isValidScriptTimeoutSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) &&
    value >= MIN_SCRIPT_TIMEOUT_SECONDS && value <= MAX_SCRIPT_TIMEOUT_SECONDS;
}

function parseJsonObject(body: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

function formatRunnerError(status: number, body: string): string {
  const parsed = parseJsonObject(body);
  if (parsed !== null && typeof parsed["error"] === "string" && parsed["error"].length > 0) {
    return parsed["error"];
  }
  const detail = body.trim();
  return detail === "" ? `plugin-runner returned HTTP ${status}` : `plugin-runner returned HTTP ${status}: ${detail}`;
}

function sendJson(
  response: http.ServerResponse,
  status: number,
  body: unknown,
  headers: http.OutgoingHttpHeaders = {},
): void {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

function scriptRunError(error: string, errorStatus?: number): ScriptRunResult {
  return { exitCode: null, stdout: "", stderr: "", timedOut: false, error, errorStatus };
}

// Shared entry point for running a script on behalf of an agent. The scheduler
// and the script-call token endpoint build on this function. The request uses
// node:http (through internalHttpRequest) because fetch has a 300 second
// headersTimeout, shorter than a run at the script timeout limit plus cleanup.
export async function runScriptForAgent(
  agentId: number,
  scriptName: string,
  options: { timeoutSeconds?: number } = {},
): Promise<ScriptRunResult> {
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_SCRIPT_TIMEOUT_SECONDS;
  if (!isValidScriptTimeoutSeconds(timeoutSeconds)) {
    throw new Error(`timeout_seconds must be between ${MIN_SCRIPT_TIMEOUT_SECONDS} and ${MAX_SCRIPT_TIMEOUT_SECONDS}.`);
  }

  // A per-run token lets the script call plugin tools through the app, bound to
  // the agent the run belongs to. It lives exactly as long as this function,
  // and the script receives it only through the plugin-runner environment.
  const token = randomBytes(32).toString("hex");
  runTokens.set(token, { agentId, scriptName });
  try {
    // The name is checked by the runner, not here, so it is logged in JSON form: a
    // name with a line break must not be able to forge a log line.
    const loggedName = JSON.stringify(scriptName);
    log.info(`[stavrobot] Running script ${loggedName} for agent ${agentId} (timeout ${timeoutSeconds}s)`);
    let response: { status: number; body: string };
    try {
      response = await internalHttpRequest(`${PLUGIN_RUNNER_BASE_URL}/scripts/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: scriptName, timeoutSeconds, token }),
        timeoutMs: (timeoutSeconds + 60) * 1000,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error(`[stavrobot] Script ${loggedName} run request failed: ${message}`);
      return scriptRunError(`Could not reach plugin-runner: ${message}`);
    }
    if (response.status !== 200) {
      const errorMessage = formatRunnerError(response.status, response.body);
      log.warn(`[stavrobot] Script ${loggedName} run failed with HTTP ${response.status}: ${JSON.stringify(errorMessage)}`);
      return scriptRunError(errorMessage, response.status);
    }
    const result = JSON.parse(response.body) as ScriptRunResult;
    log.info(
      `[stavrobot] Script ${loggedName} finished for agent ${agentId}: ` +
        `exitCode=${String(result.exitCode)}, timedOut=${result.timedOut}, ` +
        `stdout=${result.stdout.length} chars, stderr=${result.stderr.length} chars`,
    );
    return result;
  } finally {
    runTokens.delete(token);
  }
}

async function readScriptToolCallBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = chunk as Buffer;
    totalBytes += buffer.length;
    if (totalBytes > MAX_TOOL_CALL_BODY_BYTES) {
      request.pause();
      throw new Error("Request body too large");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

function sendUnauthorized(response: http.ServerResponse): void {
  sendJson(response, 401, { error: "Unauthorized" }, { "WWW-Authenticate": "Bearer" });
}

async function readToolCallBody(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<{ plugin: string; tool: string; parameters: Record<string, unknown> } | null> {
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string" || contentType.split(";")[0].trim().toLowerCase() !== "application/json") {
    sendJson(response, 415, { error: "Content-Type must be application/json" });
    return null;
  }
  let body: string;
  try {
    body = await readScriptToolCallBody(request);
  } catch (error) {
    if (error instanceof Error && error.message === "Request body too large") {
      sendJson(response, 413, { error: "Request body too large" });
      return null;
    }
    throw error;
  }
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body) as unknown;
  } catch {
    sendJson(response, 400, { error: "Invalid JSON" });
    return null;
  }
  if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
    sendJson(response, 400, { error: "Request body must be a JSON object" });
    return null;
  }
  const { plugin, tool, parameters } = parsedBody as Record<string, unknown>;
  if (
    typeof plugin !== "string" || typeof tool !== "string" ||
    typeof parameters !== "object" || parameters === null || Array.isArray(parameters)
  ) {
    sendJson(response, 400, { error: 'Body must have string "plugin" and "tool" fields and a "parameters" object' });
    return null;
  }
  return { plugin, tool, parameters: parameters as Record<string, unknown> };
}

export async function handleScriptToolCallRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  pool: pg.Pool,
): Promise<void> {
  try {
    const authHeader = request.headers["authorization"];
    const match = typeof authHeader === "string" ? /^bearer +/i.exec(authHeader) : null;
    if (typeof authHeader !== "string" || match === null) {
      sendUnauthorized(response);
      return;
    }
    const token = authHeader.slice(match[0].length);
    if (findRunForToken(token) === undefined) {
      sendUnauthorized(response);
      return;
    }

    const call = await readToolCallBody(request, response);
    if (call === null) {
      return;
    }

    // The token may have ended while the body was being read. Check it again
    // before doing anything with the call.
    const run = findRunForToken(token);
    if (run === undefined) {
      sendUnauthorized(response);
      return;
    }
    const { plugin, tool, parameters } = call;
    if (!isValidPluginName(plugin) || !isValidToolName(tool)) {
      sendJson(response, 400, { error: `Error: invalid ${isValidPluginName(plugin) ? "tool" : "plugin"} name.` });
      return;
    }

    log.info(`[stavrobot] Script tool call for agent ${run.agentId}: ${plugin}/${tool}`);
    const preparation = await preparePluginToolCall(pool, run.agentId, plugin, tool, { kind: "script", scriptName: run.scriptName });
    if (preparation.kind !== "prepared") {
      sendJson(response, preparation.kind === "invalid_request" ? 400 : 403, { error: preparation.text });
      return;
    }
    const result = await runPreparedPluginTool(preparation.call, parameters);
    if (result.kind === "success") {
      sendJson(response, 200, { output: result.output });
      return;
    }
    const status = result.kind === "pending" ? 409 : result.kind === "error" ? 403 : 502;
    sendJson(response, status, { error: result.text });
  } catch (error) {
    log.error("[stavrobot] Error handling script tool call request:", error);
    const message = error instanceof Error ? error.message : String(error);
    sendJson(response, 500, { error: message });
  }
}

export async function listScriptNames(): Promise<string[]> {
  const response = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/scripts`);
  const responseText = await response.text();
  if (response.status !== 200) {
    throw new Error(formatRunnerError(response.status, responseText));
  }
  const parsed = parseJsonObject(responseText);
  const rawScripts = parsed === null ? undefined : parsed["scripts"];
  if (!Array.isArray(rawScripts) || !rawScripts.every((entry) => typeof entry === "string")) {
    throw new Error("plugin-runner returned an unexpected script list.");
  }
  return rawScripts as string[];
}

async function postScriptAction(
  endpoint: string,
  body: Record<string, unknown>,
  successMessage: string,
): Promise<AgentToolResult<{ message: string }>> {
  const response = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const responseText = await response.text();
  if (response.status !== 200) {
    return toolError(`Error: ${formatRunnerError(response.status, responseText)}`);
  }
  const parsed = parseJsonObject(responseText);
  const syntaxError = parsed !== null && typeof parsed["syntaxError"] === "string" ? parsed["syntaxError"].trim() : "";
  const message = syntaxError === ""
    ? successMessage
    : `${successMessage}\n\nWarning: the script was saved, but the syntax check failed:\n${syntaxError}`;
  if (syntaxError === "") {
    log.info(`[stavrobot] ${successMessage}`);
  } else {
    log.warn(`[stavrobot] ${message}`);
  }
  return toolSuccess(message);
}

async function readScriptContent(name: string): Promise<{ content: string } | { error: string }> {
  const response = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/scripts/read`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  const responseText = await response.text();
  if (response.status !== 200) {
    return { error: formatRunnerError(response.status, responseText) };
  }
  const parsed = parseJsonObject(responseText);
  if (parsed === null || typeof parsed["content"] !== "string") {
    throw new Error("plugin-runner returned an unexpected script read response.");
  }
  return { content: parsed["content"] };
}

export interface ScriptEdit {
  old_text: string;
  new_text: string;
}

function parseScriptEdits(value: unknown): ScriptEdit[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const edits: ScriptEdit[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) {
      return null;
    }
    const record = entry as Record<string, unknown>;
    if (typeof record["old_text"] !== "string" || typeof record["new_text"] !== "string") {
      return null;
    }
    edits.push({ old_text: record["old_text"], new_text: record["new_text"] });
  }
  return edits;
}

export function applyScriptEdits(content: string, edits: ScriptEdit[]): { content: string } | { error: string } {
  if (edits.length === 0) {
    return { error: "edits must not be empty." };
  }
  let updated = content;
  for (const [index, edit] of edits.entries()) {
    if (edit.old_text.length === 0) {
      return { error: `Edit at index ${index}: old_text must not be empty.` };
    }
    const first = updated.indexOf(edit.old_text);
    if (first === -1) {
      return { error: `Edit at index ${index}: old_text matched zero times; it must occur exactly once.` };
    }
    if (updated.indexOf(edit.old_text, first + 1) !== -1) {
      return { error: `Edit at index ${index}: old_text matched multiple times; it must occur exactly once.` };
    }
    // Concatenation replaces literally, unlike String.replace which expands $ patterns.
    updated = updated.slice(0, first) + edit.new_text + updated.slice(first + edit.old_text.length);
  }
  return { content: updated };
}

function formatScriptRunResult(
  scriptName: string,
  timeoutSeconds: number,
  result: ScriptRunResult,
): string {
  const status = result.timedOut
    ? `Script '${scriptName}' timed out after ${timeoutSeconds} seconds.`
    : result.exitCode === 0
      ? `Script '${scriptName}' exited with code 0.`
      : result.exitCode === null
        ? `Script '${scriptName}' ended without an exit code.`
        : `Script '${scriptName}' failed with exit code ${String(result.exitCode)}.`;
  return `${status}\nstdout:\n\`\`\`\n${result.stdout}\n\`\`\`\nstderr:\n\`\`\`\n${result.stderr}\n\`\`\``;
}

const MANAGE_SCRIPTS_HELP_TEXT = `manage_scripts: write, edit, read, run, list, delete, help.
- write: name (lowercase letters, digits, hyphens, max 25), content (full file including shebang).
- edit: name, edits ([{"old_text", "new_text"}, ...]). Applies literal replacements in order; each old_text must be non-empty and occur exactly once. Returns "Script 'x' edited: N replacements."
- read: name. Returns the script's content.
- run: name, timeout_seconds? (1-300, default 30). Empty stdout means a cron run of this script would not notify the agent; non-zero exit is reported as a failure.
- list: names. delete: name and data. help: this help.
Rules: one executable file; the shebang selects the runtime; the working directory is a persistent data directory for state. Scripts take no parameters and no secrets. stdout is the message to the agent. Print nothing when there is nothing to report. Each stream caps at 1 MB; over it stops the run with no exit code and a stderr limit line. write and edit run a syntax check; a failure is returned as a warning and the file is still saved.
Plugin tools: POST \${STAVROBOT_API_URL}/api/scripts/tool-call with "Authorization: Bearer \${STAVROBOT_TOKEN}" and JSON {"plugin","tool","parameters"}. 200 {"output"}; otherwise {"error"} (pending approval is HTTP 409, retry later). Async/MCP and file-parameter tools are refused; output files are not delivered. Never print or log the token.
Example:
\`\`\`python
#!/usr/bin/env -S uv run --script
# /// script
# dependencies = ["requests"]
# ///
import os, requests
response = requests.post(f"{os.environ['STAVROBOT_API_URL']}/api/scripts/tool-call", headers={"Authorization": f"Bearer {os.environ['STAVROBOT_TOKEN']}"}, json={"plugin": "myplugin", "tool": "mytool", "parameters": {}})
if not response.ok:
    raise SystemExit(response.json()["error"])
print(response.json()["output"])
\`\`\``;

export function createManageScriptsTool(pool: pg.Pool, getCurrentAgentId: () => number): AgentTool {
  return {
    name: "manage_scripts",
    label: "Manage scripts",
    description:
      "Write, edit, read, run, list, or delete standalone scripts. Scripts are single executable files for recurring checks and other work that should not wake the agent unless there is something to report. Use the 'help' action for the authoring guide.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("write"),
        Type.Literal("edit"),
        Type.Literal("read"),
        Type.Literal("run"),
        Type.Literal("list"),
        Type.Literal("delete"),
        Type.Literal("help"),
      ], { description: "Action to perform: write, edit, read, run, list, delete, or help." }),
      name: Type.Optional(Type.String({ description: "The script name. Required for write, edit, read, run, and delete." })),
      content: Type.Optional(Type.String({ description: "The executable file contents, including the shebang. Required for write." })),
      edits: Type.Optional(Type.Array(
        Type.Object({
          old_text: Type.String({ description: "Exact literal text to replace; must occur exactly once after earlier edits." }),
          new_text: Type.String({ description: "Replacement text." }),
        }),
        { description: "Literal replacements applied in order. Required for edit." },
      )),
      timeout_seconds: Type.Optional(Type.Number({ description: "Maximum run time in seconds, from 1 to 300. Optional for run; defaults to 30." })),
    }),
    execute: async (
      toolCallId: string,
      params: unknown,
    ): Promise<AgentToolResult<{ message: string }>> => {
      const raw = params as {
        action: string;
        name?: string;
        content?: string;
        edits?: unknown;
        timeout_seconds?: number;
      };

      const action = raw.action;
      if (action === "help") {
        return toolSuccess(MANAGE_SCRIPTS_HELP_TEXT);
      }
      if (
        (action === "write" || action === "edit" || action === "read" || action === "run" || action === "delete") &&
        (raw.name === undefined || raw.name.trim() === "")
      ) {
        return toolError(`Error: name is required for ${action}.`);
      }

      if (action === "read") {
        const name = raw.name ?? "";
        const readResult = await readScriptContent(name);
        if ("error" in readResult) {
          return toolError(`Error: ${readResult.error}`);
        }
        log.info(`[stavrobot] Read script '${name}'`);
        return toolSuccess(readResult.content);
      }

      if (action === "write") {
        if (raw.content === undefined || raw.content.trim() === "") {
          return toolError("Error: content is required for write.");
        }
        const name = raw.name ?? "";
        return postScriptAction("/scripts/write", { name, content: raw.content }, `Script '${name}' written successfully.`);
      }

      if (action === "edit") {
        const edits = parseScriptEdits(raw.edits);
        if (edits === null || edits.length === 0) {
          return toolError("Error: edits is required for edit and must be a non-empty array of { old_text, new_text } strings.");
        }
        const name = raw.name ?? "";
        const readResult = await readScriptContent(name);
        if ("error" in readResult) {
          return toolError(`Error: ${readResult.error}`);
        }
        const outcome = applyScriptEdits(readResult.content, edits);
        if ("error" in outcome) {
          return toolError(`Error: ${outcome.error}`);
        }
        const message = `Script '${name}' edited: ${edits.length} replacements.`;
        return postScriptAction("/scripts/write", { name, content: outcome.content }, message);
      }

      if (action === "run") {
        const name = raw.name ?? "";
        const timeoutSeconds = raw.timeout_seconds ?? DEFAULT_SCRIPT_TIMEOUT_SECONDS;
        if (!isValidScriptTimeoutSeconds(timeoutSeconds)) {
          return toolError(`Error: timeout_seconds must be a number between ${MIN_SCRIPT_TIMEOUT_SECONDS} and ${MAX_SCRIPT_TIMEOUT_SECONDS}.`);
        }
        const result = await runScriptForAgent(getCurrentAgentId(), name, { timeoutSeconds });
        if (result.error !== undefined) {
          return toolError(`Error: ${result.error}`);
        }
        return toolSuccess(formatScriptRunResult(name, timeoutSeconds, result));
      }

      if (action === "list") {
        const scripts = await listScriptNames();
        return toolSuccess(scripts.length === 0 ? "No scripts." : encodeToToon({ scripts }));
      }

      if (action === "delete") {
        const name = raw.name ?? "";
        const referencingEntryIds = await listCronEntryIdsByScript(pool, name);
        if (referencingEntryIds.length > 0) {
          return toolError(
            `Error: Script '${name}' is referenced by cron entries ${referencingEntryIds.join(", ")}. Update or delete those cron entries first.`,
          );
        }
        return postScriptAction("/scripts/delete", { name }, `Script '${name}' deleted successfully.`);
      }

      return toolError(`Error: unknown action '${action}'. Valid actions: write, edit, read, run, list, delete, help.`);
    },
  };
}
