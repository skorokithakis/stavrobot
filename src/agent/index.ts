import fs from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { Type, type Model, type Api, type TextContent, type ImageContent, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { Agent, type AgentTool, type AgentToolResult, type AgentMessage, type StreamFn, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Config } from "../config.js";
import { CHANNEL_BEHAVIOUR, CHANNEL_NAMES, getChannel } from "../channels.js";
import type { FileAttachment } from "../uploads.js";
import { getApiKey, AuthError } from "../auth.js";
import { executeSql, loadMessages, saveMessage, saveCompaction, loadLatestCompaction, loadAllMemories, upsertMemory, deleteMemory, upsertScratchpad, deleteScratchpad, readScratchpad, createCronEntry, updateCronEntry, deleteCronEntry, listCronEntries, loadAllScratchpadTitles, getMainAgentId, isOwnerIdentity, loadAgent, type Memory, type Agent as AgentRow } from "../database.js";
import type { Participant, RoutingResult } from "../queue.js";
import { isValidCronExpression, reloadScheduler } from "../scheduler.js";
import { createManagePluginsTool, createRunPluginToolTool, createRequestCodingTaskTool } from "../plugin-tools.js";
import { createRunPythonTool } from "../python.js";
import { createManagePagesTool } from "../pages.js";
import { createManageFilesTool } from "../files.js";
import { createManageInterlocutorsTool } from "../interlocutors.js";
import { createManageAgentsTool } from "../agents.js";
import { createSendAgentMessageTool } from "../send-agent-message.js";
import { createSearchTool, runSearch } from "../search.js";
import { createManageUploadsTool } from "../upload-tools.js";
import { createManageStoredFilesTool } from "../stored-files-tool.js";
import {
  createManageScriptsTool,
  isValidScriptTimeoutSeconds,
  listScriptNames,
  DEFAULT_SCRIPT_TIMEOUT_SECONDS,
  MAX_SCRIPT_TIMEOUT_SECONDS,
  MIN_SCRIPT_TIMEOUT_SECONDS,
} from "../scripts.js";
import { encodeToToon } from "../toon.js";
import { log } from "../log.js";
import { AbortError, TurnProgressPersistedError } from "../errors.js";
import { toolError, toolSuccess } from "../tool-result.js";
import { createSendSignalMessageTool, createSendTelegramMessageTool, createSendWhatsappMessageTool, createSendEmailTool, createSendBotMessageTool } from "../send-tools.js";
import { currentAgentId, setCurrentAgentId } from "../agent-context.js";
export { currentAgentId } from "../agent-context.js";
import { shouldForwardSubagentFinalText } from "../subagent-report.js";
import {
  buildPromptSuffix,
  AUTO_SEARCH_MIN_WORDS,
  AUTO_SEARCH_MAXIMUM_SEMANTIC_DISTANCE,
  AUTO_SEARCH_EXCLUDED_TABLE_NAMES,
  AUTO_SEARCH_LIMIT,
  countWords,
  buildAutoSearchBlock,
  estimateTokens,
  truncateContext,
  serializeMessagesForSummary,
  escalatingSummarize,
  selectCompactionCutIndex,
  TRUNCATION_BUDGET_FRACTION,
  COMPACTION_THRESHOLD_FRACTION,
  COMPACTION_KEEP_FRACTION,
} from "./compaction.js";
import {
  filterToolsForSubagent,
  buildPluginAccessMap,
  fetchPluginList,
  fetchPluginDetails,
  formatPluginListSection,
  type PluginEntry,
} from "./plugins.js";
export { TEMP_ATTACHMENTS_DIR } from "../temp-dir.js";
export { AbortError, TurnProgressPersistedError } from "../errors.js";
export { createSendSignalMessageTool, createSendTelegramMessageTool, createSendWhatsappMessageTool, createSendEmailTool, createSendBotMessageTool } from "../send-tools.js";

// Re-export everything from the extracted modules so external importers that
// import from "./agent.js" continue to work without changes.
export {
  buildPromptSuffix,
  AUTO_SEARCH_MIN_WORDS,
  AUTO_SEARCH_MAXIMUM_SEMANTIC_DISTANCE,
  AUTO_SEARCH_EXCLUDED_TABLE_NAMES,
  AUTO_SEARCH_LIMIT,
  AUTO_SEARCH_SNIPPET_LENGTH,
  countWords,
  buildAutoSearchBlock,
  CHARS_PER_TOKEN,
  estimateTokens,
  isTurnBoundary,
  selectCompactionCutIndex,
  truncateContext,
  serializeMessagesForSummary,
  escalatingSummarize,
  TRUNCATION_BUDGET_FRACTION,
  COMPACTION_THRESHOLD_FRACTION,
  COMPACTION_KEEP_FRACTION,
} from "./compaction.js";
export {
  filterToolsForSubagent,
  buildPluginAccessMap,
  fetchPluginList,
  fetchPluginDetails,
  formatPluginListSection,
} from "./plugins.js";
export type { PluginEntry } from "./plugins.js";

// Maps each Agent instance to its derived compaction threshold (in tokens).
// Set once in createAgent and read in triggerCompactionIfNeeded via handlePrompt.
const agentCompactionThresholds = new WeakMap<Agent, number>();

// A simple boolean flag to prevent concurrent compaction runs. If a compaction
// is already in progress when another request triggers the threshold, we skip
// rather than queue, because queuing would compact already-compacted messages.
let compactionInProgress = false;

// Re-entrancy guard for handlePrompt. The single shared Agent instance is only
// safe to drive one turn at a time; the queue serialises turns, but if that
// invariant ever breaks we want a loud failure rather than two interleaved
// turns corrupting agent.state. Set on entry, cleared in a finally block.
let handlePromptInProgress = false;

// A call to any of these tools stops the nudge. Only the tool name is checked,
// not the recipient, so a send to someone else on another channel also counts.
// The names come from the channel table.
const SEND_TOOL_NAMES: ReadonlySet<string> = new Set(CHANNEL_NAMES.map((channelName) => CHANNEL_BEHAVIOUR[channelName].sendToolName));

const NO_SEND_NUDGE_TEXT = "[System notice] You finished your turn without sending anything to the person or group who messaged you. They do not see your final response; only the main agent does. If any part of it was meant for them, send it now with the send tool for this channel. If you chose not to reply, do not send anything. Then give your final response for the main agent again, or exactly NOTHING_TO_REPORT if you have nothing for it.";

// Set to the agent ID whose compaction just finished. The next handlePrompt
// call for that agent checks this and reloads messages from the DB. Stored as
// an ID rather than a boolean so that a compaction for agent A does not trigger
// a reload when the next message is for agent B.
let compactionCompletedForAgent: number | null = null;

// Timestamp of the last model request per agent ID, used to report the gap
// between requests in the usage log. Kept outside the Agent instance so it
// survives the agent being recreated and so each subagent is measured on its
// own. The queue's single-threaded turns make this safe without locking.
const lastModelRequestTimestamps = new Map<number, number>();

export function createExecuteSqlTool(pool: pg.Pool): AgentTool {
  return {
    name: "execute_sql",
    label: "Execute SQL",
    description: "Execute arbitrary SQL queries against the PostgreSQL database. Supports all SQL operations including CREATE TABLE, INSERT, UPDATE, DELETE, SELECT, ALTER TABLE, DROP TABLE, and more. Use this to store and retrieve any information in the database.",
    parameters: Type.Object({
      query: Type.String({ description: "The SQL query to execute" }),
    }),
    execute: async (
      toolCallId: string,
      params: unknown
    ): Promise<AgentToolResult<{ message: string }>> => {
      const { query } = params as { query: string };
      const result = await executeSql(pool, query);
      return toolSuccess(result);
    },
  };
}

const MANAGE_KNOWLEDGE_HELP_TEXT = `manage_knowledge: upsert, delete, or read entries in the two-tier knowledge store.

Stores:
- memory: full content is injected into the system prompt every turn. Use for frequently needed facts, user preferences, and anything that should always be in context. Keep entries concise — they consume context on every request.
- scratchpad: only titles are injected each turn; bodies are read on demand via the read action. Use for less frequent, longer-form knowledge such as reference material, detailed notes, or anything that doesn't need to be in context every turn. Note here anything you learn about the user. Keep titles short and descriptive (under 50 characters) so you can tell at a glance what each entry contains.

Actions:
- upsert: create or update an entry. Parameters: store (required), id (omit to create, provide to update), content (required for memory), title (required for scratchpad), body (required for scratchpad).
- delete: remove an entry by id. Parameters: store (required), id (required).
- read: read a scratchpad entry's title and body by id. Parameters: store (must be "scratchpad"), id (required).
- help: show this help text.

Constraints:
- Memory entries are injected in full every turn; keep them concise.
- Scratchpad bodies are not injected automatically; use the read action to retrieve them.`;

export function createManageKnowledgeTool(pool: pg.Pool, getCurrentAgentId: () => number): AgentTool {
  return {
    name: "manage_knowledge",
    label: "Manage knowledge",
    description: "Upsert, delete, or read entries in the two-tier knowledge store (memory and scratchpad). Use the 'help' action for details.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("upsert"),
        Type.Literal("delete"),
        Type.Literal("read"),
        Type.Literal("help"),
      ], { description: "Action to perform: upsert, delete, read, or help." }),
      store: Type.Optional(Type.Union([
        Type.Literal("memory"),
        Type.Literal("scratchpad"),
      ], { description: "Which store to operate on: memory or scratchpad." })),
      id: Type.Optional(Type.Number({ description: "Entry id. Omit to create a new entry (upsert); required for delete and read." })),
      content: Type.Optional(Type.String({ description: "Memory content. Required when upserting a memory entry." })),
      title: Type.Optional(Type.String({ description: "Scratchpad title. Required when upserting a scratchpad entry." })),
      body: Type.Optional(Type.String({ description: "Scratchpad body. Required when upserting a scratchpad entry." })),
    }),
    execute: async (
      toolCallId: string,
      params: unknown
    ): Promise<AgentToolResult<{ message: string }>> => {
      const raw = params as {
        action: string;
        store?: string;
        id?: number;
        content?: string;
        title?: string;
        body?: string;
      };

      const { action, store } = raw;
      const agentId = getCurrentAgentId();

      if (action === "help") {
        return toolSuccess(MANAGE_KNOWLEDGE_HELP_TEXT);
      }

      if (action === "upsert") {
        if (store === undefined) {
          return toolError("Error: store is required for upsert.");
        }

        if (store === "memory") {
          if (raw.content === undefined || raw.content.trim() === "") {
            return toolError("Error: content is required when upserting a memory entry.");
          }
          const memoryResult = await upsertMemory(pool, agentId, raw.id, raw.content);
          if (raw.id !== undefined && memoryResult.rowCount === 0) {
            return toolError(`Error: memory ${raw.id} not found.`);
          }
          const message = raw.id === undefined ? `Memory ${memoryResult.id} created.` : `Memory ${memoryResult.id} updated.`;
          log.info(`[stavrobot] ${message}`);
          return toolSuccess(message);
        }

        if (store === "scratchpad") {
          if (raw.title === undefined || raw.title.trim() === "") {
            return toolError("Error: title is required when upserting a scratchpad entry.");
          }
          if (raw.body === undefined || raw.body.trim() === "") {
            return toolError("Error: body is required when upserting a scratchpad entry.");
          }
          const scratchpadResult = await upsertScratchpad(pool, agentId, raw.id, raw.title, raw.body);
          if (raw.id !== undefined && scratchpadResult.rowCount === 0) {
            return toolError(`Error: scratchpad entry ${raw.id} not found.`);
          }
          const message = raw.id === undefined ? `Scratchpad entry ${scratchpadResult.id} created.` : `Scratchpad entry ${scratchpadResult.id} updated.`;
          log.info(`[stavrobot] ${message}`);
          return toolSuccess(message);
        }

        return toolError(`Error: unknown store '${store}'. Valid stores: memory, scratchpad.`);
      }

      if (action === "delete") {
        if (store === undefined) {
          return toolError("Error: store is required for delete.");
        }

        if (raw.id === undefined) {
          return toolError("Error: id is required for delete.");
        }

        if (store === "memory") {
          const rowCount = await deleteMemory(pool, agentId, raw.id);
          if (rowCount === 0) {
            return toolError(`Error: memory ${raw.id} not found.`);
          }
          const message = `Memory ${raw.id} deleted.`;
          log.info(`[stavrobot] ${message}`);
          return toolSuccess(message);
        }

        if (store === "scratchpad") {
          const rowCount = await deleteScratchpad(pool, agentId, raw.id);
          if (rowCount === 0) {
            return toolError(`Error: scratchpad entry ${raw.id} not found.`);
          }
          const message = `Scratchpad entry ${raw.id} deleted.`;
          log.info(`[stavrobot] ${message}`);
          return toolSuccess(message);
        }

        return toolError(`Error: unknown store '${store}'. Valid stores: memory, scratchpad.`);
      }

      if (action === "read") {
        if (store !== "scratchpad") {
          return toolError("Error: read is only supported for the scratchpad store.");
        }

        if (raw.id === undefined) {
          return toolError("Error: id is required for read.");
        }

        const entry = await readScratchpad(pool, agentId, raw.id);
        if (entry === null) {
          return toolError(`Error: scratchpad entry ${raw.id} not found.`);
        }

        log.info(`[stavrobot] Scratchpad entry ${entry.id} read.`);
        const message = `Title: ${entry.title}\n\n${entry.body}`;
        return toolSuccess(message);
      }

      return toolError(`Error: unknown action '${action}'. Valid actions: upsert, delete, read, help.`);
    },
  };
}


