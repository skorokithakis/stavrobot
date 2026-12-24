import type pg from "pg";
import type { NotifiedApprovalRequest } from "./approvals.js";
import { approvalsLink } from "./approval-link.js";
import type { ChannelName } from "./channels.js";
import { chooseOwnerChannel } from "./owner-channel.js";
import type { Config } from "./config.js";
import { loadAgent } from "./database.js";
import { sendEmail } from "./email-api.js";
import { log } from "./log.js";
import { sendSignalPlainTextMessage } from "./signal.js";
import { sendTelegramPlainTextMessage } from "./telegram-api.js";
import { buildTelegramApprovalKeyboard, telegramApprovalOutcomeReserve } from "./telegram-approval.js";
import { getWhatsappSocket, sendWhatsappTextMessage } from "./whatsapp-api.js";

// A parameter value is cut at this length before it is shown to the owner in a
// notification. A whole file or command script would push the link to the
// approvals page off the screen. The approvals page shows the call in full.
// A cut call cannot be approved from the message itself, so the limit leaves
// room for an ordinary long shell command, and one such value normally still
// fits the size limit of a Signal message that takes reactions.
const MAX_VALUE_LENGTH = 1500;

// Telegram refuses a longer message, and a refused notification would leave the
// agent waiting for an approval the owner never saw.
const TELEGRAM_MESSAGE_MAX_LENGTH = 4096;

// Characters that do not show what they do: control characters (among them the
// line break and the tabulator), the C1 controls, bidirectional controls that
// can reverse or hide the order of the text after them, zero-width characters,
// the byte order mark, and the Unicode line and paragraph separators, which
// some clients break a line at. None of them is drawn as itself, so each one
// could change what the owner reads without being seen.
const INVISIBLE_CHARACTERS = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029\uFEFF]/g;

