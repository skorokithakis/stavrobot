import fs from "fs";
import path from "path";

import { removeIfSymlink } from "./script-runner.js";

// Read a plugin's config.json as the root runner, without following a symlink
// or blocking. The plugin user owns the directory that holds the file, so it
// can replace config.json with a symlink to another plugin's config.json; a
// plain read would then hand the other plugin's secrets to the caller for
// merging into the attacker's own config. It can also replace the file with a
// FIFO, and opening a FIFO for reading blocks until a writer appears, which
// would stall the whole runner, so the open is non-blocking and anything that
// is not a regular file is never read. A symlink, a missing file, a
// directory, a FIFO, or a file that is not a JSON object all read as "no
// config", so the caller starts from an empty object exactly as it did for a
// missing file before.
export function readPluginConfig(configPath: string): Record<string, unknown> | null {
  let descriptor: number;
  try {
    descriptor = fs.openSync(
      configPath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Linux reports a symlink as ELOOP when O_NOFOLLOW refuses to follow it.
    if (code === "ENOENT" || code === "ELOOP") {
      return null;
    }
    throw error;
  }

  try {
    if (!fs.fstatSync(descriptor).isFile()) {
      return null;
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(descriptor, "utf-8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  } finally {
    fs.closeSync(descriptor);
  }
}

// Replace a plugin's config.json, without following a symlink, without
// blocking, and with the ownership set on the file that was actually written.
// A symlink that is already there is removed first, so a planted link cannot
// make every later write fail; O_NOFOLLOW then covers the gap between that
// removal and the open, where the plugin user could otherwise plant a new
// link for the runner to write through. The open is non-blocking because a
// FIFO with no reader blocks a plain write open, and the file is only
// truncated once the open descriptor is known to be a regular file with a
// single link: the plugin owns the directory, so it could otherwise plant a
// FIFO or a hard link to another plugin's file in the gap before the write,
// and truncating through a hard link would destroy the other file's contents.
// `owner` is omitted when the plugin's system user does not exist yet, which
// happens during the permissions migration at startup.
export function writePluginConfig(
  configPath: string,
  content: string,
  owner: { uid: number; gid: number } | undefined,
): void {
  removeIfSymlink(configPath);
  const descriptor = fs.openSync(
    configPath,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_NOFOLLOW |
      fs.constants.O_NONBLOCK,
    0o644,
  );
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) {
      throw new Error(`Refusing to write ${configPath}: it is not a regular file`);
    }
    if (stat.nlink > 1) {
      throw new Error(`Refusing to write ${configPath}: it has more than one link`);
    }

    fs.ftruncateSync(descriptor, 0);
    fs.writeFileSync(descriptor, content);
    if (owner !== undefined) {
      fs.fchownSync(descriptor, owner.uid, owner.gid);
    }
  } finally {
    fs.closeSync(descriptor);
  }
}
