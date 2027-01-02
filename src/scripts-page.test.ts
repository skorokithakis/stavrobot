import http from "http";
import { Readable } from "stream";
import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildScriptGrantSet } from "./agent/plugins.js";
import type { Config } from "./config.js";

// The page reads the time zone when it loads, so it has to be fixed before the imports.
vi.hoisted((): void => {
  process.env.TZ = "UTC";
});

const { listScriptNamesMock, readScriptContentMock, runScriptForAgentMock } = vi.hoisted(() => ({
  listScriptNamesMock: vi.fn(),
  readScriptContentMock: vi.fn(),
  runScriptForAgentMock: vi.fn(),
}));

vi.mock("./scripts.js", async () => {
  const actual = await vi.importActual<typeof import("./scripts.js")>("./scripts.js");
  return {
    ...actual,
    listScriptNames: listScriptNamesMock,
    readScriptContent: readScriptContentMock,
    runScriptForAgent: runScriptForAgentMock,
    MAX_SCRIPT_TIMEOUT_SECONDS: 300,
  };
});

vi.mock("./database.js", async () => {
  const actual = await vi.importActual<typeof import("./database.js")>("./database.js");
  return { ...actual, getMainAgentId: (): number => 1 };
});

import { handleRunScriptRequest, serveScriptsPage } from "./scripts-page.js";

interface Rows {
  agents?: unknown[];
  cronEntries?: unknown[];
}

function makeAgentRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 2,
    name: "helper",
    system_prompt: "",
    allowed_tools: [],
    allowed_plugins: [],
    created_at: new Date("2026-11-01T10:00:00Z"),
    ...overrides,
  };
}

function makePool(rows: Rows): pg.Pool {
  return {
    query: vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes("FROM agents")) return { rows: rows.agents ?? [] };
      if (sql.includes("FROM cron_entries")) return { rows: rows.cronEntries ?? [] };
      throw new Error(`Unexpected query: ${sql}`);
    }),
  } as unknown as pg.Pool;
}

async function renderScriptsPage(rows: Rows): Promise<string> {
  let body = "";
  const response = {
    writeHead: vi.fn(),
    end(chunk: string): void {
      body = chunk;
    },
  } as unknown as http.ServerResponse;
  await serveScriptsPage(response, { model: "test-model" } as Config, makePool(rows));
  return body;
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

function makeRequest(body: unknown, contentType: string = "application/json"): http.IncomingMessage {
  const encoded = typeof body === "string" ? body : JSON.stringify(body);
  const readable = Readable.from([Buffer.from(encoded)]);
  return Object.assign(readable, {
    headers: { "content-type": contentType },
    method: "POST",
    url: "/api/settings/scripts/run",
  }) as unknown as http.IncomingMessage;
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("serveScriptsPage", () => {
  it("lists scripts with their source, cron jobs and the subagents runtime grants allow", async () => {
    listScriptNamesMock.mockResolvedValue(["check", "report"]);
    readScriptContentMock.mockImplementation(async (name: string) => ({
      content: name === "check"
        ? "#!/bin/sh\necho '<img src=x onerror=alert(1)>'\n"
        : "print('hi')\n",
    }));
    const agents = [
      makeAgentRow({ id: 1, name: "main", allowed_tools: ["*"], allowed_plugins: ["*"] }),
      makeAgentRow({
        id: 2,
        name: "helper",
        allowed_tools: ["manage_scripts.check", "manage_scripts", "manage_scripts.*", "manage_scripts.Bad"],
      }),
      makeAgentRow({ id: 3, name: "reporter", allowed_tools: ["manage_scripts.report"] }),
    ];
    const cronEntries = [
      {
        id: 1,
        agent_id: 2,
        cron_expression: "0 9 * * *",
        fire_at: null,
        note: "Check site",
        script: "check",
        timeout_seconds: 30,
      },
      {
        id: 2,
        agent_id: 2,
        cron_expression: null,
        fire_at: new Date("2026-12-22T09:00:00Z"),
        note: "One-off check",
        script: "check",
        timeout_seconds: 30,
      },
    ];

    const html = await renderScriptsPage({ agents, cronEntries });
    const [checkRow, reportRow] = html.split('<details class="sb-disclosure sb-agent">').slice(1);

    expect(checkRow).toContain(">check</h2>");
    expect(checkRow).toContain("2 scheduled jobs");
    expect(checkRow).toContain("Check site");
    expect(checkRow).toContain("Schedule: <span class=\"sb-mono\">0 9 * * *</span> · Owner: helper");
    expect(checkRow).toContain("Schedule: Once, 22 Dec 2026, 09:00 · Owner: helper");
    expect(checkRow).toContain("helper");
    expect(checkRow).not.toContain("reporter");
    expect(checkRow).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(checkRow).not.toContain("<img");

    expect(reportRow).toContain(">report</h2>");
    expect(reportRow).toContain("0 scheduled jobs");
    expect(reportRow).toContain("reporter");
    expect(reportRow).not.toContain("helper");

    // The page and the runtime are expected to agree on which grants count.
    expect([...buildScriptGrantSet(agents[1].allowed_tools as string[])]).toEqual(["check"]);
  });
});

describe("handleRunScriptRequest", () => {
  it("runs the script as the main agent with the maximum timeout", async () => {
    const result = { exitCode: 0, stdout: "out\n", stderr: "", timedOut: false };
    runScriptForAgentMock.mockResolvedValue(result);
    const response = makeResponse();

    await handleRunScriptRequest(makeRequest({ name: "check" }), response as unknown as http.ServerResponse);

    expect(runScriptForAgentMock).toHaveBeenCalledWith(1, "check", { timeoutSeconds: 300 });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "")).toEqual(result);
  });

  it.each([400, 404, 409])("maps a runner %d error to that HTTP status", async (errorStatus: number) => {
    const result = {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      error: "refused",
      errorStatus,
    };
    runScriptForAgentMock.mockResolvedValue(result);
    const response = makeResponse();

    await handleRunScriptRequest(makeRequest({ name: "check" }), response as unknown as http.ServerResponse);

    expect(response.statusCode).toBe(errorStatus);
    expect(JSON.parse(response.body ?? "")).toEqual(result);
  });

  it("returns 200 for other run errors", async () => {
    const result = {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      error: "Could not reach plugin-runner",
    };
    runScriptForAgentMock.mockResolvedValue(result);
    const response = makeResponse();

    await handleRunScriptRequest(makeRequest({ name: "check" }), response as unknown as http.ServerResponse);

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "")).toEqual(result);
  });

  it("returns 413 without running the script when the body is too large", async () => {
    const response = makeResponse();
    const oversized = `{"name":"check","padding":"${"x".repeat(1024 * 1024)}"}`;

    await handleRunScriptRequest(makeRequest(oversized), response as unknown as http.ServerResponse);

    expect(response.statusCode).toBe(413);
    expect(JSON.parse(response.body ?? "")).toEqual({ error: "Request body too large" });
    expect(runScriptForAgentMock).not.toHaveBeenCalled();
  });

  it("requires application/json and a string name", async () => {
    const wrongType = makeResponse();
    await handleRunScriptRequest(
      makeRequest({ name: "check" }, "text/plain"),
      wrongType as unknown as http.ServerResponse,
    );
    expect(wrongType.statusCode).toBe(415);

    const badName = makeResponse();
    await handleRunScriptRequest(makeRequest({ name: 1 }), badName as unknown as http.ServerResponse);
    expect(badName.statusCode).toBe(400);

    expect(runScriptForAgentMock).not.toHaveBeenCalled();
  });
});