const MANAGE_CRON_HELP_TEXT = `manage_cron: create, update, delete, or list scheduled cron entries.

Every entry belongs to an agent, and when it fires the message goes to that agent. A subagent can only see and manage its own entries. The main agent sees all entries and can assign entries to any agent.

Actions:
- create: create a new cron entry. Parameters: note (required), schedule or fire_at (exactly one required), agent_id (optional, main agent only; defaults to the main agent), script (optional, main agent only; name of a script to run instead of waking the agent), timeout_seconds (optional; script run limit from 1 to 300, defaults to 30).
- update: update an existing entry. Parameters: id (required), plus at least one of note, schedule, fire_at, agent_id (main agent only), script (main agent only), or timeout_seconds. schedule and fire_at are mutually exclusive. agent_id reassigns the entry to another agent. An empty script string removes the script.
- delete: remove an entry. Parameters: id (required).
- list: list cron entries. The main agent sees all entries and their agent_id; a subagent sees only its own.
- help: show this help text.

Constraints:
- schedule: a cron expression for recurring entries (e.g. '0 9 * * *' for daily at 9am, '*/30 * * * *' for every 30 minutes).
- fire_at: an ISO 8601 datetime for one-shot entries (e.g. '2026-03-01T09:00:00Z'). The entry is removed after it fires.
- schedule and fire_at are mutually exclusive.
- agent_id is only available to the main agent. Subagents always create and manage entries for themselves.
- script is only available to the main agent. Subagents cannot set a script on their cron entries, even for scripts granted to them with manage_scripts.<name>; the main agent can create a script entry owned by a subagent with agent_id.
- A script entry runs the named script without waking the agent. The script's stdout is delivered as the message to the agent, and empty stdout is silent. timeout_seconds defaults to 30 and must be between 1 and 300.
- A script entry owned by a subagent runs with that subagent's identity. Its SQL calls are allowed only while the subagent has a manage_scripts.<name> grant for that exact script; otherwise they get HTTP 403.
- For a recurring script that calls an approval-gated plugin tool, the owner should approve with a duration longer than "once".`;

