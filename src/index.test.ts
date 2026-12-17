import fs from "node:fs/promises";
import http from "http";
import net from "net";
import os from "node:os";
import path from "node:path";
import { Readable } from "stream";
import { describe, it, expect, vi } from "vitest";
import { createAppServer, handlePageQueryRequest, handlePageMutationRequest, checkBasicAuth, readRequestBody, handleChatRequest, isPublicRoute } from "./index.js";
import type { Pool, QueryResult } from "pg";
import type { Config } from "./config.js";
import { log } from "./log.js";
import { enqueueMessage } from "./queue.js";
import { saveAttachment } from "./uploads.js";
import { CSP_HEADER_VALUE } from "./csp.js";
import { getStoredFile } from "./stored-files.js";

// Mock queue and uploads so handleChatRequest tests don't need real infrastructure.
vi.mock("./queue.js", () => ({
  enqueueMessage: vi.fn().mockResolvedValue("ok"),
  initializeQueue: vi.fn(),
}));

vi.mock("./uploads.js", () => ({
  handleUploadRequest: vi.fn(),
  saveAttachment: vi.fn().mockResolvedValue({ storedPath: "/tmp/upload-test.txt", storedFilename: "upload-test.txt" }),
}));

// The route is tested against a file the test writes itself, so the lookup is
// replaced. The store directory the module computes itself is not writable here.
vi.mock("./stored-files.js", async () => {
  const actual = await vi.importActual<typeof import("./stored-files.js")>("./stored-files.js");
  return { ...actual, getStoredFile: vi.fn() };
});

// Minimal mock of http.IncomingMessage with only the fields the handler reads.
function makeMockRequest(headers: Record<string, string> = {}): http.IncomingMessage {
  return { headers, url: "/api/pages/mypage/queries/myquery" } as unknown as http.IncomingMessage;
}

// Minimal mock of http.ServerResponse that captures the status code and body.
interface MockResponse {
  statusCode: number | undefined;
  body: string | undefined;
  writeHead: (status: number) => void;
  end: (body: string) => void;
}

function makeMockResponse(): MockResponse {
  const response: MockResponse = {
    statusCode: undefined,
    body: undefined,
    writeHead(status: number): void {
      this.statusCode = status;
    },
    end(body: string): void {
      this.body = body;
    },
  };
  return response;
}

// Build a mock Pool whose query() returns rows shaped the way getPageQueryByPath expects,
// and whose connect() returns a mock client for the READ ONLY transaction.
// The pool.query() is used by getPageQueryByPath; pool.connect() is used for the actual
// page query execution inside a READ ONLY transaction.
function makeMockPool(isPublic: boolean, clientQueryImpl?: (sql: string) => QueryResult, storedQuery: string = "SELECT 1"): Pool {
  const pageRow = { query: storedQuery, is_public: isPublic, data: Buffer.from("content") };

  const defaultClientQuery = (sql: string): QueryResult => {
    if (sql === "BEGIN TRANSACTION READ ONLY" || sql === "COMMIT" || sql === "ROLLBACK") {
      return { rows: [], command: sql, rowCount: 0 } as unknown as QueryResult;
    }
    return { rows: [{ result: 1 }], command: "SELECT", rowCount: 1 } as unknown as QueryResult;
  };

  const clientQueryFn = clientQueryImpl ?? defaultClientQuery;

  const mockClient = {
    query: vi.fn().mockImplementation((sql: string) => Promise.resolve(clientQueryFn(sql))),
    release: vi.fn(),
  };

  const pool = {
    query: vi.fn().mockImplementation(() =>
      Promise.resolve({ rows: [pageRow], command: "SELECT", rowCount: 1 } as unknown as QueryResult),
    ),
    connect: vi.fn().mockResolvedValue(mockClient),
  };
  return pool as unknown as Pool;
}

describe("handlePageQueryRequest auth enforcement", () => {
  const pathname = "/api/pages/mypage/queries/myquery";
  const password = "secret";
  const url = new URL("http://localhost/api/pages/mypage/queries/myquery");
  const unauthorizedRequests: Array<{ label: string; headers: Record<string, string> }> = [
    { label: "no auth header is provided", headers: {} },
    {
      label: "the wrong password is provided",
      headers: { authorization: `Basic ${Buffer.from("user:wrongpassword").toString("base64")}` },
    },
  ];

  it.each(unauthorizedRequests)("returns 401 for a private page when $label", async ({ headers }) => {
    const request = makeMockRequest(headers);
    const response = makeMockResponse();
    const pool = makeMockPool(false);

    await handlePageQueryRequest(
      request,
      response as unknown as http.ServerResponse,
      pathname,
      password,
      pool,
      url,
    );

    expect(response.statusCode).toBe(401);
  });

  it("does not return 401 for a public page when no auth header is provided", async () => {
    const request = makeMockRequest();
    const response = makeMockResponse();
    const pool = makeMockPool(true);

    await handlePageQueryRequest(
      request,
      response as unknown as http.ServerResponse,
      pathname,
      password,
      pool,
      url,
    );

    // Auth was not enforced — the handler proceeded past the auth check.
    // It ran the query and returned 200.
    expect(response.statusCode).not.toBe(401);
  });
});

