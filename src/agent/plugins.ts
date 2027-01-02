import type { AgentTool } from "@earendil-works/pi-agent-core";
import type pg from "pg";
import { internalFetch } from "../internal-fetch.js";
import { log } from "../log.js";
import { encodeToToon } from "../toon.js";
import { toolError, toolSuccess } from "../tool-result.js";
import { loadAgent } from "../database.js";

const PLUGIN_RUNNER_BASE_URL = "http://plugin-runner:3003";
const MANAGE_SCRIPTS_TOOL_NAME = "manage_scripts";
const SCRIPT_GRANT_PREFIX = `${MANAGE_SCRIPTS_TOOL_NAME}.`;
// plugin-runner derives script_<name> Unix users of at most 32 characters, and
// the script_ prefix is 7, so the same 25-character limit applies here.
const MAX_SCRIPT_NAME_LENGTH = 25;

// The send tool names are written out here instead of being read from the channel
// table in channels.ts. This is a permission list, so a new channel's send tool
// must become available to subagents by a deliberate edit, not automatically.
export const SUBAGENT_TOOL_ALLOWLIST = new Set([
  "send_signal_message",
  "send_telegram_message",
  "send_whatsapp_message",
  "send_email",
  "send_bot_message",
  "manage_files",
  "manage_uploads",
  "manage_stored_files",
  "run_python",
  "db_search",
  "manage_cron",
]);

export function isValidScriptName(scriptName: string): boolean {
  return scriptName.length > 0 && scriptName.length <= MAX_SCRIPT_NAME_LENGTH && /^[a-z0-9-]+$/.test(scriptName);
}

/**
 * Returns the exact script names granted by `manage_scripts.<name>` entries in
 * an allowed_tools list. Bare `manage_scripts` and wildcard entries are ignored,
 * matching the subagent grant rules.
 */
export function buildScriptGrantSet(allowedTools: string[]): Set<string> {
  const grants = new Set<string>();
  for (const entry of allowedTools) {
    if (typeof entry !== "string" || !entry.startsWith(SCRIPT_GRANT_PREFIX)) {
      continue;
    }
    const scriptName = entry.slice(SCRIPT_GRANT_PREFIX.length);
    if (isValidScriptName(scriptName)) {
      grants.add(scriptName);
    }
  }
  return grants;
}

/**
 * Parses a subagent's allowed_tools list into the core tools it is granted: a
 * map of toolName -> Set<action> | "*".
 *
 * Entries without a dot grant full access to that tool. Entries with a dot
 * (e.g. "manage_uploads.read") restrict the tool to only the named
 * action. Multiple dotted entries for the same tool combine. A bare name
 * takes precedence over any dotted entries for the same tool. For
 * `manage_scripts`, the set holds the exact granted script names instead.
 *
 * Only tools in `SUBAGENT_TOOL_ALLOWLIST` can be granted unscoped. Every other
 * entry, including `*`, is ignored, because stored rows are not guaranteed to
 * have passed the current write validation. `manage_knowledge` is always
 * granted unscoped, because every agent needs private memory and a scratchpad.
 * `run_plugin_tool` is not part of the map because its visibility is controlled
 * by allowed_plugins.
 */
export function buildToolAccessMap(allowedTools: string[]): Map<string, Set<string> | "*"> {
  // A Postgres TEXT[] can hold NULL elements and nested arrays, and the database
  // layer passes both through despite the string[] type.
  const stringEntries = allowedTools.filter((entry) => typeof entry === "string");
  const map = buildPluginAccessMap(stringEntries);
  for (const toolName of map.keys()) {
    if (!SUBAGENT_TOOL_ALLOWLIST.has(toolName)) {
      map.delete(toolName);
    }
  }
  const scriptGrants = buildScriptGrantSet(stringEntries);
  if (scriptGrants.size > 0) {
    map.set(MANAGE_SCRIPTS_TOOL_NAME, scriptGrants);
  }
  map.set("manage_knowledge", "*");
  return map;
}

export interface ScriptGrantContext {
  pool: pg.Pool;
  agentId: number;
}

