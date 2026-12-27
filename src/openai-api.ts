import { createHash, randomUUID, timingSafeEqual } from "crypto";
import http from "http";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { enqueueMessage, stopClientRequest, type ClientSteeringHandle } from "./queue.js";
import { log } from "./log.js";
import { saveAttachment, type FileAttachment } from "./uploads.js";

// The id reported by GET /v1/models and echoed when the client omits "model".
// Stavrobot serves one agent, so it never varies by request.
const MODEL_ID = "stavrobot";

// The Visor client sends a base64 JPEG (at most 1568 px on its long side) plus
// the whole conversation history in every request, so the 1 MiB default is too
// small. The /upload endpoint uses the same limit.
const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

// Anthropic tool names are ^[a-zA-Z0-9_-]{1,64}$ and are what the agent uses for
// every client tool, so a name that breaks the pattern after prefixing would make
// the whole request fail at the provider. The endpoint rejects it up front instead.
const CLIENT_TOOL_PREFIX = "client_";
const CLIENT_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

// The result the model sees after asking the device to run a tool. The real
// result comes back in a later request, so this turn must stop here.
const CLIENT_TOOL_RESULT_TEXT = "Sent to the client. The result will arrive in a later message.";

const CLIENT_TOOL_DESCRIPTION_SUFFIX =
  "This tool runs on the user's device, not on the server. Call it to ask the device to run the tool, then end your turn immediately and wait for the result, which will arrive in a later message.";

// The image types the model providers accept. Anything else is refused before it
// can be written to the uploads directory and persisted in the transcript.
const ALLOWED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

// OpenAI defines only these two input audio formats. The agent transcribes the
// saved file with its own tools, so the endpoint only needs the right MIME type.
const ALLOWED_AUDIO_FORMATS: ReadonlyMap<string, string> = new Map([
  ["wav", "audio/wav"],
  ["mp3", "audio/mpeg"],
]);

// A turn can stay silent for minutes while tools run or a retry waits, and
// proxies and clients drop idle connections.
const STREAM_KEEP_ALIVE_INTERVAL_MS = 15_000;

const EMPTY_PARAMETERS: Record<string, unknown> = { type: "object", properties: {} };

class InvalidContentError extends Error {}
class InvalidToolsError extends Error {}

interface ClientToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

interface RecordedClientToolCall {
  id: string;
  // The name the client knows the tool by, without the client_ prefix.
  name: string;
  arguments: string;
}

async function readRequestBody(
  request: http.IncomingMessage,
  maxBytes: number = MAX_REQUEST_BODY_BYTES,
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

// Returns the device name of the token the request presents, or undefined when
// the header is missing, malformed, or matches no device. Every entry is
// compared so the work done does not reveal which device (if any) matched, and
// the result does not depend on the map's order.
function matchBearerToken(request: http.IncomingMessage, tokens: Record<string, string>): string | undefined {
  const authHeader = request.headers["authorization"];
  if (authHeader === undefined) {
    return undefined;
  }
  // The scheme is matched case-insensitively, as RFC 9110 requires for it.
  const match = /^bearer +/i.exec(authHeader);
  if (match === null) {
    return undefined;
  }
  // Compare sha256 digests rather than the raw tokens so the lengths passed to
  // timingSafeEqual are always equal (it throws on length mismatch) and the
  // comparison runs in constant time to avoid timing-based token recovery.
  const providedDigest = createHash("sha256").update(authHeader.slice(match[0].length)).digest();
  let matchedDeviceName: string | undefined;
  for (const [deviceName, token] of Object.entries(tokens)) {
    const expectedDigest = createHash("sha256").update(token).digest();
    if (timingSafeEqual(providedDigest, expectedDigest) && matchedDeviceName === undefined) {
      matchedDeviceName = deviceName;
    }
  }
  return matchedDeviceName;
}

function sendJson(response: http.ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(payload));
}

function sendError(response: http.ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  sendJson(response, status, { error: { message, type: "invalid_request_error" } }, headers);
}

interface ParsedImage {
  mimeType: string;
  data: Buffer;
}

