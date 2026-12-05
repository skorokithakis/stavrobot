import fs from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { Type } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Config } from "./config.js";
import { CHANNEL_BEHAVIOUR } from "./channels.js";
import { isInAllowlist } from "./allowlist.js";
import { resolveRecipient, resolveInterlocutorByName, getMainAgentId } from "./database.js";
import { convertMarkdownToTelegramHtml } from "./telegram.js";
import { sendSignalMessage } from "./signal.js";
import { sendTelegramMessage } from "./telegram-api.js";
import { internalFetch } from "./internal-fetch.js";
import { getWhatsappSocket, e164ToJid, sendWhatsappTextMessage } from "./whatsapp-api.js";
import { sendEmail } from "./email-api.js";
import { getOwnBotHost, sendBotMessage } from "./bot.js";
import { TEMP_ATTACHMENTS_DIR } from "./temp-dir.js";
import { log } from "./log.js";
import { toolError, toolSuccess } from "./tool-result.js";
import { currentAgentId } from "./agent-context.js";

function signalRateLimitMessage(publicHostname: string): string {
  return `Message could not be sent because Signal is rate-limiting this account. Direct the user to ${publicHostname}/signal/captcha to solve the captcha. Do not attempt to resolve this yourself.`;
}

// Resolves a recipient input through the full chain: display name → identifier,
// disabled check, name-without-identity check, and raw-ID soft gate.
// Returns { recipient } on success, or a toolError result on failure.
// The caller is responsible for any service-specific normalization (e.g. email lowercasing)
// after this function returns.
//
// serviceKey is the DB service name (e.g. "signal"). serviceLabel is the human-readable
// name used in error messages (e.g. "Signal"). rawIdLabel is the identifier type used in
// the "unknown recipient" error (e.g. "phone number").
//
// normalizeRawInput, if provided, is applied to recipientInput only for the raw-ID identity
// query (the fallback path). The display-name lookup always uses the original input. Email
// passes (s) => s.toLowerCase() here because email identities are stored lowercased.
async function resolveOutboundRecipient(
  pool: pg.Pool,
  recipientInput: string,
  serviceKey: string,
  serviceLabel: string,
  rawIdLabel: string,
  toolName: string,
  normalizeRawInput?: (input: string) => string,
): Promise<{ recipient: string } | AgentToolResult<{ message: string }>> {
  const resolved = await resolveRecipient(pool, recipientInput, serviceKey);
  if (resolved !== null && !("disabled" in resolved)) {
    return { recipient: resolved.identifier };
  }
  if (resolved !== null && "disabled" in resolved) {
    const errorMessage = `Error: Interlocutor "${resolved.displayName}" is disabled.`;
    log.warn(`[stavrobot] ${toolName} rejected:`, errorMessage);
    return toolError(errorMessage);
  }

  // If the input matches an interlocutor by name but they have no identity for this service,
  // give a specific error rather than falling through to the raw-ID path.
  const interlocutor = await resolveInterlocutorByName(pool, recipientInput);
  if (interlocutor !== null) {
    const errorMessage = `Error: interlocutor '${recipientInput}' has no ${serviceLabel} identity. Use manage_interlocutors to add one.`;
    log.warn(`[stavrobot] ${toolName} rejected:`, errorMessage);
    return toolError(errorMessage);
  }

  // Soft gate: raw ID must exist in interlocutor_identities for an enabled interlocutor.
  const rawId = normalizeRawInput !== undefined ? normalizeRawInput(recipientInput) : recipientInput;
  const identityCheck = await pool.query<{ identifier: string }>(
    "SELECT ii.identifier FROM interlocutor_identities ii JOIN interlocutors i ON i.id = ii.interlocutor_id WHERE ii.service = $2 AND ii.identifier = $1 AND i.enabled = true",
    [rawId, serviceKey],
  );
  if (identityCheck.rows.length === 0) {
    const errorMessage = `Error: unknown recipient '${recipientInput}'. No interlocutor found with that display name or ${rawIdLabel}.`;
    log.warn(`[stavrobot] ${toolName} rejected:`, errorMessage);
    return toolError(errorMessage);
  }

  return { recipient: rawId };
}

