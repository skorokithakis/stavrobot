import { patch, parse } from "@decimalturn/toml-patch";
import fs from "fs";
import http from "http";
import { CONFIG_SECTIONS, type ConfigField, type ConfigSection } from "./config-fields.js";
import type { CoderConfig } from "./config.js";
import { getConfigPath, parseConfig } from "./config.js";
import { log } from "./log.js";

async function readRequestBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function handleGetConfigRequest(response: http.ServerResponse): void {
  try {
    const configPath = getConfigPath();
    const content = fs.readFileSync(configPath, "utf-8");
    log.debug("[stavrobot] handleGetConfigRequest: returning config content");
    response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(JSON.stringify({ content }));
  } catch (error: unknown) {
    log.error("[stavrobot] handleGetConfigRequest: unable to read config", getErrorMessage(error));
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Unable to read config." }));
  }
}

// Mirrors the refusals of load_coder_settings in coder/server.py, including its treatment
// of an empty credential as unset. It is not part of parseConfig because that
// also runs at startup, where it would stop an app that starts today with a
// broken [coder] section. The coder reports such a section on each task instead.
// The errors never include values, which are secrets.
function validateCoderSection(coder: CoderConfig): void {
  if (coder.model === undefined) {
    throw new Error("Config [coder] section must specify model.");
  }
  for (const key of ["model", "apiKey", "baseUrl", "oauthToken"] as const) {
    const value: unknown = coder[key];
    if (value !== undefined && typeof value !== "string") {
      throw new Error(`Config [coder] ${key} must be a string.`);
    }
  }
  if (Boolean(coder.apiKey) !== Boolean(coder.baseUrl)) {
    throw new Error("Config [coder] must set both apiKey and baseUrl, or neither.");
  }
  if (coder.oauthToken && coder.apiKey) {
    throw new Error("Config [coder] must set either oauthToken or apiKey/baseUrl, not both.");
  }
}

function sendJson(response: http.ServerResponse, status: number, body: unknown): void {
  // Serialized first, so that a value JSON cannot hold leaves the headers unsent
  // for the caller's error response.
  const json = JSON.stringify(body);
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(json);
}

async function readJsonObject(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<Record<string, unknown> | null> {
  const body = await readRequestBody(request);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    sendJson(response, 400, { error: "Invalid JSON" });
    return null;
  }
  if (!isObject(parsed)) {
    sendJson(response, 400, { error: "Request body must be a JSON object" });
    return null;
  }
  return parsed;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Every save from the browser goes through here, whichever editor made it.
function saveConfig(
  response: http.ServerResponse,
  content: string,
  describeRefusal: (error: unknown) => string,
): void {
  try {
    const { coder } = parseConfig(content);
    if (coder !== undefined) {
      validateCoderSection(coder);
    }
  } catch (error: unknown) {
    sendJson(response, 400, { error: describeRefusal(error) });
    return;
  }

  try {
    const configPath = getConfigPath();
    fs.copyFileSync(configPath, `${configPath}.bak`);
    fs.writeFileSync(configPath, content, "utf-8");
  } catch (error: unknown) {
    log.error("[stavrobot] saveConfig: unable to save config", getErrorMessage(error));
    sendJson(response, 500, { error: "Unable to save config." });
    return;
  }

  log.info("[stavrobot] saveConfig: config saved, restarting application");
  sendJson(response, 200, {});
  setTimeout((): void => {
    process.exit(0);
  }, 500);
}

export async function handlePutConfigRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const body = await readJsonObject(request, response);
  if (body === null) {
    return;
  }
  const content = body.content;
  if (typeof content !== "string") {
    sendJson(response, 400, { error: "'content' must be a string" });
    return;
  }
  saveConfig(response, content, getErrorMessage);
}

// A refusal whose message is safe to show and log: it names settings, never
// their values.
class ConfigChangeError extends Error {}

// TOML parse errors quote the offending lines, which can hold secrets, so only
// the line number is taken from them.
function parseCurrentConfig(content: string): Record<string, unknown> {
  try {
    return parse(content) as Record<string, unknown>;
  } catch (error: unknown) {
    const { line } = error as { line?: number };
    const location = line === undefined ? "" : ` (line ${line})`;
    throw new ConfigChangeError(`config.toml is not valid TOML${location}. Fix it with Edit as text.`);
  }
}

const FIELDS_BY_PATH = new Map<string, { field: ConfigField; section: ConfigSection }>(
  CONFIG_SECTIONS.flatMap((section) => section.fields.map((field) => [field.path, { field, section }] as const)),
);

const OPTIONAL_TABLES: readonly string[] = CONFIG_SECTIONS.flatMap((section) => section.table ?? []);

function getValue(config: Record<string, unknown>, fieldPath: string): unknown {
  let value: unknown = config;
  for (const key of fieldPath.split(".")) {
    if (!isObject(value)) {
      return undefined;
    }
    value = value[key];
  }
  return value;
}

