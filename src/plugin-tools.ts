import fs from "fs/promises";
import path from "path";
import type pg from "pg";
import { Type } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { encodeToToon } from "./toon.js";
import { TEMP_ATTACHMENTS_DIR, createOutputDirPath } from "./temp-dir.js";
import { log } from "./log.js";
import { internalFetch } from "./internal-fetch.js";
import { toolError, toolSuccess } from "./tool-result.js";
import { checkApproval, deletePluginApprovals } from "./approvals.js";
import type { ApprovalOrigin } from "./approvals.js";
import { loadAgent } from "./database.js";
import { buildPluginAccessMap } from "./agent/plugins.js";

const PLUGIN_RUNNER_BASE_URL = "http://plugin-runner:3003";
const CLAUDE_CODE_BASE_URL = "http://coder:3002";

// The plugin name in the plugin-runner's JSON answer to an install. That answer
// always names the plugin. An answer that does not is reported as an error
// instead of being skipped: the "always" grants of the plugin that had the name
// before would otherwise cover the one just installed.
function pluginNameIn(pluginRunnerResponseText: string): string {
  const name = (JSON.parse(pluginRunnerResponseText) as Record<string, unknown>)["name"];
  if (typeof name !== "string") {
    throw new Error("The plugin-runner's answer does not name the plugin, so the approvals of that plugin name could not be deleted.");
  }
  return name;
}

// Names are interpolated into plugin-runner URLs. Slashes would let a name
// reach a different endpoint (e.g. "foo/config" reading stored config values).
const PLUGIN_NAME_PATTERN = /^[a-z0-9-]+$/;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export function isValidPluginName(name: string): boolean {
  return PLUGIN_NAME_PATTERN.test(name);
}

export function isValidToolName(name: string): boolean {
  return TOOL_NAME_PATTERN.test(name);
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} bytes`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface BundleManifest {
  editable?: boolean;
  permissions?: string[];
  tools?: ToolManifest[];
  [key: string]: unknown;
}

interface ToolManifest {
  name: string;
  parameters?: Record<string, { type: string; description?: string }>;
  [key: string]: unknown;
}

interface TransportedFile {
  filename: string;
  data: string;
}

interface PluginRunResult {
  success: boolean;
  output?: unknown;
  error?: string;
}

function isPluginRunResult(value: unknown): value is PluginRunResult {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return typeof obj["success"] === "boolean";
}

// Formats any plugin-runner management response for the agent. Responses with a
// "message" field (install, update, remove, configure, create) are extracted and
// optionally augmented with init_output and warnings. Responses without a "message"
// field (list, show) are TOON-encoded. Falls back to raw text if parsing or encoding
// fails, because message delivery matters more than formatting.
function formatPluginRunnerResponse(responseText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseText) as unknown;
  } catch {
    return responseText;
  }

  if (typeof parsed !== "object" || parsed === null) {
    return responseText;
  }

  const obj = parsed as Record<string, unknown>;

  if (typeof obj["message"] === "string") {
    let result = obj["message"];

    if (typeof obj["init_output"] === "string") {
      result += `\n\nInit script output:\n\`\`\`\n${obj["init_output"]}\n\`\`\``;
    }

    if (typeof obj["instructions"] === "string") {
      result += `\n\nSetup instructions:\n${obj["instructions"]}`;
    }

    if (Array.isArray(obj["warnings"]) && obj["warnings"].length > 0) {
      const warnings = (obj["warnings"] as unknown[])
        .filter((w): w is string => typeof w === "string")
        .join("\n");
      if (warnings.length > 0) {
        result += `\n\nWarnings:\n${warnings}`;
      }
    }

    return result;
  }

  try {
    return encodeToToon(parsed);
  } catch {
    return responseText;
  }
}

export interface PreparedPluginToolCall {
  agentId: number;
  plugin: string;
  tool: string;
  origin: ApprovalOrigin;
  manifest: unknown;
  approval: {
    field: unknown;
    declaredParameters: string[];
    declaresFileParameter: boolean;
  } | undefined;
}

export type PluginToolPrepareResult =
  | { kind: "invalid_request" | "refusal"; text: string }
  | { kind: "prepared"; call: PreparedPluginToolCall };

