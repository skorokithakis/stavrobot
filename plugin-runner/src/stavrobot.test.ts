import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { execFile, spawnSync } from "child_process";
import { promisify } from "util";
import { fileURLToPath } from "url";

import { afterEach, describe, expect, it } from "vitest";

import { SCRIPT_PYTHON_MODULE_DIR, buildStoredScriptEnv, runScriptProcess } from "./scripts.js";

const execFileAsync = promisify(execFile);
const moduleDirectory = fileURLToPath(new URL("../python", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-runner-stavrobot-test-"));
  tempDirs.push(dir);
  return dir;
}

function findPython(): string | null {
  for (const candidate of ["python3", "python"]) {
    const result = spawnSync(candidate, ["--version"], { encoding: "utf-8" });
    if (result.status === 0) {
      return candidate;
    }
  }
  return null;
}

function findUvPython(): string | null {
  const result = spawnSync("uv", ["python", "find", "3.14"], { encoding: "utf-8" });
  if (result.status !== 0) {
    return null;
  }
  const pythonPath = result.stdout.trim();
  return pythonPath.length > 0 ? pythonPath : null;
}

const pythonCommand = findPython();
const uvPythonPath = findUvPython();

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("stavrobot module", () => {
  it.skipIf(pythonCommand === null)("sends requests through the script endpoints and maps responses", async () => {
    const requests: {
      path: string;
      authorization: string | undefined;
      contentType: string | undefined;
      body: unknown;
    }[] = [];
    const token = "test-secret-token";
    const server = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(chunk as Buffer);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { sql?: string; prompt?: string };
      requests.push({
        path: request.url ?? "",
        authorization: request.headers.authorization,
        contentType: request.headers["content-type"],
        body,
      });
      if (request.url === "/api/scripts/sql" && body.sql === "deny") {
        response.writeHead(403, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "Only the main agent or a subagent granted this script can execute SQL from a script." }));
        return;
      }
      if (request.url === "/api/scripts/sql" && body.sql === "echo-token") {
        response.writeHead(500, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: `Rejected Authorization: Bearer ${token}` }));
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      if (request.url === "/api/scripts/sql") {
        response.end(JSON.stringify({ rowCount: 1, rows: [{ n: 42 }] }));
      } else if (request.url === "/api/scripts/llm") {
        response.end(JSON.stringify({ result: body.prompt === "json" ? { answer: 1 } : "hello" }));
      } else if (request.url === "/api/scripts/tool-call") {
        response.end(JSON.stringify({ output: "tool output" }));
      } else {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "Not found" }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Test server did not bind a TCP port");
    }
    const pythonScript = [
      "import os",
      "import stavrobot",
      "assert stavrobot.sql('select $1::int as n', [42]) == {'rowCount': 1, 'rows': [{'n': 42}]}",
      "assert stavrobot.sql('select 1') == {'rowCount': 1, 'rows': [{'n': 42}]}",
      "assert stavrobot.llm('json', system='be brief', model='test-model', schema={'type': 'object'}) == {'answer': 1}",
      "assert stavrobot.llm('plain') == 'hello'",
      "assert stavrobot.plugin('myplugin', 'mytool') == 'tool output'",
      "assert stavrobot.plugin('myplugin', 'mytool', {'x': 1}) == 'tool output'",
      "try:",
      "    stavrobot.sql('deny')",
      "except RuntimeError as error:",
      "    message = str(error)",
      "    assert '403' in message, message",
      "    assert 'Only the main agent' in message, message",
      "    assert os.environ['STAVROBOT_TOKEN'] not in message, message",
      "else:",
      "    raise AssertionError('sql denial did not raise')",
      "try:",
      "    stavrobot.sql('echo-token')",
      "except RuntimeError as error:",
      "    message = str(error)",
      "    assert '500' in message, message",
      "    assert '[redacted]' in message, message",
      "    assert os.environ['STAVROBOT_TOKEN'] not in message, message",
      "else:",
      "    raise AssertionError('echoed token error did not raise')",
    ].join("\n");
    try {
      await execFileAsync(pythonCommand as string, ["-c", pythonScript], {
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          PYTHONPATH: moduleDirectory,
          STAVROBOT_API_URL: `http://127.0.0.1:${address.port}/`,
          STAVROBOT_TOKEN: token,
        },
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const authorization = `Bearer ${token}`;
    expect(requests).toEqual([
      {
        path: "/api/scripts/sql",
        authorization,
        contentType: "application/json",
        body: { sql: "select $1::int as n", params: [42] },
      },
      {
        path: "/api/scripts/sql",
        authorization,
        contentType: "application/json",
        body: { sql: "select 1" },
      },
      {
        path: "/api/scripts/llm",
        authorization,
        contentType: "application/json",
        body: { prompt: "json", system: "be brief", model: "test-model", schema: { type: "object" } },
      },
      {
        path: "/api/scripts/llm",
        authorization,
        contentType: "application/json",
        body: { prompt: "plain" },
      },
      {
        path: "/api/scripts/tool-call",
        authorization,
        contentType: "application/json",
        body: { plugin: "myplugin", tool: "mytool", parameters: {} },
      },
      {
        path: "/api/scripts/tool-call",
        authorization,
        contentType: "application/json",
        body: { plugin: "myplugin", tool: "mytool", parameters: { x: 1 } },
      },
      {
        path: "/api/scripts/sql",
        authorization,
        contentType: "application/json",
        body: { sql: "deny" },
      },
      {
        path: "/api/scripts/sql",
        authorization,
        contentType: "application/json",
        body: { sql: "echo-token" },
      },
    ]);
  });

  it.skipIf(pythonCommand === null)("reports missing run environment without exposing the token", async () => {
    const pythonScript = [
      "import stavrobot",
      "try:",
      "    stavrobot.sql('select 1')",
      "except RuntimeError as error:",
      "    print(str(error))",
      "else:",
      "    raise AssertionError('expected error')",
    ].join("\n");
    const withUrl = await execFileAsync(pythonCommand as string, ["-c", pythonScript], {
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        PYTHONPATH: moduleDirectory,
        STAVROBOT_API_URL: "http://127.0.0.1:1",
      },
    });
    expect(withUrl.stdout).toContain("STAVROBOT_TOKEN");

    const token = "secret-run-token";
    const withoutUrl = await execFileAsync(pythonCommand as string, ["-c", pythonScript], {
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        PYTHONPATH: moduleDirectory,
        STAVROBOT_TOKEN: token,
      },
    });
    expect(withoutUrl.stdout).toContain("STAVROBOT_API_URL");
    expect(withoutUrl.stdout).not.toContain(token);
  });
});

