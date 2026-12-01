import type { Config } from "./config.js";
import type { Participant } from "./queue.js";
import { log } from "./log.js";
import { sendSignalTyping } from "./signal.js";
import { sendTelegramTyping } from "./telegram-api.js";
import { sendWhatsappPresence } from "./whatsapp-api.js";

const TELEGRAM_REFRESH_INTERVAL_MS = 4_000;
// Signal and WhatsApp expire a typing state after about 10 s, so refreshing at
// that period keeps the indicator alive without sending more traffic than needed.
const SIGNAL_REFRESH_INTERVAL_MS = 10_000;
const WHATSAPP_REFRESH_INTERVAL_MS = 10_000;

const TYPING_STEP_TIMEOUT_MS = 5_000;

type TypingSource = "telegram" | "signal" | "whatsapp";

interface TypingChannel {
  refreshIntervalMs: number;
  show(): Promise<void>;
  clear(): Promise<void>;
}

// Every show and clear call runs through this one chain so they never overlap.
// The queue processes one turn at a time, so a single chain is enough to order
// turn N's clear before turn N+1's show, and it stops a slow show from landing
// after a later clear and re-showing the indicator.
let typingChain: Promise<void> = Promise.resolve();

function isTypingSource(source: string | undefined): source is TypingSource {
  return source === "telegram" || source === "signal" || source === "whatsapp";
}

// Every indicator shares one serial chain, so a channel call that never settles
// (WhatsApp's sendPresenceUpdate has no timeout of its own) would stall every
// later show and clear for the rest of the process lifetime. Racing each step
// against a timer turns a stuck call into a logged failure and lets the chain
// move on. The HTTP calls keep their own AbortSignal timeouts; this is the
// backstop for calls that are not HTTP, or that ignore their signal.
function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject): void => {
    timer = setTimeout((): void => {
      reject(new Error(`typing step did not settle within ${TYPING_STEP_TIMEOUT_MS} ms`));
    }, TYPING_STEP_TIMEOUT_MS);
    // A stuck indicator must never hold the process open during shutdown.
    timer.unref();
  });

  return Promise.race([promise, timeout]).finally((): void => {
    clearTimeout(timer);
  });
}

function createTypingChannel(
  source: TypingSource,
  sender: string,
  config: Config,
): TypingChannel | undefined {
  switch (source) {
    case "telegram": {
      const botToken = config.telegram?.botToken;
      if (botToken === undefined) {
        return undefined;
      }
      return {
        refreshIntervalMs: TELEGRAM_REFRESH_INTERVAL_MS,
        show: async (): Promise<void> => sendTelegramTyping(botToken, sender),
        // Telegram has no explicit "stop typing" call: the client clears the
        // indicator by itself after a few seconds, so dropping the refresh timer
        // is all that is needed.
        clear: async (): Promise<void> => {},
      };
    }
    case "signal":
      return {
        refreshIntervalMs: SIGNAL_REFRESH_INTERVAL_MS,
        show: async (): Promise<void> => sendSignalTyping(sender, false),
        clear: async (): Promise<void> => sendSignalTyping(sender, true),
      };
    case "whatsapp":
      return {
        refreshIntervalMs: WHATSAPP_REFRESH_INTERVAL_MS,
        show: async (): Promise<void> => sendWhatsappPresence(sender, "composing"),
        clear: async (): Promise<void> => sendWhatsappPresence(sender, "paused"),
      };
  }
}

export function startTypingIndicator(
  source: string | undefined,
  sender: string | undefined,
  config: Config,
  participant: Participant | undefined,
  addressedToBot: boolean | undefined,
): () => void {
  if (!isTypingSource(source) || sender === undefined) {
    log.debug("[stavrobot] typing indicator skipped: source is not a chat source or sender is missing:", { source, hasSender: sender !== undefined });
    return () => {};
  }
  // Only a group message that addresses the bot gets answered, so only that
  // message may show the bot typing to the whole group.
  if (participant !== undefined && addressedToBot !== true) {
    log.debug(`[stavrobot] ${source} typing indicator skipped: group message is not addressed to the bot`, { chatId: sender });
    return () => {};
  }

  const channel = createTypingChannel(source, sender, config);
  if (channel === undefined) {
    log.debug(`[stavrobot] ${source} typing indicator skipped: channel is not configured`, { chatId: sender });
    return () => {};
  }

  // The indicator is cosmetic, so its calls must never fail, delay or retry the
  // turn. This is a deliberate exception to the rule against defensive catches.
  const reportError = (error: unknown): void => {
    log.warn(
      `[stavrobot] ${source} typing indicator failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  };

  let stopped = false;
  let showPending = false;

  const enqueue = (step: () => Promise<void>): void => {
    // Nothing awaits typing calls, so errors are caught here to keep the chain
    // usable for the calls queued after the failed one.
    typingChain = typingChain
      .then((): Promise<void> => withTimeout(step()))
      .catch(reportError);
  };

  const show = (): void => {
    // A refresh tick while a show is still pending would only queue a call that
    // the channel does not need.
    if (stopped || showPending) {
      return;
    }
    showPending = true;
    enqueue(async (): Promise<void> => {
      try {
        // Checked when the step finally runs, not when it was queued: stop()
        // may have been called while this show waited behind an earlier call.
        if (stopped) {
          return;
        }
        await channel.show();
      } finally {
        showPending = false;
      }
    });
  };

  show();
  const timer = setInterval(show, channel.refreshIntervalMs);
  // A running indicator must never hold the process open during shutdown.
  timer.unref();
  log.debug(`[stavrobot] ${source} typing indicator started:`, { chatId: sender, refreshIntervalMs: channel.refreshIntervalMs });

  return (): void => {
    stopped = true;
    clearInterval(timer);
    log.debug(`[stavrobot] ${source} typing indicator stopped:`, { chatId: sender });
    enqueue((): Promise<void> => channel.clear());
  };
}
