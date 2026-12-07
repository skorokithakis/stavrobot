import fs from "node:fs/promises";
import path from "node:path";
import type pg from "pg";
import { Type } from "@earendil-works/pi-ai";
import { generate as generateShortUuid } from "short-uuid";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { TEMP_ATTACHMENTS_DIR, createOutputDirPath } from "./temp-dir.js";
import { STORED_FILES_DIR, storedFilePath, getStoredFile, isStoredFileId } from "./stored-files.js";
import { validatePageMimetype } from "./pages.js";
import { insertStoredFile, listStoredFiles, deleteStoredFile, type StoredFile } from "./database.js";
import { log } from "./log.js";
import { toolError, toolSuccess } from "./tool-result.js";

const MIME_TYPES_BY_EXTENSION: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
};

const IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

function buildHelpText(): string {
  return `manage_stored_files: keep files permanently.

Actions:
- save: copy a temporary file into the permanent store. Parameters: path (required, a file under ${TEMP_ATTACHMENTS_DIR}), description (required), filename (optional, defaults to the file's name), mimetype (optional, inferred from the extension when omitted). The original file is left in place. Returns the id and the URL path.
- list: list stored files, newest first. Parameters: search (optional, case-insensitive substring matched against the filename and the description).
- get: get a usable copy of a stored file. Parameters: id (required). Copies the file to a new temporary directory and returns the absolute path, which send tools, plugin file parameters, and run_python accept. Images (jpg, jpeg, png, gif, webp) are also returned as image content.
- delete: delete a stored file permanently. Parameters: id (required).
- help: show this help text.

Constraints:
- save only accepts files inside ${TEMP_ATTACHMENTS_DIR}.
- Stored files are served at /files/<id> to authenticated requests only, so a page can embed them with e.g. <img src="/files/v3sbQ2dYGDQ37oUhK2cJ4u">, but they do not load for visitors of a public page.
- The copy returned by get is deleted automatically after 3 days, like every other temporary file. The stored original is not affected.
- The description is how a stored file is found again, so write it to be recognisable later.`;
}

function inferMimeType(filename: string): string {
  const extension = path.extname(filename).toLowerCase();
  return MIME_TYPES_BY_EXTENSION[extension] ?? "application/octet-stream";
}

// Resolves the path so that ".." segments cannot reach outside the temporary
// directory, and returns the resolved path or an error message.
function resolveSourcePath(filePath: string): { resolvedPath: string } | { error: string } {
  const resolvedPath = path.resolve(filePath);
  if (!resolvedPath.startsWith(TEMP_ATTACHMENTS_DIR + path.sep)) {
    return { error: `Error: path must be a file inside ${TEMP_ATTACHMENTS_DIR}.` };
  }
  return { resolvedPath };
}

function formatListEntry(file: StoredFile): string {
  return `${file.id} | ${file.filename} | ${file.mimetype} | ${file.size} bytes | ${file.createdAt.toISOString()} | ${file.description}`;
}

