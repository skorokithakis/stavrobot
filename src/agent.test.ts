import { describe, it, expect, vi, type MockedFunction, beforeEach } from "vitest";
import fc from "fast-check";
import type { Agent, AgentMessage, AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonObject } from "@earendil-works/pi-ai";
import { complete } from "@earendil-works/pi-ai/compat";
import type { Pool } from "pg";
import { serializeMessagesForSummary, filterToolsForSubagent, buildPluginAccessMap, formatPluginListSection, truncateContext, createManageKnowledgeTool, createManageCronTool, handlePrompt, createAgent, escalatingSummarize, selectCompactionCutIndex, isTurnBoundary, triggerCompactionIfNeeded, formatUserMessage, CHARS_PER_TOKEN, wrapToolWithLogging } from "./agent/index.js";
import { toolSuccess } from "./tool-result.js";
import { listScriptNames } from "./scripts.js";
import { encodeToToon } from "./toon.js";
import { getApiKey } from "./auth.js";
import { loadMessages, loadAllMemories, loadAllScratchpadTitles, getMainAgentId, saveMessage, loadAgent, loadLatestCompaction, saveCompaction, isOwnerIdentity } from "./database.js";
import { runSearch } from "./search.js";
import { AUTO_SEARCH_BLOCK_HEADER } from "./embeddings.js";
import { internalFetch } from "./internal-fetch.js";
import { AbortError, TurnProgressPersistedError } from "./errors.js";
import { NOTHING_TO_REPORT } from "./subagent-report.js";
import { log } from "./log.js";

// Mock all heavy dependencies so the module loads without real infrastructure.
vi.mock("./database.js", () => ({
  executeSql: vi.fn(),
  loadMessages: vi.fn(),
  saveMessage: vi.fn(),
  saveCompaction: vi.fn(),
  loadLatestCompaction: vi.fn(),
  loadAllMemories: vi.fn(),
  upsertMemory: vi.fn(),
  deleteMemory: vi.fn(),
  upsertScratchpad: vi.fn(),
  deleteScratchpad: vi.fn(),
  readScratchpad: vi.fn(),
  createCronEntry: vi.fn(),
  updateCronEntry: vi.fn(),
  deleteCronEntry: vi.fn(),
  listCronEntries: vi.fn(),
  loadAllScratchpadTitles: vi.fn(),
  resolveRecipient: vi.fn(),
  resolveInterlocutorByName: vi.fn(),
  getMainAgentId: vi.fn(),
  isOwnerIdentity: vi.fn().mockReturnValue(false),
  loadAgent: vi.fn(),
}));
vi.mock("./config.js", () => ({
  loadPostgresConfig: vi.fn().mockReturnValue({}),
}));
vi.mock("./log.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("./allowlist.js", () => ({ isInAllowlist: vi.fn() }));
vi.mock("./uploads.js", () => ({}));
vi.mock("./auth.js", () => ({
  getApiKey: vi.fn(),
  AuthError: class AuthError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "AuthError";
    }
  },
}));
vi.mock("./queue.js", () => ({}));
vi.mock("./scheduler.js", () => ({ reloadScheduler: vi.fn(), isValidCronExpression: vi.fn().mockReturnValue(true) }));
vi.mock("./plugin-tools.js", () => ({
  createManagePluginsTool: vi.fn().mockReturnValue(makeMinimalTool("manage_plugins")),
  createRunPluginToolTool: vi.fn().mockReturnValue(makeMinimalTool("run_plugin_tool")),
  createRequestCodingTaskTool: vi.fn().mockReturnValue(makeMinimalTool("request_coding_task")),
}));
vi.mock("./python.js", () => ({ createRunPythonTool: vi.fn().mockReturnValue(makeMinimalTool("run_python")) }));
vi.mock("./pages.js", () => ({ createManagePagesTool: vi.fn().mockReturnValue(makeMinimalTool("manage_pages")) }));
vi.mock("./files.js", () => ({ createManageFilesTool: vi.fn().mockReturnValue(makeMinimalTool("manage_files")) }));
vi.mock("./interlocutors.js", () => ({ createManageInterlocutorsTool: vi.fn().mockReturnValue(makeMinimalTool("manage_interlocutors")) }));
vi.mock("./agents.js", () => ({ createManageAgentsTool: vi.fn().mockReturnValue(makeMinimalTool("manage_agents")) }));
vi.mock("./send-agent-message.js", () => ({ createSendAgentMessageTool: vi.fn().mockReturnValue(makeMinimalTool("send_agent_message")) }));
vi.mock("./search.js", () => ({ createSearchTool: vi.fn().mockReturnValue(makeMinimalTool("search")), runSearch: vi.fn() }));
vi.mock("./upload-tools.js", () => ({ createManageUploadsTool: vi.fn().mockReturnValue(makeMinimalTool("manage_uploads")) }));
vi.mock("./scripts.js", () => ({
  createManageScriptsTool: vi.fn().mockReturnValue(makeMinimalTool("manage_scripts")),
  runScriptForAgent: vi.fn(),
  listScriptNames: vi.fn(),
  isValidScriptTimeoutSeconds: (value: unknown): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 300,
  DEFAULT_SCRIPT_TIMEOUT_SECONDS: 30,
  MIN_SCRIPT_TIMEOUT_SECONDS: 1,
  MAX_SCRIPT_TIMEOUT_SECONDS: 300,
}));
vi.mock("./telegram.js", () => ({ convertMarkdownToTelegramHtml: vi.fn() }));
vi.mock("./toon.js", () => ({ encodeToToon: vi.fn() }));
vi.mock("./signal.js", () => ({ sendSignalMessage: vi.fn(), sendSignalTyping: vi.fn() }));
vi.mock("./telegram-api.js", () => ({ sendTelegramMessage: vi.fn(), sendTelegramTyping: vi.fn() }));
vi.mock("./internal-fetch.js", () => ({ internalFetch: vi.fn() }));
vi.mock("./whatsapp-api.js", () => ({
  getWhatsappSocket: vi.fn(),
  e164ToJid: vi.fn(),
  sendWhatsappTextMessage: vi.fn(),
  sendWhatsappPresence: vi.fn(),
}));
vi.mock("./email-api.js", () => ({ sendEmail: vi.fn() }));
vi.mock("./temp-dir.js", () => ({ TEMP_ATTACHMENTS_DIR: "/tmp/attachments" }));
vi.mock("./errors.js", () => ({
  AbortError: class AbortError extends Error {
    constructor() {
      super("Agent aborted.");
      this.name = "AbortError";
    }
  },
  TurnProgressPersistedError: class TurnProgressPersistedError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "TurnProgressPersistedError";
    }
  },
}));
vi.mock("@earendil-works/pi-ai", () => ({
  Type: {
    Object: vi.fn().mockReturnValue({}),
    String: vi.fn().mockReturnValue({}),
    Optional: vi.fn().mockReturnValue({}),
    Union: vi.fn().mockReturnValue({}),
    Literal: vi.fn().mockReturnValue({}),
    Number: vi.fn().mockReturnValue({}),
    Boolean: vi.fn().mockReturnValue({}),
    Array: vi.fn().mockReturnValue({}),
    Record: vi.fn().mockReturnValue({}),
  },
}));
vi.mock("@earendil-works/pi-ai/compat", () => ({
  complete: vi.fn(),
  streamSimple: vi.fn(),
}));
vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  getBuiltinModel: vi.fn().mockReturnValue({ contextWindow: 200000 }),
}));
// makeMinimalTool is hoisted so it can be used in vi.mock factories below.
// Tool factory mocks need to return a valid AgentTool so createAgent can call
// wrapToolWithLogging on each tool without crashing.
const { makeMinimalTool } = vi.hoisted(() => {
  function makeMinimalTool(name: string): { name: string; label: string; description: string; parameters: Record<string, never>; execute: () => Promise<never> } {
    return {
      name,
      label: name,
      description: `Mock ${name}`,
      parameters: {},
      execute: async () => { throw new Error(`${name} not implemented in tests`); },
    };
  }
  return { makeMinimalTool };
});

// FakeAgent is hoisted so it can be referenced in the vi.mock factory below.
// It captures the transformContext callback from createAgent and calls it when
// prompt() is invoked, allowing integration tests to observe what context the
// agent would send to the LLM without needing a real LLM connection.
const { FakeAgent } = vi.hoisted(() => {
  class FakeAgent {
    private transformContextFn?: (messages: unknown[]) => Promise<unknown[]>;
    public capturedContextMessages: unknown[] | undefined;
    // State is a single mutable object so assignments from the code under test
    // (agent.state.tools = ..., agent.state.messages = ...) persist, mirroring
    // the real Agent. A getter returning a fresh object each call would
    // silently swallow such mutations and hide regressions like a filtered tool
    // list leaking into the next turn.
    public state: {
      tools: unknown[];
      messages: unknown[];
      systemPrompt: string;
      model: { contextWindow: number };
      errorMessage: string | undefined;
    };
    // Set this before calling prompt() to make it throw.
    public promptError: Error | undefined = undefined;
    // Per-prompt throw overrides. Each call shifts one entry, so a test can let
    // the first prompt succeed and make a later prompt (e.g. the nudge) fail.
    public promptErrors: Array<Error | undefined> = [];
    // Per-prompt values for state.errorMessage, applied after the prompt's
    // scripted events. Lets a test model an abort detected at the end of a
    // specific prompt without throwing out of prompt() itself.
    public promptStateErrorMessages: Array<string | undefined> = [];
    // Events emitted before promptError is thrown. Lets a test model a turn
    // that streams an assistant message_end (persisting progress) and then
    // fails mid-stream.
    public eventsBeforeError: unknown[] = [];
    // Steered messages to emit as message_end events during prompt().
    public steeringMessages: unknown[] = [];
    // Events to emit during successive prompt() calls, after the initial user
    // message and any steering messages. Each call shifts one batch, so tests
    // can script a nudge followed by a reply. Message_end events are also
    // appended to state.messages, mirroring the real agent's transcript.
    public promptEvents: unknown[][] = [];
    public promptMessages: unknown[] = [];
    private listeners: Array<(e: unknown) => void> = [];

    constructor(opts?: {
      initialState?: {
        tools?: unknown[];
        messages?: unknown[];
        systemPrompt?: string;
        model?: unknown;
      };
      transformContext?: (messages: unknown[]) => Promise<unknown[]>;
    }) {
      this.transformContextFn = opts?.transformContext;
      this.state = {
        tools: opts?.initialState?.tools ?? [],
        messages: opts?.initialState?.messages ?? [],
        systemPrompt: opts?.initialState?.systemPrompt ?? "",
        model: (opts?.initialState?.model as { contextWindow: number }) ?? { contextWindow: 200000 },
        errorMessage: undefined,
      };
    }

    subscribe(fn: (e: unknown) => void): () => void {
      this.listeners.push(fn);
      return () => {
        this.listeners = this.listeners.filter((l) => l !== fn);
      };
    }

    emit(event: unknown): void {
      for (const listener of this.listeners) {
        listener(event);
      }
    }

    async prompt(message: unknown, images?: unknown[]): Promise<void> {
      this.promptMessages.push(message);
      const promptError = this.promptErrors.length > 0 ? this.promptErrors.shift() : this.promptError;
      if (promptError !== undefined) {
        for (const event of this.eventsBeforeError) {
          this.emit(event);
        }
        throw promptError;
      }
      // Mirror the real Agent's normalisation of a string prompt into a text
      // block plus any image blocks, so tests can compare the live message with
      // the row saved to the database.
      if (this.transformContextFn !== undefined) {
        // Mirror the real Agent: append the incoming user message to the stored
        // messages before invoking transformContext, so the callback sees the
        // full context (history + new prompt) exactly as the real agent does.
        const userMessage = typeof message === "string"
          ? { role: "user", content: [{ type: "text", text: message }, ...(images ?? [])], timestamp: Date.now() }
          : message;
        this.capturedContextMessages = await this.transformContextFn([...this.state.messages, userMessage]);
      }
      // Fire message_end for the initial prompt message (mirrors the real agent-loop).
      const promptMessage = typeof message === "string"
        ? { role: "user", content: [{ type: "text", text: message }, ...(images ?? [])], timestamp: Date.now() }
        : message;
      this.emit({ type: "message_end", message: promptMessage });
      // Fire message_end for any queued steered messages.
      for (const steered of this.steeringMessages) {
        this.emit({ type: "message_end", message: steered });
      }
      this.steeringMessages = [];
      // Emit the scripted events for this prompt call, appending message_end
      // messages to the transcript like the real agent does.
      const events = this.promptEvents.shift() ?? [];
      for (const event of events) {
        const messageEvent = event as { type?: string; message?: unknown };
        if (messageEvent.type === "message_end" && messageEvent.message !== undefined) {
          this.state.messages.push(messageEvent.message);
        }
        this.emit(event);
      }
      if (this.promptStateErrorMessages.length > 0) {
        const stateErrorMessage = this.promptStateErrorMessages.shift();
        if (stateErrorMessage !== undefined) {
          this.state.errorMessage = stateErrorMessage;
        }
      }
    }
  }

  return { FakeAgent };
});

vi.mock("@earendil-works/pi-agent-core", () => ({
  Agent: FakeAgent,
}));

// Helper to build a minimal assistant message without filling in all required
// fields that the serializer never reads (api, provider, model). Usage and
// timestamp are present because the usage logging reads them.
function assistantMessage(content: AgentMessage["content"]): AgentMessage {
  return {
    role: "assistant",
    content,
    stopReason: "stop",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: 0,
  } as unknown as AgentMessage;
}

// Helper to build a minimal tool result message.
function toolResultMessage(toolName: string, text: string): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: "tc",
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 0,
  } as unknown as AgentMessage;
}

describe("wrapToolWithLogging", () => {
  it("logs details.logMessage instead of the result text when present", async () => {
    vi.mocked(log.info).mockClear();
    const tool = wrapToolWithLogging({
      name: "manage_pages",
      label: "Manage pages",
      description: "Test tool",
      parameters: {} as never,
      execute: async () => toolSuccess("plaintext token value", "Token created. Token value omitted from log."),
    });

    await tool.execute("call", {});

    expect(log.info).toHaveBeenCalledWith("[stavrobot] tool: manage_pages -> Token created. Token value omitted from log.");
    expect(vi.mocked(log.info).mock.calls.flat().join(" ")).not.toContain("plaintext token value");
  });

  it("logs the result text when details.logMessage is absent", async () => {
    vi.mocked(log.info).mockClear();
    const tool = wrapToolWithLogging({
      name: "manage_knowledge",
      label: "Manage knowledge",
      description: "Test tool",
      parameters: {} as never,
      execute: async () => toolSuccess("ordinary result"),
    });

    await tool.execute("call", {});

    expect(log.info).toHaveBeenCalledWith("[stavrobot] tool: manage_knowledge -> ordinary result");
  });
});

