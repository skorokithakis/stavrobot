import http from "http";
import type { AddressInfo } from "net";
import { Readable } from "stream";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TextDeltaCallback } from "./agent/index.js";
import type { ClientSteeringHandle } from "./queue.js";
import { enqueueMessage, stopClientRequest } from "./queue.js";
import { saveAttachment } from "./uploads.js";
import { handleOpenAiApiRequest } from "./openai-api.js";

vi.mock("./queue.js", () => ({
  enqueueMessage: vi.fn().mockResolvedValue("Here is the weather."),
  stopClientRequest: vi.fn().mockReturnValue("stopped"),
}));

vi.mock("./uploads.js", () => ({
  saveAttachment: vi.fn().mockResolvedValue({
    storedPath: "/tmp/upload-image-1.jpeg",
    storedFilename: "upload-image-1.jpeg",
  }),
}));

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

function makeRequest(
  method: string,
  body: string,
  authorization?: string,
  extraHeaders: Record<string, string> = {},
): http.IncomingMessage {
  const stream = method === "GET" ? Readable.from([]) : Readable.from([Buffer.from(body)]);
  const headers: Record<string, string> = { ...extraHeaders };
  if (authorization !== undefined) {
    headers.authorization = authorization;
  }
  return Object.assign(stream, { headers, method }) as unknown as http.IncomingMessage;
}

interface SendOptions {
  authorization?: string;
  // An undefined map means the [openaiApi] config section is absent.
  tokens?: Record<string, string>;
  headers?: Record<string, string>;
}

async function send(method: "GET" | "POST", pathname: string, body: string = "{}", options: SendOptions = {}): Promise<MockResponse> {
  const response = makeMockResponse();
  await handleOpenAiApiRequest(
    makeRequest(method, body, options.authorization, options.headers),
    response as unknown as http.ServerResponse,
    options.tokens,
    pathname,
  );
  return response;
}

const AUTHORIZED: SendOptions = { authorization: "Bearer secret-token", tokens: { glasses: "secret-token" } };

function parsedBody(response: MockResponse): Record<string, unknown> {
  return JSON.parse(response.body ?? "{}") as Record<string, unknown>;
}

function dataUrl(mimeType: string, bytes: Buffer): string {
  return `data:${mimeType};base64,${bytes.toString("base64")}`;
}

beforeEach(() => {
  vi.mocked(enqueueMessage).mockClear();
  vi.mocked(saveAttachment).mockClear();
  vi.mocked(stopClientRequest).mockReset();
  vi.mocked(stopClientRequest).mockReturnValue("stopped");
});