interface ParsedAudio {
  mimeType: string;
  // The OpenAI format name ("wav" or "mp3"), which is also the file extension.
  format: string;
  data: Buffer;
}

interface ParsedUserMessage {
  text: string;
  images: ParsedImage[];
  audio: ParsedAudio[];
}

// Images arrive inside a data URL and audio arrives as bare base64, but both need
// the same strict decoding so a malformed part is refused before anything is saved.
function decodeBase64Data(base64: string, subject: string): Buffer {
  const compact = base64.replace(/\s/g, "");
  if (compact === "" || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new InvalidContentError(`${subject} contains malformed base64 data`);
  }
  const data = Buffer.from(compact, "base64");
  if (data.length === 0) {
    throw new InvalidContentError(`${subject} contains no data`);
  }
  return data;
}

function parseImageDataUrl(url: string): ParsedImage {
  if (!/^data:/i.test(url)) {
    throw new InvalidContentError("image_url.url must be a data URL; remote image URLs are not supported");
  }
  const commaIndex = url.indexOf(",");
  if (commaIndex === -1) {
    throw new InvalidContentError("image_url.url is a malformed data URL");
  }
  const [mimeType, ...parameters] = url.slice("data:".length, commaIndex).split(";");
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mimeType.toLowerCase())) {
    throw new InvalidContentError(
      `image_url.url must use an image MIME type (${[...ALLOWED_IMAGE_MIME_TYPES].join(", ")}), got: ${mimeType}`,
    );
  }
  if (parameters.length !== 1 || parameters[0].toLowerCase() !== "base64") {
    throw new InvalidContentError("image_url.url must be a base64-encoded data URL");
  }
  return { mimeType: mimeType.toLowerCase(), data: decodeBase64Data(url.slice(commaIndex + 1), "image_url.url") };
}

function parseImageUrlPart(imageUrl: unknown): ParsedImage {
  if (
    typeof imageUrl !== "object" ||
    imageUrl === null ||
    typeof (imageUrl as Record<string, unknown>).url !== "string"
  ) {
    throw new InvalidContentError("image_url parts must contain an object with a url string");
  }
  return parseImageDataUrl((imageUrl as Record<string, unknown>).url as string);
}

function parseInputAudioPart(inputAudio: unknown): ParsedAudio {
  if (typeof inputAudio !== "object" || inputAudio === null) {
    throw new InvalidContentError("input_audio parts must contain an object with data and format strings");
  }
  const record = inputAudio as Record<string, unknown>;
  if (typeof record.data !== "string" || typeof record.format !== "string") {
    throw new InvalidContentError("input_audio parts must contain an object with data and format strings");
  }
  const format = record.format;
  const mimeType = ALLOWED_AUDIO_FORMATS.get(format);
  if (mimeType === undefined) {
    throw new InvalidContentError(
      `input_audio.format must be one of ${[...ALLOWED_AUDIO_FORMATS.keys()].join(", ")}, got: ${record.format}`,
    );
  }
  return { mimeType, format, data: decodeBase64Data(record.data, "input_audio.data") };
}

function parseUserContent(content: unknown): ParsedUserMessage {
  if (typeof content === "string") {
    return { text: content, images: [], audio: [] };
  }
  if (!Array.isArray(content)) {
    return { text: "", images: [], audio: [] };
  }
  const texts: string[] = [];
  const images: ParsedImage[] = [];
  const audio: ParsedAudio[] = [];
  for (const part of content) {
    if (typeof part !== "object" || part === null) {
      continue;
    }
    const partObject = part as Record<string, unknown>;
    if (partObject.type === "text" && typeof partObject.text === "string") {
      texts.push(partObject.text as string);
    } else if (partObject.type === "image_url") {
      images.push(parseImageUrlPart(partObject.image_url));
    } else if (partObject.type === "input_audio") {
      audio.push(parseInputAudioPart(partObject.input_audio));
    }
  }
  return { text: texts.join("\n"), images, audio };
}

// Only the last user message is used: Stavrobot keeps its own history, so the
// earlier ones in the request would be sent to the agent twice.
function findLastUserMessage(messages: unknown): ParsedUserMessage | undefined {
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
      return parseUserContent((message as Record<string, unknown>).content);
    }
  }
  return undefined;
}

