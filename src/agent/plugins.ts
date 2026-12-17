import type { AgentTool } from "@earendil-works/pi-agent-core";
import { internalFetch } from "../internal-fetch.js";
import { log } from "../log.js";
import { toolError } from "../tool-result.js";

const PLUGIN_RUNNER_BASE_URL = "http://plugin-runner:3003";

/**
 * Parses an allowed_tools list and returns the filtered (and possibly wrapped)
 * tool list for a subagent. `send_agent_message` is always excluded, even if
 * `allowedTools` lists it: a subagent's final text response is delivered to the
 * main agent automatically, so the tool would only produce duplicate reports.
 * `manage_scripts` is also always excluded: scripts are main-agent-only.
 * `manage_knowledge` is always included unscoped, because every agent needs
 * private memory and a scratchpad.
 *
 * Entries without a dot grant full access to that tool. Entries with a dot
 * (e.g. "manage_interlocutors.list") restrict the tool to only the named
 * action. Multiple dotted entries for the same tool combine. A bare name
 * takes precedence over any dotted entries for the same tool.
 *
 * `run_plugin_tool` visibility is controlled exclusively by `allowedPlugins`, not
 * by `allowedTools`: it is hidden when `allowedPlugins` is empty. Access
 * enforcement for a given agent happens in the shared plugin-tool call function
 * (and for the main agent alike), not here.
 */
export function filterToolsForSubagent(tools: AgentTool[], allowedTools: string[], allowedPlugins: string[]): AgentTool[] {
  const fullyAllowed = new Set<string>();
  const actionMap = new Map<string, Set<string>>();

  for (const entry of allowedTools) {
    const dotIndex = entry.indexOf(".");
    if (dotIndex === -1) {
      // run_plugin_tool is controlled by allowedPlugins, not allowedTools.
      if (entry !== "run_plugin_tool") {
        fullyAllowed.add(entry);
      }
    } else {
      const toolName = entry.slice(0, dotIndex);
      const action = entry.slice(dotIndex + 1);
      if (!actionMap.has(toolName)) {
        actionMap.set(toolName, new Set());
      }
      actionMap.get(toolName)!.add(action);
    }
  }

  const result: AgentTool[] = [];

  for (const tool of tools) {
    if (tool.name === "send_agent_message") {
      // Subagents never get send_agent_message, even if allowedTools lists it.
      continue;
    }
    if (tool.name === "manage_scripts") {
      // Scripts are managed by the main agent only, never by subagents.
      continue;
    }

    if (tool.name === "manage_knowledge") {
      // Every agent needs private memory and a scratchpad, so this tool is
      // always granted in full, regardless of allowedTools.
      result.push(tool);
      continue;
    }

    if (tool.name === "run_plugin_tool") {
      // run_plugin_tool is visible when the agent has any plugin access; the
      // per-plugin and per-tool check runs in the shared call function.
      if (allowedPlugins.length === 0) {
        continue;
      }
      result.push(tool);
      continue;
    }

    if (fullyAllowed.has(tool.name)) {
      // Bare name entry: include as-is, all actions allowed.
      result.push(tool);
    } else if (actionMap.has(tool.name)) {
      // Dotted entries only: wrap execute to enforce action-level filtering.
      const allowedActions = actionMap.get(tool.name)!;
      const toolName = tool.name;
      const originalExecute = tool.execute;
      const list = [...allowedActions].sort().join(", ");
      const wrappedTool: AgentTool = {
        ...tool,
        description: `${tool.description} (Restricted to actions: ${list}.)`,
        execute: async (toolCallId, params, signal, onUpdate) => {
          const action = (params as Record<string, unknown>)["action"];
          if (typeof action !== "string") {
            return toolError(`Tool "${toolName}" requires an action parameter because it is scoped to specific actions. Allowed actions: ${list}.`);
          }
          if (!allowedActions.has(action)) {
            return toolError(`Action "${action}" is not allowed on tool "${toolName}". Allowed actions: ${list}.`);
          }
          return originalExecute(toolCallId, params, signal, onUpdate);
        },
      };
      result.push(wrappedTool);
    }
    // Otherwise: tool is not in the whitelist, exclude it.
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
