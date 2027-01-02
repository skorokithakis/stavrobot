import http from "http";
import type { AddressInfo } from "net";
import { Readable } from "stream";

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Pool } from "pg";

const {
  internalFetchMock,
  internalHttpRequestMock,
  listCronEntryIdsByScriptMock,
  loadAgentMock,
  getMainAgentIdMock,
  pgClientConstructorMock,
  pgClientConnectMock,
  pgClientQueryMock,
  pgClientEndMock,
  fsMkdirMock,
  fsWriteFileMock,
  llmPromptMock,
} = vi.hoisted(() => ({
  internalFetchMock: vi.fn(),
  internalHttpRequestMock: vi.fn(),
  listCronEntryIdsByScriptMock: vi.fn(),
  loadAgentMock: vi.fn(),
  getMainAgentIdMock: vi.fn(),
  pgClientConstructorMock: vi.fn(),
  pgClientConnectMock: vi.fn(),
  pgClientQueryMock: vi.fn(),
  pgClientEndMock: vi.fn(),
  fsMkdirMock: vi.fn(),
  fsWriteFileMock: vi.fn(),
  llmPromptMock: vi.fn(),
}));

vi.mock("./internal-fetch.js", () => ({
  internalFetch: internalFetchMock,
  internalHttpRequest: internalHttpRequestMock,
}));

vi.mock("./log.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("./llm.js", () => ({
  runStatelessPrompt: llmPromptMock,
  resolveConfiguredModel: vi.fn(),
}));

vi.mock("./database.js", () => ({
  listCronEntryIdsByScript: listCronEntryIdsByScriptMock,
  loadAgent: loadAgentMock,
  getMainAgentId: getMainAgentIdMock,
  listCronEntries: vi.fn(),
  deleteCronEntry: vi.fn(),
}));

vi.mock("./queue.js", () => ({ enqueueMessage: vi.fn() }));

vi.mock("pg", () => {
  class Client {
    constructor(config: unknown) {
      pgClientConstructorMock(config);
    }
    async connect(): Promise<void> {
      await pgClientConnectMock();
    }
    async query(sql: string, params?: unknown[]): Promise<unknown> {
      return pgClientQueryMock(sql, params);
    }
    async end(): Promise<void> {
      await pgClientEndMock();
    }
  }
  return { default: { Client }, Client };
});

vi.mock("fs/promises", () => ({
  default: {
    mkdir: fsMkdirMock,
    writeFile: fsWriteFileMock,
    stat: vi.fn(),
    rm: vi.fn(),
    readFile: vi.fn(),
  },
}));

import { filterToolsForSubagent } from "./agent/plugins.js";
import { listPendingApprovalRequests, registerApprovalNotifier } from "./approvals.js";
import type { Config } from "./config.js";
import { createAppServer } from "./index.js";
import { log } from "./log.js";
import { runScriptCronEntry, type ScheduledEntry } from "./scheduler.js";
import {
  applyScriptEdits,
  createManageScriptsTool,
  findRunForToken,
  handleScriptLlmRequest,
  handleScriptSqlRequest,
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
  destroyed: boolean;
  writableEnded: boolean;
  writeHead(status: number): void;
  end(body: string): void;
}

function makeResponse(): MockResponse {
  return {
    statusCode: undefined,
    body: undefined,
    destroyed: false,
    writableEnded: false,
    writeHead(status: number): void {
      this.statusCode = status;
    },
    end(body: string): void {
      this.body = body;
      this.writableEnded = true;
    },
  };
}

function makeRequest(
  body: string,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): http.IncomingMessage {
  const readable = Readable.from([Buffer.from(body)]);
  return Object.assign(readable, {
    headers: { "content-type": "application/json", ...headers },
    method: "POST",
    url: "/api/scripts/tool-call",
    signal: signal ?? new AbortController().signal,
  }) as unknown as http.IncomingMessage;
}

