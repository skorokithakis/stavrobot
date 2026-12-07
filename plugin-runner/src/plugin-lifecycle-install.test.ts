import fs from "fs";
import path from "path";
import http from "http";
import { execFileSync } from "child_process";
import type { ExecFileSyncOptions } from "child_process";
import { Readable } from "stream";

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";

import type { BundleManifest } from "./bundle-registry.js";

// vi.hoisted runs before the imports above are evaluated, so it cannot use them;
// the modules it needs are loaded again inside it.
const { rootDir, pluginsDir, originDir, fakeCloneUrls, loadBundlesMock, findBundleMock, gitCalls, cloneDirectoryModes } =
  await vi.hoisted(async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const directory = fs.mkdtempSync(path.join("/tmp", "plugin-runner-install-test-"));
    const plugins = path.join(directory, "plugins");
    const origin = path.join(directory, "origin");
    fs.mkdirSync(plugins);
    fs.mkdirSync(origin);
    return {
      rootDir: directory,
      pluginsDir: plugins,
      originDir: origin,
      fakeCloneUrls: {
        credential: "https://user:s3cret@github.com/example/plugin.git",
        plain: "https://github.com/example/plugin.git",
        failing: "https://user:s3cret@git.example.com/example/plugin.git",
      },
      loadBundlesMock: vi.fn(),
      findBundleMock: vi.fn(),
      gitCalls: [] as Array<{ args: string[]; uid?: number; gid?: number }>,
      cloneDirectoryModes: [] as number[],
    };
  });

// install writes to fixed /plugins paths and to a per-plugin system user. The
// paths are redirected to a temporary directory and the user and the chown
// are replaced by the test user, so the rest of the install runs for real.
vi.mock("./bundle-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./bundle-registry.js")>();
  return {
    ...actual,
    PLUGINS_DIR: pluginsDir,
    GIT_INSTALLED_DIR: path.join(pluginsDir, actual.GIT_INSTALLED_DIR_NAME),
    loadBundles: loadBundlesMock,
    findBundle: findBundleMock,
  };
});

vi.mock("./plugin-user.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./plugin-user.js")>();
  const ids = (): { uid: number; gid: number } => ({
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
  });
  return {
    ...actual,
    ensurePluginUser: ids,
    removePluginUser: (): void => undefined,
    getPluginUserIds: ids,
  };
});

// No test can clone from github.com, so a clone of either fake URL is answered
// with a clone from the local origin. For the credential URL the clone's origin
// is then set to that URL, which is the state the real git leaves behind, with
// the credential in .git/config. A clone of the failing URL fails the way
// git does: the error repeats the whole command line, and so the raw URL.
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const fs = await import("node:fs");
  const fakeUrls: string[] = Object.values(fakeCloneUrls);
  return {
    ...actual,
    execFileSync: (file: string, args?: readonly string[], options?: ExecFileSyncOptions): unknown => {
      const callArgs = [...(args ?? [])];
      if (file === "chown") {
        return "";
      }
      if (file === "git") {
        gitCalls.push({ args: callArgs, uid: options?.uid, gid: options?.gid });
        const cloneIndex = callArgs.indexOf("clone");
        const cloneUrl = cloneIndex === -1 ? undefined : callArgs[cloneIndex + 2];
        if (cloneUrl === fakeCloneUrls.failing) {
          const commandLine = ["git", ...callArgs].join(" ");
          throw new Error(`Command failed: ${commandLine}\nfatal: repository '${cloneUrl}' not found`);
        }
        if (cloneUrl !== undefined && fakeUrls.includes(cloneUrl)) {
          const cloneDir = callArgs[callArgs.length - 1] as string;
          // statSync throws when install has not created the directory itself,
          // which is the behaviour the real git clone would hide.
          cloneDirectoryModes.push(fs.statSync(cloneDir).mode & 0o777);
          actual.execFileSync("git", ["clone", "-q", "--", originDir, cloneDir], { stdio: "pipe" });
          if (cloneUrl === fakeCloneUrls.credential) {
            actual.execFileSync("git", ["-C", cloneDir, "remote", "set-url", "origin", cloneUrl], { stdio: "pipe" });
          }
          return "";
        }
      }
      return actual.execFileSync(file, callArgs, options as ExecFileSyncOptions);
    },
  };
});

import { handleInstall } from "./plugin-lifecycle.js";
import { GIT_INSTALLED_DIR_NAME } from "./bundle-registry.js";

interface FakeResponse {
  statusCode: number;
  body: string;
  writeHead(code: number): void;
  end(body: string): void;
}

function makeResponse(): FakeResponse {
  return {
    statusCode: 0,
    body: "",
    writeHead(code: number): void {
      this.statusCode = code;
    },
    end(body: string): void {
      this.body = body;
    },
  };
}

async function readRequestBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

async function install(url: string): Promise<FakeResponse> {
  const request = Readable.from([Buffer.from(JSON.stringify({ url }))]) as unknown as http.IncomingMessage;
  const response = makeResponse();
  await handleInstall(request, response as unknown as http.ServerResponse, readRequestBody);
  return response;
}

