import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleGetConfigFormRequest,
  handleGetConfigRequest,
  handlePutConfigFormRequest,
  handlePutConfigRequest,
} from "./config-settings.js";

const BASE_TOML = `provider = "anthropic"
model = "claude-sonnet-4-20250514"
apiKey = "test-key"
publicHostname = "https://example.com"
password = "test-password"

[owner]
name = "Stavros"
`;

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
      if (this.statusCode !== undefined) {
        throw new Error("Headers already sent.");
      }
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

function makeMockRequest(body: string): http.IncomingMessage {
  return {
    [Symbol.asyncIterator]: async function* (): AsyncGenerator<Buffer> {
      yield Buffer.from(body);
    },
  } as unknown as http.IncomingMessage;
}

const originalConfigPath = process.env.CONFIG_PATH;
let temporaryDirectory: string;
let configPath: string;

beforeEach((): void => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "stavrobot-config-settings-"));
  configPath = path.join(temporaryDirectory, "config.toml");
  process.env.CONFIG_PATH = configPath;
});

afterEach((): void => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  if (originalConfigPath === undefined) {
    delete process.env.CONFIG_PATH;
  } else {
    process.env.CONFIG_PATH = originalConfigPath;
  }
});

describe("handleGetConfigRequest", (): void => {
  it("marks the raw config response, which contains secrets, as no-store", (): void => {
    fs.writeFileSync(configPath, BASE_TOML, "utf-8");
    const response = makeMockResponse();

    handleGetConfigRequest(response as unknown as http.ServerResponse);

    expect(JSON.parse(response.body!).content).toBe(BASE_TOML);
    expect(response.headers["Cache-Control"]).toBe("no-store");
  });
});