async function validateCronScript(scriptName: string): Promise<string | null> {
  try {
    const scripts = await listScriptNames();
    if (!scripts.includes(scriptName)) {
      return `Script '${scriptName}' not found.`;
    }
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `Could not check script '${scriptName}': ${message}`;
  }
}

export function createManageCronTool(pool: pg.Pool, getCurrentAgentId: () => number): AgentTool {
  return {
    name: "manage_cron",
    label: "Manage cron",
    description: "Create, update, delete, or list scheduled cron entries. Use the 'help' action for details.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("create"),
        Type.Literal("update"),
        Type.Literal("delete"),
        Type.Literal("list"),
        Type.Literal("help"),
      ], { description: "Action to perform: create, update, delete, list, or help." }),
      id: Type.Optional(Type.Number({ description: "Entry id. Required for update and delete." })),
      schedule: Type.Optional(Type.String({ description: "Cron expression for recurring entries (e.g. '*/30 * * * *'). Mutually exclusive with fire_at." })),
      fire_at: Type.Optional(Type.String({ description: "ISO 8601 datetime for one-shot entries (e.g. '2026-03-01T09:00:00Z'). Mutually exclusive with schedule." })),
      note: Type.Optional(Type.String({ description: "The note/message for this cron entry. Required for create." })),
      agent_id: Type.Optional(Type.Number({ description: "The agent that owns this entry. Main agent only; subagents always own their own entries." })),
      script: Type.Optional(Type.String({ description: "Name of a script to run when this entry fires instead of waking the agent. Optional for create; an empty string removes it on update." })),
      timeout_seconds: Type.Optional(Type.Number({ description: "Maximum script run time in seconds, 1 to 300. Optional for create and update; defaults to 30." })),
    }),
    execute: async (
      toolCallId: string,
      params: unknown
    ): Promise<AgentToolResult<{ message: string }>> => {
      const raw = params as {
        action: string;
        id?: number;
        schedule?: string;
        fire_at?: string;
        note?: string;
        agent_id?: number;
        script?: string;
        timeout_seconds?: number;
      };

      const action = raw.action;

      if (action === "help") {
        return toolSuccess(MANAGE_CRON_HELP_TEXT);
      }

      const currentAgentId = getCurrentAgentId();
      const isMainAgent = currentAgentId === getMainAgentId();

      // Subagents must never create or move an entry onto another agent, because a cron
      // message delivered to the main agent is treated as trusted internal input.
      // Ownership comes from the turn context, never from model-supplied parameters.
      if (!isMainAgent && raw.agent_id !== undefined) {
        return toolError("Error: agent_id is only available to the main agent. Subagents always own their cron entries.");
      }
      // A script's data directory is shared across all its runs and may hold
      // cached data from runs with the main agent's plugin permissions, so only
      // the main agent may choose which script an entry runs.
      if (!isMainAgent && raw.script !== undefined) {
        return toolError("Error: script is only available to the main agent. Subagents cannot set a script on their cron entries.");
      }

      if (action === "create") {
        if (raw.note === undefined || raw.note.trim() === "") {
          return toolError("Error: note is required for create.");
        }
        if (raw.schedule === undefined && raw.fire_at === undefined) {
          return toolError("Error: exactly one of schedule or fire_at must be provided.");
        }
        if (raw.schedule !== undefined && raw.fire_at !== undefined) {
          return toolError("Error: schedule and fire_at are mutually exclusive.");
        }
        if (raw.schedule !== undefined && !isValidCronExpression(raw.schedule)) {
          return toolError(`Error: invalid cron expression '${raw.schedule}'.`);
        }
        if (raw.timeout_seconds !== undefined && !isValidScriptTimeoutSeconds(raw.timeout_seconds)) {
          return toolError(
            `Error: timeout_seconds must be a number between ${MIN_SCRIPT_TIMEOUT_SECONDS} and ${MAX_SCRIPT_TIMEOUT_SECONDS}.`,
          );
        }
        const script = raw.script ?? "";
        if (script !== "") {
          const scriptError = await validateCronScript(script);
          if (scriptError !== null) {
            return toolError(`Error: ${scriptError}`);
          }
        }
        const timeoutSeconds = raw.timeout_seconds ?? DEFAULT_SCRIPT_TIMEOUT_SECONDS;
        const cronExpression = raw.schedule ?? null;
        const fireAt = raw.fire_at !== undefined ? new Date(raw.fire_at) : null;
        const ownerAgentId = isMainAgent ? (raw.agent_id ?? getMainAgentId()) : currentAgentId;
        const entry = await createCronEntry(
          pool,
          ownerAgentId,
          cronExpression,
          fireAt,
          raw.note.trim(),
          script,
          timeoutSeconds,
        );
        await reloadScheduler(pool);
        const message = `Cron entry ${entry.id} created.`;
        log.info(`[stavrobot] ${message}`);
        return toolSuccess(message);
      }

      if (action === "update") {
        if (raw.id === undefined) {
          return toolError("Error: id is required for update.");
        }
        if (raw.schedule !== undefined && raw.fire_at !== undefined) {
          return toolError("Error: schedule and fire_at are mutually exclusive.");
        }
        if (raw.schedule !== undefined && !isValidCronExpression(raw.schedule)) {
          return toolError(`Error: invalid cron expression '${raw.schedule}'.`);
        }
        if (raw.timeout_seconds !== undefined && !isValidScriptTimeoutSeconds(raw.timeout_seconds)) {
          return toolError(
            `Error: timeout_seconds must be a number between ${MIN_SCRIPT_TIMEOUT_SECONDS} and ${MAX_SCRIPT_TIMEOUT_SECONDS}.`,
          );
        }
        if (raw.script !== undefined && raw.script !== "") {
          const scriptError = await validateCronScript(raw.script);
          if (scriptError !== null) {
            return toolError(`Error: ${scriptError}`);
          }
        }
        if (
          raw.schedule === undefined &&
          raw.fire_at === undefined &&
          raw.note === undefined &&
          raw.agent_id === undefined &&
          raw.script === undefined &&
          raw.timeout_seconds === undefined
        ) {
          return toolError(
            "Error: provide at least one of note, schedule, fire_at, agent_id, script, or timeout_seconds for update.",
          );
        }
        const fields: {
          agentId?: number;
          cronExpression?: string | null;
          fireAt?: Date | null;
          note?: string;
          script?: string;
          timeoutSeconds?: number;
        } = {};
        if (raw.agent_id !== undefined) {
          fields.agentId = raw.agent_id;
        }
        if (raw.schedule !== undefined) {
          fields.cronExpression = raw.schedule;
          fields.fireAt = null;
        }
        if (raw.fire_at !== undefined) {
          fields.cronExpression = null;
          fields.fireAt = new Date(raw.fire_at);
        }
        if (raw.note !== undefined) {
          fields.note = raw.note;
        }
        if (raw.script !== undefined) {
          fields.script = raw.script;
        }
        if (raw.timeout_seconds !== undefined) {
          fields.timeoutSeconds = raw.timeout_seconds;
        }
        const updatedEntry = await updateCronEntry(pool, raw.id, fields, isMainAgent ? undefined : currentAgentId);
        if (updatedEntry === null) {
          return toolError(`Error: cron entry ${raw.id} not found.`);
        }
        await reloadScheduler(pool);
        const message = `Cron entry ${raw.id} updated.`;
        log.info(`[stavrobot] ${message}`);
        return toolSuccess(message);
      }

      if (action === "delete") {
        if (raw.id === undefined) {
          return toolError("Error: id is required for delete.");
        }
        const rowCount = await deleteCronEntry(pool, raw.id, isMainAgent ? undefined : currentAgentId);
        if (rowCount === 0) {
          return toolError(`Error: cron entry ${raw.id} not found.`);
        }
        await reloadScheduler(pool);
        const message = `Cron entry ${raw.id} deleted.`;
        log.info(`[stavrobot] ${message}`);
        return toolSuccess(message);
      }

      if (action === "list") {
        const entries = await listCronEntries(pool, isMainAgent ? undefined : currentAgentId);
        return toolSuccess(encodeToToon(entries));
      }

      return toolError(`Error: unknown action '${action}'. Valid actions: create, update, delete, list, help.`);
    },
  };
}