describe("serializeMessagesForSummary", () => {
  interface ToolCallArgumentCase {
    label: string;
    toolName: string;
    arguments: JsonObject;
    expected: string;
  }

  const toolCallArgumentCases: ToolCallArgumentCase[] = [
    {
      label: "string arguments",
      toolName: "send_signal_message",
      arguments: { recipient: "+1234567890", message: "Hello!" },
      expected: `Assistant called send_signal_message(recipient="+1234567890", message="Hello!")`,
    },
    {
      label: "number and boolean arguments",
      toolName: "some_tool",
      arguments: { count: 42, enabled: true, disabled: false },
      expected: "Assistant called some_tool(count=42, enabled=true, disabled=false)",
    },
    {
      label: "a null argument",
      toolName: "some_tool",
      arguments: { value: null },
      expected: "Assistant called some_tool(value=null)",
    },
    {
      label: "an object argument",
      toolName: "execute_sql",
      arguments: { query: "SELECT 1", options: { timeout: 5000 } },
      expected: `Assistant called execute_sql(query="SELECT 1", options={"timeout":5000})`,
    },
  ];

  it.each(toolCallArgumentCases)("serializes a tool call with $label", ({ toolName, arguments: toolArguments, expected }) => {
    const messages: AgentMessage[] = [
      assistantMessage([
        { type: "toolCall", id: "tc1", name: toolName, arguments: toolArguments },
      ]),
    ];
    expect(serializeMessagesForSummary(messages)).toBe(expected);
  });

  it("emits one line per tool call when multiple tool calls are present", () => {
    const messages: AgentMessage[] = [
      assistantMessage([
        {
          type: "toolCall",
          id: "tc6",
          name: "tool_a",
          arguments: { x: "foo" },
        },
        {
          type: "toolCall",
          id: "tc7",
          name: "tool_b",
          arguments: { y: 1 },
        },
      ]),
    ];
    const result = serializeMessagesForSummary(messages);
    expect(result).toBe(
      `Assistant called tool_a(x="foo")\nAssistant called tool_b(y=1)`,
    );
  });

  it("handles a full conversation with user, assistant text+tool, and tool result", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "Send a message to Alice", timestamp: 0 },
      assistantMessage([
        { type: "text", text: "Sure, sending now." },
        {
          type: "toolCall",
          id: "tc1",
          name: "send_signal_message",
          arguments: { recipient: "+1", message: "Hey Alice!" },
        },
      ]),
      toolResultMessage("send_signal_message", "Message sent successfully."),
    ];
    const result = serializeMessagesForSummary(messages);
    expect(result).toBe(
      [
        "User: Send a message to Alice",
        "Assistant: Sure, sending now.",
        `Assistant called send_signal_message(recipient="+1", message="Hey Alice!")`,
        "Tool result (send_signal_message): Message sent successfully.",
      ].join("\n"),
    );
  });
});

function resultText(result: Awaited<ReturnType<AgentTool["execute"]>>): string {
  const block = result.content.find((entry) => entry.type === "text");
  return block !== undefined && block.type === "text" ? block.text : "";
}

// Minimal AgentTool factory for testing filterToolsForSubagent.
function makeTool(name: string): AgentTool {  return {
    name,
    label: name,
    description: `Tool ${name}`,
    parameters: {} as AgentTool["parameters"],
    execute: vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
      details: {},
    }),
  };
}

// Arbitraries shared by the property tests below. The names are drawn from a
// small alphabet so generated entry lists collide often enough for order and
// override rules to be exercised.
const pluginNameArbitrary = fc.constantFrom("alpha", "beta", "gamma");
const pluginEntryArbitrary = fc.oneof(
  pluginNameArbitrary,
  fc.tuple(pluginNameArbitrary, fc.constantFrom("one", "two", "three")).map(([pluginName, toolName]) => `${pluginName}.${toolName}`),
);

function accessMapEntries(map: Map<string, Set<string> | "*">): Array<[string, string[] | "*"]> {
  return [...map]
    .map(([pluginName, tools]): [string, string[] | "*"] => [pluginName, tools === "*" ? "*" : [...tools].sort()])
    .sort(([first], [second]) => first.localeCompare(second));
}

describe("buildPluginAccessMap (properties)", () => {
  it("prop: entry order never changes the map and a bare plugin entry always wins", () => {
    fc.assert(
      fc.property(fc.array(pluginEntryArbitrary), (entries) => {
        const map = buildPluginAccessMap(entries);
        // A bare name covers its whole plugin, whichever dotted entries share the list.
        for (const entry of entries.filter((value) => !value.includes("."))) {
          expect(map.get(entry)).toBe("*");
        }
        expect(accessMapEntries(map)).toEqual(accessMapEntries(buildPluginAccessMap([...entries].reverse())));
      }),
    );
  });
});

describe("filterToolsForSubagent", () => {
  it("excludes tools not in the allowed list", () => {
    const tools = [makeTool("db_search"), makeTool("manage_cron"), makeTool("send_agent_message")];
    const result = filterToolsForSubagent(tools, ["db_search"], []);
    expect(result.map((t) => t.name)).toEqual(["db_search"]);
  });

  it.each([
    "execute_sql",
    "manage_interlocutors",
    "manage_pages",
    "manage_agents",
    "manage_plugins",
    "request_coding_task",
    "send_agent_message",
  ])("does not grant %s by name or by action without a wildcard", (name) => {
    const result = filterToolsForSubagent([makeTool(name)], [name, `${name}.list`], []);
    expect(result).toEqual([]);
  });

  it("keeps action restrictions when a wildcard and forbidden entries are listed too", async () => {
    const tools = [makeTool("execute_sql"), makeTool("manage_uploads"), makeTool("db_search")];
    const result = filterToolsForSubagent(tools, ["*", "execute_sql", "manage_uploads.read"], []);
    expect(result.map((t) => t.name)).toEqual(["manage_uploads"]);
    await result[0].execute("id1", { action: "delete" });
    expect(tools[1].execute).not.toHaveBeenCalled();
  });

  it.each([
    { label: "allowedTools lists it", allowedTools: ["db_search", "send_agent_message"], expected: ["db_search"] },
    { label: "it is the only allowed tool", allowedTools: ["send_agent_message"], expected: [] },
    { label: "allowedTools is empty", allowedTools: [], expected: [] },
  ])("excludes send_agent_message when $label", ({ allowedTools, expected }) => {
    const tools = [makeTool("db_search"), makeTool("send_agent_message")];
    const result = filterToolsForSubagent(tools, allowedTools, []);
    expect(result.map((t) => t.name)).toEqual(expected);
  });

  it.each([
    { label: "allowedTools lists it", allowedTools: ["db_search", "manage_scripts"], expected: ["db_search"] },
    { label: "a wildcard entry names it", allowedTools: ["manage_scripts.*"], expected: [] },
    { label: "only invalid script grants are listed", allowedTools: ["manage_scripts.", "manage_scripts.Bad", "manage_scripts.a.b"], expected: [] },
    { label: "allowedTools is empty", allowedTools: [], expected: [] },
  ])("excludes manage_scripts when $label", ({ allowedTools, expected }) => {
    const tools = [makeTool("db_search"), makeTool("manage_scripts")];
    const result = filterToolsForSubagent(tools, allowedTools, []);
    expect(result.map((t) => t.name)).toEqual(expected);
  });

  it("wraps manage_scripts for exact named grants and restricts actions and script names", async () => {
    vi.mocked(encodeToToon).mockReturnValueOnce("scripts: alpha, beta");
    const tool = makeTool("manage_scripts");
    const result = filterToolsForSubagent(
      [tool],
      ["manage_scripts.beta", "manage_scripts.alpha"],
      [],
    );
    expect(result).toHaveLength(1);
    const wrapped = result[0];
    expect(wrapped).not.toBe(tool);
    expect(wrapped.description).toContain("alpha, beta");

    const listResponse = await wrapped.execute("list-id", { action: "list" });
    expect(resultText(listResponse)).toBe("scripts: alpha, beta");
    expect(encodeToToon).toHaveBeenCalledWith({ scripts: ["alpha", "beta"] });
    expect(tool.execute).not.toHaveBeenCalled();

    for (const [index, params] of [
      { action: "help" },
      { action: "read", name: "alpha" },
      { action: "write", name: "alpha", content: "#!/bin/sh\n" },
      { action: "edit", name: "beta", edits: [] },
      { action: "run", name: "beta" },
    ].entries()) {
      await wrapped.execute(`allowed-${index}`, params);
    }
    expect(tool.execute).toHaveBeenCalledTimes(5);

    for (const testCase of [
      { params: { action: "read", name: "gamma" }, text: 'Script "gamma" is not allowed for this agent.' },
      { params: { action: "run", name: "gamma" }, text: 'Script "gamma" is not allowed for this agent.' },
      { params: { action: "delete", name: "alpha" }, text: 'Action "delete" is not allowed on tool "manage_scripts"' },
      { params: { action: "schedule", name: "alpha" }, text: 'Action "schedule" is not allowed on tool "manage_scripts"' },
      { params: { action: "write", name: "" }, text: "name is required for write" },
    ]) {
      const response = await wrapped.execute("denied-id", testCase.params);
      expect(resultText(response)).toContain(testCase.text);
    }
    expect(tool.execute).toHaveBeenCalledTimes(5);
  });

  it("rechecks named script grants at tool dispatch and revokes a grant removed during the turn", async () => {
    const pool = {} as Pool;
    const tool = makeTool("manage_scripts");
    vi.mocked(loadAgent)
      .mockResolvedValueOnce({
        id: 2,
        name: "helper",
        systemPrompt: "",
        allowedTools: ["manage_scripts.alpha"],
        allowedPlugins: [],
        createdAt: new Date(),
      })
      .mockResolvedValueOnce({
        id: 2,
        name: "helper",
        systemPrompt: "",
        allowedTools: [],
        allowedPlugins: [],
        createdAt: new Date(),
      });
    const wrapped = filterToolsForSubagent([tool], ["manage_scripts.alpha"], [], { pool, agentId: 2 })[0];
    expect(wrapped).toBeDefined();

    const allowed = await wrapped.execute("allowed", { action: "read", name: "alpha" });
    expect(resultText(allowed)).toBe("ok");
    expect(tool.execute).toHaveBeenCalledTimes(1);

    const revoked = await wrapped.execute("revoked", { action: "read", name: "alpha" });
    expect(resultText(revoked)).toContain('Script "alpha" is not allowed for this agent.');
    expect(tool.execute).toHaveBeenCalledTimes(1);
    expect(loadAgent).toHaveBeenNthCalledWith(1, pool, 2);
    expect(loadAgent).toHaveBeenNthCalledWith(2, pool, 2);
  });

  it("still refuses to let a subagent with a named script grant schedule a script", async () => {
    vi.mocked(getMainAgentId).mockReturnValue(1);
    const cronTool = createManageCronTool({} as Pool, () => 2);
    const tools = filterToolsForSubagent(
      [cronTool, makeTool("manage_scripts")],
      ["manage_cron", "manage_scripts.alpha"],
      [],
    );
    const cron = tools.find((tool) => tool.name === "manage_cron");
    expect(cron).toBeDefined();

    const response = await cron!.execute("tc1", {
      action: "create",
      note: "Check.",
      schedule: "0 9 * * *",
      script: "alpha",
    });

    expect(resultText(response)).toContain("script is only available to the main agent");
  });

  it("includes a tool as-is when a bare name is given", async () => {
    const tool = makeTool("manage_uploads");
    const result = filterToolsForSubagent([tool], ["manage_uploads"], []);
    expect(result[0]).toBe(tool);
  });

  it("wraps execute for dotted entries and allows the listed action", async () => {
    const tool = makeTool("manage_uploads");
    const result = filterToolsForSubagent([tool], ["manage_uploads.list"], []);
    const wrapped = result.find((t) => t.name === "manage_uploads");
    expect(wrapped).toBeDefined();
    // The wrapped tool should not be the original object.
    expect(wrapped).not.toBe(tool);
    // Calling with the allowed action should delegate to the original execute.
    await wrapped!.execute("id1", { action: "list" });
    expect(tool.execute).toHaveBeenCalledWith("id1", { action: "list" }, undefined, undefined);
  });

  it("wraps execute and rejects a disallowed action", async () => {
    const tool = makeTool("manage_uploads");
    const result = filterToolsForSubagent([tool], ["manage_uploads.list"], []);
    const wrapped = result.find((t) => t.name === "manage_uploads");
    const response = await wrapped!.execute("id1", { action: "create" }) as AgentToolResult<{ message: string }>;
    expect(response.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("not allowed") });
    expect(response.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("create") });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("combines multiple dotted entries for the same tool", async () => {
    const tool = makeTool("manage_uploads");
    const result = filterToolsForSubagent([tool], ["manage_uploads.list", "manage_uploads.create"], []);
    const wrapped = result.find((t) => t.name === "manage_uploads");
    // Both allowed actions should pass through.
    await wrapped!.execute("id1", { action: "list" });
    await wrapped!.execute("id2", { action: "create" });
    expect(tool.execute).toHaveBeenCalledTimes(2);
    // A third action should be rejected.
    const response = await wrapped!.execute("id3", { action: "delete" }) as AgentToolResult<{ message: string }>;
    expect(response.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("not allowed") });
  });

  it("bare name takes precedence over dotted entries for the same tool", async () => {
    const tool = makeTool("manage_uploads");
    // Both a bare name and a dotted entry are present.
    const result = filterToolsForSubagent([tool], ["manage_uploads", "manage_uploads.list"], []);
    const included = result.find((t) => t.name === "manage_uploads");
    // The bare name wins: the original tool object is returned unchanged.
    expect(included).toBe(tool);
  });

  it.each([
    { label: "no action param", params: { query: "SELECT 1" } },
    { label: "action: undefined", params: { action: undefined } },
  ])("rejects calls with $label when tool is action-scoped", async ({ params }) => {
    const tool = makeTool("run_python");
    const result = filterToolsForSubagent([tool], ["run_python.list"], []);
    const wrapped = result.find((t) => t.name === "run_python");
    const response = await wrapped!.execute("id1", params) as AgentToolResult<{ message: string }>;
    expect(response.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("requires an action parameter") });
    expect(response.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("run_python") });
    expect(response.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("list") });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("returns an empty list when allowed list is empty", () => {
    const tools = [makeTool("db_search"), makeTool("manage_cron")];
    const result = filterToolsForSubagent(tools, [], []);
    expect(result).toHaveLength(0);
  });

  it("always includes manage_knowledge even when the allowed list is empty", () => {
    const manageKnowledge = makeTool("manage_knowledge");
    const tools = [makeTool("db_search"), manageKnowledge];
    const result = filterToolsForSubagent(tools, [], []);
    expect(result).toEqual([manageKnowledge]);
  });

  it("includes manage_knowledge unscoped when allowedTools scopes it to actions", () => {
    const manageKnowledge = makeTool("manage_knowledge");
    const result = filterToolsForSubagent([manageKnowledge], ["manage_knowledge.read"], []);
    // It must be the original tool, not a wrapper that restricts actions.
    expect(result[0]).toBe(manageKnowledge);
  });

  it("wrapped tool description includes restriction notice with sorted actions", () => {
    const tool = makeTool("manage_uploads");
    const result = filterToolsForSubagent([tool], ["manage_uploads.update", "manage_uploads.list"], []);
    const wrapped = result.find((t) => t.name === "manage_uploads");
    expect(wrapped!.description).toBe("Tool manage_uploads (Restricted to actions: list, update.)");
  });

  // run_plugin_tool enforcement via allowedPlugins

  it.each([
    { label: "allowedTools is empty", allowedTools: [] },
    { label: "it appears in allowedTools", allowedTools: ["run_plugin_tool"] },
  ])("excludes run_plugin_tool when allowedPlugins is empty and $label", ({ allowedTools }) => {
    const tools = [makeTool("run_plugin_tool"), makeTool("send_agent_message")];
    const result = filterToolsForSubagent(tools, allowedTools, []);
    expect(result.map((t) => t.name)).not.toContain("run_plugin_tool");
  });

  it("includes run_plugin_tool as-is when allowedPlugins is ['*']", () => {
    const tool = makeTool("run_plugin_tool");
    const result = filterToolsForSubagent([tool], [], ["*"]);
    const included = result.find((t) => t.name === "run_plugin_tool");
    expect(included).toBe(tool);
  });

  it("includes run_plugin_tool as-is when allowedPlugins has specific entries", () => {
    const tool = makeTool("run_plugin_tool");
    const result = filterToolsForSubagent([tool], [], ["weather"]);
    expect(result.find((entry) => entry.name === "run_plugin_tool")).toBe(tool);
  });

  // The permission rules below are restated as plain data checks, so each
  // property compares the code against the requirement rather than against a
  // second call into the code under test.
  const callValue = fc.oneof(
    fc.constantFrom("alpha", "beta", "gamma", "one", "two", "list", "create", "any_tool"),
    fc.constant(undefined), fc.constant(null), fc.integer(), fc.boolean(),
  );
  it("prop: run_plugin_tool is visible iff allowedPlugins is non-empty and is never wrapped", () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(fc.constant("*"), pluginEntryArbitrary), { maxLength: 4 }),
        (allowedPlugins) => {
          const tool = makeTool("run_plugin_tool");
          const included = filterToolsForSubagent([tool], [], allowedPlugins).find(
            (entry) => entry.name === "run_plugin_tool",
          );
          if (allowedPlugins.length === 0) {
            expect(included).toBeUndefined();
          } else {
            expect(included).toBe(tool);
          }
        },
      ),
    );
  });

  it("prop: an action-scoped tool reaches its execute only when allowedTools permits the action", async () => {
    const actionEntry = fc.oneof(
      fc.constantFrom("manage_uploads", "*", "execute_sql"),
      fc.constantFrom("list", "create", "delete").map((action) => `manage_uploads.${action}`),
    );
    const actionParams: fc.Arbitrary<Record<string, unknown>> = fc.oneof(
      fc.constant({}), fc.record({ action: callValue }), fc.record({ action: callValue, query: callValue }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(actionEntry, { maxLength: 4 }), actionParams, async (allowedTools, params) => {
        const tool = makeTool("manage_uploads");
        const wrapped = filterToolsForSubagent([tool], allowedTools, []).find((entry) => entry.name === "manage_uploads");
        if (!allowedTools.some((entry) => entry.startsWith("manage_uploads"))) {
          expect(wrapped).toBeUndefined();
          return;
        }
        const action = params["action"];
        const permitted = allowedTools.includes("manage_uploads") ||
          (typeof action === "string" && allowedTools.includes(`manage_uploads.${action}`));
        await wrapped!.execute("call", params);
        expect(tool.execute).toHaveBeenCalledTimes(permitted ? 1 : 0);
      }),
    );
  });
});

