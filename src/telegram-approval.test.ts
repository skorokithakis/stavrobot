import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { TelegramBotInfo } from "./telegram.js";
import type { TelegramConfig } from "./config.js";
import type { PendingApprovalRequest } from "./approvals.js";

// The queue is replaced so the test can show that a callback is never enqueued
// as a chat message, and the owner check so it does not need the real owner
// tables. The approvals module runs for real, because the grant it writes is
// what the security check is about.
const mocks = vi.hoisted(() => ({
  enqueueMessage: vi.fn(),
  isOwnerIdentity: vi.fn(),
}));

vi.mock("./queue.js", () => ({ enqueueMessage: mocks.enqueueMessage, initializeQueue: vi.fn() }));
vi.mock("./database.js", () => ({ isOwnerIdentity: mocks.isOwnerIdentity }));
vi.mock("./allowlist.js", () => ({ isInAllowlist: vi.fn().mockReturnValue(true), recordRejectedSender: vi.fn() }));
vi.mock("./uploads.js", () => ({ saveAttachment: vi.fn() }));

const OWNER_ID = 424242;
const CONFIG = { botToken: "TOKEN" } as TelegramConfig;
const BOT: TelegramBotInfo = { id: 999, username: "TestBot" };
const MESSAGE_TEXT = 'Approval needed\nAgent: main\ncommand: rm -rf <b>&amp;</b> data\n\nApprove: https://robot.example/approvals';

interface FetchCall {
  url: string;
  body: Record<string, unknown>;
}

interface FreshModules {
  approvals: typeof import("./approvals.js");
  telegram: typeof import("./telegram.js");
  notifier: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  fetchCalls: FetchCall[];
}

// Each test gets its own modules with their own grants file, so no pending
// request or grant leaks from one test to the next.
let directory: string;

async function loadFresh(): Promise<FreshModules> {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "telegram-approval-"));
  vi.stubEnv("APPROVALS_PATH", path.join(directory, "approvals.json"));
  const fetchCalls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      fetchCalls.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return { status: 200, ok: true, json: async () => ({ ok: true }) } as unknown as Response;
    }),
  );
  const approvals = await import("./approvals.js");
  const send = vi.fn().mockResolvedValue("ok");
  approvals.registerApprovalMessageSender(send);
  const notifier = vi.fn().mockResolvedValue("telegram");
  approvals.registerApprovalNotifier(notifier);
  const telegram = await import("./telegram.js");
  return { approvals, telegram, notifier, send, fetchCalls };
}

// Puts one request in the pending list, the way a tool call does, and returns it.
async function pendingRequest(modules: FreshModules): Promise<PendingApprovalRequest> {
  await modules.approvals.checkApproval({
    agentId: 1,
    origin: { kind: "agent" },
    plugin: "myplugin",
    tool: "shell",
    approval: { parameter: "command" },
    declaredParameters: ["command"],
    declaresFileParameter: false,
    parameters: { command: "rm -rf <b>&amp;</b> data" },
  });
  return modules.notifier.mock.calls[0][0] as PendingApprovalRequest;
}

interface Tap {
  fromId?: number;
  chat?: { id: number; type: string };
  data?: unknown;
  // Whole replacements for "from" and "message", for a callback that is not shaped as Telegram sends one.
  from?: unknown;
  message?: unknown;
}

// An update for a tap on a button of the approval message, by the owner in the
// owner's private chat unless a test says otherwise.
function tap(requestId: string, overrides: Tap = {}): unknown {
  return {
    update_id: 5,
    callback_query: {
      id: "query-1",
      from: "from" in overrides ? overrides.from : { id: overrides.fromId ?? OWNER_ID },
      message: "message" in overrides
        ? overrides.message
        : { chat: overrides.chat ?? { id: OWNER_ID, type: "private" }, message_id: 77, text: MESSAGE_TEXT },
      data: overrides.data ?? `${requestId}:hour`,
    },
  };
}

function telegramCalls(modules: FreshModules, method: string): Record<string, unknown>[] {
  return modules.fetchCalls.filter((call) => call.url.endsWith(`/${method}`)).map((call) => call.body);
}