describe("handleOpenAiApiRequest", () => {
  it("answers 404 for both routes when the openaiApi section is absent", async () => {
    for (const [method, pathname] of [["GET", "/v1/models"], ["POST", "/v1/chat/completions"]] as const) {
      const response = await send(method, pathname, "{}", { authorization: "Bearer secret-token" });

      expect(response.statusCode).toBe(404);
    }
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it.each([
    { label: "no Authorization header", authorization: undefined },
    { label: "a wrong token", authorization: "Bearer wrong-token" },
    { label: "a Basic auth header", authorization: `Basic ${Buffer.from("user:secret-token").toString("base64")}` },
  ])("answers 401 and enqueues nothing when given $label", async ({ authorization }) => {
    const response = await send("POST", "/v1/chat/completions", JSON.stringify({ messages: [{ role: "user", content: "hi" }] }), {
      authorization,
      tokens: { glasses: "secret-token" },
    });

    expect(response.statusCode).toBe(401);
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("accepts a lowercase bearer scheme", async () => {
    const response = await send("GET", "/v1/models", "", { authorization: "bearer secret-token", tokens: { glasses: "secret-token" } });

    expect(response.statusCode).toBe(200);
  });

  it("names the device whose token matched as the sender", async () => {
    const tokens = { glasses: "glasses-token", watch: "watch-token" };

    await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      { authorization: "Bearer watch-token", tokens },
    );

    expect(enqueueMessage).toHaveBeenCalledWith("hi", "openai-api", "watch", undefined);
  });

  it("matches a token exactly rather than as a prefix of another device's token", async () => {
    const tokens = { watch: "token", glasses: "token-glasses" };

    const shortTokenResponse = await send("GET", "/v1/models", "", { authorization: "Bearer token", tokens });
    const longTokenResponse = await send("GET", "/v1/models", "", { authorization: "Bearer token-glasses", tokens });
    const prefixResponse = await send("GET", "/v1/models", "", { authorization: "Bearer tok", tokens });

    expect(shortTokenResponse.statusCode).toBe(200);
    expect(longTokenResponse.statusCode).toBe(200);
    expect(prefixResponse.statusCode).toBe(401);
  });

  it("lists the single model", async () => {
    const response = await send("GET", "/v1/models", "", AUTHORIZED);

    expect(response.statusCode).toBe(200);
    expect(parsedBody(response)).toEqual({ object: "list", data: [{ id: "stavrobot", object: "model" }] });
  });

  it("sends the text of the last user message and returns a chat completion", async () => {
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        model: "gpt-4o-mini",
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "What is the weather?" },
          { role: "assistant", content: "Sunny." },
          { role: "user", content: [{ type: "text", text: "And tomorrow?" }] },
        ],
      }),
      AUTHORIZED,
    );

    expect(enqueueMessage).toHaveBeenCalledWith("And tomorrow?", "openai-api", "glasses", undefined);
    expect(response.statusCode).toBe(200);
    const completion = parsedBody(response);
    expect(completion.object).toBe("chat.completion");
    expect(completion.model).toBe("gpt-4o-mini");
    expect(completion.choices).toEqual([
      { index: 0, message: { role: "assistant", content: "Here is the weather." }, finish_reason: "stop" },
    ]);
    expect(String(completion.id)).toMatch(/^chatcmpl-/);
  });

  it("saves the image parts of the last user message and passes them to the agent", async () => {
    const bytes = Buffer.from("fake jpeg bytes");
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What is this?" },
              { type: "image_url", image_url: { url: dataUrl("image/jpeg", bytes) } },
            ],
          },
        ],
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(200);
    expect(saveAttachment).toHaveBeenCalledWith(bytes, "image-1.jpeg", "image/jpeg");
    expect(enqueueMessage).toHaveBeenCalledWith("What is this?", "openai-api", "glasses", [
      {
        storedPath: "/tmp/upload-image-1.jpeg",
        originalFilename: "image-1.jpeg",
        mimeType: "image/jpeg",
        size: bytes.length,
      },
    ]);
  });

  it("accepts a last user message that contains only an image", async () => {
    const bytes = Buffer.from("fake png bytes");
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [
          { role: "user", content: [{ type: "image_url", image_url: { url: dataUrl("image/png", bytes) } }] },
        ],
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(200);
    expect(enqueueMessage).toHaveBeenCalledWith(undefined, "openai-api", "glasses", [
      {
        storedPath: "/tmp/upload-image-1.jpeg",
        originalFilename: "image-1.png",
        mimeType: "image/png",
        size: bytes.length,
      },
    ]);
  });

  it("saves the audio parts of the last user message and passes them to the agent", async () => {
    const bytes = Buffer.from("fake wav bytes");
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Answer what the wearer says in this audio." },
              { type: "input_audio", input_audio: { data: bytes.toString("base64"), format: "wav" } },
            ],
          },
        ],
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(200);
    expect(saveAttachment).toHaveBeenCalledWith(bytes, "audio-1.wav", "audio/wav");
    expect(enqueueMessage).toHaveBeenCalledWith("Answer what the wearer says in this audio.", "openai-api", "glasses", [
      {
        storedPath: "/tmp/upload-image-1.jpeg",
        originalFilename: "audio-1.wav",
        mimeType: "audio/wav",
        size: bytes.length,
      },
    ]);
  });

  it("accepts a last user message that contains only an mp3 audio part", async () => {
    const bytes = Buffer.from("fake mp3 bytes");
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [
          { role: "user", content: [{ type: "input_audio", input_audio: { data: bytes.toString("base64"), format: "mp3" } }] },
        ],
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(200);
    expect(saveAttachment).toHaveBeenCalledWith(bytes, "audio-1.mp3", "audio/mpeg");
    expect(enqueueMessage).toHaveBeenCalledWith(undefined, "openai-api", "glasses", [
      {
        storedPath: "/tmp/upload-image-1.jpeg",
        originalFilename: "audio-1.mp3",
        mimeType: "audio/mpeg",
        size: bytes.length,
      },
    ]);
  });

  it.each([
    { label: "an unsupported format", part: { data: "AAAA", format: "ogg" }, message: /format/ },
    { label: "an uppercase format name", part: { data: "AAAA", format: "WAV" }, message: /format/ },
    { label: "a missing format", part: { data: "AAAA" }, message: /data and format/ },
    { label: "a non-string data field", part: { data: 5, format: "wav" }, message: /data and format/ },
    { label: "a missing input_audio object", part: undefined, message: /object with data and format/ },
    { label: "malformed base64 data", part: { data: "!!!!", format: "wav" }, message: /base64/ },
    { label: "base64 whose length is not a multiple of 4", part: { data: "AAA", format: "wav" }, message: /base64/ },
    { label: "base64 that is only whitespace", part: { data: "   ", format: "wav" }, message: /base64/ },
  ])("answers 400 and writes nothing for $label", async ({ part, message }) => {
    const bytes = Buffer.from("fake jpeg bytes");
    const audioPart: Record<string, unknown> = { type: "input_audio" };
    if (part !== undefined) {
      audioPart.input_audio = part;
    }
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: dataUrl("image/jpeg", bytes) } },
              audioPart,
            ],
          },
        ],
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(400);
    expect(String((parsedBody(response).error as Record<string, unknown>).message)).toMatch(message);
    expect(saveAttachment).not.toHaveBeenCalled();
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("passes audio from the user message after client tool results to the agent", async () => {
    const bytes = Buffer.from("fake wav bytes");
    vi.mocked(enqueueMessage).mockResolvedValueOnce("He said hello.");

    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [
          { role: "user", content: "Listen." },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "listen", arguments: "{}" } }],
          },
          { role: "tool", tool_call_id: "call_1", content: "Recording started." },
          {
            role: "user",
            content: [{ type: "input_audio", input_audio: { data: bytes.toString("base64"), format: "wav" } }],
          },
        ],
        tools: [{ type: "function", function: { name: "listen", description: "Listen.", parameters: { type: "object", properties: {} } } }],
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(200);
    expect(saveAttachment).toHaveBeenCalledWith(bytes, "audio-1.wav", "audio/wav");
    expect(vi.mocked(enqueueMessage).mock.calls[0][3]).toEqual([
      {
        storedPath: "/tmp/upload-image-1.jpeg",
        originalFilename: "audio-1.wav",
        mimeType: "audio/wav",
        size: bytes.length,
      },
    ]);
  });

  it("accepts a request body larger than the 1 MiB default", async () => {
    const bytes = Buffer.alloc(1_200_000, 7);
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [
          { role: "user", content: [{ type: "image_url", image_url: { url: dataUrl("image/jpeg", bytes) } }] },
        ],
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(200);
  });

  it.each([
    { label: "a remote image URL", url: "https://example.com/cat.jpg", message: /data URL/ },
    { label: "a non-image MIME type", url: dataUrl("text/plain", Buffer.from("hello")), message: /image MIME type/ },
    {
      label: "an unsupported image MIME type",
      url: dataUrl("image/svg+xml", Buffer.from("<svg></svg>")),
      message: /image MIME type/,
    },
    { label: "a data URL that is not base64", url: "data:image/png,abc", message: /base64/ },
    { label: "malformed base64 data", url: "data:image/png;base64,!!!!", message: /base64/ },
    { label: "base64 whose length is not a multiple of 4", url: "data:image/png;base64,AAA", message: /base64/ },
    { label: "base64 that is only whitespace", url: "data:image/png;base64,   ", message: /base64/ },
  ])("answers 400 and enqueues nothing for $label", async ({ url, message }) => {
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }],
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(400);
    expect(String((parsedBody(response).error as Record<string, unknown>).message)).toMatch(message);
    expect(saveAttachment).not.toHaveBeenCalled();
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("passes client tools to the agent and returns their calls as OpenAI tool_calls", async () => {
    const schema = {
      type: "object",
      properties: { question: { type: "string" } },
      required: ["question"],
    };
    let turnTools: AgentTool[] = [];
    vi.mocked(enqueueMessage).mockImplementationOnce(
      async (_message, _source, _sender, _attachments, _target, _participant, _label, _addressed, extraTools) => {
        turnTools = extraTools ?? [];
        const result = await turnTools[0].execute("provider-tool-call", { question: "What time is it?" });
        expect(result.terminate).toBe(true);
        return "";
      },
    );

    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [{ role: "user", content: "Ask the glasses something." }],
        tools: [
          {
            type: "function",
            function: { name: "ask_glasses", description: "Ask the glasses something.", parameters: schema },
          },
        ],
        tool_choice: "auto",
        parallel_tool_calls: true,
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(200);
    expect(turnTools).toHaveLength(1);
    expect(turnTools[0].name).toBe("client_ask_glasses");
    expect(turnTools[0].label).toBe("Client tool ask_glasses");
    expect(turnTools[0].description).toContain("Ask the glasses something.");
    expect(turnTools[0].description).toContain("runs on the user's device");
    expect(turnTools[0].description).toContain("end your turn");
    expect(turnTools[0].parameters).toEqual(schema);
    expect(enqueueMessage).toHaveBeenCalledWith(
      "Ask the glasses something.",
      "openai-api",
      "glasses",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      turnTools,
    );

    const completion = parsedBody(response);
    expect(completion.choices).toEqual([
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: expect.stringMatching(/^call_/),
              type: "function",
              function: { name: "ask_glasses", arguments: '{"question":"What time is it?"}' },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ]);
  });

  it("includes the agent's text alongside a client tool call", async () => {
    vi.mocked(enqueueMessage).mockImplementationOnce(
      async (_message, _source, _sender, _attachments, _target, _participant, _label, _addressed, extraTools) => {
        await extraTools![0].execute("provider-tool-call", {});
        return "Let me look.";
      },
    );

    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [{ role: "user", content: "What is this?" }],
        tools: [{ type: "function", function: { name: "look_at_view", description: "Look.", parameters: { type: "object", properties: {} } } }],
      }),
      AUTHORIZED,
    );

    const choices = parsedBody(response).choices as Array<Record<string, unknown>>;
    const message = choices[0].message as Record<string, unknown>;
    expect(message.content).toBe("Let me look.");
    expect(choices[0].finish_reason).toBe("tool_calls");
    expect((message.tool_calls as Array<Record<string, unknown>>)[0].function).toEqual({ name: "look_at_view", arguments: "{}" });
  });

  it("turns client tool results and the following user message into the agent message", async () => {
    const bytes = Buffer.from("fake jpeg bytes");
    vi.mocked(enqueueMessage).mockResolvedValueOnce("It is a cat.");

    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "Look outside." },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "look_at_view", arguments: "{}" } }],
          },
          { role: "tool", tool_call_id: "call_1", content: "A cat is on the windowsill." },
          {
            role: "user",
            content: [
              { type: "text", text: "The current view from the glasses." },
              { type: "image_url", image_url: { url: dataUrl("image/jpeg", bytes) } },
            ],
          },
        ],
        tools: [{ type: "function", function: { name: "look_at_view", description: "Look.", parameters: { type: "object", properties: {} } } }],
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(200);
    const agentMessage = vi.mocked(enqueueMessage).mock.calls[0][0] as string;
    expect(agentMessage).toContain("Results from the user's device:");
    expect(agentMessage).toContain("client_look_at_view: A cat is on the windowsill.");
    expect(agentMessage).toContain("The current view from the glasses.");
    expect(saveAttachment).toHaveBeenCalledWith(bytes, "image-1.jpeg", "image/jpeg");
    expect(vi.mocked(enqueueMessage).mock.calls[0][3]).toHaveLength(1);
    const choices = parsedBody(response).choices as Array<Record<string, unknown>>;
    expect((choices[0].message as Record<string, unknown>).content).toBe("It is a cat.");
    expect(choices[0].finish_reason).toBe("stop");
  });

  it("uses the tool message's own name when the assistant message does not list the call", async () => {
    vi.mocked(enqueueMessage).mockResolvedValueOnce("done");

    await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [
          { role: "user", content: "hi" },
          { role: "tool", tool_call_id: "gone", name: "remember", content: "Stored." },
        ],
        tools: [{ type: "function", function: { name: "remember", description: "Remember.", parameters: { type: "object", properties: {} } } }],
      }),
      AUTHORIZED,
    );

    expect(vi.mocked(enqueueMessage).mock.calls[0][0]).toContain("client_remember: Stored.");
  });

  it("ignores tool results in the history when the request has no tools", async () => {
    vi.mocked(enqueueMessage).mockResolvedValueOnce("done");

    await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [
          { role: "user", content: "hi" },
          { role: "tool", tool_call_id: "gone", name: "remember", content: "Stored." },
        ],
      }),
      AUTHORIZED,
    );

    expect(enqueueMessage).toHaveBeenCalledWith("hi", "openai-api", "glasses", undefined);
  });

  it.each([
    { label: "a tool name with a space", name: "look at view" },
    { label: "a tool name that is too long once prefixed", name: "x".repeat(58) },
    { label: "a tool name with invalid characters", name: "look_at_view/../x" },
  ])("answers 400 and enqueues nothing for $label", async ({ name }) => {
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name, description: "Bad.", parameters: { type: "object", properties: {} } } }],
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(400);
    expect(String((parsedBody(response).error as Record<string, unknown>).message)).toContain("client tool");
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("answers 400 when the same client tool is defined twice", async () => {
    const tool = { type: "function", function: { name: "remember", description: "Remember.", parameters: { type: "object", properties: {} } } };
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({ messages: [{ role: "user", content: "hi" }], tools: [tool, tool] }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(400);
    expect(String((parsedBody(response).error as Record<string, unknown>).message)).toContain("more than once");
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it.each([
    { label: "parameters is a non-object", parameters: "nope" },
    { label: "parameters is null", parameters: null },
    { label: "parameters is an array", parameters: [] },
    { label: "parameters does not declare an object", parameters: { type: "string", properties: {} } },
  ])("answers 400 and enqueues nothing when $label", async ({ parameters }) => {
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "remember", description: "Remember.", parameters } }],
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(400);
    expect(String((parsedBody(response).error as Record<string, unknown>).message)).toContain("parameters");
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("writes no attachment when tool validation fails", async () => {
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [
          { role: "user", content: [{ type: "image_url", image_url: { url: dataUrl("image/jpeg", Buffer.from("fake jpeg bytes")) } }] },
        ],
        tools: [{ type: "function", function: { name: "bad name", description: "Bad.", parameters: { type: "object", properties: {} } } }],
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(400);
    expect(saveAttachment).not.toHaveBeenCalled();
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("ignores non-function tools such as server-side web search", async () => {
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "web_search_20250305", name: "web_search" }],
      }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(200);
    expect(enqueueMessage).toHaveBeenCalledWith("hi", "openai-api", "glasses", undefined);
  });

  it.each([
    { label: "there is no user message", payload: { messages: [{ role: "system", content: "hi" }] } },
    { label: "the user message has empty text", payload: { messages: [{ role: "user", content: [{ type: "text", text: "  " }] }] } },
    {
      label: "the image part is malformed",
      payload: { messages: [{ role: "user", content: [{ type: "image_url", image_url: {} }] }] },
    },
  ])("answers 400 and enqueues nothing when $label", async ({ payload }) => {
    const response = await send("POST", "/v1/chat/completions", JSON.stringify(payload), AUTHORIZED);

    expect(response.statusCode).toBe(400);
    expect(String((parsedBody(response).error as Record<string, unknown>).message)).not.toBe("");
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it.each(["yes", "false", ""])("answers 400 when X-Stavrobot-Steer is %j", async (steerValue) => {
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({ stream: true, messages: [{ role: "user", content: "hi" }] }),
      { ...AUTHORIZED, headers: { "x-stavrobot-steer": steerValue } },
    );

    expect(response.statusCode).toBe(400);
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("answers 400 when X-Stavrobot-Steer is set without stream: true", async () => {
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      { ...AUTHORIZED, headers: { "x-stavrobot-steer": "true" } },
    );

    expect(response.statusCode).toBe(400);
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("answers 400 when X-Stavrobot-Stop is set without the steer opt-in", async () => {
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({ stream: true, messages: [{ role: "user", content: "/stop" }] }),
      { ...AUTHORIZED, headers: { "x-stavrobot-stop": "chatcmpl-A" } },
    );

    expect(response.statusCode).toBe(400);
    expect(stopClientRequest).not.toHaveBeenCalled();
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it.each([
    { label: "the text is not /stop", payload: { stream: true, messages: [{ role: "user", content: "hello" }] } },
    {
      label: "the request carries tools",
      payload: {
        stream: true,
        messages: [{ role: "user", content: "/stop" }],
        tools: [{ type: "function", function: { name: "look", parameters: { type: "object", properties: {} } } }],
      },
    },
    {
      label: "the request carries an image",
      payload: {
        stream: true,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "/stop" },
              { type: "image_url", image_url: { url: dataUrl("image/jpeg", Buffer.from("fake jpeg bytes")) } },
            ],
          },
        ],
      },
    },
    {
      label: "the request carries audio",
      payload: {
        stream: true,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "/stop" },
              { type: "input_audio", input_audio: { data: "AAAA", format: "wav" } },
            ],
          },
        ],
      },
    },
  ])("answers 400 when X-Stavrobot-Stop is set but $label", async ({ payload }) => {
    const response = await send("POST", "/v1/chat/completions", JSON.stringify(payload), {
      ...AUTHORIZED,
      headers: { "x-stavrobot-steer": "true", "x-stavrobot-stop": "chatcmpl-A" },
    });

    expect(response.statusCode).toBe(400);
    expect(stopClientRequest).not.toHaveBeenCalled();
    expect(enqueueMessage).not.toHaveBeenCalled();
    expect(saveAttachment).not.toHaveBeenCalled();
  });

  it("answers 400 when a stop request's user content contains any non-text part", async () => {
    const badContents: unknown[] = [
      [{ type: "text", text: "/stop" }, { type: "file", file: { filename: "notes.txt" } }],
      [{ type: "text", text: "/stop" }, { type: "mystery" }],
      [{ type: "text", text: "/stop" }, { type: "text" }],
      { type: "text", text: "/stop" },
    ];
    for (const content of badContents) {
      const response = await send(
        "POST",
        "/v1/chat/completions",
        JSON.stringify({ stream: true, messages: [{ role: "user", content }] }),
        { ...AUTHORIZED, headers: { "x-stavrobot-steer": "true", "x-stavrobot-stop": "chatcmpl-A" } },
      );

      expect(response.statusCode).toBe(400);
      expect(stopClientRequest).not.toHaveBeenCalled();
      expect(enqueueMessage).not.toHaveBeenCalled();
    }
    expect(saveAttachment).not.toHaveBeenCalled();
  });

  it("treats /stop as ordinary text when there is no stop header", async () => {
    const response = await send(
      "POST",
      "/v1/chat/completions",
      JSON.stringify({ messages: [{ role: "user", content: "/stop" }] }),
      AUTHORIZED,
    );

    expect(response.statusCode).toBe(200);
    expect(enqueueMessage).toHaveBeenCalledWith("/stop", "openai-api", "glasses", undefined);
  });
});

