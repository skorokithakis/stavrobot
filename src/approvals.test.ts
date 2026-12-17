import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import type { Pool } from "pg";
import { Readable } from "stream";

// Each test gets its own approvals module (so no grant or pending request leaks
// from one test to the next) pointed at its own grants file. run_plugin_tool is
// loaded with it, because the check it makes is the security boundary.
let directory: string;
let approvalsPath: string;

interface FreshModules {
  approvals: typeof import("./approvals.js");
  pluginTools: typeof import("./plugin-tools.js");
  plugins: typeof import("./plugins.js");
  send: ReturnType<typeof vi.fn>;
}

async function loadFresh(): Promise<FreshModules> {
  vi.resetModules();
  vi.stubEnv("APPROVALS_PATH", approvalsPath);
  const approvals = await import("./approvals.js");
  const pluginTools = await import("./plugin-tools.js");
  const plugins = await import("./plugins.js");
  const send = vi.fn().mockResolvedValue("ok");
  approvals.registerApprovalMessageSender(send);
  // Like index.ts, every setup registers a notifier. A test that needs another
  // one registers it after this.
  approvals.registerApprovalNotifier(async (): Promise<"telegram"> => "telegram");
  (await import("./internal-fetch.js")).initInternalFetch("test-password");
  return { approvals, pluginTools, plugins, send };
}

interface FetchCall {
  url: string;
  body?: string;
}

function mockFetch(...responses: Array<{ status: number; body: string }>): FetchCall[] {
  const calls: FetchCall[] = [];
  let mock = vi.fn();
  for (const { status, body } of responses) {
    mock = mock.mockImplementationOnce((url: string, init?: RequestInit) => {
      calls.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
      return Promise.resolve({ status, text: () => Promise.resolve(body) });
    });
  }
  vi.stubGlobal("fetch", mock);
  return calls;
}

function makeHttpRequest(body: string): http.IncomingMessage {
  return Readable.from([Buffer.from(body)]) as unknown as http.IncomingMessage;
}

function makeHttpResponse(): http.ServerResponse {
  return { writeHead: vi.fn(), end: vi.fn() } as unknown as http.ServerResponse;
}

function textOf(result: { content: Array<{ type: string; text: string }> }): string {
  return result.content[0].text;
}

const SCOPED_TOOL = {
  name: "myplugin",
  permissions: ["*"],
  tools: [{ name: "shell", parameters: { command: { type: "string" }, note: { type: "string" } }, approval: { parameter: "command" } }],
};
// The secret of a pending request: ten characters of the base58 alphabet.
const SECRET_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{10}$/;

const runResponses = [
  { status: 200, body: JSON.stringify({ success: true, output: "done" }) },
];
const runUrl = "http://plugin-runner:3003/bundles/myplugin/tools/shell/run";

function scopedCheck(approvals: typeof import("./approvals.js"), parameters: unknown): ReturnType<typeof approvals.checkApproval> {
  return approvals.checkApproval({
    agentId: 7,
    origin: { kind: "agent" },
    plugin: "myplugin",
    tool: "shell",
    approval: { parameter: "command" },
    declaredParameters: ["command", "note"],
    declaresFileParameter: false,
    parameters,
  });
}

function makeAgentPool(agentId: number = 7, allowedPlugins: string[] = ["*"]): Pool {
  return {
    query: vi.fn().mockImplementation((_text: string, values: unknown[]) =>
      Promise.resolve({
        rows: values[0] === agentId
          ? [{ id: agentId, name: "main", system_prompt: "", allowed_tools: ["*"], allowed_plugins: allowedPlugins, created_at: new Date() }]
          : [],
        rowCount: 1,
      }),
    ),
  } as unknown as Pool;
}

