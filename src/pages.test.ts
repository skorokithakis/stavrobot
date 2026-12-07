import { describe, it, expect, vi } from "vitest";
import type { Pool, QueryResult } from "pg";
import { createManagePagesTool } from "./pages.js";

describe("manage_pages headers", () => {
  it("refuses headers the server owns and headers Node would reject", async () => {
    const queries: string[] = [];
    const pool = {
      query: vi.fn().mockImplementation((text: string) => {
        queries.push(text);
        return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
      }),
    } as unknown as Pool;
    const tool = createManagePagesTool(pool);

    const upsert = async (headers: Record<string, string>): Promise<string> => {
      const result = await tool.execute("call", { action: "upsert", path: "map", mimetype: "text/html", content: "<h1>x</h1>", headers });
      return result.details.message;
    };

    expect(await upsert({ "Content-Security-Policy": "default-src 'self'; img-src https://tiles.example.com" })).toBe("Page created at /pages/map");

    // Case-insensitive match, so different capitalisation cannot smuggle these in.
    for (const name of ["Content-Type", "content-length", "TRANSFER-ENCODING", "Trailer", "Connection", "Set-Cookie", "Service-Worker-Allowed"]) {
      expect(await upsert({ [name]: "x" })).toContain(`'${name}' header cannot be set on a page`);
    }
    expect(await upsert({ "Bad Name": "x" })).toMatch(/^Error: invalid header 'Bad Name'/);
    expect(await upsert({ "X-Map": "a\u0001b" })).toMatch(/^Error: invalid header 'X-Map'/);

    // Every refused call must have stopped before reaching the database: the one
    // accepted upsert made a select and an insert.
    expect(queries).toHaveLength(2);
  });
});
