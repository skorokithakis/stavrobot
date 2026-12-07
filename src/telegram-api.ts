import { log } from "./log.js";

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

async function requestTelegram(botToken: string, method: string, body: Record<string, unknown>): Promise<void> {
  const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorBody = await response.json() as { description?: string };
    const description = errorBody.description ?? "unknown error";
    throw new Error(`Telegram API error ${response.status}: ${description}`);
  }

  log.debug(`[stavrobot] Telegram ${method} response status:`, response.status);
}

export async function sendTelegramMessage(botToken: string, chatId: string, text: string): Promise<void> {
  log.debug("[stavrobot] sendTelegramMessage called:", { chatId, textLength: text.length });
  await requestTelegram(botToken, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML" });
}

// Parses nothing, so the text reaches Telegram exactly as sent. Messages built
// from values the agent controls go through this one, because an HTML parse
// mode would make Telegram reject a lone "<" and would read markup in the text.
export async function sendTelegramPlainTextMessage(
  botToken: string,
  chatId: string,
  text: string,
  replyMarkup?: TelegramInlineKeyboardMarkup,
): Promise<void> {
  log.debug("[stavrobot] sendTelegramPlainTextMessage called:", { chatId, textLength: text.length });
  await requestTelegram(botToken, "sendMessage", { chat_id: chatId, text, reply_markup: replyMarkup });
}

// Stops the progress bar the Telegram client shows on a button until the query
// is answered. The text may hold no agent-controlled value, so it needs no
// parse mode either.
export async function answerTelegramCallbackQuery(botToken: string, callbackQueryId: string, text: string): Promise<void> {
  log.debug("[stavrobot] answerTelegramCallbackQuery called:", { callbackQueryId, textLength: text.length });
  await requestTelegram(botToken, "answerCallbackQuery", { callback_query_id: callbackQueryId, text });
}

// Replaces the text of a message the bot sent. No reply markup is sent, which
// removes the inline keyboard.
export async function editTelegramPlainTextMessage(botToken: string, chatId: number, messageId: number, text: string): Promise<void> {
  log.debug("[stavrobot] editTelegramPlainTextMessage called:", { chatId, messageId, textLength: text.length });
  await requestTelegram(botToken, "editMessageText", { chat_id: chatId, message_id: messageId, text });
}

// Removes the inline keyboard of a message the bot sent, by sending no reply
// markup at all.
export async function removeTelegramInlineKeyboard(botToken: string, chatId: number, messageId: number): Promise<void> {
  log.debug("[stavrobot] removeTelegramInlineKeyboard called:", { chatId, messageId });
  await requestTelegram(botToken, "editMessageReplyMarkup", { chat_id: chatId, message_id: messageId });
}

export async function sendTelegramTyping(botToken: string, chatId: string): Promise<void> {
  const response = await fetch(`https://api.telegram.org/bot${botToken}/sendChatAction`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, action: "typing" }),
    // Typing calls share one serial chain, so a hung request would delay every
    // later show and clear; bound it so a stuck call cannot stall the chain.
    signal: AbortSignal.timeout(5_000),
  });

  if (!response.ok) {
    const errorBody = await response.json() as { description?: string };
    const description = errorBody.description ?? "unknown error";
    throw new Error(`Telegram API error ${response.status}: ${description}`);
  }
}