describe("formatPluginListSection", () => {
  it("formats multiple plugins with mixed tool detail availability", () => {
    const plugins = [
      { name: "hackernews", description: "Hacker News integration" },
      { name: "weather", description: "Weather forecasts" },
    ];
    const toolDetails = new Map([
      ["hackernews", ["get_front_page", "get_comments"]],
      ["weather", [] as string[]],
    ]);
    const result = formatPluginListSection(plugins, toolDetails);
    expect(result).toBe(
      "Available plugins:\n- hackernews: Hacker News integration\n  Tools: get_front_page, get_comments\n- weather: Weather forecasts",
    );
  });

  it.each([
    { label: "no tool details are supplied", toolDetails: undefined },
    { label: "the plugin is absent from toolDetails", toolDetails: new Map<string, string[]>() },
  ])("omits the Tools line when $label", ({ toolDetails }) => {
    const plugins = [{ name: "hackernews", description: "Hacker News integration" }];
    const result = formatPluginListSection(plugins, toolDetails);
    expect(result).toBe("Available plugins:\n- hackernews: Hacker News integration");
  });
});

describe("truncateContext", () => {
  // Each character is 1/3 token, so 3 chars = 1 token.

  it.each([
    { label: "total tokens are within budget", content: "Hello", budget: 10 },
    { label: "no truncation is needed", content: "Hi", budget: 100 },
  ])("returns the same array reference when $label", ({ content, budget }) => {
    const messages: AgentMessage[] = [
      { role: "user", content, timestamp: 0 },
    ];
    const result = truncateContext(messages, budget);
    expect(result).toBe(messages);
  });

  it("truncates a string-content user message that exceeds the budget", () => {
    // 40 chars = ~13.3 tokens; budget = 5 tokens.
    const longText = "a".repeat(40);
    const messages: AgentMessage[] = [
      { role: "user", content: longText, timestamp: 0 },
    ];
    const result = truncateContext(messages, 5);
    expect(result).not.toBe(messages);
    const content = (result[0] as { role: string; content: string }).content;
    expect(content).toContain("[truncated]");
    expect(content.length).toBeLessThan(longText.length);
  });

  it.each([
    {
      label: "a tool result message",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "execute_sql",
        content: [{ type: "text", text: "x".repeat(400) }],
        isError: false,
        timestamp: 0,
      } as unknown as AgentMessage,
    },
    {
      label: "an assistant message",
      message: assistantMessage([{ type: "text", text: "a".repeat(400) }]),
    },
    {
      label: "a user message with array content",
      message: {
        role: "user",
        content: [{ type: "text", text: "b".repeat(400) }],
        timestamp: 0,
      } as unknown as AgentMessage,
    },
  ])("truncates a text block in $label", ({ message }) => {
    // 400 chars = ~133 tokens; budget = 10 tokens.
    const longText = (message.content as Array<{ type: string; text: string }>)[0].text;
    const messages: AgentMessage[] = [message];
    const result = truncateContext(messages, 10);
    expect(result).not.toBe(messages);
    const block = (result[0] as { content: Array<{ type: string; text: string }> }).content[0];
    expect(block.text).toContain("[truncated]");
    expect(block.text.length).toBeLessThan(longText.length);
  });

  it("truncates the largest text block first when multiple blocks exist", () => {
    // Small block: 40 chars = ~13 tokens. Large block: 400 chars = ~133 tokens.
    // Budget = 30 tokens. Total = ~147 tokens, excess = ~117 tokens.
    const smallText = "s".repeat(40);
    const largeText = "L".repeat(400);
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "execute_sql",
        content: [
          { type: "text", text: smallText },
          { type: "text", text: largeText },
        ],
        isError: false,
        timestamp: 0,
      } as unknown as AgentMessage,
    ];
    const result = truncateContext(messages, 30);
    const content = (result[0] as { content: Array<{ type: string; text: string }> }).content;
    // The large block should be truncated.
    expect(content[1].text).toContain("[truncated]");
    expect(content[1].text.length).toBeLessThan(largeText.length);
    // The small block should be untouched (large block absorbed all excess).
    expect(content[0].text).toBe(smallText);
  });

  it("does not mutate the original messages array or its blocks", () => {
    const longText = "z".repeat(400);
    const originalBlock = { type: "text" as const, text: longText };
    const originalMessage = {
      role: "toolResult" as const,
      toolCallId: "tc1",
      toolName: "execute_sql",
      content: [originalBlock],
      isError: false,
      timestamp: 0,
    } as unknown as AgentMessage;
    const messages: AgentMessage[] = [originalMessage];

    truncateContext(messages, 10);

    // Original array and message must be untouched.
    expect(messages[0]).toBe(originalMessage);
    expect((originalMessage as { content: Array<{ text: string }> }).content[0]).toBe(originalBlock);
    expect(originalBlock.text).toBe(longText);
  });

  it("does not modify ToolCall blocks", () => {
    // A large tool call argument should not be truncated.
    const largeArg = "q".repeat(400);
    const messages: AgentMessage[] = [
      assistantMessage([
        {
          type: "toolCall",
          id: "tc1",
          name: "execute_sql",
          arguments: { query: largeArg },
        },
      ]),
    ];
    // Budget is tiny — but tool calls must not be touched.
    const result = truncateContext(messages, 1);
    const block = (result[0] as { content: Array<{ type: string; arguments: Record<string, string> }> }).content[0];
    expect(block.arguments.query).toBe(largeArg);
  });

  it("does not modify ImageContent blocks", () => {
    const messages: AgentMessage[] = [
      {
        role: "user",
        content: [{ type: "image", data: "base64data", mimeType: "image/png" }],
        timestamp: 0,
      } as unknown as AgentMessage,
    ];
    // Budget is tiny — but image blocks must not be touched.
    const result = truncateContext(messages, 1);
    const block = (result[0] as { content: Array<{ type: string; data: string }> }).content[0];
    expect(block.data).toBe("base64data");
  });

  it("does not grow the context when a text block is shorter than the truncation suffix", () => {
    // A 4-char block is ~1.3 tokens. The truncation suffix "\n[truncated]" is 12 chars.
    // Without the guard, truncating would replace 4 chars with 12, making things worse.
    const tinyText = "abcd";
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "execute_sql",
        content: [{ type: "text", text: tinyText }],
        isError: false,
        timestamp: 0,
      } as unknown as AgentMessage,
    ];
    const originalTokens = tinyText.length / 3;
    // Budget below the block's token count to trigger truncation logic.
    const result = truncateContext(messages, originalTokens - 0.1);
    const block = (result[0] as { content: Array<{ type: string; text: string }> }).content[0];
    // The block must not have grown: the suffix alone is longer than the original.
    expect(block.text.length).toBeLessThanOrEqual(tinyText.length);
  });
});

describe("createManageKnowledgeTool — agent scoping", () => {
  const AGENT_ID = 2;
  const pool = {} as Pool;

  function makeTool(): AgentTool {
    return createManageKnowledgeTool(pool, () => AGENT_ID);
  }

  // Import the mocks after vi.mock has been set up.
  async function getMock(name: "readScratchpad" | "upsertMemory" | "deleteMemory" | "upsertScratchpad" | "deleteScratchpad"): Promise<MockedFunction<(...args: never[]) => Promise<unknown>>> {
    const db = await import("./database.js");
    return db[name] as unknown as MockedFunction<(...args: never[]) => Promise<unknown>>;
  }

  it("passes the current agent id when reading a scratchpad entry", async () => {
    const readScratchpad = await getMock("readScratchpad");
    readScratchpad.mockResolvedValueOnce({ id: 5, title: "My note", body: "Some content." });

    const result = await makeTool().execute("tc1", { action: "read", store: "scratchpad", id: 5 });

    expect(readScratchpad).toHaveBeenCalledWith(pool, AGENT_ID, 5);
    expect(result.content[0]).toMatchObject({ type: "text", text: "Title: My note\n\nSome content." });
  });

  it("returns an error when reading another agent's entry", async () => {
    const readScratchpad = await getMock("readScratchpad");
    // The DB layer filters by agent_id, so another agent's row looks like a miss.
    readScratchpad.mockResolvedValueOnce(null);

    const result = await makeTool().execute("tc1", { action: "read", store: "scratchpad", id: 99 });

    expect(resultText(result)).toContain("not found");
  });

  it.each([
    {
      label: "memory",
      mockName: "upsertMemory" as const,
      mockResult: { id: 11, rowCount: 1 },
      params: { action: "upsert", store: "memory", content: "A fact." },
      expectedDbArgs: [pool, AGENT_ID, undefined, "A fact."],
    },
    {
      label: "scratchpad entry",
      mockName: "upsertScratchpad" as const,
      mockResult: { id: 12, rowCount: 1 },
      params: { action: "upsert", store: "scratchpad", title: "Note", body: "Body." },
      expectedDbArgs: [pool, AGENT_ID, undefined, "Note", "Body."],
    },
  ])("creates a $label owned by the current agent", async ({ mockName, mockResult, params, expectedDbArgs }) => {
    const upsert = await getMock(mockName);
    upsert.mockResolvedValueOnce(mockResult);

    await makeTool().execute("tc1", params);

    expect(upsert).toHaveBeenCalledWith(...expectedDbArgs);
  });

  it.each([
    {
      label: "updating another agent's memory",
      mockName: "upsertMemory" as const,
      mockResult: { id: 7, rowCount: 0 },
      params: { action: "upsert", store: "memory", id: 7, content: "Changed." },
      expectedDbArgs: [pool, AGENT_ID, 7, "Changed."],
      expectedText: "memory 7 not found",
    },
    {
      label: "deleting another agent's memory",
      mockName: "deleteMemory" as const,
      mockResult: 0,
      params: { action: "delete", store: "memory", id: 7 },
      expectedDbArgs: [pool, AGENT_ID, 7],
      expectedText: "memory 7 not found",
    },
    {
      label: "updating another agent's scratchpad entry",
      mockName: "upsertScratchpad" as const,
      mockResult: { id: 9, rowCount: 0 },
      params: { action: "upsert", store: "scratchpad", id: 9, title: "Note", body: "Body." },
      expectedDbArgs: [pool, AGENT_ID, 9, "Note", "Body."],
      expectedText: "scratchpad entry 9 not found",
    },
    {
      label: "deleting another agent's scratchpad entry",
      mockName: "deleteScratchpad" as const,
      mockResult: 0,
      params: { action: "delete", store: "scratchpad", id: 9 },
      expectedDbArgs: [pool, AGENT_ID, 9],
      expectedText: "scratchpad entry 9 not found",
    },
  ])("returns an error when $label", async ({ mockName, mockResult, params, expectedDbArgs, expectedText }) => {
    const dbCall = await getMock(mockName);
    dbCall.mockResolvedValueOnce(mockResult);

    const result = await makeTool().execute("tc1", params);

    expect(dbCall).toHaveBeenCalledWith(...expectedDbArgs);
    expect(resultText(result)).toContain(expectedText);
  });
});