describe("buildStoredScriptEnv", () => {
  it("exposes the helper module to standalone scripts only through PYTHONPATH", () => {
    const env = buildStoredScriptEnv("/cache/script");

    expect(env["PYTHONPATH"]).toBe(SCRIPT_PYTHON_MODULE_DIR);
    expect(env["UV_CACHE_DIR"]).toBe("/cache/script/uv");
    expect(env["HOME"]).toBe("/cache/script/home");
  });
});

describe("stavrobot import in script runs", () => {
  it.skipIf(pythonCommand === null)("imports stavrobot in a plain Python script", async () => {
    const dir = makeTempDir();
    const cacheDir = path.join(dir, "cache");
    fs.mkdirSync(path.join(cacheDir, "home"), { recursive: true });
    fs.mkdirSync(path.join(cacheDir, "uv"), { recursive: true });
    const entrypoint = path.join(dir, "entrypoint");
    fs.writeFileSync(
      entrypoint,
      `#!/usr/bin/env ${pythonCommand}\nimport stavrobot\nfrom stavrobot import llm, plugin, sql\nprint("imported")\n`,
    );
    fs.chmodSync(entrypoint, 0o755);
    const env = { ...buildStoredScriptEnv(cacheDir), PYTHONPATH: moduleDirectory };
    const ids = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };

    const result = await runScriptProcess(entrypoint, dir, ids.uid, ids.gid, env, 30, () => undefined);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("imported");
  });

  it.skipIf(uvPythonPath === null)("imports stavrobot in a uv script run", async () => {
    const dir = makeTempDir();
    const cacheDir = path.join(dir, "cache");
    fs.mkdirSync(path.join(cacheDir, "home"), { recursive: true });
    fs.mkdirSync(path.join(cacheDir, "uv"), { recursive: true });
    const entrypoint = path.join(dir, "entrypoint");
    fs.writeFileSync(
      entrypoint,
      [
        "#!/usr/bin/env -S uv run --script",
        "# /// script",
        '# requires-python = ">=3.11"',
        "# dependencies = []",
        "# ///",
        "import stavrobot",
        'print("imported")',
      ].join("\n") + "\n",
    );
    fs.chmodSync(entrypoint, 0o755);
    const env = {
      ...buildStoredScriptEnv(cacheDir),
      PYTHONPATH: moduleDirectory,
      UV_PYTHON_INSTALL_DIR: path.dirname(path.dirname(path.dirname(uvPythonPath as string))),
    };
    const ids = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };

    const result = await runScriptProcess(entrypoint, dir, ids.uid, ids.gid, env, 60, () => undefined);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("imported");
  });
});
