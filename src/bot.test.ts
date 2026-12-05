import { createHash } from "crypto";
import http from "http";
import { Readable } from "stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { Config } from "./config.js";
import { saveAllowlist } from "./allowlist.js";
import { enqueueMessage } from "./queue.js";
import { resolveInterlocutor } from "./database.js";
import { handleBotMessageRequest, handleBotVerifyRequest, sendBotMessage } from "./bot.js";

// The allowlist module writes allowlist.json when it is saved; the automock
// makes that write a no-op so the tests never touch the filesystem.
vi.mock("fs");

vi.mock("./queue.js", () => ({
  enqueueMessage: vi.fn().mockResolvedValue(""),
}));

vi.mock("./database.js", () => ({
  resolveInterlocutor: vi.fn(),
}));

const OWN_HOST = "bot.example.com";
const PEER_HOST = "peer.example.com";

interface MockResponse {
  statusCode: number | undefined;
  body: string | undefined;
  writeHead(status: number): void;
  end(body: string): void;
}

function makeMockResponse(): MockResponse {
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

function makeRequest(body: string): http.IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(body)]), { headers: {}, method: "POST" }) as unknown as http.IncomingMessage;
}

function parsedBody(response: MockResponse): Record<string, unknown> {
  return JSON.parse(response.body ?? "{}") as Record<string, unknown>;
}

function digestOf(message: string): string {
  return createHash("sha256").update(message, "utf-8").digest("hex");
}

interface MessagePayload {
  from: string;
  to: string;
  token: string;
  message: string;
}

async function postMessage(payload: Partial<MessagePayload> = {}, options: { rawBody?: string; hostname?: string } = {}): Promise<MockResponse> {
  const response = makeMockResponse();
  const fullPayload: MessagePayload = { from: PEER_HOST, to: OWN_HOST, token: "peer-token", message: "hello", ...payload };
  const body = options.rawBody ?? JSON.stringify(fullPayload);
  await handleBotMessageRequest(
    makeRequest(body),
    response as unknown as http.ServerResponse,
    makeConfig(options.hostname ?? `https://${OWN_HOST}`),
    {} as pg.Pool,
  );
  return response;
}

interface VerifyPayload {
  token: string;
  to: string;
  digest: string;
}

// Sends an arbitrary raw body, so malformed requests can be exercised.
async function postVerifyRaw(body: string): Promise<MockResponse> {
  const response = makeMockResponse();
  await handleBotVerifyRequest(makeRequest(body), response as unknown as http.ServerResponse);
  return response;
}

async function postVerify(payload: VerifyPayload): Promise<MockResponse> {
  return postVerifyRaw(JSON.stringify(payload));
}

function makeConfig(publicHostname: string = `https://${OWN_HOST}`): Config {
  return { publicHostname } as Config;
}

// The call-back the receiver sends to https://<from>/bot/verify, as the fetch
// stub received it.
interface CallBackPayload {
  token: string;
  to: string;
  digest: string;
}

function stubPeerVerifyReply(reply: { status: number; body: unknown } | "unreachable"): CallBackPayload[] {
  const callBacks: CallBackPayload[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit): Promise<Response> => {
      callBacks.push(JSON.parse(init.body as string) as CallBackPayload);
      if (reply === "unreachable") {
        throw new TypeError("fetch failed");
      }
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    }),
  );
  return callBacks;
}

// Simulates the peer's call-back to this bot's own /bot/verify while a send
// from this bot is in progress, then answers the send as the peer would.
async function sendTriggeringCallBack(
  message: string,
  onMessage: (sent: MessagePayload) => Promise<void>,
): Promise<ReturnType<typeof sendBotMessage>> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit): Promise<Response> => {
      expect(url).toBe(`https://${PEER_HOST}/bot/message`);
      await onMessage(JSON.parse(init.body as string) as MessagePayload);
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    }),
  );
  return sendBotMessage(makeConfig(), PEER_HOST, message);
}