describe("createManageCronTool — agent scoping", () => {
  const MAIN_AGENT_ID = 1;
  const SUBAGENT_ID = 2;
  const pool = {} as Pool;

  function makeCronTool(agentId: number = SUBAGENT_ID): AgentTool {
    return createManageCronTool(pool, () => agentId);
  }

  async function getMock(name: "createCronEntry" | "updateCronEntry" | "deleteCronEntry" | "listCronEntries"): Promise<MockedFunction<(...args: never[]) => Promise<unknown>>> {
    const db = await import("./database.js");
    return db[name] as unknown as MockedFunction<(...args: never[]) => Promise<unknown>>;
  }

  beforeEach(async () => {
    vi.mocked(getMainAgentId).mockReturnValue(MAIN_AGENT_ID);
    vi.mocked(listScriptNames).mockReset();
    (await getMock("createCronEntry")).mockReset();
    (await getMock("updateCronEntry")).mockReset();
    (await getMock("deleteCronEntry")).mockReset();
    (await getMock("listCronEntries")).mockReset();
  });

  it("rejects agent_id from a subagent instead of silently ignoring it", async () => {
    const createCronEntry = await getMock("createCronEntry");

    const result = await makeCronTool().execute("tc1", {
      action: "create",
      note: "Reminder.",
      schedule: "0 9 * * *",
      agent_id: MAIN_AGENT_ID,
    });

    expect(resultText(result)).toContain("only available to the main agent");
    expect(createCronEntry).not.toHaveBeenCalled();
  });

  it("stamps a subagent's new entries with the subagent's own id", async () => {
    const createCronEntry = await getMock("createCronEntry");
    createCronEntry.mockResolvedValueOnce({ id: 4, agentId: SUBAGENT_ID });

    await makeCronTool().execute("tc1", { action: "create", note: "Reminder.", schedule: "0 9 * * *" });

    expect(createCronEntry).toHaveBeenCalledWith(pool, SUBAGENT_ID, "0 9 * * *", null, "Reminder.", "", 30);
  });

  it("lets the main agent save a script entry owned by a subagent after checking the script exists", async () => {
    const createCronEntry = await getMock("createCronEntry");
    createCronEntry.mockResolvedValueOnce({ id: 5, agentId: SUBAGENT_ID });
    vi.mocked(listScriptNames).mockResolvedValueOnce(["check"]);

    await makeCronTool(MAIN_AGENT_ID).execute("tc1", {
      action: "create",
      note: "Check site.",
      schedule: "0 9 * * *",
      agent_id: SUBAGENT_ID,
      script: "check",
      timeout_seconds: 60,
    });

    expect(listScriptNames).toHaveBeenCalled();
    expect(createCronEntry).toHaveBeenCalledWith(pool, SUBAGENT_ID, "0 9 * * *", null, "Check site.", "check", 60);
  });

  it.each([
    { description: "create", params: { action: "create", note: "Check site.", schedule: "0 9 * * *", script: "check" } },
    { description: "create with an empty script", params: { action: "create", note: "Check site.", schedule: "0 9 * * *", script: "" } },
    { description: "update", params: { action: "update", id: 4, script: "check" } },
    { description: "update with an empty script", params: { action: "update", id: 4, script: "" } },
  ])("refuses a script from a subagent on $description", async ({ params }) => {
    const createCronEntry = await getMock("createCronEntry");
    const updateCronEntry = await getMock("updateCronEntry");

    const result = await makeCronTool().execute("tc1", params);

    expect(resultText(result)).toContain("script is only available to the main agent");
    expect(createCronEntry).not.toHaveBeenCalled();
    expect(updateCronEntry).not.toHaveBeenCalled();
  });

  it("lets a subagent update timeout_seconds on its own entry", async () => {
    const updateCronEntry = await getMock("updateCronEntry");
    updateCronEntry.mockResolvedValueOnce({ id: 4, agentId: SUBAGENT_ID });

    await makeCronTool().execute("tc1", { action: "update", id: 4, timeout_seconds: 45 });

    expect(updateCronEntry).toHaveBeenCalledWith(pool, 4, { timeoutSeconds: 45 }, SUBAGENT_ID);
  });

  it("refuses to save a cron entry for a missing script", async () => {
    const createCronEntry = await getMock("createCronEntry");
    vi.mocked(listScriptNames).mockResolvedValueOnce(["other"]);

    const result = await makeCronTool(MAIN_AGENT_ID).execute("tc1", {
      action: "create",
      note: "Check site.",
      schedule: "0 9 * * *",
      script: "check",
    });

    expect(resultText(result)).toContain("Script 'check' not found");
    expect(createCronEntry).not.toHaveBeenCalled();
  });

  it("rejects timeout_seconds outside 1..300", async () => {
    const createCronEntry = await getMock("createCronEntry");

    const result = await makeCronTool(MAIN_AGENT_ID).execute("tc1", {
      action: "create",
      note: "Check site.",
      schedule: "0 9 * * *",
      script: "check",
      timeout_seconds: 301,
    });

    expect(resultText(result)).toContain("timeout_seconds");
    expect(createCronEntry).not.toHaveBeenCalled();
  });

  it("removes the script on update when script is an empty string", async () => {
    const updateCronEntry = await getMock("updateCronEntry");
    updateCronEntry.mockResolvedValueOnce({ id: 4, agentId: SUBAGENT_ID });

    await makeCronTool(MAIN_AGENT_ID).execute("tc1", { action: "update", id: 4, script: "" });

    expect(updateCronEntry).toHaveBeenCalledWith(pool, 4, { script: "" }, undefined);
  });

  it("validates a non-empty script on update and saves timeout_seconds", async () => {
    const updateCronEntry = await getMock("updateCronEntry");
    updateCronEntry.mockResolvedValueOnce({ id: 4, agentId: SUBAGENT_ID });
    vi.mocked(listScriptNames).mockResolvedValueOnce(["check"]);

    await makeCronTool(MAIN_AGENT_ID).execute("tc1", { action: "update", id: 4, script: "check", timeout_seconds: 300 });

    expect(updateCronEntry).toHaveBeenCalledWith(pool, 4, { script: "check", timeoutSeconds: 300 }, undefined);
  });

  it("returns an error when a subagent updates another agent's entry", async () => {
    const updateCronEntry = await getMock("updateCronEntry");
    // The DB layer scopes the update to the owner, so another agent's row looks like a miss.
    updateCronEntry.mockResolvedValueOnce(null);

    const result = await makeCronTool().execute("tc1", { action: "update", id: 99, note: "Changed." });

    expect(updateCronEntry).toHaveBeenCalledWith(pool, 99, { note: "Changed." }, SUBAGENT_ID);
    expect(resultText(result)).toContain("cron entry 99 not found");
  });

  it("returns an error when a subagent deletes another agent's entry", async () => {
    const deleteCronEntry = await getMock("deleteCronEntry");
    deleteCronEntry.mockResolvedValueOnce(0);

    const result = await makeCronTool().execute("tc1", { action: "delete", id: 99 });

    expect(deleteCronEntry).toHaveBeenCalledWith(pool, 99, SUBAGENT_ID);
    expect(resultText(result)).toContain("cron entry 99 not found");
  });

  it("lists only the subagent's own entries", async () => {
    const listCronEntries = await getMock("listCronEntries");
    listCronEntries.mockResolvedValueOnce([]);

    await makeCronTool().execute("tc1", { action: "list" });

    expect(listCronEntries).toHaveBeenCalledWith(pool, SUBAGENT_ID);
  });
});

// Minimal config for integration tests that exercise handlePrompt and createAgent.
// Only the fields read by the code paths under test are populated.
const minimalConfig = {
  provider: "anthropic",
  model: "claude-3-5-sonnet-20241022",
  apiKey: "test-key",
  baseSystemPrompt: "You are a helpful assistant.",
  baseAgentPrompt: "You are a subagent.",
  publicHostname: "localhost",
  compactionPrompt: "Summarize.",
} as unknown as import("./config.js").Config;

// Minimal routing result for the main agent.
const mainAgentRouting = {
  agentId: 1,
  senderIdentityId: undefined,
  senderAgentId: undefined,
  senderLabel: "test-user",
  isMainAgent: true,
};

// Minimal pool stub: only the methods called by handlePrompt are needed.
function makePool(): Pool {
  return {
    query: vi.fn().mockResolvedValue({ rows: [] }),
  } as unknown as Pool;
}

describe("auto-search block persistence", () => {
  beforeEach(() => {
    vi.mocked(saveMessage).mockClear();
    vi.mocked(runSearch).mockClear();
    vi.mocked(loadMessages).mockResolvedValue([]);
    vi.mocked(loadAllMemories).mockResolvedValue([]);
    vi.mocked(loadAllScratchpadTitles).mockResolvedValue([]);
    vi.mocked(getMainAgentId).mockReturnValue(1);
    vi.mocked(getApiKey).mockResolvedValue("test-key");
    vi.mocked(saveMessage).mockResolvedValue(1);
    // internalFetch is called by fetchPluginList; return an empty plugin list.
    vi.mocked(internalFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ plugins: [] }),
    } as unknown as Response);
  });

  function savedUserMessage(): { role: string; content: unknown } {
    const call = vi.mocked(saveMessage).mock.calls.at(-1);
    expect(call).toBeDefined();
    return call![1] as { role: string; content: unknown };
  }

  function savedUserMessageText(): string {
    const content = savedUserMessage().content;
    expect(Array.isArray(content)).toBe(true);
    return (content as Array<{ type: string; text?: string }>)
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("");
  }

  it("appends the auto-search block to the stored user message and to the prompt text", async () => {
    vi.mocked(runSearch).mockResolvedValueOnce({
      tableResults: [{ tableName: "notes", matchCount: 1, rows: [{ body: "relevant note" }] }],
      messages: [],
    });

    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;

    await handlePrompt(agent, makePool(), "please find my notes", minimalConfig, mainAgentRouting, "signal");

    const storedText = savedUserMessageText();
    expect(storedText).toContain("Text: please find my notes");
    expect(storedText).toContain("[Auto-search results for context");
    expect(storedText).toContain("relevant note");

    // The stored row and the one handed to the agent must be identical, or the
    // history reloaded next turn would differ from what the model saw.
    expect(fakeAgent.promptMessages[0]).toBe(savedUserMessage());
  });

  it("records the ids of the messages the block showed on the saved row", async () => {
    vi.mocked(runSearch).mockResolvedValueOnce({
      tableResults: [],
      messages: [
        { id: 7, role: "user", content: "older message", created_at: new Date(), score: 0.1 },
        { id: 9, role: "assistant", content: "older reply", created_at: new Date(), score: 0.05 },
      ],
    });

    const agent = await createAgent(minimalConfig, makePool());
    await handlePrompt(agent, makePool(), "please find my notes", minimalConfig, mainAgentRouting, "signal");

    expect(vi.mocked(saveMessage).mock.calls.at(-1)![5]).toEqual([7, 9]);
  });

  it("quotes an older message only up to a block it already carries", async () => {
    const olderMessage = `an older question\n\n${AUTO_SEARCH_BLOCK_HEADER}\n\nMessages (1 match(es)):\n- [2026-01-01T00:00:00.000Z] user: text only an old block showed`;
    vi.mocked(runSearch).mockResolvedValueOnce({
      tableResults: [],
      messages: [{ id: 7, role: "user", content: olderMessage, created_at: new Date(), score: 0.1 }],
    });

    const agent = await createAgent(minimalConfig, makePool());
    await handlePrompt(agent, makePool(), "please find my notes", minimalConfig, mainAgentRouting, "signal");

    const storedText = savedUserMessageText();
    expect(storedText).toContain("an older question");
    expect(storedText).not.toContain("text only an old block showed");
  });

  it("searches with the user's own text, not the text with the attachment notices or the block appended", async () => {
    vi.mocked(runSearch).mockResolvedValueOnce({
      tableResults: [{ tableName: "notes", matchCount: 1, rows: [{ body: "relevant note" }] }],
      messages: [],
    });

    // A non-image attachment only adds the notice text to resolvedMessage; the file
    // itself is never read.
    const attachment = {
      storedPath: "/tmp/attachments/upload-notes.txt",
      originalFilename: "notes.txt",
      mimeType: "text/plain",
      size: 12,
    };

    const agent = await createAgent(minimalConfig, makePool());
    await handlePrompt(agent, makePool(), "please find my notes", minimalConfig, mainAgentRouting, "signal", [attachment]);

    expect(vi.mocked(runSearch).mock.calls[0][1]).toBe("please find my notes");
  });

  it("skips auto-search when the user's message is under the word minimum even with an attachment", async () => {
    // The attachment notices alone are longer than the word minimum, so a gate that
    // counted resolvedMessage would search here.
    const attachment = {
      storedPath: "/tmp/attachments/upload-notes.txt",
      originalFilename: "notes.txt",
      mimeType: "text/plain",
      size: 12,
    };

    const agent = await createAgent(minimalConfig, makePool());
    await handlePrompt(agent, makePool(), "three word message", minimalConfig, mainAgentRouting, "signal", [attachment]);

    expect(vi.mocked(runSearch)).not.toHaveBeenCalled();
  });

  it("reads the compaction once and passes the same boundary to the history and the auto-search", async () => {
    const turnCompaction = { id: 1, summary: "older summary", upToMessageId: 40 };
    vi.mocked(loadLatestCompaction).mockClear();
    vi.mocked(loadMessages).mockClear();
    // Only one response is queued: a second queued response would stay in the
    // mock when the turn reads once, and the next test would consume it.
    vi.mocked(loadLatestCompaction).mockResolvedValueOnce(turnCompaction);
    vi.mocked(runSearch).mockResolvedValueOnce({ tableResults: [], messages: [] });

    const agent = await createAgent(minimalConfig, makePool());
    await handlePrompt(agent, makePool(), "please find my notes", minimalConfig, mainAgentRouting, "signal");

    expect(vi.mocked(loadLatestCompaction)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(loadMessages).mock.calls[0][2]).toBe(turnCompaction);
    expect(vi.mocked(runSearch).mock.calls[0][4]).toBe(turnCompaction);
  });

  it("does not append a block when the search returns nothing", async () => {
    vi.mocked(runSearch).mockResolvedValueOnce({ tableResults: [], messages: [] });

    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;

    await handlePrompt(agent, makePool(), "please find my notes", minimalConfig, mainAgentRouting, "signal");

    const storedText = savedUserMessageText();
    expect(storedText).toContain("Text: please find my notes");
    expect(storedText).not.toContain("[Auto-search results");
    expect(fakeAgent.promptMessages[0]).toBe(savedUserMessage());
  });

  it("prompts with the same message shape it stores, and reloads it unchanged", async () => {
    vi.mocked(runSearch).mockResolvedValueOnce({
      tableResults: [{ tableName: "notes", matchCount: 1, rows: [{ body: "turn 1 result" }] }],
      messages: [],
    });

    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;

    await handlePrompt(agent, makePool(), "please find my notes", minimalConfig, mainAgentRouting, "signal");

    const savedTurnOneMessage = savedUserMessage();
    // The message Pi builds from the text prompt and the stored row must have
    // the same shape, or the history sent next turn differs from this one.
    const liveTurnOneMessage = (fakeAgent.capturedContextMessages as Array<{ role: string; content: unknown }>).at(-1)!;
    expect(liveTurnOneMessage.role).toBe(savedTurnOneMessage.role);
    expect(liveTurnOneMessage.content).toEqual(savedTurnOneMessage.content);
    expect(JSON.stringify(savedTurnOneMessage.content)).toContain("turn 1 result");

    // Turn 2 reloads the conversation from the database, which now holds the
    // persisted block, and finds no new search results.
    vi.mocked(loadMessages).mockResolvedValueOnce([savedTurnOneMessage as unknown as AgentMessage]);
    vi.mocked(runSearch).mockResolvedValueOnce({ tableResults: [], messages: [] });

    await handlePrompt(agent, makePool(), "what did I say?", minimalConfig, mainAgentRouting, "signal");

    const capturedMessages = fakeAgent.capturedContextMessages as Array<{ role: string; content: unknown }>;
    const userMessages = capturedMessages.filter((message) => message.role === "user");
    expect(userMessages).toHaveLength(2);
    // The cached prefix is preserved only if the reloaded turn-1 message equals
    // the one that was sent to the model on turn 1.
    expect(userMessages[0].content).toEqual(savedTurnOneMessage.content);
    expect(JSON.stringify(userMessages[1].content)).not.toContain("[Auto-search results");
  });
});

