import fs from "fs";
import type http from "http";
import os from "os";
import path from "path";
import { Readable } from "stream";
import type { Pool } from "pg";
import type { Config } from "./config.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotifiedApprovalRequest } from "./approvals.js";

// Each test gets its own approvals module (so no grant or pending request leaks
// from one test to the next) pointed at its own grants file, and the page handlers
// are loaded with it, because "no grant was written" is what the error cases must
// prove.
let directory: string;
let approvalsPath: string;

interface FreshModules {
  approvals: typeof import("./approvals.js");
  page: typeof import("./approvals-page.js");
}

async function loadFresh(pool: Pool): Promise<FreshModules> {
  vi.resetModules();
  vi.stubEnv("APPROVALS_PATH", approvalsPath);
  const approvals = await import("./approvals.js");
  const page = await import("./approvals-page.js");
  approvals.registerApprovalMessageSender(vi.fn().mockResolvedValue("ok"));
  return { approvals, page };
}

const INJECTED_NAME = '<img src=x onerror="alert(1)">';
const INJECTED_VALUE = "<script>alert(1)</script>";

// A pool whose agents table holds agent 7 only, so any other agent reads as deleted.
function makePool(): Pool {
  return {
    query: vi.fn().mockImplementation((_text: string, values: unknown[]) =>
      Promise.resolve({
        rows:
          values[0] === 7
            ? [{ id: 7, name: INJECTED_NAME, system_prompt: "", allowed_tools: [], allowed_plugins: [], created_at: new Date() }]
            : [],
        rowCount: 1,
      }),
    ),
  } as unknown as Pool;
}

interface MockResponse {
  statusCode: number | undefined;
  headers: Record<string, string>;
  body: string | undefined;
  writeHead(status: number, headers?: Record<string, string>): void;
  end(body: string): void;
}

function makeMockResponse(): MockResponse {
  return {
    statusCode: undefined,
    headers: {},
    body: undefined,
    writeHead(status: number, headers?: Record<string, string>): void {
      this.statusCode = status;
      if (headers !== undefined) {
        Object.assign(this.headers, headers);
      }
    },
    end(body: string): void {
      this.body = body;
    },
  };
}

// Puts one request in the pending list, the way a tool call does, and returns
// its secret. Only the notification gets the secret, so the notifier captures it.
async function pendingSecret(approvals: typeof import("./approvals.js"), parameters: unknown = { command: "ls" }): Promise<string> {
  const notified: NotifiedApprovalRequest[] = [];
  approvals.registerApprovalNotifier(async (request): Promise<void> => {
    notified.push(request);
  });
  (await import("./agent-context.js")).setCurrentAgentId(7);
  await approvals.checkApproval({ plugin: "myplugin", tool: "shell", approval: { parameter: "command" }, declaredParameters: ["command"], declaresFileParameter: false, parameters });
  expect(notified).toHaveLength(1);
  return notified[0].secret;
}

