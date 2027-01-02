import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { complete } from "@earendil-works/pi-ai/compat";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import type { Config } from "./config.js";
import { getApiKey } from "./auth.js";
import { log } from "./log.js";
import { resolveConfiguredModel, runStatelessPrompt } from "./llm.js";

vi.mock("@earendil-works/pi-ai/compat", () => ({
  complete: vi.fn(),
}));

vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  getBuiltinModel: vi.fn(),
}));

vi.mock("./auth.js", () => ({
  getApiKey: vi.fn(),
  AuthError: class AuthError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "AuthError";
    }
  },
}));

vi.mock("./log.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const mockComplete = vi.mocked(complete);
const mockGetBuiltinModel = vi.mocked(getBuiltinModel);
const mockGetApiKey = vi.mocked(getApiKey);

function createConfig(overrides: Partial<Config> = {}): Config {
  return {
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    apiKey: "test-api-key",
    baseSystemPrompt: "",
    compactionPrompt: "",
    compactionBulletPrompt: "",
    baseAgentPrompt: "",
    publicHostname: "https://example.test",
    owner: { name: "Owner" },
    ...overrides,
  } as Config;
}

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 8192,
    ...overrides,
  };
}

function makeResponse(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: text === "" ? [] : [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
    ...overrides,
  } as AssistantMessage;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetBuiltinModel.mockReturnValue(makeModel());
  mockGetApiKey.mockResolvedValue("resolved-api-key");
  mockComplete.mockResolvedValue(makeResponse("Hello"));
});