// Checks that the current agent (if a subagent) is only messaging an interlocutor
// assigned to it. The main agent is exempt. Returns a toolError if the recipient
// is not among the identities assigned to this subagent for the given service.
async function checkSubagentRecipientScope(
  pool: pg.Pool,
  recipient: string,
  serviceKey: string,
  toolName: string,
): Promise<AgentToolResult<{ message: string }> | null> {
  if (currentAgentId === getMainAgentId()) {
    return null;
  }

  const result = await pool.query<{ identifier: string }>(
    "SELECT ii.identifier FROM interlocutor_identities ii JOIN interlocutors i ON i.id = ii.interlocutor_id WHERE i.agent_id = $1 AND ii.service = $2 AND ii.identifier IS NOT NULL",
    [currentAgentId, serviceKey],
  );

  // Email identities are stored as-is (add_identity does not lowercase them),
  // but the recipient has already been lowercased by the time we get here.
  // Normalize both sides for email so the comparison is case-insensitive.
  const normalize = serviceKey === "email" ? (s: string) => s.toLowerCase() : (s: string) => s;
  const assignedIdentifiers = result.rows.map((row) => normalize(row.identifier));
  if (!assignedIdentifiers.includes(normalize(recipient))) {
    const errorMessage = `You can only message your assigned interlocutor. If you need to message someone else, ask the main agent (agent ${getMainAgentId()}) in your final response.`;
    log.warn(`[stavrobot] ${toolName} rejected: subagent ${currentAgentId} attempted to message '${recipient}' on ${serviceKey}, not in assigned identifiers`);
    return toolError(errorMessage);
  }

  return null;
}

// Validates that attachmentPath is under TEMP_ATTACHMENTS_DIR and returns the resolved path.
// Returns a toolError result if validation fails.
export function validateAttachmentPath(
  attachmentPath: string,
): { resolvedPath: string } | AgentToolResult<{ message: string }> {
  const resolvedPath = path.resolve(attachmentPath);
  if (!resolvedPath.startsWith(TEMP_ATTACHMENTS_DIR)) {
    return toolError("Error: attachmentPath must be under the temporary attachments directory.");
  }
  return { resolvedPath };
}

// Validates the attachment path, reads the file into a buffer, and deletes it.
// Returns a toolError result if validation fails.
export async function readAndConsumeAttachment(
  attachmentPath: string,
): Promise<{ buffer: Buffer; resolvedPath: string } | AgentToolResult<{ message: string }>> {
  const validated = validateAttachmentPath(attachmentPath);
  if ("content" in validated) {
    return validated;
  }
  const buffer = await fs.readFile(validated.resolvedPath);
  // The path check above guarantees this is a temp file, so always delete it.
  await fs.unlink(validated.resolvedPath);
  return { buffer, resolvedPath: validated.resolvedPath };
}

