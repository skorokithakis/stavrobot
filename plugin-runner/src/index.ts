import { createHash, timingSafeEqual } from "crypto";
import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

import {
  loadBundles,
  getBundles,
  findBundle,
  findTool,
  resolveConfigSchema,
} from "./bundle-registry.js";
import { readPluginConfig } from "./plugin-config.js";
import { readPluginPermissions } from "./plugin-permissions.js";
import { callTool, connect, translateCallToolResult } from "./mcp-client.js";
import { getPluginUserIds } from "./plugin-user.js";
import {
  runScript,
  scanRunOutputDir,
  postCallback,
  setAppPassword,
  isTransportedFile,
  createRunTempDir,
  getRunInputDir,
  getRunOutputDir,
  handOffRunInputDir,
  removeRunTempDir,
  removeLegacyPluginTempDir,
  removeStaleRunTempDirs,
  TOOL_TIMEOUT_MS,
  ASYNC_TIMEOUT_MS,
  MAX_FILE_TRANSPORT_BYTES,
} from "./script-runner.js";
import {
  handleInstall,
  handleUpdate,
  handleRemove,
  handleCreate,
  handleAddMcp,
  handleConfigure,
  migrateExistingPlugins,
  migrateGitInstalledMarkers,
  backfillGitRepositories,
  isEditable,
  getGitRepository,
} from "./plugin-lifecycle.js";
import {
  handleListScripts,
  handleReadScript,
  handleWriteScript,
  handleRunStoredScript,
  handleDeleteScript,
  migrateExistingScripts,
} from "./scripts.js";
import type { TransportedFile, ScriptResult } from "./script-runner.js";
import type { LoadedBundle } from "./bundle-registry.js";

const CONFIG_TOML_PATH = "/root/config/config.toml";
const INSTRUCTIONS_MAX_LENGTH = 5000;
const SYNC_CALL_TIMED_OUT = Symbol("sync-call-timed-out");

async function waitForSyncCall<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | typeof SYNC_CALL_TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof SYNC_CALL_TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(SYNC_CALL_TIMED_OUT), timeoutMs);
  });

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

// Returns false and writes a 403 when the plugin is disabled or the tool is not
// in its permissions list.
function checkToolPermissions(
  bundleName: string,
  bundleDir: string,
  toolName: string,
  response: http.ServerResponse,
): boolean {
  // Read permissions fresh on every call so changes take effect without a
  // restart. A missing file means the plugin has never been restricted, and
  // an unreadable or malformed one denies the call.
  const permissions = readPluginPermissions(path.dirname(bundleDir), bundleName) ?? ["*"];

  if (permissions.length === 0) {
    console.log(`[stavrobot-plugin-runner] Tool ${bundleName}/${toolName} rejected: plugin is disabled`);
    response.writeHead(403, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Plugin is disabled" }));
    return false;
  }

  if (!permissions.includes("*") && !permissions.includes(toolName)) {
    console.log(`[stavrobot-plugin-runner] Tool ${bundleName}/${toolName} rejected: not in permissions list`);
    response.writeHead(403, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Tool not permitted" }));
    return false;
  }

  return true;
}

// Loaded once at startup. The process refuses to start if the password cannot be read.
let appPassword: string | undefined;

async function readRequestBody(
  request: http.IncomingMessage,
  maxBytes: number = 50 * 1024 * 1024,
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    totalBytes += (chunk as Buffer).length;
    if (totalBytes > maxBytes) {
      request.destroy();
      throw new Error("Request body too large");
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

function loadAppPassword(): void {
  const content = fs.readFileSync(CONFIG_TOML_PATH, "utf-8");
  const match = content.match(/^password\s*=\s*"([^"]+)"$/m);
  if (match === null) {
    throw new Error("No password field found in config.toml; refusing to start");
  }
  appPassword = match[1];
  setAppPassword(appPassword);
  console.log("[stavrobot-plugin-runner] App password loaded from config.toml");
}

// This endpoint returns config values that may contain secrets (API keys, tokens).
// It must never be exposed to the LLM agent — only the admin UI may call it.
// Auth is enforced uniformly at the handleRequest level.
function handleGetBundleConfig(bundleName: string, response: http.ServerResponse): void {
  loadBundles();

  const bundle = findBundle(bundleName);
  if (bundle === null) {
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Bundle not found" }));
    return;
  }

  // The app renders one input per field from this schema, so resolve the
  // effective type here rather than making the app repeat the legacy rules.
  const schema = resolveConfigSchema(bundleName, bundle.manifest.config);
  const configPath = path.join(bundle.bundleDir, "config.json");
  const values = readPluginConfig(configPath) ?? {};

  console.log(`[stavrobot-plugin-runner] Returning config for bundle "${bundleName}"`);
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ schema, values }));
}