async function listenServer(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function postSqlViaRoute(
  baseUrl: string,
  token: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${baseUrl}/api/scripts/sql`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function makeScheduledEntry(agentId: number, script: string): ScheduledEntry {
  return {
    id: 5,
    agentId,
    note: "Check.",
    nextFireAt: new Date(),
    cronExpression: "0 9 * * *",
    script,
    timeoutSeconds: 30,
  };
}

async function startPendingRun(
  trigger: () => Promise<unknown>,
): Promise<{ token: string; finish: () => Promise<void> }> {
  let resolveRequest: (value: { status: number; body: string }) => void = () => undefined;
  let requestBody = "";
  internalHttpRequestMock.mockImplementationOnce((_url: string, options: { body?: string }) => {
    requestBody = options.body ?? "";
    return new Promise<{ status: number; body: string }>((resolve) => {
      resolveRequest = resolve;
    });
  });
  const triggerPromise = trigger();
  await new Promise((resolve) => setImmediate(resolve));
  const parsed = JSON.parse(requestBody) as { token: string };
  return {
    token: parsed.token,
    finish: async (): Promise<void> => {
      resolveRequest({
        status: 200,
        body: JSON.stringify({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
      });
      await triggerPromise;
    },
  };
}

async function startRunWithToken(
  agentId: number = 7,
  scriptName: string = "check",
  timeoutSeconds?: number,
): Promise<{ token: string; finish: () => Promise<void> }> {
  return startPendingRun(() =>
    runScriptForAgent(
      agentId,
      scriptName,
      timeoutSeconds === undefined ? {} : { timeoutSeconds },
    ));
}

beforeEach(() => {
  internalFetchMock.mockReset();
  internalHttpRequestMock.mockReset();
  listCronEntryIdsByScriptMock.mockReset();
  listCronEntryIdsByScriptMock.mockResolvedValue([]);
  loadAgentMock.mockReset();
  getMainAgentIdMock.mockReset();
  getMainAgentIdMock.mockReturnValue(1);
  pgClientConstructorMock.mockReset();
  pgClientConnectMock.mockReset();
  pgClientConnectMock.mockResolvedValue(undefined);
  pgClientQueryMock.mockReset();
  pgClientQueryMock.mockResolvedValue({ rows: [{ pg_cancel_backend: true }], rowCount: 1 });
  pgClientEndMock.mockReset();
  pgClientEndMock.mockResolvedValue(undefined);
  fsMkdirMock.mockReset();
  fsWriteFileMock.mockReset();
  llmPromptMock.mockReset();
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
    expect(help).toContain("import the bundled standard-library-only stavrobot module");
    expect(help).toContain("stavrobot.sql");
    expect(help).toContain("stavrobot.llm");
    expect(help).toContain("stavrobot.plugin");
    expect(help).toContain("/api/scripts/llm");
    expect(help).toContain("draft-07");
    expect(help).toContain("raw JSON");
    expect(help).toContain("HTTP 403");
    expect(help).toContain("HTTP 502");
    expect(help).toContain("1 MiB");
    expect(help).toContain("1-300");
    expect(help).toContain("import stavrobot");
    expect(help).toContain("requests.post");
  });

  it("advertises all three script calls and the Python helpers in the tool description", () => {
    expect(tool.description).toContain("stateless model calls");
    expect(tool.description).toContain("bundled stavrobot module");
    expect(tool.description).toContain("sql, llm, plugin");
    expect(tool.description).toContain("per-run token and run timeout");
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

describe("handleScriptSqlRequest", () => {
  interface SqlClientMock {
    query: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  }

  function makeSqlClient(
    queryImpl?: (sql: string, params: unknown[]) => Promise<unknown>,
  ): SqlClientMock {
    const query = queryImpl === undefined ? vi.fn() : vi.fn().mockImplementation(queryImpl);
    return { query, release: vi.fn() };
  }

  function makeSqlClientForQueries(
    execute: (sql: string, params: unknown[]) => Promise<unknown>,
    backendPid = 4242,
  ): SqlClientMock {
    return makeSqlClient((sql, params) => {
      if (sql.includes("pg_backend_pid()")) {
        return Promise.resolve({ rows: [{ pid: backendPid }], rowCount: 1 });
      }
      return execute(sql, params);
    });
  }

  function makeSqlPool(
    client: SqlClientMock,
    options: Record<string, unknown> = {},
  ): { pool: Pool; connect: ReturnType<typeof vi.fn> } {
    const connect = vi.fn().mockResolvedValue(client);
    return { pool: { connect, options } as unknown as Pool, connect };
  }

  async function postScriptSql(token: string, body: unknown, pool: Pool): Promise<MockResponse> {
    const response = makeResponse();
    await handleScriptSqlRequest(
      makeRequest(JSON.stringify(body), { authorization: `Bearer ${token}` }),
      response as unknown as http.ServerResponse,
      pool,
    );
    return response;
  }

  function makeBlockedSqlClient(backendPid: number): {
    client: SqlClientMock;
    blockedStarted: Promise<void>;
    rejectBlocked: (error: unknown) => void;
  } {
    let rejectBlocked: (error: unknown) => void = () => undefined;
    let signalBlocked: () => void = () => undefined;
    const blockedStarted = new Promise<void>((resolve) => {
      signalBlocked = resolve;
    });
    const client = makeSqlClientForQueries(() => {
      signalBlocked();
      return new Promise<unknown>((_resolve, reject) => {
        rejectBlocked = reject;
      });
    }, backendPid);
    return { client, blockedStarted, rejectBlocked: (error) => rejectBlocked(error) };
  }

  function mockCancelRejectingBlockedQuery(
    rejectBlocked: (error: unknown) => void,
    recordedPid: (pid: unknown) => void,
  ): void {
    pgClientQueryMock.mockImplementation((sql: string, params?: unknown[]) => {
      if (sql !== "SELECT pg_cancel_backend($1)") {
        return Promise.reject(new Error(`Unexpected cancellation query: ${sql}`));
      }
      recordedPid(params?.[0]);
      rejectBlocked(Object.assign(new Error("canceling statement due to user request"), { code: "57014" }));
      return Promise.resolve({ rows: [{ pg_cancel_backend: true }], rowCount: 1 });
    });
  }

  it("executes bound-parameter reads and writes for a main-agent token and discards each connection", async () => {
    const { token, finish } = await startRunWithToken(1, "sql-report");
    const client = makeSqlClientForQueries((sql) => {
      if (sql.startsWith("SELECT")) {
        return Promise.resolve({ rows: [{ name: "alpha" }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 2 });
    });
    const { pool } = makeSqlPool(client);

    const readResponse = makeResponse();
    await handleScriptSqlRequest(
      makeRequest(JSON.stringify({ sql: " SELECT name FROM widgets WHERE name = $1 ", params: ["alpha"] }), {
        authorization: `Bearer ${token}`,
      }),
      readResponse as unknown as http.ServerResponse,
      pool,
    );

    expect(readResponse.statusCode).toBe(200);
    expect(JSON.parse(readResponse.body ?? "{}")).toEqual({ rowCount: 1, rows: [{ name: "alpha" }] });
    expect(client.query).toHaveBeenCalledWith(
      "SELECT name FROM widgets WHERE name = $1",
      ["alpha"],
    );
    expect(client.query).toHaveBeenCalledWith(
      "SELECT pg_backend_pid() AS pid, set_config('statement_timeout', $1, false) AS statement_timeout",
      [expect.stringMatching(/^\d+$/)],
    );

    const writeResponse = makeResponse();
    await handleScriptSqlRequest(
      makeRequest(
        JSON.stringify({ sql: "UPDATE widgets SET name = $1 WHERE name = $2", params: ["beta", "alpha"] }),
        { authorization: `Bearer ${token}` },
      ),
      writeResponse as unknown as http.ServerResponse,
      pool,
    );

    expect(writeResponse.statusCode).toBe(200);
    expect(JSON.parse(writeResponse.body ?? "{}")).toEqual({ rowCount: 2, rows: [] });
    expect(client.query).toHaveBeenCalledWith(
      "UPDATE widgets SET name = $1 WHERE name = $2",
      ["beta", "alpha"],
    );
    expect(client.release).toHaveBeenCalledTimes(2);
    expect(client.release).toHaveBeenNthCalledWith(1, true);
    expect(client.release).toHaveBeenNthCalledWith(2, true);
    await finish();
  });

  it.each([
    { description: "no script grants", agent: { allowedTools: [] } },
    { description: "a grant for another script", agent: { allowedTools: ["manage_scripts.other"] } },
    { description: "malformed grant entries", agent: { allowedTools: ["manage_scripts.Bad", "manage_scripts.sql-report.extra"] } },
    { description: "a missing agent row", agent: null },
  ])("rejects a subagent run token with $description before reading SQL or acquiring a connection", async ({ agent }) => {
    loadAgentMock.mockResolvedValueOnce(agent);
    const { token, finish } = await startRunWithToken(2, "sql-report");
    const client = makeSqlClient();
    const { pool, connect } = makeSqlPool(client);

    const response = await postScriptSql(token, { sql: "DELETE FROM widgets" }, pool);

    expect(response.statusCode).toBe(403);
    expect(JSON.parse(response.body ?? "{}")).toEqual({
      error: "Only the main agent or a subagent granted this script can execute SQL from a script.",
    });
    expect(connect).not.toHaveBeenCalled();
    expect(client.query).not.toHaveBeenCalled();
    await finish();
  });

  it("rejects missing and expired tokens without acquiring a connection", async () => {
    const client = makeSqlClient();
    const { pool, connect } = makeSqlPool(client);

    const missingResponse = makeResponse();
    await handleScriptSqlRequest(
      makeRequest(JSON.stringify({ sql: "SELECT 1" })),
      missingResponse as unknown as http.ServerResponse,
      pool,
    );
    expect(missingResponse.statusCode).toBe(401);
    expect(JSON.parse(missingResponse.body ?? "{}")).toEqual({ error: "Unauthorized" });

    const { token, finish } = await startRunWithToken(1, "sql-report");
    await finish();

    const expiredResponse = makeResponse();
    await handleScriptSqlRequest(
      makeRequest(JSON.stringify({ sql: "SELECT 1" }), { authorization: `Bearer ${token}` }),
      expiredResponse as unknown as http.ServerResponse,
      pool,
    );
    expect(expiredResponse.statusCode).toBe(401);
    expect(JSON.parse(expiredResponse.body ?? "{}")).toEqual({ error: "Unauthorized" });
    expect(connect).not.toHaveBeenCalled();
    expect(client.query).not.toHaveBeenCalled();
  });

  it("validates SQL and params before acquiring a connection", async () => {
    const { token, finish } = await startRunWithToken(1, "sql-report");
    const client = makeSqlClient();
    const { pool, connect } = makeSqlPool(client);

    const cases: Array<{ body: unknown; error: string }> = [
      { body: {}, error: '"sql" must be a non-empty string' },
      { body: { sql: "   " }, error: '"sql" must be a non-empty string' },
      { body: { sql: "SELECT 1", params: "not-an-array" }, error: '"params" must be an array when present' },
    ];
    for (const testCase of cases) {
      const response = makeResponse();
      await handleScriptSqlRequest(
        makeRequest(JSON.stringify(testCase.body), { authorization: `Bearer ${token}` }),
        response as unknown as http.ServerResponse,
        pool,
      );
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body ?? "{}")).toEqual({ error: testCase.error });
    }
    expect(connect).not.toHaveBeenCalled();
    expect(client.query).not.toHaveBeenCalled();
    await finish();
  });

  it("rechecks the token after waiting for a connection and discards the client when the run has ended", async () => {
    const { token, finish } = await startRunWithToken(1, "sql-report");
    const client = makeSqlClient();
    let resolveConnect: (value: SqlClientMock) => void = () => undefined;
    let signalConnectStarted: () => void = () => undefined;
    const connectStarted = new Promise<void>((resolve) => {
      signalConnectStarted = resolve;
    });
    const pool = {
      connect: vi.fn(() => {
        signalConnectStarted();
        return new Promise<SqlClientMock>((resolve) => {
          resolveConnect = resolve;
        });
      }),
      options: {},
    } as unknown as Pool;

    const response = makeResponse();
    const pending = handleScriptSqlRequest(
      makeRequest(JSON.stringify({ sql: "SELECT 1" }), { authorization: `Bearer ${token}` }),
      response as unknown as http.ServerResponse,
      pool,
    );
    await connectStarted;
    await finish();
    resolveConnect(client);
    await pending;

    expect(response.statusCode).toBe(401);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ error: "Unauthorized" });
    expect(client.query).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it("rechecks the token after the setup query and skips the SQL when the run ends", async () => {
    const { token, finish } = await startRunWithToken(1, "sql-report");
    let resolveSetup: (value: unknown) => void = () => undefined;
    let signalSetupStarted: () => void = () => undefined;
    const setupStarted = new Promise<void>((resolve) => {
      signalSetupStarted = resolve;
    });
    const client = makeSqlClient(() => {
      signalSetupStarted();
      return new Promise<unknown>((resolve) => {
        resolveSetup = resolve;
      });
    });
    const { pool } = makeSqlPool(client);

    const response = makeResponse();
    const pending = handleScriptSqlRequest(
      makeRequest(JSON.stringify({ sql: "SELECT 1" }), { authorization: `Bearer ${token}` }),
      response as unknown as http.ServerResponse,
      pool,
    );
    await setupStarted;
    await finish();
    resolveSetup({ rows: [{ pid: 4242 }], rowCount: 1 });
    await pending;

    expect(response.statusCode).toBe(401);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ error: "Unauthorized" });
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it("returns the database error and discards the connection when the query fails", async () => {
    const { token, finish } = await startRunWithToken(1, "sql-report");
    const queryError = Object.assign(new Error('relation "missing" does not exist'), { code: "42P01" });
    const client = makeSqlClientForQueries(() => Promise.reject(queryError));
    const { pool } = makeSqlPool(client);

    const response = makeResponse();
    await handleScriptSqlRequest(
      makeRequest(JSON.stringify({ sql: "SELECT * FROM missing" }), { authorization: `Bearer ${token}` }),
      response as unknown as http.ServerResponse,
      pool,
    );

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ error: 'relation "missing" does not exist' });
    expect(client.release).toHaveBeenCalledWith(true);
    await finish();
  });

  it("cancels a blocked write when the run ends and discards the connection", async () => {
    const { token, finish } = await startRunWithToken(1, "sql-report");
    const { client, blockedStarted, rejectBlocked } = makeBlockedSqlClient(4242);
    const { pool, connect } = makeSqlPool(client, {
      host: "db",
      port: 5432,
      user: "app",
      password: "secret",
      database: "stavrobot",
    });
    let cancelledPid: unknown;
    mockCancelRejectingBlockedQuery(rejectBlocked, (pid) => {
      cancelledPid = pid;
    });

    const response = makeResponse();
    const pending = handleScriptSqlRequest(
      makeRequest(
        JSON.stringify({ sql: "UPDATE widgets SET name = 'x' WHERE id = $1", params: [1] }),
        { authorization: `Bearer ${token}` },
      ),
      response as unknown as http.ServerResponse,
      pool,
    );
    await blockedStarted;
    await finish();
    await pending;
    await vi.waitFor(() => expect(pgClientEndMock).toHaveBeenCalledTimes(1));

    expect(cancelledPid).toBe(4242);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(pgClientConstructorMock).toHaveBeenCalledWith(expect.objectContaining({
      host: "db",
      port: 5432,
      user: "app",
      password: "secret",
      database: "stavrobot",
      connectionTimeoutMillis: 5000,
      query_timeout: 5000,
    }));
    expect(pgClientConnectMock).toHaveBeenCalledTimes(1);
    expect(pgClientQueryMock).toHaveBeenCalledWith("SELECT pg_cancel_backend($1)", [4242]);
    expect(client.release).toHaveBeenCalledWith(true);
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ error: "canceling statement due to user request" });
  });

  it("retries failed and false cancellation results while the blocked query is pending", async () => {
    const { token, finish } = await startRunWithToken(1, "sql-report");
    const { client, blockedStarted, rejectBlocked } = makeBlockedSqlClient(4545);
    const { pool } = makeSqlPool(client, { host: "db" });
    pgClientConnectMock.mockRejectedValueOnce(Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }));
    let cancelQueries = 0;
    pgClientQueryMock.mockImplementation((sql: string, params?: unknown[]) => {
      expect(sql).toBe("SELECT pg_cancel_backend($1)");
      expect(params).toEqual([4545]);
      cancelQueries++;
      if (cancelQueries === 1) {
        return Promise.resolve({ rows: [{ pg_cancel_backend: false }], rowCount: 1 });
      }
      rejectBlocked(Object.assign(new Error("canceling statement due to user request"), { code: "57014" }));
      return Promise.resolve({ rows: [{ pg_cancel_backend: true }], rowCount: 1 });
    });

    const response = makeResponse();
    const pending = handleScriptSqlRequest(
      makeRequest(
        JSON.stringify({ sql: "UPDATE widgets SET name = 'x' WHERE id = $1", params: [1] }),
        { authorization: `Bearer ${token}` },
      ),
      response as unknown as http.ServerResponse,
      pool,
    );
    await blockedStarted;
    await finish();
    await pending;
    await vi.waitFor(() => expect(pgClientEndMock).toHaveBeenCalledTimes(2));

    expect(cancelQueries).toBe(2);
    expect(pgClientConnectMock).toHaveBeenCalledTimes(3);
    expect(client.release).toHaveBeenCalledWith(true);
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ error: "canceling statement due to user request" });
  });

  it("cancels a blocked write when the run deadline passes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { token, finish } = await startRunWithToken(1, "sql-report", 1);
      const { client, blockedStarted, rejectBlocked } = makeBlockedSqlClient(4444);
      const { pool } = makeSqlPool(client, { host: "db" });
      let cancelledPid: unknown;
      mockCancelRejectingBlockedQuery(rejectBlocked, (pid) => {
        cancelledPid = pid;
      });

      const response = makeResponse();
      const pending = handleScriptSqlRequest(
        makeRequest(
          JSON.stringify({ sql: "UPDATE widgets SET name = 'x' WHERE id = $1", params: [1] }),
          { authorization: `Bearer ${token}` },
        ),
        response as unknown as http.ServerResponse,
        pool,
      );
      await blockedStarted;
      await vi.advanceTimersByTimeAsync(2_000);
      await pending;
      await vi.waitFor(() => expect(pgClientEndMock).toHaveBeenCalledTimes(1));

      expect(cancelledPid).toBe(4444);
      expect(pgClientQueryMock).toHaveBeenCalledWith("SELECT pg_cancel_backend($1)", [4444]);
      expect(client.release).toHaveBeenCalledWith(true);
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body ?? "{}")).toEqual({ error: "canceling statement due to user request" });
      await finish();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rechecks a named grant over the checked-out connection and stops a request revoked during the wait", async () => {
    const { token, finish } = await startRunWithToken(2, "sql-report");
    const client = makeSqlClientForQueries(() => Promise.resolve({ rows: [{ ok: 1 }], rowCount: 1 }));
    let resolveConnect: (value: SqlClientMock) => void = () => undefined;
    let signalConnectStarted: () => void = () => undefined;
    const connectStarted = new Promise<void>((resolve) => {
      signalConnectStarted = resolve;
    });
    const pool = {
      connect: vi.fn(() => {
        signalConnectStarted();
        return new Promise<SqlClientMock>((resolve) => {
          resolveConnect = resolve;
        });
      }),
      options: {},
    } as unknown as Pool;
    loadAgentMock
      .mockResolvedValueOnce({ allowedTools: ["manage_scripts.sql-report"] })
      .mockResolvedValueOnce({ allowedTools: ["manage_scripts.other"] });

    const pending = postScriptSql(token, { sql: "SELECT 1" }, pool);
    await connectStarted;
    resolveConnect(client);
    const response = await pending;

    expect(response.statusCode).toBe(403);
    expect(JSON.parse(response.body ?? "{}")).toEqual({
      error: "Only the main agent or a subagent granted this script can execute SQL from a script.",
    });
    expect(loadAgentMock).toHaveBeenNthCalledWith(1, pool, 2);
    expect(loadAgentMock).toHaveBeenNthCalledWith(2, client, 2);
    expect(client.query).not.toHaveBeenCalledWith("SELECT 1", []);
    expect(client.release).toHaveBeenCalledWith(true);
    await finish();
  });

  it("serves manual, delegated manual, and scheduled run tokens through the real createAppServer route", async () => {
    const client = makeSqlClientForQueries(() => Promise.resolve({ rows: [{ ok: 1 }], rowCount: 1 }));
    const { pool, connect } = makeSqlPool(client);
    const server = createAppServer({} as Config, pool);
    const baseUrl = await listenServer(server);
    try {
      const mainTool = createManageScriptsTool({} as Pool, () => 1);
      const manualRun = await startPendingRun(() =>
        mainTool.execute("run-main", { action: "run", name: "sql-report" }));
      expect(findRunForToken(manualRun.token)).toEqual({ agentId: 1, scriptName: "sql-report" });
      const manualResponse = await postSqlViaRoute(baseUrl, manualRun.token, { sql: "SELECT 1" });
      expect(manualResponse.status).toBe(200);
      expect(manualResponse.body).toEqual({ rowCount: 1, rows: [{ ok: 1 }] });
      await manualRun.finish();

      loadAgentMock.mockResolvedValue({ allowedTools: ["manage_scripts.sql-report"] });
      const delegatedTool = createManageScriptsTool({} as Pool, () => 2);
      const grantedTool = filterToolsForSubagent([delegatedTool], ["manage_scripts.sql-report"], [])
        .find((tool) => tool.name === "manage_scripts");
      expect(grantedTool).toBeDefined();
      const delegatedRun = await startPendingRun(() =>
        grantedTool!.execute("run-delegated", { action: "run", name: "sql-report" }));
      expect(findRunForToken(delegatedRun.token)).toEqual({ agentId: 2, scriptName: "sql-report" });
      const delegatedResponse = await postSqlViaRoute(baseUrl, delegatedRun.token, { sql: "SELECT 1" });
      expect(delegatedResponse.status).toBe(200);
      expect(delegatedResponse.body).toEqual({ rowCount: 1, rows: [{ ok: 1 }] });
      await delegatedRun.finish();

      const scheduledRun = await startPendingRun(() => runScriptCronEntry(makeScheduledEntry(2, "sql-report")));
      expect(findRunForToken(scheduledRun.token)).toEqual({ agentId: 2, scriptName: "sql-report" });
      const scheduledResponse = await postSqlViaRoute(baseUrl, scheduledRun.token, { sql: "SELECT 1" });
      expect(scheduledResponse.status).toBe(200);
      expect(scheduledResponse.body).toEqual({ rowCount: 1, rows: [{ ok: 1 }] });
      await scheduledRun.finish();

      loadAgentMock.mockResolvedValue({ allowedTools: ["manage_scripts.other"] });
      const ungrantedRun = await startPendingRun(() => runScriptCronEntry(makeScheduledEntry(2, "sql-report")));
      const connectsBefore = connect.mock.calls.length;
      const queryCallsBefore = client.query.mock.calls.length;
      const ungrantedResponse = await postSqlViaRoute(baseUrl, ungrantedRun.token, { sql: "SELECT 1" });
      expect(ungrantedResponse.status).toBe(403);
      expect(ungrantedResponse.body).toEqual({
        error: "Only the main agent or a subagent granted this script can execute SQL from a script.",
      });
      expect(connect.mock.calls.length).toBe(connectsBefore);
      expect(client.query.mock.calls.length).toBe(queryCallsBefore);
      await ungrantedRun.finish();
    } finally {
      await closeServer(server);
    }
  });

  it("cancels a blocked write when a real caller disconnects from the app route", async () => {
    const { client, blockedStarted, rejectBlocked } = makeBlockedSqlClient(5555);
    const { pool } = makeSqlPool(client, { host: "db" });
    let cancelledPid: unknown;
    mockCancelRejectingBlockedQuery(rejectBlocked, (pid) => {
      cancelledPid = pid;
    });
    const server = createAppServer({} as Config, pool);
    const baseUrl = await listenServer(server);
    const run = await startPendingRun(() =>
      createManageScriptsTool({} as Pool, () => 1).execute("run-real", { action: "run", name: "sql-report" }));
    try {
      const controller = new AbortController();
      const pending = fetch(`${baseUrl}/api/scripts/sql`, {
        method: "POST",
        headers: { Authorization: `Bearer ${run.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sql: "UPDATE widgets SET name = 'x' WHERE id = $1", params: [1] }),
        signal: controller.signal,
      });
      await blockedStarted;
      controller.abort();
      await expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(pgClientQueryMock).toHaveBeenCalledWith("SELECT pg_cancel_backend($1)", [5555]));
      await vi.waitFor(() => expect(client.release).toHaveBeenCalledWith(true));

      expect(cancelledPid).toBe(5555);
    } finally {
      await run.finish();
      await closeServer(server);
    }
  });
});

