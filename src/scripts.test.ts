import http from "http";
import { Readable } from "stream";

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Pool } from "pg";

const {
  internalFetchMock,
  internalHttpRequestMock,
  listCronEntryIdsByScriptMock,
  loadAgentMock,
  fsMkdirMock,
  fsWriteFileMock,
} = vi.hoisted(() => ({
  internalFetchMock: vi.fn(),
  internalHttpRequestMock: vi.fn(),
  listCronEntryIdsByScriptMock: vi.fn(),
  loadAgentMock: vi.fn(),
  fsMkdirMock: vi.fn(),
  fsWriteFileMock: vi.fn(),
}));

vi.mock("./internal-fetch.js", () => ({
  internalFetch: internalFetchMock,
  internalHttpRequest: internalHttpRequestMock,
}));

vi.mock("./log.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("./database.js", () => ({
  listCronEntryIdsByScript: listCronEntryIdsByScriptMock,
  loadAgent: loadAgentMock,
}));

vi.mock("fs/promises", () => ({
  default: {
    mkdir: fsMkdirMock,
    writeFile: fsWriteFileMock,
    stat: vi.fn(),
    rm: vi.fn(),
    readFile: vi.fn(),
  },
}));

import { listPendingApprovalRequests, registerApprovalNotifier } from "./approvals.js";
import {
  applyScriptEdits,
  createManageScriptsTool,
  findRunForToken,
  handleScriptToolCallRequest,
  runScriptForAgent,
} from "./scripts.js";

function asText(result: { content: Array<{ type: string; text?: string }> }): string {
  const block = result.content[0];
  if (block.type !== "text" || block.text === undefined) {
    throw new Error("Expected text content block");
  }
  return block.text;
}

function mockFetchResponse(status: number, body: string): void {
  internalFetchMock.mockResolvedValueOnce({
    status,
    text: () => Promise.resolve(body),
  });
}

function mockHttpResponse(status: number, body: string): void {
  internalHttpRequestMock.mockResolvedValueOnce({ status, body });
}

interface MockResponse {
  statusCode: number | undefined;
  body: string | undefined;
  writeHead(status: number): void;
  end(body: string): void;
}

function makeResponse(): MockResponse {
  return {
    statusCode: undefined,
    body: undefined,
    writeHead(status: number): void {
      this.statusCode = status;
    },
    end(body: string): void {
      this.body = body;
    },
  };
}

function makeRequest(body: string, headers: Record<string, string> = {}): http.IncomingMessage {
  const readable = Readable.from([Buffer.from(body)]);
  return Object.assign(readable, {
    headers: { "content-type": "application/json", ...headers },
    method: "POST",
    url: "/api/scripts/tool-call",
  }) as unknown as http.IncomingMessage;
}