// An MCP plugin is never git-installed, so it has no repository even if a
// marker file was left behind for its name by a plugin that was removed by
// hand. Editable plugins and plugins whose marker holds no URL report nothing
// as well, so callers can rely on the field being a usable URL.
function repositoryField(bundle: LoadedBundle): { repository?: string } {
  const repository = bundle.type === "mcp" ? undefined : getGitRepository(bundle.manifest.name);
  return repository === undefined ? {} : { repository };
}

function handleListBundles(response: http.ServerResponse): void {
  loadBundles();

  const result = getBundles().map((bundle) => ({
    name: bundle.manifest.name,
    description: bundle.manifest.description,
    type: bundle.type,
    editable: bundle.type === "mcp" ? false : isEditable(bundle.manifest.name),
    permissions: bundle.permissions,
    ...repositoryField(bundle),
  }));

  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ plugins: result }));
}

async function handleGetBundle(bundleName: string, response: http.ServerResponse): Promise<void> {
  loadBundles();

  const bundle = findBundle(bundleName);
  if (bundle === null) {
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Bundle not found" }));
    return;
  }

  let connectionError: string | undefined;
  if (bundle.type === "mcp") {
    try {
      await connect(bundleName);
    } catch (error) {
      connectionError = error instanceof Error ? error.message : String(error);
      console.warn(
        `[stavrobot-plugin-runner] Could not connect MCP server for "${bundleName}": ${connectionError}`
      );
    }
    loadBundles();
  }

  const currentBundle = findBundle(bundleName) ?? bundle;

  const tools = currentBundle.tools.map((tool) => {
    // Omit the entrypoint from the tool manifest in the response — it's an
    // implementation detail that callers don't need.
    const { entrypoint: _entrypoint, ...rest } = tool.manifest;
    return rest;
  });

  const responseBody: Record<string, unknown> = {
    name: currentBundle.manifest.name,
    description: currentBundle.manifest.description,
    type: currentBundle.type,
    editable: currentBundle.type === "mcp" ? false : isEditable(currentBundle.manifest.name),
    permissions: currentBundle.permissions,
    tools,
    ...repositoryField(currentBundle),
  };

  if (currentBundle.manifest.instructions !== undefined) {
    responseBody["instructions"] = currentBundle.manifest.instructions.slice(0, INSTRUCTIONS_MAX_LENGTH);
  }

  if (connectionError !== undefined) {
    responseBody["error"] = connectionError;
  }

  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify(responseBody));
}