export function createManageStoredFilesTool(pool: pg.Pool): AgentTool {
  return {
    name: "manage_stored_files",
    label: "Manage stored files",
    description: "Save files permanently, and list, retrieve, or delete them. Use the 'help' action for details.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("save"),
        Type.Literal("list"),
        Type.Literal("get"),
        Type.Literal("delete"),
        Type.Literal("help"),
      ], { description: "Action to perform: save, list, get, delete, or help." }),
      path: Type.Optional(Type.String({ description: `The full path of a temporary file to save, e.g. ${TEMP_ATTACHMENTS_DIR}/upload-abc123.txt. Required for save.` })),
      filename: Type.Optional(Type.String({ description: "The name to store the file under. Optional for save; defaults to the file's name." })),
      description: Type.Optional(Type.String({ description: "What the file is and why it is worth keeping. Required for save." })),
      mimetype: Type.Optional(Type.String({ description: "The MIME type. Optional for save; inferred from the extension when omitted." })),
      search: Type.Optional(Type.String({ description: "Case-insensitive substring matched against the filename and the description. Optional for list." })),
      id: Type.Optional(Type.String({ description: "The stored file's id. Required for get and delete." })),
    }),
    execute: async (
      toolCallId: string,
      params: unknown
    ): Promise<AgentToolResult<{ message: string }>> => {
      const raw = params as {
        action: string;
        path?: string;
        filename?: string;
        description?: string;
        mimetype?: string;
        search?: string;
        id?: string;
      };

      const action = raw.action;

      if (action === "help") {
        return toolSuccess(buildHelpText());
      }

      if (action === "save") {
        if (raw.path === undefined || raw.path.trim() === "") {
          return toolError("Error: path is required for save.");
        }
        if (raw.description === undefined || raw.description.trim() === "") {
          return toolError("Error: description is required for save.");
        }
        if (raw.filename !== undefined && (raw.filename.trim() === "" || raw.filename.includes("/") || raw.filename === "." || raw.filename === "..")) {
          return toolError("Error: filename must be a non-empty name other than '.' and '..', without a '/' separator.");
        }

        const resolved = resolveSourcePath(raw.path);
        if ("error" in resolved) {
          log.warn("[stavrobot] manage_stored_files save refused a path outside the temporary directory:", raw.path);
          return toolError(resolved.error);
        }
        const sourcePath = resolved.resolvedPath;

        const filename = raw.filename ?? path.basename(sourcePath);
        const mimetype = raw.mimetype ?? inferMimeType(filename);
        const description = raw.description.trim();
        // The route refuses a mimetype it cannot send as a header, so a file
        // with such a mimetype would be stored only to be answered with an error.
        const invalidMimetype = validatePageMimetype(mimetype);
        if (invalidMimetype !== null) {
          return toolError(invalidMimetype);
        }

        const stats = await fs.stat(sourcePath);
        if (!stats.isFile()) {
          return toolError(`Error: ${sourcePath} is not a regular file.`);
        }

        // The id is random rather than a counter, so that a /files/<id> URL cannot
        // be guessed. The row is inserted first so that the id, which is also the
        // disk name, exists before the file is written. If the copy fails, the
        // row is removed again, so no row points at a missing or partial file.
        const id = generateShortUuid();
        await insertStoredFile(pool, id, filename, mimetype, stats.size, description);
        try {
          await fs.mkdir(STORED_FILES_DIR, { recursive: true });
          await fs.copyFile(sourcePath, storedFilePath(id));
        } catch (error) {
          await deleteStoredFile(pool, id);
          throw error;
        }

        log.debug(`[stavrobot] manage_stored_files save: ${sourcePath} -> ${storedFilePath(id)} (${stats.size} bytes)`);
        return toolSuccess(`File saved with id ${id}. It is available at /files/${id}.`);
      }

      if (action === "list") {
        const search = raw.search?.trim().toLowerCase() ?? "";
        const entries = await listStoredFiles(pool);
        const matching = entries.filter((entry) => {
          if (search === "") {
            return true;
          }
          return entry.filename.toLowerCase().includes(search) || entry.description.toLowerCase().includes(search);
        });

        log.debug(`[stavrobot] manage_stored_files list: ${matching.length} of ${entries.length} file(s) match "${search}"`);
        if (matching.length === 0) {
          return toolSuccess(search === "" ? "No stored files." : "No stored files match the search.");
        }
        const lines = matching.map(formatListEntry);
        return toolSuccess(lines.join("\n"));
      }

      if (action === "get") {
        if (raw.id === undefined) {
          return toolError("Error: id is required for get.");
        }
        if (!isStoredFileId(raw.id)) {
          return toolError(`Error: id must be 1 to 22 letters and digits for get.`);
        }

        const stored = await getStoredFile(pool, raw.id);
        if (stored === null) {
          return toolError(`Error: no stored file with id ${raw.id}.`);
        }

        // The basename strips any directory part, so a stored filename can
        // never place the copy outside the output directory.
        const outputDirectory = createOutputDirPath();
        const outputPath = path.join(outputDirectory, path.basename(stored.file.filename));
        await fs.mkdir(outputDirectory, { recursive: true });
        await fs.copyFile(stored.filePath, outputPath);

        log.debug(`[stavrobot] manage_stored_files get: id=${stored.file.id} -> ${outputPath}`);

        const message = `Stored file ${stored.file.id} (${stored.file.filename}, ${stored.file.mimetype}, ${stored.file.size} bytes) copied to ${outputPath}. Description: ${stored.file.description}`;
        if (!IMAGE_MIME_TYPES.has(stored.file.mimetype)) {
          return toolSuccess(message);
        }

        const buffer = await fs.readFile(outputPath);
        const imageContent: ImageContent = { type: "image", data: buffer.toString("base64"), mimeType: stored.file.mimetype };
        return {
          content: [{ type: "text" as const, text: message }, imageContent],
          details: { message },
        };
      }

      if (action === "delete") {
        if (raw.id === undefined) {
          return toolError("Error: id is required for delete.");
        }
        if (!isStoredFileId(raw.id)) {
          return toolError(`Error: id must be 1 to 22 letters and digits for delete.`);
        }

        if (await getStoredFile(pool, raw.id) === null) {
          return toolError(`Error: no stored file with id ${raw.id}.`);
        }
        // The file goes first, so that a delete that fails part-way can simply be
        // run again: the file is allowed to be missing already, and the row still
        // points at it until the file is known to be gone.
        await fs.rm(storedFilePath(raw.id), { force: true });
        await deleteStoredFile(pool, raw.id);

        log.debug(`[stavrobot] manage_stored_files delete: id=${raw.id}`);
        return toolSuccess(`Stored file ${raw.id} deleted.`);
      }

      return toolError(`Error: unknown action '${action}'. Valid actions: save, list, get, delete, help.`);
    },
  };
}