export type PluginToolCallResult =
  | { kind: "success"; text: string; output: string }
  | { kind: "pending"; text: string }
  | { kind: "error"; text: string }
  | { kind: "failure"; text: string };

interface FormattedPluginRun {
  kind: "success" | "failure";
  text: string;
  output?: string;
}

function parsePluginRunResponse(responseText: string): { parsed: unknown; failed: boolean } {
  try {
    return { parsed: JSON.parse(responseText) as unknown, failed: false };
  } catch {
    return { parsed: undefined, failed: true };
  }
}

function formatRunPluginToolResult(
  pluginName: string,
  toolName: string,
  responseText: string,
  statusCode: number,
  { parsed, failed }: { parsed: unknown; failed: boolean },
): FormattedPluginRun {
  if (statusCode === 202) {
    return {
      kind: "failure",
      text: `Tool "${toolName}" (plugin "${pluginName}") is running asynchronously. The result will arrive when it completes.`,
    };
  }
  if (failed || !isPluginRunResult(parsed)) {
    return { kind: "failure", text: responseText };
  }
  if (parsed.success) {
    const output = typeof parsed.output === "string" ? parsed.output : encodeToToon(parsed.output);
    return {
      kind: "success",
      output,
      text: `The run of tool "${toolName}" (plugin "${pluginName}") returned:\n\`\`\`\n${output}\n\`\`\``,
    };
  }
  const error = parsed.error ?? "Unknown error";
  return {
    kind: "failure",
    text: `The run of tool "${toolName}" (plugin "${pluginName}") failed:\n\`\`\`\n${error}\n\`\`\``,
  };
}

const MANAGE_PLUGINS_HELP_TEXT = `manage_plugins: install, update, remove, configure, list, show, create, or add MCP servers (add_mcp).

Actions:
- install: install a plugin from a git URL. Parameters: url (required).
- update: update an installed plugin to the latest version from its git repository. Parameters: name (required).
- remove: remove an installed plugin. Parameters: name (required).
- configure: set configuration values for a plugin. The config keys and value types must match what the plugin's manifest declares: send booleans as JSON booleans, numbers as JSON numbers, and select values as one of the declared options. Parameters: name (required), config (required, JSON string). When a plugin requires sensitive values (API keys, tokens, passwords), tell the user they can either configure them through the settings page at /settings/plugins or paste the values in the chat. Any secrets the user provides must be treated as secrets: only pass them to this configure action, and never store, refer to, or repeat them in any other context (emails, messages, summaries, etc.).
- list: list all enabled plugins. No additional parameters.
- show: show the permitted tools in a plugin, including their names, descriptions, and parameter schemas. Parameters: name (required).
- create: create a new empty editable plugin. Parameters: name (required), plugin_description (required). Only available when the coder is configured.
- add_mcp: add an MCP server as a plugin. Parameters: name (required; lowercase letters, digits, hyphens), plugin_description (required; what the server is for, shown in your plugin list), server (required; JSON string). Local server: {"command": "npx", "args": ["-y", "@example/mcp-server"], "env": {"API_KEY": "..."}}. Remote server: {"url": "https://example.com/mcp", "headers": {"Authorization": "Bearer ..."}}. Values in env and headers are often secrets; treat them like configure secrets. The server starts on first use and its tools appear in show. If the first connection fails the plugin is still created; fix the cause, then run update. For MCP plugins: update reconnects and refreshes the tool list; configure with the single key 'server' replaces the spec; the coder cannot edit them; a tool call that takes longer than 30 seconds returns later as a follow-up message.
- help: show this help text.`;