describe("handlePageQueryRequest transaction enforcement", () => {
  const pathname = "/api/pages/mypage/queries/myquery";
  const password = "secret";
  const url = new URL("http://localhost/api/pages/mypage/queries/myquery");

  it("issues BEGIN TRANSACTION READ ONLY before the query and COMMIT after", async () => {
    const request = makeMockRequest();
    const response = makeMockResponse();
    const pool = makeMockPool(true);

    await handlePageQueryRequest(
      request,
      response as unknown as http.ServerResponse,
      pathname,
      password,
      pool,
      url,
    );

    expect(response.statusCode).toBe(200);
    // pool.connect() must have been called to obtain a client.
    const connectMock = (pool as unknown as { connect: ReturnType<typeof vi.fn> }).connect;
    expect(connectMock).toHaveBeenCalledOnce();

    const mockClient = await connectMock.mock.results[0].value as { query: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> };
    const queryCalls = mockClient.query.mock.calls.map((call: unknown[]) => call[0] as string);
    expect(queryCalls[0]).toBe("BEGIN TRANSACTION READ ONLY");
    expect(queryCalls[queryCalls.length - 1]).toBe("COMMIT");
    expect(mockClient.release).toHaveBeenCalledOnce();
  });

  it("rejects a writable CTE that passes validateReadOnlySql but is blocked by the READ ONLY transaction", async () => {
    // This query starts with WITH and has no extra semicolons, so validateReadOnlySql
    // passes it. Postgres rejects it at the engine level inside a READ ONLY transaction.
    const writableCte = "WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x";

    const request = makeMockRequest();
    const response = makeMockResponse();

    const pool = makeMockPool(true, (sql: string) => {
      if (sql === "BEGIN TRANSACTION READ ONLY" || sql === "ROLLBACK") {
        return { rows: [], command: sql, rowCount: 0 } as unknown as QueryResult;
      }
      if (sql === writableCte) {
        throw new Error("cannot execute DELETE in a read-only transaction");
      }
      return { rows: [], command: "SELECT", rowCount: 0 } as unknown as QueryResult;
    }, writableCte);

    await handlePageQueryRequest(
      request,
      response as unknown as http.ServerResponse,
      pathname,
      password,
      pool,
      url,
    );

    expect(response.statusCode).toBe(500);
    const parsed = JSON.parse(response.body ?? "{}") as { error: string };
    expect(parsed.error).toContain("read-only transaction");

    const connectMock = (pool as unknown as { connect: ReturnType<typeof vi.fn> }).connect;
    const mockClient = await connectMock.mock.results[0].value as { query: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> };
    const queryCalls = mockClient.query.mock.calls.map((call: unknown[]) => call[0] as string);
    expect(queryCalls[0]).toBe("BEGIN TRANSACTION READ ONLY");
    expect(queryCalls).toContain(writableCte);
    expect(queryCalls).toContain("ROLLBACK");
    expect(mockClient.release).toHaveBeenCalledOnce();
  });
});

// Builds a readable IncomingMessage carrying a JSON body for the mutation endpoint.
function makeMutationRequest(
  body: string,
  headers: Record<string, string> = {},
  pathname: string = "/api/pages/mypage/mutations/mymutation",
): http.IncomingMessage {
  const readable = Readable.from([Buffer.from(body)]);
  return Object.assign(readable, {
    headers: { "content-type": "application/json", ...headers },
    method: "POST",
    url: pathname,
  }) as unknown as http.IncomingMessage;
}

interface MutationPoolOptions {
  pageRows?: unknown[];
  execResult?: QueryResult;
}

// Mock Pool for the mutation handler: the first query() call is the
// getPageMutationByPath lookup (identified by "mutations->>"), the second is the
// mutation execution.
function makeMutationPool(options: MutationPoolOptions = {}): { pool: Pool; queryMock: ReturnType<typeof vi.fn> } {
  const pageRows = options.pageRows ?? [{ mutation: "UPDATE widgets SET name = 'x'", data: Buffer.from("content") }];
  const execResult = options.execResult ?? ({ rows: [{ id: 1 }], command: "UPDATE", rowCount: 1 } as unknown as QueryResult);
  const queryMock = vi.fn().mockImplementation((sql: string) => {
    if (typeof sql === "string" && sql.includes("mutations->>")) {
      return Promise.resolve({ rows: pageRows, rowCount: pageRows.length } as unknown as QueryResult);
    }
    return Promise.resolve(execResult);
  });
  return { pool: { query: queryMock } as unknown as Pool, queryMock };
}

async function invokeMutation(
  pool: Pool,
  body: string = "{}",
  headers: Record<string, string> = {},
  pathname: string = "/api/pages/mypage/mutations/mymutation",
): Promise<MockResponse> {
  const request = makeMutationRequest(body, headers, pathname);
  const response = makeMockResponse();
  await handlePageMutationRequest(request, response as unknown as http.ServerResponse, pathname, pool);
  return response;
}