beforeEach(() => {
  saveAllowlist({ signal: [], telegram: [], whatsapp: [], email: [], bot: [PEER_HOST], notes: {} });
  vi.mocked(resolveInterlocutor).mockReset();
  vi.mocked(resolveInterlocutor).mockResolvedValue({
    interlocutorId: 7,
    identityId: 11,
    agentId: 1,
    isOwner: false,
    displayName: "Peer bot",
    mentionsOnly: false,
  });
  vi.mocked(enqueueMessage).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("POST /bot/message", () => {
  it("refuses a host outside the bot allowlist before any call-back is made", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await postMessage({ from: "stranger.example.com" });

    expect(response.statusCode).toBe(403);
    expect(parsedBody(response)).toEqual({ error: "not_allowed" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resolveInterlocutor).not.toHaveBeenCalled();
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it.each([
    { label: "invalid JSON", options: { rawBody: "{" } },
    { label: "a JSON array", options: { rawBody: "[]" } },
    { label: "a JSON string", options: { rawBody: '"hello"' } },
    { label: "a missing token", options: { payload: { token: undefined } } },
    { label: "an empty message", options: { payload: { message: "" } } },
    { label: "a numeric token", options: { payload: { token: 42 } } },
  ])("answers 400 bad_request without a call-back when given $label", async ({ options }) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await postMessage(options.payload, options);

    expect(response.statusCode).toBe(400);
    expect(parsedBody(response)).toEqual({ error: "bad_request" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("answers 400 bad_request when 'to' names another bot", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await postMessage({ to: "other.example.com" });

    expect(response.statusCode).toBe(400);
    expect(parsedBody(response)).toEqual({ error: "bad_request" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 404 when the own public hostname is not https", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await postMessage({}, { hostname: `http://${OWN_HOST}` });

    expect(response.statusCode).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { label: "a 404 for the token", reply: { status: 404, body: { error: "Not found" } } },
    { label: "a refusal", reply: { status: 200, body: { valid: false } } },
    { label: "no answer at all", reply: "unreachable" },
  ])("answers 401 verification_failed and enqueues nothing when the call-back gets $label", async ({ reply }) => {
    stubPeerVerifyReply(reply);

    const response = await postMessage({ message: "hello" });

    expect(response.statusCode).toBe(401);
    expect(parsedBody(response)).toEqual({ error: "verification_failed" });
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("enqueues the verified text for the peer host and answers 202", async () => {
    const callBacks = stubPeerVerifyReply({ status: 200, body: { valid: true } });

    const response = await postMessage({ token: "peer-token", message: "hello there" });

    expect(response.statusCode).toBe(202);
    expect(parsedBody(response)).toEqual({ accepted: true });
    // The call-back binds the token to this bot's host name and the text that
    // was actually enqueued.
    expect(callBacks).toEqual([{ token: "peer-token", to: OWN_HOST, digest: digestOf("hello there") }]);
    expect(enqueueMessage).toHaveBeenCalledWith("hello there", "bot", PEER_HOST);
  });

  it("answers 403 no_contact when no enabled interlocutor with an agent exists for the peer", async () => {
    stubPeerVerifyReply({ status: 200, body: { valid: true } });
    vi.mocked(resolveInterlocutor).mockResolvedValue(null);

    const response = await postMessage();

    expect(response.statusCode).toBe(403);
    expect(parsedBody(response)).toEqual({ error: "no_contact" });
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("answers 500 and resolves instead of rejecting when the interlocutor lookup throws", async () => {
    stubPeerVerifyReply({ status: 200, body: { valid: true } });
    vi.mocked(resolveInterlocutor).mockRejectedValue(new Error("database down"));

    const response = await postMessage();

    expect(response.statusCode).toBe(500);
    expect(parsedBody(response)).toEqual({ error: "internal_error" });
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("answers 500 and resolves instead of rejecting when the client disconnects mid-body", async () => {
    // A stream that delivers a first chunk and then fails, as a socket does
    // when the client closes the connection while it is still sending.
    const request = Object.assign(new Readable({ read(): void {} }), {
      headers: {},
      method: "POST",
    }) as unknown as http.IncomingMessage;
    request.push(Buffer.from("{\"from\":"));
    setImmediate(() => request.destroy(new Error("aborted")));
    const response = makeMockResponse();

    await handleBotMessageRequest(request, response as unknown as http.ServerResponse, makeConfig(), {} as pg.Pool);

    expect(response.statusCode).toBe(500);
    expect(parsedBody(response)).toEqual({ error: "internal_error" });
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("refuses the message when the peer's verify reply is larger than the reply limit", async () => {
    // Valid JSON of the contract shape, padded so that only the size limit
    // can refuse it.
    const oversizedValidReply = JSON.stringify({ valid: true, padding: "x".repeat(9 * 1024) });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(oversizedValidReply, { status: 200 })));

    const response = await postMessage();

    expect(response.statusCode).toBe(401);
    expect(parsedBody(response)).toEqual({ error: "verification_failed" });
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("holds at most five call-backs in flight per peer and answers 429 beyond that", async () => {
    const CAPPED_PEER_HOST = "capped.example.com";
    saveAllowlist({ signal: [], telegram: [], whatsapp: [], email: [], bot: [CAPPED_PEER_HOST], notes: {} });
    // The peer's verify endpoint answers only once the test releases it, so
    // every call-back stays in flight for as long as the test needs.
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(
      (_url: string): Promise<Response> => gate.then(() => new Response(JSON.stringify({ valid: true }), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);

    const inFlight = Array.from({ length: 5 }, () => postMessage({ from: CAPPED_PEER_HOST }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5));

    const refused = await postMessage({ from: CAPPED_PEER_HOST });
    expect(refused.statusCode).toBe(429);
    expect(parsedBody(refused)).toEqual({ error: "rate_limited" });
    expect(fetchMock).toHaveBeenCalledTimes(5);

    // Once the call-backs finish their slots are free again.
    release();
    const statuses = await Promise.all(inFlight);
    expect(statuses.map((response) => response.statusCode)).toEqual([202, 202, 202, 202, 202]);
    expect((await postMessage({ from: CAPPED_PEER_HOST })).statusCode).toBe(202);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("admits 30 verified messages per rolling hour from one peer", async () => {
    // A peer no other test has used, so the count starts at zero here.
    const BUSY_PEER_HOST = "busy.example.com";
    saveAllowlist({ signal: [], telegram: [], whatsapp: [], email: [], bot: [BUSY_PEER_HOST], notes: {} });
    stubPeerVerifyReply({ status: 200, body: { valid: true } });
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    vi.setSystemTime(start);

    const statuses: number[] = [];
    for (let index = 0; index < 30; index++) {
      statuses.push((await postMessage({ from: BUSY_PEER_HOST })).statusCode ?? 0);
    }
    // The 31st message within the hour is verified but still refused.
    statuses.push((await postMessage({ from: BUSY_PEER_HOST })).statusCode ?? 0);

    expect(statuses.slice(0, 30).every((status) => status === 202)).toBe(true);
    expect(statuses[30]).toBe(429);
    expect(enqueueMessage).toHaveBeenCalledTimes(30);

    // An hour later the earlier messages have left the window.
    vi.setSystemTime(start + 60 * 60 * 1000 + 1);
    expect((await postMessage({ from: BUSY_PEER_HOST })).statusCode).toBe(202);
  });
});

describe("POST /bot/verify", () => {
  it("confirms a pending token only for its own 'to' and digest, and only once", async () => {
    await sendTriggeringCallBack("hello", async (sent) => {
      const matching = { token: sent.token, to: PEER_HOST, digest: digestOf("hello") };

      // The token must name the host the message was sent to.
      expect((await postVerify({ ...matching, to: "other.example.com" })).statusCode).toBe(404);
      // It must name the digest of the text that was sent.
      expect((await postVerify({ ...matching, digest: digestOf("changed") })).statusCode).toBe(404);
      expect((await postVerify({ ...matching, token: "unknown-token" })).statusCode).toBe(404);

      const confirmed = await postVerify(matching);
      expect(confirmed.statusCode).toBe(200);
      expect(parsedBody(confirmed)).toEqual({ valid: true });

      // The same call-back again finds the token used up.
      expect((await postVerify(matching)).statusCode).toBe(404);
    });
  });

  it.each([
    { label: "invalid JSON", body: "{" },
    { label: "a JSON array", body: "[]" },
    { label: "a missing digest", body: JSON.stringify({ token: "t", to: PEER_HOST }) },
  ])("answers 404 when given $label", async ({ body }) => {
    const response = await postVerifyRaw(body);

    expect(response.statusCode).toBe(404);
  });

  it("reports a reply whose body fails after the headers as unreachable, with no token left pending", async () => {
    let sentToken: string | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit): Promise<Response> => {
        sentToken = (JSON.parse(init.body as string) as MessagePayload).token;
        // Headers arrive, then the body stream fails as it would when the peer
        // drops the connection mid-reply.
        const body = new ReadableStream({
          start(controller: ReadableStreamDefaultController<Uint8Array>): void {
            controller.error(new Error("aborted"));
          },
        });
        return new Response(body, { status: 202 });
      }),
    );

    const outcome = await sendBotMessage(makeConfig(), PEER_HOST, "hello");

    expect(outcome).toEqual({ outcome: "unreachable", timedOut: false });
    expect(sentToken).toBeDefined();
    const verifyResponse = await postVerify({ token: sentToken ?? "", to: PEER_HOST, digest: digestOf("hello") });
    expect(verifyResponse.statusCode).toBe(404);
  });

  it("keeps no token pending once the send is over", async () => {
    let sentToken: string | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit): Promise<Response> => {
        sentToken = (JSON.parse(init.body as string) as MessagePayload).token;
        throw new TypeError("fetch failed");
      }),
    );
    await sendBotMessage(makeConfig(), PEER_HOST, "hello");

    expect(sentToken).toBeDefined();
    const response = await postVerify({ token: sentToken ?? "", to: PEER_HOST, digest: digestOf("hello") });
    expect(response.statusCode).toBe(404);
  });
});