export function createManagePluginsTool(options: { coderEnabled: boolean }): AgentTool {
  return {
    name: "manage_plugins",
    label: "Manage plugins",
    description: "Install, update, remove, configure, list, show, create, or add MCP servers as plugins (add_mcp). Always use the 'help' action for guidance first.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("install"),
        Type.Literal("update"),
        Type.Literal("remove"),
        Type.Literal("configure"),
        Type.Literal("list"),
        Type.Literal("show"),
        Type.Literal("create"),
        Type.Literal("add_mcp"),
        Type.Literal("help"),
      ], { description: "Action to perform: install, update, remove, configure, list, show, create, add_mcp, or help." }),
      name: Type.Optional(Type.String({ description: "The plugin name. Required for update, remove, configure, show, create, and add_mcp." })),
      url: Type.Optional(Type.String({ description: "The git repository URL to clone. Required for install." })),
      config: Type.Optional(Type.String({ description: "JSON string of configuration values to set. Required for configure." })),
      plugin_description: Type.Optional(Type.String({ description: "A short description of what the plugin does. Required for create and add_mcp." })),
      server: Type.Optional(Type.String({ description: "JSON string of the MCP server spec: {\"command\", \"args\"?, \"env\"?} for a local server or {\"url\", \"headers\"?} for a remote one. Required for add_mcp." })),
    }),
    execute: async (
      toolCallId: string,
      params: unknown,
    ): Promise<AgentToolResult<{ message: string }>> => {
      const raw = params as {
        action: string;
        name?: string;
        url?: string;
        config?: string;
        plugin_description?: string;
        server?: string;
      };

      const action = raw.action;

      if (action === "help") {
        return toolSuccess(MANAGE_PLUGINS_HELP_TEXT);
      }

      if (action === "install") {
        if (raw.url === undefined || raw.url.trim() === "") {
          return toolError("Error: url is required for install.");
        }
        const url = raw.url;
        const response = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/install`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url }),
        });
        const responseText = await response.text();
        // Only a successful install replaces the plugin of that name, so its
        // earlier grants are deleted only then.
        if (response.status === 200) {
          deletePluginApprovals(pluginNameIn(responseText));
        }
        return toolSuccess(formatPluginRunnerResponse(responseText));
      }

      if (action === "update") {
        if (raw.name === undefined || raw.name.trim() === "") {
          return toolError("Error: name is required for update.");
        }
        const name = raw.name;
        if (!isValidPluginName(name)) {
          return toolError("Error: invalid plugin name.");
        }
        const response = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/update`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
        const responseText = await response.text();
        return toolSuccess(formatPluginRunnerResponse(responseText));
      }

      if (action === "remove") {
        if (raw.name === undefined || raw.name.trim() === "") {
          return toolError("Error: name is required for remove.");
        }
        const name = raw.name;
        if (!isValidPluginName(name)) {
          return toolError("Error: invalid plugin name.");
        }
        const response = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/remove`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
        const responseText = await response.text();
        // Only a successful remove takes the plugin away; a failed one leaves
        // the plugin installed, and its grants belong to it.
        if (response.status === 200) {
          deletePluginApprovals(name);
        }
        return toolSuccess(formatPluginRunnerResponse(responseText));
      }

      if (action === "configure") {
        if (raw.name === undefined || raw.name.trim() === "") {
          return toolError("Error: name is required for configure.");
        }
        if (raw.config === undefined || raw.config.trim() === "") {
          return toolError("Error: config is required for configure.");
        }
        const name = raw.name;
        if (!isValidPluginName(name)) {
          return toolError("Error: invalid plugin name.");
        }
        const config = raw.config;
        let parsedConfig: unknown;
        try {
          parsedConfig = JSON.parse(config);
        } catch {
          return toolError("Error: config is not valid JSON.");
        }
        // Plugin permissions are set via the web UI only. The LLM must not be
        // able to modify its own tool restrictions (user decision, see DECISIONLOG.md).
        if (typeof parsedConfig === "object" && parsedConfig !== null) {
          delete (parsedConfig as Record<string, unknown>)["permissions"];
        }
        const response = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/configure`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, config: parsedConfig }),
        });
        const responseText = await response.text();
        return toolSuccess(formatPluginRunnerResponse(responseText));
      }

      if (action === "list") {
        const response = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/bundles`);
        const responseText = await response.text();
        let result: string;
        try {
          const parsed = JSON.parse(responseText) as unknown;
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            "plugins" in parsed &&
            Array.isArray((parsed as Record<string, unknown>).plugins)
          ) {
            const obj = parsed as Record<string, unknown>;
            const plugins = (obj.plugins as unknown[]).filter((plugin) => {
              if (typeof plugin !== "object" || plugin === null) return true;
              const pluginObj = plugin as Record<string, unknown>;
              return !(Array.isArray(pluginObj.permissions) && pluginObj.permissions.length === 0);
            });
            const cleaned = plugins.map((plugin) => {
              if (typeof plugin === "object" && plugin !== null) {
                const { permissions, ...rest } = plugin as Record<string, unknown>;
                return rest;
              }
              return plugin;
            });
            result = formatPluginRunnerResponse(JSON.stringify({ ...obj, plugins: cleaned }));
          } else {
            result = formatPluginRunnerResponse(responseText);
          }
        } catch {
          result = formatPluginRunnerResponse(responseText);
        }
        return toolSuccess(result);
      }

      if (action === "show") {
        if (raw.name === undefined || raw.name.trim() === "") {
          return toolError("Error: name is required for show.");
        }
        const name = raw.name;
        if (!isValidPluginName(name)) {
          return toolError("Error: invalid plugin name.");
        }
        const response = await internalFetch(
          `${PLUGIN_RUNNER_BASE_URL}/bundles/${encodeURIComponent(name)}`,
        );
        if (response.status === 404) {
          return toolSuccess(`Plugin '${name}' not found.`);
        }
        const responseText = await response.text();
        let result: string;
        try {
          const parsed = JSON.parse(responseText) as unknown;
          if (typeof parsed === "object" && parsed !== null) {
            const manifest = parsed as Record<string, unknown>;
            if (Array.isArray(manifest.permissions) && manifest.permissions.length === 0) {
              // Treat disabled plugins as not found so the LLM cannot discover them.
              result = `Plugin '${name}' not found.`;
            } else {
              if (
                Array.isArray(manifest.permissions) &&
                !manifest.permissions.includes("*") &&
                Array.isArray(manifest.tools)
              ) {
                const permittedTools = manifest.permissions as string[];
                const filteredTools = (manifest.tools as unknown[]).filter((tool) => {
                  if (typeof tool !== "object" || tool === null) return false;
                  const toolObj = tool as Record<string, unknown>;
                  return typeof toolObj.name === "string" && permittedTools.includes(toolObj.name);
                });
                const { permissions: _permissions, ...cleanManifest } = manifest;
                result = formatPluginRunnerResponse(JSON.stringify({ ...cleanManifest, tools: filteredTools }));
              } else {
                const { permissions: _permissions, ...cleanManifest } = manifest;
                result = formatPluginRunnerResponse(JSON.stringify(cleanManifest));
              }
            }
          } else {
            result = formatPluginRunnerResponse(responseText);
          }
        } catch {
          result = formatPluginRunnerResponse(responseText);
        }
        return toolSuccess(result);
      }

      if (action === "create") {
        if (!options.coderEnabled) {
          return toolError("Error: the create action requires the coder to be configured.");
        }
        if (raw.name === undefined || raw.name.trim() === "") {
          return toolError("Error: name is required for create.");
        }
        if (raw.plugin_description === undefined || raw.plugin_description.trim() === "") {
          return toolError("Error: plugin_description is required for create.");
        }
        const name = raw.name;
        if (!isValidPluginName(name)) {
          return toolError("Error: invalid plugin name.");
        }
        const description = raw.plugin_description;
        const response = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/create`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, description }),
        });
        const responseText = await response.text();
        return toolSuccess(formatPluginRunnerResponse(responseText));
      }

      if (action === "add_mcp") {
        if (raw.name === undefined || raw.name.trim() === "") {
          return toolError("Error: name is required for add_mcp.");
        }
        if (raw.plugin_description === undefined || raw.plugin_description.trim() === "") {
          return toolError("Error: plugin_description is required for add_mcp.");
        }
        if (raw.server === undefined || raw.server.trim() === "") {
          return toolError("Error: server is required for add_mcp.");
        }
        const name = raw.name;
        if (!isValidPluginName(name)) {
          return toolError("Error: invalid plugin name.");
        }
        const description = raw.plugin_description;
        let parsedServer: unknown;
        try {
          parsedServer = JSON.parse(raw.server);
        } catch {
          return toolError("Error: server is not valid JSON.");
        }
        const response = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/add-mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, description, server: parsedServer }),
        });
        const responseText = await response.text();
        return toolSuccess(formatPluginRunnerResponse(responseText));
      }

      return toolError(`Error: unknown action '${action}'. Valid actions: install, update, remove, configure, list, show, create, add_mcp, help.`);
    },
  };
}