describe("runStatelessPrompt", () => {
  it("sends one user message with the configured model and auth, and returns plain text", async () => {
    const config = createConfig();
    const model = makeModel();
    mockGetBuiltinModel.mockReturnValue(model);
    const controller = new AbortController();

    const result = await runStatelessPrompt(config, {
      prompt: "Say hi",
      system: "Be brief.",
      signal: controller.signal,
    });

    expect(result).toBe("Hello");
    expect(mockGetApiKey).toHaveBeenCalledWith(config, undefined, {
      signal: controller.signal,
      retry: false,
      logSensitive: false,
    });
    expect(mockGetBuiltinModel).toHaveBeenCalledWith("anthropic", "claude-sonnet-4-5");
    expect(mockComplete).toHaveBeenCalledTimes(1);
    const [calledModel, context, options] = mockComplete.mock.calls[0];
    expect(calledModel).toBe(model);
    expect(context).toEqual({
      systemPrompt: "Be brief.",
      messages: [{ role: "user", content: "Say hi", timestamp: expect.any(Number) }],
    });
    expect(context).not.toHaveProperty("tools");
    expect(options).toMatchObject({
      apiKey: "resolved-api-key",
      signal: controller.signal,
      maxRetries: 0,
    });
  });

  it("omits the system prompt when no system is supplied", async () => {
    await runStatelessPrompt(createConfig(), { prompt: "Say hi" });

    const context = mockComplete.mock.calls[0][1];
    expect(context).not.toHaveProperty("systemPrompt");
    expect(context.messages).toHaveLength(1);
  });

  it("uses a model override from the same configured provider", async () => {
    const overrideModel = makeModel({ id: "claude-haiku-4-5", name: "Claude Haiku 4.5" });
    mockGetBuiltinModel.mockReturnValue(overrideModel);

    await runStatelessPrompt(createConfig(), { prompt: "Hi", model: "claude-haiku-4-5" });

    expect(mockGetBuiltinModel).toHaveBeenCalledWith("anthropic", "claude-haiku-4-5");
    expect(mockComplete.mock.calls[0][0]).toBe(overrideModel);
  });

  it("rejects an unknown model override instead of using the fallback", async () => {
    mockGetBuiltinModel.mockReturnValue(undefined);

    await expect(
      runStatelessPrompt(createConfig(), { prompt: "Hi", model: "unknown-model" }),
    ).rejects.toThrow('Unknown model "unknown-model" for provider "anthropic".');
    expect(mockComplete).not.toHaveBeenCalled();
  });

  it("rejects an unknown configured model instead of routing to another provider", async () => {
    mockGetBuiltinModel.mockReturnValue(undefined);

    await expect(
      runStatelessPrompt(createConfig({ model: "unknown-configured-model" }), { prompt: "Hi" }),
    ).rejects.toThrow('Unknown model "unknown-configured-model" for provider "anthropic".');
    expect(mockGetApiKey).not.toHaveBeenCalled();
    expect(mockComplete).not.toHaveBeenCalled();
  });

  it("keeps the main agent fallback for an unknown configured model", () => {
    mockGetBuiltinModel.mockReturnValue(undefined);

    const model = resolveConfiguredModel(createConfig());

    expect(model).toMatchObject({
      id: "claude-sonnet-4-5",
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      contextWindow: 200000,
      maxTokens: 8192,
    });
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("requires an exact own-property identity from the real builtin registry", async () => {
    const actual = await vi.importActual<typeof import("@earendil-works/pi-ai/providers/all")>("@earendil-works/pi-ai/providers/all");
    mockGetBuiltinModel.mockImplementation(actual.getBuiltinModel as never);

    const model = resolveConfiguredModel(createConfig({ provider: "anthropic", model: "claude-haiku-4-5" }));
    expect(model.id).toBe("claude-haiku-4-5");
    expect(model.provider).toBe("anthropic");

    for (const modelId of ["__proto__", "toString", "constructor"]) {
      const mainFallback = resolveConfiguredModel(createConfig({ provider: "anthropic", model: modelId }));
      expect(mainFallback).toMatchObject({
        id: modelId,
        provider: "anthropic",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
      });
      await expect(
        runStatelessPrompt(createConfig({ provider: "anthropic", model: modelId }), { prompt: "Hi" }),
      ).rejects.toThrow(`Unknown model "${modelId}" for provider "anthropic".`);
    }
  });

  it("preserves the custom endpoint and auth for a model override", async () => {
    const config = createConfig({
      provider: "custom",
      model: "default-model",
      baseUrl: "https://ollama.com/v1",
      api: "openai-completions",
      contextWindow: 128000,
      maxTokens: 4096,
      reasoning: true,
    });
    mockGetApiKey.mockResolvedValue("custom-api-key");

    await runStatelessPrompt(config, { prompt: "Hi", model: "gpt-oss:120b" });

    expect(mockGetBuiltinModel).not.toHaveBeenCalled();
    expect(mockComplete.mock.calls[0][0]).toMatchObject({
      id: "gpt-oss:120b",
      name: "gpt-oss:120b",
      provider: "custom",
      baseUrl: "https://ollama.com/v1",
      api: "openai-completions",
      contextWindow: 128000,
      maxTokens: 4096,
      reasoning: true,
    });
    expect(mockComplete.mock.calls[0][2]).toMatchObject({ apiKey: "custom-api-key" });
  });

  it("returns parsed JSON when a schema is supplied and appends the schema to the system prompt", async () => {
    const schema = {
      type: "object",
      properties: { title: { $ref: "#/definitions/title" } },
      required: ["title"],
      additionalProperties: false,
      definitions: { title: { type: "string" } },
    };
    mockComplete.mockResolvedValue(makeResponse('{"title":"Meeting notes"}'));

    const result = await runStatelessPrompt(createConfig(), {
      prompt: "Extract a title",
      system: "You extract titles.",
      schema,
    });

    expect(result).toEqual({ title: "Meeting notes" });
    const context = mockComplete.mock.calls[0][1];
    expect(context.systemPrompt).toContain("You extract titles.");
    expect(context.systemPrompt).toContain(JSON.stringify(schema));
    expect(context.messages).toEqual([
      { role: "user", content: "Extract a title", timestamp: expect.any(Number) },
    ]);
  });

  it("does not accumulate schemas between calls", async () => {
    const schemaA = {
      $id: "https://example.test/same-id",
      type: "object",
      properties: { a: { type: "string" } },
      required: ["a"],
    };
    const schemaB = {
      $id: "https://example.test/same-id",
      type: "object",
      properties: { b: { type: "string" } },
      required: ["b"],
    };

    mockComplete.mockResolvedValueOnce(makeResponse('{"a":"first"}'));
    await expect(runStatelessPrompt(createConfig(), { prompt: "One", schema: schemaA })).resolves.toEqual({ a: "first" });

    mockComplete.mockResolvedValueOnce(makeResponse('{"b":"second"}'));
    await expect(runStatelessPrompt(createConfig(), { prompt: "Two", schema: schemaB })).resolves.toEqual({ b: "second" });
  });

  it("rejects invalid JSON and schema-mismatched output", async () => {
    const schema = { type: "object", properties: { title: { type: "string" } }, required: ["title"] };

    mockComplete.mockResolvedValueOnce(makeResponse("```json\n{\"title\":\"Hi\"}\n```"));
    await expect(runStatelessPrompt(createConfig(), { prompt: "Hi", schema })).rejects.toThrow(
      "Model response is not valid JSON.",
    );

    mockComplete.mockResolvedValueOnce(makeResponse('{"title":7}'));
    await expect(runStatelessPrompt(createConfig(), { prompt: "Hi", schema })).rejects.toThrow(
      /Model response did not match the schema: \/title: must be string/,
    );
    expect(mockComplete).toHaveBeenCalledTimes(2);
  });

  it("rejects nested non-finite output values", async () => {
    const schema = { type: "object", properties: { values: { type: "array" } } };
    mockComplete.mockResolvedValueOnce(makeResponse('{"values":[1,1e999]}'));

    await expect(runStatelessPrompt(createConfig(), { prompt: "Hi", schema })).rejects.toThrow(
      /\/values\/1: must be a finite number/,
    );
    expect(mockComplete).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["non-object schema", "not a schema"],
    ["unknown type", { type: "not-a-type" }],
    ["malformed required", { type: "object", required: "title" }],
    ["invalid pattern", { type: "object", properties: { title: { type: "string", pattern: "[" } } }],
    ["remote reference", { type: "object", properties: { title: { $ref: "https://example.test/schema.json" } } }],
    ["unresolved local reference", { type: "object", properties: { title: { $ref: "#/definitions/missing" } } }],
    ["unsupported dialect", { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" }],
    ["async schema", { $async: true, type: "object", properties: { title: { type: "string" } } }],
    ["truthy async schema", { $async: "true", type: "object", properties: { title: { type: "string" } } }],
    ["nested async schema", { type: "object", properties: { title: { $async: true, type: "string" } } }],
    ["nested nonfinite schema", { type: "object", properties: { value: { type: "number", enum: [Infinity] } } }],
  ])("rejects an invalid input schema (%s) before calling the model", async (_label, schema) => {
    await expect(runStatelessPrompt(createConfig(), { prompt: "Hi", schema })).rejects.toThrow("Invalid schema.");
    expect(mockComplete).not.toHaveBeenCalled();
  });

  it("rejects incomplete and empty responses without retrying", async () => {
    mockComplete.mockResolvedValueOnce(makeResponse("partial", { stopReason: "length" }));
    await expect(runStatelessPrompt(createConfig(), { prompt: "Hi" })).rejects.toThrow(
      "Model response was incomplete (stop reason: length).",
    );

    mockComplete.mockResolvedValueOnce(makeResponse(""));
    await expect(runStatelessPrompt(createConfig(), { prompt: "Hi" })).rejects.toThrow(
      "Model returned an empty response.",
    );

    expect(mockComplete).toHaveBeenCalledTimes(2);
  });

  it("does not pass provider error text to logs or callers", async () => {
    mockComplete.mockResolvedValueOnce(makeResponse("", {
      stopReason: "error",
      errorMessage: "request failed with test-api-key for https://example.test",
    }));

    await expect(runStatelessPrompt(createConfig(), { prompt: "Hi" })).rejects.toThrow("Model request failed.");

    mockComplete.mockRejectedValueOnce(new Error("provider said secret test-api-key"));
    await expect(runStatelessPrompt(createConfig(), { prompt: "Hi" })).rejects.toThrow("Model request failed.");

    const logged = JSON.stringify([...vi.mocked(log.info).mock.calls, ...vi.mocked(log.warn).mock.calls]);
    expect(logged).not.toContain("resolved-api-key");
    expect(logged).not.toContain("test-api-key");
    expect(logged).not.toContain("request failed with");
    expect(logged).not.toContain("provider said");
    expect(mockComplete).toHaveBeenCalledTimes(2);
  });

  it("does not pass auth error text to logs or callers", async () => {
    mockGetApiKey.mockRejectedValue(new Error("refresh failed for test-api-key"));

    await expect(runStatelessPrompt(createConfig(), { prompt: "Hi" })).rejects.toThrow("Model authentication failed.");

    const logged = JSON.stringify([...vi.mocked(log.info).mock.calls, ...vi.mocked(log.warn).mock.calls]);
    expect(logged).not.toContain("test-api-key");
    expect(logged).not.toContain("refresh failed");
    expect(mockComplete).not.toHaveBeenCalled();
  });

  it("rejects an aborted call without contacting the model", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      runStatelessPrompt(createConfig(), { prompt: "Hi", signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError", message: "Prompt aborted." });
    expect(mockGetApiKey).not.toHaveBeenCalled();
    expect(mockComplete).not.toHaveBeenCalled();
  });

  it("rejects an aborted response", async () => {
    mockComplete.mockResolvedValue(makeResponse("partial", { stopReason: "aborted" }));

    await expect(runStatelessPrompt(createConfig(), { prompt: "Hi" })).rejects.toMatchObject({
      name: "AbortError",
      message: "Prompt aborted.",
    });
  });
});