export function createSendSignalMessageTool(pool: pg.Pool, config: Config): AgentTool {
  const toolName = CHANNEL_BEHAVIOUR.signal.sendToolName;
  return {
    name: toolName,
    label: "Send Signal message",
    description: "Send a message via Signal to a display name, phone number, UUID, or group ID. Can send text, a file attachment (from manage_files or a plugin tool), or both.",
    parameters: Type.Object({
      recipient: Type.String({ description: "Display name of the recipient (e.g., \"Mom\"), phone number or UUID, or group ID." }),
      message: Type.Optional(Type.String({ description: "Text message to send." })),
      attachmentPath: Type.Optional(Type.String({ description: "File path to an attachment under the temp directory (e.g., from manage_files write or a plugin tool)." })),
    }),
    execute: async (
      toolCallId: string,
      params: unknown
    ): Promise<AgentToolResult<{ message: string }>> => {
      const raw = params as {
        recipient: string;
        message?: string;
        attachmentPath?: string;
      };

      const recipientInput = raw.recipient;
      const message = raw.message?.trim() || undefined;
      const attachmentPath = raw.attachmentPath?.trim() || undefined;

      if (message === undefined && attachmentPath === undefined) {
        return toolError("Error: at least one of message or attachmentPath must be provided.");
      }

      const resolution = await resolveOutboundRecipient(pool, recipientInput, "signal", "Signal", "phone number", toolName);
      if ("content" in resolution) {
        return resolution;
      }
      const recipient = resolution.recipient;

      const scopeError = await checkSubagentRecipientScope(pool, recipient, "signal", toolName);
      if (scopeError !== null) {
        return scopeError;
      }

      // Hard gate: recipient must be in the allowlist.
      if (!isInAllowlist("signal", recipient)) {
        const errorMessage = `Error: recipient '${recipient}' is not in the Signal allowlist.`;
        log.warn("[stavrobot] send_signal_message rejected:", errorMessage);
        return toolError(errorMessage);
      }

      const signalPreview = (message ?? "").slice(0, 200);
      log.info(`[stavrobot] message out: signal - ${recipient} - ${signalPreview}`);

      if (attachmentPath !== undefined) {
        const attachment = await readAndConsumeAttachment(attachmentPath);
        if ("content" in attachment) {
          return attachment;
        }

        const body: {
          recipient: string;
          message?: string;
          attachment: string;
          attachmentFilename: string;
        } = {
          recipient,
          message,
          attachment: attachment.buffer.toString("base64"),
          attachmentFilename: path.basename(attachment.resolvedPath),
        };

        const response = await internalFetch("http://signal-bridge:8081/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });

        const responseText = await response.text();

        if (response.status === 429) {
          log.warn("[stavrobot] send_signal_message rate limited by bridge (attachment path)");
          return toolError(signalRateLimitMessage(config.publicHostname));
        }

        if (!response.ok) {
          let errorMessage = responseText;
          try {
            const parsed = JSON.parse(responseText) as unknown;
            if (typeof parsed === "object" && parsed !== null && "error" in parsed && typeof (parsed as { error: unknown }).error === "string") {
              errorMessage = (parsed as { error: string }).error;
            }
          } catch {
            // Fall back to raw text if JSON parsing fails.
          }
          throw new Error(`Signal bridge error ${response.status}: ${errorMessage}`);
        }

        try {
          const parsed = JSON.parse(responseText) as unknown;
          if (typeof parsed !== "object" || parsed === null || !("ok" in parsed) || (parsed as { ok: unknown }).ok !== true) {
            throw new Error(`Signal bridge returned unexpected response: ${responseText}`);
          }
        } catch (parseError) {
          if (parseError instanceof SyntaxError) {
            throw new Error(`Signal bridge returned non-JSON success response: ${responseText}`);
          }
          throw parseError;
        }

        log.debug("[stavrobot] send_signal_message bridge response status:", response.status);

        return toolSuccess("Message sent successfully.");
      }

      const sendResult = await sendSignalMessage(recipient, message as string);
      if (sendResult === "rate_limited") {
        log.warn("[stavrobot] send_signal_message rate limited by bridge (text-only path)");
        return toolError(signalRateLimitMessage(config.publicHostname));
      }

      return toolSuccess("Message sent successfully.");
    },
  };
}

export function createSendTelegramMessageTool(pool: pg.Pool, config: Config): AgentTool {
  const toolName = CHANNEL_BEHAVIOUR.telegram.sendToolName;
  return {
    name: toolName,
    label: "Send Telegram message",
    description: "Send a message via Telegram to a display name or chat ID. Can send text, a file attachment (image, audio, or any other file), or both.",
    parameters: Type.Object({
      recipient: Type.String({ description: "Display name of the recipient (e.g., \"Mom\") or Telegram chat ID." }),
      message: Type.Optional(Type.String({ description: "Text message to send. Markdown formatting is supported." })),
      attachmentPath: Type.Optional(Type.String({ description: "File path to an attachment under the temp directory (e.g., from manage_files write or a plugin tool). Images (jpg, jpeg, png, gif, webp), audio (mp3, ogg, oga, wav, m4a), and any other file type are supported." })),
    }),
    execute: async (
      toolCallId: string,
      params: unknown
    ): Promise<AgentToolResult<{ message: string }>> => {
      const raw = params as {
        recipient: string;
        message?: string;
        attachmentPath?: string;
      };

      const recipientInput = raw.recipient;
      const message = raw.message?.trim() || undefined;
      const attachmentPath = raw.attachmentPath?.trim() || undefined;

      if (message === undefined && attachmentPath === undefined) {
        return toolError("Error: at least one of message or attachmentPath must be provided.");
      }

      if (config.telegram === undefined) {
        return toolError("Error: Telegram is not configured.");
      }

      const resolution = await resolveOutboundRecipient(pool, recipientInput, "telegram", "Telegram", "chat ID", toolName);
      if ("content" in resolution) {
        return resolution;
      }
      const recipient = resolution.recipient;

      const scopeError = await checkSubagentRecipientScope(pool, recipient, "telegram", toolName);
      if (scopeError !== null) {
        return scopeError;
      }

      // Hard gate: recipient must be in the allowlist.
      if (!isInAllowlist("telegram", recipient)) {
        const errorMessage = `Error: recipient '${recipient}' is not in the Telegram allowlist.`;
        log.warn("[stavrobot] send_telegram_message rejected:", errorMessage);
        return toolError(errorMessage);
      }

      const baseUrl = `https://api.telegram.org/bot${config.telegram.botToken}`;

      const telegramPreview = (message ?? "").slice(0, 200);
      log.info(`[stavrobot] message out: telegram - ${recipient} - ${telegramPreview}`);

      if (attachmentPath !== undefined) {
        const attachment = await readAndConsumeAttachment(attachmentPath);
        if ("content" in attachment) {
          return attachment;
        }

        const extension = path.extname(attachment.resolvedPath).toLowerCase();
        const imageExtensions = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);
        const audioExtensions = new Set([".mp3", ".ogg", ".oga", ".wav", ".m4a"]);

        let apiMethod: string;
        let formFieldName: string;
        if (imageExtensions.has(extension)) {
          apiMethod = "sendPhoto";
          formFieldName = "photo";
        } else if (audioExtensions.has(extension)) {
          apiMethod = "sendVoice";
          formFieldName = "voice";
        } else {
          apiMethod = "sendDocument";
          formFieldName = "document";
        }

        log.debug("[stavrobot] send_telegram_message attachment type detected:", { extension, apiMethod });

        const formData = new FormData();
        formData.append("chat_id", recipient);
        formData.append(formFieldName, new Blob([new Uint8Array(attachment.buffer)]), path.basename(attachment.resolvedPath));

        if (message !== undefined) {
          const htmlCaption = await convertMarkdownToTelegramHtml(message);
          formData.append("caption", htmlCaption);
          formData.append("parse_mode", "HTML");
        }

        const response = await fetch(`${baseUrl}/${apiMethod}`, {
          method: "POST",
          body: formData,
        });

        if (!response.ok) {
          const errorBody = await response.json() as { description?: string };
          const description = errorBody.description ?? "unknown error";
          const errorMessage = `Error: Telegram API error ${response.status}: ${description}`;
          log.error(`[stavrobot] send_telegram_message ${apiMethod} error:`, errorMessage);
          return toolError(errorMessage);
        }

        log.debug(`[stavrobot] send_telegram_message ${apiMethod} response status:`, response.status);
        return toolSuccess("Message sent successfully.");
      }

      // Text-only path: convert markdown to Telegram HTML and call sendMessage.
      const htmlText = await convertMarkdownToTelegramHtml(message as string);
      try {
        await sendTelegramMessage(config.telegram.botToken, recipient, htmlText);
      } catch (error) {
        const errorMessage = `Error: ${error instanceof Error ? error.message : String(error)}`;
        log.error("[stavrobot] send_telegram_message sendMessage error:", errorMessage);
        return toolError(errorMessage);
      }

      return toolSuccess("Message sent successfully.");
    },
  };
}

