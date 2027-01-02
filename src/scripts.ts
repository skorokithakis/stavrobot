import { randomBytes } from "crypto";
import http from "http";
import pg from "pg";
import { Type } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { encodeToToon } from "./toon.js";
import { log } from "./log.js";
import { internalFetch, internalHttpRequest } from "./internal-fetch.js";
import { toolError, toolSuccess } from "./tool-result.js";
import { getMainAgentId, listCronEntryIdsByScript, loadAgent } from "./database.js";
import { buildScriptGrantSet } from "./agent/plugins.js";
import { isValidPluginName, isValidToolName, preparePluginToolCall, runPreparedPluginTool } from "./plugin-tools.js";
import type { Config } from "./config.js";
import { runStatelessPrompt } from "./llm.js";

const PLUGIN_RUNNER_BASE_URL = "http://plugin-runner:3003";
export const DEFAULT_SCRIPT_TIMEOUT_SECONDS = 30;
export const MIN_SCRIPT_TIMEOUT_SECONDS = 1;
export const MAX_SCRIPT_TIMEOUT_SECONDS = 300;
const MAX_SCRIPT_REQUEST_BODY_BYTES = 1024 * 1024;
const SCRIPT_SQL_CANCEL_CONNECT_TIMEOUT_MS = 5_000;
const SCRIPT_SQL_CANCEL_QUERY_TIMEOUT_MS = 5_000;
const SCRIPT_SQL_CANCEL_MAX_ATTEMPTS = 3;
const SCRIPT_SQL_CANCEL_RETRY_DELAY_MS = 100;
const SCRIPT_SQL_FORBIDDEN_ERROR = "Only the main agent or a subagent granted this script can execute SQL from a script.";
const SCRIPT_LLM_FORBIDDEN_ERROR = "Only the main agent or a subagent granted this script can call the model from a script.";

// Live per-run tokens, mapping the bearer token a script presents to the agent
// whose run owns it and the script that is running. In memory only, so a restart
// forgets them and a running script gets 401 until the next run.
export interface ScriptRunToken {
  agentId: number;
  scriptName: string;
}

interface ScriptRunState {
  deadline: number;
  cancelListeners: Set<() => void>;
}

const runTokens = new Map<string, ScriptRunToken>();
const runStates = new Map<string, ScriptRunState>();

export function findRunForToken(token: string): ScriptRunToken | undefined {
  return runTokens.get(token);
}

function endScriptRun(token: string): void {
  runTokens.delete(token);
  const state = runStates.get(token);
  runStates.delete(token);
  if (state === undefined) {
    return;
  }
  for (const cancel of state.cancelListeners) {
    cancel();
  }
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

  // A per-run token lets the script call plugin tools and SQL through the app,
  // bound to the agent the run belongs to. It lives exactly as long as this
  // function, and the script receives it only through the plugin-runner
  // environment.
  const token = randomBytes(32).toString("hex");
  const deadline = Date.now() + timeoutSeconds * 1000;
  runTokens.set(token, { agentId, scriptName });
  runStates.set(token, { deadline, cancelListeners: new Set() });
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
    endScriptRun(token);
  }
}

