import { createHash, randomBytes, timingSafeEqual } from "crypto";
import http from "http";
import type pg from "pg";
import type { Config } from "./config.js";
import { isInAllowlist } from "./allowlist.js";
import { enqueueMessage } from "./queue.js";
import { resolveInterlocutor } from "./database.js";
import { log } from "./log.js";

// The send must outlast the peer's call-back to this bot, which happens inside
// it. Both limits are generous for an exchange that normally takes under a
// second, so that a slow DNS lookup or TLS handshake does not fail a send. They
// are not higher because the queue runs one turn at a time: a peer that never
// answers holds the sending agent's turn for the whole message timeout, and a
// forged request holds one call-back slot for the whole verify timeout.
const MESSAGE_TIMEOUT_MS = 30_000;
const VERIFY_TIMEOUT_MS = 10_000;
const MAX_MESSAGES_PER_HOUR = 30;
// Call-backs in flight at once from one peer host. The message route is public,
// so without this cap an unauthenticated caller could hold any number of
// connections open to a host the owner listed.
const MAX_CALL_BACKS_IN_FLIGHT = 5;
const MAX_REPLY_BYTES = 8 * 1024;
const MAX_REQUEST_BYTES = 256 * 1024;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const TOKEN_BYTES = 32;

// Copied rather than imported from index.ts: index.ts imports the queue, and
// the queue reaches the send tools, which import this module for the send
// function, so importing index.ts here would close an import cycle.
async function readRequestBody(
  request: http.IncomingMessage,
  maxBytes: number = MAX_REQUEST_BYTES,
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    totalBytes += (chunk as Buffer).length;
    if (totalBytes > maxBytes) {
      request.pause();
      throw new Error("Request body too large");
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

function sendJson(response: http.ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(payload));
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

// Both sides are hashed before the comparison so the buffers always have the
// same length: timingSafeEqual throws on a length mismatch, and a digest that
// is one byte short would otherwise turn a wrong answer into a 500.
function equalsInConstantTime(expected: string, provided: string): boolean {
  const expectedDigest = createHash("sha256").update(expected, "utf-8").digest();
  const providedDigest = createHash("sha256").update(provided, "utf-8").digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

// The host name this bot is reachable at, or undefined when publicHostname is
// not an https URL. Bots talk HTTPS in both directions, so without it the bot
// can neither receive (the route answers 404) nor send.
export function getOwnBotHost(config: Config): string | undefined {
  const ownUrl = new URL(config.publicHostname);
  return ownUrl.protocol === "https:" ? ownUrl.host : undefined;
}

interface PendingToken {
  to: string;
  digest: string;
}

// A token is present only while its own send is in progress, so the map doubles
// as the proof: a call-back that names a token from here was provoked by a
// message this bot sent moments ago.
const pendingTokens = new Map<string, PendingToken>();

export type BotSendOutcome =
  | { outcome: "accepted" }
  | { outcome: "rejected"; status: number; code: string | undefined }
  // The peer did not answer with an HTTP status at all.
  | { outcome: "unreachable"; timedOut: boolean };

// Reads the JSON of a peer's reply up to a fixed size and returns it, or
// undefined when the reply is larger than that or is not JSON. The reply is
// controlled by another owner's bot, so it is never read without a limit; every
// body in the contract is a few dozen bytes.
async function readJsonReply(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return undefined;
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    totalBytes += value.byteLength;
    if (totalBytes > MAX_REPLY_BYTES) {
      // Cancelling releases the connection instead of downloading the rest.
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf-8")) as unknown;
  } catch {
    return undefined;
  }
}

function readErrorCode(body: unknown): string | undefined {
  if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") {
    return body.error;
  }
  return undefined;
}

// Sends one text message to a peer bot and returns what the peer answered. The
// peer's reply is reduced to a status and an error code on purpose: the text
// the agent sees is chosen locally from those, never taken from the peer.
export async function sendBotMessage(config: Config, peerHost: string, message: string): Promise<BotSendOutcome> {
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  pendingTokens.set(token, { to: peerHost, digest: sha256Hex(message) });
  // The request and the read of the reply share one catch: a peer that sends its
  // headers and then drops the connection fails during the read, not the
  // request, and that must count as unreachable too rather than escape the tool.
  try {
    const response = await fetch(`https://${peerHost}/bot/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: getOwnBotHost(config), to: peerHost, token, message }),
      // The token and the message must not be handed to whatever sits behind
      // a redirect on the peer's host.
      redirect: "error",
      signal: AbortSignal.timeout(MESSAGE_TIMEOUT_MS),
    });

    if (response.status === 202) {
      const body = await readJsonReply(response);
      if (typeof body === "object" && body !== null && "accepted" in body && body.accepted === true) {
        return { outcome: "accepted" };
      }
      // A 202 without the JSON body of the contract is reported with its
      // status alone.
      return { outcome: "rejected", status: response.status, code: undefined };
    }
    return { outcome: "rejected", status: response.status, code: readErrorCode(await readJsonReply(response)) };
  } catch (error) {
    const errorName = error instanceof Error ? error.name : "";
    return { outcome: "unreachable", timedOut: errorName === "TimeoutError" || errorName === "AbortError" };
  } finally {
    pendingTokens.delete(token);
  }
}

async function verifySenderByCallBack(from: string, to: string, token: string, digest: string): Promise<boolean> {
  try {
    // The call-back goes to the host named in 'from', which has passed the
    // allowlist, so only a host the owner listed can make this bot send a
    // request. Redirects are refused for the same reason as on the send.
    const response = await fetch(`https://${from}/bot/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, to, digest }),
      redirect: "error",
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      // The body is never read on this path, and leaving it open would hold
      // the connection until the timeout, after the in-flight slot was freed.
      await response.body?.cancel();
      return false;
    }
    const body = await readJsonReply(response);
    return typeof body === "object" && body !== null && "valid" in body && body.valid === true;
  } catch (error) {
    // A timeout, a name that does not resolve, a redirect or a bad certificate
    // all mean the same thing: the sender could not prove it runs at that host.
    log.warn(`[stavrobot] Bot call-back to ${from} failed: ${error instanceof Error ? error.name : "unknown error"}`);
    return false;
  }
}

interface BotMessagePayload {
  from: string;
  to: string;
  token: string;
  message: string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function parseBotMessagePayload(body: string): BotMessagePayload | undefined {
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
    return undefined;
  }
  const { from, to, token, message } = parsedBody as Record<string, unknown>;
  if (!isNonEmptyString(from) || !isNonEmptyString(to) || !isNonEmptyString(token) || !isNonEmptyString(message)) {
    return undefined;
  }
  return { from, to, token, message };
}

// Acceptance timestamps per peer host, newest last. Only peers in the allowlist
// can get here, so the map is bounded by the size of the allowlist.
const acceptedAtByPeer = new Map<string, number[]>();

// Returns true when the peer is under the limit, and records the acceptance in
// that case. Called only after a successful call-back, so an unverified sender
// cannot spend the quota of an allowlisted host.
// Call-backs in flight per peer host. Only peers in the allowlist reach this
// map, and the entry is removed at zero, so it stays as small as the allowlist.
const callBacksInFlight = new Map<string, number>();

// Takes one call-back slot for the peer when one is free.
function tryReserveCallBackSlot(peerHost: string): boolean {
  const inFlight = callBacksInFlight.get(peerHost) ?? 0;
  if (inFlight >= MAX_CALL_BACKS_IN_FLIGHT) {
    return false;
  }
  callBacksInFlight.set(peerHost, inFlight + 1);
  return true;
}

function releaseCallBackSlot(peerHost: string): void {
  const remaining = (callBacksInFlight.get(peerHost) ?? 1) - 1;
  if (remaining === 0) {
    callBacksInFlight.delete(peerHost);
  } else {
    callBacksInFlight.set(peerHost, remaining);
  }
}

function admitWithinRateLimit(peerHost: string): boolean {
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const recent = (acceptedAtByPeer.get(peerHost) ?? []).filter((timestamp) => timestamp > windowStart);
  if (recent.length >= MAX_MESSAGES_PER_HOUR) {
    acceptedAtByPeer.set(peerHost, recent);
    return false;
  }
  recent.push(now);
  acceptedAtByPeer.set(peerHost, recent);
  return true;
}

// This route is public, so an unauthenticated client can reach it. The caller
// does not await it and the process has no handler for unhandled rejections,
// so a rejection here would end the process: a client that closes the
// connection mid-body or a failing database query must become a 500 instead.
export async function handleBotMessageRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  config: Config,
  pool: pg.Pool,
): Promise<void> {
  try {
    await answerBotMessage(request, response, config, pool);
  } catch (error) {
    log.error("[stavrobot] Error handling bot message:", error instanceof Error ? error.message : String(error));
    // A client that is already gone cannot be written to.
    if (!response.headersSent) {
      sendJson(response, 500, { error: "internal_error" });
    }
  }
}

async function answerBotMessage(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  config: Config,
  pool: pg.Pool,
): Promise<void> {
  // The feature is not discoverable when it cannot work, the same way the
  // OpenAI-compatible routes answer 404 when they are off.
  const ownHost = getOwnBotHost(config);
  if (ownHost === undefined) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  let body: string;
  try {
    body = await readRequestBody(request);
  } catch (error) {
    // An oversized body is refused as malformed, since the contract has no
    // status for it and a valid message is far below the limit. Any other
    // failure, such as the client disconnecting mid-body, is left to the
    // caller and becomes a 500.
    if (!(error instanceof Error && error.message === "Request body too large")) {
      throw error;
    }
    sendJson(response, 400, { error: "bad_request" });
    return;
  }

  const payload = parseBotMessagePayload(body);
  if (payload === undefined) {
    sendJson(response, 400, { error: "bad_request" });
    return;
  }
  const { from, token, message } = payload;

  if (payload.to !== ownHost) {
    sendJson(response, 400, { error: "bad_request" });
    return;
  }

  // Checked before the call-back: otherwise anyone could make this bot send a
  // request to any host named in 'from'.
  if (!isInAllowlist("bot", from)) {
    // Until this check passes, 'from' is unauthenticated text that can hold
    // line breaks, so it is truncated and JSON-quoted to keep the log intact.
    log.warn(`[stavrobot] Bot message refused: ${JSON.stringify(from.slice(0, 100))} is not in the bot allowlist`);
    sendJson(response, 403, { error: "not_allowed" });
    return;
  }

  // Checked after the allowlist and before the call-back, so only an allowlisted
  // host can be targeted, and without starting a request when the peer is at
  // the cap. The hourly limit below is counted per message; this one is per
  // connection held open at the same time.
  if (!tryReserveCallBackSlot(from)) {
    sendJson(response, 429, { error: "rate_limited" });
    return;
  }

  const digest = sha256Hex(message);
  let verified: boolean;
  try {
    verified = await verifySenderByCallBack(from, ownHost, token, digest);
  } finally {
    releaseCallBackSlot(from);
  }
  if (!verified) {
    log.warn(`[stavrobot] Bot message from ${from} refused: call-back verification failed`);
    sendJson(response, 401, { error: "verification_failed" });
    return;
  }

  if (!admitWithinRateLimit(from)) {
    sendJson(response, 429, { error: "rate_limited" });
    return;
  }

  // The queue repeats this lookup, but running it here lets the sender get an
  // error instead of a 202 followed by a silent drop.
  const interlocutor = await resolveInterlocutor(pool, "bot", from);
  if (interlocutor === null) {
    sendJson(response, 403, { error: "no_contact" });
    return;
  }

  log.info(`[stavrobot] Enqueueing bot message from: ${from}`);
  // Not awaited: the peer gets its 202 before the agent turn runs, and the
  // turn's result is never sent back to it.
  void enqueueMessage(message, "bot", from).catch((error: unknown) => {
    log.error("[stavrobot] Error processing bot message:", error instanceof Error ? error.message : String(error));
  });
  sendJson(response, 202, { accepted: true });
}

// The call-back is answered by this bot while it is the sender, so the request
// comes from the peer that received the message. Every failure, malformed body
// included, is a 404 so that the route does not reveal which tokens exist.
export async function handleBotVerifyRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  let body: string;
  try {
    body = await readRequestBody(request);
  } catch {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body);
  } catch {
    sendJson(response, 404, { error: "Not found" });
    return;
  }
  if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }
  const { token, to, digest } = parsedBody as Record<string, unknown>;
  if (!isNonEmptyString(token) || !isNonEmptyString(to) || !isNonEmptyString(digest)) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  const pending = pendingTokens.get(token);
  // The token must be pending for exactly this 'to' and this digest. Without
  // that binding, a peer that received a token from this bot could forward it
  // to a third bot that also trusts this bot.
  if (
    pending === undefined ||
    pending.to !== to ||
    !equalsInConstantTime(pending.digest, digest)
  ) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  // Consuming the token here is what makes it one-time: a replay finds nothing
  // pending and is refused by the check above.
  pendingTokens.delete(token);
  sendJson(response, 200, { valid: true });
}
