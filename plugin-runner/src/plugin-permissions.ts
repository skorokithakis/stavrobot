import fs from "fs";
import path from "path";

export const PERMISSIONS_DIR_NAME = ".permissions";

export function pluginPermissionsPath(pluginsDir: string, pluginName: string): string {
  return path.join(pluginsDir, PERMISSIONS_DIR_NAME, `${pluginName}.json`);
}

export function isValidPermissions(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

// Read a plugin's permissions from the runner-owned file. The file is only
// readable and writable by root, so unlike config.json it needs no protection
// against symlinks, FIFOs, or hard links.
//
// Returns null when the plugin has no file yet, which the startup migration
// uses to tell "never migrated" apart from "migrated but unusable". Any file
// that exists but cannot be read or parsed as an array of strings yields [],
// so a damaged file denies every tool instead of granting all of them. Callers
// that only need the effective permissions treat null as ["*"]: a plugin that
// has no file has never been restricted.
export function readPluginPermissions(pluginsDir: string, pluginName: string): string[] | null {
  const filePath = pluginPermissionsPath(pluginsDir, pluginName);
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf-8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  return isValidPermissions(parsed) ? parsed : [];
}

export function writePluginPermissions(pluginsDir: string, pluginName: string, permissions: string[]): void {
  const directory = path.join(pluginsDir, PERMISSIONS_DIR_NAME);
  // Plugin users must not be able to list or replace the files, so the
  // directory is created root-only. The mode only applies on creation, which
  // is fine because nothing but this function creates the directory.
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(pluginPermissionsPath(pluginsDir, pluginName), JSON.stringify(permissions), {
    mode: 0o600,
  });
}

export function removePluginPermissions(pluginsDir: string, pluginName: string): void {
  fs.rmSync(pluginPermissionsPath(pluginsDir, pluginName), { force: true });
}
