import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";

import { describe, it, expect, afterEach } from "vitest";

import { readPluginConfig } from "./plugin-config.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

// Opening a FIFO for reading normally blocks until a writer appears, and the
// runner is single-threaded, so a hung read here would time the test out
// instead of failing it.
describe("readPluginConfig", () => {
  it("treats a FIFO in place of config.json as no config instead of blocking", () => {
    const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-runner-config-test-"));
    tempDirs.push(bundleDir);
    const configPath = path.join(bundleDir, "config.json");
    execFileSync("mkfifo", [configPath]);

    expect(readPluginConfig(configPath)).toBeNull();
  });
});
