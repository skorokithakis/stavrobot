import { createHash, randomUUID, timingSafeEqual } from "crypto";
import http from "http";
import { enqueueMessage } from "./queue.js";
import { log } from "./log.js";

// The id reported by GET /v1/models and echoed when the client omits "model".
// Stavrobot serves one agent, so it never varies by request.
const MODEL_ID = "stavrobot";

async function readRequestBody(
  request: http.IncomingMessage,
  maxBytes: number = 1 * 1024 * 1024,
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  // The iterator must not destroy the request when the loop is left early, or the
  // connection closes before the 413 response can be written.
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

function checkBearerToken(request: http.IncomingMessage, token: string): boolean {
  const authHeader = request.headers["authorization"];
  if (authHeader === undefined) {
    return false;
  }
  // The scheme is matched case-insensitively, as RFC 9110 requires for it.
  const match = /^bearer +/i.exec(authHeader);
  if (match === null) {
    return false;
  }
  // Compare sha256 digests rather than the raw tokens so the lengths passed to
  // timingSafeEqual are always equal (it throws on length mismatch) and the
  // comparison runs in constant time to avoid timing-based token recovery.
  const providedDigest = createHash("sha256").update(authHeader.slice(match[0].length)).digest();
  const expectedDigest = createHash("sha256").update(token).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function sendJson(response: http.ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(payload));
}

function sendError(response: http.ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  sendJson(response, status, { error: { message, type: "invalid_request_error" } }, headers);
}

function extractText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const texts: string[] = [];
  for (const part of content) {
    if (
      typeof part === "object" &&
      part !== null &&
      (part as Record<string, unknown>).type === "text" &&
      typeof (part as Record<string, unknown>).text === "string"
    ) {
      texts.push((part as Record<string, unknown>).text as string);
    }
  }
  return texts.join("\n");
}

// Only the last user message is used: Stavrobot keeps its own history, so the
// earlier ones in the request would be sent to the agent twice.
function findLastUserText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) {
    return undefined;
  }
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (
      typeof message === "object" &&
      message !== null &&
      (message as Record<string, unknown>).role === "user"
    ) {
      return extractText((message as Record<string, unknown>).content);
    }
  }
  return undefined;
}

// A missing token means the [openaiApi] section is absent, in which case both
// routes answer 404 so that the feature is not discoverable when it is off.
export async function handleOpenAiApiRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  token: string | undefined,
  pathname: string,
): Promise<void> {
  if (token === undefined) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  if (!checkBearerToken(request, token)) {
    log.info("[stavrobot] OpenAI API request rejected: invalid or missing Authorization header:", pathname);
    sendError(response, 401, "Unauthorized", { "WWW-Authenticate": "Bearer" });
    return;
  }

  if (pathname === "/v1/models") {
    sendJson(response, 200, { object: "list", data: [{ id: MODEL_ID, object: "model" }] });
    return;
  }

  try {
    const body = await readRequestBody(request);
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(body);
    } catch {
      sendError(response, 400, "Invalid JSON");
      return;
    }

    if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
      sendError(response, 400, "Request body must be a JSON object");
      return;
    }
    const bodyObject = parsedBody as Record<string, unknown>;

    if (bodyObject.stream === true) {
      sendError(response, 400, "Streaming is not supported. Send the request without stream or with stream set to false.");
      return;
    }

    const text = findLastUserText(bodyObject.messages);
    if (text === undefined || text.trim() === "") {
      sendError(response, 400, "messages must contain a user message with non-empty text");
      return;
    }

    const model = typeof bodyObject.model === "string" ? bodyObject.model : MODEL_ID;
    log.info("[stavrobot] OpenAI API chat completion received");
    const reply = await enqueueMessage(text, "openai-api");
    log.info("[stavrobot] OpenAI API chat completion finished, reply length:", reply.length);

    sendJson(response, 200, {
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
    });
  } catch (error) {
    if (error instanceof Error && error.message === "Request body too large") {
      sendError(response, 413, "Request body too large");
      // The client may still be sending. Close the connection only once the
      // response has been flushed, so it receives the 413 instead of a reset.
      response.once("finish", () => request.destroy());
      return;
    }
    log.error("[stavrobot] Error handling OpenAI API request:", error);
    sendError(response, 500, error instanceof Error ? error.message : String(error));
  }
}