function truncate(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

export function wrapToolWithLogging(tool: AgentTool): AgentTool {
  const originalExecute = tool.execute;
  return {
    ...tool,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const compactParams = truncate(JSON.stringify(params), 200);
      log.info(`[stavrobot] tool: ${tool.name}(${compactParams})`);
      const result = await originalExecute(toolCallId, params, signal, onUpdate);
      const textBlock = result.content.find((block): block is { type: "text"; text: string } => block.type === "text");
      const details = result.details as { logMessage?: unknown } | null | undefined;
      const logMessage = typeof details === "object" && details !== null && typeof details.logMessage === "string"
        ? details.logMessage
        : undefined;
      const compactResult = truncate(logMessage ?? (textBlock !== undefined ? textBlock.text : "(no text content)"), 200);
      log.info(`[stavrobot] tool: ${tool.name} -> ${compactResult}`);
      return result;
    },
  };
}

export function buildAgentTools(config: Config, pool: pg.Pool): AgentTool[] {
  const tools = [createExecuteSqlTool(pool), createManageKnowledgeTool(pool, () => currentAgentId), createManageCronTool(pool, () => currentAgentId), createManageScriptsTool(pool, () => currentAgentId), createRunPythonTool(), createManagePagesTool(pool), createManageUploadsTool(), createManageStoredFilesTool(pool), createSearchTool(pool, () => currentAgentId, config.embeddings), createManageFilesTool(), createManageInterlocutorsTool(pool), createManageAgentsTool(pool), createSendAgentMessageTool(pool, () => currentAgentId)];
  tools.push(
    createManagePluginsTool({ coderEnabled: config.coder !== undefined }),
    createRunPluginToolTool(pool, () => currentAgentId),
  );
  if (config.coder !== undefined) {
    tools.push(
      createRequestCodingTaskTool(),
    );
  }
  if (config.signal !== undefined) {
    tools.push(createSendSignalMessageTool(pool, config));
  }
  if (config.telegram !== undefined) {
    tools.push(createSendTelegramMessageTool(pool, config));
  }
  if (config.whatsapp !== undefined) {
    tools.push(createSendWhatsappMessageTool(pool, config));
  }
  if (config.email !== undefined && config.email.smtpHost !== undefined) {
    tools.push(createSendEmailTool(pool, config));
  }
  // Registered unconditionally: it needs no channel configuration of its own,
  // and it reports an unusable set-up (an http publicHostname) as a tool error.
  tools.push(createSendBotMessageTool(pool, config));
  return tools;
}

export async function createAgent(config: Config, pool: pg.Pool): Promise<Agent> {
  const DEFAULT_CONTEXT_WINDOW = 200000;
  const DEFAULT_MAX_TOKENS = 8192;
  const knownModel = config.baseUrl === undefined
    ? getBuiltinModel(config.provider as any, config.model as any)
    : undefined;
  const model: Model<Api> = config.baseUrl !== undefined
    ? {
        id: config.model,
        name: config.model,
        api: config.api as Api,
        provider: config.provider,
        baseUrl: config.baseUrl,
        reasoning: config.reasoning ?? false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: config.contextWindow!,
        maxTokens: config.maxTokens!,
      }
    : knownModel ?? {
        id: config.model,
        name: config.model,
        api: "anthropic-messages" as Api,
        provider: config.provider,
        baseUrl: "https://api.anthropic.com",
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: DEFAULT_CONTEXT_WINDOW,
        maxTokens: DEFAULT_MAX_TOKENS,
      };
  if (knownModel === undefined && config.baseUrl === undefined) {
    log.warn(`[stavrobot] Model "${config.model}" not found in provider "${config.provider}" model registry, using fallback (contextWindow=${DEFAULT_CONTEXT_WINDOW}, maxTokens=${DEFAULT_MAX_TOKENS}).`);
  }
  const effectiveBasePrompt = (config.customPrompt !== undefined
    ? `${config.baseSystemPrompt}\n\n${config.customPrompt}`
    : config.baseSystemPrompt) + buildPromptSuffix(config.publicHostname);

  const MIN_CONTEXT_TOKENS = 10000;
  const DEFAULT_CONTEXT_TOKENS = 50000;
  const rawEffectiveContext = config.contextTokensK !== undefined
    ? Math.min(config.contextTokensK * 1000, model.contextWindow)
    : Math.min(DEFAULT_CONTEXT_TOKENS, model.contextWindow);
  const effectiveContext = Math.max(rawEffectiveContext, MIN_CONTEXT_TOKENS);
  const tokenBudget = Math.floor(effectiveContext * TRUNCATION_BUDGET_FRACTION);
  const compactionThreshold = Math.floor(effectiveContext * COMPACTION_THRESHOLD_FRACTION);
  const keepBudget = Math.floor(compactionThreshold * COMPACTION_KEEP_FRACTION);

  log.info(`[stavrobot] Context budget: effectiveContext=${effectiveContext / 1000}k, truncationBudget=${tokenBudget / 1000}k, compactionThreshold=${compactionThreshold / 1000}k, keepBudget=${keepBudget / 1000}k`);

  // Agent has no cacheRetention option, so the stream function is wrapped to
  // pass it on every request. pi-ai maps "long" to a 1h cache for Anthropic and
  // Bedrock and 24h for OpenAI, so this is not Anthropic-only.
  const cacheRetention = config.cacheRetention ?? "short";
  const streamFn: StreamFn = (requestModel, context, options) =>
    streamSimple(requestModel, context, { ...options, cacheRetention });

  const agent = new Agent({
    initialState: {
      systemPrompt: effectiveBasePrompt,
      model,
      thinkingLevel: (config.thinkingLevel ?? "high") as ThinkingLevel,
      tools: buildAgentTools(config, pool).map(wrapToolWithLogging),
      messages: [],
    },
    streamFn,
    getApiKey: () => getApiKey(config),
    transformContext: async (messages) => truncateContext(messages, tokenBudget),
  });
  agentCompactionThresholds.set(agent, compactionThreshold);

  return agent;
}

