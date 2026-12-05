import fs from "fs";
import path from "path";

import { getCachedTools } from "./mcp-client.js";
import { getPluginUserIds } from "./plugin-user.js";
import { readPluginConfig, writePluginConfig } from "./plugin-config.js";
import {
  isValidPermissions,
  pluginPermissionsPath,
  readPluginPermissions,
  writePluginPermissions,
} from "./plugin-permissions.js";

export const PLUGINS_DIR = "/plugins";
export const GIT_INSTALLED_DIR_NAME = ".git-installed";
export const GIT_INSTALLED_TEMP_DIR_NAME = ".git-installed-tmp";
export const GIT_INSTALLED_DIR = path.join(PLUGINS_DIR, GIT_INSTALLED_DIR_NAME);

export type BundleType = "script" | "mcp";

export type BundleConfigFieldType = "secret" | "text" | "boolean" | "number" | "select";

export interface BundleConfigField {
  description: string;
  required: boolean;
  secret?: boolean;
  type?: string;
  options?: string[];
  default?: unknown;
}

export interface ResolvedBundleConfigField {
  description: string;
  required: boolean;
  type: BundleConfigFieldType;
  options?: string[];
  default?: unknown;
}

export interface BundleManifest {
  name: string;
  description: string;
  // Consumed by the website build for the public plugin listing; not used by the runner.
  summary?: string;
  type?: BundleType;
  config?: Record<string, BundleConfigField>;
  instructions?: string;
  init?: { entrypoint: string; async?: boolean };
}

export interface ToolParamSchema {
  type: string;
  description: string;
}

export interface ToolManifest {
  name: string;
  description: string;
  entrypoint: string;
  async?: boolean;
  parameters: Record<string, ToolParamSchema>;
}

export interface LoadedBundle {
  bundleDir: string;
  manifest: BundleManifest;
  type: BundleType;
  tools: LoadedTool[];
  permissions: string[];
}

export interface LoadedTool {
  toolDir: string;
  manifest: ToolManifest;
}

// In-memory registry, reloaded from disk on each request.
let bundles: LoadedBundle[] = [];

export function readJsonFile(filePath: string): unknown | null {
  try {
    const content = fs.readFileSync(filePath, "utf-8");
    return JSON.parse(content) as unknown;
  } catch {
    return null;
  }
}

// A bundle manifest has no entrypoint; a tool manifest does.
export function isBundleManifest(manifest: unknown): manifest is BundleManifest {
  const record = manifest as Record<string, unknown>;
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    typeof record["name"] !== "string" ||
    typeof record["description"] !== "string" ||
    "entrypoint" in manifest ||
    (record["instructions"] !== undefined && typeof record["instructions"] !== "string") ||
    (record["type"] !== undefined && record["type"] !== "script" && record["type"] !== "mcp")
  ) {
    return false;
  }

  if (record["init"] !== undefined) {
    const init = record["init"];
    if (
      typeof init !== "object" ||
      init === null ||
      typeof (init as Record<string, unknown>)["entrypoint"] !== "string" ||
      ((init as Record<string, unknown>)["async"] !== undefined &&
        typeof (init as Record<string, unknown>)["async"] !== "boolean")
    ) {
      return false;
    }
  }

  return true;
}

const BUNDLE_CONFIG_FIELD_TYPES: readonly BundleConfigFieldType[] = [
  "secret",
  "text",
  "boolean",
  "number",
  "select",
];

function isBundleConfigFieldType(value: string): value is BundleConfigFieldType {
  return (BUNDLE_CONFIG_FIELD_TYPES as readonly string[]).includes(value);
}

function isSelectOptions(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    // An empty option would be indistinguishable from the "not set"
    // placeholder in the settings page.
    value.every((option) => typeof option === "string" && option.length > 0)
  );
}

