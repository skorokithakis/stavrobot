import { log } from "./log.js";
import { internalFetch } from "./internal-fetch.js";

export async function sendSignalMessage(recipient: string, message: string): Promise<"ok" | "rate_limited"> {
  log.debug("[stavrobot] sendSignalMessage called:", { recipient, messageLength: message.length });

  const response = await internalFetch("http://signal-bridge:8081/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ recipient, message }),
  });

  const responseText = await response.text();

  if (response.status === 429) {
    log.warn("[stavrobot] sendSignalMessage rate limited by bridge");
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

  log.debug("[stavrobot] sendSignalMessage bridge response status:", response.status);
  return "ok";
}

export async function sendSignalTyping(recipient: string, stop: boolean): Promise<void> {
  log.debug("[stavrobot] sendSignalTyping called:", { recipient, stop });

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

  log.debug("[stavrobot] sendSignalTyping bridge response status:", response.status);
}