async function startRunWithToken(
  agentId: number = 7,
  scriptName: string = "check",
): Promise<{ token: string; finish: () => Promise<void> }> {
  let resolveRequest: (value: { status: number; body: string }) => void = () => undefined;
  let requestBody = "";
  internalHttpRequestMock.mockImplementationOnce((_url: string, options: { body?: string }) => {
    requestBody = options.body ?? "";
    return new Promise<{ status: number; body: string }>((resolve) => {
      resolveRequest = resolve;
    });
  });
  const runPromise = runScriptForAgent(agentId, scriptName);
  await new Promise((resolve) => setImmediate(resolve));
  const parsed = JSON.parse(requestBody) as { token: string };
  return {
    token: parsed.token,
    finish: async (): Promise<void> => {
      resolveRequest({
        status: 200,
        body: JSON.stringify({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
      });
      await runPromise;
    },
  };
}

beforeEach(() => {
  internalFetchMock.mockReset();
  internalHttpRequestMock.mockReset();
  listCronEntryIdsByScriptMock.mockReset();
  listCronEntryIdsByScriptMock.mockResolvedValue([]);
  loadAgentMock.mockReset();
  fsMkdirMock.mockReset();
  fsWriteFileMock.mockReset();
});

describe("manage_scripts", () => {
  const tool = createManageScriptsTool({} as Pool, () => 7);

  it("writes a script through the write endpoint", async () => {
    const content = "#!/bin/sh\necho hello\n";
    mockFetchResponse(200, JSON.stringify({ message: "Script 'check' written successfully." }));

    const result = await tool.execute("call-1", { action: "write", name: "check", content });

    expect(asText(result)).toBe("Script 'check' written successfully.");
    expect(internalFetchMock).toHaveBeenCalledWith(
      "http://plugin-runner:3003/scripts/write",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "check", content }),
      },
    );
  });

  it("reads a script's content and reports a missing script as a tool error", async () => {
    const content = "#!/bin/sh\necho hello\n";
    mockFetchResponse(200, JSON.stringify({ content }));

    const result = await tool.execute("call-1", { action: "read", name: "check" });

    expect(asText(result)).toBe(content);
    expect(internalFetchMock).toHaveBeenCalledWith(
      "http://plugin-runner:3003/scripts/read",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "check" }),
      },
    );

    mockFetchResponse(404, JSON.stringify({ error: 'Script "check" not found' }));
    const missing = await tool.execute("call-2", { action: "read", name: "check" });
    expect(asText(missing)).toBe('Error: Script "check" not found');
  });

  it("runs a script with the default 30 second timeout, sends a run token, and formats the result", async () => {
    mockHttpResponse(200, JSON.stringify({ exitCode: 0, stdout: "all good\n", stderr: "note\n", timedOut: false }));

    const result = await tool.execute("call-1", { action: "run", name: "check" });
    const response = asText(result);

    expect(response).toContain("exited with code 0");
    expect(response).toContain("all good");
    expect(response).toContain("note");
    expect(internalHttpRequestMock).toHaveBeenCalledWith(
      "http://plugin-runner:3003/scripts/run",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        timeoutMs: (30 + 60) * 1000,
      }),
    );
    const options = internalHttpRequestMock.mock.calls[0][1] as { body: string };
    const body = JSON.parse(options.body) as { name: string; timeoutSeconds: number; token: string };
    expect(body.name).toBe("check");
    expect(body.timeoutSeconds).toBe(30);
    expect(body.token).toMatch(/^[0-9a-f]{64}$/);
    expect(findRunForToken(body.token)).toBeUndefined();
  });

  it("reports a non-zero exit as a failure and passes a custom timeout", async () => {
    mockHttpResponse(200, JSON.stringify({ exitCode: 2, stdout: "", stderr: "boom\n", timedOut: false }));

    const result = await tool.execute("call-1", { action: "run", name: "check", timeout_seconds: 300 });
    const response = asText(result);

    expect(response).toContain("failed with exit code 2");
    expect(response).toContain("boom");
    expect(internalHttpRequestMock).toHaveBeenCalledWith(
      "http://plugin-runner:3003/scripts/run",
      expect.objectContaining({
        timeoutMs: (300 + 60) * 1000,
      }),
    );
    const options = internalHttpRequestMock.mock.calls[0][1] as { body: string };
    expect(JSON.parse(options.body)).toMatchObject({ name: "check", timeoutSeconds: 300 });
  });

  it("reports a 409 as a clear tool error", async () => {
    mockHttpResponse(409, JSON.stringify({ error: 'Script "check" is already running' }));

    const result = await tool.execute("call-1", { action: "run", name: "check" });

    expect(asText(result)).toBe('Error: Script "check" is already running');
  });

  it.each([0, 301, -1, 30.5])("rejects timeout_seconds %d without calling plugin-runner", async (timeoutSeconds) => {
    const result = await tool.execute("call-1", { action: "run", name: "check", timeout_seconds: timeoutSeconds });
    expect(asText(result)).toContain("timeout_seconds");
    expect(internalHttpRequestMock).not.toHaveBeenCalled();
  });

  it("lists script names", async () => {
    mockFetchResponse(200, JSON.stringify({ scripts: ["alpha", "beta"] }));

    const result = await tool.execute("call-1", { action: "list" });

    const response = asText(result);
    expect(response).toContain("alpha");
    expect(response).toContain("beta");
    expect(internalFetchMock).toHaveBeenCalledWith("http://plugin-runner:3003/scripts");
  });

  it("deletes a script and reports a busy delete as a tool error", async () => {
    mockFetchResponse(200, JSON.stringify({ message: "Script 'check' deleted successfully." }));
    const deleted = await tool.execute("call-1", { action: "delete", name: "check" });
    expect(asText(deleted)).toBe("Script 'check' deleted successfully.");
    expect(internalFetchMock).toHaveBeenCalledWith(
      "http://plugin-runner:3003/scripts/delete",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "check" }),
      },
    );

    mockFetchResponse(409, JSON.stringify({ error: 'Script "check" is already running' }));
    const busy = await tool.execute("call-2", { action: "delete", name: "check" });
    expect(asText(busy)).toBe('Error: Script "check" is already running');
  });

  it("refuses to delete a script referenced by cron entries and names their ids", async () => {
    listCronEntryIdsByScriptMock.mockResolvedValueOnce([3, 7]);

    const result = await tool.execute("call-1", { action: "delete", name: "check" });

    expect(asText(result)).toContain("cron entries 3, 7");
    expect(internalFetchMock).not.toHaveBeenCalled();
  });

  it("edits a script by reading, applying literal edits, and writing", async () => {
    const content = "#!/bin/sh\necho old\n";
    mockFetchResponse(200, JSON.stringify({ content }));
    mockFetchResponse(200, JSON.stringify({ message: "Script 'check' written successfully." }));

    const result = await tool.execute("call-1", {
      action: "edit",
      name: "check",
      edits: [{ old_text: "old", new_text: "new" }],
    });

    expect(asText(result)).toBe("Script 'check' edited: 1 replacements.");
    expect(internalFetchMock).toHaveBeenNthCalledWith(1, "http://plugin-runner:3003/scripts/read", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "check" }),
    });
    expect(internalFetchMock).toHaveBeenNthCalledWith(2, "http://plugin-runner:3003/scripts/write", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "check", content: "#!/bin/sh\necho new\n" }),
    });
  });

  it("does not write anything when an edit fails", async () => {
    mockFetchResponse(200, JSON.stringify({ content: "one two two" }));

    const result = await tool.execute("call-1", {
      action: "edit",
      name: "check",
      edits: [{ old_text: "one", new_text: "1" }, { old_text: "two", new_text: "2" }],
    });

    expect(asText(result)).toContain("Edit at index 1");
    expect(asText(result)).toContain("multiple times");
    expect(internalFetchMock).toHaveBeenCalledTimes(1);
  });

  it("appends a syntax warning to write and edit success messages", async () => {
    const syntaxError = "SyntaxError: invalid syntax";
    mockFetchResponse(200, JSON.stringify({ message: "Script 'check' written successfully.", syntaxError }));

    const written = await tool.execute("call-1", { action: "write", name: "check", content: "#!/bin/sh\n" });
    expect(asText(written)).toContain("Script 'check' written successfully.");
    expect(asText(written)).toContain("Warning");
    expect(asText(written)).toContain(syntaxError);

    mockFetchResponse(200, JSON.stringify({ content: "old" }));
    mockFetchResponse(200, JSON.stringify({ message: "Script 'check' written successfully.", syntaxError }));

    const edited = await tool.execute("call-2", {
      action: "edit",
      name: "check",
      edits: [{ old_text: "old", new_text: "new" }],
    });
    expect(asText(edited)).toContain("Script 'check' edited: 1 replacements.");
    expect(asText(edited)).toContain("Warning");
    expect(asText(edited)).toContain(syntaxError);
  });

  it("includes the required authoring guidance in help", async () => {
    const help = asText(await tool.execute("call-1", { action: "help" }));

    expect(help).toContain("edit: name, edits");
    expect(help).toContain("read: name. Returns the script's content.");
    expect(help).toContain("#!/usr/bin/env -S uv run --script");
    expect(help).toContain("# /// script");
    expect(help).toContain("persistent data directory");
    expect(help).toContain("no parameters");
    expect(help).toContain("secrets");
    expect(help).toContain("stdout is the message to the agent");
    expect(help).toContain("Print nothing when there is nothing to report");
    expect(help).toContain("a cron run of this script would not notify the agent");
    expect(help).toContain("non-zero exit is reported as a failure");
    expect(help).toContain("1 MB");
    expect(help).toContain("STAVROBOT_API_URL");
    expect(help).toContain("STAVROBOT_TOKEN");
    expect(help).toContain("/api/scripts/tool-call");
    expect(help).toContain("pending");
    expect(help).toContain("HTTP 409");
  });
});