function wrapManageScriptsForSubagent(
  tool: AgentTool,
  grantedScripts: Set<string>,
  grantContext?: ScriptGrantContext,
): AgentTool {
  const names = [...grantedScripts].sort();
  const list = names.join(", ");
  const originalExecute = tool.execute;
  const currentGrants = async (): Promise<Set<string>> => {
    if (grantContext === undefined) {
      return grantedScripts;
    }
    const agent = await loadAgent(grantContext.pool, grantContext.agentId);
    return agent === null ? new Set() : buildScriptGrantSet(agent.allowedTools);
  };
  return {
    ...tool,
    description: `${tool.description} (Restricted to the granted scripts: ${list}. You can write, read, edit, run and list only these scripts, and use help; deletion is not allowed. Scheduling a script on a cron entry is controlled by manage_cron and only the main agent can set it.)`,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const record = params as Record<string, unknown>;
      const action = record["action"];
      if (action === "help") {
        return originalExecute(toolCallId, params, signal, onUpdate);
      }
      if (action === "list") {
        const grants = await currentGrants();
        return toolSuccess(encodeToToon({ scripts: [...grants].sort() }));
      }
      if (action === "delete") {
        return toolError('Action "delete" is not allowed on tool "manage_scripts" for a subagent.');
      }
      if (action !== "write" && action !== "read" && action !== "edit" && action !== "run") {
        return toolError(
          `Action "${String(action)}" is not allowed on tool "manage_scripts". Allowed actions: edit, help, list, read, run, write.`,
        );
      }
      const name = record["name"];
      if (typeof name !== "string" || name.trim() === "") {
        return toolError(`Error: name is required for ${action}.`);
      }
      const grants = await currentGrants();
      if (!grants.has(name)) {
        const currentList = [...grants].sort().join(", ");
        return toolError(`Script "${name}" is not allowed for this agent. Granted scripts: ${currentList}.`);
      }
      return originalExecute(toolCallId, params, signal, onUpdate);
    },
  };
}

/**
 * Returns the filtered (and possibly wrapped) tool list for a subagent.
 *
 * `run_plugin_tool` visibility is controlled exclusively by `allowedPlugins`, not
 * by `allowedTools`: it is hidden when `allowedPlugins` is empty. Access
 * enforcement for a given agent happens in the shared plugin-tool call function
 * (and for the main agent alike), not here.
 */
export function filterToolsForSubagent(
  tools: AgentTool[],
  allowedTools: string[],
  allowedPlugins: string[],
  scriptGrantContext?: ScriptGrantContext,
): AgentTool[] {
  const toolAccess = buildToolAccessMap(allowedTools);
  const result: AgentTool[] = [];

  for (const tool of tools) {
    if (tool.name === "run_plugin_tool") {
      if (allowedPlugins.length > 0) {
        result.push(tool);
      }
      continue;
    }

    if (tool.name === MANAGE_SCRIPTS_TOOL_NAME) {
      const scriptGrants = toolAccess.get(MANAGE_SCRIPTS_TOOL_NAME);
      if (scriptGrants instanceof Set) {
        result.push(wrapManageScriptsForSubagent(tool, scriptGrants, scriptGrantContext));
      }
      continue;
    }

    const access = toolAccess.get(tool.name);
    if (access === "*") {
      result.push(tool);
    } else if (access !== undefined) {
      const toolName = tool.name;
      const originalExecute = tool.execute;
      const list = [...access].sort().join(", ");
      const wrappedTool: AgentTool = {
        ...tool,
        description: `${tool.description} (Restricted to actions: ${list}.)`,
        execute: async (toolCallId, params, signal, onUpdate) => {
          const action = (params as Record<string, unknown>)["action"];
          if (typeof action !== "string") {
            return toolError(`Tool "${toolName}" requires an action parameter because it is scoped to specific actions. Allowed actions: ${list}.`);
          }
          if (!access.has(action)) {
            return toolError(`Action "${action}" is not allowed on tool "${toolName}". Allowed actions: ${list}.`);
          }
          return originalExecute(toolCallId, params, signal, onUpdate);
        },
      };
      result.push(wrappedTool);
    }
  }

  return result;
}

/**
 * Parses an allowedPlugins array into a map of pluginName -> Set<toolName> | "*".
 * A bare plugin name (e.g. "weather") maps to "*" (all tools allowed).
 * A dotted entry (e.g. "weather.get_forecast") maps to a set of allowed tool names.
 * Multiple dotted entries for the same plugin are combined into one set.
 */