export async function readScriptRequestBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = chunk as Buffer;
    totalBytes += buffer.length;
    if (totalBytes > MAX_SCRIPT_REQUEST_BODY_BYTES) {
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

function findAuthorizedRun(request: http.IncomingMessage): { token: string; run: ScriptRunToken } | null {
  const authHeader = request.headers["authorization"];
  const match = typeof authHeader === "string" ? /^bearer +/i.exec(authHeader) : null;
  if (typeof authHeader !== "string" || match === null) {
    return null;
  }
  const token = authHeader.slice(match[0].length);
  const run = findRunForToken(token);
  return run === undefined ? null : { token, run };
}

async function readJsonObjectBody(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<Record<string, unknown> | null> {
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string" || contentType.split(";")[0].trim().toLowerCase() !== "application/json") {
    sendJson(response, 415, { error: "Content-Type must be application/json" });
    return null;
  }
  let body: string;
  try {
    body = await readScriptRequestBody(request);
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
  return parsedBody as Record<string, unknown>;
}

async function readToolCallBody(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<{ plugin: string; tool: string; parameters: Record<string, unknown> } | null> {
  const parsedBody = await readJsonObjectBody(request, response);
  if (parsedBody === null) {
    return null;
  }
  const { plugin, tool, parameters } = parsedBody;
  if (
    typeof plugin !== "string" || typeof tool !== "string" ||
    typeof parameters !== "object" || parameters === null || Array.isArray(parameters)
  ) {
    sendJson(response, 400, { error: 'Body must have string "plugin" and "tool" fields and a "parameters" object' });
    return null;
  }
  return { plugin, tool, parameters: parameters as Record<string, unknown> };
}

function postgresErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function registerRunCancellation(state: ScriptRunState, cancel: () => void): () => void {
  state.cancelListeners.add(cancel);
  return () => {
    state.cancelListeners.delete(cancel);
  };
}

// Uses a dedicated connection outside the shared pool because pool saturation
// could leave a cancellation query waiting while the query being cancelled
// holds one of the pool's connections.
async function cancelPostgresBackend(pool: pg.Pool, backendPid: number): Promise<boolean> {
  const cancelConfig: pg.ClientConfig = { ...pool.options };
  cancelConfig.password = pool.options.password;
  cancelConfig.connectionTimeoutMillis = SCRIPT_SQL_CANCEL_CONNECT_TIMEOUT_MS;
  cancelConfig.query_timeout = SCRIPT_SQL_CANCEL_QUERY_TIMEOUT_MS;
  const cancelClient = new pg.Client(cancelConfig);
  let connected = false;
  try {
    await cancelClient.connect();
    connected = true;
    const result = await cancelClient.query<{ pg_cancel_backend: boolean }>(
      "SELECT pg_cancel_backend($1)",
      [backendPid],
    );
    return result.rows[0]["pg_cancel_backend"] === true;
  } finally {
    if (connected) {
      await cancelClient.end();
    }
  }
}

function reportScriptSqlError(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  agentId: number,
  error: unknown,
): void {
  const code = postgresErrorCode(error);
  log.warn(`[stavrobot] Script SQL call failed for agent ${agentId}${code === undefined ? "" : ` (${code})`}`);
  if (request.signal.aborted || response.destroyed || response.writableEnded) {
    return;
  }
  sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
}

export async function handleScriptToolCallRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  pool: pg.Pool,
): Promise<void> {
  try {
    const auth = findAuthorizedRun(request);
    if (auth === null) {
      sendUnauthorized(response);
      return;
    }
    const { token } = auth;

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

async function isAuthorizedForScriptSql(queryable: pg.Pool | pg.PoolClient, run: ScriptRunToken): Promise<boolean> {
  if (run.agentId === getMainAgentId()) {
    return true;
  }
  const agent = await loadAgent(queryable, run.agentId);
  if (agent === null) {
    return false;
  }
  return buildScriptGrantSet(agent.allowedTools).has(run.scriptName);
}

export async function handleScriptSqlRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  pool: pg.Pool,
): Promise<void> {
  try {
    // Scheduler entries can be owned by a subagent, so a live run token may
    // belong to one; the main agent and subagents granted the running script
    // may execute SQL.
    const auth = findAuthorizedRun(request);
    if (auth === null) {
      sendUnauthorized(response);
      return;
    }
    if (!(await isAuthorizedForScriptSql(pool, auth.run))) {
      sendJson(response, 403, { error: SCRIPT_SQL_FORBIDDEN_ERROR });
      return;
    }

    const body = await readJsonObjectBody(request, response);
    if (body === null) {
      return;
    }

    const { sql, params } = body;
    if (typeof sql !== "string" || sql.trim() === "") {
      sendJson(response, 400, { error: '"sql" must be a non-empty string' });
      return;
    }
    if (params !== undefined && !Array.isArray(params)) {
      sendJson(response, 400, { error: '"params" must be an array when present' });
      return;
    }
    const queryParams: unknown[] = params ?? [];

    const runState = runStates.get(auth.token);
    if (runState === undefined) {
      sendUnauthorized(response);
      return;
    }
    if (runState.deadline - Date.now() <= 0) {
      sendUnauthorized(response);
      return;
    }
    if (request.signal.aborted) {
      return;
    }

    const client = await pool.connect();
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let removeRequestAbort: (() => void) | undefined;
    let unregisterRunCancellation: (() => void) | undefined;
    try {
      if (request.signal.aborted) {
        return;
      }
      // The token may have ended while the body was read or the connection was
      // acquired; recheck it right before running SQL.
      const run = findRunForToken(auth.token);
      if (run === undefined) {
        sendUnauthorized(response);
        return;
      }
      const remainingBeforeSetup = runState.deadline - Date.now();
      if (remainingBeforeSetup <= 0) {
        sendUnauthorized(response);
        return;
      }

      let backendPid: number;
      try {
        const setup = await client.query(
          "SELECT pg_backend_pid() AS pid, set_config('statement_timeout', $1, false) AS statement_timeout",
          [String(Math.ceil(remainingBeforeSetup))],
        );
        backendPid = Number(setup.rows[0]["pid"]);
      } catch (error) {
        reportScriptSqlError(request, response, run.agentId, error);
        return;
      }

      if (request.signal.aborted) {
        return;
      }
      if (findRunForToken(auth.token) === undefined) {
        sendUnauthorized(response);
        return;
      }
      if (!(await isAuthorizedForScriptSql(client, run))) {
        sendJson(response, 403, { error: SCRIPT_SQL_FORBIDDEN_ERROR });
        return;
      }
      if (request.signal.aborted) {
        return;
      }
      if (findRunForToken(auth.token) === undefined) {
        sendUnauthorized(response);
        return;
      }
      const remaining = runState.deadline - Date.now();
      if (remaining <= 0) {
        sendUnauthorized(response);
        return;
      }

      log.info(`[stavrobot] Script SQL call for agent ${run.agentId}`);
      let queryPending = true;
      let cancellationRequested = false;
      const cancelQuery = (): void => {
        if (cancellationRequested) {
          return;
        }
        cancellationRequested = true;
        void (async () => {
          let lastFailureCode: string | undefined;
          for (let attempt = 1; attempt <= SCRIPT_SQL_CANCEL_MAX_ATTEMPTS; attempt++) {
            if (!queryPending) {
              return;
            }
            let cancelled = false;
            let failureCode: string | undefined;
            try {
              cancelled = await cancelPostgresBackend(pool, backendPid);
            } catch (error) {
              failureCode = postgresErrorCode(error);
            }
            lastFailureCode = failureCode;
            if (cancelled || !queryPending) {
              return;
            }
            if (attempt < SCRIPT_SQL_CANCEL_MAX_ATTEMPTS) {
              await new Promise<void>((resolve) => setTimeout(resolve, SCRIPT_SQL_CANCEL_RETRY_DELAY_MS));
            }
          }
          if (queryPending) {
            log.warn(
              `[stavrobot] Could not cancel script SQL query for agent ${run.agentId}` +
                `${lastFailureCode === undefined ? "" : ` (${lastFailureCode})`}`,
            );
          }
        })();
      };
      const onRequestAbort = (): void => cancelQuery();
      request.signal.addEventListener("abort", onRequestAbort, { once: true });
      removeRequestAbort = () => request.signal.removeEventListener("abort", onRequestAbort);
      unregisterRunCancellation = registerRunCancellation(runState, cancelQuery);
      deadlineTimer = setTimeout(cancelQuery, remaining);

      try {
        const executed = await client.query(sql.trim(), queryParams);
        // The simple query protocol returns an array when the SQL contains
        // several statements; report the last statement's result.
        const result = Array.isArray(executed) ? executed[executed.length - 1] : executed;
        if (!request.signal.aborted && !response.destroyed && !response.writableEnded) {
          sendJson(response, 200, { rowCount: result.rowCount ?? 0, rows: result.rows });
        }
      } catch (error) {
        reportScriptSqlError(request, response, run.agentId, error);
      } finally {
        queryPending = false;
      }
    } finally {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
      }
      if (removeRequestAbort !== undefined) {
        removeRequestAbort();
      }
      if (unregisterRunCancellation !== undefined) {
        unregisterRunCancellation();
      }
      // Statements such as BEGIN or SET leave session state on the connection,
      // so it must be destroyed instead of returned to the pool.
      client.release(true);
    }
  } catch (error) {
    log.error("[stavrobot] Error handling script SQL request:", error);
    const message = error instanceof Error ? error.message : String(error);
    sendJson(response, 500, { error: message });
  }
}

export async function handleScriptLlmRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  pool: pg.Pool,
  config: Config,
): Promise<void> {
  try {
    const auth = findAuthorizedRun(request);
    if (auth === null) {
      sendUnauthorized(response);
      return;
    }
    if (!(await isAuthorizedForScriptSql(pool, auth.run))) {
      sendJson(response, 403, { error: SCRIPT_LLM_FORBIDDEN_ERROR });
      return;
    }

    const body = await readJsonObjectBody(request, response);
    if (body === null) {
      return;
    }

    const { prompt, system, model, schema } = body;
    if (typeof prompt !== "string" || prompt.trim() === "") {
      sendJson(response, 400, { error: '"prompt" must be a non-empty string' });
      return;
    }
    if (system !== undefined && typeof system !== "string") {
      sendJson(response, 400, { error: '"system" must be a string when present' });
      return;
    }
    if (model !== undefined && (typeof model !== "string" || model.trim() === "")) {
      sendJson(response, 400, { error: '"model" must be a non-empty string when present' });
      return;
    }

    const runState = runStates.get(auth.token);
    if (runState === undefined) {
      sendUnauthorized(response);
      return;
    }
    if (runState.deadline - Date.now() <= 0) {
      sendUnauthorized(response);
      return;
    }
    if (request.signal.aborted) {
      return;
    }
    const run = findRunForToken(auth.token);
    if (run === undefined) {
      sendUnauthorized(response);
      return;
    }
    if (!(await isAuthorizedForScriptSql(pool, run))) {
      sendJson(response, 403, { error: SCRIPT_LLM_FORBIDDEN_ERROR });
      return;
    }
    if (request.signal.aborted) {
      return;
    }
    if (findRunForToken(auth.token) === undefined) {
      sendUnauthorized(response);
      return;
    }
    const remaining = runState.deadline - Date.now();
    if (remaining <= 0) {
      sendUnauthorized(response);
      return;
    }

    log.info(`[stavrobot] Script LLM call for agent ${run.agentId}`);
    const controller = new AbortController();
    const onRequestAbort = (): void => {
      controller.abort();
    };
    request.signal.addEventListener("abort", onRequestAbort, { once: true });
    if (request.signal.aborted) {
      controller.abort();
    }
    const unregisterRunCancellation = registerRunCancellation(runState, () => controller.abort());
    const deadlineTimer = setTimeout(() => controller.abort(), remaining);
    try {
      const result = await runStatelessPrompt(config, {
        prompt,
        system,
        model,
        schema,
        signal: controller.signal,
      });
      if (request.signal.aborted || response.destroyed || response.writableEnded) {
        return;
      }
      sendJson(response, 200, { result });
    } catch (error) {
      if (request.signal.aborted || response.destroyed || response.writableEnded) {
        return;
      }
      if (error instanceof Error && error.name === "AbortError") {
        sendUnauthorized(response);
        return;
      }
      const message = error instanceof Error ? error.message : "Model request failed.";
      if (message === "Model request failed." || message === "Model authentication failed.") {
        log.warn(`[stavrobot] Script LLM call failed for agent ${run.agentId}`);
        sendJson(response, 502, { error: message });
        return;
      }
      sendJson(response, 400, { error: message });
    } finally {
      clearTimeout(deadlineTimer);
      request.signal.removeEventListener("abort", onRequestAbort);
      unregisterRunCancellation();
    }
  } catch {
    if (request.signal.aborted || response.destroyed || response.writableEnded) {
      return;
    }
    log.error("[stavrobot] Error handling script LLM request");
    sendJson(response, 500, { error: "Internal server error" });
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

export async function readScriptContent(name: string): Promise<{ content: string } | { error: string }> {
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
- run: name, timeout_seconds? (1-300, default 30). Empty stdout means a cron run of this script would not notify the agent; non-zero exit is reported as a failure. Run a script manually with this before scheduling it, and check its output and side effects.
- list: names. delete: name and data. help: this help.
Rules: one executable file; the shebang selects the runtime; the working directory is a persistent data directory for state. Scripts take no parameters and no secrets. stdout is the message to the agent. Print nothing when there is nothing to report. Each stream caps at 1 MB; over it stops the run with no exit code and a stderr limit line. write and edit run a syntax check; a failure is returned as a warning and the file is still saved. Plugin tool, model and SQL calls have real, immediate effects; there is no dry run.
Python helpers: Python scripts can import the bundled standard-library-only stavrobot module (no dependency needed). stavrobot.sql(sql, params=None) returns {"rowCount", "rows"}; stavrobot.llm(prompt, system=None, model=None, schema=None) returns a string, or parsed JSON when schema is given; stavrobot.plugin(plugin, tool, parameters=None) returns the tool output string. Each helper posts to the matching /api/scripts/ endpoint with STAVROBOT_API_URL and STAVROBOT_TOKEN, raises RuntimeError with the HTTP status and error text on failure, and never includes the token. The module is available only in standalone script runs, not plugin runs.
Plugin tools: POST \${STAVROBOT_API_URL}/api/scripts/tool-call with "Authorization: Bearer \${STAVROBOT_TOKEN}" and JSON {"plugin","tool","parameters"}. 200 {"output"}; otherwise {"error"} (pending approval is HTTP 409, retry later). Async/MCP and file-parameter tools are refused; output files are not delivered.
Database: POST \${STAVROBOT_API_URL}/api/scripts/sql with "Authorization: Bearer \${STAVROBOT_TOKEN}" and JSON {"sql", "params"}. params is optional; bound values replace $1, $2, ... in sql. 200 {"rowCount", "rows"}; otherwise {"error"}. Reads and writes are allowed and run immediately, with no dry run. Runs of the main agent and runs of a subagent granted this exact script with manage_scripts.<name> can execute SQL; any other run gets HTTP 403. SQL runs with the app's full database privileges, including the ability to change permission records. The grant is rechecked at every tool dispatch and again over the request's database connection immediately before the SQL runs; the token is rechecked before the SQL runs, and a token from an ended run or past its deadline gets HTTP 401. Each request uses its own database connection, destroyed afterwards, so session state such as SET does not carry over; an explicit transaction can only cover statements within one request. In-flight SQL is cancelled best-effort if the run ends, its deadline passes or the caller disconnects: cancellation is retried a bounded number of times while the query is pending, with the run deadline as a backstop, but a statement may still complete before cancellation takes effect. Never print or log the token.
Model: POST \${STAVROBOT_API_URL}/api/scripts/llm with "Authorization: Bearer \${STAVROBOT_TOKEN}" and JSON {"prompt","system"?,"model"?,"schema"?}. prompt must be a non-empty string, system a string, model a non-empty model ID from the configured provider. Model selection stays within the configured provider and endpoint; there is no fallback or routing to another provider, and an unknown model is refused. The call runs one stateless user message with the configured credentials and no tools, and does not create an agent turn or change conversation history. Without schema, 200 {"result": "<text>"}. With schema, the model must return raw JSON only (no code fences) that matches the JSON Schema (draft-07; object or boolean; local references only, remote references are not fetched; format is not validated; unsupported $schema such as 2020-12 and $async are rejected), and 200 {"result": <parsed value>}; invalid JSON or a mismatch is HTTP 400. A malformed body or schema is HTTP 400. Provider or authentication failure is HTTP 502 with a safe message ("Model request failed." or "Model authentication failed."). Runs of the main agent and runs of a subagent granted this exact script with manage_scripts.<name> can call the model; any other run gets HTTP 403. The grant is rechecked before dispatch, the token and deadline are rechecked on each request, and a token from an ended run or past its deadline gets HTTP 401. An in-flight model call is cancelled if the run ends, its deadline passes or the caller disconnects. Requests are capped at 1 MiB. The run timeout (1-300 seconds, default 30) also limits this call; it inherits the remaining run time.
Delegation: a subagent can be granted access to named scripts with allowed_tools entries "manage_scripts.<name>" via manage_agents. A granted subagent can write, read, edit, run and list only its granted scripts, and use help; it cannot delete scripts or see other scripts. Scheduling a script on a cron entry is controlled by manage_cron, and only the main agent can set it. Grants persist until removed from allowed_tools with manage_agents update, and revocation takes effect at execution. Do not grant scripts to communications agents that talk to outside people, groups, or other bots: editing a granted script gives full database authority, including the ability to change permission records, and can change future privileged runs.
Examples:
\`\`\`python
#!/usr/bin/env -S uv run --script
# /// script
# dependencies = []
# ///
import stavrobot
rows = stavrobot.sql("SELECT id, note FROM items WHERE status = $1 ORDER BY id LIMIT $2", ["open", 10])["rows"]
for row in rows:
    print(f"{row['id']}: {row['note']}")
answer = stavrobot.llm("Reply with a short greeting.", system="Be concise.")
data = stavrobot.llm(
    "Extract the title.",
    schema={"type": "object", "properties": {"title": {"type": "string"}}, "required": ["title"]},
)
print(answer)
print(data["title"])
# model is optional and must name a model from the configured provider.
# For an Anthropic setup, for example: model="claude-haiku-4-5".
print(stavrobot.plugin("myplugin", "mytool", {"query": "example"}))
\`\`\`
\`\`\`python
#!/usr/bin/env -S uv run --script
# /// script
# dependencies = ["requests"]
# ///
import os, requests
base = os.environ["STAVROBOT_API_URL"]
headers = {"Authorization": f"Bearer {os.environ['STAVROBOT_TOKEN']}"}
for path, payload in [
    ("/api/scripts/sql", {"sql": "SELECT id, note FROM items WHERE status = $1", "params": ["open"]}),
    ("/api/scripts/llm", {"prompt": "Say hi"}),
    ("/api/scripts/tool-call", {"plugin": "myplugin", "tool": "mytool", "parameters": {}}),
]:
    response = requests.post(f"{base}{path}", headers=headers, json=payload)
    if not response.ok:
        raise SystemExit(response.json()["error"])
    print(response.json())
\`\`\``;

export function createManageScriptsTool(pool: pg.Pool, getCurrentAgentId: () => number): AgentTool {
  return {
    name: "manage_scripts",
    label: "Manage scripts",
    description:
      "Write, edit, read, run, list, or delete standalone scripts. Scripts are single executable files for recurring checks and other work that should not wake the agent unless there is something to report. A script can call plugin tools, execute parameterized SQL against the database, and make stateless model calls. Python scripts can import the bundled stavrobot module (sql, llm, plugin) or call the same HTTP endpoints directly. The main agent can do so for any script, and a subagent only for scripts granted with manage_scripts.<name>. All three calls use the script's per-run token and run timeout. Do not grant scripts to communications agents that talk to outside people, groups, or other bots: editing a granted script gives full database authority, including the ability to change permission records, and can change future privileged runs. Use the 'help' action for the authoring guide.",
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
