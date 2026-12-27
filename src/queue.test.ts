import { describe, it, expect, vi, beforeEach } from "vitest";
import type pg from "pg";
import type { Agent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Config } from "./config.js";
import { AuthError, invalidateCredentials } from "./auth.js";
import { AbortError, TurnProgressPersistedError } from "./errors.js";
import type { ClientSteeringHandle, RoutingResult } from "./queue.js";
import { parseProviderErrorMessage } from "./queue.js";
import { chooseOwnerChannel } from "./owner-channel.js";

// Mock the modules that processQueue depends on so tests don't need real infrastructure.
vi.mock("./auth.js", () => ({
  AuthError: class AuthError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "AuthError";
    }
  },
  invalidateCredentials: vi.fn(),
}));
vi.mock("./agent/index.js", () => ({
  handlePrompt: vi.fn(),
  formatUserMessage: vi.fn((message: string, source?: string) => `[${source ?? "cli"}] ${message}`),
}));
vi.mock("./signal.js", () => ({
  sendSignalMessage: vi.fn(),
  sendSignalTyping: vi.fn(),
}));
vi.mock("./telegram-api.js", () => ({
  sendTelegramMessage: vi.fn(),
  sendTelegramTyping: vi.fn(),
}));
vi.mock("./whatsapp-api.js", () => ({
  sendWhatsappTextMessage: vi.fn(),
  sendWhatsappPresence: vi.fn(),
}));
vi.mock("./database.js", () => ({
  getOwnerInterlocutorId: vi.fn().mockReturnValue(1),
  getMainAgentId: vi.fn().mockReturnValue(1),
  isOwnerIdentity: vi.fn().mockReturnValue(false),
  resolveInterlocutor: vi.fn(),
  loadAgent: vi.fn().mockResolvedValue(null),
}));
vi.mock("./allowlist.js", () => ({
  isInAllowlist: vi.fn().mockReturnValue(false),
  recordRejectedSender: vi.fn(),
}));

import { handlePrompt, formatUserMessage } from "./agent/index.js";
import { getMainAgentId, isOwnerIdentity, resolveInterlocutor } from "./database.js";
import { isInAllowlist, recordRejectedSender } from "./allowlist.js";
import { sendSignalMessage, sendSignalTyping } from "./signal.js";
import { sendTelegramMessage } from "./telegram-api.js";
import { sendWhatsappTextMessage } from "./whatsapp-api.js";
import { initializeQueue, enqueueMessage, stopClientRequest, MAX_RETRIES, NOTHING_TO_REPORT } from "./queue.js";

const mockInvalidateCredentials = vi.mocked(invalidateCredentials);
const mockHandlePrompt = vi.mocked(handlePrompt);
const mockFormatUserMessage = vi.mocked(formatUserMessage);
const mockGetMainAgentId = vi.mocked(getMainAgentId);
const mockIsOwnerIdentity = vi.mocked(isOwnerIdentity);
const mockResolveInterlocutor = vi.mocked(resolveInterlocutor);
const mockIsInAllowlist = vi.mocked(isInAllowlist);
const mockRecordRejectedSender = vi.mocked(recordRejectedSender);
const mockSendSignalMessage = vi.mocked(sendSignalMessage);
const mockSendTelegramMessage = vi.mocked(sendTelegramMessage);
const mockSendWhatsappTextMessage = vi.mocked(sendWhatsappTextMessage);
const mockSendSignalTyping = vi.mocked(sendSignalTyping);

// Minimal stubs — the queue only passes these through to handlePrompt, which is mocked.
const steeringQueue: AgentMessage[] = [];
const mockAbort = vi.fn();
const mockSteer = vi.fn((message: AgentMessage) => {
  steeringQueue.push(message);
});
const mockClearSteeringQueue = vi.fn(() => {
  steeringQueue.length = 0;
});
// Steering only happens while Pi reports a run in flight, so the handlePrompt
// mocks below flip this the way a real prompt does.
const agentState = { isStreaming: false };
const stubAgent = {
  abort: mockAbort,
  steer: mockSteer,
  clearSteeringQueue: mockClearSteeringQueue,
  steeringMode: "one-at-a-time",
  state: agentState,
} as unknown as Agent;
const stubPool = {} as unknown as pg.Pool;
const stubConfig = { publicHostname: "http://localhost" } as unknown as Config;

// A poll of Pi's steering queue. "all" drains every queued message at once,
// while "one-at-a-time" drains only the first.
function pollSteeringQueue(args: Parameters<typeof handlePrompt>): number {
  const mode = (stubAgent as unknown as { steeringMode: "all" | "one-at-a-time" }).steeringMode;
  const drained = mode === "all" ? steeringQueue.splice(0) : steeringQueue.splice(0, 1);
  for (let delivered = 0; delivered < drained.length; delivered++) {
    args[9]?.();
  }
  return drained.length;
}

// A handlePrompt mock that behaves like a real Pi run: it reports the turn as
// streaming, then polls the fake steering queue the given number of times
// before resolving.
function runTurn(response: string, polls: number): void {
  mockHandlePrompt.mockImplementationOnce(
    (...args: Parameters<typeof handlePrompt>) =>
      new Promise<string>((resolve) => {
        agentState.isStreaming = true;
        setTimeout(() => {
          agentState.isStreaming = false;
          for (let poll = 0; poll < polls; poll++) {
            pollSteeringQueue(args);
          }
          resolve(response);
        }, 10);
      }),
  );
}