function makeRequest(body: string, headers: Record<string, string> = {}): http.IncomingMessage {
  const readable = Readable.from([Buffer.from(body)]);
  return Object.assign(readable, { headers: { "content-type": "application/json", ...headers }, method: "POST", url: "/api/approvals" }) as unknown as http.IncomingMessage;
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "stavrobot-approvals-page-"));
  approvalsPath = path.join(directory, "approvals.json");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("GET /api/approvals", () => {
  it("returns waiting requests and grants as JSON, with the agent names looked up and every parameter value in full", async () => {
    const pool = makePool();
    const { approvals, page } = await loadFresh(pool);

    const agentContext = await import("./agent-context.js");
    agentContext.setCurrentAgentId(7);
    await approvals.checkApproval({
      plugin: "myplugin",
      tool: "shell",
      approval: { parameter: "command" },
      declaresFileParameter: false,
      declaredParameters: ["command", "note", "long", "sneaky", "in\u200Bvisible"],
      // A line break and a right-to-left override in a value, which would otherwise read as two lines with a hidden reversal.
      parameters: { long: "x".repeat(600), note: 42, command: INJECTED_VALUE, sneaky: "line one\nline two\u202Egnp.exe", ["in\u200Bvisible"]: 1 },
    });
    agentContext.setCurrentAgentId(8);
    await approvals.checkApproval({ plugin: "myplugin", tool: "shell_all", approval: {}, declaredParameters: [], declaresFileParameter: false, parameters: ["batch", 1] });

    const response = makeMockResponse();
    await page.handleGetApprovalsRequest(response as unknown as http.ServerResponse, pool);

    expect(response.statusCode).toBe(200);
    expect(response.headers["Content-Type"]).toBe("application/json");
    const { pending, grants } = JSON.parse(response.body!) as { pending: unknown[]; grants: unknown[] };
    expect(grants).toEqual([]);
    expect(pending).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{32}$/),
        plugin: "myplugin",
        tool: "shell",
        parameter: "command",
        scope: INJECTED_VALUE,
        // Nothing is cut. The value keeps its line break and has only the
        // invisible characters written out; "escaped" is the one-line form.
        parameters: [
          { name: "long", value: "x".repeat(600), escaped: JSON.stringify("x".repeat(600)) },
          { name: "note", value: "42", escaped: "42" },
          { name: "command", value: INJECTED_VALUE, escaped: JSON.stringify(INJECTED_VALUE) },
          { name: "sneaky", value: "line one\nline two\\u202egnp.exe", escaped: "\"line one\\nline two\\u202egnp.exe\"" },
          // A name is a key of the call too, so its formatting characters are written out as well.
          { name: "in\\u200bvisible", value: "1", escaped: "1" },
        ],
        agentId: 7,
        agentName: INJECTED_NAME,
        createdAt: expect.any(Number),
      },
      {
        id: expect.stringMatching(/^[0-9a-f]{32}$/),
        plugin: "myplugin",
        tool: "shell_all",
        parameter: null,
        scope: null,
        // No name at all is null; an empty key would be the name "".
        parameters: [{ name: null, value: '["batch",1]', escaped: '["batch",1]' }],
        agentId: 8,
        agentName: null,
        createdAt: expect.any(Number),
      },
    ]);
  });

  it("does not give the secret of a request away, not in the list, not in the answer to the secret, not in the HTML", async () => {
    const pool = makePool();
    const { approvals, page } = await loadFresh(pool);
    const secret = await pendingSecret(approvals);

    const listResponse = makeMockResponse();
    await page.handleGetApprovalsRequest(listResponse as unknown as http.ServerResponse, pool);
    const requestResponse = makeMockResponse();
    await page.handleApprovalRequestLookup(
      makeRequest(JSON.stringify({ secret })),
      requestResponse as unknown as http.ServerResponse,
      pool,
    );
    const pageResponse = makeMockResponse();
    page.serveApprovalsPage(pageResponse as unknown as http.ServerResponse, { model: "test-model" } as unknown as Config);

    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(listResponse.body).not.toContain(secret);
    expect(requestResponse.body).not.toContain(secret);
    expect(pageResponse.body).not.toContain(secret);
  });

  it("serves the approvals page without putting any request data into the HTML", async () => {
    const { approvals, page } = await loadFresh(makePool());
    (await import("./agent-context.js")).setCurrentAgentId(7);
    await approvals.checkApproval({
      plugin: "myplugin",
      tool: "shell",
      approval: { parameter: "command" },
      declaredParameters: ["command"],
      declaresFileParameter: false,
      parameters: { command: INJECTED_VALUE },
    });

    const response = makeMockResponse();
    page.serveApprovalsPage(response as unknown as http.ServerResponse, { model: "test-model" } as unknown as Config);

    expect(response.statusCode).toBe(200);
    // The server draws none of the request, so the only place the data is put on
    // screen is the script. No test here has a DOM to run it in, so the guard is
    // on the HTML sinks it must never use: textContent is the one it does use.
    expect(response.body).not.toContain("alert(1)");
    expect(response.body).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    expect(response.body).toContain("textContent");
  });
});

describe("POST /api/approvals/request", () => {
  it("returns the one waiting request the secret belongs to, in the form of the list", async () => {
    const pool = makePool();
    const { approvals, page } = await loadFresh(pool);
    const secret = await pendingSecret(approvals, { command: INJECTED_VALUE });

    const response = makeMockResponse();
    await page.handleApprovalRequestLookup(makeRequest(JSON.stringify({ secret })), response as unknown as http.ServerResponse, pool);

    expect(response.statusCode).toBe(200);
    expect(response.headers["Cache-Control"]).toBe("no-store");
    expect(JSON.parse(response.body!)).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{32}$/),
      plugin: "myplugin",
      tool: "shell",
      parameter: "command",
      scope: INJECTED_VALUE,
      parameters: [{ name: "command", value: INJECTED_VALUE, escaped: JSON.stringify(INJECTED_VALUE) }],
      agentId: 7,
      agentName: INJECTED_NAME,
      createdAt: expect.any(Number),
    });
  });

  it.each([
    { name: "an unknown secret", body: { secret: "0".repeat(64) }, status: 404, contentType: "application/json" },
    { name: "a request id instead of the secret", body: { secret: "pending" }, status: 404, contentType: "application/json" },
    { name: "a missing secret", body: {}, status: 400, contentType: "application/json" },
    { name: "a non-string secret", body: { secret: 7 }, status: 400, contentType: "application/json" },
    { name: "a form content type", body: { secret: "pending" }, status: 415, contentType: "application/x-www-form-urlencoded" },
  ])("answers $name with $status and no request", async ({ body, status, contentType }) => {
    const { approvals, page } = await loadFresh(makePool());
    const secret = await pendingSecret(approvals);
    const submitted = { ...body, secret: body.secret === "pending" ? approvals.listPendingApprovalRequests()[0].id : body.secret };

    const response = makeMockResponse();
    await page.handleApprovalRequestLookup(
      makeRequest(JSON.stringify(submitted), { "content-type": contentType }),
      response as unknown as http.ServerResponse,
    );

    expect(response.statusCode).toBe(status);
    expect(JSON.parse(response.body!).error).toBeTypeOf("string");
    expect(response.body).not.toContain(secret);
  });
});

