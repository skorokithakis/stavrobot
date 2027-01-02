import { complete } from "@earendil-works/pi-ai/compat";
import type { Api, AssistantMessage, Context, JsonValue, Model, TextContent } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import type { Config } from "./config.js";
import { getApiKey } from "./auth.js";
import { log } from "./log.js";
import {
  compileSchemaInWorker,
  createAbortError,
  formatValidationErrors,
  validateOutputInWorker,
} from "./schema-validation.js";

const DEFAULT_CONTEXT_WINDOW = 200000;
const DEFAULT_MAX_TOKENS = 8192;

export interface StatelessPromptOptions {
  prompt: string;
  system?: string;
  model?: string;
  schema?: unknown;
  signal?: AbortSignal;
}

export interface ResolveConfiguredModelOptions {
  modelOverride?: string;
  allowFallback?: boolean;
}

function buildCustomModel(config: Config, modelId: string): Model<Api> {
  return {
    id: modelId,
    name: modelId,
    api: config.api as Api,
    provider: config.provider,
    baseUrl: config.baseUrl as string,
    reasoning: config.reasoning ?? false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: config.contextWindow as number,
    maxTokens: config.maxTokens as number,
  };
}

function buildFallbackModel(config: Config): Model<Api> {
  return {
    id: config.model,
    name: config.model,
    api: "anthropic-messages" as Api,
    provider: config.provider,
    baseUrl: "https://api.anthropic.com",
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
  };
}

function isExactBuiltinModel(model: unknown, provider: string, modelId: string): model is Model<Api> {
  return typeof model === "object" && model !== null &&
    Object.hasOwn(model, "id") && (model as { id: unknown }).id === modelId &&
    Object.hasOwn(model, "provider") && (model as { provider: unknown }).provider === provider;
}

export function resolveConfiguredModel(config: Config, options: ResolveConfiguredModelOptions = {}): Model<Api> {
  const modelId = options.modelOverride ?? config.model;
  if (config.baseUrl !== undefined) {
    return buildCustomModel(config, modelId);
  }
  const knownModel = getBuiltinModel(config.provider as any, modelId as any) as unknown;
  if (isExactBuiltinModel(knownModel, config.provider, modelId)) {
    return knownModel;
  }
  if (options.allowFallback === false || options.modelOverride !== undefined) {
    throw new Error(`Unknown model "${modelId}" for provider "${config.provider}".`);
  }
  log.warn(`[stavrobot] Model "${config.model}" not found in provider "${config.provider}" model registry, using fallback (contextWindow=${DEFAULT_CONTEXT_WINDOW}, maxTokens=${DEFAULT_MAX_TOKENS}).`);
  return buildFallbackModel(config);
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function buildSchemaInstruction(schema: unknown): string {
  return `Respond with only a JSON value that matches this JSON Schema, and nothing else:\n${JSON.stringify(schema)}`;
}

export async function runStatelessPrompt(config: Config, options: StatelessPromptOptions): Promise<JsonValue> {
  if (typeof options.prompt !== "string" || options.prompt.trim() === "") {
    throw new Error("prompt must be a non-empty string.");
  }
  if (options.system !== undefined && typeof options.system !== "string") {
    throw new Error("system must be a string when present.");
  }
  if (options.model !== undefined && (typeof options.model !== "string" || options.model.trim() === "")) {
    throw new Error("model must be a non-empty string when present.");
  }

  const hasSchema = options.schema !== undefined;
  if (hasSchema) {
    await compileSchemaInWorker(options.schema, options.signal);
  }
  const model = resolveConfiguredModel(config, { modelOverride: options.model, allowFallback: false });

  if (isAborted(options.signal)) {
    throw createAbortError();
  }

  const systemParts: string[] = [];
  if (options.system !== undefined && options.system.length > 0) {
    systemParts.push(options.system);
  }
  if (hasSchema) {
    systemParts.push(buildSchemaInstruction(options.schema));
  }
  const context: Context = {
    messages: [
      {
        role: "user",
        content: options.prompt,
        timestamp: Date.now(),
      },
    ],
  };
  if (systemParts.length > 0) {
    context.systemPrompt = systemParts.join("\n\n");
  }

  let apiKey: string;
  try {
    apiKey = await getApiKey(config, undefined, {
      signal: options.signal,
      retry: false,
      logSensitive: false,
    });
  } catch {
    if (isAborted(options.signal)) {
      throw createAbortError();
    }
    log.warn(`[stavrobot] Stateless prompt authentication failed: provider=${config.provider} model=${model.id}`);
    throw new Error("Model authentication failed.");
  }
  if (isAborted(options.signal)) {
    throw createAbortError();
  }
  log.info(`[stavrobot] Stateless prompt: provider=${config.provider} model=${model.id} schema=${hasSchema}`);

  let response: AssistantMessage;
  try {
    response = await complete(model, context, {
      apiKey,
      signal: options.signal,
      maxRetries: 0,
    });
  } catch (error) {
    if (isAborted(options.signal) || (error instanceof Error && error.name === "AbortError")) {
      throw createAbortError();
    }
    log.warn(`[stavrobot] Stateless prompt failed: provider=${config.provider} model=${model.id}`);
    throw new Error("Model request failed.");
  }

  if (isAborted(options.signal) || response.stopReason === "aborted") {
    throw createAbortError();
  }
  if (response.stopReason === "error") {
    log.warn(`[stavrobot] Stateless prompt failed: provider=${config.provider} model=${model.id}`);
    throw new Error("Model request failed.");
  }
  if (response.stopReason !== "stop") {
    throw new Error(`Model response was incomplete (stop reason: ${response.stopReason}).`);
  }
  if (response.content.some((block) => block.type === "toolCall")) {
    throw new Error("Model response contained unexpected tool calls.");
  }

  const text = response.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("");

  if (text.trim() === "") {
    throw new Error("Model returned an empty response.");
  }

  let result: JsonValue;
  if (!hasSchema) {
    result = text;
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new Error("Model response is not valid JSON.");
    }

    const errors = await validateOutputInWorker(options.schema, parsed, options.signal);
    if (errors !== null) {
      throw new Error(`Model response did not match the schema: ${formatValidationErrors(errors)}`);
    }
    result = parsed as JsonValue;
  }

  log.info(`[stavrobot] Stateless prompt completed: provider=${config.provider} model=${model.id} input=${response.usage.input} output=${response.usage.output} stopReason=${response.stopReason}`);
  return result;
}