describe("escalatingSummarize", () => {
  const mockComplete = vi.mocked(complete);

  const fakeModel = {} as Parameters<typeof escalatingSummarize>[2];
  const fakeConfig = {
    compactionPrompt: "Summarize this.",
    compactionBulletPrompt: "Bullet points. Target: {target} tokens maximum.",
  } as Parameters<typeof escalatingSummarize>[1];
  const fakeApiKey = "test-api-key";

  function makeCompleteResponse(text: string): ReturnType<typeof complete> {
    return Promise.resolve({
      content: [{ type: "text", text }],
    } as Awaited<ReturnType<typeof complete>>);
  }

  beforeEach(() => {
    mockComplete.mockReset();
  });

  it("returns level 1 summary when it is shorter than the input", async () => {
    const input = "A".repeat(100);
    const shortSummary = "Short summary.";
    mockComplete.mockReturnValueOnce(makeCompleteResponse(shortSummary));

    const result = await escalatingSummarize(input, fakeConfig, fakeModel, fakeApiKey);

    expect(result).toBe(shortSummary);
    expect(mockComplete).toHaveBeenCalledTimes(1);
    // Level 1 uses the compaction prompt.
    expect(mockComplete.mock.calls[0][1].systemPrompt).toBe(fakeConfig.compactionPrompt);
  });

  it("falls back to level 2 when level 1 summary is not shorter than the input", async () => {
    const input = "A long enough input string.";
    const bloatedSummary = "A".repeat(input.length + 10);
    const bulletSummary = "- fact";
    mockComplete
      .mockReturnValueOnce(makeCompleteResponse(bloatedSummary))
      .mockReturnValueOnce(makeCompleteResponse(bulletSummary));

    const result = await escalatingSummarize(input, fakeConfig, fakeModel, fakeApiKey);

    expect(result).toBe(bulletSummary);
    expect(mockComplete).toHaveBeenCalledTimes(2);
    // Level 2 uses the bullet prompt with {target} replaced.
    const level2Prompt = mockComplete.mock.calls[1][1].systemPrompt as string;
    expect(level2Prompt).not.toContain("{target}");
    expect(level2Prompt).toContain("tokens maximum");
  });

  it("throws with both levels' failure details when neither level produces a usable summary", async () => {
    const input = "A".repeat(300);
    mockComplete
      .mockReturnValueOnce(makeCompleteResponse("B".repeat(input.length + 10)))
      .mockReturnValueOnce(makeCompleteResponse(""));

    await expect(escalatingSummarize(input, fakeConfig, fakeModel, fakeApiKey)).rejects.toThrow(
      /Level 1: textLength=310, input=300.*Level 2: textLength=0, input=300/,
    );
  });

  it("replaces {target} placeholder in bullet prompt with computed token count", async () => {
    // Input of 300 chars → ~100 estimated tokens → target = 50.
    const input = "A".repeat(300);
    const bloated = "B".repeat(input.length + 1);
    const bulletSummary = "- item";
    mockComplete
      .mockReturnValueOnce(makeCompleteResponse(bloated))
      .mockReturnValueOnce(makeCompleteResponse(bulletSummary));

    await escalatingSummarize(input, fakeConfig, fakeModel, fakeApiKey);

    const level2Prompt = mockComplete.mock.calls[1][1].systemPrompt as string;
    // 300 chars / 3 / 2 = 50 tokens target.
    expect(level2Prompt).toContain("50");
  });
});

// Build a user message with a string content of the given character length.
// Each character is 1/3 token (CHARS_PER_TOKEN = 3), so charCount / 3 = tokens.
function userMsg(charCount: number): AgentMessage {
  return { role: "user", content: "u".repeat(charCount), timestamp: 0 };
}

function assistantMsg(charCount: number): AgentMessage {
  return assistantMessage([{ type: "text", text: "a".repeat(charCount) }]);
}

describe("selectCompactionCutIndex", () => {
  // threshold = 300 tokens → keepBudget = 150 tokens = 450 chars

  it("returns the index of the first user message after the token-based cut (forward path)", () => {
    // Build a history where the last few messages fit within the keep budget and
    // the cut lands exactly on a user message, so the forward scan succeeds immediately.
    // threshold = 300 tokens, keepBudget = 150 tokens = 450 chars.
    // Messages (each 100 chars = ~33 tokens):
    //   [0] user 100 chars
    //   [1] assistant 100 chars
    //   [2] user 100 chars   ← cut lands here (accumulated = 33+33 = 66 < 150, then adding [0] would exceed)
    //   [3] assistant 100 chars
    //   [4] user 100 chars   ← keep budget: 33+33+33 = 99 < 150, adding [1] would be 132 < 150, adding [0] = 165 > 150 → cutIndex = 1
    // Actually let's use larger messages to make the arithmetic clear.
    // 5 messages of 150 chars each = 50 tokens each. keepBudget = 150 tokens.
    // Walk backward: i=4 acc=50, i=3 acc=100, i=2 acc=150 (exactly at budget, not exceeded), i=1: 150+50=200 > 150 → cutIndex = 2.
    // messages[2].role = "user" → forward scan stops immediately → returns 2.
    const messages: AgentMessage[] = [
      userMsg(150),       // [0]
      assistantMsg(150),  // [1]
      userMsg(150),       // [2] ← expected cut point
      assistantMsg(150),  // [3]
      userMsg(150),       // [4]
    ];
    const result = selectCompactionCutIndex(messages, 300);
    expect(result).toBe(2);
  });

  it("falls back to backward scan when no user message exists after the cut (backward path)", () => {
    // threshold = 300 tokens, keepBudget = 150 tokens = 450 chars.
    // Messages:
    //   [0] user 150 chars (50 tokens)
    //   [1] assistant 150 chars (50 tokens)
    //   [2] user 150 chars (50 tokens)
    //   [3] assistant 450 chars (150 tokens) ← huge response
    //   [4] assistant 150 chars (50 tokens)
    // Walk backward: i=4 acc=50, i=3: 50+150=200 > 150 → cutIndex = 4.
    // Forward scan from 4: messages[4].role = "assistant" → advance to 5 → out of bounds.
    // Backward scan from 4: messages[4]="assistant", messages[3]="assistant", messages[2]="user" → backwardIndex = 2.
    const messages: AgentMessage[] = [
      userMsg(150),       // [0]
      assistantMsg(150),  // [1]
      userMsg(150),       // [2] ← expected backward fallback cut point
      assistantMsg(450),  // [3] huge response
      assistantMsg(150),  // [4]
    ];
    const result = selectCompactionCutIndex(messages, 300);
    expect(result).toBe(2);
  });

  it("returns null when there are no user messages at all", () => {
    // All assistant messages — no safe cut point exists.
    const messages: AgentMessage[] = [
      assistantMsg(150),
      assistantMsg(150),
      assistantMsg(150),
    ];
    const result = selectCompactionCutIndex(messages, 300);
    expect(result).toBeNull();
  });

  it("returns null when the only user message is at index 0 (backward scan would return 0)", () => {
    // threshold = 300 tokens, keepBudget = 150 tokens = 450 chars.
    // Messages:
    //   [0] user 30 chars (10 tokens)
    //   [1] assistant 1500 chars (500 tokens) ← huge, exceeds keep budget
    // Walk backward: i=1: 0+500 > 150 → cutIndex = 2.
    // Forward scan from 2: out of bounds.
    // Backward scan from 2: messages[1]="assistant", messages[0]="user" → backwardIndex = 0.
    // backwardIndex <= 0 → return null (compacting zero messages is pointless).
    const messages: AgentMessage[] = [
      userMsg(30),          // [0] only user message
      assistantMsg(1500),   // [1] huge response
    ];
    const result = selectCompactionCutIndex(messages, 300);
    expect(result).toBeNull();
  });

  it("returns null when all messages fit within the keep budget", () => {
    // threshold = 300 tokens, keepBudget = 150 tokens.
    // 2 messages of 30 chars each = 10 tokens each = 20 tokens total < 150.
    // The backward loop never sets cutIndex away from 0 → returns null.
    const messages: AgentMessage[] = [
      userMsg(30),
      assistantMsg(30),
    ];
    const result = selectCompactionCutIndex(messages, 300);
    expect(result).toBeNull();
  });

  it("forward scan skips a steered user message and finds a valid turn boundary further ahead", () => {
    // The backward walk lands on a steered user message (injected mid-turn between
    // a toolCall and its toolResult). The forward scan must skip it and advance to
    // the real turn boundary at [5].
    // threshold=200, keepBudget=100. The toolCall at [1] is ~50 tokens so the
    // backward walk sets cutIndex=2 (the steered user message).
    const assistantWithToolCall = assistantMessage([{ type: "toolCall", id: "tc1", name: "execute_sql", arguments: { query: "x".repeat(140) } }]);
    const messages: AgentMessage[] = [
      userMsg(60),              // [0] real turn boundary
      assistantWithToolCall,    // [1] has toolCall (~50 tokens)
      userMsg(60),              // [2] steered mid-turn (NOT a boundary)
      toolResultMessage("execute_sql", "a".repeat(60)),  // [3]
      assistantMsg(60),         // [4] text-only
      userMsg(60),              // [5] real turn boundary ← expected cut point
    ];
    const result = selectCompactionCutIndex(messages, 200);
    expect(result).toBe(5);
  });

  it("backward scan fallback skips steered user messages when forward scan finds no boundary", () => {
    // The forward scan exhausts the message list without finding a turn-boundary
    // user message. The backward scan must also skip steered (mid-turn) user
    // messages and land on the nearest earlier real turn boundary at [2].
    // threshold=300, keepBudget=150. The tail of the history (messages [4]–[7])
    // contains only non-boundary user messages, so both scans must skip them.
    const assistantWithToolCall = assistantMessage([{ type: "toolCall", id: "tc1", name: "execute_sql", arguments: {} }]);
    const messages: AgentMessage[] = [
      userMsg(150),             // [0] real turn boundary
      assistantMsg(150),        // [1] text-only
      userMsg(150),             // [2] real turn boundary ← expected cut point
      assistantWithToolCall,    // [3] has toolCall
      userMsg(150),             // [4] steered mid-turn (NOT a boundary)
      toolResultMessage("execute_sql", "a".repeat(150)),  // [5]
      userMsg(150),             // [6] user after toolResult (NOT a boundary)
      assistantMsg(150),        // [7]
    ];
    const result = selectCompactionCutIndex(messages, 300);
    expect(result).toBe(2);
  });
});