describe("handleOpenAiApiRequest with stream", () => {
  let server: http.Server;
  let serverResponse: http.ServerResponse;
  let serverResponses: http.ServerResponse[];
  let handled: Promise<void>;
  let handledPromises: Promise<void>[];
  let url: string;

  beforeEach(async () => {
    serverResponses = [];
    handledPromises = [];
    server = http.createServer((request, response) => {
      serverResponse = response;
      serverResponses.push(response);
      handled = handleOpenAiApiRequest(request, response, AUTHORIZED.tokens, "/v1/chat/completions");
      handledPromises.push(handled);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  function post(
    extra: Record<string, unknown> = {},
    signal?: AbortSignal,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    return fetch(url, {
      method: "POST",
      headers: { authorization: "Bearer secret-token", ...extraHeaders },
      body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "hi" }], ...extra }),
      signal,
    });
  }

  function mockTurn(turn: (onText: TextDeltaCallback, extraTools: AgentTool[]) => Promise<string>): void {
    vi.mocked(enqueueMessage).mockImplementationOnce(
      async (_message, _source, _sender, _attachments, _target, _participant, _label, _addressed, extraTools, onTextDelta) =>
        turn(onTextDelta!, extraTools ?? []),
    );
  }

  function mockPendingSteerableTurns(): {
    handles: ClientSteeringHandle[];
    resolvers: Array<(reply: string) => void>;
  } {
    const handles: ClientSteeringHandle[] = [];
    const resolvers: Array<(reply: string) => void> = [];
    const pendingTurn = (...args: Parameters<typeof enqueueMessage>): Promise<string> => {
      const handle = args[10];
      if (handle !== undefined) {
        handles.push(handle);
      }
      return new Promise<string>((resolve) => {
        resolvers.push(resolve);
      });
    };
    vi.mocked(enqueueMessage).mockImplementationOnce(pendingTurn).mockImplementationOnce(pendingTurn);
    return { handles, resolvers };
  }

  function streamTimers(setIntervalSpy: ReturnType<typeof vi.spyOn>): NodeJS.Timeout[] {
    return setIntervalSpy.mock.results
      .filter((_result, index) => setIntervalSpy.mock.calls[index][1] === 15_000)
      .map((result) => result.value as NodeJS.Timeout);
  }

  function events(body: string): string[] {
    return body.split("\n\n").filter((event) => event !== "").map((event) => event.replace(/^data: /, ""));
  }

  function chunkChoices(data: string[]): unknown[] {
    return data.map((event) => (JSON.parse(event) as { choices: unknown[] }).choices[0]);
  }

  function choice(delta: Record<string, unknown>, finishReason: string | null = null): unknown {
    return { index: 0, delta, finish_reason: finishReason };
  }

  it("streams the role, each delta and the finish as chunks of one completion without repeating the reply", async () => {
    let finishTurn: () => void = () => undefined;
    mockTurn(async (onText) => {
      onText("Hel", true);
      await new Promise<void>((resolve) => {
        finishTurn = resolve;
      });
      onText("lo.", false);
      return "Hello.";
    });

    const response = await post({ model: "custom" });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let body = "";
    while (!body.includes('"content":"Hel"')) {
      const result = await reader.read();
      if (result.done) {
        throw new Error("The stream closed before the first text delta arrived.");
      }
      body += result.value;
    }
    finishTurn();
    for (let result = await reader.read(); !result.done; result = await reader.read()) {
      body += result.value;
    }
    const data = events(body);

    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(data.at(-1)).toBe("[DONE]");
    const chunks = data.slice(0, -1).map((event) => JSON.parse(event) as Record<string, unknown>);
    expect(new Set(chunks.map((chunk) => JSON.stringify([chunk.id, chunk.created, chunk.model, chunk.object]))).size).toBe(1);
    expect(chunks[0]).toMatchObject({ object: "chat.completion.chunk", model: "custom" });
    expect(chunkChoices(data.slice(0, -1))).toEqual([
      choice({ role: "assistant" }),
      choice({ content: "Hel" }),
      choice({ content: "lo." }),
      choice({}, "stop"),
    ]);
  });

  it("separates text before and after a tool call and sends client tool calls before finishing", async () => {
    mockTurn(async (onText, extraTools) => {
      onText("Looking.", true);
      await extraTools[0].execute("first", {});
      await extraTools[0].execute("second", {});
      onText("Done.", true);
      return "Done.";
    });

    const data = events(await (await post({ tools: [{ type: "function", function: { name: "look" } }] })).text());

    const call = (index: number): unknown => ({
      index,
      id: expect.stringMatching(/^call_/),
      type: "function",
      function: { name: "look", arguments: "{}" },
    });
    expect(chunkChoices(data.slice(0, -1))).toEqual([
      choice({ role: "assistant" }),
      choice({ content: "Looking." }),
      choice({ content: "\n\nDone." }),
      choice({ tool_calls: [call(0), call(1)] }),
      choice({}, "tool_calls"),
    ]);
  });

  it("appends a reply that was never streamed, such as a failure message", async () => {
    mockTurn(async (onText) => {
      onText("Partial", true);
      return "Something went wrong: overloaded";
    });

    const data = events(await (await post()).text());

    expect(chunkChoices(data.slice(0, -1))).toEqual([
      choice({ role: "assistant" }),
      choice({ content: "Partial" }),
      choice({ content: "\n\nSomething went wrong: overloaded" }),
      choice({}, "stop"),
    ]);
  });

  it("sends keep-alive comments while the turn is running", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    mockTurn(async () => {
      const [tick, milliseconds] = setIntervalSpy.mock.calls.find((call) => call[1] === 15_000)!;
      expect(milliseconds).toBe(15_000);
      (tick as () => void)();
      return "";
    });

    const data = events(await (await post()).text());

    expect(data[1]).toBe(": keep-alive");
  });

  it("clears the keep-alive timer on disconnect and ignores the turn's later output", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    let emitText: TextDeltaCallback | undefined;
    let finishTurn: (reply: string) => void = () => undefined;
    mockTurn((onText) => {
      emitText = onText;
      return new Promise((resolve) => {
        finishTurn = resolve;
      });
    });
    const abortController = new AbortController();
    await post({}, abortController.signal);
    await vi.waitFor(() => expect(emitText).toBeDefined());
    const timerIndex = setIntervalSpy.mock.calls.findIndex((call) => call[1] === 15_000);
    const timer = setIntervalSpy.mock.results[timerIndex].value as NodeJS.Timeout;

    abortController.abort();
    await vi.waitFor(() => expect(clearIntervalSpy).toHaveBeenCalledWith(timer));
    const writeSpy = vi.spyOn(serverResponse, "write");
    emitText!("late", true);
    finishTurn("late reply");
    await handled;

    expect(writeSpy).not.toHaveBeenCalled();
  });

  it("reports an exception after the headers as an error event without [DONE]", async () => {
    vi.mocked(enqueueMessage).mockRejectedValueOnce(new Error("boom"));

    const response = await post();
    const data = events(await response.text());

    expect(response.status).toBe(200);
    expect(data).toHaveLength(2);
    expect(JSON.parse(data[1])).toEqual({ error: { message: "boom", type: "invalid_request_error" } });
  });

  it("does not send the stop header or a steering handle when a stream does not opt in", async () => {
    let steeringHandle: ClientSteeringHandle | undefined = { streamId: "unset", isOpen: () => true, onSteered: () => undefined, onSteeringApplied: () => undefined, onStopped: () => undefined };
    vi.mocked(enqueueMessage).mockImplementationOnce(
      async (_message, _source, _sender, _attachments, _target, _participant, _label, _addressed, _extraTools, _onTextDelta, handle) => {
        steeringHandle = handle;
        return "Hi.";
      },
    );

    const response = await post();
    await response.text();

    expect(steeringHandle).toBeUndefined();
    expect(response.headers.get("x-stavrobot-stop")).toBeNull();
  });

  it("marks an applied steering correction on the running stream without a blank-line separator", async () => {
    let handle: ClientSteeringHandle | undefined;
    let sendText: TextDeltaCallback | undefined;
    let finishTurn: (reply: string) => void = () => undefined;
    vi.mocked(enqueueMessage).mockImplementationOnce(
      async (_message, _source, _sender, _attachments, _target, _participant, _label, _addressed, _extraTools, onTextDelta, steeringHandle) => {
        handle = steeringHandle;
        sendText = onTextDelta;
        return new Promise<string>((resolve) => {
          finishTurn = resolve;
        });
      },
    );

    const response = await post({}, undefined, { "x-stavrobot-steer": "TRUE" });
    expect(response.headers.get("x-stavrobot-stop")).toBe("true");
    await vi.waitFor(() => expect(handle).toBeDefined());
    sendText!("Before", true);
    handle!.onSteeringApplied("chatcmpl-B");
    sendText!("After", true);
    finishTurn("BeforeAfter");
    const data = events(await response.text());

    expect(data.at(-1)).toBe("[DONE]");
    const chunks = data.slice(0, -1).map((event) => JSON.parse(event) as Record<string, unknown>);
    expect(chunks.map((chunk) => chunk.choices)).toEqual([
      [choice({ role: "assistant" })],
      [choice({ content: "Before" })],
      [choice({}, null)],
      [choice({ content: "After" })],
      [choice({}, "stop")],
    ]);
    expect(chunks[2].stavrobot).toEqual({ event: "steering_applied", request: "chatcmpl-B" });
  });

  it("ends a steered correction's stream with a steered chunk and [DONE] with no content", async () => {
    let handle: ClientSteeringHandle | undefined;
    let resolveTurn: (reply: string) => void = () => undefined;
    vi.mocked(enqueueMessage).mockImplementationOnce(
      async (_message, _source, _sender, _attachments, _target, _participant, _label, _addressed, _extraTools, _onTextDelta, steeringHandle) => {
        handle = steeringHandle;
        return new Promise<string>((resolve) => {
          resolveTurn = resolve;
        });
      },
    );

    const response = await post({}, undefined, { "x-stavrobot-steer": "true" });
    await vi.waitFor(() => expect(handle).toBeDefined());
    handle!.onSteered("chatcmpl-A");
    resolveTurn("Message received, steering the current request.");
    const data = events(await response.text());

    expect(data.at(-1)).toBe("[DONE]");
    const chunks = data.slice(0, -1).map((event) => JSON.parse(event) as Record<string, unknown>);
    expect(chunks).toHaveLength(2);
    expect(chunks.map((chunk) => chunk.choices)).toEqual([
      [choice({ role: "assistant" })],
      [choice({}, "stop")],
    ]);
    expect(chunks[1].stavrobot).toEqual({ event: "steered", into: "chatcmpl-A" });
  });

  it("ends a stopped stream with a stopped chunk and [DONE] instead of appending the reply", async () => {
    let handle: ClientSteeringHandle | undefined;
    let resolveTurn: (reply: string) => void = () => undefined;
    vi.mocked(enqueueMessage).mockImplementationOnce(
      async (_message, _source, _sender, _attachments, _target, _participant, _label, _addressed, _extraTools, _onTextDelta, steeringHandle) => {
        handle = steeringHandle;
        return new Promise<string>((resolve) => {
          resolveTurn = resolve;
        });
      },
    );

    const response = await post({}, undefined, { "x-stavrobot-steer": "true" });
    await vi.waitFor(() => expect(handle).toBeDefined());
    handle!.onStopped();
    resolveTurn("Aborted.");
    const data = events(await response.text());

    expect(data.at(-1)).toBe("[DONE]");
    const chunks = data.slice(0, -1).map((event) => JSON.parse(event) as Record<string, unknown>);
    expect(chunks).toHaveLength(2);
    expect(chunks.map((chunk) => chunk.choices)).toEqual([
      [choice({ role: "assistant" })],
      [choice({}, "stop")],
    ]);
    expect(chunks[1].stavrobot).toEqual({ event: "stopped" });
  });

  it("answers a control stop request with stopped or stop_ignored and never enqueues", async () => {
    vi.mocked(stopClientRequest).mockReturnValueOnce("stopped").mockReturnValueOnce("stop_ignored");
    for (const expected of ["stopped", "stop_ignored"] as const) {
      const response = await post(
        { messages: [{ role: "user", content: "/stop" }] },
        undefined,
        { "x-stavrobot-steer": "true", "x-stavrobot-stop": "chatcmpl-A" },
      );
      const data = events(await response.text());
      const chunks = data.slice(0, -1).map((event) => JSON.parse(event) as Record<string, unknown>);

      expect(data.at(-1)).toBe("[DONE]");
      expect(chunks.map((chunk) => chunk.choices)).toEqual([
        [choice({ role: "assistant" })],
        [choice({}, "stop")],
      ]);
      expect(chunks[1].stavrobot).toEqual({ event: expected });
      expect(response.headers.get("x-stavrobot-stop")).toBe("true");
    }

    expect(stopClientRequest).toHaveBeenNthCalledWith(1, "chatcmpl-A", "glasses");
    expect(stopClientRequest).toHaveBeenNthCalledWith(2, "chatcmpl-A", "glasses");
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("delivers the steered event to B when A closes before delivery and clears A's keep-alive timer", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    const { handles, resolvers } = mockPendingSteerableTurns();
    const abortA = new AbortController();
    await post({}, abortA.signal, { "x-stavrobot-steer": "true" });
    await vi.waitFor(() => expect(handles).toHaveLength(1));
    const responseB = await post({}, undefined, { "x-stavrobot-steer": "true" });
    await vi.waitFor(() => expect(handles).toHaveLength(2));
    const [timerA, timerB] = streamTimers(setIntervalSpy);

    abortA.abort();
    await vi.waitFor(() => expect(clearIntervalSpy).toHaveBeenCalledWith(timerA));
    expect(clearIntervalSpy).not.toHaveBeenCalledWith(timerB);
    const writeA = vi.spyOn(serverResponses[0], "write");
    const endB = vi.spyOn(serverResponses[1], "end");

    handles[0].onSteeringApplied(handles[1].streamId);
    handles[1].onSteered(handles[0].streamId);
    resolvers[0]("Aborted.");
    resolvers[1]("Message received, steering the current request.");
    await Promise.all(handledPromises);

    const dataB = events(await responseB.text());
    const chunksB = dataB.slice(0, -1).map((event) => JSON.parse(event) as Record<string, unknown>);
    expect(dataB.at(-1)).toBe("[DONE]");
    expect(dataB.filter((event) => event === "[DONE]")).toHaveLength(1);
    expect(chunksB).toHaveLength(2);
    expect(chunksB.map((chunk) => chunk.choices)).toEqual([
      [choice({ role: "assistant" })],
      [choice({}, "stop")],
    ]);
    expect(chunksB[1].stavrobot).toEqual({ event: "steered", into: handles[0].streamId });
    expect(endB).toHaveBeenCalledOnce();
    expect(writeA).not.toHaveBeenCalled();
    expect(clearIntervalSpy).toHaveBeenCalledWith(timerB);
  });

  it("delivers the steering_applied marker to A when B closes before delivery and clears B's keep-alive timer", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    const { handles, resolvers } = mockPendingSteerableTurns();
    const responseA = await post({}, undefined, { "x-stavrobot-steer": "true" });
    await vi.waitFor(() => expect(handles).toHaveLength(1));
    const abortB = new AbortController();
    await post({}, abortB.signal, { "x-stavrobot-steer": "true" });
    await vi.waitFor(() => expect(handles).toHaveLength(2));
    const [timerA, timerB] = streamTimers(setIntervalSpy);

    abortB.abort();
    await vi.waitFor(() => expect(clearIntervalSpy).toHaveBeenCalledWith(timerB));
    expect(clearIntervalSpy).not.toHaveBeenCalledWith(timerA);
    const writeB = vi.spyOn(serverResponses[1], "write");

    handles[0].onSteeringApplied(handles[1].streamId);
    handles[1].onSteered(handles[0].streamId);
    resolvers[0]("done");
    resolvers[1]("Aborted.");
    await Promise.all(handledPromises);

    const dataA = events(await responseA.text());
    const chunksA = dataA.slice(0, -1).map((event) => JSON.parse(event) as Record<string, unknown>);
    expect(dataA.at(-1)).toBe("[DONE]");
    expect(chunksA.map((chunk) => chunk.choices)).toEqual([
      [choice({ role: "assistant" })],
      [choice({}, null)],
      [choice({ content: "done" })],
      [choice({}, "stop")],
    ]);
    expect(chunksA[1].stavrobot).toEqual({ event: "steering_applied", request: handles[1].streamId });
    expect(writeB).not.toHaveBeenCalled();
    expect(clearIntervalSpy).toHaveBeenCalledWith(timerA);
  });
});
