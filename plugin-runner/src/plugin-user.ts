import {
  MAX_UNIX_USERNAME_LENGTH,
  ensureUnixUser,
  removeUnixUser,
  getUnixUserIds,
} from "./unix-user.js";

// Derive a deterministic, valid Unix username for a plugin. The prefix "plug_"
// is 5 characters, leaving 27 for the plugin name. Plugin names are guaranteed
// to be [a-z0-9-], so only hyphens need replacing (Unix usernames disallow them).
export function derivePluginUsername(pluginName: string): string {
  const sanitized = pluginName
    .replace(/-/g, "_")
    .slice(0, MAX_UNIX_USERNAME_LENGTH - "plug_".length);
  return `plug_${sanitized}`;
}

export function ensurePluginUser(pluginName: string): { uid: number; gid: number } {
  const username = derivePluginUsername(pluginName);
  if (ensureUnixUser(username)) {
    console.log(`[stavrobot-plugin-runner] Created system user "${username}" for plugin "${pluginName}"`);
  }
  return getPluginUserIds(pluginName);
}

export function removePluginUser(pluginName: string): void {
  const username = derivePluginUsername(pluginName);
  if (removeUnixUser(username)) {
    console.log(`[stavrobot-plugin-runner] Removed system user "${username}" for plugin "${pluginName}"`);
  }
}

// Look up uid/gid for an existing plugin user. Throws if the user doesn't exist.
export function getPluginUserIds(pluginName: string): { uid: number; gid: number } {
  const username = derivePluginUsername(pluginName);
  try {
    return getUnixUserIds(username);
  } catch {
    throw new Error(`Plugin user "${username}" not found — requires the Docker container environment`);
  }
}