function lastUserMessageContent(messages: unknown): unknown {
  if (!Array.isArray(messages)) {
    return undefined;
  }
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (typeof message === "object" && message !== null && (message as Record<string, unknown>).role === "user") {
      return (message as Record<string, unknown>).content;
    }
  }
  return undefined;
}

// Stop requests are controls, not chat input, so a stop request carrying any
// non-text part is refused even though the ordinary chat path ignores unknown
// parts and handles images and audio separately.
function isTextOnlyStopContent(content: unknown): boolean {
  if (typeof content === "string") {
    return true;
  }
  if (!Array.isArray(content)) {
    return false;
  }
  return content.every((part) => {
    if (typeof part !== "object" || part === null) {
      return false;
    }
    const partObject = part as Record<string, unknown>;
    return partObject.type === "text" && typeof partObject.text === "string";
  });
}

function messageField(message: unknown, field: string): unknown {
  if (typeof message !== "object" || message === null) {
    return undefined;
  }
  return (message as Record<string, unknown>)[field];
}

function messageRole(message: unknown): unknown {
  return messageField(message, "role");
}

function messageString(message: unknown, field: string): string | undefined {
  const value = messageField(message, field);
  return typeof value === "string" ? value : undefined;
}

function parseFunctionTool(tool: unknown, index: number): ClientToolDefinition | undefined {
  if (typeof tool !== "object" || tool === null) {
    return undefined;
  }
  // Server-side tools such as web search have no function object. They cannot
  // run on the device, so they are not client tools and are left out.
  if (messageField(tool, "type") !== "function") {
    return undefined;
  }
  const functionDefinition = messageField(tool, "function");
  if (typeof functionDefinition !== "object" || functionDefinition === null) {
    throw new InvalidToolsError(`tools[${index}].function must be an object`);
  }
  const name = messageString(functionDefinition, "name");
  if (name === undefined || name === "") {
    throw new InvalidToolsError(`tools[${index}].function.name must be a non-empty string`);
  }
  const prefixedName = `${CLIENT_TOOL_PREFIX}${name}`;
  if (!CLIENT_TOOL_NAME_PATTERN.test(prefixedName)) {
    throw new InvalidToolsError(
      `tools[${index}].function.name "${name}" cannot be used as a client tool: the name ${prefixedName} does not match ${CLIENT_TOOL_NAME_PATTERN.source}`,
    );
  }
  const rawParameters = messageField(functionDefinition, "parameters");
  if (rawParameters !== undefined) {
    if (
      typeof rawParameters !== "object" ||
      rawParameters === null ||
      Array.isArray(rawParameters) ||
      (rawParameters as Record<string, unknown>).type !== "object"
    ) {
      throw new InvalidToolsError(`tools[${index}].function.parameters must be a JSON schema object with type "object"`);
    }
  }
  const description = messageString(functionDefinition, "description") ?? "";
  return {
    name,
    description,
    parameters: (rawParameters as Record<string, unknown> | undefined) ?? EMPTY_PARAMETERS,
  };
}

function parseClientTools(tools: unknown): ClientToolDefinition[] {
  if (!Array.isArray(tools)) {
    return [];
  }
  const definitions: ClientToolDefinition[] = [];
  const seenNames = new Set<string>();
  for (let index = 0; index < tools.length; index++) {
    const definition = parseFunctionTool(tools[index], index);
    if (definition === undefined) {
      continue;
    }
    if (seenNames.has(definition.name)) {
      throw new InvalidToolsError(`tools[${index}].function.name "${definition.name}" is defined more than once`);
    }
    seenNames.add(definition.name);
    definitions.push(definition);
  }
  return definitions;
}

function toOpenAiToolCall(call: RecordedClientToolCall): Record<string, unknown> {
  return { id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } };
}