// Resolves parameters declared as type "file" in the tool manifest from file paths
// to TransportedFile objects. Parameters of other types are passed through unchanged.
// If the tool is not found in the manifest, parameters are returned as-is.
async function resolveFileParameters(
  plugin: string,
  tool: string,
  manifest: unknown,
  parameters: unknown,
): Promise<unknown> {
  if (
    !isBundleManifest(manifest) ||
    !Array.isArray(manifest.tools) ||
    typeof parameters !== "object" ||
    parameters === null
  ) {
    return parameters;
  }

  const toolManifest = manifest.tools.find((t) => t.name === tool);
  if (toolManifest === undefined || toolManifest.parameters === undefined) {
    return parameters;
  }

  const params = parameters as Record<string, unknown>;
  const resolved: Record<string, unknown> = { ...params };

  for (const [key, schema] of Object.entries(toolManifest.parameters)) {
    if (schema.type !== "file") continue;
    const value = params[key];
    if (typeof value !== "string") continue;

    const resolvedPath = path.resolve(value);
    const tempDir = path.resolve(TEMP_ATTACHMENTS_DIR);
    if (!resolvedPath.startsWith(tempDir + path.sep) && resolvedPath !== tempDir) {
      throw new Error(`File parameter '${key}' path is not under the allowed directory: ${value}`);
    }

    const data = await fs.readFile(resolvedPath);
    const transportedFile: TransportedFile = {
      filename: path.basename(resolvedPath),
      data: data.toString("base64"),
    };
    resolved[key] = transportedFile;
    log.debug(`[stavrobot] run_plugin_tool: resolved file parameter '${key}' for plugin '${plugin}', tool '${tool}'`);
  }

  return resolved;
}