async function handleRunMcpTool(
  bundleName: string,
  toolName: string,
  body: string,
  response: http.ServerResponse,
): Promise<void> {
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body);
  } catch {
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Body must be a JSON object" }));
    return;
  }

  if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Body must be a JSON object" }));
    return;
  }

  const args = parsedBody as Record<string, unknown>;
  const source = `plugin:${bundleName}/${toolName}`;

  console.log(`[stavrobot-plugin-runner] Running MCP tool: ${bundleName}/${toolName}`);

  const controller = new AbortController();
  let totalTimedOut = false;
  const totalTimer = setTimeout(() => {
    totalTimedOut = true;
    controller.abort();
  }, ASYNC_TIMEOUT_MS);

  // The call starts once; the sync wait and the async continuation share the
  // same in-flight request.
  const callPromise = callTool(bundleName, toolName, args, {
    signal: controller.signal,
    timeoutMs: ASYNC_TIMEOUT_MS,
  });

  let syncResult: Awaited<typeof callPromise> | typeof SYNC_CALL_TIMED_OUT;
  try {
    syncResult = await waitForSyncCall(callPromise, TOOL_TIMEOUT_MS);
  } catch (error) {
    clearTimeout(totalTimer);
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`[stavrobot-plugin-runner] MCP tool ${bundleName}/${toolName} failed: ${errorMessage}`);
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ success: false, error: errorMessage }));
    return;
  }

  if (syncResult !== SYNC_CALL_TIMED_OUT) {
    clearTimeout(totalTimer);
    const translated = translateCallToolResult(syncResult);

    if (!translated.success) {
      console.error(`[stavrobot-plugin-runner] MCP tool ${bundleName}/${toolName} failed: ${translated.error}`);
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ success: false, error: translated.error }));
      return;
    }

    const responseBody: Record<string, unknown> = { success: true, output: translated.output };
    if (translated.files.length > 0) {
      responseBody["files"] = translated.files;
    }

    console.log(`[stavrobot-plugin-runner] MCP tool ${bundleName}/${toolName} completed successfully`);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(responseBody));
    return;
  }

  console.log(`[stavrobot-plugin-runner] MCP tool ${bundleName}/${toolName} still running; responding 202`);
  response.writeHead(202, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ status: "running" }));

  void (async (): Promise<void> => {
    try {
      const asyncResult = await callPromise;
      clearTimeout(totalTimer);
      const translated = translateCallToolResult(asyncResult);

      if (translated.success) {
        console.log(
          `[stavrobot-plugin-runner] Async MCP tool ${bundleName}/${toolName} completed successfully`
        );
        await postCallback(
          source,
          `The run of tool "${toolName}" (plugin "${bundleName}") returned:\n\`\`\`\n${translated.output}\n\`\`\``,
          translated.files,
        );
        return;
      }

      console.error(
        `[stavrobot-plugin-runner] Async MCP tool ${bundleName}/${toolName} failed: ${translated.error}`
      );
      await postCallback(
        source,
        `The run of tool "${toolName}" (plugin "${bundleName}") failed:\n\`\`\`\n${translated.error}\n\`\`\``
      );
    } catch (error) {
      clearTimeout(totalTimer);
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorText = totalTimedOut
        ? `Tool "${toolName}" (plugin "${bundleName}") exceeded the timeout of ${ASYNC_TIMEOUT_MS / 1000} seconds`
        : errorMessage;
      console.error(`[stavrobot-plugin-runner] Async MCP tool ${bundleName}/${toolName} failed: ${errorText}`);
      await postCallback(
        source,
        `The run of tool "${toolName}" (plugin "${bundleName}") failed:\n\`\`\`\n${errorText}\n\`\`\``
      );
    }
  })();
}

