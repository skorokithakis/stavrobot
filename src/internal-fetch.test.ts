import http from "http";
import type { AddressInfo } from "net";

import { describe, it, expect, afterEach, beforeEach } from "vitest";

import { initInternalFetch, internalHttpRequest } from "./internal-fetch.js";

const servers: http.Server[] = [];

function startServer(handler: http.RequestListener): Promise<string> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

beforeEach(() => {
  initInternalFetch("test-password");
});

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop() as http.Server;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("internalHttpRequest", () => {
  it("sends the internal auth header, method and body, and returns the response", async () => {
    let seenAuthorization: string | undefined;
    let seenMethod: string | undefined;
    let seenBody = "";
    const baseUrl = await startServer((request, response) => {
      seenAuthorization = request.headers["authorization"];
      seenMethod = request.method;
      request.on("data", (chunk: Buffer) => {
        seenBody += chunk.toString("utf-8");
      });
      request.on("end", () => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ok: true }));
      });
    });

    const result = await internalHttpRequest(`${baseUrl}/scripts/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "check" }),
      timeoutMs: 5000,
    });

    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ ok: true });
    expect(seenAuthorization).toBe(`Basic ${Buffer.from(":test-password").toString("base64")}`);
    expect(seenMethod).toBe("POST");
    expect(seenBody).toBe(JSON.stringify({ name: "check" }));
  });

  it("destroys the request when the caller's timeout expires", async () => {
    const baseUrl = await startServer(() => undefined);

    await expect(
      internalHttpRequest(`${baseUrl}/scripts/run`, { method: "POST", timeoutMs: 50 }),
    ).rejects.toThrow("timed out");
  });
});