function makeRunPluginTool(
  pluginTools: FreshModules["pluginTools"],
  agentId: number = 7,
  allowedPlugins: string[] = ["*"],
): ReturnType<FreshModules["pluginTools"]["createRunPluginToolTool"]> {
  return pluginTools.createRunPluginToolTool(makeAgentPool(agentId, allowedPlugins), () => agentId);
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "stavrobot-approvals-"));
  approvalsPath = path.join(directory, "approvals.json");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("run_plugin_tool approval check", () => {
  it("does not send a gated call to plugin-runner without a grant", async () => {
    const { approvals, pluginTools } = await loadFresh();
    approvals.registerApprovalNotifier(async (): Promise<"telegram"> => "telegram");
    const calls = mockFetch({ status: 200, body: JSON.stringify(SCOPED_TOOL) }, ...runResponses);

    const result = await makeRunPluginTool(pluginTools).execute("call-1", {
      plugin: "myplugin",
      tool: "shell",
      parameters: JSON.stringify({ command: "ls", note: "listing" }),
    });

    expect(calls.map((call) => call.url)).toEqual(["http://plugin-runner:3003/bundles/myplugin"]);
    expect(textOf(result)).toBe(
      [
    "Not run yet. This call needs the owner's approval, and the owner has been asked on Telegram.",
        "This is a wait, not a refusal.",
        `- Do not call this tool again for command "ls" until you get the approval message.`,
        "- Do not try to do this task in another way.",
        "- End your turn now. Tell the person who asked that you are waiting for the owner's approval.",
        "When the owner approves, you will get a message. Then make the same call again with the same parameters.",
      ].join("\n"),
    );
    const pending = approvals.listPendingApprovalRequests();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ plugin: "myplugin", tool: "shell", parameter: "command", scope: "ls", parameters: { command: "ls", note: "listing" }, agentId: 7 });
    expect(pending[0].id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("runs a call once the owner approved its scope, and sends the run as before", async () => {
    const { approvals, pluginTools } = await loadFresh();
    mockFetch({ status: 200, body: JSON.stringify(SCOPED_TOOL) });
    await scopedCheck(approvals, { command: "ls" });
    expect(await approvals.approve(approvals.listPendingApprovalRequests()[0].id, "hour")).toEqual({ approved: true, grant: expect.anything() });

    const calls = mockFetch({ status: 200, body: JSON.stringify(SCOPED_TOOL) }, ...runResponses);
    const result = await makeRunPluginTool(pluginTools).execute("call-2", { plugin: "myplugin", tool: "shell", parameters: JSON.stringify({ command: "ls" }) });

    expect(calls[1].url).toBe(runUrl);
    expect(calls[1].body).toBe(JSON.stringify({ command: "ls" }));
    expect(textOf(result)).toBe('The run of tool "shell" (plugin "myplugin") returned:\n```\ndone\n```');
  });

  it("never gates a tool of an MCP bundle, even if the manifest carries an approval field", async () => {
    const { pluginTools } = await loadFresh();
    const manifest = { ...SCOPED_TOOL, type: "mcp", tools: [{ ...SCOPED_TOOL.tools[0] }] };
    const calls = mockFetch({ status: 200, body: JSON.stringify(manifest) }, ...runResponses);
    await makeRunPluginTool(pluginTools).execute("call-mcp", { plugin: "myplugin", tool: "shell", parameters: "{}" });
    expect(calls.map((call) => call.url)).toEqual(["http://plugin-runner:3003/bundles/myplugin", runUrl]);
  });

  it("refuses a call whose approval field is malformed or whose scope parameter is missing, and sends nothing", async () => {
    const { approvals, pluginTools } = await loadFresh();
    const cases: Array<{ manifest: unknown; parameters: string }> = [
      { manifest: { ...SCOPED_TOOL, tools: [{ ...SCOPED_TOOL.tools[0], approval: "yes" }] }, parameters: JSON.stringify({ command: "ls" }) },
      { manifest: { ...SCOPED_TOOL, tools: [{ ...SCOPED_TOOL.tools[0], approval: null }] }, parameters: JSON.stringify({ command: "ls" }) },
      { manifest: { ...SCOPED_TOOL, tools: [{ ...SCOPED_TOOL.tools[0], approval: { command: "ls" } }] }, parameters: JSON.stringify({ command: "ls" }) },
      { manifest: { ...SCOPED_TOOL, tools: [{ ...SCOPED_TOOL.tools[0], approval: { parameter: "nope" } }] }, parameters: JSON.stringify({ command: "ls" }) },
      { manifest: SCOPED_TOOL, parameters: JSON.stringify({ note: "no command here" }) },
      { manifest: SCOPED_TOOL, parameters: JSON.stringify({ command: 42 }) },
      { manifest: SCOPED_TOOL, parameters: '"just a string"' },
      // The approval is for the call as the owner sees it, and a file parameter
      // is read again when the tool runs, so the two cannot be combined yet.
      {
        manifest: { ...SCOPED_TOOL, tools: [{ ...SCOPED_TOOL.tools[0], parameters: { command: { type: "string" }, upload: { type: "file" } } }] },
        parameters: JSON.stringify({ command: "ls", upload: "/tmp/opencode/upload.txt" }),
        error: /was not run: its "approval" field cannot be used yet, because the tool has a "file" parameter and approvals do not support file parameters yet\.$/,
      },
    ];
    for (const { manifest, parameters, error } of cases) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status: 200, text: () => Promise.resolve(JSON.stringify(manifest)) }));
      const result = await makeRunPluginTool(pluginTools).execute("call-bad", { plugin: "myplugin", tool: "shell", parameters });
      expect(result.content[0].text).toMatch(error ?? /^Error: tool "shell" \(plugin "myplugin"\) was not run: /);
      expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(globalThis.fetch).mock.calls[0][0]).toBe("http://plugin-runner:3003/bundles/myplugin");
    }
    expect(approvals.listPendingApprovalRequests()).toEqual([]);
  });

  it("checks each batch item on its own", async () => {
    const { approvals, pluginTools } = await loadFresh();
    const tool = makeRunPluginTool(pluginTools);
    const batch = JSON.stringify([{ command: "ls" }, { command: "pwd" }, { command: "ls", recursive: true }]);

    let calls = mockFetch({ status: 200, body: JSON.stringify(SCOPED_TOOL) }, ...runResponses, ...runResponses);
    const first = textOf(await tool.execute("call-batch-1", { plugin: "myplugin", tool: "shell", parameters: batch }));
    expect(calls.map((call) => call.url)).toEqual(["http://plugin-runner:3003/bundles/myplugin"]);
    expect(first).toContain('Call 1:\nNot run yet. This call needs the owner\'s approval');
    expect(first).toContain('Call 2:\nNot run yet. This call needs the owner\'s approval');
    expect(first).toContain('Call 3:\nNot run yet. A different call for command "ls" is already waiting for the owner\'s approval. This call was not shown to the owner.');    const pending = approvals.listPendingApprovalRequests();
    expect(pending.map((request) => request.scope)).toEqual(["ls", "pwd"]);

    expect(await approvals.approve(pending[1].id, "hour")).toMatchObject({ approved: true });
    calls = mockFetch({ status: 200, body: JSON.stringify(SCOPED_TOOL) }, ...runResponses);
    const second = textOf(await tool.execute("call-batch-2", { plugin: "myplugin", tool: "shell", parameters: batch }));
    expect(calls.map((call) => call.url)).toEqual(["http://plugin-runner:3003/bundles/myplugin", runUrl]);
    expect(calls[1].body).toBe(JSON.stringify({ command: "pwd" }));
    expect(second).toContain('Call 2:\nThe run of tool "shell" (plugin "myplugin") returned:\n```\ndone\n```');
  });
});