function formatDate(date: Date): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const day = days[date.getDay()];
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const dayOfMonth = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${day} ${year}-${month}-${dayOfMonth} ${hours}:${minutes}:${seconds}`;
}

export function formatUserMessage(userMessage: string, source?: string, sender?: string, participant?: Participant): string {
  const time = formatDate(new Date());
  const resolvedSource = source ?? "cli";
  const resolvedSender = sender ?? "unknown";
  let formatted = `Time: ${time}\nSource: ${resolvedSource}\nSender: ${resolvedSender}`;
  if (participant !== undefined) {
    const ownerMarker = isOwnerIdentity(resolvedSource, participant.id) ? " [owner]" : "";
    formatted += `\nParticipant: ${participant.name} (${participant.id})${ownerMarker}`;
  }
  return `${formatted}\nText: ${userMessage}`;
}

function appendKnowledgeToSystemPrompt(systemPrompt: string, memories: Memory[], scratchpadTitles: { id: number; title: string }[]): string {
  let result = systemPrompt;

  if (memories.length > 0) {
    const memoryLines: string[] = ["Your memories:", ""];

    for (const memory of memories) {
      const created = memory.createdAt.toISOString();
      const updated = memory.updatedAt.toISOString();
      const timestamp = created === updated
        ? `created ${created}`
        : `created ${created}, updated ${updated}`;
      memoryLines.push(`[Memory ${memory.id}] (${timestamp})`);
      memoryLines.push(memory.content);
      memoryLines.push("");
    }

    result = `${result}\n\n${memoryLines.join("\n")}`;
  }

  if (scratchpadTitles.length > 0) {
    const scratchpadLines = ["Your scratchpad entries:", ""];
    for (const entry of scratchpadTitles) {
      scratchpadLines.push(`[Scratchpad ${entry.id}] ${entry.title}`);
    }
    log.debug(`[stavrobot] Injecting ${scratchpadTitles.length} scratchpad title(s) into system prompt`);
    result = `${result}\n\n${scratchpadLines.join("\n")}`;
  }

  return result;
}

function buildMainAgentSystemPrompt(config: Config, allPlugins: PluginEntry[] | undefined, memories: Memory[], scratchpadTitles: { id: number; title: string }[]): string {
  const effectiveBasePrompt = (config.customPrompt !== undefined
    ? `${config.baseSystemPrompt}\n\n${config.customPrompt}`
    : config.baseSystemPrompt) + buildPromptSuffix(config.publicHostname);

  const visiblePlugins = allPlugins !== undefined && allPlugins.length > 0 ? allPlugins : undefined;
  const pluginListSection = visiblePlugins !== undefined ? formatPluginListSection(visiblePlugins) : undefined;
  log.debug(`[stavrobot] fetchPluginList: injecting ${visiblePlugins?.length ?? 0} plugin(s) into system prompt`);

  const promptWithPlugins = pluginListSection !== undefined
    ? `${effectiveBasePrompt}\n\n${pluginListSection}`
    : effectiveBasePrompt;

  return appendKnowledgeToSystemPrompt(promptWithPlugins, memories, scratchpadTitles);
}

async function buildSubagentSystemPrompt(config: Config, subagentRow: AgentRow | null, allPlugins: PluginEntry[] | undefined, memories: Memory[], scratchpadTitles: { id: number; title: string }[]): Promise<string> {
  const agentSystemPrompt = subagentRow?.systemPrompt ?? "";
  const subagentAllowedPlugins = subagentRow?.allowedPlugins ?? [];

  const basePrompt = config.baseAgentPrompt.replace("{{main_agent_id}}", String(getMainAgentId())) + buildPromptSuffix(config.publicHostname);

  // Only inject the plugin list if the agent has plugin access. Injecting it
  // for agents with no plugin access would be noise.
  let pluginListSection: string | undefined;
  if (subagentAllowedPlugins.length > 0 && allPlugins !== undefined && allPlugins.length > 0) {
    let pluginsToShow: PluginEntry[];
    let accessMap: Map<string, Set<string> | "*">;
    if (subagentAllowedPlugins.includes("*")) {
      pluginsToShow = allPlugins;
      // Wildcard access: all tools in every plugin are visible.
      accessMap = new Map(allPlugins.map((plugin) => [plugin.name, "*"]));
    } else {
      accessMap = buildPluginAccessMap(subagentAllowedPlugins);
      // Filter to only the plugins the agent has access to. A dotted entry
      // like "weather.get_forecast" still grants access to the "weather" plugin
      // listing, so we extract the plugin name from both bare and dotted entries.
      const accessiblePluginNames = new Set(accessMap.keys());
      pluginsToShow = allPlugins.filter((plugin) => accessiblePluginNames.has(plugin.name));
    }
    if (pluginsToShow.length > 0) {
      const pluginNames = pluginsToShow.map((plugin) => plugin.name);
      const toolDetails = await fetchPluginDetails(pluginNames, accessMap);
      pluginListSection = formatPluginListSection(pluginsToShow, toolDetails);
      log.debug(`[stavrobot] fetchPluginList: injecting ${pluginsToShow.length} plugin(s) into subagent system prompt`);
    }
  }

  const promptWithPlugins = pluginListSection !== undefined
    ? `${basePrompt}\n\n${pluginListSection}`
    : basePrompt;

  const promptWithAgentInstructions = agentSystemPrompt.trim() !== ""
    ? `${promptWithPlugins}\n\n${agentSystemPrompt}`
    : promptWithPlugins;

  return appendKnowledgeToSystemPrompt(promptWithAgentInstructions, memories, scratchpadTitles);
}

async function processAttachments(attachments: FileAttachment[]): Promise<{ resolvedMessage: string | undefined; imageContents: ImageContent[] }> {
  let resolvedMessage: string | undefined;
  const imageContents: ImageContent[] = [];

  for (const attachment of attachments) {
    const isImage = attachment.mimeType.startsWith("image/");
    const notification =
      `A file was received.\n` +
      `Original filename: ${attachment.originalFilename}\n` +
      `Stored at: ${attachment.storedPath}\n` +
      `MIME type: ${attachment.mimeType}\n` +
      `Size: ${attachment.size} bytes\n\n` +
      `If this is an image, it is already included below. Otherwise, you do not need to read it right now. ` +
      `If you need to read it, use the manage_uploads tool with action "read". ` +
      `You shouldn't need to delete it, but if you do, use manage_uploads with action "delete".`;
    resolvedMessage = resolvedMessage !== undefined ? `${resolvedMessage}\n\n${notification}` : notification;

    if (isImage) {
      const fileData = await fs.readFile(attachment.storedPath);
      imageContents.push({ type: "image", data: fileData.toString("base64"), mimeType: attachment.mimeType });
    }
  }

  return { resolvedMessage, imageContents };
}

