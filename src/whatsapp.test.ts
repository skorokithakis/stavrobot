import type http from "http";
import { afterEach, describe, expect, it, vi } from "vitest";

type Listener = (update: Record<string, unknown>) => void;

const listeners: Listener[] = [];

vi.mock("@whiskeysockets/baileys", () => ({
  DisconnectReason: { loggedOut: 401 },
  downloadMediaMessage: vi.fn(),
  useMultiFileAuthState: vi.fn().mockResolvedValue({ state: {}, saveCreds: vi.fn() }),
  makeWASocket: vi.fn(() => ({
    ev: {
      on(event: string, listener: Listener): void {
        if (event === "connection.update") {
          listeners.push(listener);
        }
      },
    },
  })),
}));
vi.mock("qrcode-terminal", () => ({ default: { generate: vi.fn() } }));

import { handleGetWhatsappRequest } from "./whatsapp-page.js";
import { initializeWhatsApp } from "./whatsapp.js";

function readStatus(): { status: string; qrSvg?: string } {
  let body = "";
  const response = {
    writeHead(_status: number, headers: Record<string, string>): void {
      expect(headers["Cache-Control"]).toBe("no-store");
    },
    end(content: string): void {
      body = content;
    },
  } as unknown as http.ServerResponse;
  handleGetWhatsappRequest(response);
  return JSON.parse(body) as { status: string; qrSvg?: string };
}

function closed(statusCode: number): Record<string, unknown> {
  return { connection: "close", lastDisconnect: { error: { output: { statusCode } } } };
}

describe("WhatsApp link state", (): void => {
  afterEach((): void => {
    vi.useRealTimers();
  });

  // The state lives in the module, so the steps run as one connection history.
  it("offers a code only while it can be scanned", async (): Promise<void> => {
    vi.useFakeTimers();
    await initializeWhatsApp({});

    listeners[0]({ qr: "dummy-code" });
    expect(readStatus().status).toBe("waiting_for_scan");
    expect(readStatus().qrSvg).toContain("<svg");
    expect(JSON.stringify(readStatus())).not.toContain("dummy-code");

    listeners[0](closed(408));
    expect(readStatus()).toEqual({ status: "connecting" });

    await vi.runOnlyPendingTimersAsync();
    listeners[0]({ qr: "stale-code" });
    expect(readStatus()).toEqual({ status: "connecting" });

    listeners[1]({ qr: "dummy-code" });
    listeners[1]({ isNewLogin: true, qr: undefined });
    listeners[1]({ qr: "late-code" });
    expect(readStatus()).toEqual({ status: "connecting" });

    listeners[1]({ connection: "open" });
    expect(readStatus()).toEqual({ status: "connected" });

    listeners[1](closed(401));
    expect(readStatus()).toEqual({ status: "logged_out" });
  });

  it("reports that it gave up after the retry limit", async (): Promise<void> => {
    vi.useFakeTimers();
    await initializeWhatsApp({});
    for (let attempt = 0; attempt < 11; attempt++) {
      listeners.at(-1)!(closed(408));
      await vi.runOnlyPendingTimersAsync();
    }
    expect(readStatus()).toEqual({ status: "gave_up" });
  });
});