describe("grants", () => {
  const timeGrants = [
    { duration: "hour" as const, stillValid: 59 * 60 * 1000 + 59_000, expired: 60 * 60 * 1000 },
    { duration: "day" as const, stillValid: 24 * 60 * 60 * 1000 - 1, expired: 24 * 60 * 60 * 1000 },
  ];

  it.each(timeGrants)("a $duration grant covers only its plugin, tool and scope until it expires", async ({ duration, stillValid, expired }) => {
    const { approvals } = await loadFresh();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T12:00:00Z"));
    await scopedCheck(approvals, { command: "ls" });
    const request = approvals.listPendingApprovalRequests()[0];
    expect(await approvals.approve(request.id, duration)).toMatchObject({ approved: true, grant: { plugin: "myplugin", tool: "shell", scope: "ls", duration, parameters: null } });

    expect(await scopedCheck(approvals, { command: "ls", note: "anything" })).toEqual({ outcome: "run" });
    expect(await approvals.checkApproval({ origin: { kind: "agent" }, agentId: 7, plugin: "myplugin", tool: "other", approval: { parameter: "command" }, declaredParameters: ["command"], parameters: { command: "ls" } })).toMatchObject({ outcome: "wait" });
    expect(await approvals.checkApproval({ origin: { kind: "agent" }, agentId: 7, plugin: "other", tool: "shell", approval: { parameter: "command" }, declaredParameters: ["command"], parameters: { command: "ls" } })).toMatchObject({ outcome: "wait" });
    expect(await scopedCheck(approvals, { command: "ls -la" })).toMatchObject({ outcome: "wait" });

    vi.setSystemTime(new Date(Date.now() + stillValid));
    expect(await scopedCheck(approvals, { command: "ls" })).toEqual({ outcome: "run" });
    vi.setSystemTime(new Date(Date.now() + 1 + expired - stillValid));
    expect(await scopedCheck(approvals, { command: "ls" })).toMatchObject({ outcome: "wait" });
  });

  it("a once grant matches only the approved parameters, is spent by the first call that uses it, and expires after 10 minutes", async () => {
    const { approvals } = await loadFresh();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T12:00:00Z"));
    await scopedCheck(approvals, { command: "ls", note: "first" });
    const approved = await approvals.approve(approvals.listPendingApprovalRequests()[0].id, "once");
    expect(approved).toMatchObject({ approved: true, grant: { scope: "ls", duration: "once", expiresAt: Date.parse("2026-12-07T12:10:00Z"), parameters: { command: "ls", note: "first" } } });

    expect(await scopedCheck(approvals, { note: "first", command: "ls" })).toEqual({ outcome: "run" });
    // The grant is spent, so the approved call is asked for again and any other
    // call for the same scope is told to wait behind it.
    expect(await scopedCheck(approvals, { command: "ls", note: "first" })).toMatchObject({ outcome: "wait" });
    expect(await scopedCheck(approvals, { command: "ls", note: "other" })).toMatchObject({ outcome: "other_call" });
    expect(await scopedCheck(approvals, { command: "ls" })).toMatchObject({ outcome: "other_call" });

    expect(approvals.listPendingApprovalRequests().map((request) => request.parameters)).toEqual([{ command: "ls", note: "first" }]);
    // The next grant is still valid one second before its own expiry, and not
    // one second after.
    await scopedCheck(approvals, { command: "pwd", note: "second" });
    expect(await approvals.approve(approvals.listPendingApprovalRequests()[1].id, "once")).toMatchObject({ approved: true });
    vi.setSystemTime(new Date("2026-12-07T12:09:59Z"));
    expect(await scopedCheck(approvals, { command: "pwd", note: "second" })).toEqual({ outcome: "run" });

    await scopedCheck(approvals, { command: "pwd", note: "third" });
    expect(await approvals.approve(approvals.listPendingApprovalRequests()[1].id, "once")).toMatchObject({ approved: true });
    vi.setSystemTime(new Date("2026-12-07T12:20:01Z"));
    expect(await scopedCheck(approvals, { command: "pwd", note: "third" })).toMatchObject({ outcome: "wait" });
  });

  it("an always grant covers its scope until it is revoked", async () => {
    const { approvals } = await loadFresh();
    await scopedCheck(approvals, { command: "ls" });
    const { grant } = await approvals.approve(approvals.listPendingApprovalRequests()[0].id, "always");
    expect(grant.expiresAt).toBeNull();
    expect(await scopedCheck(approvals, { command: "ls" })).toEqual({ outcome: "run" });

    expect(await approvals.revoke("0".repeat(32))).toEqual({ revoked: false, reason: "not_found" });
    expect(await approvals.revoke(grant.id)).toEqual({ revoked: true });
    expect(await scopedCheck(approvals, { command: "ls" })).toMatchObject({ outcome: "wait" });
  });

  it('a once grant does not match a call whose "__proto__" key was added, removed or changed', async () => {
    const { approvals } = await loadFresh();
    // JSON.parse makes "__proto__" an ordinary own key; an object literal in this
    // file could not hold one.
    await scopedCheck(approvals, JSON.parse('{"command":"ls","nested":{"b":2,"__proto__":{"x":1}},"note":"first"}'));
    expect(await approvals.approve(approvals.listPendingApprovalRequests()[0].id, "once")).toMatchObject({ approved: true });

    // The first call that does not match asks the owner again, and each later one
    // is told that another call is already waiting. The rows that must not run
    // come first: a grant that wrongly matched one of them would be spent there,
    // and the approved call would then not run.
    const cases: Array<{ description: string; parameters: unknown; outcome: string }> = [
      { description: 'a call with "__proto__" added', parameters: JSON.parse('{"command":"ls","nested":{"b":2,"__proto__":{"x":1}},"note":"first","__proto__":{"y":1}}'), outcome: "wait" },
      { description: 'a call with "__proto__" removed', parameters: JSON.parse('{"command":"ls","nested":{"b":2},"note":"first"}'), outcome: "other_call" },
      { description: 'a call with "__proto__" changed', parameters: JSON.parse('{"command":"ls","nested":{"b":2,"__proto__":{"x":2}},"note":"first"}'), outcome: "other_call" },
      { description: "the approved call in another key order", parameters: JSON.parse('{"note":"first","nested":{"__proto__":{"x":1},"b":2},"command":"ls"}'), outcome: "run" },
    ];
    for (const { description, parameters, outcome } of cases) {
      expect((await scopedCheck(approvals, parameters)).outcome, description).toBe(outcome);
    }
  });

  it.each([
    { description: "the tool's approval parameter was renamed", grant: { parameter: "host", scope: "ls" }, approval: { parameter: "command" }, parameters: { command: "ls" } },
    { description: "a whole-tool grant is used on a tool approved per parameter", grant: { parameter: null, scope: null }, approval: { parameter: "command" }, parameters: { command: "ls" } },
    { description: "a grant scoped to a parameter is used on a tool approved as a whole", grant: { parameter: "host", scope: "ls" }, approval: {}, parameters: { command: "ls" } },
  ])("an always grant does not cover a call after $description", async ({ grant, approval, parameters }) => {
    const { approvals } = await loadFresh();
    approvals.registerApprovalNotifier(async (): Promise<"signal"> => "signal");
    fs.writeFileSync(approvalsPath, JSON.stringify({ grants: [{ id: "a".repeat(32), plugin: "myplugin", tool: "shell", duration: "always", expiresAt: null, parameters: null, ...grant }] }));

    expect(await approvals.checkApproval({ origin: { kind: "agent" }, agentId: 7, plugin: "myplugin", tool: "shell", approval, declaredParameters: Object.keys(parameters), declaresFileParameter: false, parameters })).toMatchObject({
      outcome: "wait",
      text: expect.stringContaining("the owner has been asked on Signal"),
    });
    expect(approvals.listPendingApprovalRequests()).toMatchObject([{ plugin: "myplugin", tool: "shell" }]);
  });

  it("reads the grants file on every check and drops expired grants on the next write", async () => {
    const { approvals } = await loadFresh();
    expect(fs.existsSync(approvalsPath)).toBe(false);

    // A whole-tool approval has no scope, so every call of the tool shares one request.
    const wholeTool = (parameters: unknown): ReturnType<typeof approvals.checkApproval> =>
      approvals.checkApproval({ origin: { kind: "agent" }, agentId: 7, plugin: "myplugin", tool: "shell", approval: {}, declaredParameters: ["command"], parameters });
    expect(await wholeTool({ command: "anything" })).toEqual({
      outcome: "wait",
      text: expect.stringContaining("- Do not call this tool again until you get the approval message."),
    });
    expect(await wholeTool({ command: "something else" })).toMatchObject({ outcome: "other_call", text: expect.stringContaining("A different call of this tool is already waiting") });
    expect(approvals.listPendingApprovalRequests()).toMatchObject([{ parameter: null, scope: null }]);

    fs.writeFileSync(approvalsPath, JSON.stringify({ grants: [
      { id: "a".repeat(32), plugin: "myplugin", tool: "shell", parameter: null, scope: null, duration: "always", expiresAt: null, parameters: null },
      { id: "b".repeat(32), plugin: "myplugin", tool: "shell", parameter: null, scope: null, duration: "hour", expiresAt: 1, parameters: null },
    ] }));
    expect(await wholeTool({ command: "anything" })).toEqual({ outcome: "run" });
    expect(fs.existsSync(approvalsPath)).toBe(true);

    await scopedCheck(approvals, { command: "ls" });
    expect(await approvals.approve(approvals.listPendingApprovalRequests()[0].id, "day")).toMatchObject({ approved: true });
    expect(JSON.parse(fs.readFileSync(approvalsPath, "utf-8")).grants.map((grant: { id: string }) => grant.id)).toEqual(["a".repeat(32), expect.stringMatching(/^[0-9a-f]{32}$/)]);
    expect(fs.readdirSync(directory)).toEqual(["approvals.json"]);
  });

  const MYPLUGIN_GRANT = { id: "a".repeat(32), plugin: "myplugin", tool: "shell", parameter: "command", scope: "ls", duration: "always", expiresAt: null, parameters: null };
  const OTHER_GRANT = { id: "b".repeat(32), plugin: "other", tool: "shell", parameter: "command", scope: "ls", duration: "always", expiresAt: null, parameters: null };

  it.each([
    { description: "manage_plugins removes the plugin", through: "manage-remove", answer: { status: 200, body: JSON.stringify({ message: "Plugin 'myplugin' removed successfully." }) } },
    { description: "manage_plugins installs a plugin under that name", through: "manage-install", answer: { status: 200, body: JSON.stringify({ name: "myplugin", message: "Plugin 'myplugin' installed successfully." }) } },
    { description: "the settings page removes the plugin", through: "settings-remove", answer: { status: 200, body: JSON.stringify({ message: "Plugin 'myplugin' removed successfully." }) } },
    { description: "the settings page installs a plugin under that name", through: "settings-install", answer: { status: 200, body: JSON.stringify({ name: "myplugin", message: "Plugin 'myplugin' installed successfully." }) } },
    // A failed remove leaves the plugin installed and a failed install leaves
    // the plugin of that name in place, so their grants still belong to them.
    { description: "manage_plugins fails to remove the plugin", through: "manage-remove", answer: { status: 404, body: JSON.stringify({ error: 'Plugin "myplugin" not found' }) }, kept: true },
    { description: "the settings page fails to install a plugin under that name", through: "settings-install", answer: { status: 409, body: JSON.stringify({ error: 'Plugin "myplugin" is already installed' }) }, kept: true },
  ])("deletes the grants and pending requests of a plugin name when $description", async ({ through, answer, kept }) => {
    const { approvals, pluginTools, plugins } = await loadFresh();
    fs.writeFileSync(approvalsPath, JSON.stringify({ grants: [MYPLUGIN_GRANT, OTHER_GRANT] }));
    await scopedCheck(approvals, { command: "pwd" });
    await approvals.checkApproval({ origin: { kind: "agent" }, agentId: 7, plugin: "other", tool: "shell", approval: { parameter: "command" }, declaredParameters: ["command"], declaresFileParameter: false, parameters: { command: "pwd" } });
    expect(approvals.listPendingApprovalRequests().map((request) => request.plugin)).toEqual(["myplugin", "other"]);

    mockFetch(answer);
    if (through === "manage-remove") {
      await pluginTools.createManagePluginsTool({ coderEnabled: false }).execute("call-remove", { action: "remove", name: "myplugin" });
    } else if (through === "manage-install") {
      await pluginTools.createManagePluginsTool({ coderEnabled: false }).execute("call-install", { action: "install", url: "https://example.com/myplugin.git" });
    } else if (through === "settings-remove") {
      await plugins.handlePluginRemoveRequest(makeHttpRequest(JSON.stringify({ name: "myplugin" })), makeHttpResponse());
    } else {
      await plugins.handlePluginInstallRequest(makeHttpRequest(JSON.stringify({ url: "https://example.com/myplugin.git" })), makeHttpResponse());
    }

    expect(approvals.listPendingApprovalRequests().map((request) => request.plugin)).toEqual(kept ? ["myplugin", "other"] : ["other"]);
    expect(approvals.listApprovalGrants().map((grant) => grant.plugin)).toEqual(kept ? ["myplugin", "other"] : ["other"]);
    if (!kept) {
      // The file itself holds none, so a hand edit cannot bring the grant back.
      expect(JSON.parse(fs.readFileSync(approvalsPath, "utf-8"))).toEqual({ grants: [OTHER_GRANT] });
    }
  });

  it.each([
    { description: "install", route: "handlePluginInstallRequest", request: { url: "https://example.com/myplugin.git" }, answer: { status: 200, body: JSON.stringify({ name: "myplugin", message: "Plugin 'myplugin' installed successfully." }) }, done: "installed" },
    { description: "remove", route: "handlePluginRemoveRequest", request: { name: "myplugin" }, answer: { status: 200, body: JSON.stringify({ message: "Plugin 'myplugin' removed successfully." }) }, done: "removed" },
  ])("answers 500, without rejecting, when the plugin was $description through the settings page but the grants file is damaged", async ({ route, request, answer, done }) => {
    const { plugins } = await loadFresh();
    // A file the owner edited by hand can be left unreadable.
    fs.writeFileSync(approvalsPath, "{");
    mockFetch(answer);
    const response = makeHttpResponse();

    await expect(plugins[route](makeHttpRequest(JSON.stringify(request)), response)).resolves.toBeUndefined();
    const writeHead = vi.mocked(response.writeHead);
    expect(writeHead).toHaveBeenCalledTimes(1);
    expect(writeHead).toHaveBeenCalledWith(500, { "Content-Type": "application/json" });
    const body = JSON.parse(vi.mocked(response.end).mock.calls[0][0] as string) as { error: string };
    expect(body.error).toContain(`The plugin was ${done}, but its approvals could not be deleted: `);
    expect(body.error).toContain(approvalsPath);
  });

  it.each([
    { description: "not JSON", content: "{" },
    { description: "not an object", content: "[]" },
    { description: "without a grants array", content: "{}" },
    { description: "a grant without a duration", content: JSON.stringify({ grants: [{ id: "a", plugin: "p", tool: "t", parameter: null, scope: null, expiresAt: null }] }) },
    { description: "a grant without its scope parameter name", content: JSON.stringify({ grants: [{ id: "a", plugin: "p", tool: "t", scope: null, duration: "always", expiresAt: null }] }) },
    { description: "a grant whose scope parameter name and value disagree", content: JSON.stringify({ grants: [{ id: "a", plugin: "p", tool: "t", parameter: null, scope: "ls", duration: "always", expiresAt: null }] }) },
    // Only an "always" grant has no expiry time. Any other grant read without
    // one, or with one that is not a finite number, would never expire.
    { description: "a timed grant without an expiry time", content: JSON.stringify({ grants: [{ id: "a", plugin: "p", tool: "t", parameter: null, scope: null, duration: "hour", expiresAt: null }] }) },
    { description: "a timed grant whose expiry time is not a finite number", content: '{"grants":[{"id":"a","plugin":"p","tool":"t","parameter":null,"scope":null,"duration":"day","expiresAt":1e999}]}' },
    { description: "an always grant with an expiry time", content: JSON.stringify({ grants: [{ id: "a", plugin: "p", tool: "t", parameter: null, scope: null, duration: "always", expiresAt: 1 }] }) },
  ])("fails closed on a grants file that is $description", async ({ content }) => {
    const { approvals } = await loadFresh();
    fs.writeFileSync(approvalsPath, content);
    await expect(scopedCheck(approvals, { command: "ls" })).rejects.toThrow(approvalsPath);
  });
});