describe("applyScriptEdits", () => {
  it("applies edits in order against earlier results and treats replacement text literally", () => {
    const outcome = applyScriptEdits("alpha beta\n", [
      { old_text: "alpha", new_text: "beta" },
      { old_text: "beta beta", new_text: "$& $1" },
    ]);

    expect(outcome).toEqual({ content: "$& $1\n" });
  });

  it("names the zero-match edit index", () => {
    const outcome = applyScriptEdits("alpha", [
      { old_text: "alpha", new_text: "beta" },
      { old_text: "missing", new_text: "x" },
    ]);

    expect(outcome).toEqual({ error: "Edit at index 1: old_text matched zero times; it must occur exactly once." });
  });

  it("names the multiple-match edit index", () => {
    const outcome = applyScriptEdits("a a", [{ old_text: "a", new_text: "b" }]);

    expect(outcome).toEqual({ error: "Edit at index 0: old_text matched multiple times; it must occur exactly once." });
  });

  it("detects overlapping multiple matches", () => {
    const outcome = applyScriptEdits("aaa", [{ old_text: "aa", new_text: "b" }]);

    expect(outcome).toEqual({ error: "Edit at index 0: old_text matched multiple times; it must occur exactly once." });
  });

  it("rejects an empty edits array", () => {
    expect(applyScriptEdits("alpha", [])).toEqual({ error: "edits must not be empty." });
  });
});