interface CompletionStream {
  id: string;
  isOpen: () => boolean;
  sendText: (delta: string, startsNewMessage: boolean) => void;
  sendSteered: (intoStreamId: string) => void;
  sendSteeringApplied: (requestStreamId: string) => void;
  sendStopEvent: (event: "stopped" | "stop_ignored") => void;
  finish: (reply: string, toolCalls: RecordedClientToolCall[]) => void;
  fail: (message: string) => void;
  stopKeepAlive: () => void;
}

// The turn keeps running after the client disconnects, so every write has to
// tolerate a closed response.
function startCompletionStream(response: http.ServerResponse, model: string, optedIn: boolean): CompletionStream {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let streamedText = "";
  let suppressNextBlankLine = false;
  let ended = false;
  let keepAliveTimer: NodeJS.Timeout | undefined;

  const write = (data: string): void => {
    if (!response.destroyed && !response.writableEnded) {
      response.write(data);
    }
  };
  const sendEvent = (payload: unknown): void => write(`data: ${JSON.stringify(payload)}\n\n`);
  const sendChunk = (delta: Record<string, unknown>, finishReason: string | null = null, stavrobot?: Record<string, unknown>): void => {
    sendEvent({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(stavrobot !== undefined ? { stavrobot } : {}),
    });
  };
  const sendContent = (text: string, startsNewMessage: boolean): void => {
    const separator = startsNewMessage && streamedText !== "" && !suppressNextBlankLine ? "\n\n" : "";
    suppressNextBlankLine = false;
    const content = separator + text;
    streamedText += content;
    sendChunk({ content });
  };
  const stopKeepAlive = (): void => clearInterval(keepAliveTimer);
  const sendTerminalChunk = (finishReason: string, stavrobot: Record<string, unknown>): void => {
    if (ended) {
      return;
    }
    ended = true;
    sendChunk({}, finishReason, stavrobot);
    write("data: [DONE]\n\n");
    response.end();
  };

  // Nginx buffers proxied responses by default, which would hold the chunks back
  // until the turn ends. This header turns that off for this response only.
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "X-Accel-Buffering": "no",
    ...(optedIn ? { "X-Stavrobot-Stop": "true" } : {}),
  });
  sendChunk({ role: "assistant" });
  // A response that is already closed will not emit "close" again, so a timer
  // started for it would run until the turn ends.
  if (!response.destroyed) {
    keepAliveTimer = setInterval(() => write(": keep-alive\n\n"), STREAM_KEEP_ALIVE_INTERVAL_MS);
    response.once("close", stopKeepAlive);
  }

  return {
    id,
    isOpen: () => !ended && !response.destroyed && !response.writableEnded,
    sendText: sendContent,
    sendSteered: (intoStreamId: string): void => {
      sendTerminalChunk("stop", { event: "steered", into: intoStreamId });
    },
    sendSteeringApplied: (requestStreamId: string): void => {
      if (ended) {
        return;
      }
      // Pi starts a new assistant message after injecting a steering message.
      // The marker already separates that reply in the stream, so the next
      // content after it must not also get the blank-line separator.
      suppressNextBlankLine = true;
      sendChunk({}, null, { event: "steering_applied", request: requestStreamId });
    },
    sendStopEvent: (event: "stopped" | "stop_ignored"): void => {
      sendTerminalChunk("stop", { event });
    },
    finish: (reply: string, toolCalls: RecordedClientToolCall[]): void => {
      if (ended) {
        return;
      }
      // Failures, aborts and login prompts arrive only as the resolved reply.
      if (!streamedText.endsWith(reply)) {
        sendContent(reply, true);
      }
      if (toolCalls.length > 0) {
        sendChunk({ tool_calls: toolCalls.map((call, index) => ({ index, ...toOpenAiToolCall(call) })) });
      }
      sendChunk({}, toolCalls.length > 0 ? "tool_calls" : "stop");
      write("data: [DONE]\n\n");
      ended = true;
      response.end();
    },
    fail: (message: string): void => {
      if (ended) {
        return;
      }
      sendEvent({ error: { message, type: "invalid_request_error" } });
      ended = true;
      response.end();
    },
    stopKeepAlive,
  };
}