export function triggerCompactionIfNeeded(agent: Agent, pool: pg.Pool, agentId: number, config: Config, compactionThreshold: number): Promise<void> {
  if (estimateTokens(agent.state.messages) <= compactionThreshold || compactionInProgress) {
    return Promise.resolve();
  }

  compactionInProgress = true;
  // Snapshot the messages now so the background task works on a stable slice
  // and never touches agent.state.messages directly.
  const currentMessages = agent.state.messages.slice();

  log.debug(`[stavrobot] [debug] Compaction triggered: ${currentMessages.length} messages, ~${Math.round(estimateTokens(currentMessages))} estimated tokens`);

  return (async () => {
    try {
      const cutIndexOrNull = selectCompactionCutIndex(currentMessages, compactionThreshold);
      if (cutIndexOrNull === null) {
        log.warn("[stavrobot] Compaction skipped: no safe cut point found (no user messages or all messages fit within the keep budget).");
        return;
      }
      const cutIndex = cutIndexOrNull;

      // Cap the summarizer input at the compaction threshold. This bounds the
      // serialized transcript and also trims an oversized summary message left
      // by a previous failed compaction, so the row self-heals on the next run.
      const messagesToCompact = truncateContext(currentMessages.slice(0, cutIndex), compactionThreshold);
      const messagesToKeep = currentMessages.slice(cutIndex);

      log.debug(`[stavrobot] [debug] Cut point: index=${cutIndex}, compacting=${messagesToCompact.length}, keeping=${messagesToKeep.length}`);
      log.debug(`[stavrobot] [debug] Last compacted message: role=${messagesToCompact[messagesToCompact.length - 1].role}`);
      log.debug(`[stavrobot] [debug] First kept message: role=${messagesToKeep[0].role}`);

      const serializedMessages = serializeMessagesForSummary(messagesToCompact);

      log.debug(`[stavrobot] [debug] Serialized input for summarizer (${serializedMessages.length} chars): ${serializedMessages.split("\n")[0]}`);

      // Capture the maximum message id in the DB before summarization starts.
      // Summarization can take several seconds, during which new messages may
      // be inserted. Without this anchor, the OFFSET-based boundary query
      // below could land on a message that was never part of the snapshot,
      // setting upToMessageId past unsummarized messages.
      const maxIdResult = await pool.query<{ max_id: number }>(
        "SELECT MAX(id) as max_id FROM messages WHERE agent_id = $1",
        [agentId],
      );
      const snapshotMaxId = maxIdResult.rows[0].max_id;

      const apiKey = await getApiKey(config);
      const summaryText = await escalatingSummarize(serializedMessages, config, agent.state.model, apiKey);

      const previousCompaction = await loadLatestCompaction(pool, agentId);
      const previousBoundary = previousCompaction ? previousCompaction.upToMessageId : 0;

      // The boundary must be the last compacted message id. loadMessages keeps
      // rows with id > upToMessageId, so using keepCount (not keepCount - 1)
      // preserves exactly messagesToKeep. The query is scoped to this agent
      // and bounded by snapshotMaxId so the OFFSET only counts messages that
      // existed when compaction started, not any inserted during summarization.
      const keepCount = messagesToKeep.length;
      const cutoffResult = await pool.query(
        `SELECT id FROM messages WHERE agent_id = $1 AND id > $2 AND id <= $3 ORDER BY id DESC LIMIT 1 OFFSET ${keepCount}`,
        [agentId, previousBoundary, snapshotMaxId],
      );
      if (cutoffResult.rows.length === 0) {
        log.warn("[stavrobot] Compaction skipped: no cutoff message found for computed boundary.");
        return;
      }
      const upToMessageId = cutoffResult.rows[0].id as number;

      log.debug(`[stavrobot] [debug] Boundary: previousBoundary=${previousBoundary}, keepCount=${keepCount}, upToMessageId=${upToMessageId}`);

      await saveCompaction(pool, summaryText, upToMessageId, agentId);
      log.info(`[stavrobot] Background compaction complete: compacted ${messagesToCompact.length} messages, kept ${messagesToKeep.length}.`);
      compactionCompletedForAgent = agentId;
    } catch (error) {
      log.error("[stavrobot] Background compaction failed:", error instanceof Error ? error.message : String(error));
    } finally {
      compactionInProgress = false;
    }
  })();
}

// The final assistant text is the joined text blocks of the last assistant
// message. This is the text the queue forwards as the subagent's report, so the
// nudge condition and the returned response use the same extraction.
function extractFinalAssistantText(messages: AgentMessage[]): string {
  const lastAssistantMessage = messages
    .slice()
    .reverse()
    .find((message) => message.role === "assistant");
  if (lastAssistantMessage === undefined) {
    return "";
  }
  return lastAssistantMessage.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("");
}

// Receives the assistant's reply text as the model produces it.
// startsNewMessage is true on the first delta of each assistant message, so the
// receiver can keep separate messages apart.
export type TextDeltaCallback = (delta: string, startsNewMessage: boolean) => void;

export function handlePrompt(
  agent: Agent,
  pool: pg.Pool,
  userMessage: string | undefined,
  config: Config,
  routing: RoutingResult,
  source?: string,
  attachments?: FileAttachment[],
  savedUserMessage?: AgentMessage,
  participant?: Participant,
  onSteeredMessageDelivered?: () => void,
  extraTools?: AgentTool[],
  onUserMessageSaved?: (savedUserMessage: AgentMessage) => void,
  onTextDelta?: TextDeltaCallback,
): Promise<string> {
  // The single shared Agent instance is only safe to drive one turn at a time.
  // The queue serialises turns so this re-entrancy check should never fire; if
  // it does, the queue's single-threading invariant has broken and we want to
  // fail loud rather than let two turns corrupt agent.state concurrently.
  if (handlePromptInProgress) {
    throw new Error("handlePrompt re-entered while another turn is still in progress; this is a queue bug.");
  }
  handlePromptInProgress = true;
  return runHandlePrompt(agent, pool, userMessage, config, routing, source, attachments, savedUserMessage, participant, onSteeredMessageDelivered, extraTools, onUserMessageSaved, onTextDelta)
    .finally(() => {
      handlePromptInProgress = false;
    });
}

