import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import type { ExecFileSyncOptions } from "child_process";

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";

const { gitCalls } = vi.hoisted(() => ({
  gitCalls: [] as Array<{ args: string[]; options?: ExecFileSyncOptions }>,
}));

vi.mock("./plugin-user.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./plugin-user.js")>();
  return {
    ...actual,
    getPluginUserIds: (): { uid: number; gid: number } => ({
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
    }),
  };
});

// The backfill must hand git the plugin user's uid/gid and a restricted
// environment; the pass-through keeps the real git so the test exercises a
// genuine `git remote get-url`.
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    execFileSync: (file: string, args?: readonly string[], options?: ExecFileSyncOptions): unknown => {
      if (file === "git") {
        gitCalls.push({ args: [...(args ?? [])], options });
      }
      return actual.execFileSync(file, args ?? [], options as ExecFileSyncOptions);
    },
  };
});

import { sanitizeGitUrl, getGitRepository, backfillGitRepositories } from "./plugin-lifecycle.js";
import { GIT_INSTALLED_DIR_NAME } from "./bundle-registry.js";

const tempDirs: string[] = [];

function makePluginsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-runner-repository-test-"));
  tempDirs.push(dir);
  return dir;
}

function git(workingDir: string, args: string[]): void {
  execFileSync("git", ["-C", workingDir, ...args], { encoding: "utf-8" });
}

function writeMarker(pluginsDir: string, pluginName: string, contents: string): string {
  const markerDir = path.join(pluginsDir, GIT_INSTALLED_DIR_NAME);
  fs.mkdirSync(markerDir, { recursive: true });
  const markerPath = path.join(markerDir, pluginName);
  fs.writeFileSync(markerPath, contents);
  return markerPath;
}

function readMarker(pluginsDir: string, pluginName: string): string {
  return fs.readFileSync(path.join(pluginsDir, GIT_INSTALLED_DIR_NAME, pluginName), "utf-8");
}

beforeEach(() => {
  gitCalls.length = 0;
});

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("sanitizeGitUrl", () => {
  // The result is stored, shown in the settings page and handed to the agent,
  // so a credential in any accepted position must not survive.
  const cases: Array<[string, string, string]> = [
    ["removes user name and password from an https URL", "https://user:token@github.com/a/b.git", "https://github.com/a/b.git"],
    ["removes a token in the user name slot of an https URL", "https://token@github.com/a/b.git", "https://github.com/a/b.git"],
    ["removes credentials from an http URL", "http://user:token@example.com/a/b.git", "http://example.com/a/b.git"],
    ["keeps an https URL that has no credentials", "https://github.com/a/b.git", "https://github.com/a/b.git"],
    ["removes the password but keeps the user name of an ssh URL", "ssh://git:secret@github.com/a/b.git", "ssh://git@github.com/a/b.git"],
    ["keeps the user name of an ssh URL", "ssh://git@github.com/a/b.git", "ssh://git@github.com/a/b.git"],
    ["keeps a git:// URL", "git://github.com/a/b.git", "git://github.com/a/b.git"],
    ["keeps an SCP-like URL", "git@github.com:a/b.git", "git@github.com:a/b.git"],
    ["reports a remote helper such as ext:: as unknown", "ext::sh -c 'id'", ""],
    ["reports a credential-bearing URL wrapped in a helper as unknown", "foo::https://user:token@host/x", ""],
    ["reports an SCP-like value with a password as unknown", "git:token@github.com:a/b.git", ""],
    ["trims surrounding whitespace", "  https://github.com/a/b.git\n", "https://github.com/a/b.git"],
    ["drops a query string that may carry a token", "https://github.com/a/b.git?token=secret&x=1", "https://github.com/a/b.git"],
    ["drops a fragment", "https://github.com/a/b.git#frag", "https://github.com/a/b.git"],
    ["reports an unparseable URL as unknown", "ssh://[::1/a", ""],
  ];

  it.each(cases)("%s", (_description, url, expected) => {
    expect(sanitizeGitUrl("my-plugin", url)).toBe(expected);
  });

  it("keeps the URL out of the warning when it cannot be parsed", () => {
    const warn = vi.fn();
    vi.stubGlobal("console", { warn });
    try {
      expect(sanitizeGitUrl("my-plugin", "https://user:s3cret@[::1/a")).toBe("");
    } finally {
      vi.unstubAllGlobals();
    }

    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).toContain('"my-plugin"');
    expect(message).not.toContain("s3cret");
    expect(message).not.toContain("user");
  });
});