function makeClientHandle(streamId: string): {
  connectionOpen: { value: boolean };
  onSteered: ReturnType<typeof vi.fn>;
  onSteeringApplied: ReturnType<typeof vi.fn>;
  onStopped: ReturnType<typeof vi.fn>;
  handle: ClientSteeringHandle;
} {
  const connectionOpen = { value: true };
  const onSteered = vi.fn();
  const onSteeringApplied = vi.fn();
  const onStopped = vi.fn();
  return {
    connectionOpen,
    onSteered,
    onSteeringApplied,
    onStopped,
    handle: {
      streamId,
      isOpen: () => connectionOpen.value,
      onSteered,
      onSteeringApplied,
      onStopped,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  agentState.isStreaming = false;
  steeringQueue.length = 0;
  (stubAgent as unknown as { steeringMode: string }).steeringMode = "one-at-a-time";
  mockGetMainAgentId.mockReturnValue(1);
  mockIsOwnerIdentity.mockReturnValue(false);
  mockIsInAllowlist.mockReturnValue(false);
  mockHandlePrompt.mockResolvedValue("");
  initializeQueue(stubAgent, stubPool, stubConfig);
});

describe("processQueue non-retryable 400 error handling", () => {
  it("resolves with a parsed user-facing message immediately when the error contains '400 {'", async () => {
    mockHandlePrompt.mockRejectedValueOnce(
      new Error('Agent error: "400 {"type":"error","error":{"type":"invalid_request_error","message":"orphaned tool_result"}}"'),
    );

    const result = await enqueueMessage("hello");

    expect(result).toBe("Something went wrong: orphaned tool_result");
    // handlePrompt was called exactly once — no retry.
    expect(mockHandlePrompt).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      channel: "Signal",
      source: "signal",
      sender: "+1234567890",
      config: stubConfig,
      sendMock: mockSendSignalMessage,
      expectedArgs: ["+1234567890", "Something went wrong: orphaned tool_result"],
    },
    {
      channel: "Telegram",
      source: "telegram",
      sender: "987654321",
      config: { ...stubConfig, telegram: { botToken: "bot-token" } } as unknown as Config,
      sendMock: mockSendTelegramMessage,
      expectedArgs: ["bot-token", "987654321", "Something went wrong: orphaned tool_result"],
    },
    {
      channel: "WhatsApp",
      source: "whatsapp",
      sender: "+1234567890",
      config: stubConfig,
      sendMock: mockSendWhatsappTextMessage,
      expectedArgs: ["+1234567890", "Something went wrong: orphaned tool_result"],
    },
  ])("sends the error message to the $channel channel on a 400 error", async ({ source, sender, config, sendMock, expectedArgs }) => {
    initializeQueue(stubAgent, stubPool, config);
    // Use owner identity so the message bypasses the allowlist gate and reaches handlePrompt.
    mockIsOwnerIdentity.mockReturnValue(true);
    mockHandlePrompt.mockRejectedValueOnce(
      new Error('Agent error: "400 {"type":"error","error":{"type":"invalid_request_error","message":"orphaned tool_result"}}"'),
    );

    await enqueueMessage("hello", source, sender);

    expect(sendMock).toHaveBeenCalledOnce();
    expect(sendMock).toHaveBeenCalledWith(...expectedArgs);
  });

  it("does not pass a saved user message to a retry that failed before saving it", async () => {
    // The first attempt dies before handlePrompt reports a save, so every retry
    // must run like a first attempt and store the user message itself.
    mockHandlePrompt
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockResolvedValueOnce("ok");

    vi.useFakeTimers();
    const resultPromise = enqueueMessage("hello");
    await vi.runAllTimersAsync();
    vi.useRealTimers();

    expect(await resultPromise).toBe("ok");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(3);
    for (const call of mockHandlePrompt.mock.calls) {
      expect(call[7]).toBeUndefined();
    }
  });

  it("passes the saved user message to a retry once handlePrompt reports it", async () => {
    // The first attempt saved the row and then failed. The retry must get that
    // exact object so it reuses it rather than saving a duplicate or losing the
    // message.
    const savedMessage: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: "hello" }],
      timestamp: 1_700_000_000_000,
    };
    mockHandlePrompt.mockImplementationOnce(async (...args: Parameters<typeof handlePrompt>) => {
      args[11]?.(savedMessage);
      throw new Error("network timeout");
    });
    mockHandlePrompt.mockResolvedValueOnce("ok");

    const onTextDelta = vi.fn();
    vi.useFakeTimers();
    const resultPromise = enqueueMessage("hello", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onTextDelta);
    await vi.runAllTimersAsync();
    vi.useRealTimers();

    expect(await resultPromise).toBe("ok");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(2);
    expect(mockHandlePrompt.mock.calls[1][12]).toBe(onTextDelta);
    expect(mockHandlePrompt.mock.calls[0][7]).toBeUndefined();
    expect(mockHandlePrompt.mock.calls[1][7]).toBe(savedMessage);
  });

  it("does not reuse a saved user message when the retry routes to a different agent", async () => {
    // An interlocutor can be reassigned to another agent during the backoff. The
    // stored message (which may carry the previous agent's auto-search results)
    // must not be prompted into the new one, so the retry runs like a first
    // attempt.
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor
      .mockResolvedValueOnce({ interlocutorId: 42, identityId: 10, agentId: 5, isOwner: false, displayName: "Alice", mentionsOnly: false })
      .mockResolvedValueOnce({ interlocutorId: 42, identityId: 10, agentId: 6, isOwner: false, displayName: "Alice", mentionsOnly: false });
    const savedMessage: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: "hello" }],
      timestamp: 1_700_000_000_000,
    };
    mockHandlePrompt.mockImplementationOnce(async (...args: Parameters<typeof handlePrompt>) => {
      args[11]?.(savedMessage);
      throw new Error("network timeout");
    });
    // Nothing to report, so the subagent's reply is not forwarded to the main
    // agent and this stays a two-attempt test.
    mockHandlePrompt.mockResolvedValueOnce(NOTHING_TO_REPORT);

    vi.useFakeTimers();
    const resultPromise = enqueueMessage("hello", "signal", "+1234567890");
    await vi.runAllTimersAsync();
    vi.useRealTimers();

    expect(await resultPromise).toBe(NOTHING_TO_REPORT);
    expect(mockHandlePrompt).toHaveBeenCalledTimes(2);
    expect((mockHandlePrompt.mock.calls[0][4] as RoutingResult).agentId).toBe(5);
    expect((mockHandlePrompt.mock.calls[1][4] as RoutingResult).agentId).toBe(6);
    expect(mockHandlePrompt.mock.calls[1][7]).toBeUndefined();
  });

  it("retries when the error does not contain '400 {'", async () => {
    // Fail twice with a 500-style error, then succeed.
    mockHandlePrompt
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockResolvedValueOnce("ok");

    // Override the sleep delay to zero so the test doesn't take 60 s.
    vi.useFakeTimers();
    const resultPromise = enqueueMessage("hello");
    // Advance past both retry delays.
    await vi.runAllTimersAsync();
    vi.useRealTimers();

    const result = await resultPromise;
    expect(result).toBe("ok");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(3);
  });

  it("resolves with the auth message and does not retry on AuthError", async () => {
    mockHandlePrompt.mockRejectedValueOnce(new AuthError("token expired"));

    const result = await enqueueMessage("hello");

    expect(result).toContain("Authentication required");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(1);
  });

  it("resolves with the auth message, invalidates credentials, and does not retry on a 401 API error", async () => {
    mockHandlePrompt.mockRejectedValueOnce(
      new Error('Agent error: "401 {"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}}"'),
    );

    const result = await enqueueMessage("hello");

    expect(result).toContain("Authentication required");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(1);
    expect(mockInvalidateCredentials).toHaveBeenCalledOnce();
    expect(mockInvalidateCredentials).toHaveBeenCalledWith(stubConfig);
  });

  it("does not retry and resolves with the parsed message when handlePrompt throws TurnProgressPersistedError", async () => {
    // Simulate a turn that already persisted tool results before failing: handlePrompt
    // signals this by throwing TurnProgressPersistedError so the queue cannot retry.
    mockHandlePrompt.mockRejectedValueOnce(
      new TurnProgressPersistedError(
        'Agent error: "500 {"type":"error","error":{"type":"internal_error","message":"provider overloaded"}}"',
      ),
    );

    const result = await enqueueMessage("hello");

    expect(result).toBe("Something went wrong: provider overloaded");
    // Exactly one attempt — the persisted-progress guard suppresses the retry loop.
    expect(mockHandlePrompt).toHaveBeenCalledTimes(1);
  });

  it("sends the TurnProgressPersistedError message to the originating channel", async () => {
    // Use owner identity so the message bypasses the allowlist gate and reaches handlePrompt.
    mockIsOwnerIdentity.mockReturnValue(true);
    mockHandlePrompt.mockRejectedValueOnce(
      new TurnProgressPersistedError(
        'Agent error: "500 {"type":"error","error":{"type":"internal_error","message":"provider overloaded"}}"',
      ),
    );

    await enqueueMessage("hello", "signal", "+1234567890");

    expect(mockSendSignalMessage).toHaveBeenCalledOnce();
    expect(mockSendSignalMessage).toHaveBeenCalledWith("+1234567890", "Something went wrong: provider overloaded");
  });

  it("invalidates credentials and resolves with the login message when TurnProgressPersistedError wraps a 401", async () => {
    // A mid-turn 401 that only surfaces after progress was persisted is wrapped
    // in TurnProgressPersistedError. The queue must still detect the 401 and take
    // the invalidate + login path (rather than a generic failure message), and
    // must not retry.
    mockHandlePrompt.mockRejectedValueOnce(
      new TurnProgressPersistedError(
        'Agent error: "401 {"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}}"',
      ),
    );

    const result = await enqueueMessage("hello");

    expect(result).toContain("Authentication required");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(1);
    expect(mockInvalidateCredentials).toHaveBeenCalledOnce();
    expect(mockInvalidateCredentials).toHaveBeenCalledWith(stubConfig);
  });

  it.each([
    {
      channel: "signal",
      source: "signal" as string | undefined,
      sender: "+1234567890" as string | undefined,
      sendMock: mockSendSignalMessage,
      expectedArgs: ["+1234567890", "Something went wrong: network timeout"],
    },
    {
      channel: "WhatsApp",
      source: "whatsapp",
      sender: "+1234567890",
      sendMock: mockSendWhatsappTextMessage,
      expectedArgs: ["+1234567890", "Something went wrong: network timeout"],
    },
  ])("resolves (does not reject) after exhausting retries and sends error to $channel channel", async ({ source, sender, sendMock, expectedArgs }) => {
    // Use owner identity so the message bypasses the allowlist gate and reaches handlePrompt.
    mockIsOwnerIdentity.mockReturnValue(true);
    mockHandlePrompt.mockRejectedValue(new Error("network timeout"));

    vi.useFakeTimers();
    const resultPromise = enqueueMessage("hello", source, sender);
    // Advance a fixed window instead of draining every timer: the typing
    // indicator's refresh interval would otherwise keep rescheduling itself.
    await vi.advanceTimersByTimeAsync(30_000 * MAX_RETRIES);
    vi.useRealTimers();

    // Must resolve, not reject — no unhandled rejection.
    const result = await resultPromise;
    expect(result).toBe("Something went wrong: network timeout");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(MAX_RETRIES + 1);
    expect(sendMock).toHaveBeenCalledOnce();
    expect(sendMock).toHaveBeenCalledWith(...expectedArgs);
  });
});

describe("parseProviderErrorMessage", () => {
  it.each([
    [
      'Agent error: "400 {"type":"error","error":{"type":"invalid_request_error","message":"orphaned tool_result"}}"',
      "orphaned tool_result",
    ],
    [
      'Agent error: "429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}}"',
      "This request would exceed your account's rate limit.",
    ],
  ])("extracts the message field from a provider error JSON (%#)", (raw, expected) => {
    expect(parseProviderErrorMessage(raw)).toBe(expected);
  });

  it.each([
    ["Agent error: not json at all"],
    ['Agent error: "400 {"type":"error","error":{"type":"invalid_request_error"}}"'],
  ])("falls back to the raw error string (%#)", (raw) => {
    expect(parseProviderErrorMessage(raw)).toBe(raw);
  });
});

