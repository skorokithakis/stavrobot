import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";

import { describe, it, expect, afterEach } from "vitest";

import { checkScriptSyntax, syntaxCheckerForContent } from "./scripts.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-runner-syntax-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeEntrypoint(dir: string, content: string): string {
  const entrypoint = path.join(dir, "entrypoint");
  fs.writeFileSync(entrypoint, content);
  fs.chmodSync(entrypoint, 0o755);
  return entrypoint;
}

function findPython314(): string | null {
  const result = spawnSync("uv", ["python", "find", "3.14"], { encoding: "utf-8" });
  if (result.status !== 0) {
    return null;
  }
  const pythonPath = result.stdout.trim();
  return pythonPath.length > 0 ? pythonPath : null;
}

const uvPythonPath = findPython314();

function makeOptions(
  dir: string,
  overrides: { timeoutMs?: number; pythonInterpreter?: string } = {},
): {
  uid: number;
  gid: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  pythonInterpreter?: string;
} {
  const homeDir = path.join(dir, "home");
  fs.mkdirSync(homeDir, { recursive: true });
  return {
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    cwd: dir,
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: homeDir,
    },
    ...(uvPythonPath !== null ? { pythonInterpreter: uvPythonPath } : {}),
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("syntaxCheckerForContent", () => {
  it.each([
    ["#!/usr/bin/env python3\n", "python"],
    ["#!/usr/bin/env -S uv run --script\n", "python"],
    ["#!/usr/bin/env node\n", "node"],
    ["#!/bin/bash\n", "bash"],
    ["#!/bin/sh\n", "sh"],
    ["#!/usr/bin/env ruby\n", null],
    ["#!/opt/node/bin/ruby\n", null],
    ["#!/usr/bin/env FOO=bar python3\n", null],
    ["no shebang", null],
  ])("detects %j as %s", (content, expected) => {
    expect(syntaxCheckerForContent(content)).toBe(expected);
  });
});

describe("checkScriptSyntax", () => {
  it.skipIf(uvPythonPath === null)("checks python with the uv-installed Python 3.14", async () => {
    const dir = makeTempDir();
    // Unparenthesized multiple exception types are valid only from Python 3.14.
    const content = "#!/usr/bin/env -S uv run --script\ntry:\n    pass\nexcept ValueError, TypeError:\n    pass\n";
    const entrypoint = makeEntrypoint(dir, content);
    expect(await checkScriptSyntax(entrypoint, content, makeOptions(dir))).toBeNull();

    const badContent = "#!/usr/bin/env python3\ndef broken(:\n    pass\n";
    const badEntrypoint = makeEntrypoint(dir, badContent);
    const error = await checkScriptSyntax(badEntrypoint, badContent, makeOptions(dir));
    expect(error).toContain("SyntaxError");
  });

  it.skipIf(uvPythonPath === null)("does not load startup hooks from a writable home or cwd", async () => {
    const dir = makeTempDir();
    const marker = path.join(dir, "hook-loaded");
    const hook = `open(${JSON.stringify(marker)}, "w").write("loaded")\n`;
    fs.writeFileSync(path.join(dir, "sitecustomize.py"), hook);
    const options = makeOptions(dir);
    const homeDir = options.env["HOME"] as string;
    fs.writeFileSync(path.join(homeDir, "sitecustomize.py"), hook);
    fs.writeFileSync(path.join(homeDir, "usercustomize.py"), hook);
    const sitePackages = path.join(homeDir, ".local", "lib", "python3.14", "site-packages");
    fs.mkdirSync(sitePackages, { recursive: true });
    fs.writeFileSync(path.join(sitePackages, "hook.pth"), `import os; open(${JSON.stringify(marker)}, "w").write("loaded")\n`);

    const content = "#!/usr/bin/env python3\nprint('ok')\n";
    const entrypoint = makeEntrypoint(dir, content);
    expect(await checkScriptSyntax(entrypoint, content, options)).toBeNull();
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("kills the checker on timeout", async () => {
    const dir = makeTempDir();
    const pidFile = path.join(dir, "fake-python.pid");
    const fakePython = path.join(dir, "fake-python");
    fs.writeFileSync(fakePython, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 5\n`);
    fs.chmodSync(fakePython, 0o755);
    const content = "#!/usr/bin/env python3\nprint('hello')\n";
    const entrypoint = makeEntrypoint(dir, content);
    const options = makeOptions(dir, { timeoutMs: 200, pythonInterpreter: fakePython });

    const error = await checkScriptSyntax(entrypoint, content, options);
    expect(error).toContain("Python syntax check timed out");
    const pid = parseInt(fs.readFileSync(pidFile, "utf-8").trim(), 10);
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