export function createSendWhatsappMessageTool(pool: pg.Pool, config: Config): AgentTool {
  const toolName = CHANNEL_BEHAVIOUR.whatsapp.sendToolName;
  return {
    name: toolName,
    label: "Send WhatsApp message",
    description: "Send a message via WhatsApp to a display name or phone number in E.164 format. Can send text, a file attachment (image, audio, video, or any other file), or both.",
    parameters: Type.Object({
      recipient: Type.String({ description: "Display name of the recipient (e.g., \"Mom\") or phone number in E.164 format (e.g., \"+1234567890\")." }),
      message: Type.Optional(Type.String({ description: "Text message to send." })),
      attachmentPath: Type.Optional(Type.String({ description: "File path to an attachment under the temp directory (e.g., from manage_files write or a plugin tool). Images (jpg, jpeg, png, gif, webp), audio (mp3, ogg, oga, wav, m4a), video (mp4, mov, avi, mkv), and any other file type are supported." })),
    }),
    execute: async (
      toolCallId: string,
      params: unknown
    ): Promise<AgentToolResult<{ message: string }>> => {
      const raw = params as {
        recipient: string;
        message?: string;
        attachmentPath?: string;
      };

      const recipientInput = raw.recipient;
      const message = raw.message?.trim() || undefined;
      const attachmentPath = raw.attachmentPath?.trim() || undefined;

      if (message === undefined && attachmentPath === undefined) {
        return toolError("Error: at least one of message or attachmentPath must be provided.");
      }

      const resolution = await resolveOutboundRecipient(pool, recipientInput, "whatsapp", "WhatsApp", "phone number", toolName);
      if ("content" in resolution) {
        return resolution;
      }
      const recipient = resolution.recipient;

      const scopeError = await checkSubagentRecipientScope(pool, recipient, "whatsapp", toolName);
      if (scopeError !== null) {
        return scopeError;
      }

      // Hard gate: recipient must be in the allowlist.
      if (!isInAllowlist("whatsapp", recipient)) {
        const errorMessage = `Error: recipient '${recipient}' is not in the WhatsApp allowlist.`;
        log.warn("[stavrobot] send_whatsapp_message rejected:", errorMessage);
        return toolError(errorMessage);
      }

      const whatsappPreview = (message ?? "").slice(0, 200);
      log.info(`[stavrobot] message out: whatsapp - ${recipient} - ${whatsappPreview}`);

      if (attachmentPath !== undefined) {
        const validated = validateAttachmentPath(attachmentPath);
        if ("content" in validated) {
          return validated;
        }

        const socket = getWhatsappSocket();
        if (socket === undefined) {
          return toolError("Error: WhatsApp is not connected.");
        }

        const extension = path.extname(validated.resolvedPath).toLowerCase();
        const imageExtensions = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);
        const audioExtensions = new Set([".mp3", ".ogg", ".oga", ".wav", ".m4a"]);
        const videoExtensions = new Set([".mp4", ".mov", ".avi", ".mkv"]);

        log.debug("[stavrobot] send_whatsapp_message attachment type detected:", { extension });

        const fileBuffer = await fs.readFile(validated.resolvedPath);
        const fileName = path.basename(validated.resolvedPath);
        const caption = message;
        const jid = e164ToJid(recipient);

        // The path check above guarantees this is a temp file, so always delete it.
        await fs.unlink(validated.resolvedPath);

        if (imageExtensions.has(extension)) {
          await socket.sendMessage(jid, { image: fileBuffer, caption });
        } else if (audioExtensions.has(extension)) {
          let mimetype: string;
          if (extension === ".mp3") {
            mimetype = "audio/mpeg";
          } else if (extension === ".ogg" || extension === ".oga") {
            mimetype = "audio/ogg";
          } else if (extension === ".wav") {
            mimetype = "audio/wav";
          } else {
            mimetype = "audio/mp4";
          }
          await socket.sendMessage(jid, { audio: fileBuffer, mimetype, ptt: true });
        } else if (videoExtensions.has(extension)) {
          await socket.sendMessage(jid, { video: fileBuffer, caption });
        } else {
          const mimetype = "application/octet-stream";
          await socket.sendMessage(jid, { document: fileBuffer, fileName, mimetype });
        }

        log.debug("[stavrobot] send_whatsapp_message attachment sent successfully.");
        return toolSuccess("Message sent successfully.");
      }

      await sendWhatsappTextMessage(recipient, message as string);

      return toolSuccess("Message sent successfully.");
    },
  };
}