describe("message routing", () => {
  it.each([
    { label: "CLI messages (no source)", message: "hello", source: undefined, attachments: undefined, senderLabel: "owner" },
    { label: "cron messages", message: "reminder", source: "cron", attachments: undefined, senderLabel: "cron" },
    { label: "coder messages", message: "task done", source: "coder", attachments: undefined, senderLabel: "coder" },
    {
      label: "upload messages",
      message: undefined,
      source: "upload",
      attachments: [{ storedPath: "/tmp/upload-abc.jpg", originalFilename: "photo.jpg", mimeType: "image/jpeg", size: 1024 }],
      senderLabel: "upload",
    },
    { label: "plugin:* messages", message: "result", source: "plugin:myplugin", attachments: undefined, senderLabel: "plugin:myplugin" },
  ])("routes $label to the owner conversation", async ({ message, source, attachments, senderLabel }) => {
    await enqueueMessage(message, source, undefined, attachments);

    expect(mockHandlePrompt).toHaveBeenCalledOnce();
    const routingArg = mockHandlePrompt.mock.calls[0][4] as RoutingResult;
    expect(routingArg.isMainAgent).toBe(true);
    expect(routingArg.agentId).toBe(1);
    expect(routingArg.senderLabel).toBe(senderLabel);
    // resolveInterlocutor should not be called for internal sources.
    expect(mockResolveInterlocutor).not.toHaveBeenCalled();
  });

  it("routes owner identity messages to the owner conversation without a DB lookup", async () => {
    mockIsOwnerIdentity.mockReturnValue(true);

    await enqueueMessage("hello", "signal", "+1234567890");

    expect(mockHandlePrompt).toHaveBeenCalledOnce();
    const routingArg = mockHandlePrompt.mock.calls[0][4] as RoutingResult;
    expect(routingArg.isMainAgent).toBe(true);
    expect(routingArg.senderLabel).toBe("owner");
    expect(mockResolveInterlocutor).not.toHaveBeenCalled();
  });

  it("resolves non-owner messages via the interlocutor_identities table", async () => {
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 5,
      isOwner: false,
      mentionsOnly: false,
      displayName: "Alice",
    });

    await enqueueMessage("hi", "signal", "+9876543210");

    expect(mockResolveInterlocutor).toHaveBeenCalledWith(stubPool, "signal", "+9876543210");
    expect(mockHandlePrompt).toHaveBeenCalledOnce();
    const routingArg = mockHandlePrompt.mock.calls[0][4] as RoutingResult;
    expect(routingArg.agentId).toBe(5);
    expect(routingArg.isMainAgent).toBe(false);
    expect(routingArg.senderLabel).toBe("Alice");
    expect(routingArg.senderIdentityId).toBe(10);
  });

  it("drops messages from senders not in the allowlist and records the rejected sender", async () => {
    // isInAllowlist already returns false from beforeEach.
    const result = await enqueueMessage("hi", "signal", "+0000000000", undefined, undefined, undefined, "Unknown sender");

    expect(result).toBe("");
    expect(mockHandlePrompt).not.toHaveBeenCalled();
    // The message must be dropped before the DB lookup.
    expect(mockResolveInterlocutor).not.toHaveBeenCalled();
    expect(mockRecordRejectedSender).toHaveBeenCalledOnce();
    expect(mockRecordRejectedSender).toHaveBeenCalledWith("signal", "+0000000000", "Unknown sender");
  });

  it("drops messages from unknown interlocutors and resolves with empty string", async () => {
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue(null);

    const result = await enqueueMessage("hi", "signal", "+0000000000");

    expect(result).toBe("");
    expect(mockHandlePrompt).not.toHaveBeenCalled();
    // The soft gate drop must not be recorded as a rejected sender.
    expect(mockRecordRejectedSender).not.toHaveBeenCalled();
  });

  it("drops a signal message from a mentions-only interlocutor when it does not address the bot", async () => {
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 5,
      isOwner: false,
      displayName: "Group chat",
      mentionsOnly: true,
    });

    const result = await enqueueMessage("chatter", "signal", "group.abc123");

    expect(result).toBe("");
    expect(mockHandlePrompt).not.toHaveBeenCalled();
    // The mentions-only gate is a quiet feature, not a rejected sender.
    expect(mockRecordRejectedSender).not.toHaveBeenCalled();
  });

  it("delivers a signal message from a mentions-only interlocutor when it addresses the bot", async () => {
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 5,
      isOwner: false,
      displayName: "Group chat",
      mentionsOnly: true,
    });

    await enqueueMessage("hey bot", "signal", "group.abc123", undefined, undefined, undefined, undefined, true);

    expect(mockHandlePrompt).toHaveBeenCalledOnce();
  });

  it("delivers a telegram message from a mentions-only interlocutor when it addresses the bot", async () => {
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 5,
      isOwner: false,
      displayName: "Group chat",
      mentionsOnly: true,
    });

    await enqueueMessage("hey bot", "telegram", "-100", undefined, undefined, undefined, undefined, true);

    expect(mockHandlePrompt).toHaveBeenCalledOnce();
  });

  it("ignores mentions_only on sources that cannot detect a mention", async () => {
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 5,
      isOwner: false,
      displayName: "Alice",
      mentionsOnly: true,
    });

    await enqueueMessage("hi", "email", "alice@example.com");

    expect(mockHandlePrompt).toHaveBeenCalledOnce();
  });

  it("delivers unflagged group messages regardless of addressedToBot", async () => {
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 5,
      isOwner: false,
      displayName: "Group chat",
      mentionsOnly: false,
    });

    await enqueueMessage("chatter", "signal", "group.abc123");

    expect(mockHandlePrompt).toHaveBeenCalledOnce();
  });

  it("passes participant through to handlePrompt and does not pass senderLabel", async () => {
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 5,
      isOwner: false,
      mentionsOnly: false,
      displayName: "Group chat",
    });

    await enqueueMessage("hi", "telegram", "-100", undefined, undefined, { id: "42", name: "Alice" }, "Platform label");

    expect(mockHandlePrompt).toHaveBeenCalledOnce();
    // Arguments: agent, pool, message, config, routing, source, attachments, saved user message, participant, steered-message callback, extra tools, saved-message callback, text callback.
    expect(mockHandlePrompt.mock.calls[0][8]).toEqual({ id: "42", name: "Alice" });
    expect(mockHandlePrompt).toHaveBeenCalledWith(
      stubAgent,
      stubPool,
      "hi",
      stubConfig,
      expect.anything(),
      "telegram",
      undefined,
      undefined,
      { id: "42", name: "Alice" },
      expect.any(Function),
      undefined,
      expect.any(Function),
      undefined,
    );
    expect(mockHandlePrompt.mock.calls[0]).toHaveLength(13);
  });

  it("drops a non-internal message that has a source but no sender", async () => {
    const result = await enqueueMessage("hi", "signal", undefined);

    expect(result).toBe("");
    expect(mockHandlePrompt).not.toHaveBeenCalled();
    expect(mockResolveInterlocutor).not.toHaveBeenCalled();
  });

  it("drops a message that has a sender but no source", async () => {
    const result = await enqueueMessage("hi", undefined, "+1234567890");

    expect(result).toBe("");
    expect(mockHandlePrompt).not.toHaveBeenCalled();
    expect(mockResolveInterlocutor).not.toHaveBeenCalled();
  });

  it("routes non-gated external sources to the main agent without allowlist or interlocutor checks", async () => {
    // isInAllowlist returns false from beforeEach, but pendant should bypass it.
    await enqueueMessage("hello", "pendant", "device-123");

    expect(mockHandlePrompt).toHaveBeenCalledOnce();
    const routingArg = mockHandlePrompt.mock.calls[0][4] as RoutingResult;
    expect(routingArg.isMainAgent).toBe(true);
    expect(routingArg.agentId).toBe(1);
    expect(routingArg.senderLabel).toBe("pendant");
    expect(mockIsInAllowlist).not.toHaveBeenCalled();
    expect(mockResolveInterlocutor).not.toHaveBeenCalled();
  });

  it("routes the openai-api source to the main agent labelled with the device name", async () => {
    mockHandlePrompt.mockResolvedValueOnce("reply");
    const result = await enqueueMessage("hello", "openai-api", "glasses");

    expect(result).toBe("reply");
    expect(mockHandlePrompt).toHaveBeenCalledOnce();
    const routingArgument = mockHandlePrompt.mock.calls[0][4] as RoutingResult;
    expect(routingArgument.isMainAgent).toBe(true);
    expect(routingArgument.agentId).toBe(1);
    expect(routingArgument.senderLabel).toBe("glasses");
    expect(mockIsInAllowlist).not.toHaveBeenCalled();
    expect(mockResolveInterlocutor).not.toHaveBeenCalled();
  });

  it("never treats an openai-api device name as the owner identity", async () => {
    mockIsOwnerIdentity.mockReturnValue(true);
    mockHandlePrompt.mockResolvedValueOnce("reply");

    await enqueueMessage("hello", "openai-api", "owner:telegram");

    const routingArgument = mockHandlePrompt.mock.calls[0][4] as RoutingResult;
    expect(routingArgument.senderLabel).toBe("owner:telegram");
    expect(mockIsOwnerIdentity).not.toHaveBeenCalled();
    expect(mockIsInAllowlist).not.toHaveBeenCalled();
  });

  it("labels a senderless openai-api message with its source name", async () => {
    mockHandlePrompt.mockResolvedValueOnce("reply");

    await enqueueMessage("hello", "openai-api");

    const routingArgument = mockHandlePrompt.mock.calls[0][4] as RoutingResult;
    expect(routingArgument.senderLabel).toBe("openai-api");
  });

  it("drops any other non-gated source that has no sender", async () => {
    const result = await enqueueMessage("hello", "pendant");

    expect(result).toBe("");
    expect(mockHandlePrompt).not.toHaveBeenCalled();
  });

  it("routes agent-to-agent messages to the target agent", async () => {
    mockResolveInterlocutor.mockResolvedValue(null);

    await enqueueMessage("hello from agent 1", "agent", "1", undefined, 2);

    expect(mockHandlePrompt).toHaveBeenCalledOnce();
    const routingArg = mockHandlePrompt.mock.calls[0][4] as RoutingResult;
    expect(routingArg.agentId).toBe(2);
    expect(routingArg.isMainAgent).toBe(false);
    expect(routingArg.senderAgentId).toBe(1);
    // resolveInterlocutor should not be called for agent-to-agent messages.
    expect(mockResolveInterlocutor).not.toHaveBeenCalled();
  });

  it("drops agent-to-agent messages when targetAgentId is not set", async () => {
    const result = await enqueueMessage("hello", "agent", "1");

    expect(result).toBe("");
    expect(mockHandlePrompt).not.toHaveBeenCalled();
  });

  // The recorded channel is module state, so the test first sets it to a known
  // value and then checks that nothing else moves it. Owner identities here are
  // "owner:<channel>".
  it("records the channel of the owner's direct messages as they enter the queue, and nothing else", async () => {
    mockIsOwnerIdentity.mockImplementation((service: string, identifier: string) => identifier === `owner:${service}`);
    const config = {
      publicHostname: "http://localhost",
      owner: { name: "Owner", telegram: "owner:telegram", signal: "owner:signal" },
      telegram: { botToken: "token" },
      signal: { account: "+15550000001" },
    } as unknown as Config;

    await enqueueMessage("hello", "signal", "owner:signal");
    expect(chooseOwnerChannel(config)).toEqual({ channel: "signal", recipient: "owner:signal" });

    for (const [source, sender] of [
      ["telegram", "-100123456"],
      ["telegram", "someone else"],
      [undefined, undefined],
    ] as const) {
      await enqueueMessage("hello", source, sender);
      expect(chooseOwnerChannel(config)).toEqual({ channel: "signal", recipient: "owner:signal" });
    }

    await enqueueMessage("hello", "telegram", "owner:telegram");
    expect(chooseOwnerChannel(config)).toEqual({ channel: "telegram", recipient: "owner:telegram" });
  });
});

