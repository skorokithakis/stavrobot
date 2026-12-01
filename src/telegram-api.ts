import { log } from "./log.js";

export async function sendTelegramMessage(botToken: string, chatId: string, text: string): Promise<void> {
  log.debug("[stavrobot] sendTelegramMessage called:", { chatId, textLength: text.length });

  const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML" }),
  });

  if (!response.ok) {
    const errorBody = await response.json() as { description?: string };
    const description = errorBody.description ?? "unknown error";
    throw new Error(`Telegram API error ${response.status}: ${description}`);
  }

  log.debug("[stavrobot] sendTelegramMessage response status:", response.status);
}

export async function sendTelegramTyping(botToken: string, chatId: string): Promise<void> {
  log.debug("[stavrobot] sendTelegramTyping called:", { chatId });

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

  log.debug("[stavrobot] sendTelegramTyping response status:", response.status);
}