// Manifests are untrusted JSON, so an unknown `type` or a `select` without a
// usable options list must not make a field unconfigurable. Falling back to
// `secret` matches how every field behaved before types existed, and keeps a
// malformed manifest from breaking install or update.
export function resolveConfigField(
  pluginName: string,
  key: string,
  field: BundleConfigField,
): ResolvedBundleConfigField {
  const buildResolved = (
    type: BundleConfigFieldType,
    options?: string[],
  ): ResolvedBundleConfigField => {
    const resolved: ResolvedBundleConfigField = {
      description: field.description,
      required: field.required,
      type,
    };
    if (options !== undefined) {
      resolved.options = options;
    }
    if ("default" in field) {
      resolved.default = field.default;
    }
    return resolved;
  };

  const rawType: unknown = field.type;

  if (rawType !== undefined) {
    if (typeof rawType !== "string" || !isBundleConfigFieldType(rawType)) {
      // The value is untrusted JSON, so it must never be stringified: an object
      // can have a non-callable toString and throw. The plugin and key are
      // enough to locate the bad manifest.
      console.warn(
        `[stavrobot-plugin-runner] Plugin "${pluginName}" config key "${key}" has an unknown config type (${typeof rawType}); falling back to secret`
      );
      return buildResolved("secret");
    }

    if (rawType === "select") {
      const options: unknown = field.options;
      if (!isSelectOptions(options)) {
        console.warn(
          `[stavrobot-plugin-runner] Plugin "${pluginName}" config key "${key}" declares type "select" without a non-empty array of non-empty string options; falling back to secret`
        );
        return buildResolved("secret");
      }
      return buildResolved("select", options);
    }

    return buildResolved(rawType);
  }

  // `secret: false` predates types and means a plain text field.
  if (field.secret === false) {
    return buildResolved("text");
  }

  return buildResolved("secret");
}

export function resolveConfigSchema(
  pluginName: string,
  manifestConfig: Record<string, BundleConfigField> | undefined,
): Record<string, ResolvedBundleConfigField> {
  if (manifestConfig === undefined) {
    return {};
  }

  const schema: Record<string, ResolvedBundleConfigField> = {};
  for (const [key, field] of Object.entries(manifestConfig)) {
    schema[key] = resolveConfigField(pluginName, key, field);
  }
  return schema;
}

function isToolManifest(manifest: unknown): manifest is ToolManifest {
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    typeof (manifest as Record<string, unknown>)["name"] !== "string" ||
    typeof (manifest as Record<string, unknown>)["description"] !== "string" ||
    typeof (manifest as Record<string, unknown>)["entrypoint"] !== "string"
  ) {
    return false;
  }

  const parameters = (manifest as Record<string, unknown>)["parameters"];
  if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) {
    return false;
  }

  // Each entry must have a string "type" and string "description".
  for (const value of Object.values(parameters as Record<string, unknown>)) {
    if (
      typeof value !== "object" ||
      value === null ||
      typeof (value as Record<string, unknown>)["type"] !== "string" ||
      typeof (value as Record<string, unknown>)["description"] !== "string"
    ) {
      return false;
    }
  }

  return true;
}

