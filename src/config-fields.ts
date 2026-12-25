import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";

// The one description of the settings the config form knows. The form page and
// the save endpoint are both driven by it, so a new setting in config.toml needs
// an entry here (config-fields.test.ts fails while config.example.toml has one
// that is missing). Defaults named in hints are the ones the code applies.

export type ConfigFieldType = "text" | "secret" | "number" | "boolean" | "select" | "multiline" | "tokenMap";

export interface ConfigField {
  path: string;
  label: string;
  hint: string;
  type: ConfigFieldType;
  // Within an optional section, required means required while the section is on.
  required: boolean;
  options?: readonly string[];
  // What an optional select does when the key is absent.
  defaultValue?: string;
  suggestions?: readonly string[];
}

export interface ConfigSection {
  title: string;
  description: string;
  // Set for a TOML table that can be switched on and off as a whole.
  table?: string;
  fields: readonly ConfigField[];
}

export const CONFIG_SECTIONS: readonly ConfigSection[] = [
  {
    title: "Model",
    description: "The model that answers you.",
    fields: [
      { path: "provider", label: "Provider", type: "text", required: true, hint: "For example anthropic, openai or openrouter.", suggestions: getBuiltinProviders() },
      { path: "model", label: "Model", type: "text", required: true, hint: "The model ID, as the provider names it." },
      { path: "thinkingLevel", label: "Thinking level", type: "select", required: false, options: ["off", "minimal", "low", "medium", "high", "xhigh", "max"], defaultValue: "high", hint: "How much the model thinks before it answers." },
      { path: "cacheRetention", label: "Prompt cache retention", type: "select", required: false, options: ["short", "long"], defaultValue: "short", hint: "Long costs more to write. It pays off when messages are often 5 to 60 minutes apart." },
      { path: "contextTokensK", label: "Context size (thousands of tokens)", type: "number", required: false, hint: "Defaults to 50, capped at the model's context window. Lower costs less, higher keeps more history." },
    ],
  },
  {
    title: "Model sign-in",
    description: "Set exactly one of the two.",
    fields: [
      { path: "apiKey", label: "API key", type: "secret", required: false, hint: "A static API key for the provider." },
      { path: "authFile", label: "Auth file", type: "text", required: false, hint: "Path to auth.json with subscription credentials, for example /app/data/auth.json." },
    ],
  },
  {
    title: "Custom endpoint",
    description: "Only for a local model server or a proxy. With a base URL, set an API key and no auth file.",
    fields: [
      { path: "baseUrl", label: "Base URL", type: "text", required: false, hint: "For example http://localhost:11434/v1." },
      { path: "api", label: "API format", type: "select", required: false, options: ["openai-completions", "anthropic-messages"], defaultValue: "openai-completions", hint: "Used only with a base URL." },
      { path: "contextWindow", label: "Context window", type: "number", required: false, hint: "In tokens. Required with a base URL." },
      { path: "maxTokens", label: "Maximum output tokens", type: "number", required: false, hint: "Required with a base URL." },
      { path: "reasoning", label: "Model supports thinking", type: "boolean", required: false, hint: "Off by default. Used only with a base URL." },
    ],
  },
  {
    title: "General",
    description: "How the bot is reached and how it behaves.",
    fields: [
      { path: "publicHostname", label: "Public URL", type: "text", required: true, hint: "Where this server is reachable, with https:// and no trailing slash." },
      { path: "password", label: "Web password", type: "secret", required: true, hint: "The password for this web interface." },
      { path: "customPrompt", label: "Custom instructions", type: "multiline", required: false, hint: "Added to the base system prompt." },
    ],
  },
  {
    title: "Owner",
    description: "You. The identities are the ones you message the bot from, not the bot's own.",
    fields: [
      { path: "owner.name", label: "Name", type: "text", required: true, hint: "What the bot calls you." },
      { path: "owner.signal", label: "Signal", type: "text", required: false, hint: "Phone number, or UUID if phone number privacy is on." },
      { path: "owner.telegram", label: "Telegram", type: "text", required: false, hint: "Your chat ID." },
      { path: "owner.whatsapp", label: "WhatsApp", type: "text", required: false, hint: "Phone number." },
      { path: "owner.email", label: "Email", type: "text", required: false, hint: "An address, or a pattern such as *@example.com." },
    ],
  },
  {
    title: "Signal",
    table: "signal",
    description: "Lets the bot send and receive Signal messages.",
    fields: [
      { path: "signal.account", label: "Bot phone number", type: "text", required: true, hint: "Registered with signal-cli. Must differ from your own number." },
    ],
  },
  {
    title: "Telegram",
    table: "telegram",
    description: "Lets the bot send and receive Telegram messages.",
    fields: [
      { path: "telegram.botToken", label: "Bot token", type: "secret", required: true, hint: "From @BotFather." },
    ],
  },
  {
    title: "WhatsApp",
    table: "whatsapp",
    description: "Links through a QR code under Settings. Uses an unofficial library, so the account can be banned.",
    fields: [],
  },
  {
    title: "Email",
    table: "email",
    description: "Inbound mail through a Cloudflare Email Worker, outbound through SMTP. Outbound mail needs the SMTP host, user, password and from address; the port defaults to 587. Leave the SMTP fields and from address empty for inbound only.",
    fields: [
      { path: "email.webhookSecret", label: "Webhook secret", type: "secret", required: true, hint: "A random string, the same as WEBHOOK_SECRET on the worker." },
      { path: "email.smtpHost", label: "SMTP host", type: "text", required: false, hint: "For example smtp.example.com." },
      { path: "email.smtpPort", label: "SMTP port", type: "number", required: false, hint: "Usually 587." },
      { path: "email.smtpUser", label: "SMTP user", type: "text", required: false, hint: "The SMTP login." },
      { path: "email.smtpPassword", label: "SMTP password", type: "secret", required: false, hint: "The SMTP password." },
      { path: "email.fromAddress", label: "From address", type: "text", required: false, hint: "The sender of outbound mail." },
    ],
  },
  {
    title: "Coder",
    table: "coder",
    description: "The coding agent. Also needs the coder Docker Compose profile. Leave the credentials empty to use the subscription login.",
    fields: [
      { path: "coder.model", label: "Model", type: "select", required: true, options: ["sonnet", "opus", "haiku"], hint: "A Claude Code model alias." },
      { path: "coder.apiKey", label: "API key", type: "secret", required: false, hint: "Set together with the base URL." },
      { path: "coder.baseUrl", label: "Base URL", type: "text", required: false, hint: "An Anthropic-compatible endpoint. Set together with the API key." },
      { path: "coder.oauthToken", label: "OAuth token", type: "secret", required: false, hint: "From claude setup-token. Not together with an API key." },
    ],
  },
  {
    title: "Embeddings",
    table: "embeddings",
    description: "Semantic search through OpenAI. Adds about 300 ms to each search.",
    fields: [
      { path: "embeddings.apiKey", label: "OpenAI API key", type: "secret", required: true, hint: "Used only for embeddings." },
    ],
  },
  {
    title: "OpenAI-compatible API",
    table: "openaiApi",
    description: "Lets OpenAI clients talk to the bot at /v1/chat/completions.",
    fields: [
      { path: "openaiApi.tokens", label: "Devices", type: "tokenMap", required: true, hint: "Each device needs its own token, for example from openssl rand -hex 32." },
    ],
  },
];