describe("typing indicator", () => {
  it("stops the indicator when the turn fails", async () => {
    mockIsOwnerIdentity.mockReturnValue(true);
    mockHandlePrompt.mockRejectedValueOnce(
      new Error('Agent error: "400 {"type":"error","error":{"type":"invalid_request_error","message":"orphaned tool_result"}}"'),
    );

    await enqueueMessage("hello", "signal", "+1234567890");

    // The clear is enqueued behind the show on the indicator's serial chain, so
    // give the fire-and-forget chain a tick to run it.
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The start call must be paired with a stop even though the turn threw, or
    // the contact would see the bot typing forever.
    expect(mockSendSignalTyping.mock.calls).toEqual([
      ["+1234567890", false],
      ["+1234567890", true],
    ]);
  });

  it("does not start the indicator for a group message that does not address the bot", async () => {
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 5,
      isOwner: false,
      displayName: "Group chat",
      mentionsOnly: false,
    });

    await enqueueMessage(
      "chatter",
      "signal",
      "group.abc123",
      undefined,
      undefined,
      { id: "42", name: "Alice" },
      "The Group",
      false,
    );

    // The group is still answered, but unaddressed chatter must not show the bot
    // typing to every member.
    expect(mockHandlePrompt).toHaveBeenCalledOnce();
    expect(mockSendSignalTyping).not.toHaveBeenCalled();
  });
});

describe("/stop command", () => {
  it("returns 'Aborted.' immediately when agent is idle and does not enqueue", async () => {
    const result = await enqueueMessage("/stop");

    expect(result).toBe("Aborted.");
    expect(mockHandlePrompt).not.toHaveBeenCalled();
    expect(mockAbort).not.toHaveBeenCalled();
  });

  it("is case-insensitive and trims whitespace", async () => {
    const result = await enqueueMessage("  /STOP  ");

    expect(result).toBe("Aborted.");
    expect(mockHandlePrompt).not.toHaveBeenCalled();
  });

  it("calls agent.abort() and resolves cleanly when agent is processing", async () => {
    // Make handlePrompt hang until abort is called, then throw AbortError.
    mockHandlePrompt.mockImplementationOnce(
      () => new Promise<string>((_, reject) => {
        mockAbort.mockImplementationOnce(() => {
          reject(new AbortError());
        });
      }),
    );

    const promptPromise = enqueueMessage("hello");
    // Yield to let processQueue start and call handlePrompt.
    await new Promise((resolve) => setTimeout(resolve, 0));

    const stopResult = await enqueueMessage("/stop");
    expect(stopResult).toBe("Aborted.");
    expect(mockAbort).toHaveBeenCalledOnce();

    const promptResult = await promptPromise;
    expect(promptResult).toBe("Aborted.");
    expect(mockHandlePrompt).toHaveBeenCalledOnce();
  });

  it("aborts the running turn for the owner's /stop from a direct chat on a channel", async () => {
    mockIsOwnerIdentity.mockReturnValue(true);
    mockHandlePrompt.mockImplementationOnce(
      () => new Promise<string>((_, reject) => {
        mockAbort.mockImplementationOnce(() => {
          reject(new AbortError());
        });
      }),
    );

    const promptPromise = enqueueMessage("hello");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const stopResult = await enqueueMessage("/stop", "telegram", "+1111111111");
    expect(stopResult).toBe("Aborted.");
    expect(mockAbort).toHaveBeenCalledOnce();

    const promptResult = await promptPromise;
    expect(promptResult).toBe("Aborted.");
    expect(mockHandlePrompt).toHaveBeenCalledOnce();
  });

  it("does not abort for a non-owner direct sender's /stop and queues it as text", async () => {
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 1,
      isOwner: false,
      mentionsOnly: false,
      displayName: "Alice",
    });
    mockHandlePrompt.mockImplementationOnce(
      () => new Promise<string>((resolve) => {
        setTimeout(() => resolve("done"), 10);
      }),
    );

    const promptPromise = enqueueMessage("hello", "signal", "+9876543210");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const stopPromise = enqueueMessage("/stop", "signal", "+9876543210");
    expect(mockAbort).not.toHaveBeenCalled();

    await promptPromise;
    expect(await stopPromise).toBe("");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(2);
    expect(mockHandlePrompt.mock.calls[1][2]).toBe("/stop");
  });

  it("does not abort for a non-owner group participant's /stop and queues it as text", async () => {
    const participant = { id: "99", name: "Alice" };
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 1,
      isOwner: false,
      mentionsOnly: false,
      displayName: "Alice",
    });
    mockHandlePrompt.mockImplementationOnce(
      () => new Promise<string>((resolve) => {
        setTimeout(() => resolve("done"), 10);
      }),
    );

    const promptPromise = enqueueMessage("hello", "signal", "group.abc123", undefined, undefined, participant);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const stopPromise = enqueueMessage("/stop", "signal", "group.abc123", undefined, undefined, participant);
    expect(mockAbort).not.toHaveBeenCalled();

    await promptPromise;
    expect(await stopPromise).toBe("");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(2);
    expect(mockHandlePrompt.mock.calls[1][2]).toBe("/stop");
  });

  it("aborts the running turn when the owner sends /stop as a group participant", async () => {
    mockIsOwnerIdentity.mockImplementation(
      (_source: string, identifier: string) => identifier === "+1111111111" || identifier === "42",
    );
    mockHandlePrompt.mockImplementationOnce(
      () => new Promise<string>((_, reject) => {
        mockAbort.mockImplementationOnce(() => {
          reject(new AbortError());
        });
      }),
    );

    const promptPromise = enqueueMessage("hello", "signal", "+1111111111");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const stopResult = await enqueueMessage(
      "/stop",
      "signal",
      "group.abc123",
      undefined,
      undefined,
      { id: "42", name: "Owner" },
    );
    expect(stopResult).toBe("Aborted.");
    expect(mockAbort).toHaveBeenCalledOnce();

    await promptPromise;
  });
});