describe("runScriptForAgent", () => {
  it("returns a structured error when plugin-runner cannot be reached", async () => {
    internalHttpRequestMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));

    const result = await runScriptForAgent(7, "check");

    expect(result.exitCode).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.error).toContain("Could not reach plugin-runner");
  });

  it("reports the HTTP status on a refusal", async () => {
    mockHttpResponse(409, JSON.stringify({ error: 'Script "check" is already running' }));

    const result = await runScriptForAgent(7, "check");

    expect(result.errorStatus).toBe(409);
    expect(result.error).toBe('Script "check" is already running');
  });
});

describe("handleScriptToolCallRequest", () => {
  const pool = {} as Pool;

  function fakeAgent(agentId: number, allowedPlugins: string[]): unknown {
    return {
      id: agentId,
      name: `agent-${agentId}`,
      systemPrompt: "",
      allowedTools: ["*"],
      allowedPlugins,
      createdAt: new Date(),
    };
  }

  it("returns 401 without detail when there is no token", async () => {
    const response = makeResponse();
    await handleScriptToolCallRequest(makeRequest("{}"), response as unknown as http.ServerResponse, pool);

    expect(response.statusCode).toBe(401);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ error: "Unauthorized" });
    expect(loadAgentMock).not.toHaveBeenCalled();
  });

  it("returns the tool output as JSON for a live token and rejects the token once the run ends", async () => {
    const { token, finish } = await startRunWithToken(7);
    expect(findRunForToken(token)).toEqual({ agentId: 7, scriptName: "check" });
    loadAgentMock.mockResolvedValueOnce(fakeAgent(7, ["*"]));
    mockFetchResponse(200, JSON.stringify({ name: "myplugin", permissions: ["*"], tools: [{ name: "mytool", parameters: {} }] }));
    mockFetchResponse(200, JSON.stringify({
      success: true,
      output: "hello",
      files: [{ filename: "report.txt", data: Buffer.from("secret").toString("base64") }],
    }));

    const response = makeResponse();
    await handleScriptToolCallRequest(
      makeRequest(JSON.stringify({ plugin: "myplugin", tool: "mytool", parameters: { a: 1 } }), {
        authorization: `Bearer ${token}`,
      }),
      response as unknown as http.ServerResponse,
      pool,
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ output: "hello" });
    expect(fsMkdirMock).not.toHaveBeenCalled();
    expect(fsWriteFileMock).not.toHaveBeenCalled();

    await finish();
    expect(findRunForToken(token)).toBeUndefined();

    const expiredResponse = makeResponse();
    await handleScriptToolCallRequest(
      makeRequest(JSON.stringify({ plugin: "myplugin", tool: "mytool", parameters: {} }), {
        authorization: `Bearer ${token}`,
      }),
      expiredResponse as unknown as http.ServerResponse,
      pool,
    );
    expect(expiredResponse.statusCode).toBe(401);
    expect(JSON.parse(expiredResponse.body ?? "{}")).toEqual({ error: "Unauthorized" });
  });

  it("refuses a subagent-bound token for a plugin outside the agent's allowed_plugins", async () => {
    const { token, finish } = await startRunWithToken(2);
    loadAgentMock.mockResolvedValueOnce(fakeAgent(2, ["weather.get_forecast"]));

    const response = makeResponse();
    await handleScriptToolCallRequest(
      makeRequest(JSON.stringify({ plugin: "calendar", tool: "list_events", parameters: {} }), {
        authorization: `Bearer ${token}`,
      }),
      response as unknown as http.ServerResponse,
      pool,
    );

    expect(response.statusCode).toBe(403);
    expect(JSON.parse(response.body ?? "{}")).toEqual({
      error: "Plugin 'calendar' (tool 'list_events') is not in this agent's allowed plugins.",
    });
    expect(internalFetchMock).not.toHaveBeenCalled();
    await finish();
  });

  it("refuses a disabled plugin and a tool outside its permissions", async () => {
    const { token, finish } = await startRunWithToken(7);
    loadAgentMock.mockResolvedValue(fakeAgent(7, ["*"]));

    mockFetchResponse(200, JSON.stringify({ name: "myplugin", permissions: [] }));
    const disabledResponse = makeResponse();
    await handleScriptToolCallRequest(
      makeRequest(JSON.stringify({ plugin: "myplugin", tool: "mytool", parameters: {} }), {
        authorization: `Bearer ${token}`,
      }),
      disabledResponse as unknown as http.ServerResponse,
      pool,
    );
    expect(disabledResponse.statusCode).toBe(403);
    expect(JSON.parse(disabledResponse.body ?? "{}")).toEqual({ error: "Plugin 'myplugin' not found." });

    mockFetchResponse(200, JSON.stringify({ name: "myplugin", permissions: ["other"] }));
    const notPermittedResponse = makeResponse();
    await handleScriptToolCallRequest(
      makeRequest(JSON.stringify({ plugin: "myplugin", tool: "mytool", parameters: {} }), {
        authorization: `Bearer ${token}`,
      }),
      notPermittedResponse as unknown as http.ServerResponse,
      pool,
    );
    expect(notPermittedResponse.statusCode).toBe(403);
    expect(JSON.parse(notPermittedResponse.body ?? "{}")).toEqual({
      error: "Tool 'mytool' not found on plugin 'myplugin'.",
    });
    expect(internalFetchMock).toHaveBeenCalledTimes(2);
    await finish();
  });

  it("does not run an approval-gated tool without a grant and returns the pending status", async () => {
    const { token, finish } = await startRunWithToken(7);
    loadAgentMock.mockResolvedValueOnce(fakeAgent(7, ["*"]));
    registerApprovalNotifier(async (): Promise<"telegram"> => "telegram");
    mockFetchResponse(200, JSON.stringify({
      name: "myplugin",
      permissions: ["*"],
      tools: [{ name: "mytool", parameters: {}, approval: {} }],
    }));

    const response = makeResponse();
    await handleScriptToolCallRequest(
      makeRequest(JSON.stringify({ plugin: "myplugin", tool: "mytool", parameters: { command: "ls" } }), {
        authorization: `Bearer ${token}`,
      }),
      response as unknown as http.ServerResponse,
      pool,
    );

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body ?? "{}").error).toContain("Not run yet");
    expect(internalFetchMock).toHaveBeenCalledTimes(1);
    expect(listPendingApprovalRequests().find((request) => request.plugin === "myplugin" && request.tool === "mytool")?.origin).toEqual({
      kind: "script",
      scriptName: "check",
    });
    await finish();
  });

  it("refuses async tools, MCP tools, and tools with a file parameter", async () => {
    const { token, finish } = await startRunWithToken(7);
    loadAgentMock.mockResolvedValue(fakeAgent(7, ["*"]));

    mockFetchResponse(200, JSON.stringify({
      name: "myplugin",
      permissions: ["*"],
      tools: [{ name: "mytool", async: true, parameters: {} }],
    }));
    const asyncResponse = makeResponse();
    await handleScriptToolCallRequest(
      makeRequest(JSON.stringify({ plugin: "myplugin", tool: "mytool", parameters: {} }), {
        authorization: `Bearer ${token}`,
      }),
      asyncResponse as unknown as http.ServerResponse,
      pool,
    );
    expect(asyncResponse.statusCode).toBe(403);
    expect(JSON.parse(asyncResponse.body ?? "{}").error).toContain("asynchronous");

    mockFetchResponse(200, JSON.stringify({
      name: "mcp-plugin",
      type: "mcp",
      permissions: ["*"],
      tools: [{ name: "mytool", async: true, parameters: {} }],
    }));
    const mcpResponse = makeResponse();
    await handleScriptToolCallRequest(
      makeRequest(JSON.stringify({ plugin: "mcp-plugin", tool: "mytool", parameters: {} }), {
        authorization: `Bearer ${token}`,
      }),
      mcpResponse as unknown as http.ServerResponse,
      pool,
    );
    expect(mcpResponse.statusCode).toBe(403);
    expect(JSON.parse(mcpResponse.body ?? "{}").error).toContain("asynchronous");

    mockFetchResponse(200, JSON.stringify({
      name: "file-plugin",
      permissions: ["*"],
      tools: [{ name: "mytool", parameters: { upload: { type: "file" } } }],
    }));
    const fileResponse = makeResponse();
    await handleScriptToolCallRequest(
      makeRequest(JSON.stringify({ plugin: "file-plugin", tool: "mytool", parameters: { upload: "/tmp/x" } }), {
        authorization: `Bearer ${token}`,
      }),
      fileResponse as unknown as http.ServerResponse,
      pool,
    );
    expect(fileResponse.statusCode).toBe(403);
    expect(JSON.parse(fileResponse.body ?? "{}").error).toContain("file parameter");
    expect(internalFetchMock).toHaveBeenCalledTimes(3);
    await finish();
  });

  it("rejects a body over 1 MiB with 413", async () => {
    const { token, finish } = await startRunWithToken(7);
    const hugeBody = `{"plugin":"myplugin","tool":"mytool","parameters":{"x":"${"a".repeat(1024 * 1024)}"}}`;

    const response = makeResponse();
    await handleScriptToolCallRequest(
      makeRequest(hugeBody, { authorization: `Bearer ${token}` }),
      response as unknown as http.ServerResponse,
      pool,
    );

    expect(response.statusCode).toBe(413);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ error: "Request body too large" });
    expect(loadAgentMock).not.toHaveBeenCalled();
    await finish();
  });

  it("refuses an agent id with no row", async () => {
    const { token, finish } = await startRunWithToken(99);
    loadAgentMock.mockResolvedValueOnce(null);

    const response = makeResponse();
    await handleScriptToolCallRequest(
      makeRequest(JSON.stringify({ plugin: "myplugin", tool: "mytool", parameters: {} }), {
        authorization: `Bearer ${token}`,
      }),
      response as unknown as http.ServerResponse,
      pool,
    );

    expect(response.statusCode).toBe(403);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ error: "Agent 99 not found." });
    expect(internalFetchMock).not.toHaveBeenCalled();
    await finish();
  });
});
