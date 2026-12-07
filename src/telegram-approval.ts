import { approve, isApprovalDuration, type ApprovalDuration, type ApproveResult } from "./approvals.js";
import { isOwnerIdentity } from "./database.js";
import { log } from "./log.js";
import {
  answerTelegramCallbackQuery,
  editTelegramPlainTextMessage,
  removeTelegramInlineKeyboard,
  type TelegramInlineKeyboardMarkup,
} from "./telegram-api.js";

// The label on each button and the text that reports the choice, in the same
// wording as the approvals page.
const LABELS: Readonly<Record<ApprovalDuration, string>> = {
  once: "This time",
  hour: "1 hour",
  day: "1 day",
  always: "Always",
};

// Two rows, so the four buttons stay readable on a narrow phone screen.
const KEYBOARD_ROWS: ReadonlyArray<readonly ApprovalDuration[]> = [["once", "hour"], ["day", "always"]];

export interface TelegramApprovalCallback {
  requestId: string;
  duration: ApprovalDuration;
}

export function telegramApprovalOutcome(duration: ApprovalDuration): string {
  return `Approved: ${LABELS[duration]}.`;
}

// Telegram shows at most 200 characters of a callback answer.
const CALLBACK_ANSWER_MAX_LENGTH = 200;

// Slicing by code point keeps a surrogate pair, such as an emoji, whole.
function approvalFailureText(reason: string): string {
  const prefix = "Approval failed: ";
  const codePoints = [...reason];
  const shown = codePoints.slice(0, CALLBACK_ANSWER_MAX_LENGTH - 1 - prefix.length);
  return `${prefix}${shown.join("")}${shown.length < codePoints.length ? "…" : ""}`;
}

// How many characters the message keeps free for the outcome line that is
// appended when the owner taps a button, so the edited message stays within
// Telegram's length limit too.
export function telegramApprovalOutcomeReserve(): number {
  return Math.max(...KEYBOARD_ROWS.flat().map((duration) => `\n\n${telegramApprovalOutcome(duration)}`.length));
}

// Telegram accepts up to 64 bytes of callback data, and a request id and a
// duration need at most 38.
export function telegramApprovalCallbackData(requestId: string, duration: ApprovalDuration): string {
  return `${requestId}:${duration}`;
}

export function buildTelegramApprovalKeyboard(requestId: string): TelegramInlineKeyboardMarkup {
  return {
    inline_keyboard: KEYBOARD_ROWS.map((row) =>
      row.map((duration) => ({ text: LABELS[duration], callback_data: telegramApprovalCallbackData(requestId, duration) })),
    ),
  };
}

// Null for anything but the "<request id>:<duration>" form with a duration
// approve() knows. Telegram does not promise that the message held a button
// with the data a callback carries, so the data is never trusted.
export function parseTelegramApprovalCallbackData(data: unknown): TelegramApprovalCallback | null {
  if (typeof data !== "string") {
    return null;
  }
  const separator = data.lastIndexOf(":");
  if (separator === -1) {
    return null;
  }
  const duration = data.slice(separator + 1);
  if (!isApprovalDuration(duration)) {
    return null;
  }
  return { requestId: data.slice(0, separator), duration };
}