// The part of the above that can hide or reorder text but cannot break a line.
// The approvals page shows a value with its line breaks, and these are the ones
// it must still write out.
const FORMATTING_CHARACTERS = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function escapeCharacters(characters: RegExp, text: string): string {
  return text.replace(characters, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// A value as one line that shows every character of it, in the order it is
// written. JSON.stringify puts a string in quotes and writes a control
// character as an escape, so a value cannot end early or start a new line; the
// replace writes out the characters JSON.stringify leaves as they are.
export function escapeApprovalValue(value: unknown): string {
  return escapeCharacters(INVISIBLE_CHARACTERS, String(JSON.stringify(value)));
}

export interface ApprovalParameter {
  // Null when the call's parameters are not an object, so there is no name to
  // show. Null and not "", because "" is a key the agent can send, and such a
  // value must be shown as a named one.
  name: string | null;
  // The whole value, with only the formatting characters written out, because
  // the page shows it with its line breaks and in a scrollable block.
  value: string;
  // The same value as the notification shows it: escaped, on one line.
  escaped: string;
}

export function describeApprovalParameters(parameters: unknown): ApprovalParameter[] {
  if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) {
    return [{ name: null, value: escapeCharacters(FORMATTING_CHARACTERS, String(JSON.stringify(parameters))), escaped: escapeApprovalValue(parameters) }];
  }
  return Object.entries(parameters).map(([name, value]) => ({
    // The names are the keys of the call, which the agent sent, so a name gets
    // the same treatment as a value. The page shows it on its own, where it
    // cannot break a line, so only the formatting characters are written out.
    name: escapeCharacters(FORMATTING_CHARACTERS, name),
    value: escapeCharacters(FORMATTING_CHARACTERS, typeof value === "string" ? value : String(JSON.stringify(value))),
    escaped: escapeApprovalValue(value),
  }));
}

// A name is written as it is only when it is a plain identifier. Any other
// name, such as one that holds a line break and a second "name: value" line,
// is written like a value, so it cannot fake another line of the message.
const PLAIN_NAME = /^[A-Za-z0-9_-]+$/;

function notificationName(name: string): string {
  return PLAIN_NAME.test(name) ? name : escapeApprovalValue(name);
}

function cutApprovalValue(escapedValue: string): string {
  if (escapedValue.length <= MAX_VALUE_LENGTH) {
    return escapedValue;
  }
  return `${escapedValue.slice(0, MAX_VALUE_LENGTH)} [cut, ${escapedValue.length} characters in total]`;
}

// What each duration covers, in the wording of the approvals page. The buttons
// on Telegram only name the durations, so the message has to say this.
function coverageLine(request: Pick<NotifiedApprovalRequest, "parameter" | "scope">): string {
  const target = request.parameter === null ? "any call of this tool" : `any call for ${notificationName(request.parameter)} ${escapeApprovalValue(request.scope)}`;
  return `This time covers only the call shown. 1 hour, 1 day and Always cover ${target}.`;
}

// One line per parameter. A line is "cut" when its value did not fit.
function parameterLines(parameters: unknown): Array<{ text: string; cut: boolean }> {
  return describeApprovalParameters(parameters).map((parameter) => ({
    text: parameter.name === null ? cutApprovalValue(parameter.escaped) : `${notificationName(parameter.name)}: ${cutApprovalValue(parameter.escaped)}`,
    cut: parameter.escaped.length > MAX_VALUE_LENGTH,
  }));
}

function cutMarker(hidden: number, total: number): string {
  return `[${hidden} of ${total} parameter lines are not shown here, so the message fits the length limit of the channel. The approvals page shows the call in full.]`;
}

const TOO_LONG_LINE = "This call is too long to show in full here. Open the link below to see the whole call and to approve it.";

// Signal has no buttons, so on Signal the owner approves by reacting to the
// notification. The three emojis are the ones the Signal bridge accepts, each
// mapped to the duration with the same name. Always is not among them: it is
// approved through the link.
const SIGNAL_REACTION_LEGEND = "React to this message: 👍 This time, 🕐 1 hour, 📅 1 day. Use the link for Always.";

// Without this line the owner may react anyway, see nothing happen, and not
// know that the request is still waiting.
const SIGNAL_NO_REACTION_LINE = "Reactions do not work on this message. Use the link.";

// signal-cli 0.14.5 moves the text of a message that is longer than this many
// UTF-8 bytes out of the inline body of the message, so the message the owner
// reacts to is no longer the one the bridge sent. A notification with its
// reaction line over the limit therefore gets no reaction legend and no secret,
// and the owner approves through the link.
const SIGNAL_MESSAGE_MAX_BYTES = 2000;
const SIGNAL_UTF8 = new TextEncoder();

export interface ApprovalRequestMessage {
  text: string;
  // True when the message shows every parameter of the call in full. A button
  // approves the call the owner takes to be the one shown, so buttons may only
  // go with a message that leaves nothing out.
  complete: boolean;
}

// The one place the text of an approval request is written, so that every
// transport sends the same text. The text holds the agent's name and the
// parameter values the agent sent, all in the escaped form, so no transport may
// parse it as markup.
// maxLength is the longest text the transport accepts, or null when it has no
// limit. Telegram refuses a longer message, and a call with many long
// parameters can exceed its limit although each value is already cut, so whole
// parameter lines are dropped from the end until the text fits. The lines
// that say what the durations cover and the link to the approvals page are
// never dropped. Whenever a value is cut or a line is dropped, the text says
// that the call is not shown in full, and the message is not complete.
// The link ends with the request's secret in the fragment. The fragment is
// the only place where the secret leaves the process, and a browser never
// sends it to the server, so it is not in a request log.
export function buildApprovalRequestMessage(
  request: NotifiedApprovalRequest,
  agentName: string,
  approvalsUrl: string,
  maxLength: number | null,
): ApprovalRequestMessage {
  const head = [
    "Approval needed",
    `Agent: ${escapeApprovalValue(agentName)}`,
    `Plugin: ${escapeApprovalValue(request.plugin)}, tool: ${escapeApprovalValue(request.tool)}`,
  ];
  const tail = ["", coverageLine(request), "", `Approve: ${approvalsUrl}`];
  const parameterLinesOfCall = parameterLines(request.parameters);
  const lines = parameterLinesOfCall.map((line) => line.text);
  // One newline separates the parameter block from the lines before and after
  // it. Room is always left for the line that says the call is not shown in
  // full, so adding that line can never make the text too long.
  const available =
    maxLength === null
      ? Number.POSITIVE_INFINITY
      : maxLength - head.join("\n").length - tail.join("\n").length - 2 - (TOO_LONG_LINE.length + 1);

  // The length of the block made of the first "shown" lines, followed by the
  // marker when lines are left out.
  const blockLength = (shown: number): number => {
    let length = lines.slice(0, shown).reduce((total, line) => total + line.length + 1, 0);
    if (shown > 0) {
      length -= 1;
    }
    return shown === lines.length ? length : length + 1 + cutMarker(lines.length - shown, lines.length).length;
  };

  let shown = lines.length;
  while (shown > 0 && blockLength(shown) > available) {
    shown -= 1;
  }
  const complete = shown === lines.length && !parameterLinesOfCall.some((line) => line.cut);
  const notes = shown === lines.length ? [] : [cutMarker(lines.length - shown, lines.length)];
  if (!complete) {
    notes.push(TOO_LONG_LINE);
  }
  return { text: [...head, ...lines.slice(0, shown), ...notes, ...tail].join("\n"), complete };
}

function linkOf(request: NotifiedApprovalRequest, publicHostname: string): string {
  return approvalsLink(publicHostname, request.secret);
}

function linkOnlyNotice(approvalsUrl: string): string {
  return `Approval needed. This call is too long to show here. Open the link to see the whole call and to approve it: ${approvalsUrl}`;
}

// Returns the channel the request was sent on, so that the approval check can
// tell the agent where to expect the owner's answer.
export async function notifyOwnerOfApprovalRequest(request: NotifiedApprovalRequest, config: Config, pool: pg.Pool): Promise<ChannelName> {
  const ownerChannel = chooseOwnerChannel(config);
  // Without a notification the secret never reaches the owner, so the request
  // could not be approved on the web and would block every later call of its
  // scope. The error makes the approval check drop the request instead.
  if (ownerChannel === null) {
    throw new Error("no channel is configured to reach the owner");
  }

  const agent = await loadAgent(pool, request.agentId);
  const channel = ownerChannel.channel;
  // Room is kept for the outcome line that is appended when the owner taps a
  // button on Telegram, so the edited message also fits.
  const message = buildApprovalRequestMessage(
    request,
    agent === null ? `agent ${request.agentId} (deleted)` : agent.name,
    linkOf(request, config.publicHostname),
    channel === "telegram" ? TELEGRAM_MESSAGE_MAX_LENGTH - telegramApprovalOutcomeReserve() : null,
  );
  const text = message.text;
  log.info(`[stavrobot] approvals: sending request ${request.id} for '${request.plugin}/${request.tool}' to the owner on ${ownerChannel.channel}`);

  // Any failure here propagates to the approval check, which then drops the
  // request, so no transport may swallow an error of its own.
  switch (channel) {
    case "telegram":
      // Even with every parameter line dropped, the text can be longer than
      // Telegram accepts, for example after a very long agent name. A refused
      // message would fail the notification and drop the request, so a fixed
      // notice with the link is sent instead. The request stays on the
      // approvals page, where the owner can see the whole call and approve it.
      if (text.length > TELEGRAM_MESSAGE_MAX_LENGTH) {
        await sendTelegramPlainTextMessage(config.telegram!.botToken, ownerChannel.recipient, linkOnlyNotice(linkOf(request, config.publicHostname)));
        break;
      }
      // The buttons are only sent when the message shows the whole call. The
      // owner would otherwise approve from a button a call that the message
      // shows only in part.
      await sendTelegramPlainTextMessage(
        config.telegram!.botToken,
        ownerChannel.recipient,
        text,
        message.complete ? buildTelegramApprovalKeyboard(request.id) : undefined,
      );
      break;
    case "signal": {
      // A reaction approves the call the owner takes the message to show, so
      // the legend and the secret that lets the bridge act on a reaction only
      // go with a message that shows the whole call. The owner approves an
      // incomplete one through the link, which the message keeps.
      const complete = message.complete && SIGNAL_UTF8.encode(`${text}\n${SIGNAL_REACTION_LEGEND}`).length <= SIGNAL_MESSAGE_MAX_BYTES;
      const result = await sendSignalPlainTextMessage(ownerChannel.recipient, `${text}\n${complete ? SIGNAL_REACTION_LEGEND : SIGNAL_NO_REACTION_LINE}`, {
        approvalSecret: complete ? request.secret : undefined,
      });
      if (result !== "ok") {
        throw new Error("the Signal bridge rate limited the message, so it was not sent");
      }
      break;
    }
    case "whatsapp":
      // sendWhatsappTextMessage drops the message with a warning when no socket
      // is connected, while the agent is told that the owner was asked on
      // WhatsApp.
      if (getWhatsappSocket() === undefined) {
        throw new Error("WhatsApp is not connected");
      }
      await sendWhatsappTextMessage(ownerChannel.recipient, text);
      break;
    case "email":
      await sendEmail(ownerChannel.recipient, "Approval needed", text);
      break;
    case "bot":
      // Unreachable: the peer bot is never the owner, so chooseOwnerChannel never names it.
      break;
    default:
      // Compile-time only: this fails to compile when a channel is added to the
      // table without a case above.
      channel satisfies never;
  }
  return channel;
}