export async function handleRunTool(
  bundleName: string,
  toolName: string,
  request: http.IncomingMessage,
  response: http.ServerResponse
): Promise<void> {
  loadBundles();

  let bundle = findBundle(bundleName);
  if (bundle === null) {
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Bundle not found" }));
    return;
  }

  if (bundle.type === "mcp") {
    // A disabled or non-permitted MCP tool must not start its server, so the
    // permissions check runs before connecting.
    if (!checkToolPermissions(bundleName, bundle.bundleDir, toolName, response)) {
      return;
    }

    // Tool manifests for MCP bundles are empty until the server has been
    // contacted, so connect before the shared tool lookup.
    try {
      await connect(bundleName);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(`[stavrobot-plugin-runner] Could not connect MCP server for "${bundleName}": ${errorMessage}`);
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ success: false, error: `Could not connect to MCP server: ${errorMessage}` }));
      return;
    }
    loadBundles();
    bundle = findBundle(bundleName) ?? bundle;
  }

  const tool = findTool(bundle, toolName);
  if (tool === null) {
    const availableTools = bundle.tools
      .map((t) => {
        const params = Object.entries(t.manifest.parameters)
          .map(([name, schema]) => `${name}: ${schema.type}`)
          .join(", ");
        return params.length > 0 ? `${t.manifest.name} (${params})` : t.manifest.name;
      })
      .join(", ");
    const availablePart = availableTools.length > 0 ? ` Available tools: ${availableTools}` : "";
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: `Tool not found.${availablePart}` }));
    return;
  }

  // MCP bundles already checked permissions before connecting.
  if (bundle.type !== "mcp" && !checkToolPermissions(bundleName, bundle.bundleDir, toolName, response)) {
    return;
  }

  const body = await readRequestBody(request);

  if (bundle.type === "mcp") {
    await handleRunMcpTool(bundleName, toolName, body, response);
    return;
  }

  const { toolDir, manifest } = tool;

  console.log(
    `[stavrobot-plugin-runner] Running tool: ${bundleName}/${toolName}, entrypoint: ${manifest.entrypoint}, async: ${manifest.async === true}`
  );

  const entrypoint = path.join(toolDir, manifest.entrypoint);
  const { uid, gid } = getPluginUserIds(bundleName);

  const runTempDir = createRunTempDir(uid, gid);
  const inputDir = getRunInputDir(runTempDir);
  const outputDir = getRunOutputDir(runTempDir);

  // Every early return after this point must remove the run temp directory.
  const failRun = (statusCode: number, body: Record<string, unknown>): void => {
    removeRunTempDir(runTempDir);
    response.writeHead(statusCode, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
  };

  const finishRun = (): void => {
    removeRunTempDir(runTempDir);
    removeLegacyPluginTempDir(bundleName);
  };

  // Attempt to parse the body as JSON and materialize any file parameters into
  // the run's input directory. If parsing fails, pass the raw body through
  // unchanged so non-JSON tools continue to work.
  let stdinBody = body;
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body);
  } catch {
    parsedBody = null;
  }

  if (typeof parsedBody === "object" && parsedBody !== null) {
    const params = parsedBody as Record<string, unknown>;
    const fileEntries = Object.entries(params).filter(([, value]) => isTransportedFile(value)) as [string, TransportedFile][];

    if (fileEntries.length > 0) {
      // Reject if the total decoded size of all input files exceeds the limit.
      let totalBytes = 0;
      for (const [, file] of fileEntries) {
        totalBytes += Buffer.byteLength(file.data, "base64");
      }

      if (totalBytes > MAX_FILE_TRANSPORT_BYTES) {
        failRun(413, { error: "Input files exceed the maximum allowed size" });
        return;
      }

      try {
        for (const [paramName, file] of fileEntries) {
          const filePath = path.join(inputDir, file.filename);
          // Reject filenames that escape the input directory (e.g. "../../../etc/passwd").
          if (!filePath.startsWith(inputDir + path.sep) && filePath !== inputDir) {
            failRun(400, { error: `Invalid filename in file parameter "${paramName}"` });
            return;
          }
          const fileData = Buffer.from(file.data, "base64");
          fs.writeFileSync(filePath, fileData);
          params[paramName] = filePath;
          console.log(`[stavrobot-plugin-runner] Materialized input file for param "${paramName}": ${filePath} (${fileData.length} bytes)`);
        }
        stdinBody = JSON.stringify(params);
      } catch (error) {
        removeRunTempDir(runTempDir);
        throw error;
      }
    }

    // Validate parameters: reject unknown keys and wrong types. File params are
    // already materialized to path strings at this point, so skip type-checking
    // them — the file handling code above already validated their structure.
    const schema = manifest.parameters;

    for (const key of Object.keys(params)) {
      if (!(key in schema)) {
        failRun(400, {
          error: `Unknown parameter: "${key}"`,
          parameters: schema,
        });
        return;
      }
    }

    for (const [key, paramSchema] of Object.entries(schema)) {
      if (!(key in params)) {
        continue;
      }
      const value = params[key];
      const expectedType = paramSchema.type;

      if (expectedType === "file") {
        // File params have already been materialized to path strings; skip type check.
        continue;
      }

      let typeOk: boolean;
      if (expectedType === "string") {
        typeOk = typeof value === "string";
      } else if (expectedType === "number") {
        typeOk = typeof value === "number";
      } else if (expectedType === "integer") {
        typeOk = typeof value === "number" && Number.isInteger(value);
      } else if (expectedType === "boolean") {
        typeOk = typeof value === "boolean";
      } else {
        // Unknown type in schema — skip validation for forward compatibility.
        typeOk = true;
      }

      if (!typeOk) {
        failRun(400, {
          error: `Parameter "${key}" must be of type "${expectedType}"`,
          parameters: schema,
        });
        return;
      }
    }
  }

  // The input directory is created root-owned and stays that way while input
  // files are written into it, so a lingering process from an earlier run of
  // this plugin cannot plant a symlink for the root runner to follow. Hand it
  // to the plugin user only now, immediately before the script starts.
  try {
    handOffRunInputDir(runTempDir, uid, gid);
  } catch (error) {
    removeRunTempDir(runTempDir);
    throw error;
  }

  if (manifest.async === true) {
    response.writeHead(202, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ status: "running" }));

    void (async (): Promise<void> => {
      const source = `plugin:${bundleName}/${toolName}`;
      let result: ScriptResult;
      try {
        result = await runScript(entrypoint, toolDir, uid, gid, stdinBody, ASYNC_TIMEOUT_MS, runTempDir);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        console.error(`[stavrobot-plugin-runner] Async tool ${bundleName}/${toolName} threw unexpectedly: ${errorMessage}`);
        finishRun();
        await postCallback(
          source,
          `The run of tool "${toolName}" (plugin "${bundleName}") failed:\n\`\`\`\n${errorMessage}\n\`\`\``
        );
        return;
      }

      let files: TransportedFile[] = [];
      let outputError: string | undefined;
      try {
        if (result.success) {
          files = scanRunOutputDir(outputDir, bundleName);
        }
      } catch (error) {
        outputError = error instanceof Error ? error.message : String(error);
        console.error(
          `[stavrobot-plugin-runner] Failed to collect output files for async tool ${bundleName}/${toolName}: ${outputError}`
        );
      } finally {
        finishRun();
      }

      if (outputError !== undefined) {
        await postCallback(
          source,
          `The run of tool "${toolName}" (plugin "${bundleName}") failed:\n\`\`\`\n${outputError}\n\`\`\``
        );
        return;
      }

      if (result.success) {
        console.log(`[stavrobot-plugin-runner] Async tool ${bundleName}/${toolName} completed successfully`);
        await postCallback(
          source,
          `The run of tool "${toolName}" (plugin "${bundleName}") returned:\n\`\`\`\n${result.output}\n\`\`\``,
          files,
        );
      } else {
        // Distinguish timeout from other failures for a clearer error message.
        const errorText = result.timedOut === true
          ? `Tool "${toolName}" (plugin "${bundleName}") exceeded the timeout of ${ASYNC_TIMEOUT_MS / 1000} seconds`
          : (result.error ?? result.output);
        console.error(`[stavrobot-plugin-runner] Async tool ${bundleName}/${toolName} failed: ${errorText}`);
        await postCallback(
          source,
          `The run of tool "${toolName}" (plugin "${bundleName}") failed:\n\`\`\`\n${errorText}\n\`\`\``
        );
      }
    })();

    return;
  }

  let result: ScriptResult;
  let files: TransportedFile[] = [];
  let outputError: string | undefined;
  try {
    result = await runScript(entrypoint, toolDir, uid, gid, stdinBody, TOOL_TIMEOUT_MS, runTempDir);
    if (result.success) {
      try {
        files = scanRunOutputDir(outputDir, bundleName);
      } catch (error) {
        outputError = error instanceof Error ? error.message : String(error);
      }
    }
  } finally {
    finishRun();
  }

  if (outputError !== undefined) {
    console.error(
      `[stavrobot-plugin-runner] Failed to collect output files for tool ${bundleName}/${toolName}: ${outputError}`
    );
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ success: false, error: `Failed to collect output files: ${outputError}` }));
    return;
  }

  if (!result.success) {
    if (result.spawnFailed === true) {
      console.error(`[stavrobot-plugin-runner] Tool ${bundleName}/${toolName} failed to spawn: ${result.error}`);
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ success: false, error: result.error }));
      return;
    }

    if (result.timedOut === true) {
      console.error(`[stavrobot-plugin-runner] Tool ${bundleName}/${toolName} timed out after ${TOOL_TIMEOUT_MS}ms`);
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ success: false, error: "Tool execution timed out" }));
      return;
    }

    // Include both streams: the script may write error details to stdout
    // (e.g., JSON error objects) while uv or other tooling writes to stderr.
    console.error(`[stavrobot-plugin-runner] Tool ${bundleName}/${toolName} failed: ${result.error}`);
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ success: false, error: result.error }));
    return;
  }

  let output: unknown;
  try {
    output = JSON.parse(result.output);
  } catch {
    output = result.output;
  }

  console.log(`[stavrobot-plugin-runner] Tool ${bundleName}/${toolName} completed successfully`);
  response.writeHead(200, { "Content-Type": "application/json" });

  const responseBody: Record<string, unknown> = { success: true, output };
  if (files.length > 0) {
    console.log(`[stavrobot-plugin-runner] Tool ${bundleName}/${toolName} produced ${files.length} file(s) for transport`);
    responseBody["files"] = files;
  }

  response.end(JSON.stringify(responseBody));
}