describe("POST /api/approvals/approve", () => {
  // A page the agent published runs on the origin of this page with the owner's
  // login, so it can send anything except the secret of the notification link.
  it.each([
    { name: "an unknown secret", body: { secret: "0".repeat(64), duration: "hour" }, status: 404 },
    { name: "the request id instead of the secret", body: { secret: "pending", duration: "hour" }, status: 404 },
    { name: "no secret at all", body: { id: "pending", duration: "hour" }, status: 400 },
    { name: "a missing duration", body: { secret: "right" }, status: 400 },
    { name: "an unknown duration", body: { secret: "right", duration: "week" }, status: 400 },
    { name: "a non-string secret", body: { secret: 7, duration: "hour" }, status: 400 },
    { name: "a form content type", body: { secret: "right", duration: "hour" }, status: 415, contentType: "application/x-www-form-urlencoded" },
  ])("answers $name with an error and writes no grant", async ({ body, status, contentType }) => {
    const { approvals, page } = await loadFresh(makePool());
    const secret = await pendingSecret(approvals);
    const [pending] = approvals.listPendingApprovalRequests();
    const submitted = {
      ...body,
      secret: body.secret === "pending" ? pending.id : body.secret === "right" ? secret : body.secret,
    };

    const response = makeMockResponse();
    await page.handleApproveRequest(
      makeRequest(JSON.stringify(submitted), contentType === undefined ? {} : { "content-type": contentType }),
      response as unknown as http.ServerResponse,
    );

    expect(response.statusCode).toBe(status);
    expect(JSON.parse(response.body!).error).toBeTypeOf("string");
    expect(response.body).not.toContain(secret);
    expect(approvals.listApprovalGrants()).toEqual([]);
    expect(fs.existsSync(approvalsPath)).toBe(false);
    expect(approvals.listPendingApprovalRequests().map((request) => request.id)).toEqual([pending.id]);
  });

  it("approves a waiting request with its secret, and the same secret then names no request", async () => {
    const pool = makePool();
    const { approvals, page } = await loadFresh(pool);
    const secret = await pendingSecret(approvals, { command: "ls", secret: "not shown" });

    const approveResponse = makeMockResponse();
    await page.handleApproveRequest(
      makeRequest(JSON.stringify({ secret, duration: "once" })),
      approveResponse as unknown as http.ServerResponse,
    );
    expect(approveResponse.statusCode).toBe(200);
    expect(approveResponse.body).not.toContain(secret);

    const againResponse = makeMockResponse();
    await page.handleApproveRequest(
      makeRequest(JSON.stringify({ secret, duration: "always" })),
      againResponse as unknown as http.ServerResponse,
    );
    expect(againResponse.statusCode).toBe(404);

    const listResponse = makeMockResponse();
    await page.handleGetApprovalsRequest(listResponse as unknown as http.ServerResponse, pool);
    expect(listResponse.statusCode).toBe(200);
    const listed = JSON.parse(listResponse.body!) as { pending: unknown[]; grants: Array<Record<string, unknown>> };
    expect(listed.pending).toEqual([]);
    expect(listed.grants).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{32}$/),
        plugin: "myplugin",
        tool: "shell",
        parameter: "command",
        scope: "ls",
        duration: "once",
        expiresAt: expect.any(Number),
      },
    ]);
    const grantId = listed.grants[0]["id"] as string;

    const revokeResponse = makeMockResponse();
    await page.handleRevokeRequest(
      makeRequest(JSON.stringify({ id: grantId })),
      revokeResponse as unknown as http.ServerResponse,
    );
    expect(revokeResponse.statusCode).toBe(200);
    expect(approvals.listApprovalGrants()).toEqual([]);
  });

  it("answers an unknown grant id on revoke with an error", async () => {
    const { page } = await loadFresh(makePool());

    const response = makeMockResponse();
    await page.handleRevokeRequest(
      makeRequest(JSON.stringify({ id: "0".repeat(32) })),
      response as unknown as http.ServerResponse,
    );

    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body!).error).toBeTypeOf("string");
  });
});