beforeEach(() => {
  mocks.isOwnerIdentity.mockImplementation((service: string, identifier: string) => service === "telegram" && identifier === String(OWNER_ID));
  mocks.enqueueMessage.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("Telegram approval buttons", () => {
  it.each([
    { description: "another user taps, in the owner's private chat", overrides: { fromId: 7 } },
    { description: "the owner taps in a group chat", overrides: { chat: { id: -100123, type: "supergroup" } } },
    { description: "another user taps in their own private chat", overrides: { fromId: 7, chat: { id: 7, type: "private" } } },
    { description: "the data names a duration that does not exist", overrides: { data: "ignored:forever" } },
    { description: "the data is not a string", overrides: { data: { requestId: "ignored", duration: "hour" } } },
  ])("creates no grant and reaches neither the agent nor the queue when $description", async ({ overrides }) => {
    const modules = await loadFresh();
    const request = await pendingRequest(modules);

    await modules.telegram.handleTelegramUpdate(tap(request.id, overrides), CONFIG, BOT);
    await vi.waitFor(() => expect(telegramCalls(modules, "answerCallbackQuery")).toHaveLength(1));

    expect(modules.approvals.listApprovalGrants()).toEqual([]);
    expect(modules.approvals.listPendingApprovalRequests().map((pending) => pending.id)).toEqual([request.id]);
    expect(modules.send).not.toHaveBeenCalled();
    expect(mocks.enqueueMessage).not.toHaveBeenCalled();
    // The callback is answered, and nothing about the message is changed.
    expect(modules.fetchCalls).toHaveLength(1);
  });

  // Telegram documents "from" and "message" as always present on a callback
  // query. Reading them without checking threw out of the handler, and the
  // poll loop then fetched the same update again instead of moving on.
  it.each([
    { description: "from is null", overrides: { from: null } },
    { description: "from is missing", overrides: { from: undefined } },
    { description: "message is null", overrides: { message: null } },
    { description: "message is missing", overrides: { message: undefined } },
    { description: "message has no chat", overrides: { message: { message_id: 77, text: MESSAGE_TEXT } } },
    { description: "the chat of the message is null", overrides: { message: { chat: null, message_id: 77 } } },
    { description: "the chat of the message is a number", overrides: { message: { chat: 424242, message_id: 77 } } },
  ])("answers a callback and ignores it when $description", async ({ overrides }) => {
    const modules = await loadFresh();
    const request = await pendingRequest(modules);

    await expect(modules.telegram.handleTelegramUpdate(tap(request.id, overrides), CONFIG, BOT)).resolves.toBeUndefined();
    await vi.waitFor(() => expect(telegramCalls(modules, "answerCallbackQuery")).toHaveLength(1));

    expect(telegramCalls(modules, "answerCallbackQuery")).toEqual([{ callback_query_id: "query-1", text: "This button does not work. Use the link to the approvals page." }]);
    expect(modules.fetchCalls).toHaveLength(1);
    expect(modules.approvals.listApprovalGrants()).toEqual([]);
    expect(modules.approvals.listPendingApprovalRequests().map((pending) => pending.id)).toEqual([request.id]);
    expect(modules.send).not.toHaveBeenCalled();
    expect(mocks.enqueueMessage).not.toHaveBeenCalled();
  });

  it.each([
    { data: "once", label: "This time" },
    { data: "hour", label: "1 hour" },
    { data: "day", label: "1 day" },
    { data: "always", label: "Always" },
  ])(`creates a $data grant, tells only the agent, and replaces the buttons with the outcome when the owner taps $label`, async ({ data, label }) => {
    const modules = await loadFresh();
    const request = await pendingRequest(modules);

    await modules.telegram.handleTelegramUpdate(tap(request.id, { data: `${request.id}:${data}` }), CONFIG, BOT);
    await vi.waitFor(() => expect(telegramCalls(modules, "editMessageText")).toHaveLength(1));

    expect(modules.approvals.listPendingApprovalRequests()).toEqual([]);
    expect(modules.approvals.listApprovalGrants()).toMatchObject([
      { plugin: "myplugin", tool: "shell", parameter: "command", scope: "rm -rf <b>&amp;</b> data", duration: data },
    ]);
    expect(modules.send).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueMessage).not.toHaveBeenCalled();
    expect(telegramCalls(modules, "answerCallbackQuery")).toEqual([{ callback_query_id: "query-1", text: `Approved: ${label}.` }]);
    expect(telegramCalls(modules, "editMessageText")).toEqual([
      { chat_id: OWNER_ID, message_id: 77, text: `${MESSAGE_TEXT}\n\nApproved: ${label}.` },
    ]);
  });

  it("answers with the failure and keeps the request when approve() throws, so the poll loop moves on", async () => {
    const modules = await loadFresh();
    const request = await pendingRequest(modules);
    // A grants file that cannot be parsed makes approve() throw.
    fs.writeFileSync(process.env["APPROVALS_PATH"]!, "{");

    await expect(modules.telegram.handleTelegramUpdate(tap(request.id), CONFIG, BOT)).resolves.toBeUndefined();
    await vi.waitFor(() => expect(telegramCalls(modules, "answerCallbackQuery")).toHaveLength(1));

    const answers = telegramCalls(modules, "answerCallbackQuery");
    expect(answers).toHaveLength(1);
    expect(String(answers[0]["text"])).toMatch(/^Approval failed: .*not valid JSON/);
    expect((answers[0]["text"] as string).length).toBeLessThanOrEqual(200);
    // The buttons stay so the owner can tap again once the file is repaired.
    expect(modules.fetchCalls.filter((call) => call.url.includes("editMessage"))).toEqual([]);
    expect(modules.send).not.toHaveBeenCalled();
    expect(mocks.enqueueMessage).not.toHaveBeenCalled();
    expect(modules.approvals.listPendingApprovalRequests().map((pending) => pending.id)).toEqual([request.id]);
    fs.rmSync(process.env["APPROVALS_PATH"]!);
    expect(modules.approvals.listApprovalGrants()).toEqual([]);
  });

  it("removes the buttons and creates no grant when the request is unknown", async () => {
    const modules = await loadFresh();
    const request = await pendingRequest(modules);

    await modules.telegram.handleTelegramUpdate(tap("b".repeat(32)), CONFIG, BOT);
    await vi.waitFor(() => expect(telegramCalls(modules, "editMessageReplyMarkup")).toHaveLength(1));

    expect(modules.approvals.listApprovalGrants()).toEqual([]);
    expect(modules.approvals.listPendingApprovalRequests().map((pending) => pending.id)).toEqual([request.id]);
    expect(modules.send).not.toHaveBeenCalled();
    expect(mocks.enqueueMessage).not.toHaveBeenCalled();
    expect(telegramCalls(modules, "answerCallbackQuery")).toEqual([{ callback_query_id: "query-1", text: "This request is no longer pending." }]);
    expect(telegramCalls(modules, "editMessageReplyMarkup")).toEqual([{ chat_id: OWNER_ID, message_id: 77 }]);
  });
});