async function handleRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const url = request.url ?? "/";
  const method = request.method ?? "GET";

  console.log(`[stavrobot-plugin-runner] ${method} ${url}`);

  if (appPassword === undefined) {
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Server misconfigured: no password set" }));
    return;
  }

  const authHeader = request.headers["authorization"];
  const expectedCredentials = Buffer.from(`:${appPassword}`).toString("base64");
  const providedCredentials =
    typeof authHeader === "string" && authHeader.startsWith("Basic ")
      ? authHeader.slice("Basic ".length)
      : "";
  // Compare sha256 digests so the buffers passed to timingSafeEqual are always
  // the same length (it throws on length mismatch) and the comparison runs in
  // constant time to avoid timing-based credential recovery.
  const providedDigest = createHash("sha256").update(providedCredentials).digest();
  const expectedDigest = createHash("sha256").update(expectedCredentials).digest();
  if (!timingSafeEqual(providedDigest, expectedDigest)) {
    response.writeHead(401, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Unauthorized" }));
    return;
  }

  try {
    if (method === "GET" && url === "/bundles") {
      handleListBundles(response);
      return;
    }

    const getBundleMatch = url.match(/^\/bundles\/([^/]+)$/);
    if (method === "GET" && getBundleMatch !== null) {
      await handleGetBundle(getBundleMatch[1], response);
      return;
    }

    const getBundleConfigMatch = url.match(/^\/bundles\/([^/]+)\/config$/);
    if (method === "GET" && getBundleConfigMatch !== null) {
      handleGetBundleConfig(getBundleConfigMatch[1], response);
      return;
    }

    const runToolMatch = url.match(/^\/bundles\/([^/]+)\/tools\/([^/]+)\/run$/);
    if (method === "POST" && runToolMatch !== null) {
      await handleRunTool(runToolMatch[1], runToolMatch[2], request, response);
      return;
    }

    if (method === "POST" && url === "/create") {
      await handleCreate(request, response, readRequestBody);
      return;
    }

    if (method === "POST" && url === "/add-mcp") {
      await handleAddMcp(request, response, readRequestBody);
      return;
    }

    if (method === "POST" && url === "/install") {
      await handleInstall(request, response, readRequestBody);
      return;
    }

    if (method === "POST" && url === "/update") {
      await handleUpdate(request, response, readRequestBody);
      return;
    }

    if (method === "POST" && url === "/remove") {
      await handleRemove(request, response, readRequestBody);
      return;
    }

    if (method === "POST" && url === "/configure") {
      await handleConfigure(request, response, readRequestBody);
      return;
    }

    if (method === "GET" && url === "/scripts") {
      handleListScripts(response);
      return;
    }

    if (method === "POST" && url === "/scripts/read") {
      await handleReadScript(request, response, readRequestBody);
      return;
    }

    if (method === "POST" && url === "/scripts/write") {
      await handleWriteScript(request, response, readRequestBody);
      return;
    }

    if (method === "POST" && url === "/scripts/run") {
      await handleRunStoredScript(request, response, readRequestBody);
      return;
    }

    if (method === "POST" && url === "/scripts/delete") {
      await handleDeleteScript(request, response, readRequestBody);
      return;
    }

    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Not found" }));
  } catch (error) {
    console.error("[stavrobot-plugin-runner] Error handling request:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: errorMessage }));
  }
}

async function main(): Promise<void> {
  loadAppPassword();
  removeStaleRunTempDirs();
  migrateExistingPlugins();
  migrateExistingScripts();
  migrateGitInstalledMarkers();
  backfillGitRepositories();
  loadBundles();

  const server = http.createServer((request: http.IncomingMessage, response: http.ServerResponse): void => {
    handleRequest(request, response);
  });

  const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 3003;
  server.listen(port, () => {
    console.log(`[stavrobot-plugin-runner] Server listening on port ${port}`);
  });
}

// Only run main() when this file is the entry point, not when imported by tests.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