describe("getGitRepository", () => {
  it("reports no repository for an editable plugin, an empty marker and a filled marker respectively", () => {
    const pluginsDir = makePluginsDir();

    expect(getGitRepository("my-plugin", pluginsDir)).toBeUndefined();

    writeMarker(pluginsDir, "my-plugin", "");
    expect(getGitRepository("my-plugin", pluginsDir)).toBeUndefined();

    writeMarker(pluginsDir, "my-plugin", " https://github.com/a/b.git\n");
    expect(getGitRepository("my-plugin", pluginsDir)).toBe("https://github.com/a/b.git");
  });
});

describe("backfillGitRepositories", () => {
  it("fills an empty marker from the checkout's origin, as the plugin user and without credentials", () => {
    const pluginsDir = makePluginsDir();
    const pluginDir = path.join(pluginsDir, "my-plugin");
    fs.mkdirSync(pluginDir);
    git(pluginDir, ["init"]);
    git(pluginDir, ["remote", "add", "origin", "https://user:token@github.com/a/b.git"]);
    writeMarker(pluginsDir, "my-plugin", "");

    gitCalls.length = 0;
    backfillGitRepositories(pluginsDir);

    expect(readMarker(pluginsDir, "my-plugin")).toBe("https://github.com/a/b.git");
    expect(gitCalls).toHaveLength(1);
    const call = gitCalls[0];
    expect(call.args).toEqual(["-C", pluginDir, "remote", "get-url", "origin"]);
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    expect(call.options?.uid).toBe(uid);
    expect(call.options?.gid).toBe(gid);
    // Only PATH and HOME, with HOME inside the plugin's own cache directory,
    // so git cannot pick up root's git config or credentials.
    expect(Object.keys(call.options?.env ?? {}).sort()).toEqual(["HOME", "PATH"]);
    expect(call.options?.env?.["HOME"]).toBe("/cache/my-plugin/home");
  });

  it("leaves the marker empty and warns when git fails", () => {
    const pluginsDir = makePluginsDir();
    const pluginDir = path.join(pluginsDir, "my-plugin");
    fs.mkdirSync(pluginDir);
    // A checkout without a remote makes `git remote get-url origin` fail.
    git(pluginDir, ["init"]);
    writeMarker(pluginsDir, "my-plugin", "");

    // vitest hands modules a proxied console, so a spy on the test file's own
    // console object never sees the warning; replacing the global does.
    const warn = vi.fn();
    vi.stubGlobal("console", { ...console, warn });
    try {
      backfillGitRepositories(pluginsDir);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(readMarker(pluginsDir, "my-plugin")).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("gives up on a lookup that hangs, leaving the marker empty", () => {
    const pluginsDir = makePluginsDir();
    const pluginDir = path.join(pluginsDir, "my-plugin");
    fs.mkdirSync(pluginDir);
    git(pluginDir, ["init"]);
    git(pluginDir, ["remote", "add", "origin", "https://github.com/a/b.git"]);
    // Git blocks on opening a FIFO, so an include that points at one makes it
    // hang before it ever reaches the remote. This is what the plugin user
    // could put in .git/config.
    const fifoPath = path.join(pluginsDir, "hang.fifo");
    execFileSync("mkfifo", [fifoPath]);
    fs.appendFileSync(path.join(pluginDir, ".git", "config"), `\n[include]\n\tpath = ${fifoPath}\n`);
    writeMarker(pluginsDir, "my-plugin", "");

    const warn = vi.fn();
    vi.stubGlobal("console", { warn });
    try {
      backfillGitRepositories(pluginsDir, 200);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(readMarker(pluginsDir, "my-plugin")).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("did not finish within 0.2 seconds");
  });

  it("does not run git for a marker that already holds a URL", () => {
    const pluginsDir = makePluginsDir();
    // The plugin directory is deliberately absent, so a git call would fail.
    writeMarker(pluginsDir, "my-plugin", "https://github.com/a/b.git");

    backfillGitRepositories(pluginsDir);

    expect(gitCalls).toHaveLength(0);
    expect(readMarker(pluginsDir, "my-plugin")).toBe("https://github.com/a/b.git");
  });

  it("does nothing when no plugin is git-installed", () => {
    const pluginsDir = makePluginsDir();

    backfillGitRepositories(pluginsDir);

    expect(gitCalls).toHaveLength(0);
  });
});
