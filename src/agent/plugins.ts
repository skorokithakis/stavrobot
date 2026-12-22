import type { AgentTool } from "@earendil-works/pi-agent-core";
import { internalFetch } from "../internal-fetch.js";
import { log } from "../log.js";
import { toolError } from "../tool-result.js";

const PLUGIN_RUNNER_BASE_URL = "http://plugin-runner:3003";

// A wildcard in allowed_tools skips subagent tool filtering altogether, so the
// agent also gets the tools buildToolAccessMap never grants.
export function allowsAllTools(allowedTools: string[]): boolean {
  return allowedTools.includes("*");
}

/**
 * Parses a subagent's allowed_tools list into the core tools it is granted: a
 * map of toolName -> Set<action> | "*".
 *
 * Entries without a dot grant full access to that tool. Entries with a dot
 * (e.g. "manage_interlocutors.list") restrict the tool to only the named
 * action. Multiple dotted entries for the same tool combine. A bare name
 * takes precedence over any dotted entries for the same tool.
 *
 * `send_agent_message` is never granted: a subagent's final text response is
 * delivered to the main agent automatically, so the tool would only produce
 * duplicate reports. `manage_scripts` is never granted: scripts are
 * main-agent-only. `manage_knowledge` is always granted unscoped, because every
 * agent needs private memory and a scratchpad. `run_plugin_tool` is not part of
 * the map because its visibility is controlled by allowed_plugins.
 */
export function buildToolAccessMap(allowedTools: string[]): Map<string, Set<string> | "*"> {
  const map = buildPluginAccessMap(allowedTools);
  map.delete("send_agent_message");
  map.delete("manage_scripts");
  map.delete("run_plugin_tool");
  map.set("manage_knowledge", "*");
  return map;
}

/**
 * Returns the filtered (and possibly wrapped) tool list for a subagent.
 *
 * `run_plugin_tool` visibility is controlled exclusively by `allowedPlugins`, not
 * by `allowedTools`: it is hidden when `allowedPlugins` is empty. Access
 * enforcement for a given agent happens in the shared plugin-tool call function
 * (and for the main agent alike), not here.
 */
export function filterToolsForSubagent(tools: AgentTool[], allowedTools: string[], allowedPlugins: string[]): AgentTool[] {
  const toolAccess = buildToolAccessMap(allowedTools);
  const result: AgentTool[] = [];

  for (const tool of tools) {
    if (tool.name === "run_plugin_tool") {
      if (allowedPlugins.length > 0) {
        result.push(tool);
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
