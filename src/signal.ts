import { log } from "./log.js";
import { internalFetch } from "./internal-fetch.js";

interface SignalSendOptions {
  // Asks the bridge to skip its Markdown conversion, so the text reaches Signal
  // as it was sent. Meant for text built from values an agent was given rather
  // than text the agent wrote.
  plainText?: boolean;
  // The secret of an approval request, sent only with the notification of that
  // request. The bridge keeps it with the timestamp of the message it sent, so
  // that it can approve the request when the owner reacts to that message. The
  // secret must stay out of every log line.
  approvalSecret?: string;
}

async function requestSignalSend(recipient: string, message: string, options: SignalSendOptions): Promise<"ok" | "rate_limited"> {
  const response = await internalFetch("http://signal-bridge:8081/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      recipient,
      message,
      ...(options.plainText === true ? { plainText: true } : {}),
      ...(options.approvalSecret === undefined ? {} : { approvalSecret: options.approvalSecret }),
    }),
  });

  const responseText = await response.text();

  if (response.status === 429) {
    log.warn("[stavrobot] Signal send rate limited by bridge");
    return "rate_limited";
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

  log.debug("[stavrobot] Signal bridge response status:", response.status);
  return "ok";
}

export async function sendSignalMessage(recipient: string, message: string): Promise<"ok" | "rate_limited"> {
  log.debug("[stavrobot] sendSignalMessage called:", { recipient, messageLength: message.length });
  return requestSignalSend(recipient, message, {});
}

export async function sendSignalPlainTextMessage(
  recipient: string,
  message: string,
  options: Omit<SignalSendOptions, "plainText"> = {},
): Promise<"ok" | "rate_limited"> {
  log.debug("[stavrobot] sendSignalPlainTextMessage called:", { recipient, messageLength: message.length });
  return requestSignalSend(recipient, message, { ...options, plainText: true });
}

export async function sendSignalTyping(recipient: string, stop: boolean): Promise<void> {
  const response = await internalFetch("http://signal-bridge:8081/typing", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ recipient, stop }),
    // Typing calls share one serial chain, so a hung request would delay every
    // later show and clear; bound it so a stuck bridge cannot stall the chain.
    signal: AbortSignal.timeout(5_000),
  });

  const responseText = await response.text();

  if (!response.ok) {
    throw new Error(`Signal bridge typing error ${response.status}: ${responseText}`);
  }
}