describe("handlePageMutationRequest", () => {
  it("runs the mutation and returns rowCount and rows", async () => {
    const { pool, queryMock } = makeMutationPool({
      execResult: { rows: [{ id: 7 }], command: "UPDATE", rowCount: 1 } as unknown as QueryResult,
    });
    const response = await invokeMutation(pool);

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(JSON.stringify({ rowCount: 1, rows: [{ id: 7 }] }));
    // The execution query is the second pool.query() call (the first is the lookup).
    expect(queryMock.mock.calls[1][0]).toContain("UPDATE widgets");
    expect(queryMock.mock.calls[1][1]).toEqual([]);
  });

  it("binds $param:name values from the JSON body", async () => {
    const { pool, queryMock } = makeMutationPool({
      pageRows: [{ mutation: "INSERT INTO widgets (a, b) VALUES ($param:first, $param:second)", data: Buffer.from("content") }],
    });
    const response = await invokeMutation(pool, JSON.stringify({ first: "hello", second: 42 }));

    expect(response.statusCode).toBe(200);
    expect(queryMock.mock.calls[1][0]).toBe("INSERT INTO widgets (a, b) VALUES ($1, $2)");
    expect(queryMock.mock.calls[1][1]).toEqual(["hello", 42]);
  });

  it("returns 400 when a $param:name key is missing from the body", async () => {
    const { pool, queryMock } = makeMutationPool({
      pageRows: [{ mutation: "UPDATE widgets SET name = $param:name", data: Buffer.from("content") }],
    });
    const response = await invokeMutation(pool, "{}");

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body ?? "{}").error).toContain("name");
    // The execution query must not run.
    expect(queryMock).toHaveBeenCalledOnce();
  });

  it.each([
    { label: "invalid JSON", body: "not json", errorPattern: /Invalid JSON/ },
    { label: "a non-object JSON body", body: JSON.stringify([1, 2, 3]), errorPattern: /object/i },
  ])("returns 400 for $label", async ({ body, errorPattern }) => {
    const { pool } = makeMutationPool();
    const response = await invokeMutation(pool, body);

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body ?? "{}").error).toMatch(errorPattern);
  });

  it.each([
    { label: "is not JSON", contentType: "application/x-www-form-urlencoded" },
    { label: "is empty", contentType: "" },
  ])("returns 415 when the content type $label", async ({ contentType }) => {
    const { pool, queryMock } = makeMutationPool();
    const response = await invokeMutation(pool, "{}", { "content-type": contentType });

    expect(response.statusCode).toBe(415);
    // Only the lookup ran; the mutation execution did not.
    expect(queryMock).toHaveBeenCalledOnce();
  });

  it("allows a JSON content type with parameters such as charset", async () => {
    const { pool } = makeMutationPool();
    const response = await invokeMutation(pool, "{}", { "content-type": "application/json; charset=utf-8" });

    expect(response.statusCode).toBe(200);
  });

  it("returns 404 when the page or mutation is unknown", async () => {
    const { pool } = makeMutationPool({ pageRows: [] });
    const response = await invokeMutation(pool, "{}");

    expect(response.statusCode).toBe(404);
  });

  it("rejects multi-statement SQL", async () => {
    const { pool, queryMock } = makeMutationPool({
      pageRows: [{ mutation: "UPDATE widgets SET name = 'x'; DELETE FROM widgets", data: Buffer.from("content") }],
    });
    const response = await invokeMutation(pool, "{}");

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body ?? "{}").error).toMatch(/Multiple SQL statements/);
    // Only the lookup query ran.
    expect(queryMock).toHaveBeenCalledOnce();
  });
});

describe("isPublicRoute — page mutations", () => {
  it("treats POST mutations as non-public even for public pages", () => {
    expect(isPublicRoute("POST", "/api/pages/public-page/mutations/do_thing")).toBe(false);
  });

  it("still treats GET page queries as public with per-page auth", () => {
    expect(isPublicRoute("GET", "/api/pages/public-page/queries/do_thing")).toBe(true);
  });

  it("treats the Telegram webhook route as non-public now that polling is used", () => {
    expect(isPublicRoute("POST", "/telegram/webhook")).toBe(false);
  });

  it("makes the OpenAI-compatible routes public because they use their own bearer token", () => {
    expect(isPublicRoute("GET", "/v1/models")).toBe(true);
    expect(isPublicRoute("POST", "/v1/chat/completions")).toBe(true);
  });

  it("does not make other methods or paths under /v1 public", () => {
    expect(isPublicRoute("POST", "/v1/models")).toBe(false);
    expect(isPublicRoute("GET", "/v1/chat/completions")).toBe(false);
  });

  it("makes only the two POST bot routes public, because they verify the peer themselves", () => {
    expect(isPublicRoute("POST", "/bot/message")).toBe(true);
    expect(isPublicRoute("POST", "/bot/verify")).toBe(true);
    expect(isPublicRoute("GET", "/bot/message")).toBe(false);
    expect(isPublicRoute("GET", "/bot/verify")).toBe(false);
    expect(isPublicRoute("PUT", "/bot/verify")).toBe(false);
    expect(isPublicRoute("POST", "/bot")).toBe(false);
    expect(isPublicRoute("POST", "/bot/message/extra")).toBe(false);
  });

  it("treats only POST /api/scripts/tool-call as the public script tool route", () => {
    expect(isPublicRoute("POST", "/api/scripts/tool-call")).toBe(true);
    expect(isPublicRoute("GET", "/api/scripts/tool-call")).toBe(false);
    expect(isPublicRoute("POST", "/api/scripts/tool-call/extra")).toBe(false);
  });
});