export function buildPluginAccessMap(allowedPlugins: string[]): Map<string, Set<string> | "*"> {
  const map = new Map<string, Set<string> | "*">();
  for (const entry of allowedPlugins) {
    const dotIndex = entry.indexOf(".");
    if (dotIndex === -1) {
      // Bare plugin name: all tools in this plugin are allowed.
      map.set(entry, "*");
    } else {
      const pluginName = entry.slice(0, dotIndex);
      const toolName = entry.slice(dotIndex + 1);
      // A bare entry for the same plugin takes precedence over dotted entries.
      if (map.get(pluginName) !== "*") {
        if (!map.has(pluginName)) {
          map.set(pluginName, new Set());
        }
        (map.get(pluginName) as Set<string>).add(toolName);
      }
    }
  }
  return map;
}

interface PluginSummary {
  name: string;
  description: string;
  editable: boolean;
  permissions: string[];
}

export interface PluginEntry {
  name: string;
  description: string;
}

interface PluginManifestTool {
  name: string;
  [key: string]: unknown;
}

interface PluginManifest {
  tools?: PluginManifestTool[];
  permissions?: string[];
  [key: string]: unknown;
}

export async function fetchPluginList(): Promise<PluginEntry[] | undefined> {
  try {
    const response = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/bundles`);
    if (!response.ok) {
      log.warn(`[stavrobot] fetchPluginList: plugin runner returned ${response.status}`);
      return undefined;
    }
    const data = await response.json() as { plugins: PluginSummary[] };
    // Skip plugins with an empty permissions array — they are soft-disabled.
    // Guard against missing permissions (e.g., during rolling deploys) by treating it as visible.
    const visiblePlugins = data.plugins.filter((plugin) => !Array.isArray(plugin.permissions) || plugin.permissions.length > 0);
    return visiblePlugins.map((plugin) => ({ name: plugin.name, description: plugin.description }));
  } catch (error) {
    log.warn("[stavrobot] fetchPluginList: failed to fetch plugin list:", error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

/**
 * Fetches the manifest for each plugin and returns a map of plugin name to the
 * list of tool names the agent is allowed to use. The `accessMap` controls which
 * tools are visible: a "*" entry means all tools in the manifest are included,
 * while a Set entry restricts to only those tool names. Fetches are done in
 * parallel; failures for individual plugins are logged and skipped.
 */
export async function fetchPluginDetails(
  pluginNames: string[],
  accessMap: Map<string, Set<string> | "*">,
): Promise<Map<string, string[]>> {
  const results = await Promise.all(
    pluginNames.map(async (name): Promise<[string, string[]] | null> => {
      try {
        const response = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/bundles/${name}`);
        if (!response.ok) {
          log.warn(`[stavrobot] fetchPluginDetails: plugin runner returned ${response.status} for plugin "${name}"`);
          return null;
        }
        const manifest = await response.json() as PluginManifest;
        const allTools = manifest.tools ?? [];
        const access = accessMap.get(name);
        let visibleTools: string[];
        if (access === "*") {
          visibleTools = allTools.map((tool) => tool.name);
        } else if (access instanceof Set) {
          // Only include tools the agent has explicit access to.
          visibleTools = allTools.map((tool) => tool.name).filter((toolName) => (access as Set<string>).has(toolName));
        } else {
          visibleTools = [];
        }
        return [name, visibleTools];
      } catch (error) {
        log.warn(`[stavrobot] fetchPluginDetails: failed to fetch manifest for plugin "${name}":`, error instanceof Error ? error.message : String(error));
        return null;
      }
    }),
  );
  const map = new Map<string, string[]>();
  for (const result of results) {
    if (result !== null) {
      map.set(result[0], result[1]);
    }
  }
  return map;
}

export function formatPluginListSection(plugins: PluginEntry[], toolDetails?: Map<string, string[]>): string {
  const lines = ["Available plugins:"];
  for (const plugin of plugins) {
    lines.push(`- ${plugin.name}: ${plugin.description}`);
    if (toolDetails !== undefined) {
      const tools = toolDetails.get(plugin.name);
      if (tools !== undefined && tools.length > 0) {
        lines.push(`  Tools: ${tools.join(", ")}`);
      }
    }
  }
  return lines.join("\n");
}