describe("triggerCompactionIfNeeded — summarizer input cap", () => {
  const mockComplete = vi.mocked(complete);

  const fakeConfig = {
    compactionPrompt: "Summarize this.",
    compactionBulletPrompt: "Bullet points. Target: {target} tokens maximum.",
  } as Parameters<typeof escalatingSummarize>[1];

  it("truncates an oversized previous-summary message before summarization", async () => {
    vi.clearAllMocks();
    vi.mocked(getApiKey).mockResolvedValue("test-key");
    vi.mocked(loadLatestCompaction).mockResolvedValue(null);
    vi.mocked(saveCompaction).mockResolvedValue(undefined);
    // Level 1 succeeds with a short summary; the test only inspects its input.
    mockComplete.mockResolvedValue({
      content: [{ type: "text", text: "short summary" }],
    } as Awaited<ReturnType<typeof complete>>);

    const pool = {
      query: vi.fn().mockImplementation((sql: string) => {
        if (typeof sql === "string" && sql.includes("MAX(id)")) {
          return Promise.resolve({ rows: [{ max_id: 100 }] });
        }
        if (typeof sql === "string" && sql.includes("OFFSET")) {
          return Promise.resolve({ rows: [{ id: 50 }] });
        }
        return Promise.resolve({ rows: [] });
      }),
    } as unknown as Pool;

    // The huge "previous summary" user message alone is ~60000 chars
    // (~20000 tokens), far above the 3000-token compaction threshold.
    const messages = [userMsg(60000), userMsg(100)];
    const agent = { state: { messages, model: {} } } as unknown as Agent;

    await triggerCompactionIfNeeded(agent, pool, 1, fakeConfig, 3000);

    expect(mockComplete).toHaveBeenCalledTimes(1);
    const level1Input = mockComplete.mock.calls[0][1].messages[0].content as string;
    expect(level1Input).toContain("[truncated]");
    expect(level1Input.length).toBeLessThan(60000);
    // Bounded by the compaction threshold (3000 tokens * 3 chars/token), plus a
    // small allowance for the serializer prefix and truncation marker.
    expect(level1Input.length).toBeLessThanOrEqual(3000 * CHARS_PER_TOKEN + 500);
    expect(saveCompaction).toHaveBeenCalledTimes(1);
  });
});

describe("triggerCompactionIfNeeded — summarizer failure", () => {
  const mockComplete = vi.mocked(complete);

  const fakeConfig = {
    compactionPrompt: "Summarize this.",
    compactionBulletPrompt: "Bullet points. Target: {target} tokens maximum.",
  } as Parameters<typeof escalatingSummarize>[1];

  function makeCompactionPool(): Pool {
    return {
      query: vi.fn().mockImplementation((sql: string) => {
        if (typeof sql === "string" && sql.includes("MAX(id)")) {
          return Promise.resolve({ rows: [{ max_id: 100 }] });
        }
        if (typeof sql === "string" && sql.includes("OFFSET")) {
          return Promise.resolve({ rows: [{ id: 50 }] });
        }
        return Promise.resolve({ rows: [] });
      }),
    } as unknown as Pool;
  }

  it("saves no compaction and logs the error when both summary levels fail", async () => {
    vi.clearAllMocks();
    vi.mocked(getApiKey).mockResolvedValue("test-key");
    vi.mocked(saveCompaction).mockResolvedValue(undefined);
    mockComplete.mockResolvedValue({
      content: [],
      stopReason: "error",
      errorMessage: "temperature is deprecated for this model",
    } as unknown as Awaited<ReturnType<typeof complete>>);

    const messages = [userMsg(60000), userMsg(100)];
    const agent = { state: { messages, model: {} } } as unknown as Agent;

    await triggerCompactionIfNeeded(agent, makeCompactionPool(), 1, fakeConfig, 3000);

    expect(mockComplete).toHaveBeenCalledTimes(2);
    // The compaction row and its boundary must survive a failed summarization.
    expect(saveCompaction).not.toHaveBeenCalled();
    const loggedError = vi.mocked(log.error).mock.calls.map((call) => String(call[1])).join("\n");
    expect(loggedError).toContain("temperature is deprecated for this model");
    expect(loggedError).toContain("Level 2:");
  });

  it("saves no compaction when both levels return partial text from an errored stream", async () => {
    vi.clearAllMocks();
    vi.mocked(getApiKey).mockResolvedValue("test-key");
    vi.mocked(saveCompaction).mockResolvedValue(undefined);
    // The partial text is shorter than the input, so only the stopReason marks
    // the response as unusable.
    mockComplete.mockResolvedValue({
      content: [{ type: "text", text: "partial" }],
      stopReason: "error",
      errorMessage: "upstream connection reset",
    } as unknown as Awaited<ReturnType<typeof complete>>);

    const messages = [userMsg(60000), userMsg(100)];
    const agent = { state: { messages, model: {} } } as unknown as Agent;

    await triggerCompactionIfNeeded(agent, makeCompactionPool(), 1, fakeConfig, 3000);

    expect(mockComplete).toHaveBeenCalledTimes(2);
    expect(saveCompaction).not.toHaveBeenCalled();
  });
});

describe("handlePrompt — user message persistence", () => {
  const mockSaveMessage = vi.mocked(saveMessage);

  function setupCommonMocks(): void {
    vi.clearAllMocks();
    vi.mocked(loadMessages).mockResolvedValue([]);
    vi.mocked(loadAllMemories).mockResolvedValue([]);
    vi.mocked(loadAllScratchpadTitles).mockResolvedValue([]);
    vi.mocked(getMainAgentId).mockReturnValue(1);
    vi.mocked(internalFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ plugins: [] }),
    } as unknown as Response);
    vi.mocked(getApiKey).mockResolvedValue("test-key");
    vi.mocked(runSearch).mockResolvedValue({ tableResults: [], messages: [] });
    mockSaveMessage.mockResolvedValue(42);
  }

  it("saves the user message before agent.prompt() so it persists even when prompt throws", async () => {
    setupCommonMocks();

    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    fakeAgent.promptError = new Error("model unreachable");

    let caughtError: unknown;
    try {
      await handlePrompt(agent, makePool(), "hello", minimalConfig, mainAgentRouting);
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(Error);
    // saveMessage must have been called with a user message before the error.
    const userSave = mockSaveMessage.mock.calls.find(
      (call) => (call[1] as { role: string }).role === "user",
    );
    expect(userSave).toBeDefined();
  });

  // The row a first attempt wrote before failing, in the shape Pi and
  // saveMessage agree on.
  function savedUserRow(): AgentMessage {
    return {
      role: "user",
      content: [{ type: "text", text: "Text: hello" }],
      timestamp: 1_700_000_000_000,
    } as AgentMessage;
  }

  it("reuses the saved user message on a retry instead of saving or prompting it twice", async () => {
    setupCommonMocks();
    const savedRow = savedUserRow();
    // The reloaded row is a different object with the same contents, the way a
    // JSON round trip through Postgres returns it, so recognising it as the
    // saved message has to compare deeply rather than by reference.
    const reloadedRow = JSON.parse(JSON.stringify(savedRow)) as AgentMessage;
    vi.mocked(loadMessages).mockResolvedValue([assistantMessage([{ type: "text", text: "previous answer" }]), reloadedRow]);
    const onUserMessageSaved = vi.fn();

    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;

    await handlePrompt(agent, makePool(), "hello", minimalConfig, mainAgentRouting, undefined, undefined, savedRow, undefined, undefined, undefined, onUserMessageSaved);

    const userSaves = mockSaveMessage.mock.calls.filter(
      (call) => (call[1] as { role: string }).role === "user",
    );
    expect(userSaves).toHaveLength(0);
    expect(onUserMessageSaved).not.toHaveBeenCalled();
    // The model must see the stored row exactly once: it is the prompt, and it
    // must not also stay in the history that precedes the prompt.
    expect(fakeAgent.promptMessages[0]).toBe(savedRow);
    const capturedUserMessages = (fakeAgent.capturedContextMessages as Array<{ role: string }>)
      .filter((message) => message.role === "user");
    expect(capturedUserMessages).toHaveLength(1);
  });

  it("prompts the saved user message again when a newer turn ran before the retry", async () => {
    setupCommonMocks();
    const savedRow = savedUserRow();
    // The retry slept for 30 s, during which another message for this agent ran
    // and moved the stored row off the end of the history.
    vi.mocked(loadMessages).mockResolvedValue([
      savedRow,
      assistantMessage([{ type: "text", text: "reply to the first attempt" }]),
      { role: "user", content: [{ type: "text", text: "newer message" }], timestamp: 1_700_000_001_000 } as AgentMessage,
      assistantMessage([{ type: "text", text: "reply to the newer message" }]),
    ]);
    const onUserMessageSaved = vi.fn();

    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;

    await handlePrompt(agent, makePool(), "hello", minimalConfig, mainAgentRouting, undefined, undefined, savedRow, undefined, undefined, undefined, onUserMessageSaved);

    // The row is already stored, so nothing new is saved.
    const userSaves = mockSaveMessage.mock.calls.filter(
      (call) => (call[1] as { role: string }).role === "user",
    );
    expect(userSaves).toHaveLength(0);
    // The real conversation stays as loaded and the stored message is prompted
    // after it. It repeats the message once, which is better than dropping the
    // user's turn.
    const capturedRoles = (fakeAgent.capturedContextMessages as Array<{ role: string }>).map((message) => message.role);
    expect(capturedRoles).toEqual(["system", "user", "assistant", "user", "assistant", "user"]);
    expect((fakeAgent.capturedContextMessages as AgentMessage[]).at(-1)).toBe(savedRow);
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.stringContaining("is not the latest row"));
  });

  it("saves the user message on a retry whose first attempt failed before saving it", async () => {
    setupCommonMocks();
    // The history holds no row for this turn, because the first attempt failed
    // before saveMessage ran.
    vi.mocked(loadMessages).mockResolvedValue([assistantMessage([{ type: "text", text: "previous answer" }])]);
    const onUserMessageSaved = vi.fn();

    const agent = await createAgent(minimalConfig, makePool());

    await handlePrompt(agent, makePool(), "hello", minimalConfig, mainAgentRouting, undefined, undefined, undefined, undefined, undefined, undefined, onUserMessageSaved);

    const userSaves = mockSaveMessage.mock.calls.filter(
      (call) => (call[1] as { role: string }).role === "user",
    );
    expect(userSaves).toHaveLength(1);
    expect(onUserMessageSaved).toHaveBeenCalledOnce();
  });

  it("saves the user message exactly once when no earlier attempt saved it", async () => {
    setupCommonMocks();

    const agent = await createAgent(minimalConfig, makePool());

    await handlePrompt(agent, makePool(), "hello", minimalConfig, mainAgentRouting);

    const userSaves = mockSaveMessage.mock.calls.filter(
      (call) => (call[1] as { role: string }).role === "user",
    );
    expect(userSaves).toHaveLength(1);
  });

  it("inserts the auto-search embedding into message_embeddings when available", async () => {
    setupCommonMocks();
    // Return a query embedding so the embedding insert path is exercised.
    vi.mocked(runSearch).mockResolvedValue({
      tableResults: [],
      messages: [],
      queryEmbedding: [0.1, 0.2, 0.3],
    });

    const pool = makePool();
    const agent = await createAgent(minimalConfig, pool);

    await handlePrompt(agent, pool, "please find something useful", minimalConfig, mainAgentRouting, "signal");

    const mockQuery = vi.mocked(pool.query as (...args: unknown[]) => unknown);
    const embeddingInsert = mockQuery.mock.calls.find(
      (call) => typeof call[0] === "string" && (call[0] as string).includes("message_embeddings"),
    );
    expect(embeddingInsert).toBeDefined();
  });

  it("skips auto-search and the embedding insert on a retry whose message is already saved", async () => {
    setupCommonMocks();
    vi.mocked(runSearch).mockResolvedValue({
      tableResults: [],
      messages: [],
      queryEmbedding: [0.1, 0.2, 0.3],
    });
    const savedRow = savedUserRow();
    vi.mocked(loadMessages).mockResolvedValue([savedRow]);

    const pool = makePool();
    const agent = await createAgent(minimalConfig, pool);

    await handlePrompt(agent, pool, "please find something useful", minimalConfig, mainAgentRouting, "signal", undefined, savedRow);

    // The stored message already carries whatever block the first attempt
    // found, and its embedding was indexed then too.
    expect(vi.mocked(runSearch)).not.toHaveBeenCalled();
    const mockQuery = vi.mocked(pool.query as (...args: unknown[]) => unknown);
    const embeddingInsert = mockQuery.mock.calls.find(
      (call) => typeof call[0] === "string" && (call[0] as string).includes("message_embeddings"),
    );
    expect(embeddingInsert).toBeUndefined();
  });

  it("saves steered user messages that arrive as message_end events during prompt()", async () => {
    setupCommonMocks();

    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;

    // Queue a steered message to be emitted during prompt().
    const steeredMessage = {
      role: "user",
      content: [{ type: "text", text: "steered message" }],
      timestamp: Date.now(),
    };
    fakeAgent.steeringMessages = [steeredMessage];

    await handlePrompt(agent, makePool(), "initial message", minimalConfig, mainAgentRouting);

    const userSaves = mockSaveMessage.mock.calls.filter(
      (call) => (call[1] as { role: string }).role === "user",
    );
    // Exactly two user saves: the initial message (pre-prompt) and the steered message (subscriber).
    expect(userSaves).toHaveLength(2);
    // The steered message must be saved without sender metadata (no senderIdentityId/senderAgentId).
    const steeredSave = userSaves[1];
    expect((steeredSave[1] as { content: unknown }).content).toEqual(steeredMessage.content);
    expect(steeredSave[3]).toBeUndefined();
    expect(steeredSave[4]).toBeUndefined();
  });

  it("does not save the initial message_end event from the agent-loop as a duplicate", async () => {
    setupCommonMocks();

    const agent = await createAgent(minimalConfig, makePool());

    // No steered messages — only the initial prompt fires a message_end event.
    await handlePrompt(agent, makePool(), "hello", minimalConfig, mainAgentRouting);

    const userSaves = mockSaveMessage.mock.calls.filter(
      (call) => (call[1] as { role: string }).role === "user",
    );
    // Exactly one user save: the pre-prompt save. The message_end for the initial
    // prompt must be skipped by the subscriber.
    expect(userSaves).toHaveLength(1);
  });

  it("forwards only text deltas and marks the first delta of each assistant message", async () => {
    setupCommonMocks();
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    const start = { type: "message_start", message: { role: "assistant" } };
    const update = (type: string, delta: string): unknown => ({
      type: "message_update",
      assistantMessageEvent: { type, delta },
    });
    fakeAgent.promptEvents = [[
      start,
      update("thinking_delta", "hmm"),
      update("text_delta", "a"),
      update("text_delta", "b"),
      update("toolcall_delta", "{}"),
      start,
      update("text_delta", "c"),
    ]];
    const onTextDelta = vi.fn();

    await handlePrompt(agent, makePool(), "hello", minimalConfig, mainAgentRouting, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onTextDelta);

    expect(onTextDelta.mock.calls).toEqual([["a", true], ["b", false], ["c", true]]);
  });
});