function writeOriginRepository(): void {
  const manifest: BundleManifest = { name: "my-plugin", description: "Test plugin" };
  fs.writeFileSync(path.join(originDir, "manifest.json"), JSON.stringify(manifest));
  const identity = ["-c", "user.email=test@example.com", "-c", "user.name=Test"];
  execFileSync("git", ["init", "-q", originDir]);
  execFileSync("git", ["-C", originDir, "add", "manifest.json"]);
  execFileSync("git", ["-C", originDir, ...identity, "commit", "-q", "-m", "Initial commit"]);
}

function pluginDirectory(): string {
  return path.join(pluginsDir, "my-plugin");
}

function filesUnder(directory: string): string[] {
  return fs.readdirSync(directory, { recursive: true, encoding: "utf-8" }).map((entry) => path.join(directory, entry));
}

beforeEach(() => {
  gitCalls.length = 0;
  cloneDirectoryModes.length = 0;
  loadBundlesMock.mockReset();
  findBundleMock.mockReset().mockReturnValue(null);
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(originDir, { recursive: true });
});

describe("handleInstall", () => {
  it("leaves no credential in the checkout, the marker or the response", async () => {
    writeOriginRepository();

    const response = await install(fakeCloneUrls.credential);

    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("s3cret");
    expect(JSON.parse(response.body)["message"]).toContain("installed successfully");

    // install creates the clone directory itself, private, so that no other
    // plugin user can read the .git/config with the credential during the clone.
    expect(cloneDirectoryModes).toEqual([0o700]);

    const gitDirectory = path.join(pluginDirectory(), ".git");
    for (const file of filesUnder(gitDirectory)) {
      if (fs.statSync(file).isFile()) {
        expect(fs.readFileSync(file, "utf-8"), `credential left in ${file}`).not.toContain("s3cret");
      }
    }
    const config = fs.readFileSync(path.join(gitDirectory, "config"), "utf-8");
    expect(config).toContain(`url = ${fakeCloneUrls.plain}`);
    expect(fs.readFileSync(path.join(pluginsDir, GIT_INSTALLED_DIR_NAME, "my-plugin"), "utf-8")).toBe(
      fakeCloneUrls.plain,
    );

    // The origin is rewritten while the clone is still in its temporary
    // directory, which is not plugin-owned yet, so this git command does not
    // run as the plugin user and must not run as one.
    const setUrlCalls = gitCalls.filter((call) => call.args.includes("set-url"));
    expect(setUrlCalls).toHaveLength(1);
    expect(setUrlCalls[0]?.uid).toBeUndefined();
    expect(setUrlCalls[0]?.gid).toBeUndefined();
    const [option, directory, ...gitArguments] = setUrlCalls[0]?.args ?? [];
    expect(option).toBe("-C");
    expect(path.dirname(directory)).toBe(pluginsDir);
    expect(path.basename(directory).startsWith(".tmp-install-")).toBe(true);
    expect(gitArguments).toEqual(["remote", "set-url", "origin", fakeCloneUrls.plain]);
  });

  it("replaces the raw URL with the sanitized one in a clone failure", async () => {
    // vitest hands modules a proxied console, so a spy on the test file's own
    // console object never sees their output; replacing the global does.
    const logged: unknown[] = [];
    const record = (...values: unknown[]): void => {
      logged.push(values);
    };
    vi.stubGlobal("console", { log: record, error: record, warn: record });
    try {
      var response = await install(fakeCloneUrls.failing);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(response.statusCode).toBe(400);
    const error = String(JSON.parse(response.body)["error"]);
    expect(error).toContain("Failed to clone repository: Command failed: git clone -- https://git.example.com/example/plugin.git");
    expect(response.body).not.toContain("s3cret");
    expect(logged.flat().some((value) => String(value).includes("Clone failed: Command failed: git clone -- https://git.example.com/example/plugin.git"))).toBe(true);
    expect(logged.flat().some((value) => String(value).includes("s3cret"))).toBe(false);
    // A failed clone leaves nothing behind.
    expect(fs.readdirSync(pluginsDir)).toEqual([]);
  });

  it("refuses a URL that cannot be sanitized before cloning it", async () => {
    const response = await install("https://user:s3cret@[::1/example/plugin.git");

    expect(response.statusCode).toBe(400);
    expect(String(JSON.parse(response.body)["error"])).toContain("could not be parsed");
    expect(response.body).not.toContain("s3cret");
    expect(gitCalls).toHaveLength(0);
    expect(fs.readdirSync(pluginsDir)).toEqual([]);
  });

  it("leaves the origin alone when the URL has no credential to remove", async () => {
    writeOriginRepository();

    const response = await install(fakeCloneUrls.plain);

    expect(response.statusCode).toBe(200);
    const config = fs.readFileSync(path.join(pluginDirectory(), ".git", "config"), "utf-8");
    expect(config).toContain(`url = ${originDir}`);
    expect(gitCalls.some((call) => call.args.includes("set-url"))).toBe(false);
  });
});
