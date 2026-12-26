import { afterEach, describe, expect, it, vi } from "vitest";
import { postCallback } from "./script-runner.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("postCallback", () => {
  it("retries a truncated body and an error body on a 200 response", async () => {
    vi.useFakeTimers();
    const truncated = new ReadableStream({
      start(controller): void {
        controller.enqueue(new TextEncoder().encode("  "));
        controller.error(new TypeError("terminated"));
      },
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(truncated))
      .mockResolvedValueOnce(new Response('  {"error":"turn failed"}'))
      .mockResolvedValueOnce(new Response('  {"response":"done"}'));
    vi.stubGlobal("fetch", fetchMock);

    const pending = postCallback("plugin:test/tool", "result");
    await vi.runAllTimersAsync();
    await pending;

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