describe("checkBasicAuth", () => {
  const cases: Array<{ label: string; headers: Record<string, string>; expected: boolean }> = [
    { label: "no authorization header", headers: {}, expected: false },
    {
      label: "a wrong password",
      headers: { authorization: `Basic ${Buffer.from("user:wrong").toString("base64")}` },
      expected: false,
    },
    {
      label: "the correct password",
      headers: { authorization: `Basic ${Buffer.from("user:secret").toString("base64")}` },
      expected: true,
    },
  ];

  it.each(cases)("returns $expected when given $label", ({ headers, expected }) => {
    const request = makeMockRequest(headers);
    expect(checkBasicAuth(request, "secret")).toBe(expected);
  });
});

// Helper to build a readable stream from a buffer, usable as IncomingMessage.
function makeBodyRequest(body: Buffer, headers: Record<string, string> = {}): http.IncomingMessage {
  const readable = Readable.from([body]);
  return Object.assign(readable, {
    headers: { "content-type": "application/json", ...headers },
    method: "POST",
    url: "/chat",
  }) as unknown as http.IncomingMessage;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolvePromise: (value: T) => void = () => {};
  let rejectPromise: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

describe("readRequestBody size limit", () => {
  it("returns the body when it is within the limit", async () => {
    const body = Buffer.from(JSON.stringify({ message: "hello" }));
    const request = makeBodyRequest(body);
    const result = await readRequestBody(request, 1024);
    expect(result).toBe(JSON.stringify({ message: "hello" }));
  });

  it("throws 'Request body too large' when the body exceeds maxBytes", async () => {
    const body = Buffer.alloc(1025, "x");
    const request = makeBodyRequest(body);
    await expect(readRequestBody(request, 1024)).rejects.toThrow("Request body too large");
  });
});

describe("handleChatRequest body size limit", () => {
  it("returns 413 when the request body exceeds 25 MB", async () => {
    const oversized = Buffer.alloc(25 * 1024 * 1024 + 1, "x");
    const request = makeBodyRequest(oversized);
    const response = makeMockResponse();

    await handleChatRequest(request, response as unknown as http.ServerResponse);

    expect(response.statusCode).toBe(413);
    const parsed = JSON.parse(response.body ?? "{}") as { error: string };
    expect(parsed.error).toBe("Request body too large");
  });
});

describe("handleChatRequest base64 file handling", () => {
  it("saves a small base64 file and returns 200", async () => {
    const saveMock = vi.mocked(saveAttachment);
    saveMock.mockClear();

    const smallBase64 = Buffer.from("hello world").toString("base64");
    const payload = JSON.stringify({
      message: "test",
      files: [{ data: smallBase64, filename: "small.txt", mimeType: "text/plain" }],
    });

    const request = makeBodyRequest(Buffer.from(payload));
    const response = makeMockResponse();

    await handleChatRequest(request, response as unknown as http.ServerResponse);

    expect(response.statusCode).toBe(200);
    expect(saveMock).toHaveBeenCalledOnce();
  });

  it("returns 413 when a base64 file payload exceeds the 25 MB body limit", async () => {
    // A base64 payload for a 20 MB+ file is ~27 MB, which exceeds the 25 MB body
    // limit. The body limit fires before the per-file 10 MB check is reached.
    const oversizedBase64 = Buffer.alloc(20 * 1024 * 1024 + 1, "a").toString("base64");
    const payload = JSON.stringify({
      message: "hello",
      files: [{ data: oversizedBase64, filename: "big.bin", mimeType: "application/octet-stream" }],
    });

    const request = makeBodyRequest(Buffer.from(payload));
    const response = makeMockResponse();

    await handleChatRequest(request, response as unknown as http.ServerResponse);

    expect(response.statusCode).toBe(413);
  });
});

describe("handleChatRequest participant, senderLabel, and addressedToBot parsing", () => {
  it("passes a well-formed participant and senderLabel to enqueueMessage", async () => {
    const mockEnqueue = vi.mocked(enqueueMessage);
    mockEnqueue.mockClear();

    const request = makeBodyRequest(Buffer.from(JSON.stringify({
      message: "hello",
      source: "telegram",
      sender: "-100",
      participant: { id: "42", name: "Alice" },
      senderLabel: "Group chat",
    })));
    const response = makeMockResponse();

    await handleChatRequest(request, response as unknown as http.ServerResponse);

    expect(mockEnqueue).toHaveBeenCalledOnce();
    expect(mockEnqueue).toHaveBeenCalledWith(
      "hello",
      "telegram",
      "-100",
      undefined,
      undefined,
      { id: "42", name: "Alice" },
      "Group chat",
      undefined,
    );
  });

  it("ignores malformed participant and senderLabel values", async () => {
    const mockEnqueue = vi.mocked(enqueueMessage);
    mockEnqueue.mockClear();

    const request = makeBodyRequest(Buffer.from(JSON.stringify({
      message: "hello",
      participant: { id: 42, name: "Alice" },
      senderLabel: 7,
    })));
    const response = makeMockResponse();

    await handleChatRequest(request, response as unknown as http.ServerResponse);

    expect(mockEnqueue).toHaveBeenCalledOnce();
    expect(mockEnqueue).toHaveBeenCalledWith("hello", undefined, undefined, undefined, undefined, undefined, undefined, undefined);
  });

  it("passes a literal true addressedToBot to enqueueMessage", async () => {
    const mockEnqueue = vi.mocked(enqueueMessage);
    mockEnqueue.mockClear();

    const request = makeBodyRequest(Buffer.from(JSON.stringify({
      message: "hey bot",
      source: "signal",
      sender: "group.abc123",
      addressedToBot: true,
    })));
    const response = makeMockResponse();

    await handleChatRequest(request, response as unknown as http.ServerResponse);

    expect(mockEnqueue).toHaveBeenCalledWith(
      "hey bot",
      "signal",
      "group.abc123",
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
  });

  for (const { label, value } of [
    { label: "false", value: false },
    { label: "string", value: "true" },
    { label: "number", value: 1 },
    { label: "null", value: null },
  ]) {
    it(`treats a non-true addressedToBot as absent (${label})`, async () => {
      const mockEnqueue = vi.mocked(enqueueMessage);
      mockEnqueue.mockClear();

      const request = makeBodyRequest(Buffer.from(JSON.stringify({
        message: "hello",
        addressedToBot: value,
      })));
      const response = makeMockResponse();

      await handleChatRequest(request, response as unknown as http.ServerResponse);

      expect(mockEnqueue).toHaveBeenCalledWith("hello", undefined, undefined, undefined, undefined, undefined, undefined, undefined);
    });
  }
});

describe("handleChatRequest async acknowledgement", () => {
  it("acknowledges a request while its queue processing remains pending", async () => {
    const mockEnqueue = vi.mocked(enqueueMessage);
    mockEnqueue.mockClear();
    const deferred = createDeferred<string>();
    mockEnqueue.mockReturnValueOnce(deferred.promise);

    const request = makeBodyRequest(Buffer.from(JSON.stringify({
      message: "test",
      source: "signal",
      sender: "+1234567890",
      async: true,
    })));
    const response = makeMockResponse();

    await handleChatRequest(request, response as unknown as http.ServerResponse);

    expect(response.statusCode).toBe(202);
    expect(response.body).toBe(JSON.stringify({ accepted: true }));
    expect(mockEnqueue).toHaveBeenCalledOnce();
    expect(mockEnqueue).toHaveBeenCalledWith("test", "signal", "+1234567890", undefined, undefined, undefined, undefined, undefined);

    deferred.resolve("complete");
  });

  for (const { label, payload } of [
    { label: "omitted", payload: { message: "test" } },
    { label: "false", payload: { message: "test", async: false } },
  ]) {
    it(`waits for queue processing when async is ${label}`, async () => {
      const mockEnqueue = vi.mocked(enqueueMessage);
      mockEnqueue.mockClear();
      const deferred = createDeferred<string>();
      mockEnqueue.mockReturnValueOnce(deferred.promise);

      const request = makeBodyRequest(Buffer.from(JSON.stringify(payload)));
      const response = makeMockResponse();
      const requestPromise = handleChatRequest(request, response as unknown as http.ServerResponse);

      await vi.waitFor(() => {
        expect(mockEnqueue).toHaveBeenCalledOnce();
      });
      expect(response.statusCode).toBeUndefined();

      deferred.resolve("complete");
      await requestPromise;

      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(JSON.stringify({ response: "complete" }));
    });
  }

  for (const { label, asyncValue } of [
    { label: "string", asyncValue: "true" },
    { label: "number", asyncValue: 1 },
    { label: "null", asyncValue: null },
    { label: "object", asyncValue: {} },
    { label: "array", asyncValue: [] },
  ]) {
    it(`rejects a ${label} async value before file writes or enqueueing`, async () => {
      const mockEnqueue = vi.mocked(enqueueMessage);
      const mockSaveAttachment = vi.mocked(saveAttachment);
      mockEnqueue.mockClear();
      mockSaveAttachment.mockClear();

      const request = makeBodyRequest(Buffer.from(JSON.stringify({
        message: "test",
        async: asyncValue,
        files: [{ data: Buffer.from("file").toString("base64"), filename: "file.txt", mimeType: "text/plain" }],
      })));
      const response = makeMockResponse();

      await handleChatRequest(request, response as unknown as http.ServerResponse);

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body ?? "{}").error).toMatch(/async.*boolean/i);
      expect(mockSaveAttachment).not.toHaveBeenCalled();
      expect(mockEnqueue).not.toHaveBeenCalled();
    });
  }

  it("keeps required-content validation for async requests", async () => {
    const mockEnqueue = vi.mocked(enqueueMessage);
    mockEnqueue.mockClear();
    const request = makeBodyRequest(Buffer.from(JSON.stringify({ async: true })));
    const response = makeMockResponse();

    await handleChatRequest(request, response as unknown as http.ServerResponse);

    expect(response.statusCode).toBe(400);
    expect(response.body).toBe(JSON.stringify({ error: "At least one of 'message', 'attachments', or 'files' must be present" }));
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it("logs a detached enqueue rejection without sending another response", async () => {
    const mockEnqueue = vi.mocked(enqueueMessage);
    mockEnqueue.mockClear();
    const deferred = createDeferred<string>();
    mockEnqueue.mockReturnValueOnce(deferred.promise);
    const error = new Error("queue failed");
    const logErrorSpy = vi.spyOn(log, "error").mockImplementation(() => {});
    const request = makeBodyRequest(Buffer.from(JSON.stringify({ message: "test", async: true })));
    const response = makeMockResponse();
    const writeHeadSpy = vi.spyOn(response, "writeHead");
    const endSpy = vi.spyOn(response, "end");

    try {
      await handleChatRequest(request, response as unknown as http.ServerResponse);
      deferred.reject(error);

      await vi.waitFor(() => {
        expect(logErrorSpy).toHaveBeenCalledWith("[stavrobot] Error processing asynchronous chat request:", error);
      });

      expect(response.statusCode).toBe(202);
      expect(response.body).toBe(JSON.stringify({ accepted: true }));
      expect(writeHeadSpy).toHaveBeenCalledOnce();
      expect(endSpy).toHaveBeenCalledOnce();
    } finally {
      logErrorSpy.mockRestore();
    }
  });
});

// Sends a raw request over a socket so the test controls the exact request line and
// headers the server parses, which http.request would not allow for malformed ones.
function sendRawRequest(server: http.Server, rawRequest: string): Promise<string> {
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Server is not listening on a TCP port.");
  }
  return new Promise((resolve, reject) => {
    const socket = net.connect(address.port, "127.0.0.1", () => {
      socket.write(rawRequest);
    });
    let response = "";
    socket.on("data", (chunk: Buffer) => {
      response += chunk.toString();
    });
    socket.on("end", () => resolve(response));
    socket.on("error", reject);
  });
}

describe("page response headers", () => {
  it("serves a page's own Content-Security-Policy in place of the global one", async () => {
    const pagePolicy = "default-src 'self'; img-src https://tiles.example.com";
    const pool = {
      query: vi.fn().mockImplementation((text: string, values: string[]) => {
        const isKnownPage = values[0] === "map";
        return Promise.resolve({
          rows: isKnownPage ? [{ mimetype: "text/html", data: Buffer.from("<h1>Map</h1>"), is_public: true, queries: null, mutations: null, headers: { "Content-Security-Policy": pagePolicy } }] : [],
          rowCount: isKnownPage ? 1 : 0,
        } as unknown as QueryResult);
      }),
    } as unknown as Pool;
    const server = createAppServer({} as unknown as Config, pool);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const pageResponse = await sendRawRequest(server, "GET /pages/map HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      expect(pageResponse.startsWith("HTTP/1.1 200 ")).toBe(true);
      // Counting occurrences also catches the two policies being sent side by side,
      // which a browser would apply as one intersection rather than the page's policy.
      const policyCount = pageResponse.toLowerCase().split("content-security-policy:").length - 1;
      expect(policyCount).toBe(1);
      expect(pageResponse).toContain(`Content-Security-Policy: ${pagePolicy}\r\n`);
      expect(pageResponse).not.toContain(CSP_HEADER_VALUE);

      // A missing page keeps the global policy only.
      const missingResponse = await sendRawRequest(server, "GET /pages/missing HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      expect(missingResponse.startsWith("HTTP/1.1 404 ")).toBe(true);
      expect(missingResponse).toContain(`Content-Security-Policy: ${CSP_HEADER_VALUE}`);
      expect(missingResponse).not.toContain(pagePolicy);
    } finally {
      server.close();
    }
  });

  // A page sets its own headers, so an agent-written page could be fetched as a
  // service worker script and then control the whole origin. The browser marks
  // such a fetch with this header, and the request must be refused before the
  // page is looked up.
  it("answers a service worker script request for a page with 403, without looking the page up", async () => {
    const pool = { query: vi.fn() } as unknown as Pool;
    const server = createAppServer({} as unknown as Config, pool);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const response = await sendRawRequest(server, "GET /pages/map HTTP/1.1\r\nHost: localhost\r\nService-Worker: script\r\nConnection: close\r\n\r\n");
      expect(response.startsWith("HTTP/1.1 403 ")).toBe(true);
      expect(vi.mocked(pool.query)).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });
});

describe("stored file route", () => {
  it("requires auth and answers with the sandbox policy in place of the global one", async () => {
    const password = "secret";
    const authorization = `Authorization: Basic ${Buffer.from(`user:${password}`).toString("base64")}\r\n`;
    const storedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "stavrobot-stored-route-"));
    await fs.writeFile(path.join(storedDirectory, "12"), "image bytes");
    vi.mocked(getStoredFile).mockResolvedValue({
      filePath: path.join(storedDirectory, "12"),
      file: { id: "12", filename: "photo.png", mimetype: "image/png", size: 11, description: "", createdAt: new Date() },
    });
    const server = createAppServer({ password } as unknown as Config, {} as unknown as Pool);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const unauthorizedResponse = await sendRawRequest(server, "GET /files/12 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      expect(unauthorizedResponse.startsWith("HTTP/1.1 401 ")).toBe(true);
      const unauthorizedPolicyCount = unauthorizedResponse.toLowerCase().split("content-security-policy:").length - 1;
      expect(unauthorizedPolicyCount).toBe(1);
      expect(unauthorizedResponse).toContain("Content-Security-Policy: sandbox\r\n");
      expect(unauthorizedResponse).not.toContain(CSP_HEADER_VALUE);

      const servedResponse = await sendRawRequest(server, `GET /files/12 HTTP/1.1\r\nHost: localhost\r\n${authorization}Connection: close\r\n\r\n`);
      expect(servedResponse.startsWith("HTTP/1.1 200 ")).toBe(true);
      // Counting also catches the two policies being sent side by side.
      const policyCount = servedResponse.toLowerCase().split("content-security-policy:").length - 1;
      expect(policyCount).toBe(1);
      expect(servedResponse).toContain("Content-Security-Policy: sandbox\r\n");
      expect(servedResponse).not.toContain(CSP_HEADER_VALUE);
      expect(servedResponse).toContain("Content-Type: image/png\r\n");
      expect(servedResponse).toContain("Content-Length: 11\r\n");
      expect(servedResponse.endsWith("image bytes")).toBe(true);

      // Each refused text would otherwise steer a disk path or reach Postgres.
      // The mock answers the one lookup with "12", an id from before the
      // ShortUUID migration, which is still accepted.
      for (const idText of ["", "a/b", "..%2F12", "v3sbQ2dYGDQ37oUhK2cJ4uXX", "a%20b"]) {
        const invalidIdResponse = await sendRawRequest(server, `GET /files/${idText} HTTP/1.1\r\nHost: localhost\r\n${authorization}Connection: close\r\n\r\n`);
        expect(invalidIdResponse.startsWith("HTTP/1.1 404 ")).toBe(true);
      }
      expect(vi.mocked(getStoredFile)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(getStoredFile)).toHaveBeenCalledWith(expect.anything(), "12");

      const shortUuidResponse = await sendRawRequest(server, `GET /files/v3sbQ2dYGDQ37oUhK2cJ4u HTTP/1.1\r\nHost: localhost\r\n${authorization}Connection: close\r\n\r\n`);
      expect(shortUuidResponse.startsWith("HTTP/1.1 200 ")).toBe(true);
      expect(vi.mocked(getStoredFile)).toHaveBeenLastCalledWith(expect.anything(), "v3sbQ2dYGDQ37oUhK2cJ4u");
    } finally {
      server.close();
      await fs.rm(storedDirectory, { recursive: true, force: true });
    }
  });
});