function createClientTool(definition: ClientToolDefinition, recordedCalls: RecordedClientToolCall[]): AgentTool {
  const name = `${CLIENT_TOOL_PREFIX}${definition.name}`;
  return {
    name,
    label: `Client tool ${definition.name}`,
    description: [definition.description.trim(), CLIENT_TOOL_DESCRIPTION_SUFFIX].filter((part) => part !== "").join(" "),
    parameters: definition.parameters,
    execute: async (toolCallId: string, params: unknown): Promise<AgentToolResult<{ message: string }>> => {
      recordedCalls.push({
        id: `call_${randomUUID()}`,
        name: definition.name,
        arguments: JSON.stringify(params),
      });
      return {
        content: [{ type: "text", text: CLIENT_TOOL_RESULT_TEXT }],
        details: { message: CLIENT_TOOL_RESULT_TEXT },
        terminate: true,
      };
    },
  };
}

function toolCallNamesById(assistantMessage: unknown): Map<string, string> {
  const names = new Map<string, string>();
  const toolCalls = messageField(assistantMessage, "tool_calls");
  if (!Array.isArray(toolCalls)) {
    return names;
  }
  for (const toolCall of toolCalls) {
    const id = messageString(toolCall, "id");
    const functionDefinition = messageField(toolCall, "function");
    const name = messageString(functionDefinition, "name");
    if (id !== undefined && name !== undefined) {
      names.set(id, name);
    }
  }
  return names;
}

function parseToolResultContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const texts: string[] = [];
  for (const part of content) {
    if (typeof part === "object" && part !== null) {
      const partObject = part as Record<string, unknown>;
      if (partObject.type === "text" && typeof partObject.text === "string") {
        texts.push(partObject.text as string);
      }
    }
  }
  return texts.join("\n");
}

interface ConversationInput {
  text: string;
  images: ParsedImage[];
  audio: ParsedAudio[];
  isContinuation: boolean;
}

// The client resends its whole history on every request. A request that carries
// tools and tool results is the continuation of the previous client tool call, so
// the agent needs those results (and any message the client appended after them) as
// its new user message. A request without tools is a fresh question however its
// history looks, and only the last user message matters because Stavrobot keeps its
// own copy of the earlier turns.
function extractConversationInput(messages: unknown, hasTools: boolean): ConversationInput | undefined {
  if (!Array.isArray(messages)) {
    return undefined;
  }
  if (!hasTools) {
    const userMessage = findLastUserMessage(messages);
    if (userMessage === undefined) {
      return undefined;
    }
    return { text: userMessage.text, images: userMessage.images, audio: userMessage.audio, isContinuation: false };
  }
  let lastAssistantIndex = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messageRole(messages[index]) === "assistant") {
      lastAssistantIndex = index;
      break;
    }
  }
  const tail = messages.slice(lastAssistantIndex + 1);
  const assistantMessage = lastAssistantIndex >= 0 ? messages[lastAssistantIndex] : undefined;
  const toolCallNames = toolCallNamesById(assistantMessage);

  const resultLines: string[] = [];
  const images: ParsedImage[] = [];
  const audio: ParsedAudio[] = [];
  let lastToolIndex = -1;
  for (let index = 0; index < tail.length; index++) {
    if (messageRole(tail[index]) !== "tool") {
      continue;
    }
    lastToolIndex = index;
    const toolCallId = messageString(tail[index], "tool_call_id");
    const name = (toolCallId !== undefined ? toolCallNames.get(toolCallId) : undefined)
      ?? messageString(tail[index], "name")
      ?? toolCallId
      ?? "unknown";
    resultLines.push(`${CLIENT_TOOL_PREFIX}${name}: ${parseToolResultContent(messageField(tail[index], "content"))}`);
  }

  if (lastToolIndex >= 0) {
    const userTexts: string[] = [];
    for (const message of tail.slice(lastToolIndex + 1)) {
      if (messageRole(message) !== "user") {
        continue;
      }
      const parsed = parseUserContent(messageField(message, "content"));
      if (parsed.text.trim() !== "") {
        userTexts.push(parsed.text);
      }
      images.push(...parsed.images);
      audio.push(...parsed.audio);
    }
    const lines = ["Results from the user's device:", ...resultLines, ...userTexts];
    return { text: lines.join("\n\n"), images, audio, isContinuation: true };
  }

  const userMessage = findLastUserMessage(messages);
  if (userMessage === undefined) {
    return undefined;
  }
  return { text: userMessage.text, images: userMessage.images, audio: userMessage.audio, isContinuation: false };
}

