import { execFile, spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { complete } from "@earendil-works/pi-ai/compat";

import type { Config } from "./config.js";
import { createAppServer } from "./index.js";
import { log } from "./log.js";
import { runScriptForAgent } from "./scripts.js";

const execFileAsync = promisify(execFile);

const { internalHttpRequestMock, getMainAgentIdMock, loadAgentMock } = vi.hoisted(() => ({
  internalHttpRequestMock: vi.fn(),
  getMainAgentIdMock: vi.fn(),
  loadAgentMock: vi.fn(),
}));

vi.mock("./internal-fetch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./internal-fetch.js")>();
  return { ...actual, internalHttpRequest: internalHttpRequestMock };
});

vi.mock("./database.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./database.js")>();
  return { ...actual, getMainAgentId: getMainAgentIdMock, loadAgent: loadAgentMock };
});

vi.mock("./log.js", () => ({
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), isDebugEnabled: vi.fn(() => false) },
}));

vi.mock("@earendil-works/pi-ai/compat", () => ({
  complete: vi.fn(),
  streamSimple: vi.fn(),
}));

vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  getBuiltinModel: vi.fn(),
  getBuiltinProviders: vi.fn(() => []),
  builtinProviders: vi.fn(() => []),
}));

const mockComplete = vi.mocked(complete);
const pythonCommand = findPython();
const moduleDirectory = fileURLToPath(new URL("../plugin-runner/python", import.meta.url));

function findPython(): string | null {
  for (const candidate of ["python3", "python"]) {
    const result = spawnSync(candidate, ["--version"], { encoding: "utf-8" });
    if (result.status === 0) {
      return candidate;
    }
  }
  return null;
}

function createConfig(): Config {
  return {
    provider: "custom",
    model: "default-model",
    apiKey: "test-api-key",
    baseUrl: "https://example.test/v1",
    api: "openai-completions",
    contextWindow: 128000,
    maxTokens: 4096,
    reasoning: false,
    publicHostname: "https://example.test",
    owner: { name: "Owner" },
    baseSystemPrompt: "",
    compactionPrompt: "",
    compactionBulletPrompt: "",
    baseAgentPrompt: "",
  } as Config;
}

function makeResponse(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "custom",
    model: "override-model",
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
  } as AssistantMessage;
}

async function startRunWithToken(): Promise<{ token: string; finish: () => Promise<void> }> {
  let resolveRequest: (value: { status: number; body: string }) => void = () => undefined;
  let requestBody = "";
  internalHttpRequestMock.mockImplementationOnce((_url: string, options: { body?: string }) => {
    requestBody = options.body ?? "";
    return new Promise<{ status: number; body: string }>((resolve) => {
      resolveRequest = resolve;
    });
  });
  const runPromise = runScriptForAgent(1, "llm-report");
  await new Promise((resolve) => setImmediate(resolve));
  const parsed = JSON.parse(requestBody) as { token: string };
  return {
    token: parsed.token,
    finish: async (): Promise<void> => {
      resolveRequest({
        status: 200,
        body: JSON.stringify({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
      });
      await runPromise;
    },
  };
}

describe("Python stavrobot module against the app LLM route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    internalHttpRequestMock.mockReset();
    mockComplete.mockReset();
    getMainAgentIdMock.mockReset();
    getMainAgentIdMock.mockReturnValue(1);
  });

  it.skipIf(pythonCommand === null)("calls the real route with schema validation and model selection and maps errors", async () => {
    const config = createConfig();
    const server = createAppServer(config, {} as Pool);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const run = await startRunWithToken();
    mockComplete
      .mockResolvedValueOnce(makeResponse('{"title":"Meeting notes"}'))
      .mockResolvedValueOnce(makeResponse("plain answer"));
    const schema = {
      type: "object",
      properties: { title: { $ref: "#/definitions/title" } },
      required: ["title"],
      additionalProperties: false,
      definitions: { title: { type: "string" } },
    };
    const pythonScript = [
      "import json, os, stavrobot",
      `schema = json.loads(${JSON.stringify(JSON.stringify(schema))})`,
      "structured = stavrobot.llm('Extract a title', system='You extract titles.', model='override-model', schema=schema)",
      "plain = stavrobot.llm('Say hi')",
      "print(json.dumps({'structured': structured, 'plain': plain}))",
      "try:",
      "    stavrobot.llm('Hi', schema={'$schema': 'https://json-schema.org/draft/2020-12/schema', 'type': 'object'})",
      "except RuntimeError as error:",
      "    message = str(error)",
      "    assert 'HTTP 400' in message, message",
      "    assert 'Invalid schema.' in message, message",
      "    assert os.environ['STAVROBOT_TOKEN'] not in message, message",
      "    assert 'test-api-key' not in message, message",
      "    print(json.dumps({'error': message}))",
      "else:",
      "    raise AssertionError('invalid schema did not fail')",
    ].join("\n");

    try {
      const { stdout } = await execFileAsync(pythonCommand as string, ["-c", pythonScript], {
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          PYTHONPATH: moduleDirectory,
          PYTHONDONTWRITEBYTECODE: "1",
          STAVROBOT_API_URL: baseUrl,
          STAVROBOT_TOKEN: run.token,
        },
      });
      const lines = stdout.trim().split("\n");
      expect(JSON.parse(lines[0] ?? "{}")).toEqual({
        structured: { title: "Meeting notes" },
        plain: "plain answer",
      });
      const failure = JSON.parse(lines[1] ?? "{}") as { error: string };
      expect(failure.error).toContain("HTTP 400");
      expect(failure.error).toContain("Invalid schema.");

      expect(mockComplete).toHaveBeenCalledTimes(2);
      const [firstModel, firstContext, firstOptions] = mockComplete.mock.calls[0];
      expect(firstModel).toMatchObject({
        id: "override-model",
        provider: "custom",
        baseUrl: "https://example.test/v1",
        api: "openai-completions",
      });
      expect(firstContext.messages).toEqual([
        { role: "user", content: "Extract a title", timestamp: expect.any(Number) },
      ]);
      expect(firstContext.systemPrompt).toContain("You extract titles.");
      expect(firstContext.systemPrompt).toContain(JSON.stringify(schema));
      expect(firstContext).not.toHaveProperty("tools");
      expect(firstOptions).toMatchObject({
        apiKey: "test-api-key",
        maxRetries: 0,
        signal: expect.any(AbortSignal),
      });
      const [secondModel, secondContext] = mockComplete.mock.calls[1];
      expect(secondModel).toMatchObject({ id: "default-model" });
      expect(secondContext.messages).toEqual([
        { role: "user", content: "Say hi", timestamp: expect.any(Number) },
      ]);

      const logged = JSON.stringify([
        vi.mocked(log.info).mock.calls,
        vi.mocked(log.warn).mock.calls,
        vi.mocked(log.error).mock.calls,
      ]);
      expect(logged).not.toContain(run.token);
      expect(logged).not.toContain("Extract a title");
      expect(logged).not.toContain("You extract titles.");
      expect(logged).not.toContain("test-api-key");
    } finally {
      await run.finish();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