// Return the permissions a plugin currently has, migrating them once from
// config.json if the runner-owned file does not exist yet.
//
// Permissions used to live in config.json, which the plugin's own user owns.
// Plugin code and the coder agent both run as that user, so a plugin could
// edit its own permissions, or re-enable itself after the user disabled it.
// The plugin user must therefore never have a way to change the value that
// decides what the plugin may do, so the value now lives outside the plugin
// directory.
export function migratePermissions(bundleDir: string, pluginName: string): string[] {
  const pluginsDir = path.dirname(bundleDir);
  const storedPermissions = readPluginPermissions(pluginsDir, pluginName);
  if (storedPermissions !== null) {
    return storedPermissions;
  }

  // The permissions in config.json were set through the web UI before the
  // runner-owned file existed, so they are the user's choice and are kept.
  // Anything else, including a malformed value, falls back to ["*"], which
  // is what a plugin without a permissions key always had.
  const configPath = path.join(bundleDir, "config.json");
  const configObject = readPluginConfig(configPath);
  const configPermissions = configObject?.["permissions"];
  const permissions = isValidPermissions(configPermissions) ? configPermissions : ["*"];

  writePluginPermissions(pluginsDir, pluginName, permissions);

  // config.json must never hold permissions after this point, so that no
  // reader is ever tempted to trust it again. The file is rewritten through
  // the no-follow helper, because the plugin user owns the directory.
  if (configObject !== null && "permissions" in configObject) {
    delete configObject["permissions"];

    // The plugin user may not exist yet during early startup; log and continue.
    let owner: { uid: number; gid: number } | undefined;
    try {
      owner = getPluginUserIds(pluginName);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[stavrobot-plugin-runner] Could not chown config.json for "${pluginName}" during permissions migration: ${message}`
      );
    }
    writePluginConfig(configPath, JSON.stringify(configObject, null, 2), owner);
  }

  console.log(
    `[stavrobot-plugin-runner] Migrated permissions for plugin "${pluginName}" to ${pluginPermissionsPath(pluginsDir, pluginName)}`
  );
  return permissions;
}

export function loadBundles(pluginsDir: string = PLUGINS_DIR): void {
  let topLevelEntries: string[];
  try {
    topLevelEntries = fs.readdirSync(pluginsDir);
  } catch {
    console.warn("[stavrobot-plugin-runner] Plugins directory not found; no bundles loaded");
    bundles = [];
    return;
  }

  const loadedBundles: LoadedBundle[] = [];

  for (const bundleDirName of topLevelEntries) {
    // Dot-prefixed entries (.git-installed, .git-installed-tmp, .tmp-install-*)
    // are bookkeeping, not plugins; skip them so they are not reported as
    // bundles with a missing manifest.
    if (bundleDirName.startsWith(".")) {
      continue;
    }

    const bundleDir = path.join(pluginsDir, bundleDirName);
    const stat = fs.statSync(bundleDir);
    if (!stat.isDirectory()) {
      continue;
    }

    const bundleManifestPath = path.join(bundleDir, "manifest.json");
    const rawBundleManifest = readJsonFile(bundleManifestPath);

    if (!isBundleManifest(rawBundleManifest)) {
      console.warn(`[stavrobot-plugin-runner] Skipping ${bundleDirName}: missing or invalid bundle manifest.json`);
      continue;
    }

    const bundleName = rawBundleManifest.name;

    if (bundleName !== bundleDirName) {
      console.warn(
        `[stavrobot-plugin-runner] Skipping "${bundleDirName}": manifest name "${bundleName}" does not match directory name`
      );
      continue;
    }

    if (rawBundleManifest.type === "mcp") {
      // MCP bundles get their tools from the live server, never from the
      // filesystem, and listing bundles must not open a connection.
      const permissions = migratePermissions(bundleDir, bundleName);
      const cachedTools: LoadedTool[] = getCachedTools(bundleName).map((toolManifest) => ({
        toolDir: bundleDir,
        manifest: toolManifest,
      }));

      loadedBundles.push({
        bundleDir,
        manifest: rawBundleManifest,
        type: "mcp",
        tools: cachedTools,
        permissions,
      });
      console.log(
        `[stavrobot-plugin-runner] Loaded MCP bundle "${bundleName}" with ${cachedTools.length} cached tool(s)`
      );
      continue;
    }

    // Scan tool subdirectories within this bundle.
    let toolDirEntries: string[];
    try {
      toolDirEntries = fs.readdirSync(bundleDir);
    } catch {
      console.warn(`[stavrobot-plugin-runner] Cannot read bundle directory ${bundleDirName}`);
      continue;
    }

    const tools: LoadedTool[] = [];
    for (const toolDirName of toolDirEntries) {
      const toolDir = path.join(bundleDir, toolDirName);
      const toolStat = fs.statSync(toolDir);
      if (!toolStat.isDirectory()) {
        continue;
      }

      const toolManifestPath = path.join(toolDir, "manifest.json");
      const rawToolManifest = readJsonFile(toolManifestPath);

      if (!isToolManifest(rawToolManifest)) {
        // Only warn if the manifest looks like a tool (has name and entrypoint),
        // so we don't spam warnings for non-tool subdirectories like node_modules.
        if (
          typeof rawToolManifest === "object" &&
          rawToolManifest !== null &&
          typeof (rawToolManifest as Record<string, unknown>)["name"] === "string" &&
          typeof (rawToolManifest as Record<string, unknown>)["entrypoint"] === "string"
        ) {
          console.warn(
            `[stavrobot-plugin-runner] Skipping tool "${(rawToolManifest as Record<string, unknown>)["name"] as string}" in bundle "${bundleName}": manifest.json failed validation (missing or invalid "parameters")`
          );
        }
        continue;
      }

      if (rawToolManifest.name !== toolDirName) {
        // Skip silently — consistent with skipping non-tool subdirectories.
        continue;
      }

      tools.push({ toolDir, manifest: rawToolManifest });
    }

    const permissions = migratePermissions(bundleDir, bundleName);

    loadedBundles.push({ bundleDir, manifest: rawBundleManifest, type: "script", tools, permissions });
    console.log(
      `[stavrobot-plugin-runner] Loaded bundle "${bundleName}" with ${tools.length} tool(s)`
    );
  }

  bundles = loadedBundles;
}

export function getBundles(): LoadedBundle[] {
  return bundles;
}

export function findBundle(bundleName: string): LoadedBundle | null {
  return bundles.find((bundle) => bundle.manifest.name === bundleName) ?? null;
}

export function findTool(bundle: LoadedBundle, toolName: string): LoadedTool | null {
  return bundle.tools.find((tool) => tool.manifest.name === toolName) ?? null;
}
