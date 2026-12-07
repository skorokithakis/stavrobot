import fs from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TextContent } from "@earendil-works/pi-ai";
import type pg from "pg";

let tempDir: string;
let storedDir: string;

vi.mock("./temp-dir.js", () => ({
  get TEMP_ATTACHMENTS_DIR(): string {
    return tempDir;
  },
  createOutputDirPath: () => path.join(tempDir, "output-test"),
}));
// The helpers are stubbed against the test directory instead of mocked by
// export: the store module reads its own directory constant internally, so a
// getter on the mock does not reach those reads.
vi.mock("./stored-files.js", async () => {
  const actual = await vi.importActual<typeof import("./stored-files.js")>("./stored-files.js");
  return {
    ...actual,
    get STORED_FILES_DIR(): string {
      return storedDir;
    },
    storedFilePath: (id: number) => path.join(storedDir, String(id)),
    getStoredFile: vi.fn(),
  };
});
vi.mock("./database.js", () => ({
  insertStoredFile: vi.fn(),
  listStoredFiles: vi.fn(),
  loadStoredFile: vi.fn(),
  deleteStoredFile: vi.fn(),
}));

import { createManageStoredFilesTool } from "./stored-files-tool.js";
import { getStoredFile } from "./stored-files.js";
import { insertStoredFile, deleteStoredFile } from "./database.js";

function asText(content: unknown): string {
  return (content as TextContent[])[0].text;
}

describe("createManageStoredFilesTool", () => {
  const tool = createManageStoredFilesTool({} as unknown as pg.Pool);

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "stavrobot-stored-files-temp-"));
    storedDir = mkdtempSync(path.join(os.tmpdir(), "stavrobot-stored-files-store-"));
    vi.mocked(insertStoredFile).mockReset();
    vi.mocked(getStoredFile).mockReset();
    vi.mocked(deleteStoredFile).mockReset();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
    await fs.rm(storedDir, { recursive: true, force: true });
  });

  it("save refuses paths outside the temporary directory", async () => {
    for (const outsidePath of ["/etc/passwd", path.join(tempDir, "..", "neighbor.txt")]) {
      const result = await tool.execute("call-1", { action: "save", path: outsidePath, description: "a test" });
      expect(asText(result.content)).toContain("Error: path must be a file inside");
    }
    expect(insertStoredFile).not.toHaveBeenCalled();
  });

  it("save copies the file and leaves the original in place", async () => {
    const sourcePath = path.join(tempDir, "upload-abc.txt");
    await fs.writeFile(sourcePath, "hello");

    vi.mocked(insertStoredFile).mockResolvedValue(7);

    const result = await tool.execute("call-2", { action: "save", path: sourcePath, description: "  a greeting  " });

    expect(asText(result.content)).toBe("File saved with id 7. It is available at /files/7.");
    expect(insertStoredFile).toHaveBeenCalledWith(expect.anything(), "upload-abc.txt", "text/plain", 5, "a greeting");
    expect(await fs.readFile(path.join(storedDir, "7"), "utf-8")).toBe("hello");
    expect(await fs.readFile(sourcePath, "utf-8")).toBe("hello");
  });

  it("get writes the copy inside its output directory for a hostile filename", async () => {
    await fs.writeFile(path.join(storedDir, "3"), "image bytes");
    vi.mocked(getStoredFile).mockResolvedValue({
      filePath: path.join(storedDir, "3"),
      file: {
        id: 3,
        filename: "../../escaped.txt",
        mimetype: "text/plain",
        size: 11,
        description: "hostile",
        createdAt: new Date("2026-12-07T20:51:00Z"),
      },
    });

    const result = await tool.execute("call-3", { action: "get", id: 3 });

    const message = asText(result.content);
    expect(message).toContain("copied to ");
    const outputPath = /copied to (\S+)\. Description/.exec(message)![1];
    expect(path.dirname(path.dirname(outputPath))).toBe(tempDir);
    expect(path.basename(outputPath)).toBe("escaped.txt");
    expect(await fs.readFile(outputPath, "utf-8")).toBe("image bytes");
    expect(await fs.readdir(tempDir)).toEqual([path.basename(path.dirname(outputPath))]);
  });

  it("answers a tool error for an id that is not an integer in the range of the id column", async () => {
    for (const action of ["get", "delete"]) {
      for (const id of [1.5, 2147483648]) {
        const result = await tool.execute("call-5", { action, id });
        expect(asText(result.content)).toBe(`Error: id must be an integer between 1 and 2147483647 for ${action}.`);
      }
    }
    expect(getStoredFile).not.toHaveBeenCalled();
    expect(deleteStoredFile).not.toHaveBeenCalled();
  });

  it("save removes the row when the copy fails", async () => {
    const sourcePath = path.join(tempDir, "upload-gone.txt");
    await fs.writeFile(sourcePath, "hello");
    // The insert runs after the tool's stat() of the source and before its copy,
    // so deleting the source in the insert is the only way to make the copy fail.
    vi.mocked(insertStoredFile).mockImplementation(async () => {
      await fs.unlink(sourcePath);
      return 9;
    });

    await expect(tool.execute("call-4", { action: "save", path: sourcePath, description: "doomed" })).rejects.toMatchObject({ code: "ENOENT" });

    expect(deleteStoredFile).toHaveBeenCalledWith(expect.anything(), 9);
  });
});