async function runHandlePrompt(
  agent: Agent,
  pool: pg.Pool,
  userMessage: string | undefined,
  config: Config,
  routing: RoutingResult,
  source?: string,
  attachments?: FileAttachment[],
  savedUserMessage?: AgentMessage,
  participant?: Participant,
  onSteeredMessageDelivered?: () => void,
  extraTools?: AgentTool[],
  onUserMessageSaved?: (savedUserMessage: AgentMessage) => void,
  onTextDelta?: TextDeltaCallback,
): Promise<string> {
  const { agentId, senderIdentityId, senderAgentId, senderLabel, isMainAgent } = routing;

  // Track the current agent ID so the send_agent_message tool can identify the
  // sender. The queue is single-threaded so this is safe without locking.
  setCurrentAgentId(agentId);

  // Always load and swap in the correct conversation's messages. replaceMessages()
  // is a cheap array swap, and this ensures the agent always has the right history
  // regardless of which agent received the previous message. The boundary is read
  // once here and reused by this turn's auto-search, so a background compaction that
  // commits in between cannot leave messages in the context and in the search at
  // once.
  const compaction = await loadLatestCompaction(pool, agentId);
  const conversationMessages = await loadMessages(pool, agentId, compaction);

  // Set only when the previous attempt saved this turn's user row. The prompt
  // then reuses that exact object, so the model and the stored history agree.
  // The row is taken out of the loaded history when it is still the latest one,
  // because Pi appends the prompt message to the transcript itself and leaving
  // it in as well would show the model the same message twice. Another turn for
  // this agent can have run during the retry delay, though, and then the row is
  // somewhere in the middle: the history stays as loaded (it is the real
  // conversation) and the message is prompted again, which repeats it once in
  // this turn's request instead of dropping the user's message.
  const savedUserMessageIsLatest =
    savedUserMessage !== undefined &&
    isDeepStrictEqual(conversationMessages[conversationMessages.length - 1], savedUserMessage);
  if (savedUserMessage !== undefined && !savedUserMessageIsLatest) {
    log.warn(`[stavrobot] Retried user message is not the latest row for agent ${agentId}; prompting it again after the newer messages, so the model will see it twice.`);
  }
  const historyMessages = savedUserMessageIsLatest ? conversationMessages.slice(0, -1) : conversationMessages;

  // If a background compaction just finished for this agent, the reload above
  // already picks up the compacted state. Clear the flag only when it matches
  // the current agent so we don't discard a pending reload for a different
  // conversation.
  if (compactionCompletedForAgent === agentId) {
    compactionCompletedForAgent = null;
    log.debug(`[stavrobot] Cleared compaction-completed flag for agent ${agentId}.`);
    log.debug(`[stavrobot] [debug] Reloaded ${conversationMessages.length} messages`);
  }

  const allPlugins = await fetchPluginList();

  // Load the subagent's DB row once here so it can be used for both system
  // prompt assembly and tool filtering without a second DB round-trip.
  const subagentRow = isMainAgent ? null : await loadAgent(pool, agentId);

  let systemPrompt: string;

  const memories = await loadAllMemories(pool, agentId);
  const scratchpadTitles = await loadAllScratchpadTitles(pool, agentId);

  if (isMainAgent) {
    systemPrompt = buildMainAgentSystemPrompt(config, allPlugins, memories, scratchpadTitles);
  } else {
    systemPrompt = await buildSubagentSystemPrompt(config, subagentRow, allPlugins, memories, scratchpadTitles);
  }

  // Pi's transcript owns the system prompt now, and state.systemPrompt is
  // read-only: the leading system message is the prompt. Rebuild that message
  // along with the conversation history loaded from the database.
  agent.state.messages = [
    { role: "system", content: systemPrompt, timestamp: Date.now() },
    ...historyMessages,
  ];
  log.debug(`[stavrobot] Loaded ${conversationMessages.length} messages for agent ${agentId}.`);

  let saveChain: Promise<unknown> = Promise.resolve();

  // Tracks whether the subscribe callback persisted any message beyond the
  // initial user row this turn. Declared out here (rather than next to the
  // subscriber) so the post-prompt error handler can read it: if a turn fails
  // after persisting progress, the queue must not retry it.
  let progressPersistedThisTurn = false;

  let resolvedMessage = userMessage;

  let imageContents: ImageContent[] = [];

  // A retry with the row already saved prompts the stored message, which
  // already contains the attachment notices and images, so re-reading the
  // files would only add a way for the retry to fail (a file removed between
  // attempts) without changing what the model sees.
  if (savedUserMessage === undefined && attachments !== undefined && attachments.length > 0) {
    const processed = await processAttachments(attachments);
    resolvedMessage = processed.resolvedMessage !== undefined
      ? (resolvedMessage !== undefined ? `${resolvedMessage}\n\n${processed.resolvedMessage}` : processed.resolvedMessage)
      : resolvedMessage;
    imageContents = processed.imageContents;
  }

  let autoSearchEmbedding: number[] | undefined;
  let autoSearchBlock: string | undefined;
  let autoSearchMessageIds: number[] = [];

  // Only the user's own text can decide whether the message is worth a search.
  // resolvedMessage also carries the attachment notices from processAttachments,
  // whose fixed wording alone clears any word minimum.
  const searchQuery = userMessage !== undefined && countWords(userMessage) >= AUTO_SEARCH_MIN_WORDS
    ? userMessage
    : undefined;

  // The search block and its embedding belong to the fresh message only: the
  // stored one already carries whatever block the first attempt found.
  if (
    savedUserMessage === undefined &&
    isMainAgent &&
    source !== undefined &&
    getChannel(source)?.autoSearch === true &&
    searchQuery !== undefined
  ) {
    const searchStart = Date.now();
    try {
      // The search runs on the user's own text. Appending the block to the
      // message afterwards is fine, but embedding the block as well would feed
      // the search results back into the index they came from.
      const searchResults = await runSearch(pool, searchQuery, AUTO_SEARCH_LIMIT, getMainAgentId(), compaction, config.embeddings, {
        maximumSemanticDistance: AUTO_SEARCH_MAXIMUM_SEMANTIC_DISTANCE,
        excludedTableNames: AUTO_SEARCH_EXCLUDED_TABLE_NAMES,
        excludePreviouslyShownMessages: true,
      });
      const searchDuration = Date.now() - searchStart;
      log.debug(`[stavrobot] auto-search completed in ${searchDuration}ms (${searchResults.tableResults.length} table results, ${searchResults.messages.length} messages)`);

      autoSearchEmbedding = searchResults.queryEmbedding;

      const hasResults = searchResults.tableResults.length > 0 || searchResults.messages.length > 0;
      if (hasResults) {
        autoSearchBlock = buildAutoSearchBlock(searchResults, searchQuery);
        autoSearchMessageIds = searchResults.messages.map((message) => message.id);
      }
    } catch (error) {
      log.warn("[stavrobot] auto-search failed, continuing without results:", error instanceof Error ? error.message : String(error));
    }
  }

  // Capture the full tool list before any subagent filtering. The outer
  // finally restores it on every exit path: the shared Agent instance outlives
  // a single turn, and if a subagent's restricted list were left in place after
  // an exception (getApiKey, saveMessage, the embedding insert, or subscribe can
  // all throw after the swap but before the inner try), the next turn would run
  // with the wrong tools.
  const fullTools = agent.state.tools;
  let toolsWereSwapped = false;

  // This try/catch/finally wraps the entire turn body so that ANY error
  // escaping after the subscribe callback persisted progress is wrapped in
  // TurnProgressPersistedError (see the catch block).
  try {
    // The auto-search block is part of the stored message, not injected at send
    // time. The history reloaded on the next turn then matches what the model
    // saw on this one, so the prompt cache prefix stays valid.
    const userMessageText = formatUserMessage(resolvedMessage ?? "", source, senderLabel, participant);
    const messageToSend = autoSearchBlock !== undefined
      ? `${userMessageText}\n\n${autoSearchBlock}`
      : userMessageText;

    // Filter tools for subagents based on their allowed_tools list. The main
    // agent always gets the full tool set. For subagents, we temporarily swap
    // the tool list here and restore it in the outer finally.
    if (!isMainAgent) {
      const allowedTools = subagentRow?.allowedTools ?? [];
      const allowedPlugins = subagentRow?.allowedPlugins ?? [];
      agent.state.tools = filterToolsForSubagent(fullTools, allowedTools, allowedPlugins, { pool, agentId });
      toolsWereSwapped = true;
    }

    // Extra tools belong to this turn only, and they are appended after the
    // subagent filter so a subagent's allowed list cannot drop the tools the
    // caller supplied for this request. The outer finally's restore removes them.
    if (extraTools !== undefined && extraTools.length > 0) {
      agent.state.tools = [...agent.state.tools, ...extraTools.map(wrapToolWithLogging)];
      toolsWereSwapped = true;
    }

    // The Pi agent loop's getApiKey callback runs inside an async context where thrown
    // errors become unhandled promise rejections that crash Node rather than propagating
    // through the stream's async iterator. By checking auth here before entering the agent
    // loop, we ensure AuthError propagates cleanly to the queue's error handler. This does
    // not cover the rare case where a token expires mid-conversation between tool calls.
    await getApiKey(config);

    // The user message is saved before agent.prompt() so it is persisted even
    // if the model is unreachable and all retries fail. On a retry whose first
    // attempt never reached the save, this is the only chance to store it; when
    // it did, the stored row is prompted again instead of writing a second copy.
    // onUserMessageSaved tells the queue which of the two happened, so the next
    // attempt does not have to guess.
    let promptMessage: AgentMessage;
    if (savedUserMessage !== undefined) {
      promptMessage = savedUserMessage;
    } else {
      // Pi accepts a message object, so build the row in the shape it would
      // make from a text prompt (a single text block followed by any image
      // blocks) and save that same object. A string row would reload as a
      // string and be sent in a different shape on the next turn, missing the
      // cached prefix.
      promptMessage = {
        role: "user",
        content: [{ type: "text", text: messageToSend }, ...imageContents],
        timestamp: Date.now(),
      };
      const savedUserMessageId = await saveMessage(pool, promptMessage, agentId, senderIdentityId, senderAgentId, autoSearchMessageIds);
      onUserMessageSaved?.(promptMessage);
      if (autoSearchEmbedding !== undefined) {
        const vectorLiteral = `[${autoSearchEmbedding.join(",")}]`;
        await pool.query(
          "INSERT INTO message_embeddings (message_id, embedding) VALUES ($1, $2) ON CONFLICT DO NOTHING",
          [savedUserMessageId, vectorLiteral],
        );
        log.debug(`[stavrobot] auto-search embedding stored for message ${savedUserMessageId}`);
      }
    }

    // The initial user message is stored before the prompt (saved above, or
    // reloaded from the previous attempt on a retry). The agent-loop still
    // fires a message_end event for it, which must be skipped to avoid a
    // duplicate row.
    // Steered messages injected mid-run also arrive as user message_end events
    // and must be persisted. This flag starts false; the first user event sets
    // it to true (skipping the save) and all subsequent user events are steered
    // messages that get saved without sender metadata.
    let initialPromptEventConsumed = false;

    // The silent-subagent nudge below is a second prompt() call, so its own user
    // message arrives after the initial prompt event was already consumed and
    // would otherwise look like a steered message. The flag is set right before
    // that prompt and cleared by its first user message_end, so the queue never
    // counts the nudge as delivered steering.
    let nudgePromptMessagePending = false;

    // Whether the model called a send tool in this turn. Any call counts, even
    // one whose tool result is an error, because the person may still have seen
    // an attempt to reach them. Used to nudge chat-triggered subagents that end
    // their turn silently.
    let sendToolCallObserved = false;

    let awaitingFirstTextDelta = true;

    const unsubscribe = agent.subscribe((event) => {
      if (event.type === "message_start" && event.message.role === "assistant") {
        awaitingFirstTextDelta = true;
      }
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        onTextDelta?.(event.assistantMessageEvent.delta, awaitingFirstTextDelta);
        awaitingFirstTextDelta = false;
      }
      if (event.type === "message_end") {
        const message = event.message;
        if (message.role === "assistant") {
          const assistantMessage = message as unknown as AssistantMessage;
          if (assistantMessage.content.some((block) => block.type === "toolCall" && SEND_TOOL_NAMES.has(block.name))) {
            sendToolCallObserved = true;
          }
          if (assistantMessage.stopReason === "error" || assistantMessage.stopReason === "aborted") {
            return;
          }
          // Logged only after the error check because the agent loop also emits
          // synthetic error messages that were never sent to the provider. Their
          // timestamp is not a request start, so recording it would corrupt the
          // gap that the next line reports.
          const usage = assistantMessage.usage;
          const previousRequestTimestamp = lastModelRequestTimestamps.get(agentId);
          const sincePreviousRequest = previousRequestTimestamp === undefined
            ? "none"
            : `${((assistantMessage.timestamp - previousRequestTimestamp) / 1000).toFixed(1)}s`;
          log.info(`[stavrobot] Model usage: agent=${agentId} input=${usage.input} output=${usage.output} cacheRead=${usage.cacheRead} cacheWrite=${usage.cacheWrite} sincePreviousRequest=${sincePreviousRequest}`);
          lastModelRequestTimestamps.set(agentId, assistantMessage.timestamp);
        }
        if (
          message.role === "user" ||
          message.role === "assistant" ||
          message.role === "toolResult"
        ) {
          if (message.role === "user" && !initialPromptEventConsumed) {
            // The initial prompt message_end event: already stored, skip it.
            initialPromptEventConsumed = true;
          } else {
            if (message.role === "user") {
              if (nudgePromptMessagePending) {
                nudgePromptMessagePending = false;
              } else {
                onSteeredMessageDelivered?.();
              }
            }
            // Any persisted message here represents progress beyond the initial
            // user row: a steered user message, an assistant turn, or a tool
            // result. Steered messages are saved without sender metadata because
            // they come from the same owner session already established above.
            progressPersistedThisTurn = true;
            // Attach a no-op rejection handler to each appended link so Node's
            // default unhandled-rejection behaviour does not crash the process
            // while agent.prompt() is still running (a turn can take minutes, so
            // a save may reject long before the finally observes the chain). The
            // real handling happens at `await saveChain` in the finally below,
            // which still rethrows the first failure; the no-op catch only
            // marks the intermediate link as observed.
            const next = saveChain.then(() => saveMessage(pool, message, agentId));
            void next.catch(() => {});
            saveChain = next;
          }
        }
      }
    });

    try {
      await agent.prompt(promptMessage);

      if (
        !isMainAgent &&
        source !== undefined &&
        getChannel(source)?.nudgesSilentSubagent === true &&
        !sendToolCallObserved &&
        !agent.state.errorMessage &&
        shouldForwardSubagentFinalText(extractFinalAssistantText(agent.state.messages))
      ) {
        log.info(`[stavrobot] Subagent ${agentId} ended a chat-triggered turn without a send tool call but left a report; nudging it to send any reply.`);
        nudgePromptMessagePending = true;
        await agent.prompt(NO_SEND_NUDGE_TEXT);
      }
    } finally {
      unsubscribe();
      await saveChain;
    }

    if (agent.state.errorMessage) {
      const errorJson = JSON.stringify(agent.state.errorMessage);
      // Check if the error was caused by an intentional abort by looking at the
      // last assistant message's stopReason. agent.state.error is a plain string
      // (the error message), not the message object, so we must inspect the
      // conversation history instead.
      const wasAborted = agent.state.messages.some((message) => {
        if (message.role !== "assistant") return false;
        const assistantMessage = message as unknown as AssistantMessage;
        return assistantMessage.stopReason === "aborted";
      });
      // Remove error/aborted assistant messages from in-memory state so the next
      // prompt starts clean. These messages are stripped by the library's
      // transformMessages anyway, but leaving them in state can orphan adjacent
      // toolResult messages and cause 400 errors on subsequent prompts.
      const cleanedMessages = agent.state.messages.filter((message) => {
        if (message.role !== "assistant") return true;
        const assistantMessage = message as unknown as AssistantMessage;
        return assistantMessage.stopReason !== "error" && assistantMessage.stopReason !== "aborted";
      });
      agent.state.messages = cleanedMessages;
      if (wasAborted) {
        log.info("[stavrobot] Agent aborted.");
        const cancellationMessage = {
          role: "user" as const,
          content: [{ type: "text" as const, text: "[The user cancelled the previous request with /stop.]" }],
          timestamp: Date.now(),
        };
        agent.state.messages = [...agent.state.messages, cancellationMessage];
        await saveMessage(pool, cancellationMessage, agentId);
        throw new AbortError();
      }
      log.error("[stavrobot] Agent error:", errorJson);
      // Throw a plain Error here. The outer catch wraps it in
      // TurnProgressPersistedError when progress was already persisted, so a
      // retry would not replay tool side effects.
      throw new Error(`Agent error: ${errorJson}`);
    }

    const responseText = extractFinalAssistantText(agent.state.messages);

    const compactionThreshold = agentCompactionThresholds.get(agent) ?? Math.floor(agent.state.model.contextWindow * COMPACTION_THRESHOLD_FRACTION);
    void triggerCompactionIfNeeded(agent, pool, agentId, config, compactionThreshold);

    return responseText;
  } catch (error) {
    // Any error escaping the turn after the subscribe callback persisted a
    // message beyond the initial user row must not be retried: reloading that
    // progress would replay every tool side effect (duplicate outbound
    // messages, duplicate external calls). Wrap such errors so the queue can
    // tell them apart from a clean failure. AbortError is excluded because an
    // abort is a clean resolution with nothing to replay. AuthError is excluded
    // because the queue already handles it without retrying and wrapping it
    // would replace the login prompt with a generic failure message.
    if (progressPersistedThisTurn && !(error instanceof AbortError) && !(error instanceof AuthError)) {
      const originalMessage = error instanceof Error ? error.message : String(error);
      throw new TurnProgressPersistedError(originalMessage);
    }
    throw error;
  } finally {
    // Restore the full tool list if this turn replaced it, either by filtering
    // for a subagent or by appending the turn's extra tools. This lives in the
    // outer finally rather than the inner one so exceptions thrown before the
    // inner try (getApiKey, saveMessage, embedding insert, subscribe) still
    // restore the tools. Without this, the shared Agent instance would keep
    // this turn's tool list for the next turn.
    if (toolsWereSwapped) {
      agent.state.tools = fullTools;
    }
  }
}