function checkValue(field: ConfigField, value: unknown): void {
  if (value === null) {
    if (field.required) {
      throw new ConfigChangeError(`${field.path} is required and cannot be removed.`);
    }
    return;
  }
  switch (field.type) {
    case "text":
    case "secret":
    case "multiline":
      if (typeof value !== "string") {
        throw new ConfigChangeError(`${field.path} must be a string.`);
      }
      if (field.required && value.trim() === "") {
        throw new ConfigChangeError(`${field.path} must not be empty.`);
      }
      return;
    case "number":
      if (!Number.isFinite(value)) {
        throw new ConfigChangeError(`${field.path} must be a number.`);
      }
      return;
    case "boolean":
      if (typeof value !== "boolean") {
        throw new ConfigChangeError(`${field.path} must be true or false.`);
      }
      return;
    case "select":
      if (typeof value !== "string" || !field.options?.includes(value)) {
        throw new ConfigChangeError(`${field.path} must be one of: ${field.options?.join(", ")}.`);
      }
      return;
    case "tokenMap":
      if (!isObject(value) || !Object.values(value).every((token) => typeof token === "string")) {
        throw new ConfigChangeError(`${field.path} must map device names to tokens.`);
      }
      return;
  }
}

// Applies the form's changes to the file's text, so that comments and settings
// the form does not know stay as the owner wrote them.
function applyConfigChanges(
  content: string,
  changes: Record<string, unknown>,
  sections: Record<string, unknown>,
): string {
  const config = parseCurrentConfig(content);

  for (const [table, isOn] of Object.entries(sections)) {
    if (!OPTIONAL_TABLES.includes(table)) {
      throw new ConfigChangeError(`Unknown section: ${table}.`);
    }
    if (typeof isOn !== "boolean") {
      throw new ConfigChangeError(`Section ${table} must be true or false.`);
    }
    if (!isOn) {
      delete config[table];
    } else if (config[table] === undefined) {
      config[table] = {};
      // parseConfig does not check every section, so a section cannot be
      // switched on half-filled here.
      for (const { field, section } of FIELDS_BY_PATH.values()) {
        if (section.table === table && field.required && !Object.hasOwn(changes, field.path)) {
          throw new ConfigChangeError(`${field.path} is required.`);
        }
      }
    }
  }

  for (const [fieldPath, value] of Object.entries(changes)) {
    const known = FIELDS_BY_PATH.get(fieldPath);
    if (known === undefined) {
      throw new ConfigChangeError(`Unknown setting: ${fieldPath}.`);
    }
    const { table } = known.section;
    if (table !== undefined && config[table] === undefined) {
      throw new ConfigChangeError(`${fieldPath} belongs to a section that is switched off.`);
    }
    checkValue(known.field, value);

    const keys = fieldPath.split(".");
    const key = keys.pop()!;
    let parent = config;
    for (const parentKey of keys) {
      parent[parentKey] ??= {};
      parent = parent[parentKey] as Record<string, unknown>;
    }
    if (value === null) {
      delete parent[key];
    } else {
      parent[key] = value;
    }
  }

  // inlineTableStart makes a new [openaiApi.tokens] a table, as in
  // config.example.toml, and not an inline table.
  return patch(content, config, { inlineTableStart: 2 });
}

export function handleGetConfigFormRequest(response: http.ServerResponse): void {
  try {
    const config = parseCurrentConfig(fs.readFileSync(getConfigPath(), "utf-8"));
    const values: Record<string, unknown> = {};
    for (const fieldPath of FIELDS_BY_PATH.keys()) {
      const value = getValue(config, fieldPath);
      if (value !== undefined) {
        values[fieldPath] = value;
      }
    }
    const sections = OPTIONAL_TABLES.filter((table) => config[table] !== undefined);
    log.debug("[stavrobot] handleGetConfigFormRequest: returning", Object.keys(values).length, "settings");
    sendJson(response, 200, { values, sections });
  } catch (error: unknown) {
    const message = error instanceof ConfigChangeError ? error.message : "Unable to read config.";
    log.error("[stavrobot] handleGetConfigFormRequest:", message);
    sendJson(response, 500, { error: message });
  }
}

// parseConfig's own messages hold no secrets, but the TOML errors it can let
// through quote the file.
function describeFormRefusal(error: unknown): string {
  if (isObject(error) && error.fromTOML === true) {
    return "The result would not be valid TOML. Fix config.toml with Edit as text.";
  }
  return getErrorMessage(error);
}

export async function handlePutConfigFormRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const body = await readJsonObject(request, response);
  if (body === null) {
    return;
  }
  const { changes, sections } = body;
  if (!isObject(changes) || !isObject(sections)) {
    sendJson(response, 400, { error: "'changes' and 'sections' must be objects" });
    return;
  }

  let content: string;
  try {
    content = applyConfigChanges(fs.readFileSync(getConfigPath(), "utf-8"), changes, sections);
  } catch (error: unknown) {
    if (error instanceof ConfigChangeError) {
      sendJson(response, 400, { error: error.message });
      return;
    }
    // The message is not logged, because a TOML library error can quote values.
    log.error("[stavrobot] handlePutConfigFormRequest: unable to apply changes:", error instanceof Error ? error.name : typeof error);
    sendJson(response, 500, { error: "Unable to apply the changes." });
    return;
  }
  saveConfig(response, content, describeFormRefusal);
}