describe("steering", () => {
  it("steers the running agent when the owner sends a message on an interactive source while processing an owner conversation", async () => {
    mockIsOwnerIdentity.mockReturnValue(true);
    runTurn("done", 1);

    // The first message must be from the owner so the current entry is an owner conversation.
    const promptPromise = enqueueMessage("first message", "signal", "+1234567890");
    // Yield to let processQueue start and call handlePrompt.
    await new Promise((resolve) => setTimeout(resolve, 0));

    const steerResult = await enqueueMessage("steer me", "signal", "+1234567890");
    expect(steerResult).toBe("Message received, steering the current request.");
    expect(mockSteer).toHaveBeenCalledOnce();
    expect(mockFormatUserMessage).toHaveBeenCalledWith("steer me", "signal", "owner");
    // The original prompt should still complete normally.
    await promptPromise;
    expect(mockHandlePrompt).toHaveBeenCalledOnce();
  });

  // The owner who answers a notification quotes it, and the quote holds the link
  // with the secret of the request. The steering path formats the text itself and
  // the queue path hands it to handlePrompt later, so both must get the redacted text.
  it("takes the secret of an approval link out of a quoted notification, on the steering path and on the queue path", async () => {
    mockIsOwnerIdentity.mockReturnValue(true);
    const secret = "zKa9fLm2Qp";
    const quoted = `[In reply to Stavrobot: "Approval needed\ncommand: rm -rf data\n\nApprove: https://robot.example/approvals#${secret}"]\nGo ahead.`;
    const redacted = `[In reply to Stavrobot: "Approval needed\ncommand: rm -rf data\n\nApprove: https://robot.example/approvals#[removed]"]\nGo ahead.`;
    runTurn("done", 1);
    const promptPromise = enqueueMessage("first message", "signal", "+1234567890");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const steerResult = await enqueueMessage(quoted, "signal", "+1234567890");
    expect(steerResult).toBe("Message received, steering the current request.");
    expect(mockSteer.mock.calls[0][0].content[0].text).toBe(`[signal] ${redacted}`);
    await promptPromise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    mockHandlePrompt.mockClear();

    // With no turn running, the same answer takes the queue path, which hands the text to handlePrompt.
    await enqueueMessage(quoted, "signal", "+1234567890");
    expect(mockSteer).toHaveBeenCalledOnce();
    expect(mockHandlePrompt.mock.calls[0][2]).toBe(redacted);
  });

  it("steers the running agent when the owner sends a CLI message (no source) while processing", async () => {
    runTurn("done", 1);

    // CLI message: no source, no sender — always treated as owner.
    const promptPromise = enqueueMessage("first message");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const steerResult = await enqueueMessage("steer me");
    expect(steerResult).toBe("Message received, steering the current request.");
    expect(mockSteer).toHaveBeenCalledOnce();
    expect(mockFormatUserMessage).toHaveBeenCalledWith("steer me", undefined, "owner");

    await promptPromise;
  });

  it("does not steer when the message is undefined (attachment-only)", async () => {
    mockIsOwnerIdentity.mockReturnValue(true);
    runTurn("done", 0);

    const promptPromise = enqueueMessage("first message", "signal", "+1234567890");
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Attachment-only message: message is undefined.
    const attachment = { storedPath: "/tmp/stavrobot-temp/upload-abc.jpg", originalFilename: "photo.jpg", mimeType: "image/jpeg", size: 1024 };
    await enqueueMessage(undefined, "signal", "+1234567890", [attachment]);
    expect(mockSteer).not.toHaveBeenCalled();

    await promptPromise;
  });

  it("queues an owner message with attachments instead of steering it", async () => {
    mockIsOwnerIdentity.mockReturnValue(true);
    // The first turn hangs until the test releases it, so the attachment message is
    // guaranteed to arrive while that turn is still running.
    let releaseFirstTurn: () => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          agentState.isStreaming = true;
          releaseFirstTurn = () => {
            agentState.isStreaming = false;
            resolve("first done");
          };
        }),
    );
    mockHandlePrompt.mockResolvedValue("attachment done");

    const attachment = { storedPath: "/tmp/stavrobot-temp/upload-abc.jpg", originalFilename: "photo.jpg", mimeType: "image/jpeg", size: 1024 };
    const firstTurn = enqueueMessage("first message", "signal", "+1234567890");
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());

    // Text, owner sender, interactive source, owner turn running: everything steering needs.
    const attachmentTurn = enqueueMessage("look at this", "signal", "+1234567890", [attachment]);

    // Release in a finally so a failing assertion doesn't leave the turn hanging
    // and the queue stuck for every later test.
    try {
      expect(mockSteer).not.toHaveBeenCalled();
      expect(mockHandlePrompt).toHaveBeenCalledOnce();
    } finally {
      releaseFirstTurn();
    }
    expect(await firstTurn).toBe("first done");
    expect(await attachmentTurn).toBe("attachment done");

    // The attachment message ran as its own turn and kept its attachment.
    expect(mockHandlePrompt).toHaveBeenCalledTimes(2);
    expect(mockHandlePrompt.mock.calls[1][2]).toBe("look at this");
    expect(mockHandlePrompt.mock.calls[1][6]).toEqual([attachment]);
  });

  it("does not steer when the sender is not the owner on an interactive source", async () => {
    // mockIsOwnerIdentity returns false by default from beforeEach.
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 1,
      isOwner: false,
      mentionsOnly: false,
      displayName: "Alice",
    });
    runTurn("done", 0);

    const promptPromise = enqueueMessage("first message");
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Non-owner message on an interactive source should queue, not steer.
    const secondPromise = enqueueMessage("hi from alice", "signal", "+9876543210");
    expect(mockSteer).not.toHaveBeenCalled();

    await promptPromise;
    await secondPromise;
  });

  it("does not steer when the agent is not processing", async () => {
    mockIsOwnerIdentity.mockReturnValue(true);

    // No active processing — message should be queued normally.
    await enqueueMessage("hello", "signal", "+1234567890");
    expect(mockSteer).not.toHaveBeenCalled();
    expect(mockHandlePrompt).toHaveBeenCalledOnce();
  });

  it("does not steer when the current entry is a non-owner conversation (subagent)", async () => {
    // isOwnerIdentity returns true only for the owner's number, not Alice's.
    mockIsOwnerIdentity.mockImplementation(
      (_source: string, sender: string) => sender === "+1111111111",
    );
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 2,
      isOwner: false,
      mentionsOnly: false,
      displayName: "Alice",
    });
    runTurn("done", 0);

    // Alice's message starts processing — not the owner's conversation.
    const promptPromise = enqueueMessage("hello from alice", "signal", "+9876543210");
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Owner sends a message while Alice's conversation is processing.
    // isInteractiveOwnerMessage returns true (owner on interactive source),
    // but isCurrentEntryOwnerConversation returns false (Alice's entry).
    const ownerMessage = enqueueMessage("owner message", "telegram", "+1111111111");
    expect(mockSteer).not.toHaveBeenCalled();

    await promptPromise;
    await ownerMessage;
  });

  it("queues rather than steers a group message whose participant is an owner, and records it when not allowlisted", async () => {
    // The owner is recognised both by their own number and by the participant id.
    mockIsOwnerIdentity.mockImplementation(
      (_source: string, sender: string) => sender === "+1111111111" || sender === "42",
    );
    runTurn("done", 0);

    // The first message is from the owner, so the active turn is an owner conversation.
    const ownerTurn = enqueueMessage("owner message", "signal", "+1111111111");
    await new Promise((resolve) => setTimeout(resolve, 0));

    // A group is routed by its group ID, so an owner participant does not make it steer.
    const groupMessage = enqueueMessage(
      "group message",
      "signal",
      "group.abc123",
      undefined,
      undefined,
      { id: "42", name: "Owner" },
      "The Group",
    );

    expect(mockSteer).not.toHaveBeenCalled();

    await ownerTurn;
    const groupResult = await groupMessage;

    // isInAllowlist returns false by default, so the hard gate drops and records it.
    expect(groupResult).toBe("");
    expect(mockRecordRejectedSender).toHaveBeenCalledOnce();
    expect(mockRecordRejectedSender).toHaveBeenCalledWith("signal", "group.abc123", "The Group");
  });

  // Regression: `processing` stays true while no Pi run exists (here, during the
  // retry sleep), so a message steered then sat in Pi's steering queue and was
  // drained into the next prompt, which belonged to a subagent's conversation.
  it("does not steer an owner message into the retry sleep's next turn, and runs it as its own owner turn", async () => {
    mockIsOwnerIdentity.mockImplementation(
      (_source: string, sender: string) => sender === "+1111111111",
    );
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 2,
      isOwner: false,
      mentionsOnly: false,
      displayName: "Alice",
    });
    mockHandlePrompt
      .mockRejectedValueOnce(new Error("network timeout"))
      // The subagent's empty final text is not forwarded to the main agent, so
      // it does not add another turn to the list asserted below.
      .mockImplementation((...args: Parameters<typeof handlePrompt>) =>
        Promise.resolve((args[4] as RoutingResult).isMainAgent ? "done" : ""),
      );

    vi.useFakeTimers();
    const firstTurn = enqueueMessage("first message", "signal", "+1111111111");
    // Let routing run, handlePrompt fail, and the retry sleep start.
    await vi.advanceTimersByTimeAsync(0);

    expect(mockSteer).not.toHaveBeenCalled();
    const ownerMessage = enqueueMessage("owner message", "signal", "+1111111111");
    const subagentMessage = enqueueMessage("hello from alice", "signal", "+9876543210");

    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();

    // The owner message took the queue path, so it gets a normal answer of its own.
    expect(await ownerMessage).toBe("done");
    expect(await subagentMessage).toBe("");
    expect(await firstTurn).toBe("done");
    expect(mockSteer).not.toHaveBeenCalled();

    const prompts = mockHandlePrompt.mock.calls.map((call) => ({
      message: call[2],
      isMainAgent: (call[4] as RoutingResult).isMainAgent,
    }));
    // The owner message ran as its own owner turn, and the subagent never saw it.
    expect(prompts).toEqual([
      { message: "first message", isMainAgent: true },
      { message: "owner message", isMainAgent: true },
      { message: "hello from alice", isMainAgent: false },
      { message: "first message", isMainAgent: true },
    ]);
  });

  // /stop aborts the run without draining Pi's steering queue, so a message
  // steered just before the abort would otherwise leak into the next prompt.
  it("re-queues a steered message the finishing turn never received", async () => {
    mockIsOwnerIdentity.mockReturnValue(true);
    let endTurn: (error: Error) => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      () =>
        new Promise<string>((_resolve, reject) => {
          agentState.isStreaming = true;
          endTurn = (error) => {
            agentState.isStreaming = false;
            reject(error);
          };
        }),
    );

    const firstTurn = enqueueMessage("first message", "signal", "+1234567890");
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());

    const steeringResult = await enqueueMessage("steer me", "signal", "+1234567890");
    expect(steeringResult).toBe("Message received, steering the current request.");
    expect(mockSteer).toHaveBeenCalledOnce();

    // The run ends before Pi ever drains the steering queue.
    endTurn(new AbortError());

    expect(await firstTurn).toBe("Aborted.");
    expect(mockClearSteeringQueue).toHaveBeenCalled();

    // The undelivered message is taken back out of Pi and runs as its own owner turn.
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledTimes(2));
    const requeuedCall = mockHandlePrompt.mock.calls[1];
    expect(requeuedCall[2]).toBe("steer me");
    expect(requeuedCall[5]).toBe("signal");
    expect((requeuedCall[4] as RoutingResult).isMainAgent).toBe(true);
    expect(requeuedCall[7]).toBeUndefined();
  });
});

