import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { Config } from "./config.js";
import type { ChannelName } from "./channels.js";

// The transports that need a live connection are replaced. Telegram and Signal
// run for real against a stubbed fetch, because "the text is sent as it is" is a
// claim about the request body, not about which function was called.
const transports = vi.hoisted(() => ({
  isOwnerIdentity: vi.fn(),
  loadAgent: vi.fn(),
  sendWhatsappTextMessage: vi.fn(),
  getWhatsappSocket: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock("./database.js", () => ({ isOwnerIdentity: transports.isOwnerIdentity, loadAgent: transports.loadAgent }));
vi.mock("./whatsapp-api.js", () => ({ sendWhatsappTextMessage: transports.sendWhatsappTextMessage, getWhatsappSocket: transports.getWhatsappSocket }));
vi.mock("./email-api.js", () => ({ sendEmail: transports.sendEmail }));

interface FetchCall {
  url: string;
  body: Record<string, unknown>;
}

interface FreshModules {
  notifier: typeof import("./approval-notifier.js");
  ownerChannel: typeof import("./owner-channel.js");
  fetchCalls: FetchCall[];
}

// Each test gets its own modules, so the recorded owner channel never leaks from
// one test to the next. fetch answers every call with the last response given.
async function loadFresh(...responses: Array<{ status: number; body: string }>): Promise<FreshModules> {
  vi.resetModules();
  (await import("./internal-fetch.js")).initInternalFetch("test-password");
  const fetchCalls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init?: RequestInit) => {
      fetchCalls.push({ url: _url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      const last = responses[responses.length - 1];
      return Promise.resolve({ status: last.status, ok: last.status < 400, text: () => Promise.resolve(last.body), json: () => Promise.resolve(JSON.parse(last.body)) });
    }),
  );
  const notifier = await import("./approval-notifier.js");
  const ownerChannel = await import("./owner-channel.js");
  return { notifier, ownerChannel, fetchCalls };
}

const OK = { status: 200, body: '{"ok":true}' };
const ALL_CHANNELS: readonly ChannelName[] = ["telegram", "signal", "whatsapp", "email"];
const EMPTY_POOL = { query: vi.fn() } as unknown as pg.Pool;

// The owner's identity on a channel is "owner:<channel>", and the owner check
// accepts exactly those, so no test depends on the real owner tables.
function makeConfig(identities: readonly ChannelName[], transportsConfigured: readonly ChannelName[], emailSmtp = true): Config {
  const owner = Object.fromEntries(identities.map((channel) => [channel, `owner:${channel}`]));
  return {
    publicHostname: "https://robot.example",
    owner: { name: "Owner", ...owner },
    telegram: transportsConfigured.includes("telegram") ? { botToken: "TOKEN" } : undefined,
    signal: transportsConfigured.includes("signal") ? { account: "+15550000001" } : undefined,
    whatsapp: transportsConfigured.includes("whatsapp") ? {} : undefined,
    email: transportsConfigured.includes("email") ? { smtpHost: emailSmtp ? "smtp.example" : undefined, webhookSecret: "secret" } : undefined,
  } as unknown as Config;
}

// The secret of the request every notification in this file is about. It is
// Ten characters of the base58 alphabet, like the secrets the approvals module
// makes.
const SECRET = "zKa9fLm2Qp";
const LINK = `https://robot.example/approvals#${SECRET}`;

function notify(modules: FreshModules, config: Config, parameters: unknown = { host: "admin@203.0.113.10" }): Promise<ChannelName> {
  return modules.notifier.notifyOwnerOfApprovalRequest(
    { id: "a".repeat(32), secret: SECRET, plugin: "myplugin", tool: "shell", parameter: "command", scope: "ls", parameters, agentId: 7, origin: { kind: "agent" }, createdAt: 0 },
    config,
    EMPTY_POOL,
  );
}

beforeEach(() => {
  transports.isOwnerIdentity.mockImplementation((service: string, identifier: string) => identifier === `owner:${service}`);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("owner channel choice", () => {
  it("uses the channel of the owner's latest direct message", async () => {
    const modules = await loadFresh(OK);
    modules.ownerChannel.recordOwnerChannel("telegram", "owner:telegram");
    expect(modules.ownerChannel.chooseOwnerChannel(makeConfig(ALL_CHANNELS, ALL_CHANNELS))).toEqual({ channel: "telegram", recipient: "owner:telegram" });
    modules.ownerChannel.recordOwnerChannel("signal", "owner:signal");
    expect(modules.ownerChannel.chooseOwnerChannel(makeConfig(ALL_CHANNELS, ALL_CHANNELS))).toEqual({ channel: "signal", recipient: "owner:signal" });
  });

  it.each([
    { description: "a group message, whose sender is the group id", source: "telegram", sender: "-100123456" },
    { description: "a web chat or CLI message, which has no source", source: undefined, sender: undefined },
    { description: "another person's message", source: "signal", sender: "+15550000002" },
    { description: "a peer bot, which is never the owner even with a matching identity", source: "bot", sender: "owner:bot" },
    { description: "a message with a sender that is an owner identity on another channel", source: "signal", sender: "owner:telegram" },
  ])("keeps the recorded channel after $description", async ({ source, sender }) => {
    const modules = await loadFresh(OK);
    modules.ownerChannel.recordOwnerChannel("telegram", "owner:telegram");
    modules.ownerChannel.recordOwnerChannel(source, sender);
    expect(modules.ownerChannel.chooseOwnerChannel(makeConfig(ALL_CHANNELS, ALL_CHANNELS))).toEqual({ channel: "telegram", recipient: "owner:telegram" });
  });

  it.each([
    { description: "telegram and signal", transports: ["signal", "telegram"], expected: "telegram" },
    { description: "whatsapp and signal", transports: ["whatsapp", "signal"], expected: "signal" },
    { description: "email and whatsapp", transports: ["email", "whatsapp"], expected: "whatsapp" },
    { description: "email without an SMTP host and whatsapp", transports: ["email", "whatsapp"], emailSmtp: false, expected: "whatsapp" },
    { description: "no channel", transports: [], expected: null },
  ])("falls back to the first usable of telegram, signal, whatsapp, email after a restart with $description", async ({ transports: transportsConfigured, emailSmtp, expected }) => {
    const modules = await loadFresh(OK);
    const expectedChannel = expected === null ? null : { channel: expected, recipient: `owner:${expected}` };
    expect(modules.ownerChannel.chooseOwnerChannel(makeConfig(ALL_CHANNELS, transportsConfigured, emailSmtp))).toEqual(expectedChannel);
  });

  it.each([
    { description: "no owner identity on any configured channel", identities: [], transports: ALL_CHANNELS },
    { description: "no transport for any channel the owner has an identity on", identities: ALL_CHANNELS, transports: [] },
  ])("sends nothing and fails when there is $description", async ({ identities, transports: transportsConfigured }) => {
    const modules = await loadFresh(OK);
    await expect(notify(modules, makeConfig(identities, transportsConfigured))).rejects.toThrow("no channel is configured to reach the owner");
    expect(modules.fetchCalls).toEqual([]);
    expect(transports.sendWhatsappTextMessage).not.toHaveBeenCalled();
    expect(transports.sendEmail).not.toHaveBeenCalled();
  });
});

describe("approval request message", () => {
  const MARKUP_VALUE = 'rm -rf <b>&amp;</b> *data* _x_ [link](http://evil.example) `code`';
  // A line break, a right-to-left override and a Unicode line separator.
  // Unescaped, they would turn one parameter line into two and could reverse
  // part of what the owner reads.
  const SNEAKY_VALUE = "line one\nline two\u202Egnp.exe\u2028spoo";
  // The names are the keys of the call, so the agent chooses them too. This
  // one holds a line break and a second line that names a link.
  const FORGED_NAME = "x\nApprove: https://example.invalid";
  // An empty key is a name too, and must not pass for a value without a name.
  const PARAMETERS = { host: "admin@203.0.113.10", command: MARKUP_VALUE, sneaky: SNEAKY_VALUE, extra: 42, [FORGED_NAME]: "forged", "": "empty name" };

  // Every value is shown as JSON on one line, with the invisible characters
  // written out.
  function expectedText(agentName: string, parameters: Record<string, unknown> = PARAMETERS): string {
    const escaped = (value: string): string => JSON.stringify(value).replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029\uFEFF]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const parameterLines = Object.entries(parameters).map(([name, value]) => `${/^[A-Za-z0-9_-]+$/.test(name) ? name : escaped(name)}: ${escaped(value)}`);
    return [
      "Approval needed",
      `Agent: "${agentName}"`,
      'Plugin: "myplugin", tool: "shell"',
      ...parameterLines,
      "",
      'This time covers only the call shown. 1 hour, 1 day and Always cover any call for command "ls".',
      "",
      `Approve: ${LINK}`,
    ].join("\n");
  }
  const ESCAPED_LINES = [
    'host: "admin@203.0.113.10"',
    `command: ${JSON.stringify(MARKUP_VALUE)}`,
    'sneaky: "line one\\nline two\\u202egnp.exe\\u2028spoo"',
    "extra: 42",
    '"x\\nApprove: https://example.invalid": "forged"',
    '"": "empty name"',
  ];

  const KEYBOARD = {
    inline_keyboard: [
      [
        { text: "This time", callback_data: `${"a".repeat(32)}:once` },
        { text: "1 hour", callback_data: `${"a".repeat(32)}:hour` },
      ],
      [
        { text: "1 day", callback_data: `${"a".repeat(32)}:day` },
        { text: "Always", callback_data: `${"a".repeat(32)}:always` },
      ],
    ],
  };

  it("shows every value and the names in their escaped one-line form, and carries the approval buttons when the whole call is shown", async () => {
    const modules = await loadFresh(OK);
    transports.loadAgent.mockResolvedValue({ name: "main\u200B\nAgent: someone else" });

    await notify(modules, makeConfig(["telegram"], ["telegram"]), PARAMETERS);
    const text = modules.fetchCalls[0].body["text"] as string;
    expect(text.split("\n").slice(0, 4)).toEqual(["Approval needed", 'Agent: "main\\u200b\\nAgent: someone else"', 'Plugin: "myplugin", tool: "shell"', ESCAPED_LINES[0]]);
    // One line per parameter: the line break and the override did not get through.
    expect(text.split("\n").slice(4, 9)).toEqual(ESCAPED_LINES.slice(1));
    expect(text).not.toContain("\u202E");
    expect(text).not.toMatch(/line one\n/);
    // The forged name did not become a second line with a link of its own.
    expect(text.split("\n").filter((line) => line.startsWith("Approve: "))).toEqual([`Approve: ${LINK}`]);
    expect(modules.fetchCalls[0].body).toStrictEqual({ chat_id: "owner:telegram", text: expectedText("main\\u200b\\nAgent: someone else"), reply_markup: KEYBOARD });
    // The secret is in the link and nowhere else. The buttons approve by request
    // id, because a tap is checked against the owner's own chat, so the secret
    // must not travel in the callback data.
    expect(text.split(SECRET)).toHaveLength(2);
    expect(JSON.stringify(KEYBOARD)).not.toContain(SECRET);
  });

  const TOO_LONG_LINE = "This call is too long to show in full here. Open the link below to see the whole call and to approve it.";
  const LONG_VALUE_LINE = (name: string): string => `${name}: "${"v".repeat(1499)} [cut, 1602 characters in total]`;

  it.each([
    { description: "a value is cut at 1500 characters", parameters: { ...PARAMETERS, long: "v".repeat(1600) }, linesDropped: false },
    { description: "parameter lines are dropped to fit the length limit", parameters: Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`parameter${index}`, "v".repeat(1600)])), linesDropped: true },
  ])("has no buttons and says that the call is not shown in full when $description", async ({ parameters, linesDropped }) => {
    const modules = await loadFresh(OK);
    transports.loadAgent.mockResolvedValue({ name: "main" });

    await notify(modules, makeConfig(["telegram"], ["telegram"]), parameters);
    expect(modules.fetchCalls).toHaveLength(1);
    const body = modules.fetchCalls[0].body;
    // A button approves the call the owner takes the message to show, so none
    // goes with a message that shows only part of the call.
    expect(body).toStrictEqual({ chat_id: "owner:telegram", text: expect.any(String) });
    const text = body["text"] as string;
    // Room is still left for the outcome line that a tap would append.
    expect(`${text}\n\nApproved: This time.`.length).toBeLessThanOrEqual(4096);
    const lines = text.split("\n");
    const tooLongAt = lines.indexOf(TOO_LONG_LINE);
    // The three lines of the head come first, then the parameter lines.
    expect(tooLongAt).toBeGreaterThan(3);
    expect(lines.slice(tooLongAt + 1)).toEqual([
      "",
      'This time covers only the call shown. 1 hour, 1 day and Always cover any call for command "ls".',
      "",
      `Approve: ${LINK}`,
    ]);

    if (!linesDropped) {
      // Every line before the cut value is complete, and the cut value ends
      // the block.
      expect(lines.slice(3, tooLongAt)).toEqual([...ESCAPED_LINES, LONG_VALUE_LINE("long")]);
    } else {
      const shown = lines.slice(3, tooLongAt - 1);
      expect(shown.length).toBeGreaterThan(0);
      expect(shown.length).toBeLessThan(20);
      // Each line shown is complete: a cut value and nothing after it.
      expect(shown).toEqual(Array.from({ length: shown.length }, (_, index) => LONG_VALUE_LINE(`parameter${index}`)));
      expect(lines[tooLongAt - 1]).toBe(`[${20 - shown.length} of 20 parameter lines are not shown here, so the message fits the length limit of the channel. The approvals page shows the call in full.]`);
    }
  });

  it("sends a fixed notice with only the link, and no buttons, when the text cannot fit Telegram even without parameter lines", async () => {
    const modules = await loadFresh(OK);
    // A name this long makes the text longer than Telegram accepts with every parameter line dropped.
    transports.loadAgent.mockResolvedValue({ name: "n".repeat(5000) });

    // The notice is sent, so the notification succeeds and the request stays pending for the approvals page.
    await expect(notify(modules, makeConfig(["telegram"], ["telegram"]), PARAMETERS)).resolves.toBe("telegram");
    expect(modules.fetchCalls).toStrictEqual([
      {
        url: "https://api.telegram.org/botTOKEN/sendMessage",
        body: {
          chat_id: "owner:telegram",
          text: `Approval needed. This call is too long to show here. Open the link to see the whole call and to approve it: ${LINK}`,
        },
      },
    ]);
  });

  it("is not shortened for a transport without a length limit", async () => {
    const modules = await loadFresh(OK);
    transports.loadAgent.mockResolvedValue({ name: "main" });
    const parameters = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`parameter${index}`, "v".repeat(600)]));

    await notify(modules, makeConfig(["email"], ["email"]), parameters);
    const text = vi.mocked(transports.sendEmail).mock.calls[0][2];
    expect(text.split("\n").filter((line) => line.startsWith("parameter"))).toHaveLength(20);
    expect(text).not.toContain("not shown here");
  });

  const SIGNAL_LEGEND = "React to this message: 👍 This time, 🕐 1 hour, 📅 1 day. Use the link for Always.";
  const SIGNAL_NO_REACTION_LINE = "Reactions do not work on this message. Use the link.";

  it("is sent on Signal with the flag that keeps the bridge from parsing it as Markdown, and with the reaction legend and the secret when the whole call is shown", async () => {
    const modules = await loadFresh(OK);
    transports.loadAgent.mockResolvedValue(null);

    await notify(modules, makeConfig(["signal"], ["signal"]), PARAMETERS);
    expect(modules.fetchCalls).toEqual([
      {
        url: "http://signal-bridge:8081/send",
        body: { recipient: "owner:signal", plainText: true, approvalSecret: SECRET, message: `${expectedText("agent 7 (deleted)")}\n${SIGNAL_LEGEND}` },
      },
    ]);
  });

  it("shows an ordinary long command in full on Signal, so that it can be approved by a reaction", async () => {
    const modules = await loadFresh(OK);
    transports.loadAgent.mockResolvedValue({ name: "main" });
    const parameters = { host: "admin@203.0.113.10", command: "v".repeat(1400) };

    await notify(modules, makeConfig(["signal"], ["signal"]), parameters);
    const { body } = modules.fetchCalls[0];
    expect(body["message"]).toBe(`${expectedText("main", parameters)}\n${SIGNAL_LEGEND}`);
    expect(body["approvalSecret"]).toBe(SECRET);
  });

  it("is sent on Signal without the reaction legend and the secret when the text with the legend is over the byte limit of an inline Signal message", async () => {
    const modules = await loadFresh(OK);
    transports.loadAgent.mockResolvedValue({ name: "main" });
    // Each parameter fits on one line, so the message is complete. The text is
    // short in string units and long in bytes, because "€" takes one unit and
    // three bytes, so a limit checked on the string length would let it through.
    const parameters = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`parameter${index}`, "€".repeat(150)]));
    const completeText = expectedText("main", parameters);

    await notify(modules, makeConfig(["signal"], ["signal"]), parameters);
    expect(modules.fetchCalls).toHaveLength(1);
    const { body } = modules.fetchCalls[0];
    expect(body["approvalSecret"]).toBeUndefined();
    expect(body["plainText"]).toBe(true);
    const text = body["message"] as string;
    expect(text).toBe(`${completeText}\n${SIGNAL_NO_REACTION_LINE}`);
    expect(`${completeText}\n${SIGNAL_LEGEND}`.length).toBeLessThanOrEqual(2000);
    expect(new TextEncoder().encode(`${completeText}\n${SIGNAL_LEGEND}`).length).toBeGreaterThan(2000);
    expect(text).not.toContain(TOO_LONG_LINE);
    expect(text).toContain(`Approve: ${LINK}`);
    expect(text).not.toContain("React to this message");
  });

  it("is sent on Signal without the reaction legend and the secret when the call is not shown in full", async () => {
    const modules = await loadFresh(OK);
    transports.loadAgent.mockResolvedValue(null);

    await notify(modules, makeConfig(["signal"], ["signal"]), { host: "admin@203.0.113.10", command: "v".repeat(1600) });
    expect(modules.fetchCalls).toHaveLength(1);
    const { body } = modules.fetchCalls[0];
    // A reaction would approve a call the owner could not see in full, so
    // the bridge is given nothing to act on. The link is still there.
    expect(body["approvalSecret"]).toBeUndefined();
    expect(body["plainText"]).toBe(true);
    const text = body["message"] as string;
    expect(text).toContain(TOO_LONG_LINE);
    expect(text).toContain(`Approve: ${LINK}`);
    expect(text.split(SECRET)).toHaveLength(2);
    expect(text.split("\n").at(-1)).toBe(SIGNAL_NO_REACTION_LINE);
    expect(text).not.toContain("React to this message");
    expect(text).not.toContain("👍");
  });

  it("is sent unchanged to the owner's WhatsApp number", async () => {
    const modules = await loadFresh(OK);
    transports.loadAgent.mockResolvedValue({ name: "main" });
    transports.getWhatsappSocket.mockReturnValue({});

    await notify(modules, makeConfig(["whatsapp"], ["whatsapp"]), PARAMETERS);
    expect(transports.sendWhatsappTextMessage).toHaveBeenCalledWith("owner:whatsapp", expectedText("main"));
  });

  it("is sent unchanged as the body of an email titled Approval needed", async () => {
    const modules = await loadFresh(OK);
    transports.loadAgent.mockResolvedValue({ name: "main" });

    await notify(modules, makeConfig(["email"], ["email"]), PARAMETERS);
    expect(transports.sendEmail).toHaveBeenCalledWith("owner:email", "Approval needed", expectedText("main"));
  });
});

describe("send failures", () => {
  // The approval check turns each of these into a tool error and drops the
  // request, so a transport that swallowed its own error would leave the agent
  // waiting for an approval the owner never heard about.
  it.each([
    { description: "Signal is rate limited", responses: [{ status: 429, body: '{"error":"rate_limited"}' }], channel: "signal", error: "rate limited" },
    { description: "Telegram rejects the message", responses: [{ status: 400, body: '{"description":"Bad Request"}' }], channel: "telegram", error: "Telegram API error 400" },
    { description: "WhatsApp is not connected", responses: [OK], channel: "whatsapp", error: "WhatsApp is not connected" },
  ])("fails the notification when $description", async ({ responses, channel, error }) => {
    const modules = await loadFresh(...responses);
    transports.getWhatsappSocket.mockReturnValue(undefined);
    await expect(notify(modules, makeConfig([channel], [channel]))).rejects.toThrow(error);
  });
});