// Each case is sent over a socket because the check reads the exact Host and Origin
// headers the server parsed. "Handled normally" means the request reached its route:
// POST /chat answers 200 with the mocked queue, an unknown GET answers 404, and the
// public bot verify route answers 404 for an empty body.
describe("createAppServer cross-site write refusal", () => {
  const password = "secret";
  const authorization = `Authorization: Basic ${Buffer.from(`user:${password}`).toString("base64")}\r\n`;
  const chatBody = JSON.stringify({ message: "hello" });
  const cases: Array<{
    label: string;
    method: string;
    pathname: string;
    headers: Array<string>;
    expectedStatus: number;
  }> = [
    {
      label: "a foreign Origin on an authenticated POST",
      method: "POST", pathname: "/chat", headers: ["Host: localhost", "Origin: https://evil.example"], expectedStatus: 403,
    },
    {
      label: "a null Origin on an authenticated POST",
      method: "POST", pathname: "/chat", headers: ["Host: localhost", "Origin: null"], expectedStatus: 403,
    },
    {
      label: "an Origin that does not parse as a URL on an authenticated POST",
      method: "POST", pathname: "/chat", headers: ["Host: localhost", "Origin: https://"], expectedStatus: 403,
    },
    {
      label: "a same-origin Origin on an authenticated POST",
      method: "POST", pathname: "/chat", headers: ["Host: localhost", "Origin: http://localhost"], expectedStatus: 200,
    },
    {
      label: "no Origin on an authenticated POST",
      method: "POST", pathname: "/chat", headers: ["Host: localhost"], expectedStatus: 200,
    },
    {
      label: "an Origin matching X-Forwarded-Host but not Host",
      method: "POST", pathname: "/chat",
      headers: ["Host: localhost", "X-Forwarded-Host: public.example.com, proxy.internal", "Origin: https://public.example.com"],
      expectedStatus: 200,
    },
    {
      label: "an Origin that is only a later value of X-Forwarded-Host",
      method: "POST", pathname: "/chat",
      headers: ["Host: internal.example", "X-Forwarded-Host: other.example, public.example.com", "Origin: https://public.example.com"],
      expectedStatus: 403,
    },
    {
      label: "a foreign Origin on an authenticated GET",
      method: "GET", pathname: "/no-such-route", headers: ["Host: localhost", "Origin: https://evil.example"], expectedStatus: 404,
    },
    {
      label: "a foreign Origin on a public POST route",
      method: "POST", pathname: "/bot/verify", headers: ["Host: localhost", "Origin: https://evil.example"], expectedStatus: 404,
    },
  ];

  it.each(cases)("answers $expectedStatus when sent $label", async ({ method, pathname, headers, expectedStatus }) => {
    vi.mocked(enqueueMessage).mockClear();
    const server = createAppServer({ password } as unknown as Config, {} as Pool);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const isChat = pathname === "/chat";
      const contentType = isChat ? "Content-Type: application/json\r\n" : "";
      const body = isChat ? chatBody : "";
      const raw = `${method} ${pathname} HTTP/1.1\r\n${headers.join("\r\n")}\r\n${authorization}${contentType}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
      const response = await sendRawRequest(server, raw);
      expect(response.startsWith(`HTTP/1.1 ${expectedStatus} `)).toBe(true);
      if (expectedStatus === 403) {
        expect(response).toContain(JSON.stringify({ error: "Cross-site request refused" }));
      }
    } finally {
      server.close();
    }
  });

  it("sets the nosniff header and frame-ancestors on every response", async () => {
    const server = createAppServer({ password } as unknown as Config, {} as Pool);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const response = await sendRawRequest(server, "GET /no-such-route HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      expect(response).toContain("X-Content-Type-Options: nosniff\r\n");
      expect(CSP_HEADER_VALUE).toContain("frame-ancestors 'self'");
    } finally {
      server.close();
    }
  });
});

describe("approvals routes", () => {
  // Each case is sent over a socket so the real server answers it: authentication
  // and the content type check live in the server and in the handler, not in a
  // function a test could call directly.
  it.each([
    { label: "approve without a password", method: "POST", pathname: "/api/approvals/approve", password: false, contentType: "application/json", status: 401 },
    { label: "revoke without a password", method: "POST", pathname: "/api/approvals/revoke", password: false, contentType: "application/json", status: 401 },
    { label: "approve with a form content type", method: "POST", pathname: "/api/approvals/approve", password: true, contentType: "application/x-www-form-urlencoded", status: 415 },
    { label: "revoke with a form content type", method: "POST", pathname: "/api/approvals/revoke", password: true, contentType: "application/x-www-form-urlencoded", status: 415 },
    { label: "approve with no content type", method: "POST", pathname: "/api/approvals/approve", password: true, contentType: "", status: 415 },
    { label: "ask for a request without a password", method: "POST", pathname: "/api/approvals/request", password: false, contentType: "application/json", status: 401 },
    { label: "ask for a request with a form content type", method: "POST", pathname: "/api/approvals/request", password: true, contentType: "application/x-www-form-urlencoded", status: 415 },
  ])("rejects $label with $status", async ({ method, pathname, password, contentType, status }) => {
    const server = createAppServer({ password: "secret" } as unknown as Config, {} as Pool);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const authorization = password ? `Authorization: Basic ${Buffer.from("user:secret").toString("base64")}\r\n` : "";
      const type = contentType === "" ? "" : `Content-Type: ${contentType}\r\n`;
      const raw = `${method} ${pathname} HTTP/1.1\r\nHost: localhost\r\n${authorization}${type}Content-Length: 0\r\nConnection: close\r\n\r\n`;
      const response = await sendRawRequest(server, raw);
      expect(response.startsWith(`HTTP/1.1 ${status} `)).toBe(true);
    } finally {
      server.close();
    }
  });
});

describe("createAppServer request URL parsing", () => {
  it("ignores a malformed Host header, rejects a malformed request target, and keeps serving", async () => {
    // A password is set so the requests below reach the authentication check, which
    // runs after the URL is parsed.
    const server = createAppServer({ password: "secret" } as unknown as Config, {} as Pool);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;

    try {
      // The Host header must not take part in parsing the request target. This request
      // used to throw in the request handler, outside every try/catch, and terminate the
      // process. It must now be handled as the ordinary unauthenticated request it is.
      const malformedHostResponse = await sendRawRequest(
        server,
        "GET / HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n",
      );
      expect(malformedHostResponse.startsWith("HTTP/1.1 401 Unauthorized\r\n")).toBe(true);

      // An absolute-form target that is not a valid URL must be rejected, not thrown.
      const malformedTargetResponse = await sendRawRequest(
        server,
        "GET http://[::1/x HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n",
      );
      expect(malformedTargetResponse.startsWith("HTTP/1.1 400 Bad Request\r\n")).toBe(true);
      expect(malformedTargetResponse).toContain(JSON.stringify({ error: "Malformed request target" }));

      // An authenticated request proves the server still serves after both malformed requests.
      const followUp = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const authorization = `Basic ${Buffer.from("user:secret").toString("base64")}`;
        const request = http.request(
          { port, host: "127.0.0.1", path: "/no-such-route", headers: { authorization } },
          resolve,
        );
        request.on("error", reject);
        request.end();
      });
      const body = await new Promise<string>((resolve) => {
        let text = "";
        followUp.on("data", (chunk: Buffer) => {
          text += chunk.toString();
        });
        followUp.on("end", () => resolve(text));
      });

      expect(followUp.statusCode).toBe(404);
      expect(body).toBe(JSON.stringify({ error: "Not found" }));
    } finally {
      server.close();
    }
  });
});