describe("handleScriptLlmRequest", () => {
  const pool = {} as Pool;
  const config = { provider: "anthropic", model: "claude-sonnet-4-5" } as Config;

  async function postScriptLlm(
    token: string | undefined,
    body: string,
    headers: Record<string, string> = {},
  ): Promise<MockResponse> {
    const response = makeResponse();
    const requestHeaders = token === undefined ? headers : { authorization: `Bearer ${token}`, ...headers };
    await handleScriptLlmRequest(
      makeRequest(body, requestHeaders),
      response as unknown as http.ServerResponse,
      pool,
      config,
    );
    return response;
  }

  function mockAbortablePrompt(): { signalReady: Promise<AbortSignal> } {
    let resolveSignal: (signal: AbortSignal) => void = () => undefined;
    const signalReady = new Promise<AbortSignal>((resolve) => {
      resolveSignal = resolve;
    });
    llmPromptMock.mockImplementationOnce((_config: Config, options: { signal?: AbortSignal }) => {
      const signal = options.signal;
      if (signal === undefined) {
        throw new Error("Expected an abort signal");
      }
      resolveSignal(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(Object.assign(new Error("Prompt aborted."), { name: "AbortError" }));
        }, { once: true });
      });
    });
    return { signalReady };
  }

  it("serves main and delegated run tokens through the app route and refuses ungranted runs", async () => {
    const server = createAppServer(config, pool);
    const baseUrl = await listenServer(server);
    try {
      const mainRun = await startRunWithToken(1, "llm-report");
      llmPromptMock.mockResolvedValueOnce({ title: "Notes" });
      const mainResponse = await fetch(`${baseUrl}/api/scripts/llm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${mainRun.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Extract", system: "Be brief", model: "claude-haiku-4-5", schema: { type: "object" } }),
      });
      expect(mainResponse.status).toBe(200);
      expect(await mainResponse.json()).toEqual({ result: { title: "Notes" } });
      expect(llmPromptMock).toHaveBeenCalledWith(config, expect.objectContaining({
        prompt: "Extract",
        system: "Be brief",
        model: "claude-haiku-4-5",
        schema: { type: "object" },
        signal: expect.any(AbortSignal),
      }));
      await mainRun.finish();

      loadAgentMock.mockResolvedValue({ allowedTools: ["manage_scripts.llm-report"] });
      const delegatedRun = await startRunWithToken(2, "llm-report");
      llmPromptMock.mockResolvedValueOnce("answer");
      const delegatedResponse = await fetch(`${baseUrl}/api/scripts/llm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${delegatedRun.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Hi" }),
      });
      expect(delegatedResponse.status).toBe(200);
      expect(await delegatedResponse.json()).toEqual({ result: "answer" });
      expect(loadAgentMock).toHaveBeenCalledTimes(2);
      await delegatedRun.finish();

      loadAgentMock.mockResolvedValue({ allowedTools: ["manage_scripts.other"] });
      const ungrantedRun = await startRunWithToken(2, "llm-report");
      const callsBefore = llmPromptMock.mock.calls.length;
      const ungrantedResponse = await fetch(`${baseUrl}/api/scripts/llm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ungrantedRun.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Hi" }),
      });
      expect(ungrantedResponse.status).toBe(403);
      expect(await ungrantedResponse.json()).toEqual({
        error: "Only the main agent or a subagent granted this script can call the model from a script.",
      });
      expect(llmPromptMock.mock.calls.length).toBe(callsBefore);
      await ungrantedRun.finish();

      const missingResponse = await fetch(`${baseUrl}/api/scripts/llm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Hi" }),
      });
      expect(missingResponse.status).toBe(401);
      expect(await missingResponse.json()).toEqual({ error: "Unauthorized" });
    } finally {
      await closeServer(server);
    }
  });

  it("rechecks a named grant before dispatch and stops a call revoked after authorization", async () => {
    const { token, finish } = await startRunWithToken(2, "llm-report");
    loadAgentMock
      .mockResolvedValueOnce({ allowedTools: ["manage_scripts.llm-report"] })
      .mockResolvedValueOnce({ allowedTools: ["manage_scripts.other"] });

    const response = await postScriptLlm(token, JSON.stringify({ prompt: "Hi" }));

    expect(response.statusCode).toBe(403);
    expect(JSON.parse(response.body ?? "{}")).toEqual({
      error: "Only the main agent or a subagent granted this script can call the model from a script.",
    });
    expect(llmPromptMock).not.toHaveBeenCalled();
    await finish();
  });

  it("returns 401 without a token and rejects invalid bodies before dispatch", async () => {
    const missing = await postScriptLlm(undefined, JSON.stringify({ prompt: "Hi" }));
    expect(missing.statusCode).toBe(401);
    expect(JSON.parse(missing.body ?? "{}")).toEqual({ error: "Unauthorized" });

    const { token, finish } = await startRunWithToken(1, "llm-report");
    const cases: Array<{ body: string; headers?: Record<string, string>; status: number; error: string }> = [
      { body: "not json", status: 400, error: "Invalid JSON" },
      { body: "[]", status: 400, error: "Request body must be a JSON object" },
      { body: JSON.stringify({}), status: 400, error: '"prompt" must be a non-empty string' },
      { body: JSON.stringify({ prompt: "  " }), status: 400, error: '"prompt" must be a non-empty string' },
      { body: JSON.stringify({ prompt: "Hi", system: 5 }), status: 400, error: '"system" must be a string when present' },
      { body: JSON.stringify({ prompt: "Hi", model: "  " }), status: 400, error: '"model" must be a non-empty string when present' },
      {
        body: JSON.stringify({ prompt: "Hi" }),
        headers: { "content-type": "text/plain" },
        status: 415,
        error: "Content-Type must be application/json",
      },
      { body: `{"prompt":"${"a".repeat(1024 * 1024)}"}`, status: 413, error: "Request body too large" },
    ];
    for (const testCase of cases) {
      const response = await postScriptLlm(token, testCase.body, testCase.headers);
      expect(response.statusCode).toBe(testCase.status);
      expect(JSON.parse(response.body ?? "{}")).toEqual({ error: testCase.error });
    }
    expect(llmPromptMock).not.toHaveBeenCalled();
    await finish();
  });

  it("cancels an in-flight prompt when the run ends", async () => {
    const { token, finish } = await startRunWithToken(1, "llm-report");
    const { signalReady } = mockAbortablePrompt();
    const responsePromise = postScriptLlm(token, JSON.stringify({ prompt: "Hi" }));
    const signal = await signalReady;
    expect(signal.aborted).toBe(false);

    await finish();
    const response = await responsePromise;

    expect(signal.aborted).toBe(true);
    expect(response.statusCode).toBe(401);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ error: "Unauthorized" });
  });

  it("cancels an in-flight prompt when the caller disconnects", async () => {
    const { token, finish } = await startRunWithToken(1, "llm-report");
    const { signalReady } = mockAbortablePrompt();
    const controller = new AbortController();
    const response = makeResponse();
    const pending = handleScriptLlmRequest(
      makeRequest(JSON.stringify({ prompt: "Hi" }), { authorization: `Bearer ${token}` }, controller.signal),
      response as unknown as http.ServerResponse,
      pool,
      config,
    );
    const signal = await signalReady;

    controller.abort();
    await pending;
    await finish();

    expect(signal.aborted).toBe(true);
    expect(response.statusCode).toBeUndefined();
    expect(response.body).toBeUndefined();
  });

  it("cancels an in-flight prompt when the run deadline passes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { token, finish } = await startRunWithToken(1, "llm-report", 1);
      const { signalReady } = mockAbortablePrompt();
      const responsePromise = postScriptLlm(token, JSON.stringify({ prompt: "Hi" }));
      const signal = await signalReady;

      await vi.advanceTimersByTimeAsync(2_000);
      const response = await responsePromise;
      await finish();

      expect(signal.aborted).toBe(true);
      expect(response.statusCode).toBe(401);
      expect(JSON.parse(response.body ?? "{}")).toEqual({ error: "Unauthorized" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns a safe error and does not log prompt content or tokens", async () => {
    const { token, finish } = await startRunWithToken(1, "llm-report");
    vi.mocked(log.info).mockClear();
    vi.mocked(log.warn).mockClear();
    llmPromptMock.mockRejectedValueOnce(new Error("Model request failed."));

    const response = await postScriptLlm(
      token,
      JSON.stringify({ prompt: "secret transcript", system: "secret system" }),
    );

    expect(response.statusCode).toBe(502);
    expect(JSON.parse(response.body ?? "{}")).toEqual({ error: "Model request failed." });
    const logged = JSON.stringify([...vi.mocked(log.info).mock.calls, ...vi.mocked(log.warn).mock.calls]);
    expect(logged).not.toContain("secret transcript");
    expect(logged).not.toContain("secret system");
    expect(logged).not.toContain(token);
    await finish();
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