export function createSendEmailTool(pool: pg.Pool, config: Config): AgentTool {
  const toolName = CHANNEL_BEHAVIOUR.email.sendToolName;
  return {
    name: toolName,
    label: "Send email",
    description: "Send an email to a display name or email address. The body is plain text; a file attachment is optional.",
    parameters: Type.Object({
      recipient: Type.String({ description: "Display name of the recipient (e.g., \"Mom\") or email address (e.g., \"mom@example.com\")." }),
      subject: Type.String({ description: "Email subject line." }),
      message: Type.String({ description: "The email body (plain text)." }),
      attachmentPath: Type.Optional(Type.String({ description: "File path to an attachment under the temp directory (e.g., from manage_files write or a plugin tool)." })),
    }),
    execute: async (
      toolCallId: string,
      params: unknown
    ): Promise<AgentToolResult<{ message: string }>> => {
      const raw = params as {
        recipient: string;
        subject: string;
        message: string;
        attachmentPath?: string;
      };

      const recipientInput = raw.recipient;
      const subject = raw.subject.trim();
      const message = raw.message.trim();
      const attachmentPath = raw.attachmentPath?.trim() || undefined;

      const resolution = await resolveOutboundRecipient(pool, recipientInput, "email", "email", "email address", toolName, (s) => s.toLowerCase());
      if ("content" in resolution) {
        return resolution;
      }

      // Normalize to lowercase before the allowlist check. Email addresses are
      // case-insensitive, and the allowlist stores them lowercased.
      const recipient = resolution.recipient.toLowerCase();

      const scopeError = await checkSubagentRecipientScope(pool, recipient, "email", toolName);
      if (scopeError !== null) {
        return scopeError;
      }

      // Hard gate: recipient must be in the allowlist.
      if (!isInAllowlist("email", recipient)) {
        const errorMessage = `Error: recipient '${recipient}' is not in the email allowlist.`;
        log.warn("[stavrobot] send_email rejected:", errorMessage);
        return toolError(errorMessage);
      }

      const emailPreview = message.slice(0, 200);
      log.info(`[stavrobot] message out: email - ${recipient} - ${emailPreview}`);

      if (attachmentPath !== undefined) {
        const validated = validateAttachmentPath(attachmentPath);
        if ("content" in validated) {
          return validated;
        }

        await sendEmail(recipient, subject, message, [
          { filename: path.basename(validated.resolvedPath), path: validated.resolvedPath },
        ]);

        // The path check above guarantees this is a temp file, so always delete it.
        await fs.unlink(validated.resolvedPath);

        return toolSuccess("Email sent successfully.");
      }

      await sendEmail(recipient, subject, message);

      return toolSuccess("Email sent successfully.");
    },
  };
}