describe("handlePrompt — nudge for silent chat-triggered subagents", () => {
  const mockLoadAgent = vi.mocked(loadAgent);
  const mockSaveMessage = vi.mocked(saveMessage);

  // Kept as a literal so an accidental edit to the constant under test fails.
  const noSendNudgeText = "[System notice] You finished your turn without sending anything to the person or group who messaged you. They do not see your final response; only the main agent does. If any part of it was meant for them, send it now with the send tool for this channel. If you chose not to reply, do not send anything. Then give your final response for the main agent again, or exactly NOTHING_TO_REPORT if you have nothing for it.";

  const subagentRouting = {
    agentId: 2,
    senderIdentityId: undefined,
    senderAgentId: undefined,
    senderLabel: "test-user",
    isMainAgent: false,
  };

  function setupCommonMocks(): void {
    vi.clearAllMocks();
    vi.mocked(loadMessages).mockResolvedValue([]);
    vi.mocked(loadAllMemories).mockResolvedValue([]);
    vi.mocked(loadAllScratchpadTitles).mockResolvedValue([]);
    vi.mocked(getMainAgentId).mockReturnValue(1);
    vi.mocked(internalFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ plugins: [] }),
    } as unknown as Response);
    vi.mocked(getApiKey).mockResolvedValue("test-key");
    vi.mocked(runSearch).mockResolvedValue({ tableResults: [], messages: [] });
    mockSaveMessage.mockResolvedValue(42);
    mockLoadAgent.mockResolvedValue({
      id: 2,
      name: "helper",
      systemPrompt: "You are a helpful subagent.",
      allowedTools: ["*"],
      allowedPlugins: [],
      createdAt: new Date(),
    });
  }

  function assistantEvent(content: unknown[], stopReason: string = "stop"): unknown {
    return {
      type: "message_end",
      message: {
        role: "assistant",
        content,
        stopReason,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: 0,
      },
    };
  }

  it("does not nudge when the subagent already called a send tool", async () => {
    setupCommonMocks();
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    fakeAgent.promptEvents = [[
      assistantEvent([
        { type: "toolCall", id: "tc1", name: "send_telegram_message", arguments: { message: "Hi" } },
        { type: "text", text: "Sent." },
      ]),
    ]];

    await handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting, "telegram");

    expect(fakeAgent.promptMessages).toHaveLength(1);
  });

  it("counts a send tool call whose result is an error", async () => {
    setupCommonMocks();
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    fakeAgent.promptEvents = [[
      assistantEvent([
        { type: "toolCall", id: "tc1", name: "send_signal_message", arguments: { message: "Hi" } },
      ]),
      {
        type: "message_end",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "send_signal_message",
          content: [{ type: "text", text: "send failed" }],
          isError: true,
          timestamp: 0,
        },
      },
      assistantEvent([{ type: "text", text: "Could not send." }]),
    ]];

    await handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting, "signal");

    expect(fakeAgent.promptMessages).toHaveLength(1);
  });

  it.each([NOTHING_TO_REPORT, "nothing_to_report", "  Nothing_To_Report \n"])(
    "does not nudge when the final text is the NOTHING_TO_REPORT marker (%j)",
    async (finalText) => {
      setupCommonMocks();
      const agent = await createAgent(minimalConfig, makePool());
      const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
      fakeAgent.promptEvents = [[assistantEvent([{ type: "text", text: finalText }])]];

      const response = await handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting, "telegram");

      expect(fakeAgent.promptMessages).toHaveLength(1);
      expect(response).toBe(finalText);
    },
  );

  it("does not nudge when the final text is empty", async () => {
    setupCommonMocks();
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    fakeAgent.promptEvents = [[assistantEvent([])]];

    const response = await handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting, "telegram");

    expect(fakeAgent.promptMessages).toHaveLength(1);
    expect(response).toBe("");
  });

  it("nudges once and persists the nudge when no send happened, then sends after the nudge", async () => {
    setupCommonMocks();
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    fakeAgent.promptEvents = [
      [assistantEvent([{ type: "text", text: "Looking into it." }])],
      [
        assistantEvent([
          { type: "toolCall", id: "tc1", name: "send_whatsapp_message", arguments: { message: "All done." } },
          { type: "text", text: "Done." },
        ]),
      ],
    ];

    const response = await handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting, "whatsapp");

    expect(fakeAgent.promptMessages).toHaveLength(2);
    expect(fakeAgent.promptMessages[1]).toBe(noSendNudgeText);
    expect(response).toBe("Done.");

    // The nudge is persisted like a steered user message, without sender metadata.
    const userSaves = mockSaveMessage.mock.calls.filter(
      (call) => (call[1] as { role: string }).role === "user",
    );
    expect(userSaves).toHaveLength(2);
    expect((userSaves[1][1] as { content: unknown }).content).toEqual([
      { type: "text", text: noSendNudgeText },
    ]);
    expect(userSaves[1][3]).toBeUndefined();
    expect(userSaves[1][4]).toBeUndefined();
  });

  it("accepts the turn after a single nudge when the subagent still does not send", async () => {
    setupCommonMocks();
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    fakeAgent.promptEvents = [
      [assistantEvent([{ type: "text", text: "Still thinking." }])],
      [assistantEvent([{ type: "text", text: "NOTHING_TO_REPORT" }])],
    ];

    const response = await handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting, "telegram");

    // Exactly one nudge: two prompts total, not three.
    expect(fakeAgent.promptMessages).toHaveLength(2);
    expect(fakeAgent.promptMessages[1]).toBe(noSendNudgeText);
    expect(response).toBe("NOTHING_TO_REPORT");
  });

  it("accepts a silent turn after the nudge and returns its last text", async () => {
    setupCommonMocks();
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    fakeAgent.promptEvents = [
      [assistantEvent([{ type: "text", text: "Still thinking." }])],
      [assistantEvent([{ type: "text", text: "Could not send anything." }])],
    ];

    const response = await handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting, "telegram");

    expect(fakeAgent.promptMessages).toHaveLength(2);
    expect(fakeAgent.promptMessages[1]).toBe(noSendNudgeText);
    expect(response).toBe("Could not send anything.");
  });

  it("does not nudge when the first prompt throws", async () => {
    setupCommonMocks();
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    fakeAgent.promptError = new Error("model unreachable");

    await expect(
      handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting, "signal"),
    ).rejects.toThrow("model unreachable");

    expect(fakeAgent.promptMessages).toHaveLength(1);
  });

  it("does not nudge when the first prompt is aborted", async () => {
    setupCommonMocks();
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    fakeAgent.promptEvents = [[assistantEvent([], "aborted")]];
    fakeAgent.promptStateErrorMessages = ["aborted"];

    await expect(
      handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting, "signal"),
    ).rejects.toBeInstanceOf(AbortError);

    // The nudge would have been a second prompt, so the abort must have skipped it.
    expect(fakeAgent.promptMessages).toHaveLength(1);
  });

  it("surfaces a provider error during the nudge as TurnProgressPersistedError", async () => {
    setupCommonMocks();
    mockLoadAgent.mockResolvedValue({
      id: 2,
      name: "restricted",
      systemPrompt: "You are a restricted subagent.",
      allowedTools: ["manage_cron"],
      allowedPlugins: [],
      createdAt: new Date(),
    });
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    const fullTools = fakeAgent.state.tools;
    fakeAgent.promptEvents = [[assistantEvent([{ type: "text", text: "Looking into it." }])]];
    fakeAgent.promptErrors = [undefined, new Error("provider failed")];

    let caughtError: unknown;
    try {
      await handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting, "signal");
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(TurnProgressPersistedError);
    expect((caughtError as Error).message).toBe("provider failed");
    // The first prompt triggered the nudge, so two prompts were attempted.
    expect(fakeAgent.promptMessages).toHaveLength(2);
    expect(fakeAgent.promptMessages[1]).toBe(noSendNudgeText);
    // The restricted tool list must still be restored on a nudge failure.
    expect(fakeAgent.state.tools).toBe(fullTools);
  });

  it("surfaces an abort during the nudge as AbortError and saves the cancellation row", async () => {
    setupCommonMocks();
    mockLoadAgent.mockResolvedValue({
      id: 2,
      name: "restricted",
      systemPrompt: "You are a restricted subagent.",
      allowedTools: ["manage_cron"],
      allowedPlugins: [],
      createdAt: new Date(),
    });
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    const fullTools = fakeAgent.state.tools;
    fakeAgent.promptEvents = [
      [assistantEvent([{ type: "text", text: "Looking into it." }])],
      [assistantEvent([], "aborted")],
    ];
    fakeAgent.promptStateErrorMessages = [undefined, "aborted"];

    let caughtError: unknown;
    try {
      await handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting, "signal");
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(AbortError);
    expect(fakeAgent.promptMessages).toHaveLength(2);
    expect(fakeAgent.promptMessages[1]).toBe(noSendNudgeText);

    // The abort path must persist the cancellation marker for the transcript.
    const cancellationSave = mockSaveMessage.mock.calls.find(
      (call) => (call[1] as { role: string }).role === "user"
        && JSON.stringify((call[1] as { content: unknown }).content).includes("cancelled the previous request"),
    );
    expect(cancellationSave).toBeDefined();

    expect(fakeAgent.state.tools).toBe(fullTools);
  });

  it.each([
    { label: "an agent-triggered subagent turn", source: "agent", routing: subagentRouting },
    { label: "an email-triggered subagent turn", source: "email", routing: subagentRouting },
    { label: "a main agent turn", source: "signal", routing: mainAgentRouting },
  ])("does not nudge $label", async ({ source, routing }) => {
    setupCommonMocks();
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    fakeAgent.promptEvents = [[assistantEvent([{ type: "text", text: "Report." }])]];

    await handlePrompt(agent, makePool(), "hello", minimalConfig, routing, source);

    expect(fakeAgent.promptMessages).toHaveLength(1);
  });
});

describe("handlePrompt — system prompt placement", () => {
  function setupCommonMocks(): void {
    vi.clearAllMocks();
    vi.mocked(loadMessages).mockResolvedValue([]);
    vi.mocked(loadAllMemories).mockResolvedValue([]);
    vi.mocked(loadAllScratchpadTitles).mockResolvedValue([]);
    vi.mocked(getMainAgentId).mockReturnValue(1);
    vi.mocked(internalFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ plugins: [] }),
    } as unknown as Response);
    vi.mocked(getApiKey).mockResolvedValue("test-key");
    vi.mocked(runSearch).mockResolvedValue({ tableResults: [], messages: [] });
    vi.mocked(saveMessage).mockResolvedValue(42);
  }

  it("carries the rebuilt system prompt as the leading system message of the transcript", async () => {
    setupCommonMocks();

    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;

    await handlePrompt(agent, makePool(), "hello", minimalConfig, mainAgentRouting);

    // Pi's transcript owns the system prompt now, so it must reach the model as
    // a system message rather than through the read-only state field.
    const messages = fakeAgent.state.messages as Array<{ role: string; content: unknown }>;
    const leadingMessage = messages[0];
    expect(leadingMessage?.role).toBe("system");
    const promptText = typeof leadingMessage?.content === "string"
      ? leadingMessage.content
      : JSON.stringify(leadingMessage?.content);
    expect(promptText).toContain(minimalConfig.baseSystemPrompt);
    expect(promptText).toContain(minimalConfig.publicHostname);
  });
});

describe("handlePrompt — per-agent knowledge injection", () => {
  const subagentRouting = {
    agentId: 2,
    senderIdentityId: undefined,
    senderAgentId: undefined,
    senderLabel: "test-user",
    isMainAgent: false,
  };

  function setupCommonMocks(): void {
    vi.clearAllMocks();
    vi.mocked(loadMessages).mockResolvedValue([]);
    vi.mocked(getMainAgentId).mockReturnValue(1);
    vi.mocked(internalFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ plugins: [] }),
    } as unknown as Response);
    vi.mocked(getApiKey).mockResolvedValue("test-key");
    vi.mocked(runSearch).mockResolvedValue({ tableResults: [], messages: [] });
    vi.mocked(saveMessage).mockResolvedValue(42);
    vi.mocked(loadAgent).mockResolvedValue({
      id: 2,
      name: "helper",
      systemPrompt: "You are a helpful subagent.",
      allowedTools: [],
      allowedPlugins: [],
      createdAt: new Date(),
    });

    // The DB layer scopes both loaders by agent_id, so the mock returns each
    // agent only its own rows.
    vi.mocked(loadAllMemories).mockImplementation((_pool, agentId) => Promise.resolve(
      agentId === 1
        ? [{ id: 1, content: "main agent fact", createdAt: new Date(0), updatedAt: new Date(0) }]
        : [{ id: 2, content: "subagent fact", createdAt: new Date(0), updatedAt: new Date(0) }],
    ));
    vi.mocked(loadAllScratchpadTitles).mockImplementation((_pool, agentId) => Promise.resolve(
      agentId === 1
        ? [{ id: 11, title: "main agent note" }]
        : [{ id: 22, title: "subagent note" }],
    ));
  }

  function leadingSystemPrompt(agent: unknown): string {
    const messages = (agent as InstanceType<typeof FakeAgent>).state.messages as Array<{ role: string; content: unknown }>;
    const leadingMessage = messages[0];
    expect(leadingMessage?.role).toBe("system");
    return typeof leadingMessage?.content === "string"
      ? leadingMessage.content
      : JSON.stringify(leadingMessage?.content);
  }

  it("injects only the main agent's memories and scratchpad titles", async () => {
    setupCommonMocks();

    const agent = await createAgent(minimalConfig, makePool());
    await handlePrompt(agent, makePool(), "hello", minimalConfig, mainAgentRouting);

    expect(loadAllMemories).toHaveBeenCalledWith(expect.anything(), 1);
    expect(loadAllScratchpadTitles).toHaveBeenCalledWith(expect.anything(), 1);

    const promptText = leadingSystemPrompt(agent);
    expect(promptText).toContain("main agent fact");
    expect(promptText).toContain("[Scratchpad 11] main agent note");
    expect(promptText).not.toContain("subagent fact");
    expect(promptText).not.toContain("subagent note");
  });

  it("injects only the subagent's own memories and scratchpad titles", async () => {
    setupCommonMocks();

    const agent = await createAgent(minimalConfig, makePool());
    await handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting);

    expect(loadAllMemories).toHaveBeenCalledWith(expect.anything(), 2);
    expect(loadAllScratchpadTitles).toHaveBeenCalledWith(expect.anything(), 2);

    const promptText = leadingSystemPrompt(agent);
    expect(promptText).toContain("subagent fact");
    expect(promptText).toContain("[Scratchpad 22] subagent note");
    expect(promptText).not.toContain("main agent fact");
    expect(promptText).not.toContain("main agent note");
  });
});