describe("pending requests", () => {
  it("keeps one request per plugin, tool and scope", async () => {
    const { approvals } = await loadFresh();
    let release!: (channel: "whatsapp") => void;
    // Only the notification of the first request is held back; the other
    // requests this test makes are notified at once.
    const notifier = vi.fn().mockImplementationOnce(() => new Promise<"whatsapp">((resolve) => { release = resolve; })).mockResolvedValue("whatsapp");
    approvals.registerApprovalNotifier(notifier);
    let firstSettled = false;
    let repeatSettled = false;
    const first = scopedCheck(approvals, { command: "ls", note: "x" }).then((decision) => {
      firstSettled = true;
      return decision;
    });

    // The same call in another key order is still the same call. While the
    // notification is in flight it is not yet told to wait: if the notification
    // then failed, that wait would never end. It waits for the first call's
    // outcome instead, and gets the same one.
    const repeat = scopedCheck(approvals, { note: "x", command: "ls" }).then((decision) => {
      repeatSettled = true;
      return decision;
    });
    expect(notifier).toHaveBeenCalledTimes(1);
    expect(firstSettled).toBe(false);
    expect(repeatSettled).toBe(false);

    release("whatsapp");
    expect(await first).toMatchObject({ outcome: "wait", text: expect.stringContaining("the owner has been asked on WhatsApp") });
    expect(firstSettled).toBe(true);
    expect(repeatSettled).toBe(true);
    expect(await repeat).toEqual(await first);
    expect(notifier).toHaveBeenCalledTimes(1);
    expect(await scopedCheck(approvals, { command: "ls", note: "y" })).toEqual({
      outcome: "other_call",
      text: [
        `Not run yet. A different call for command "ls" is already waiting for the owner's approval. This call was not shown to the owner.`,
        "This is a wait, not a refusal.",
        `- Do not call this tool again for command "ls" until you get the approval message.`,
        "- Do not try to do this task in another way.",
        "- End your turn now. Tell the person who asked that you are waiting for the owner's approval.",
        "When the owner approves, you will get a message. Then make this call again with the same parameters.",
      ].join("\n"),
    });
    expect(await scopedCheck(approvals, { command: "pwd" })).toMatchObject({ outcome: "wait" });
    expect(approvals.listPendingApprovalRequests().map((request) => request.scope)).toEqual(["ls", "pwd"]);
  });

  it("does not let a request block a scope that the tool reached under another approval parameter", async () => {
    const { approvals } = await loadFresh();
    approvals.registerApprovalNotifier(async (): Promise<"email"> => "email");
    // The first call is made while the tool is approved per "host".
    expect(await approvals.checkApproval({ origin: { kind: "agent" }, agentId: 7, plugin: "myplugin", tool: "shell", approval: { parameter: "host" }, declaredParameters: ["host", "command"], declaresFileParameter: false, parameters: { host: "ls", command: "anything" } })).toMatchObject({ outcome: "wait" });
    // The manifest now names "command". The same scope value is a different scope.
    expect(await approvals.checkApproval({ origin: { kind: "agent" }, agentId: 7, plugin: "myplugin", tool: "shell", approval: { parameter: "command" }, declaredParameters: ["host", "command"], declaresFileParameter: false, parameters: { host: "ls", command: "ls" } })).toMatchObject({ outcome: "wait", text: expect.stringContaining("the owner has been asked on email") });
    expect(approvals.listPendingApprovalRequests().map((request) => request.parameter)).toEqual(["host", "command"]);
  });

  it("drops the request and reports the failure when the owner cannot be notified, so the next call asks again", async () => {
    const { approvals } = await loadFresh();
    approvals.registerApprovalNotifier(vi.fn().mockRejectedValueOnce(new Error("Telegram is down")).mockResolvedValue("telegram"));
    const failed = await scopedCheck(approvals, { command: "ls" });
    expect(failed).toMatchObject({ outcome: "error", text: expect.stringContaining("the owner could not be asked: Telegram is down") });
    expect(approvals.listPendingApprovalRequests()).toEqual([]);

    expect(await scopedCheck(approvals, { command: "ls" })).toMatchObject({ outcome: "wait" });
    expect(approvals.listPendingApprovalRequests()).toHaveLength(1);
  });

  it.each([
    // The owner can approve on the page while the notification is still being
    // sent, which takes the request off the pending list. By the time the
    // notification fails, only the request's identity tells that apart from
    // "it is still on the list".
    { description: "the owner approved the request on the page while it was being sent", approvedWhileSending: true, outcome: "wait" },
    { description: "the request was still waiting", approvedWhileSending: false, outcome: "error" },
  ])("keeps the other pending requests when the notification fails and $description", async ({ approvedWhileSending, outcome }) => {
    const { approvals } = await loadFresh();
    await scopedCheck(approvals, { command: "pwd" });
    approvals.registerApprovalNotifier(async (): Promise<"telegram"> => {
      if (approvedWhileSending) {
        await approvals.approve(approvals.listPendingApprovalRequests()[1].id, "hour");
      }
      throw new Error("Telegram is down");
    });

    // The notification never returned, so the agent is not told a channel.
    const decision = await scopedCheck(approvals, { command: "ls" });
    expect(decision).toMatchObject({ outcome, text: expect.stringContaining(outcome === "error" ? "the owner could not be asked: Telegram is down" : "Not run yet. This call needs the owner's approval.\n") });
    expect(JSON.stringify(decision)).not.toContain("has been asked");
    expect(approvals.listPendingApprovalRequests().map((request) => request.scope)).toEqual(["pwd"]);
    expect(approvals.listApprovalGrants().map((grant) => grant.scope)).toEqual(approvedWhileSending ? ["ls"] : []);
  });

  // A transport's error message can hold the text it could not send, and that
  // text holds the link with the secret. The agent gets the reason, so the
  // secret must not be in it.
  it("keeps the secret out of the agent's error text and out of the log when the notification fails", async () => {
    const { approvals } = await loadFresh();
    let secret = "";
    approvals.registerApprovalNotifier(async (request): Promise<"telegram"> => {
      secret = request.secret;
      throw new Error(`Telegram API error 400: could not send "Approve: https://robot.example/approvals#${request.secret}"`);
    });
    const logged: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    }));

    const decision = await scopedCheck(approvals, { command: "ls" });
    spies.forEach((spy) => spy.mockRestore());

    expect(secret).toMatch(SECRET_PATTERN);
    expect(decision).toMatchObject({ outcome: "error", text: expect.stringContaining("the owner could not be asked: Telegram API error 400") });
    expect(JSON.stringify(decision)).not.toContain(secret);
    expect(logged.join("\n")).not.toContain(secret);
    expect(approvals.listPendingApprovalRequests()).toEqual([]);
  });

  it("fails the call when the notification does not finish within 30 seconds, so a stalled channel cannot hold the queue", async () => {
    const { approvals } = await loadFresh();
    vi.useFakeTimers();
    approvals.registerApprovalNotifier(() => new Promise<"telegram">(() => undefined));
    let settled = false;
    const decision = scopedCheck(approvals, { command: "ls" }).then((result) => {
      settled = true;
      return result;
    });
    // A repeated identical call is not told to wait while the notification is
    // in flight. It gets the failure of the first call, never a wait.
    let repeatSettled = false;
    const repeat = scopedCheck(approvals, { command: "ls" }).then((result) => {
      repeatSettled = true;
      return result;
    });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    expect(repeatSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await decision).toMatchObject({ outcome: "error", text: expect.stringContaining("the owner could not be asked: the notification did not finish within 30 seconds") });
    expect(await repeat).toEqual(await decision);
    expect(approvals.listPendingApprovalRequests()).toEqual([]);
  });

  it("drops the request and answers with the error when no channel can reach the owner, so the scope is not blocked", async () => {
    const { approvals } = await loadFresh();
    const notifier = vi.fn().mockRejectedValue(new Error("no channel is configured to reach the owner"));
    approvals.registerApprovalNotifier(notifier);

    const error = { outcome: "error", text: expect.stringContaining("the owner could not be asked: no channel is configured to reach the owner") };
    expect(await scopedCheck(approvals, { command: "ls" })).toMatchObject(error);
    // The request is not kept, so the same call asks again instead of waiting.
    expect(approvals.listPendingApprovalRequests()).toEqual([]);
    expect(await scopedCheck(approvals, { command: "ls" })).toMatchObject(error);
    expect(notifier).toHaveBeenCalledTimes(2);
  });

  it("answers with the error and drops the request when no notifier is registered", async () => {
    const { approvals } = await loadFresh();
    vi.stubEnv("APPROVALS_PATH", approvalsPath);
    vi.resetModules();
    const unregistered = await import("./approvals.js");

    expect(await scopedCheck(unregistered, { command: "ls" })).toMatchObject({ outcome: "error", text: expect.stringContaining("the owner could not be asked: no approval notifier is registered") });
    expect(unregistered.listPendingApprovalRequests()).toEqual([]);
  });
});

