import fs from "fs";
import os from "os";
import path from "path";

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";

const { spawnSyncMock } = vi.hoisted(() => ({ spawnSyncMock: vi.fn() }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawnSync: spawnSyncMock };
});

import {
  MAX_OUTPUT_BYTES,
  MAX_SCRIPT_NAME_LENGTH,
  SCRIPT_USER_PREFIX,
  deriveScriptUsername,
  isValidScriptName,
  killProcessesByUser,
  runScriptProcess,
} from "./scripts.js";

describe("killProcessesByUser", () => {
  beforeEach(() => {
    spawnSyncMock.mockReset();
  });

  it("treats a non-zero helper exit as nothing left to kill", () => {
    spawnSyncMock.mockReturnValueOnce({ error: undefined, status: 1, signal: null });

    expect(() => killProcessesByUser(1001, 1001)).not.toThrow();
  });

  it("throws when the helper could not be started", () => {
    const error = new Error("spawn /bin/sh EACCES");
    spawnSyncMock.mockReturnValueOnce({ error, status: null, signal: null });

    expect(() => killProcessesByUser(1001, 1001)).toThrow(error);
  });

  it("throws when the helper was killed by a signal", () => {
    spawnSyncMock.mockReturnValueOnce({ error: undefined, status: null, signal: "SIGKILL" });

    expect(() => killProcessesByUser(1001, 1001)).toThrow("helper was killed by signal SIGKILL");
  });
});

describe("isValidScriptName", () => {
  it.each(["a", "0", "daily-backup", "a-b-c", "a".repeat(MAX_SCRIPT_NAME_LENGTH)])(
    "accepts %s",
    (name) => {
      expect(isValidScriptName(name)).toBe(true);
    },
  );

  it.each([
    "",
    "Upper",
    "under_score",
    "dot.name",
    "slash/name",
    "has space",
    "../escape",
    "a".repeat(MAX_SCRIPT_NAME_LENGTH + 1),
  ])("rejects %j", (name) => {
    expect(isValidScriptName(name)).toBe(false);
  });

  it("keeps the derived Unix user distinct from plugin users and never truncates", () => {
    expect(SCRIPT_USER_PREFIX).not.toBe("plug_");
    expect(deriveScriptUsername("daily-backup")).toBe("script_daily_backup");
    expect(deriveScriptUsername("a".repeat(MAX_SCRIPT_NAME_LENGTH))).toHaveLength(32);
    expect(deriveScriptUsername(`${"a".repeat(MAX_SCRIPT_NAME_LENGTH - 1)}b`)).not.toBe(
      deriveScriptUsername(`${"a".repeat(MAX_SCRIPT_NAME_LENGTH - 1)}c`),
    );
    expect(() => deriveScriptUsername("a".repeat(MAX_SCRIPT_NAME_LENGTH + 1))).toThrow();
  });
});

const tempDirs: string[] = [];
const strayPids: number[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-runner-scripts-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeScript(dir: string, content: string): string {
  const entrypoint = path.join(dir, "entrypoint");
  fs.writeFileSync(entrypoint, content);
  fs.chmodSync(entrypoint, 0o755);
  return entrypoint;
}

function currentIds(): { uid: number; gid: number } {
  return { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
}

afterEach(() => {
  while (strayPids.length > 0) {
    const pid = strayPids.pop() as number;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process already exited.
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("runScriptProcess", () => {
  it("uses the deadline as a backstop when a descendant keeps stdout open", async () => {
    const dir = makeTempDir();
    const pidFile = path.join(dir, "descendant.pid");
    const entrypoint = makeScript(
      dir,
      `#!/bin/sh\nsleep 5 &\necho $! > "${pidFile}"\nexit 0\n`,
    );
    const { uid, gid } = currentIds();
    let killCalls = 0;

    const started = Date.now();
    const result = await runScriptProcess(
      entrypoint,
      dir,
      uid,
      gid,
      { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      0.2,
      () => {
        killCalls++;
      },
    );
    const elapsed = Date.now() - started;

    const descendantPid = parseInt(fs.readFileSync(pidFile, "utf-8").trim(), 10);
    if (!Number.isNaN(descendantPid)) {
      strayPids.push(descendantPid);
    }

    expect(result.exitCode).toBeNull();
    expect(result.timedOut).toBe(true);
    expect(killCalls).toBe(1);
    expect(elapsed).toBeLessThan(3000);
  });

  it("returns all output written right before the leader exits", async () => {
    const dir = makeTempDir();
    const outputSize = 200_000;
    const entrypoint = makeScript(dir, `#!/bin/sh\nhead -c ${outputSize} /dev/zero\n`);
    const { uid, gid } = currentIds();

    const result = await runScriptProcess(
      entrypoint,
      dir,
      uid,
      gid,
      { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      5,
      () => undefined,
    );

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(Buffer.byteLength(result.stdout)).toBe(outputSize);
  });

  it("stops at the output limit and appends the limit line to stderr", async () => {
    const dir = makeTempDir();
    const entrypoint = makeScript(
      dir,
      `#!/bin/sh\nhead -c ${MAX_OUTPUT_BYTES + 10} /dev/zero\n`,
    );
    const { uid, gid } = currentIds();

    const result = await runScriptProcess(
      entrypoint,
      dir,
      uid,
      gid,
      { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      5,
      () => undefined,
    );

    expect(result.exitCode).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(Buffer.byteLength(result.stdout)).toBe(MAX_OUTPUT_BYTES);
    expect(result.stderr).toContain("Output limit exceeded");
  });
});