describe("OpenAI API steering", () => {
  it("delays the acknowledgement of an opted-in correction until Pi delivers it", async () => {
    let poll: () => number = () => 0;
    let finishTurn: () => void = () => undefined;
    let steeringModeDuringTurn: string | undefined;
    mockHandlePrompt.mockImplementationOnce(
      (...args: Parameters<typeof handlePrompt>) =>
        new Promise<string>((resolve) => {
          agentState.isStreaming = true;
          steeringModeDuringTurn = (stubAgent as unknown as { steeringMode: string }).steeringMode;
          poll = () => pollSteeringQueue(args);
          finishTurn = () => {
            agentState.isStreaming = false;
            resolve("first done");
          };
        }),
    );
    const firstHandle = makeClientHandle("chatcmpl-A");
    const firstTurn = enqueueMessage("first message", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstHandle.handle);
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());
    expect(steeringModeDuringTurn).toBe("all");

    const correctionHandle = makeClientHandle("chatcmpl-B");
    const correction = enqueueMessage("correction", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, correctionHandle.handle);
    let settled = false;
    void correction.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(mockSteer).toHaveBeenCalledOnce();
    expect(mockFormatUserMessage).toHaveBeenCalledWith("correction", "openai-api", "glasses");
    expect(mockSteer.mock.calls[0][0].content[0].text).toBe("[openai-api] correction");
    expect(steeringQueue).toHaveLength(1);

    expect(poll()).toBe(1);
    expect(await correction).toBe("Message received, steering the current request.");
    expect(correctionHandle.onSteered).toHaveBeenCalledWith("chatcmpl-A");
    expect(firstHandle.onSteeringApplied).toHaveBeenCalledWith("chatcmpl-B");
    expect(correctionHandle.onStopped).not.toHaveBeenCalled();
    finishTurn();
    expect(await firstTurn).toBe("first done");
    expect(mockHandlePrompt).toHaveBeenCalledOnce();
  });

  it("keeps steeringMode one-at-a-time for a non-opted-in turn", async () => {
    let steeringModeDuringTurn: string | undefined;
    mockHandlePrompt.mockImplementationOnce(async () => {
      steeringModeDuringTurn = (stubAgent as unknown as { steeringMode: string }).steeringMode;
      return "done";
    });

    await enqueueMessage("hello", "openai-api", "glasses");

    expect(steeringModeDuringTurn).toBe("one-at-a-time");
  });

  it("delivers two corrections in one poll with one marker per correction", async () => {
    let poll: () => number = () => 0;
    let endTurn: () => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      (...args: Parameters<typeof handlePrompt>) =>
        new Promise<string>((resolve) => {
          agentState.isStreaming = true;
          poll = () => pollSteeringQueue(args);
          endTurn = () => {
            agentState.isStreaming = false;
            resolve("first done");
          };
        }),
    );
    const firstHandle = makeClientHandle("chatcmpl-A");
    const firstTurn = enqueueMessage("first", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstHandle.handle);
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());
    const firstCorrectionHandle = makeClientHandle("chatcmpl-B1");
    const secondCorrectionHandle = makeClientHandle("chatcmpl-B2");
    const firstCorrection = enqueueMessage("one", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstCorrectionHandle.handle);
    const secondCorrection = enqueueMessage("two", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, secondCorrectionHandle.handle);
    expect(mockSteer).toHaveBeenCalledTimes(2);
    expect(steeringQueue).toHaveLength(2);
    expect(firstHandle.onSteeringApplied).not.toHaveBeenCalled();

    expect(poll()).toBe(2);
    expect(steeringQueue).toHaveLength(0);
    expect(await firstCorrection).toBe("Message received, steering the current request.");
    expect(await secondCorrection).toBe("Message received, steering the current request.");
    expect(firstHandle.onSteeringApplied.mock.calls).toEqual([["chatcmpl-B1"], ["chatcmpl-B2"]]);
    expect(firstCorrectionHandle.onSteered).toHaveBeenCalledWith("chatcmpl-A");
    expect(secondCorrectionHandle.onSteered).toHaveBeenCalledWith("chatcmpl-A");
    endTurn();
    expect(await firstTurn).toBe("first done");
  });

  it("does not steer an opted-in correction from another device", async () => {
    let endTurn: () => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          agentState.isStreaming = true;
          endTurn = () => {
            agentState.isStreaming = false;
            resolve("first done");
          };
        }),
    );
    mockHandlePrompt.mockResolvedValueOnce("watch reply");
    const firstHandle = makeClientHandle("chatcmpl-A");
    const firstTurn = enqueueMessage("first", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstHandle.handle);
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());
    const otherDeviceHandle = makeClientHandle("chatcmpl-W");
    const otherDeviceTurn = enqueueMessage("watch correction", "openai-api", "watch", undefined, undefined, undefined, undefined, undefined, undefined, undefined, otherDeviceHandle.handle);
    expect(mockSteer).not.toHaveBeenCalled();

    endTurn();
    expect(await otherDeviceTurn).toBe("watch reply");
    expect(await firstTurn).toBe("first done");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(2);
    expect(mockHandlePrompt.mock.calls[1][2]).toBe("watch correction");
  });

  it("does not steer a non-opted-in request into an opted-in turn", async () => {
    let endTurn: () => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          agentState.isStreaming = true;
          endTurn = () => {
            agentState.isStreaming = false;
            resolve("first done");
          };
        }),
    );
    mockHandlePrompt.mockResolvedValueOnce("plain reply");
    const firstHandle = makeClientHandle("chatcmpl-A");
    const firstTurn = enqueueMessage("first", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstHandle.handle);
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());
    const plainTurn = enqueueMessage("plain correction", "openai-api", "glasses");
    expect(mockSteer).not.toHaveBeenCalled();

    endTurn();
    expect(await plainTurn).toBe("plain reply");
    expect(await firstTurn).toBe("first done");
  });

  it("does not steer an owner channel message into an opted-in turn", async () => {
    mockIsOwnerIdentity.mockImplementation((service) => service === "signal");
    let endTurn: () => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          agentState.isStreaming = true;
          endTurn = () => {
            agentState.isStreaming = false;
            resolve("first done");
          };
        }),
    );
    mockHandlePrompt.mockResolvedValueOnce("owner reply");
    const firstHandle = makeClientHandle("chatcmpl-A");
    const firstTurn = enqueueMessage("first", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstHandle.handle);
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());
    const ownerTurn = enqueueMessage("owner message", "signal", "+1234567890");
    expect(mockSteer).not.toHaveBeenCalled();

    endTurn();
    expect(await ownerTurn).toBe("owner reply");
    expect(await firstTurn).toBe("first done");
  });

  it("does not steer an opted-in request into an owner turn", async () => {
    mockIsOwnerIdentity.mockImplementation((service) => service === "signal");
    let endTurn: () => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          agentState.isStreaming = true;
          endTurn = () => {
            agentState.isStreaming = false;
            resolve("owner done");
          };
        }),
    );
    mockHandlePrompt.mockResolvedValueOnce("queued reply");
    const ownerTurn = enqueueMessage("owner first", "signal", "+1234567890");
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());
    const correctionHandle = makeClientHandle("chatcmpl-B");
    const correctionTurn = enqueueMessage("client correction", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, correctionHandle.handle);
    expect(mockSteer).not.toHaveBeenCalled();

    endTurn();
    expect(await correctionTurn).toBe("queued reply");
    expect(await ownerTurn).toBe("owner done");
  });

  it("re-queues a late opted-in correction with its own reply and callbacks", async () => {
    let endFirst: () => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          agentState.isStreaming = true;
          endFirst = () => {
            agentState.isStreaming = false;
            resolve("first done");
          };
        }),
    );
    const firstHandle = makeClientHandle("chatcmpl-A");
    const firstTurn = enqueueMessage("first", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstHandle.handle);
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());
    const correctionHandle = makeClientHandle("chatcmpl-B");
    const onTextDelta = vi.fn();
    let secondSteeringMode: string | undefined;
    mockHandlePrompt.mockImplementationOnce(async () => {
      secondSteeringMode = (stubAgent as unknown as { steeringMode: string }).steeringMode;
      return "late reply";
    });
    const correction = enqueueMessage("correction", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, onTextDelta, correctionHandle.handle);
    let settled = false;
    void correction.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(mockSteer).toHaveBeenCalledOnce();

    endFirst();
    expect(await firstTurn).toBe("first done");
    expect(await correction).toBe("late reply");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(2);
    expect(mockHandlePrompt.mock.calls[1][2]).toBe("correction");
    expect(mockHandlePrompt.mock.calls[1][5]).toBe("openai-api");
    expect(mockHandlePrompt.mock.calls[1][12]).toBe(onTextDelta);
    expect(secondSteeringMode).toBe("all");
    expect(correctionHandle.onSteered).not.toHaveBeenCalled();
    expect(correctionHandle.onStopped).not.toHaveBeenCalled();
  });

  it("re-queues a pending correction as its own turn when the running turn is aborted", async () => {
    let endFirst: (error: Error) => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      () =>
        new Promise<string>((_resolve, reject) => {
          agentState.isStreaming = true;
          endFirst = (error) => {
            agentState.isStreaming = false;
            reject(error);
          };
        }),
    );
    mockHandlePrompt.mockResolvedValueOnce("correction reply");
    const firstHandle = makeClientHandle("chatcmpl-A");
    const firstTurn = enqueueMessage("first", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstHandle.handle);
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());
    const correctionHandle = makeClientHandle("chatcmpl-B");
    const correction = enqueueMessage("correction", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, correctionHandle.handle);

    endFirst(new AbortError());
    expect(await firstTurn).toBe("Aborted.");
    expect(await correction).toBe("correction reply");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(2);
    expect(mockHandlePrompt.mock.calls[1][2]).toBe("correction");
    expect(correctionHandle.onSteered).not.toHaveBeenCalled();
  });

  it("re-queues a pending correction and runs it before the failed turn's retry", async () => {
    vi.useFakeTimers();
    try {
      let rejectFirst: (error: Error) => void = () => undefined;
      mockHandlePrompt.mockImplementationOnce(
        () =>
          new Promise<string>((_resolve, reject) => {
            agentState.isStreaming = true;
            rejectFirst = (error) => {
              agentState.isStreaming = false;
              reject(error);
            };
          }),
      );
      const firstHandle = makeClientHandle("chatcmpl-A");
      const firstTurn = enqueueMessage("first", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstHandle.handle);
      await vi.advanceTimersByTimeAsync(0);
      expect(mockHandlePrompt).toHaveBeenCalledOnce();
      const correctionHandle = makeClientHandle("chatcmpl-B");
      const correction = enqueueMessage("correction", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, correctionHandle.handle);
      mockHandlePrompt.mockResolvedValueOnce("correction reply").mockResolvedValueOnce("retry reply");

      rejectFirst(new Error("network timeout"));
      await vi.advanceTimersByTimeAsync(0);
      expect((stubAgent as unknown as { steeringMode: string }).steeringMode).toBe("one-at-a-time");
      expect(steeringQueue).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(30_000);
      vi.useRealTimers();
      expect(await correction).toBe("correction reply");
      expect(await firstTurn).toBe("retry reply");
      expect(correctionHandle.onSteered).not.toHaveBeenCalled();
      expect(mockHandlePrompt.mock.calls.map((call) => call[2])).toEqual(["first", "correction", "first"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("queues a correction normally when the running opted-in stream has closed", async () => {
    let endFirst: () => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          agentState.isStreaming = true;
          endFirst = () => {
            agentState.isStreaming = false;
            resolve("first done");
          };
        }),
    );
    mockHandlePrompt.mockResolvedValueOnce("queued reply");
    const firstHandle = makeClientHandle("chatcmpl-A");
    const firstTurn = enqueueMessage("first", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstHandle.handle);
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());
    firstHandle.connectionOpen.value = false;
    const correctionHandle = makeClientHandle("chatcmpl-B");
    const correction = enqueueMessage("correction", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, correctionHandle.handle);
    expect(mockSteer).not.toHaveBeenCalled();

    endFirst();
    expect(await correction).toBe("queued reply");
    expect(await firstTurn).toBe("first done");
  });

});

