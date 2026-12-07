import path from "node:path";
import type pg from "pg";
import { loadStoredFile, type StoredFile } from "./database.js";

// The directory is mounted from the host (./data/app in docker-compose.yml), so
// the files survive container rebuilds. The disk name is the row id only: the
// filename is metadata, and never taking part in a path means a hostile
// filename cannot steer a read or a write anywhere.
export const STORED_FILES_DIR = "/app/data/files";

// The id column is SERIAL, so this is the whole range of ids that can exist.
// One check serves the route and the tool, so neither can hand Postgres a value
// that it would reject with an error of its own.
export function isStoredFileId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 2147483647;
}

export function storedFilePath(id: number): string {
  return path.join(STORED_FILES_DIR, String(id));
}

export async function getStoredFile(pool: pg.Pool, id: number): Promise<{ file: StoredFile; filePath: string } | null> {
  const file = await loadStoredFile(pool, id);
  if (file === null) {
    return null;
  }
  return { file, filePath: storedFilePath(id) };
}