// One fixed text per error code of the bot wire contract. The peer's reply is
// never shown to the agent: another owner's bot is an untrusted source, and its
// text would otherwise reach the model as if it came from this tool. A Map
// rather than an object keeps a code such as "constructor" from matching.
const BOT_ERROR_TEXTS: ReadonlyMap<string, string> = new Map([
  ["bad_request", "the peer rejected the message as malformed."],
  ["not_allowed", "this bot is not in the peer's allowlist."],
  ["verification_failed", "the peer could not verify this bot by call-back."],
  ["rate_limited", "the peer is rate-limiting this bot; try again later."],
  ["no_contact", "the peer has no contact record with an agent for this bot."],
  ["internal_error", "the peer had an internal error; try again later."],
]);

export function createSendBotMessageTool(pool: pg.Pool, config: Config): AgentTool {
  const toolName = CHANNEL_BEHAVIOUR.bot.sendToolName;
  return {
    name: toolName,
    label: "Send bot message",
    description: "Send a text message to another Stavrobot instance, by the display name of its contact or by its host name.",
    parameters: Type.Object({
      recipient: Type.String({ description: "Display name of the contact (e.g., \"Alice's bot\") or host name of the peer bot (e.g., \"bot.example.com\"). The host name must be in the bot allowlist." }),
      message: Type.String({ description: "Text message to send." }),
    }),
    execute: async (
      toolCallId: string,
      params: unknown
    ): Promise<AgentToolResult<{ message: string }>> => {
      const raw = params as {
        recipient: string;
        message: string;
      };

      const recipientInput = raw.recipient;
      const message = raw.message.trim();
      if (message === "") {
        return toolError("Error: message must not be empty.");
      }

      const resolution = await resolveOutboundRecipient(pool, recipientInput, "bot", "bot", "host name", toolName);
      if ("content" in resolution) {
        return resolution;
      }
      const recipient = resolution.recipient;

      const scopeError = await checkSubagentRecipientScope(pool, recipient, "bot", toolName);
      if (scopeError !== null) {
        return scopeError;
      }

      // Hard gate: recipient must be in the allowlist.
      if (!isInAllowlist("bot", recipient)) {
        const errorMessage = `Error: recipient '${recipient}' is not in the bot allowlist.`;
        log.warn(`[stavrobot] ${toolName} rejected:`, errorMessage);
        return toolError(errorMessage);
      }

      const ownHost = getOwnBotHost(config);
      if (ownHost === undefined) {
        const errorMessage = "Error: bot messaging needs an https publicHostname, so this bot has no host name to send from.";
        log.warn(`[stavrobot] ${toolName} rejected:`, errorMessage);
        return toolError(errorMessage);
      }

      const botPreview = message.slice(0, 200);
      log.info(`[stavrobot] message out: bot - ${recipient} - ${botPreview}`);

      const outcome = await sendBotMessage(config, recipient, message);
      switch (outcome.outcome) {
        case "accepted":
          return toolSuccess("Message sent successfully.");
        case "unreachable":
          return toolError(outcome.timedOut ? "Error: the peer did not answer in time." : "Error: the peer could not be reached.");
        case "rejected": {
          const knownText = outcome.code !== undefined ? BOT_ERROR_TEXTS.get(outcome.code) : undefined;
          const errorMessage = knownText !== undefined
            ? `Error: ${knownText}`
            : `Error: the peer replied with status ${outcome.status}.`;
          // Only a code from the contract is logged, so a peer cannot write
          // arbitrary text into the log.
          log.warn(`[stavrobot] ${toolName} rejected by peer: status ${outcome.status}, code ${knownText !== undefined ? outcome.code : "unknown"}`);
          return toolError(errorMessage);
        }
      }
    },
  };
}