describe("OpenAI API scoped stop", () => {
  it("stops the opted-in stream after one delivery and drops only the pending correction", async () => {
    let poll: () => number = () => 0;
    let endFirst: (error: Error) => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      (...args: Parameters<typeof handlePrompt>) =>
        new Promise<string>((_resolve, reject) => {
          agentState.isStreaming = true;
          poll = () => pollSteeringQueue(args);
          endFirst = (error) => {
            agentState.isStreaming = false;
            reject(error);
          };
        }),
    );
    const firstHandle = makeClientHandle("chatcmpl-A");
    const firstTurn = enqueueMessage("first", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstHandle.handle);
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());

    const deliveredHandle = makeClientHandle("chatcmpl-B1");
    const deliveredCorrection = enqueueMessage("one", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, deliveredHandle.handle);
    expect(steeringQueue).toHaveLength(1);
    expect(poll()).toBe(1);
    expect(await deliveredCorrection).toBe("Message received, steering the current request.");
    expect(deliveredHandle.onSteered).toHaveBeenCalledWith("chatcmpl-A");
    expect(firstHandle.onSteeringApplied).toHaveBeenCalledWith("chatcmpl-B1");

    const pendingHandle = makeClientHandle("chatcmpl-B2");
    const pendingCorrection = enqueueMessage("two", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, pendingHandle.handle);
    expect(steeringQueue).toHaveLength(1);

    expect(stopClientRequest("chatcmpl-A", "glasses")).toBe("stopped");
    expect(mockAbort).toHaveBeenCalledOnce();
    expect(mockClearSteeringQueue).toHaveBeenCalled();
    expect(firstHandle.onStopped).toHaveBeenCalledOnce();
    expect(deliveredHandle.onStopped).not.toHaveBeenCalled();
    expect(pendingHandle.onStopped).toHaveBeenCalledOnce();
    expect(steeringQueue).toHaveLength(0);
    expect(await pendingCorrection).toBe("Aborted.");

    endFirst(new AbortError());
    expect(await firstTurn).toBe("Aborted.");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockHandlePrompt).toHaveBeenCalledOnce();
    expect(deliveredHandle.onSteered).toHaveBeenCalledOnce();
    expect(pendingHandle.onSteered).not.toHaveBeenCalled();
  });

  it("ignores a stop for the wrong stream, another device, a closed stream, or a non-streaming turn", async () => {
    let endFirst: (error: Error) => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      () =>
        new Promise<string>((_resolve, reject) => {
          agentState.isStreaming = true;
          endFirst = (error) => {
            agentState.isStreaming = false;
            reject(error);
          };
        }),
    );
    const firstHandle = makeClientHandle("chatcmpl-A");
    const firstTurn = enqueueMessage("first", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstHandle.handle);
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());

    expect(stopClientRequest("chatcmpl-other", "glasses")).toBe("stop_ignored");
    expect(stopClientRequest("chatcmpl-A", "watch")).toBe("stop_ignored");
    firstHandle.connectionOpen.value = false;
    expect(stopClientRequest("chatcmpl-A", "glasses")).toBe("stop_ignored");
    firstHandle.connectionOpen.value = true;
    agentState.isStreaming = false;
    expect(stopClientRequest("chatcmpl-A", "glasses")).toBe("stop_ignored");
    agentState.isStreaming = true;
    expect(mockAbort).not.toHaveBeenCalled();
    expect(firstHandle.onStopped).not.toHaveBeenCalled();

    endFirst(new AbortError());
    await firstTurn;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stopClientRequest("chatcmpl-A", "glasses")).toBe("stop_ignored");
    expect(mockAbort).not.toHaveBeenCalled();
  });

  it("ignores a stop request against an owner turn", async () => {
    mockIsOwnerIdentity.mockImplementation((service) => service === "signal");
    let endTurn: () => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          agentState.isStreaming = true;
          endTurn = () => {
            agentState.isStreaming = false;
            resolve("owner done");
          };
        }),
    );
    const ownerTurn = enqueueMessage("owner first", "signal", "+1234567890");
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());

    expect(stopClientRequest("chatcmpl-A", "glasses")).toBe("stop_ignored");
    expect(mockAbort).not.toHaveBeenCalled();

    endTurn();
    await ownerTurn;
  });

  it("does not retry a stopped stream after an error", async () => {
    vi.useFakeTimers();
    try {
      let rejectFirst: (error: Error) => void = () => undefined;
      mockHandlePrompt.mockImplementationOnce(
        () =>
          new Promise<string>((_resolve, reject) => {
            agentState.isStreaming = true;
            rejectFirst = (error) => {
              agentState.isStreaming = false;
              reject(error);
            };
          }),
      );
      const firstHandle = makeClientHandle("chatcmpl-A");
      const firstTurn = enqueueMessage("first", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstHandle.handle);
      await vi.advanceTimersByTimeAsync(0);
      expect(mockHandlePrompt).toHaveBeenCalledOnce();
      expect(stopClientRequest("chatcmpl-A", "glasses")).toBe("stopped");

      rejectFirst(new Error("network timeout"));
      await vi.advanceTimersByTimeAsync(30_000);
      vi.useRealTimers();
      expect(await firstTurn).toBe("Aborted.");
      expect(mockHandlePrompt).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("queues a new correction instead of steering into a cancelled entry", async () => {
    let endFirst: (error: Error) => void = () => undefined;
    mockHandlePrompt.mockImplementationOnce(
      () =>
        new Promise<string>((_resolve, reject) => {
          agentState.isStreaming = true;
          endFirst = (error) => {
            agentState.isStreaming = false;
            reject(error);
          };
        }),
    );
    mockHandlePrompt.mockResolvedValueOnce("queued reply");
    const firstHandle = makeClientHandle("chatcmpl-A");
    const firstTurn = enqueueMessage("first", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, firstHandle.handle);
    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledOnce());
    expect(stopClientRequest("chatcmpl-A", "glasses")).toBe("stopped");
    const newHandle = makeClientHandle("chatcmpl-C");
    const newTurn = enqueueMessage("new correction", "openai-api", "glasses", undefined, undefined, undefined, undefined, undefined, undefined, undefined, newHandle.handle);
    expect(mockSteer).not.toHaveBeenCalled();

    endFirst(new AbortError());
    expect(await firstTurn).toBe("Aborted.");
    expect(await newTurn).toBe("queued reply");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(2);
    expect(mockHandlePrompt.mock.calls[1][2]).toBe("new correction");
  });
});