function findToolManifest(manifest: unknown, tool: string): ToolManifest | undefined {
  if (!isBundleManifest(manifest) || !Array.isArray(manifest.tools)) {
    return undefined;
  }
  return manifest.tools.find((t) => t.name === tool);
}

function declaresFileParameter(toolManifest: ToolManifest | undefined): boolean {
  const parameters = toolManifest?.parameters;
  return parameters !== undefined && Object.values(parameters).some((schema) => schema.type === "file");
}

async function runPluginToolOnce(
  plugin: string,
  tool: string,
  manifest: unknown,
  parameters: unknown,
  origin: ApprovalOrigin,
): Promise<PluginToolCallResult> {
  // Script callers never reach here with a tool that declares a file
  // parameter, so their parameters are sent as provided.
  const resolvedParameters = origin.kind === "agent"
    ? await resolveFileParameters(plugin, tool, manifest, parameters)
    : parameters;

  const encodedPlugin = encodeURIComponent(plugin);
  const encodedTool = encodeURIComponent(tool);
  const response = await internalFetch(
    `${PLUGIN_RUNNER_BASE_URL}/bundles/${encodedPlugin}/tools/${encodedTool}/run`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(resolvedParameters),
    },
  );
  const responseText = await response.text();
  const parsedResponse = parsePluginRunResponse(responseText);
  const formatted = formatRunPluginToolResult(plugin, tool, responseText, response.status, parsedResponse);
  let text = formatted.text;

  // Output files belong to the agent's run_plugin_tool. A script caller only
  // receives the text output, and nothing from the run is left on disk for it.
  if (origin.kind === "agent" && !parsedResponse.failed && typeof parsedResponse.parsed === "object" && parsedResponse.parsed !== null) {
    const files = (parsedResponse.parsed as Record<string, unknown>)["files"];
    const validFiles = Array.isArray(files)
      ? files.filter(
        (f): f is { filename: string; data: string } =>
          typeof f === "object" &&
          f !== null &&
          typeof (f as Record<string, unknown>).filename === "string" &&
          typeof (f as Record<string, unknown>).data === "string",
      )
      : [];
    if (validFiles.length > 0) {
      const pluginFilesDir = createOutputDirPath();
      await fs.mkdir(pluginFilesDir, { recursive: true });
      for (const file of validFiles) {
        await fs.writeFile(path.join(pluginFilesDir, file.filename), Buffer.from(file.data, "base64"));
      }
      log.debug(`[stavrobot] run_plugin_tool: saved ${validFiles.length} file(s) to ${pluginFilesDir}`);
      text += await formatOutputFiles(validFiles.map((file) => path.join(pluginFilesDir, file.filename)));
    }
  }

  if (formatted.kind === "success") {
    return { kind: "success", text, output: formatted.output ?? "" };
  }
  return { kind: "failure", text };
}