describe("approve", () => {
  it("approves nothing for an unknown request id", async () => {
    const { approvals } = await loadFresh();
    expect(await approvals.approve("0".repeat(32), "always")).toEqual({ approved: false, reason: "not_pending" });
    expect(fs.existsSync(approvalsPath)).toBe(false);
  });

  it("refuses an unknown duration", async () => {
    const { approvals } = await loadFresh();
    await expect(approvals.approve("0".repeat(32), "week" as never)).rejects.toThrow('Unknown approval duration "week".');
  });

  // The web path. The agent knows the request id, because a page it published
  // can read the list as the owner, so the id must not be accepted as a secret.
  it("approves nothing through approveWithSecret without the secret, and the request stays waiting", async () => {
    const { approvals, send } = await loadFresh();
    let secret = "";
    approvals.registerApprovalNotifier(async (request): Promise<"telegram"> => {
      secret = request.secret;
      return "telegram";
    });
    await scopedCheck(approvals, { command: "ls" });
    const [request] = approvals.listPendingApprovalRequests();

    expect(secret).toMatch(SECRET_PATTERN);
    expect(await approvals.approveWithSecret("0".repeat(10), "always")).toEqual({ approved: false, reason: "not_pending" });
    expect(await approvals.approveWithSecret(request.id, "always")).toEqual({ approved: false, reason: "not_pending" });
    // A value of the right shape that differs from the secret in its last
    // character only, so it is certainly not the secret.
    const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    const followingCharacter = alphabet[(alphabet.indexOf(secret[secret.length - 1]) + 1) % alphabet.length];
    expect(await approvals.approveWithSecret(`${secret.slice(0, -1)}${followingCharacter}`, "always")).toEqual({ approved: false, reason: "not_pending" });
    await expect(approvals.approveWithSecret(secret, "week" as never)).rejects.toThrow('Unknown approval duration "week".');
    expect(fs.existsSync(approvalsPath)).toBe(false);
    expect(approvals.listPendingApprovalRequests().map((pending) => pending.id)).toEqual([request.id]);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the secret out of the list, the agent's texts and the log", async () => {
    const { approvals, send } = await loadFresh();
    let secret = "";
    approvals.registerApprovalNotifier(async (request): Promise<"telegram"> => {
      secret = request.secret;
      return "telegram";
    });
    const logged: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    }));

    const waiting = await scopedCheck(approvals, { command: "ls" });
    const waitText = waiting.outcome === "wait" ? waiting.text : "";
    const listedRequests = approvals.listPendingApprovalRequests();
    const listed = JSON.stringify(listedRequests);
    const listedBeforeApproval = listedRequests[0];
    expect(await approvals.approveWithSecret(secret, "hour")).toMatchObject({ approved: true, grant: { scope: "ls", duration: "hour" } });
    const agentMessage = send.mock.calls.map((call) => String(call[0])).join("\n");
    spies.forEach((spy) => spy.mockRestore());

    expect(secret).toMatch(SECRET_PATTERN);
    for (const text of [waitText, listed, agentMessage, logged.join("\n"), JSON.stringify(approvals.listApprovalGrants())]) {
      expect(text).not.toContain(secret);
    }
    expect(listedRequests).toHaveLength(1);
    expect(Object.keys(listedBeforeApproval)).not.toContain("secret");
  });

  it("tells the agent not to repeat a call that a script made", async () => {
    const { approvals, send } = await loadFresh();
    await approvals.checkApproval({
      agentId: 7,
      origin: { kind: "script", scriptName: "check" },
      plugin: "myplugin",
      tool: "shell",
      approval: { parameter: "command" },
      declaredParameters: ["command"],
      declaresFileParameter: false,
      parameters: { command: "ls" },
    });
    const [request] = approvals.listPendingApprovalRequests();
    expect(request.origin).toEqual({ kind: "script", scriptName: "check" });

    expect(await approvals.approve(request.id, "hour")).toMatchObject({ approved: true });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toBe(7);
    const message = String(send.mock.calls[0][0]);
    expect(message).toBe(
      'The owner approved tool "shell" (plugin "myplugin"). This approval covers any call for command "ls", for 1 hour.\n' +
      'The call was made by script "check". Do not make this call yourself: the script makes it on its next run. ' +
      "If you were testing the script with manage_scripts run, you can run it again now.",
    );
    expect(message).not.toContain("Make the call again");
  });

  it.each([
    { duration: "once" as const, coverage: "this exact call once, and is valid for 10 minutes." },
    { duration: "hour" as const, coverage: 'any call for command "ls", for 1 hour.' },
    { duration: "day" as const, coverage: 'any call for command "ls", for 1 day.' },
    { duration: "always" as const, coverage: 'any call for command "ls", with no expiry.' },
  ])("writes the grant, removes the request and tells the requesting agent ($duration)", async ({ duration, coverage }) => {
    const { approvals, send } = await loadFresh();
    await scopedCheck(approvals, { command: "ls", note: "x".repeat(600) });
    const [request] = approvals.listPendingApprovalRequests();
    expect(request.agentId).toBe(7);

    expect(await approvals.approve(request.id, duration)).toMatchObject({ approved: true });

    expect(approvals.listPendingApprovalRequests()).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toBe(7);
    expect(send.mock.calls[0][0]).toBe(
      `The owner approved tool "shell" (plugin "myplugin"). This approval covers ${coverage}\n` +
      `Make the call again now with exactly these parameters:\n${JSON.stringify({ command: "ls", note: "x".repeat(600) }, null, 2)}\n` +
      "Then continue the task that was waiting.",
    );
  });
});