describe("per-turn extra tools", () => {
  // The queue only passes the tools through to handlePrompt, so a stub is enough.
  const clientTool = {
    name: "client_tool",
    label: "Client tool",
    description: "A tool the caller supplied for this turn.",
    parameters: {},
    execute: async () => ({ content: [] }),
  } as unknown as AgentTool;

  it("queues a message with extra tools instead of steering it, and passes the tools to its turn", async () => {
    mockIsOwnerIdentity.mockReturnValue(true);
    runTurn("done", 0);

    const promptPromise = enqueueMessage("first message", "signal", "+1234567890");
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Owner, interactive source and a streaming turn: everything steering needs,
    // except that this message carries extra tools the steering path would drop.
    mockHandlePrompt.mockResolvedValueOnce("second done");
    const toolTurn = enqueueMessage("use your tools", "signal", "+1234567890", undefined, undefined, undefined, undefined, undefined, [clientTool]);
    expect(mockSteer).not.toHaveBeenCalled();

    expect(await promptPromise).toBe("done");
    expect(await toolTurn).toBe("second done");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(2);
    expect(mockHandlePrompt.mock.calls[1][10]).toEqual([clientTool]);
  });

  it("passes the extra tools to the retried turn", async () => {
    mockHandlePrompt.mockRejectedValueOnce(new Error("network timeout")).mockResolvedValueOnce("done");

    vi.useFakeTimers();
    const resultPromise = enqueueMessage("hello", "openai-api", undefined, undefined, undefined, undefined, undefined, undefined, [clientTool]);
    await vi.runAllTimersAsync();
    vi.useRealTimers();

    expect(await resultPromise).toBe("done");
    expect(mockHandlePrompt).toHaveBeenCalledTimes(2);
    expect(mockHandlePrompt.mock.calls[1][10]).toEqual([clientTool]);
  });
});

describe("subagent final message forwarding", () => {
  it("forwards a subagent's trimmed final text to the main agent as an agent message", async () => {
    mockHandlePrompt.mockResolvedValueOnce("  Here is the result  ").mockResolvedValueOnce("ack");

    // An agent-to-agent message targeting agent 2 makes agent 2 the subagent.
    const result = await enqueueMessage("do the task", "agent", "1", undefined, 2);

    expect(result).toBe("  Here is the result  ");

    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledTimes(2));
    const forwardedCall = mockHandlePrompt.mock.calls[1];
    expect(forwardedCall[2]).toBe("Here is the result");
    expect(forwardedCall[5]).toBe("agent");
    const forwardedRouting = forwardedCall[4] as RoutingResult;
    expect(forwardedRouting.agentId).toBe(1);
    expect(forwardedRouting.isMainAgent).toBe(true);
    expect(forwardedRouting.senderAgentId).toBe(2);
  });

  it("forwards a subagent final text of '/stop' literally without aborting", async () => {
    mockHandlePrompt.mockResolvedValueOnce("/stop").mockResolvedValueOnce("ack");

    const result = await enqueueMessage("do the task", "agent", "1", undefined, 2);

    expect(result).toBe("/stop");
    expect(mockAbort).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledTimes(2));
    const forwardedCall = mockHandlePrompt.mock.calls[1];
    expect(forwardedCall[2]).toBe("/stop");
    expect(forwardedCall[5]).toBe("agent");
    expect((forwardedCall[4] as RoutingResult).agentId).toBe(1);
  });

  it("forwards the final text of a subagent reached via an interlocutor message", async () => {
    mockIsInAllowlist.mockReturnValue(true);
    mockResolveInterlocutor.mockResolvedValue({
      interlocutorId: 42,
      identityId: 10,
      agentId: 5,
      isOwner: false,
      mentionsOnly: false,
      displayName: "Alice",
    });
    mockHandlePrompt.mockResolvedValueOnce("reply for Alice").mockResolvedValueOnce("ack");

    await enqueueMessage("hi", "signal", "+9876543210");

    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledTimes(2));
    const forwardedCall = mockHandlePrompt.mock.calls[1];
    expect(forwardedCall[2]).toBe("reply for Alice");
    const forwardedRouting = forwardedCall[4] as RoutingResult;
    expect(forwardedRouting.agentId).toBe(1);
    expect(forwardedRouting.senderAgentId).toBe(5);
  });

  it.each(["", "   ", "\n\t  \n"])("does not forward an empty final text (%j)", async (finalText) => {
    mockHandlePrompt.mockResolvedValueOnce(finalText);

    const result = await enqueueMessage("do the task", "agent", "1", undefined, 2);

    expect(result).toBe(finalText);
    expect(mockHandlePrompt).toHaveBeenCalledOnce();
  });

  it.each([NOTHING_TO_REPORT, "nothing_to_report", "  Nothing_To_Report \n"])(
    "does not forward the NOTHING_TO_REPORT marker (%j)",
    async (finalText) => {
      mockHandlePrompt.mockResolvedValueOnce(finalText);

      const result = await enqueueMessage("do the task", "agent", "1", undefined, 2);

      expect(result).toBe(finalText);
      expect(mockHandlePrompt).toHaveBeenCalledOnce();
    },
  );

  it("never forwards main agent turns", async () => {
    mockHandlePrompt.mockResolvedValueOnce("a normal reply");

    const result = await enqueueMessage("hello");

    expect(result).toBe("a normal reply");
    expect(mockHandlePrompt).toHaveBeenCalledOnce();
  });

  it("does not forward a failed subagent turn", async () => {
    mockHandlePrompt.mockRejectedValueOnce(
      new Error('Agent error: "400 {"type":"error","error":{"type":"invalid_request_error","message":"orphaned tool_result"}}"'),
    );

    const result = await enqueueMessage("do the task", "agent", "1", undefined, 2);

    expect(result).toBe("Something went wrong: orphaned tool_result");
    expect(mockHandlePrompt).toHaveBeenCalledOnce();
  });

  it("forwards exactly once when a subagent turn succeeds after a retry", async () => {
    mockHandlePrompt
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockResolvedValueOnce("done")
      .mockResolvedValueOnce("ack");

    vi.useFakeTimers();
    const resultPromise = enqueueMessage("do the task", "agent", "1", undefined, 2);
    await vi.runAllTimersAsync();
    vi.useRealTimers();

    expect(await resultPromise).toBe("done");

    await vi.waitFor(() => expect(mockHandlePrompt).toHaveBeenCalledTimes(3));
    expect(mockHandlePrompt.mock.calls[2][2]).toBe("done");
  });
});