async function formatOutputFiles(filesWritten: string[]): Promise<string> {
  const lines = await Promise.all(
    filesWritten.map(async (filePath) => {
      const stat = await fs.stat(filePath);
      return `- ${filePath} (${formatFileSize(stat.size)})`;
    }),
  );
  return `\n\nOutput files:\n${lines.join("\n")}`;
}

// Performs every check that is the same for all items of a call (and all items
// of a batch): names, agent row, allowed_plugins, manifest, plugin permissions
// and the script-caller restrictions. Returns a refusal or the prepared call.
export async function preparePluginToolCall(
  pool: pg.Pool,
  agentId: number,
  plugin: string,
  tool: string,
  origin: ApprovalOrigin,
  forBatch = false,
): Promise<PluginToolPrepareResult> {
  if (!isValidPluginName(plugin)) {
    return { kind: "invalid_request", text: "Error: invalid plugin name." };
  }
  if (!isValidToolName(tool)) {
    return { kind: "invalid_request", text: "Error: invalid tool name." };
  }

  const agent = await loadAgent(pool, agentId);
  if (agent === null) {
    log.debug(`[stavrobot] plugin tool: rejected '${plugin}/${tool}' — agent ${agentId} not found`);
    return { kind: "refusal", text: `Agent ${agentId} not found.` };
  }
  const accessMap = buildPluginAccessMap(agent.allowedPlugins);
  const access = agent.allowedPlugins.includes("*") ? "*" : accessMap.get(plugin);
  if (access === undefined || (access !== "*" && !access.has(tool))) {
    log.debug(`[stavrobot] plugin tool: rejected '${plugin}/${tool}' — not in agent ${agentId}'s allowed plugins`);
    return {
      kind: "refusal",
      text: `Plugin '${plugin}' (tool '${tool}') is not in this agent's allowed plugins.`,
    };
  }

  const response = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/bundles/${encodeURIComponent(plugin)}`);
  if (response.status === 404) {
    return { kind: "refusal", text: `Plugin '${plugin}' not found.` };
  }
  const bundleText = await response.text();
  let manifest: unknown;
  try {
    manifest = JSON.parse(bundleText) as unknown;
  } catch {
    return { kind: "refusal", text: `Failed to parse plugin manifest for '${plugin}'.` };
  }
  if (isBundleManifest(manifest) && Array.isArray(manifest.permissions)) {
    const permissions = manifest.permissions as string[];
    if (permissions.length === 0) {
      log.debug(`[stavrobot] plugin tool: rejected '${plugin}/${tool}' — plugin is disabled`);
      return { kind: "refusal", text: `Plugin '${plugin}' not found.` };
    }
    if (!permissions.includes("*") && !permissions.includes(tool)) {
      const availableTools = Array.isArray(manifest.tools)
        ? (manifest.tools as ToolManifest[]).filter(
            (t) => typeof t.name === "string" && permissions.includes(t.name)
          )
        : [];
      const availablePart =
        availableTools.length > 0
          ? ` Available tools: ${formatAvailableTools(availableTools)}`
          : "";
      log.debug(`[stavrobot] plugin tool: rejected '${plugin}/${tool}' — tool not in permissions list`);
      return {
        kind: "refusal",
        text: `Tool '${tool}' not found on plugin '${plugin}'.${availablePart}`,
      };
    }
  }

  const toolManifest = findToolManifest(manifest, tool);
  if (forBatch && toolManifest?.async === true) {
    return {
      kind: "invalid_request",
      text: `Error: tool "${tool}" (plugin "${plugin}") is asynchronous and cannot be run in a batch. Run it once per call with a single parameters object.`,
    };
  }
  const declaresFile = declaresFileParameter(toolManifest);
  if (origin.kind === "script") {
    if (toolManifest?.async === true || (isBundleManifest(manifest) && manifest.type === "mcp")) {
      return {
        kind: "refusal",
        text: `Tool '${tool}' (plugin '${plugin}') is asynchronous and cannot be called from a script.`,
      };
    }
    if (declaresFile) {
      return {
        kind: "refusal",
        text: `Tool '${tool}' (plugin '${plugin}') has a file parameter and cannot be called from a script.`,
      };
    }
  }

  // MCP tool manifests are built by plugin-runner from the server's tool list and carry no "approval" field. The bundle type is checked as well, so that a later change letting a server's fields through cannot gate MCP tools by accident.
  const approvalField = isBundleManifest(manifest) && manifest.type === "mcp" ? undefined : toolManifest?.approval;
  return {
    kind: "prepared",
    call: {
      agentId,
      plugin,
      tool,
      origin,
      manifest,
      approval: approvalField === undefined
        ? undefined
        : {
          field: approvalField,
          declaredParameters: toolManifest?.parameters === undefined ? [] : Object.keys(toolManifest.parameters),
          declaresFileParameter: declaresFile,
        },
    },
  };
}

// Takes a prepared call and one parameters object through the approval gate and
// the plugin-runner run.
export async function runPreparedPluginTool(
  call: PreparedPluginToolCall,
  parameters: unknown,
): Promise<PluginToolCallResult> {
  if (call.approval !== undefined) {
    const decision = await checkApproval({
      agentId: call.agentId,
      origin: call.origin,
      plugin: call.plugin,
      tool: call.tool,
      approval: call.approval.field,
      declaredParameters: call.approval.declaredParameters,
      declaresFileParameter: call.approval.declaresFileParameter,
      parameters,
    });
    if (decision.outcome === "error") {
      return { kind: "error", text: decision.text };
    }
    if (decision.outcome !== "run") {
      return { kind: "pending", text: decision.text };
    }
  }

  return runPluginToolOnce(call.plugin, call.tool, call.manifest, parameters, call.origin);
}

export function createRunPluginToolTool(pool: pg.Pool, getCurrentAgentId: () => number): AgentTool {
  return {
    name: "run_plugin_tool",
    label: "Run plugin tool",
    description: "Run a tool from an installed plugin with the given parameters. The parameters must match the tool's schema as shown by manage_plugins (action: show). To run the tool many times in one call, pass a JSON array of parameter objects; calls run in order, failures do not stop the batch, and results are numbered. Not supported for async tools. For parameters with type \"file\", pass the absolute path to the file (e.g. a path returned by manage_files or received as an incoming attachment).",
    parameters: Type.Object({
      plugin: Type.String({ description: "The plugin name." }),
      tool: Type.String({ description: "The tool name." }),
      parameters: Type.String({ description: "JSON string of the parameters object, or of an array of parameter objects to run the tool once per item." }),
    }),
    execute: async (
      toolCallId: string,
      params: unknown,
    ): Promise<AgentToolResult<{ message: string }>> => {
      const { plugin, tool, parameters } = params as { plugin: string; tool: string; parameters: string };
      const parsedParameters = JSON.parse(parameters) as unknown;

      const isBatch = Array.isArray(parsedParameters);
      if (isBatch && parsedParameters.length === 0) {
        return toolError("Error: the parameters array is empty; provide at least one set of parameters.");
      }

      const agentId = getCurrentAgentId();
      const preparation = await preparePluginToolCall(pool, agentId, plugin, tool, { kind: "agent" }, isBatch);
      if (preparation.kind !== "prepared") {
        return preparation.kind === "invalid_request" ? toolError(preparation.text) : toolSuccess(preparation.text);
      }

      const prepared = preparation.call;
      if (!isBatch) {
        const result = await runPreparedPluginTool(prepared, parsedParameters);
        return result.kind === "error" ? toolError(result.text) : toolSuccess(result.text);
      }

      log.debug(`[stavrobot] run_plugin_tool: running batch of ${parsedParameters.length} call(s) for '${plugin}/${tool}'`);
      const sections: string[] = [];
      for (let index = 0; index < parsedParameters.length; index++) {
        const itemParameters = parsedParameters[index];
        let callResult: string;
        // The plugin-runner skips parameter validation for primitive request bodies, so
        // reject anything that is not a plain object here instead of forwarding it.
        if (typeof itemParameters !== "object" || itemParameters === null || Array.isArray(itemParameters)) {
          callResult = `The run of tool "${tool}" (plugin "${plugin}") failed:\n\`\`\`\nBatch item ${index + 1} is not a JSON object.\n\`\`\``;
        } else {
          try {
            const result = await runPreparedPluginTool(prepared, itemParameters);
            if (result.kind === "error") {
              callResult = `The run of tool "${tool}" (plugin "${plugin}") failed:\n\`\`\`\n${result.text}\n\`\`\``;
            } else {
              callResult = result.text;
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            callResult = `The run of tool "${tool}" (plugin "${plugin}") failed:\n\`\`\`\n${message}\n\`\`\``;
          }
        }
        sections.push(`Call ${index + 1}:\n${callResult}`);
      }

      const header = `Batch run of tool "${tool}" (plugin "${plugin}"): ${parsedParameters.length} calls.`;
      return toolSuccess(`${header}\n\n${sections.join("\n\n")}`);
    },
  };
}