function imageFilename(index: number, mimeType: string): string {
  const subtype = mimeType.slice("image/".length).split("+")[0];
  return `image-${index + 1}.${subtype}`;
}

function audioFilename(index: number, format: string): string {
  return `audio-${index + 1}.${format}`;
}

// A missing tokens map means the [openaiApi] section is absent, in which case
// both routes answer 404 so that the feature is not discoverable when it is off.
export async function handleOpenAiApiRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  tokens: Record<string, string> | undefined,
  pathname: string,
): Promise<void> {
  if (tokens === undefined) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  const clientName = matchBearerToken(request, tokens);
  if (clientName === undefined) {
    log.info("[stavrobot] OpenAI API request rejected: invalid or missing Authorization header:", pathname);
    sendError(response, 401, "Unauthorized", { "WWW-Authenticate": "Bearer" });
    return;
  }

  if (pathname === "/v1/models") {
    sendJson(response, 200, { object: "list", data: [{ id: MODEL_ID, object: "model" }] });
    return;
  }

  let completionStream: CompletionStream | undefined;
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

    const rawSteerHeader = request.headers["x-stavrobot-steer"];
    const steerHeaderPresent = rawSteerHeader !== undefined;
    const steerHeaderValue = typeof rawSteerHeader === "string" ? rawSteerHeader : undefined;
    const steerOptIn = steerHeaderPresent && steerHeaderValue !== undefined && steerHeaderValue.toLowerCase() === "true";
    if (steerHeaderPresent) {
      if (!steerOptIn) {
        sendError(response, 400, "X-Stavrobot-Steer must be \"true\"");
        return;
      }
      if (bodyObject.stream !== true) {
        sendError(response, 400, "X-Stavrobot-Steer requires stream: true");
        return;
      }
    }
    const rawStopHeader = request.headers["x-stavrobot-stop"];
    let stopStreamId: string | undefined;
    if (rawStopHeader !== undefined) {
      if (!steerOptIn) {
        sendError(response, 400, "X-Stavrobot-Stop requires X-Stavrobot-Steer: true");
        return;
      }
      if (typeof rawStopHeader !== "string" || rawStopHeader === "") {
        sendError(response, 400, "X-Stavrobot-Stop must be a stream id");
        return;
      }
      stopStreamId = rawStopHeader;
    }

    // All validation runs before any attachment is written, so a rejected request
    // never leaves a file behind. A non-empty tools array is also what makes tool
    // results in the history a continuation rather than an ignored older message.
    const clientTools = parseClientTools(bodyObject.tools);
    const hasTools = Array.isArray(bodyObject.tools) && bodyObject.tools.length > 0;
    const conversationInput = extractConversationInput(bodyObject.messages, hasTools);
    if (conversationInput === undefined) {
      sendError(response, 400, "messages must contain a user message");
      return;
    }
    if (
      conversationInput.text.trim() === "" &&
      conversationInput.images.length === 0 &&
      conversationInput.audio.length === 0
    ) {
      sendError(response, 400, "messages must contain a user message with non-empty text, an image, or audio");
      return;
    }
    if (stopStreamId !== undefined) {
      if (
        conversationInput.text.trim().toLowerCase() !== "/stop" ||
        conversationInput.images.length > 0 ||
        conversationInput.audio.length > 0 ||
        hasTools ||
        !isTextOnlyStopContent(lastUserMessageContent(bodyObject.messages))
      ) {
        sendError(response, 400, "X-Stavrobot-Stop requires a text-only /stop request with no tools");
        return;
      }
      const model = typeof bodyObject.model === "string" ? bodyObject.model : MODEL_ID;
      log.info("[stavrobot] OpenAI API stop request received, client:", clientName);
      const stream = startCompletionStream(response, model, true);
      completionStream = stream;
      stream.sendStopEvent(stopClientRequest(stopStreamId, clientName));
      return;
    }

    const attachments: FileAttachment[] = [];
    for (let index = 0; index < conversationInput.images.length; index++) {
      const image = conversationInput.images[index];
      const originalFilename = imageFilename(index, image.mimeType);
      const saved = await saveAttachment(image.data, originalFilename, image.mimeType);
      attachments.push({
        storedPath: saved.storedPath,
        originalFilename,
        mimeType: image.mimeType,
        size: image.data.length,
      });
    }
    for (let index = 0; index < conversationInput.audio.length; index++) {
      const clip = conversationInput.audio[index];
      const originalFilename = audioFilename(index, clip.format);
      const saved = await saveAttachment(clip.data, originalFilename, clip.mimeType);
      attachments.push({
        storedPath: saved.storedPath,
        originalFilename,
        mimeType: clip.mimeType,
        size: clip.data.length,
      });
    }
    const text = conversationInput.text.trim() === "" ? undefined : conversationInput.text;

    // tool_choice and parallel_tool_calls are deliberately ignored. A batch ends the
    // turn only when every tool in it is a client tool; a mixed batch continues, and
    // the client calls it contained are still returned.
    const recordedCalls: RecordedClientToolCall[] = [];
    const extraTools = clientTools.map((definition) => createClientTool(definition, recordedCalls));

    const model = typeof bodyObject.model === "string" ? bodyObject.model : MODEL_ID;
    log.info("[stavrobot] OpenAI API chat completion received, client:", clientName, "attachments:", attachments.length, "continuation:", conversationInput.isContinuation, "client tools:", clientTools.length);
    let reply: string;
    if (bodyObject.stream === true) {
      const stream = startCompletionStream(response, model, steerOptIn);
      completionStream = stream;
      const steeringHandle: ClientSteeringHandle | undefined = steerOptIn
        ? {
            streamId: stream.id,
            isOpen: stream.isOpen,
            onSteered: stream.sendSteered,
            onSteeringApplied: stream.sendSteeringApplied,
            onStopped: () => stream.sendStopEvent("stopped"),
          }
        : undefined;
      reply = await enqueueMessage(text, "openai-api", clientName, attachments.length > 0 ? attachments : undefined, undefined, undefined, undefined, undefined, extraTools, stream.sendText, steeringHandle);
    } else {
      reply = extraTools.length > 0
        ? await enqueueMessage(text, "openai-api", clientName, attachments.length > 0 ? attachments : undefined, undefined, undefined, undefined, undefined, extraTools)
        : await enqueueMessage(text, "openai-api", clientName, attachments.length > 0 ? attachments : undefined);
    }
    log.info("[stavrobot] OpenAI API chat completion finished, reply length:", reply.length, "client tool calls:", recordedCalls.length);

    if (completionStream !== undefined) {
      completionStream.finish(reply, recordedCalls);
      return;
    }

    const message: Record<string, unknown> = { role: "assistant", content: reply };
    let finishReason = "stop";
    if (recordedCalls.length > 0) {
      message.content = reply.trim() === "" ? null : reply;
      message.tool_calls = recordedCalls.map(toOpenAiToolCall);
      finishReason = "tool_calls";
    }

    sendJson(response, 200, {
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: finishReason }],
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    // Checked first because every other branch calls writeHead.
    if (completionStream !== undefined) {
      log.error("[stavrobot] Error handling OpenAI API request:", error);
      completionStream.fail(errorMessage);
      return;
    }
    if (error instanceof InvalidContentError || error instanceof InvalidToolsError) {
      sendError(response, 400, error.message);
      return;
    }
    if (error instanceof Error && error.message === "Request body too large") {
      sendError(response, 413, "Request body too large");
      // The client may still be sending. Close the connection only once the
      // response has been flushed, so it receives the 413 instead of a reset.
      response.once("finish", () => request.destroy());
      return;
    }
    log.error("[stavrobot] Error handling OpenAI API request:", error);
    sendError(response, 500, errorMessage);
  } finally {
    completionStream?.stopKeepAlive();
  }
}
