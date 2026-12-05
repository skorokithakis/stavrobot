import fs from "fs";
import TOML from "@iarna/toml";
import type { ChannelName } from "./channels.js";
import { log } from "./log.js";

const SYSTEM_PROMPT_PATH = "prompts/system-prompt.txt";
const COMPACTION_PROMPT_PATH = "prompts/compaction-prompt.txt";
const COMPACTION_BULLET_PROMPT_PATH = "prompts/compaction-bullet-prompt.txt";
const AGENT_PROMPT_PATH = "prompts/agent-prompt.txt";

export function getConfigPath(): string {
  return process.env.CONFIG_PATH || "config.toml";
}

export interface PostgresConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

export interface CoderConfig {
  model: string;
  apiKey?: string;
  baseUrl?: string;
  oauthToken?: string;
}

export interface SignalConfig {
  account: string;
  allowedNumbers?: string[];
}

export interface TelegramConfig {
  botToken: string;
  allowedChatIds?: number[];
}

export interface WhatsappConfig {}

export interface EmbeddingsConfig {
  apiKey: string;
}

export interface EmailConfig {
  smtpHost?: string;
  smtpPort?: number;
  smtpUser?: string;
  smtpPassword?: string;
  fromAddress?: string;
  webhookSecret: string;
}

export interface OpenaiApiConfig {
  token: string;
}

// The per-channel identity fields are typed from the channel table, so a channel
// added there can be given an owner identity here without editing this file.
export type OwnerConfig = {
  name: string;
} & Partial<Record<ChannelName, string>>;

export interface Config {
  provider: string;
  model: string;
  apiKey?: string;
  authFile?: string;
  baseUrl?: string;
  contextWindow?: number;
  maxTokens?: number;
  api?: string;
  reasoning?: boolean;
  publicHostname: string;
  password?: string;
  baseSystemPrompt: string;
  compactionPrompt: string;
  compactionBulletPrompt: string;
  baseAgentPrompt: string;
  customPrompt?: string;
  contextTokensK?: number;
  thinkingLevel?: string;
  cacheRetention?: "short" | "long";
  coder?: CoderConfig;
  embeddings?: EmbeddingsConfig;
  signal?: SignalConfig;
  telegram?: TelegramConfig;
  whatsapp?: WhatsappConfig;
  email?: EmailConfig;
  openaiApi?: OpenaiApiConfig;
  owner: OwnerConfig;
}

export function parseConfig(content: string): Config {
  const config = TOML.parse(content) as unknown as Config;

  if (config.apiKey === undefined && config.authFile === undefined) {
    throw new Error("Config must specify either apiKey or authFile.");
  }
  if (config.apiKey !== undefined && config.authFile !== undefined) {
    throw new Error("Config must specify either apiKey or authFile, not both.");
  }

  if (config.baseUrl !== undefined) {
    if (config.authFile !== undefined) {
      throw new Error("Config must not specify both baseUrl and authFile.");
    }
    if (config.contextWindow === undefined) {
      throw new Error("Config must specify contextWindow when baseUrl is set.");
    }
    if (config.maxTokens === undefined) {
      throw new Error("Config must specify maxTokens when baseUrl is set.");
    }
    if (config.api === undefined) {
      config.api = "openai-completions";
    }
    const supportedApis = ["openai-completions", "anthropic-messages"];
    if (!supportedApis.includes(config.api)) {
      throw new Error(
        `Config api must be one of: ${supportedApis.join(", ")}. Got: "${config.api}".`,
      );
    }
    if (config.reasoning !== undefined && typeof config.reasoning !== "boolean") {
      throw new Error("Config reasoning must be a boolean when baseUrl is set.");
    }
    config.reasoning = config.reasoning ?? false;
  }

  if (config.publicHostname === undefined) {
    throw new Error("Config must specify publicHostname.");
  }
  if (config.publicHostname.trim() === "") {
    throw new Error("Config publicHostname must not be empty.");
  }
  if (!config.publicHostname.startsWith("http://") && !config.publicHostname.startsWith("https://")) {
    throw new Error("Config publicHostname must start with http:// or https://.");
  }
  if (config.publicHostname.endsWith("/")) {
    throw new Error("Config publicHostname must not end with a trailing slash.");
  }

  if (config.owner === undefined) {
    throw new Error("Config must specify an [owner] section.");
  }
  if (typeof config.owner.name !== "string" || config.owner.name.trim() === "") {
    throw new Error("Config [owner] section must specify a non-empty name.");
  }

  if (typeof config.password !== "string" || config.password.trim() === "") {
    throw new Error("Config must specify a password.");
  }

  // The error deliberately does not include the value, because a token that is
  // not a string (or an empty one) would otherwise end up in logs.
  if (config.openaiApi !== undefined && (typeof config.openaiApi.token !== "string" || config.openaiApi.token.trim() === "")) {
    throw new Error("Config [openaiApi] section must specify a non-empty token.");
  }

  if (config.cacheRetention !== undefined && config.cacheRetention !== "short" && config.cacheRetention !== "long") {
    throw new Error(`Config cacheRetention must be one of: short, long. Got: "${String(config.cacheRetention)}".`);
  }
  config.cacheRetention = config.cacheRetention ?? "short";

  return config;
}

export function loadConfig(): Config {
  const configPath = getConfigPath();
  const configContent = fs.readFileSync(configPath, "utf-8");
  const config = parseConfig(configContent);

  log.info(`[stavrobot] Loading base system prompt from ${SYSTEM_PROMPT_PATH}`);
  config.baseSystemPrompt = fs.readFileSync(SYSTEM_PROMPT_PATH, "utf-8").trimEnd();

  log.info(`[stavrobot] Loading compaction prompt from ${COMPACTION_PROMPT_PATH}`);
  config.compactionPrompt = fs.readFileSync(COMPACTION_PROMPT_PATH, "utf-8").trimEnd();

  log.info(`[stavrobot] Loading compaction bullet prompt from ${COMPACTION_BULLET_PROMPT_PATH}`);
  config.compactionBulletPrompt = fs.readFileSync(COMPACTION_BULLET_PROMPT_PATH, "utf-8").trimEnd();

  log.info(`[stavrobot] Loading agent prompt from ${AGENT_PROMPT_PATH}`);
  config.baseAgentPrompt = fs.readFileSync(AGENT_PROMPT_PATH, "utf-8").trimEnd();

  return config;
}

export function loadPostgresConfig(): PostgresConfig {
  return {
    host: process.env.PGHOST ?? "postgres",
    port: process.env.PGPORT !== undefined ? parseInt(process.env.PGPORT, 10) : 5432,
    user: process.env.PGUSER ?? "stavrobot",
    password: process.env.PGPASSWORD ?? "stavrobot",
    database: process.env.PGDATABASE ?? "stavrobot",
  };
}