describe("handlePutConfigRequest", (): void => {
  it("rejects invalid TOML without changing the config file", async (): Promise<void> => {
    fs.writeFileSync(configPath, BASE_TOML, "utf-8");
    const response = makeMockResponse();

    await handlePutConfigRequest(
      makeMockRequest(JSON.stringify({ content: "not valid TOML = [" })),
      response as unknown as http.ServerResponse,
    );

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body!).error).toBeTruthy();
    expect(fs.readFileSync(configPath, "utf-8")).toBe(BASE_TOML);
    expect(fs.existsSync(`${configPath}.bak`)).toBe(false);
  });

  it("rejects valid TOML without a password without changing the config file", async (): Promise<void> => {
    fs.writeFileSync(configPath, BASE_TOML, "utf-8");
    const response = makeMockResponse();
    const contentWithoutPassword = BASE_TOML.replace('password = "test-password"\n', "");

    await handlePutConfigRequest(
      makeMockRequest(JSON.stringify({ content: contentWithoutPassword })),
      response as unknown as http.ServerResponse,
    );

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body!).error).toBe("Config must specify a password.");
    expect(fs.readFileSync(configPath, "utf-8")).toBe(BASE_TOML);
    expect(fs.existsSync(`${configPath}.bak`)).toBe(false);
  });

  // These cases follow load_config in coder/server.py, so that a section the
  // coder container would refuse cannot be saved from the browser.
  it.each([
    ["has no model", ""],
    ["has a baseUrl that is not a string", 'model = "opus"\napiKey = "secret-value"\nbaseUrl = 1'],
    ["has apiKey without baseUrl", 'model = "opus"\napiKey = "secret-value"'],
    ["has baseUrl without apiKey", 'model = "opus"\nbaseUrl = "secret-value"\napiKey = ""'],
    [
      "has oauthToken with apiKey and baseUrl",
      'model = "opus"\napiKey = "secret-value"\nbaseUrl = "secret-value"\noauthToken = "secret-value"',
    ],
  ])("rejects a [coder] section that %s", async (_description: string, section: string): Promise<void> => {
    fs.writeFileSync(configPath, BASE_TOML, "utf-8");
    const response = makeMockResponse();

    await handlePutConfigRequest(
      makeMockRequest(JSON.stringify({ content: `${BASE_TOML}\n[coder]\n${section}\n` })),
      response as unknown as http.ServerResponse,
    );

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body!).error).toContain("[coder]");
    expect(response.body).not.toContain("secret-value");
    expect(fs.readFileSync(configPath, "utf-8")).toBe(BASE_TOML);
  });

  it("accepts a [coder] section whose unused credentials are empty strings", async (): Promise<void> => {
    fs.writeFileSync(configPath, BASE_TOML, "utf-8");
    vi.useFakeTimers();
    vi.spyOn(process, "exit").mockImplementation((): never => undefined as never);
    const response = makeMockResponse();
    const content = `${BASE_TOML}\n[coder]\nmodel = "opus"\napiKey = ""\nbaseUrl = ""\noauthToken = "token"\n`;

    await handlePutConfigRequest(
      makeMockRequest(JSON.stringify({ content })),
      response as unknown as http.ServerResponse,
    );

    expect(response.statusCode).toBe(200);
  });

  it("backs up, writes, and restarts after accepting valid TOML", async (): Promise<void> => {
    const originalContent = BASE_TOML;
    const updatedContent = BASE_TOML.replace("claude-sonnet-4-20250514", "claude-opus-4-20250514");
    fs.writeFileSync(configPath, originalContent, "utf-8");
    vi.useFakeTimers();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((): never => undefined as never);
    const response = makeMockResponse();

    await handlePutConfigRequest(
      makeMockRequest(JSON.stringify({ content: updatedContent })),
      response as unknown as http.ServerResponse,
    );

    expect(response.statusCode).toBe(200);
    expect(fs.readFileSync(configPath, "utf-8")).toBe(updatedContent);
    expect(fs.readFileSync(`${configPath}.bak`, "utf-8")).toBe(originalContent);
    expect(exitSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(500);

    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});

const COMMENTED_TOML = `# Top comment.
provider = "anthropic"
model = "claude-sonnet-4-20250514" # trailing
apiKey = "test-key"
publicHostname = "https://example.com"
password = "secret-value"
thinkingLevel = "low"

[owner]
# About the name.
name = "Stavros"

[signal]
account = "+1234567890"
# Not in the form.
allowedNumbers = ["+1111111111"]
`;

async function putForm(changes: unknown, sections: unknown = {}): Promise<MockResponse> {
  const response = makeMockResponse();
  await handlePutConfigFormRequest(
    makeMockRequest(JSON.stringify({ changes, sections })),
    response as unknown as http.ServerResponse,
  );
  return response;
}

describe("the config form endpoints", (): void => {
  beforeEach((): void => {
    fs.writeFileSync(configPath, COMMENTED_TOML, "utf-8");
    vi.useFakeTimers();
    vi.spyOn(process, "exit").mockImplementation((): never => undefined as never);
  });

  it("returns only known settings and the sections that exist", (): void => {
    const response = makeMockResponse();

    handleGetConfigFormRequest(response as unknown as http.ServerResponse);

    const { values, sections } = JSON.parse(response.body!);
    expect(sections).toEqual(["signal"]);
    expect(values["signal.account"]).toBe("+1234567890");
    expect(values).not.toHaveProperty(["signal.allowedNumbers"]);
    expect(response.headers["Cache-Control"]).toBe("no-store");
  });

  it("answers 500 when a setting cannot be sent as JSON", (): void => {
    fs.writeFileSync(configPath, `contextWindow = 9007199254740993\n${COMMENTED_TOML}`, "utf-8");
    const response = makeMockResponse();

    handleGetConfigFormRequest(response as unknown as http.ServerResponse);

    expect(response.statusCode).toBe(500);
  });

  it("changes and removes settings while keeping comments and unknown settings", async (): Promise<void> => {
    const response = await putForm({ model: "claude-opus-4-20250514", thinkingLevel: null });

    expect(response.statusCode).toBe(200);
    expect(fs.readFileSync(configPath, "utf-8")).toBe(
      COMMENTED_TOML.replace("claude-sonnet-4-20250514", "claude-opus-4-20250514").replace('thinkingLevel = "low"\n', ""),
    );
    expect(fs.readFileSync(`${configPath}.bak`, "utf-8")).toBe(COMMENTED_TOML);
  });

  it("switches sections on and off", async (): Promise<void> => {
    const response = await putForm(
      { "openaiApi.tokens": { "my glasses": "token-one" } },
      { signal: false, whatsapp: true, openaiApi: true },
    );

    expect(response.statusCode).toBe(200);
    const content = fs.readFileSync(configPath, "utf-8");
    expect(content).not.toContain("[signal]");
    expect(content).not.toContain("allowedNumbers");
    expect(content).toContain("\n[whatsapp]\n");
    expect(content).toContain('[openaiApi.tokens]\n"my glasses" = "token-one"');
    expect(content).toContain("# About the name.");
  });

  it.each([
    ["an unknown setting", { "signal.allowedNumbers": [] }, {}],
    ["a wrong type", { contextTokensK: "secret-value" }, {}],
    ["an unknown section", {}, { postgres: true }],
    ["removing a required setting", { "signal.account": null }, {}],
    ["a section switched on without its required setting", {}, { telegram: true }],
    ["a setting of an absent section", { "telegram.botToken": "secret-value" }, {}],
    ["a result that parseConfig refuses", { authFile: "secret-value" }, {}],
  ])("refuses %s and leaves the file untouched", async (_description, changes, sections): Promise<void> => {
    const response = await putForm(changes, sections);

    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain("secret-value");
    expect(fs.readFileSync(configPath, "utf-8")).toBe(COMMENTED_TOML);
    expect(fs.existsSync(`${configPath}.bak`)).toBe(false);
  });

  it("does not quote a broken file in its errors", async (): Promise<void> => {
    fs.writeFileSync(configPath, 'password = "secret-value\n', "utf-8");
    const getResponse = makeMockResponse();
    const logged = vi.spyOn(console, "error").mockImplementation((): void => {});

    handleGetConfigFormRequest(getResponse as unknown as http.ServerResponse);
    const putResponse = await putForm({ model: "other" });

    expect(getResponse.statusCode).toBe(500);
    expect(putResponse.statusCode).toBe(400);
    expect(`${getResponse.body}${putResponse.body}${JSON.stringify(logged.mock.calls)}`).not.toContain("secret-value");
  });
});