function isBundleManifest(value: unknown): value is BundleManifest {
  return typeof value === "object" && value !== null;
}

function formatAvailableTools(tools: ToolManifest[]): string {
  return tools
    .map((t) => {
      const params = t.parameters !== undefined
        ? Object.entries(t.parameters)
            .map(([name, schema]) => `${name}: ${schema.type}`)
            .join(", ")
        : "";
      return params.length > 0 ? `${t.name} (${params})` : t.name;
    })
    .join(", ");
}

export function createRequestCodingTaskTool(): AgentTool {
  return {
    name: "request_coding_task",
    label: "Request coding task",
    description: "Send a coding task to the coding agent to create or modify a specific plugin. The plugin must be editable (locally created, not installed from a git repository). This is asynchronous — the result will arrive later as a message from the coder agent. Describe what you want clearly and completely.",
    parameters: Type.Object({
      plugin: Type.String({ description: "The name of the plugin to create or modify. Must be an editable (locally created) plugin." }),
      message: Type.String({ description: "A detailed description of what to create or modify in the plugin." }),
    }),
    execute: async (
      toolCallId: string,
      params: unknown,
    ): Promise<AgentToolResult<{ message: string }>> => {
      const { plugin, message } = params as { plugin: string; message: string };
      if (!isValidPluginName(plugin)) {
        return toolError("Error: invalid plugin name.");
      }

      const bundleResponse = await internalFetch(
        `${PLUGIN_RUNNER_BASE_URL}/bundles/${encodeURIComponent(plugin)}`,
      );
      if (bundleResponse.status === 404) {
        return toolSuccess(`Plugin '${plugin}' not found. Create it first with manage_plugins (action: create).`);
      }

      const bundleText = await bundleResponse.text();
      let manifest: unknown;
      try {
        manifest = JSON.parse(bundleText) as unknown;
      } catch {
        return toolSuccess(`Failed to parse plugin manifest for '${plugin}'.`);
      }

      if (!isBundleManifest(manifest) || manifest.editable !== true) {
        return toolSuccess(`Plugin '${plugin}' is not editable. Only locally created plugins can be modified by the coding agent; git-installed and MCP plugins are never editable.`);
      }

      const taskId = crypto.randomUUID();
      log.debug("[stavrobot] request_coding_task submitting: taskId", taskId, "plugin:", plugin, "message:", message);
      try {
        await internalFetch(`${CLAUDE_CODE_BASE_URL}/code`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ taskId, plugin, message }),
        });
      } catch {
        return toolSuccess("The coder container is not reachable. Make sure the 'coder' Docker Compose profile is enabled and the container is running.");
      }
      return toolSuccess(`Coding task ${taskId} submitted for plugin '${plugin}'. The coder agent will respond when done.`);
    },
  };
}
