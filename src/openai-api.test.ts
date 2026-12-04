import http from "http";
import { Readable } from "stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueMessage } from "./queue.js";
import { handleOpenAiApiRequest } from "./openai-api.js";

vi.mock("./queue.js", () => ({
  enqueueMessage: vi.fn().mockResolvedValue("Here is the weather."),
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

function makeRequest(method: string, body: string, authorization?: string): http.IncomingMessage {
  const stream = method === "GET" ? Readable.from([]) : Readable.from([Buffer.from(body)]);
  const headers: Record<string, string> = {};
  if (authorization !== undefined) {
    headers.authorization = authorization;
  }
  return Object.assign(stream, { headers, method }) as unknown as http.IncomingMessage;
}

interface SendOptions {
  authorization?: string;
  // An undefined token means the [openaiApi] config section is absent.
  token?: string;
}

async function send(method: "GET" | "POST", pathname: string, body: string = "{}", options: SendOptions = {}): Promise<MockResponse> {
  const response = makeMockResponse();
  await handleOpenAiApiRequest(
    makeRequest(method, body, options.authorization),
    response as unknown as http.ServerResponse,
    options.token,
    pathname,
  );
  return response;
}

const AUTHORIZED: SendOptions = { authorization: "Bearer secret-token", token: "secret-token" };

function parsedBody(response: MockResponse): Record<string, unknown> {
  return JSON.parse(response.body ?? "{}") as Record<string, unknown>;
}

beforeEach(() => {
  vi.mocked(enqueueMessage).mockClear();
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
      token: "secret-token",
    });

    expect(response.statusCode).toBe(401);
    expect(enqueueMessage).not.toHaveBeenCalled();
  });

  it("accepts a lowercase bearer scheme", async () => {
    const response = await send("GET", "/v1/models", "", { authorization: "bearer secret-token", token: "secret-token" });

    expect(response.statusCode).toBe(200);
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
          { role: "user", content: [{ type: "text", text: "And tomorrow?" }, { type: "image_url", image_url: { url: "x" } }] },
        ],
      }),
      AUTHORIZED,
    );

    expect(enqueueMessage).toHaveBeenCalledWith("And tomorrow?", "openai-api");
    expect(response.statusCode).toBe(200);
    const completion = parsedBody(response);
    expect(completion.object).toBe("chat.completion");
    expect(completion.model).toBe("gpt-4o-mini");
    expect(completion.choices).toEqual([
      { index: 0, message: { role: "assistant", content: "Here is the weather." }, finish_reason: "stop" },
    ]);
    expect(String(completion.id)).toMatch(/^chatcmpl-/);
  });

  it.each([
    { label: "stream is true", payload: { stream: true, messages: [{ role: "user", content: "hi" }] } },
    { label: "there is no user message", payload: { messages: [{ role: "system", content: "hi" }] } },
    { label: "the user message has empty text", payload: { messages: [{ role: "user", content: [{ type: "text", text: "  " }] }] } },
  ])("answers 400 and enqueues nothing when $label", async ({ payload }) => {
    const response = await send("POST", "/v1/chat/completions", JSON.stringify(payload), AUTHORIZED);

    expect(response.statusCode).toBe(400);
    expect(String((parsedBody(response).error as Record<string, unknown>).message)).not.toBe("");
    expect(enqueueMessage).not.toHaveBeenCalled();
  });
});
