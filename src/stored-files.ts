import path from "node:path";
import type pg from "pg";
import { loadStoredFile, type StoredFile } from "./database.js";

// The directory is mounted from the host (./data/app in docker-compose.yml), so
// the files survive container rebuilds. The disk name is the row id only: the
// filename is metadata, and never taking part in a path means a hostile
// filename cannot steer a read or a write anywhere.
export const STORED_FILES_DIR = "/app/data/files";

// The id is a ShortUUID (22 characters of base58) for new rows and the digits
// of the former SERIAL column for rows that predate it. The upper bound is the
// length of a ShortUUID, so nothing longer is ever looked up or stored. One
// check serves the route and the tool: a value that fails it is refused before
// it reaches Postgres, and because it allows neither a path separator nor a
// dot, an id can never steer the disk path.
export function isStoredFileId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]{1,22}$/.test(value);
}

export function storedFilePath(id: string): string {
  return path.join(STORED_FILES_DIR, id);
}

export async function getStoredFile(pool: pg.Pool, id: string): Promise<{ file: StoredFile; filePath: string } | null> {
  const file = await loadStoredFile(pool, id);
  if (file === null) {
    return null;
  }
  return { file, filePath: storedFilePath(id) };
}