describe("handlePrompt — TurnProgressPersistedError wrapping", () => {
  const mockSaveMessage = vi.mocked(saveMessage);

  function setupCommonMocks(): void {
    vi.clearAllMocks();
    vi.mocked(loadMessages).mockResolvedValue([]);
    vi.mocked(loadAllMemories).mockResolvedValue([]);
    vi.mocked(loadAllScratchpadTitles).mockResolvedValue([]);
    vi.mocked(getMainAgentId).mockReturnValue(1);
    vi.mocked(internalFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ plugins: [] }),
    } as unknown as Response);
    vi.mocked(getApiKey).mockResolvedValue("test-key");
    vi.mocked(runSearch).mockResolvedValue({ tableResults: [], messages: [] });
    mockSaveMessage.mockResolvedValue(42);
  }

  it("wraps a prompt() throw in TurnProgressPersistedError when an assistant message was already persisted", async () => {
    setupCommonMocks();

    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;

    // Model a turn that streams an assistant message_end (which the subscribe
    // callback persists, setting progressPersistedThisTurn) and then throws.
    const assistantMessageEnd = {
      type: "message_end",
      message: assistantMessage([{ type: "text", text: "partial response" }]),
    };
    fakeAgent.eventsBeforeError = [assistantMessageEnd];
    fakeAgent.promptError = new Error("stream failed mid-turn");

    let caughtError: unknown;
    try {
      await handlePrompt(agent, makePool(), "hello", minimalConfig, mainAgentRouting);
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(TurnProgressPersistedError);
    // The wrapped error preserves the original message so the queue can surface it.
    expect((caughtError as Error).message).toBe("stream failed mid-turn");
    // The assistant message must have been persisted before the throw.
    const assistantSaves = mockSaveMessage.mock.calls.filter(
      (call) => (call[1] as { role: string }).role === "assistant",
    );
    expect(assistantSaves).toHaveLength(1);
  });

  it("does not wrap a prompt() throw when no progress was persisted", async () => {
    setupCommonMocks();

    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;

    // prompt() throws before any assistant/toolResult message_end fires, so no
    // progress was persisted and the error must escape unwrapped (retryable).
    fakeAgent.eventsBeforeError = [];
    fakeAgent.promptError = new Error("model unreachable");

    let caughtError: unknown;
    try {
      await handlePrompt(agent, makePool(), "hello", minimalConfig, mainAgentRouting);
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).not.toBeInstanceOf(TurnProgressPersistedError);
    expect((caughtError as Error).message).toBe("model unreachable");
  });
});

describe("handlePrompt — subagent tool restoration", () => {
  const mockLoadAgent = vi.mocked(loadAgent);

  function setupCommonMocks(): void {
    vi.clearAllMocks();
    vi.mocked(loadMessages).mockResolvedValue([]);
    vi.mocked(loadAllMemories).mockResolvedValue([]);
    vi.mocked(loadAllScratchpadTitles).mockResolvedValue([]);
    vi.mocked(getMainAgentId).mockReturnValue(1);
    vi.mocked(internalFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ plugins: [] }),
    } as unknown as Response);
    vi.mocked(runSearch).mockResolvedValue({ tableResults: [], messages: [] });
    vi.mocked(saveMessage).mockResolvedValue(42);
  }

  it("restores the full tool list when getApiKey throws after the subagent swap", async () => {
    setupCommonMocks();

    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    const fullTools = fakeAgent.state.tools;
    // Sanity check: createAgent populated a real, multi-tool list.
    expect(fullTools.length).toBeGreaterThan(1);

    // A subagent whose allowedTools filters the full list down to one tool.
    mockLoadAgent.mockResolvedValue({
      id: 2,
      name: "restricted",
      systemPrompt: "You are a restricted subagent.",
      allowedTools: ["manage_cron"],
      allowedPlugins: [],
      createdAt: new Date(),
    });

    // getApiKey runs after the tool swap but before the inner try/finally, so
    // this is the failure path that the old (inner-only) restoration missed.
    vi.mocked(getApiKey).mockImplementation(async () => {
      // The filtered list is now in place and is a different, smaller array.
      expect(fakeAgent.state.tools).not.toBe(fullTools);
      expect(fakeAgent.state.tools.length).toBeLessThan(fullTools.length);
      throw new Error("auth failed");
    });

    const subagentRouting = {
      agentId: 2,
      senderIdentityId: undefined,
      senderAgentId: undefined,
      senderLabel: "test-user",
      isMainAgent: false,
    };

    await expect(
      handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting),
    ).rejects.toThrow("auth failed");

    // The outer finally must have restored the exact full-tool-list reference.
    expect(fakeAgent.state.tools).toBe(fullTools);
  });

  it.each([
    { allowedPlugins: [], expected: ["manage_knowledge", "manage_cron"] },
    { allowedPlugins: ["weather"], expected: ["manage_knowledge", "manage_cron", "run_plugin_tool"] },
  ])("filters a wildcard subagent's tools during the prompt with plugins $allowedPlugins", async ({ allowedPlugins, expected }) => {
    setupCommonMocks();

    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    const fullTools = fakeAgent.state.tools;

    mockLoadAgent.mockResolvedValue({
      id: 2,
      name: "wildcard",
      systemPrompt: "You are a wildcard subagent.",
      allowedTools: ["*", "execute_sql", "manage_cron"],
      allowedPlugins,
      createdAt: new Date(),
    });
    vi.mocked(getApiKey).mockResolvedValue("test-key");

    let toolNamesDuringPrompt: string[] = [];
    const prompt = fakeAgent.prompt.bind(fakeAgent);
    vi.spyOn(fakeAgent, "prompt").mockImplementation(async (message) => {
      toolNamesDuringPrompt = (fakeAgent.state.tools as AgentTool[]).map((tool) => tool.name);
      await prompt(message);
    });

    const subagentRouting = {
      agentId: 2,
      senderIdentityId: undefined,
      senderAgentId: undefined,
      senderLabel: "test-user",
      isMainAgent: false,
    };

    await handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting);

    expect(toolNamesDuringPrompt).toEqual(expected);
    expect(fakeAgent.state.tools).toBe(fullTools);
  });
});

describe("handlePrompt — per-turn extra tools", () => {
  function setupCommonMocks(): void {
    vi.clearAllMocks();
    vi.mocked(loadMessages).mockResolvedValue([]);
    vi.mocked(loadAllMemories).mockResolvedValue([]);
    vi.mocked(loadAllScratchpadTitles).mockResolvedValue([]);
    vi.mocked(getMainAgentId).mockReturnValue(1);
    vi.mocked(internalFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ plugins: [] }),
    } as unknown as Response);
    vi.mocked(runSearch).mockResolvedValue({ tableResults: [], messages: [] });
    vi.mocked(saveMessage).mockResolvedValue(42);
  }

  const extraTool: AgentTool = {
    name: "client_tool",
    label: "Client tool",
    description: "A tool the caller supplied for this turn.",
    parameters: {},
    execute: async (): Promise<AgentToolResult<{ message: string }>> => ({
      content: [{ type: "text" as const, text: "ok" }],
      details: { message: "ok" },
    }),
  };

  it("adds the turn's extra tools for the turn and restores the full list afterwards", async () => {
    setupCommonMocks();
    vi.mocked(getApiKey).mockResolvedValue("test-key");
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    const fullTools = fakeAgent.state.tools;

    let toolsDuringTurn: AgentTool[] = [];
    vi.mocked(getApiKey).mockImplementation(async () => {
      // getApiKey runs after the tool list is assembled and before the model
      // request, so this is what the turn's run would offer the model.
      toolsDuringTurn = fakeAgent.state.tools as AgentTool[];
      return "test-key";
    });

    await handlePrompt(agent, makePool(), "hello", minimalConfig, mainAgentRouting, "openai-api", undefined, false, undefined, undefined, [extraTool]);

    expect(toolsDuringTurn).toHaveLength(fullTools.length + 1);
    expect(toolsDuringTurn[toolsDuringTurn.length - 1].name).toBe("client_tool");
    expect(fakeAgent.state.tools).toBe(fullTools);
  });

  it("restores the full tool list when the turn fails with the extra tools in place", async () => {
    setupCommonMocks();
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    const fullTools = fakeAgent.state.tools;
    vi.mocked(getApiKey).mockImplementation(async () => {
      throw new Error("auth failed");
    });

    await expect(
      handlePrompt(agent, makePool(), "hello", minimalConfig, mainAgentRouting, "openai-api", undefined, false, undefined, undefined, [extraTool]),
    ).rejects.toThrow("auth failed");

    expect(fakeAgent.state.tools).toBe(fullTools);
  });

  it("appends the extra tools after a subagent's filtered list and restores the full list afterwards", async () => {
    setupCommonMocks();
    const agent = await createAgent(minimalConfig, makePool());
    const fakeAgent = agent as unknown as InstanceType<typeof FakeAgent>;
    const fullTools = fakeAgent.state.tools;
    vi.mocked(loadAgent).mockResolvedValue({
      id: 2,
      name: "restricted",
      systemPrompt: "You are a restricted subagent.",
      allowedTools: ["manage_cron"],
      allowedPlugins: [],
      createdAt: new Date(),
    });

    let toolNamesDuringTurn: string[] = [];
    vi.mocked(getApiKey).mockImplementation(async () => {
      toolNamesDuringTurn = (fakeAgent.state.tools as AgentTool[]).map((tool) => tool.name);
      return "test-key";
    });

    const subagentRouting = {
      agentId: 2,
      senderIdentityId: undefined,
      senderAgentId: undefined,
      senderLabel: "test-user",
      isMainAgent: false,
    };

    await handlePrompt(agent, makePool(), "hello", minimalConfig, subagentRouting, "agent", undefined, false, undefined, undefined, [extraTool]);

    expect(toolNamesDuringTurn).toEqual(["manage_knowledge", "manage_cron", "client_tool"]);
    expect(fakeAgent.state.tools).toBe(fullTools);
  });
});

describe("isTurnBoundary", () => {
  const assistantWithToolCall = assistantMessage([{ type: "toolCall", id: "tc1", name: "execute_sql", arguments: {} }]);

  it.each([
    {
      label: "the first message is a user message",
      messages: [userMsg(10), assistantMsg(10)],
      index: 0,
      expected: true,
    },
    {
      label: "a user message follows a system message",
      messages: [{ role: "system", content: "prompt", timestamp: 0 } as unknown as AgentMessage, userMsg(10), assistantMsg(10)],
      index: 1,
      expected: true,
    },
    {
      label: "the message is not a user message",
      messages: [userMsg(10), assistantMsg(10)],
      index: 1,
      expected: false,
    },
    {
      label: "a user message follows a text-only assistant message",
      messages: [userMsg(10), assistantMsg(10), userMsg(10)],
      index: 2,
      expected: true,
    },
    {
      label: "a user message follows an assistant message with a toolCall block",
      messages: [userMsg(10), assistantWithToolCall, userMsg(10)],
      index: 2,
      expected: false,
    },
    {
      label: "a user message follows a toolResult message",
      messages: [userMsg(10), toolResultMessage("execute_sql", "result"), userMsg(10)],
      index: 2,
      expected: false,
    },
    {
      label: "two user messages are consecutive",
      messages: [userMsg(10), userMsg(10)],
      index: 1,
      expected: true,
    },
  ])("returns $expected when $label", ({ messages, index, expected }) => {
    expect(isTurnBoundary(messages, index)).toBe(expected);
  });
});

describe("formatUserMessage", () => {
  const mockIsOwnerIdentity = vi.mocked(isOwnerIdentity);

  it("omits the Participant line when no participant is given", () => {
    const formatted = formatUserMessage("hello", "telegram", "Group chat");
    expect(formatted).toContain("Source: telegram\nSender: Group chat\nText: hello");
    expect(formatted).not.toContain("Participant:");
  });

  it("uses the default cli source and unknown sender when both are omitted", () => {
    const formatted = formatUserMessage("hello");
    expect(formatted).toContain("Source: cli\nSender: unknown\nText: hello");
    expect(formatted).not.toContain("Participant:");
  });

  it("inserts the Participant line between Sender and Text", () => {
    mockIsOwnerIdentity.mockReturnValue(false);
    const formatted = formatUserMessage("hi group", "telegram", "Group chat", { id: "42", name: "Alice" });
    expect(formatted).toContain("Sender: Group chat\nParticipant: Alice (42)\nText: hi group");
  });

  it.each([true, false])("appends the owner marker only for an owner participant (isOwner: %s)", (isOwner) => {
    mockIsOwnerIdentity.mockReturnValue(isOwner);
    const formatted = formatUserMessage("hi group", "telegram", "Group chat", { id: "42", name: "Alice" });
    expect(formatted).toContain(isOwner ? "Participant: Alice (42) [owner]" : "Participant: Alice (42)\n");
    expect(formatted.includes("[owner]")).toBe(isOwner);
    expect(mockIsOwnerIdentity).toHaveBeenCalledWith("telegram", "42");
  });
});
