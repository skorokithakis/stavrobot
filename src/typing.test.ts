import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "./config.js";

vi.mock("./signal.js", () => ({ sendSignalTyping: vi.fn() }));
vi.mock("./telegram-api.js", () => ({ sendTelegramTyping: vi.fn() }));
vi.mock("./whatsapp-api.js", () => ({ sendWhatsappPresence: vi.fn() }));

import { sendSignalTyping } from "./signal.js";
import { startTypingIndicator } from "./typing.js";

const mockSendSignalTyping = vi.mocked(sendSignalTyping);
const stubConfig = {} as unknown as Config;

describe("typing indicator ordering", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends the clear after a slow show and never shows again afterwards", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    let resolveShow!: () => void;
    let showStarted = false;
    mockSendSignalTyping.mockImplementation((_recipient: string, stop: boolean): Promise<void> => {
      events.push(stop ? "clear" : "show");
      if (stop || showStarted) {
        return Promise.resolve();
      }
      showStarted = true;
      return new Promise<void>((resolve) => {
        resolveShow = (): void => {
          resolve();
        };
      });
    });

    const stopTyping = startTypingIndicator("signal", "+1234567890", stubConfig, undefined, undefined);

    // The first show has not resolved yet, so the refresh tick must be skipped
    // rather than queued behind it.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events).toEqual(["show"]);

    stopTyping();
    // The clear waits for the in-flight show, so it must not be sent yet.
    expect(events).toEqual(["show"]);

    resolveShow();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(events).toEqual(["show", "clear"]);
  });
});