interface TelegramCallbackQuery {
  id: string;
  // Telegram documents "from" and "message" as always present, but an update
  // is input from the network, so they are typed as unknown and checked by
  // isWellFormedCallback before they are read.
  from?: unknown;
  message?: unknown;
  data?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The callback is answered through its id, so an update with an id is handled
// and one without is ignored. The other fields are checked where they are read.
function isTelegramCallbackQuery(value: unknown): value is TelegramCallbackQuery {
  return isRecord(value) && typeof value["id"] === "string";
}

// True when the callback has the shape Telegram sends for a tap on a button:
// a "from" object and a "message" object that holds a "chat" object. Telegram
// documents these fields as always present, but an update is input from the
// network, and reading them without this check threw before the callback was
// answered, so the poll loop fetched the same update again and again.
function isWellFormedCallback(query: TelegramCallbackQuery): query is WellFormedCallbackQuery {
  const message = query.message;
  return isRecord(query.from) && isRecord(message) && isRecord(message["chat"]);
}

interface WellFormedCallbackQuery extends TelegramCallbackQuery {
  from: Record<string, unknown>;
  message: { chat: Record<string, unknown>; message_id: unknown; text: unknown };
}

interface OwnerPrivateChat {
  chatId: number;
  messageId: number;
  text: string | undefined;
}

// The approval message is sent to the owner's own chat id, so a button of it can
// only be in the owner's private chat. Both checks use the owner identities
// from the config, so nothing the agent can write to the database decides who
// may approve. Returns null when the callback does not come from the owner in
// the owner's private chat.
function readOwnerPrivateChat(query: WellFormedCallbackQuery): OwnerPrivateChat | null {
  const from = query.from;
  const message = query.message;
  const chat = message.chat;
  if (
    typeof from["id"] !== "number" ||
    !isOwnerIdentity("telegram", String(from["id"])) ||
    typeof chat["id"] !== "number" ||
    !isOwnerIdentity("telegram", String(chat["id"])) ||
    chat["type"] !== "private" ||
    typeof message["message_id"] !== "number"
  ) {
    return null;
  }
  const text = message.text;
  return { chatId: chat["id"], messageId: message["message_id"], text: typeof text === "string" ? text : undefined };
}

// Handles one callback_query update. A callback is answered in every case, but
// only the owner's tap in the owner's private chat reaches approve(), and only
// approve() tells the agent. Nothing here reaches the message queue.
export async function handleTelegramApprovalCallback(callbackQuery: unknown, botToken: string): Promise<void> {
  if (!isTelegramCallbackQuery(callbackQuery)) {
    log.debug("[stavrobot] Telegram callback query has no id, ignoring.");
    return;
  }
  const query = callbackQuery;

  // The Telegram calls after a decision are not awaited. The poll loop fetches
  // an update again when its handler throws, and a callback handled twice
  // would find the request already approved and answer "no longer pending".
  const answer = (text: string, edit: () => Promise<void> = () => Promise.resolve()): void => {
    void answerTelegramCallbackQuery(botToken, query.id, text)
      .then(edit)
      .catch((error: unknown) => {
        log.error(
          `[stavrobot] Telegram approval callback ${query.id} was not answered, or its message not edited: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  };

  if (!isWellFormedCallback(query)) {
    log.info(`[stavrobot] Telegram approval callback ${query.id} ignored: it does not hold a sender and a message with a chat`);
    answer("This button does not work. Use the link to the approvals page.");
    return;
  }

  const chat = readOwnerPrivateChat(query);
  if (chat === null) {
    log.info(`[stavrobot] Telegram approval callback ${query.id} refused: it was not made by the owner in the owner's private chat`);
    answer("Only the owner can approve this call.");
    return;
  }

  const callback = parseTelegramApprovalCallbackData(query.data);
  if (callback === null) {
    log.info(`[stavrobot] Telegram approval callback ${query.id} refused: its data is not a request and a duration`);
    answer("This button does not work. Use the link to the approvals page.");
    return;
  }

  const removeButtons = (): Promise<void> => removeTelegramInlineKeyboard(botToken, chat.chatId, chat.messageId);
  let result: ApproveResult;
  try {
    result = await approve(callback.requestId, callback.duration);
  } catch (error) {
    // The poll loop fetches an update again when its handler throws, so an
    // error that left this function (a grants file that cannot be parsed or
    // written) would have the loop fetch the same callback forever and stop
    // handling every later Telegram update. The request stays pending and
    // the buttons stay, so the owner can tap again once the file is repaired.
    const reason = error instanceof Error ? error.message : String(error);
    log.error(`[stavrobot] Telegram approval callback ${query.id}: request ${callback.requestId} was not approved: ${reason}`);
    answer(approvalFailureText(reason));
    return;
  }
  if (!result.approved) {
    log.info(`[stavrobot] Telegram approval callback ${query.id}: request ${callback.requestId} is no longer pending`);
    answer("This request is no longer pending.", removeButtons);
    return;
  }

  log.info(`[stavrobot] Telegram approval callback ${query.id}: request ${callback.requestId} approved for ${LABELS[callback.duration]}`);
  const outcome = telegramApprovalOutcome(callback.duration);
  // The edited message keeps the text Telegram holds for the message, so it
  // shows the same call the owner saw when tapping.
  answer(
    outcome,
    chat.text === undefined
      ? removeButtons
      : () => editTelegramPlainTextMessage(botToken, chat.chatId, chat.messageId, `${chat.text}\n\n${outcome}`),
  );
}
