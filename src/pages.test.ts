import { describe, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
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

  it("rejects an invalid visibility before reaching the database", async () => {
    const pool = { query: vi.fn() } as unknown as Pool;
    const tool = createManagePagesTool(pool);

    const result = await tool.execute("call", { action: "upsert", path: "map", mimetype: "text/html", content: "<h1>x</h1>", visibility: "secret" });
    expect(result.details.message).toBe("Error: visibility must be 'private', 'protected', or 'public'.");
    expect(vi.mocked(pool.query)).not.toHaveBeenCalled();
  });
});

describe("manage_pages visibility and tokens", () => {
  it("returns visibility and token names without token hashes", async () => {
    const hash = "d".repeat(64);
    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [{
          path: "map",
          version: 2,
          mimetype: "text/html",
          data: "<h1>Map</h1>",
          visibility: "protected",
          tokens: { watch: hash },
          queries: null,
          mutations: null,
          headers: null,
          created_at: new Date("2026-01-01T00:00:00Z"),
        }],
        rowCount: 1,
      } as unknown as QueryResult),
    } as unknown as Pool;
    const tool = createManagePagesTool(pool);

    const result = await tool.execute("call", { action: "read", path: "map" });
    const parsed = JSON.parse(result.details.message) as { visibility: string; token_names: string[] };
    expect(parsed.visibility).toBe("protected");
    expect(parsed.token_names).toEqual(["watch"]);
    expect(result.details.message).not.toContain(hash);
  });

  it("creates a token once, inserts a new version with only its hash, and deletes it by name", async () => {
    const inserts: Array<{ values: unknown[] }> = [];
    let latest = {
      version: 3,
      mimetype: "text/html",
      data: Buffer.from("content"),
      visibility: "protected",
      tokens: {} as Record<string, string>,
      queries: null as Record<string, string> | null,
      mutations: null as Record<string, string> | null,
      headers: null as Record<string, string> | null,
    };
    const pool = {
      query: vi.fn().mockImplementation((text: string, values: unknown[] = []) => {
        if (typeof text === "string" && text.includes("SELECT version, mimetype, data, visibility, tokens")) {
          return Promise.resolve({ rows: [latest], rowCount: 1 } as unknown as QueryResult);
        }
        if (typeof text === "string" && text.includes("INSERT INTO pages")) {
          inserts.push({ values });
          latest = {
            ...latest,
            version: values[8] as number,
            tokens: JSON.parse(values[4] as string) as Record<string, string>,
          };
          return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
        }
        return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
      }),
    } as unknown as Pool;
    const tool = createManagePagesTool(pool);

    const created = await tool.execute("call", { action: "create_token", path: "map", token_name: "watch" });
    const match = created.details.message.match(/: ([A-Za-z0-9]+)$/);
    expect(match).not.toBeNull();
    const token = match?.[1] ?? "";
    expect(token).toMatch(/^[A-Za-z0-9]{22}$/);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].values[4]).toBe(JSON.stringify({ watch: createHash("sha256").update(token).digest("hex") }));
    expect(inserts[0].values[0]).toBe("map");
    expect(inserts[0].values[8]).toBe(4);
    expect(inserts[0].values[4]).not.toContain(token);
    expect(created.details.logMessage).toBeDefined();
    expect(created.details.logMessage).not.toContain(token);

    const duplicate = await tool.execute("call", { action: "create_token", path: "map", token_name: "watch" });
    expect(duplicate.details.message).toContain("already exists");
    expect(inserts).toHaveLength(1);

    const deleted = await tool.execute("call", { action: "delete_token", path: "map", token_name: "watch" });
    expect(deleted.details.message).toContain("deleted");
    expect(inserts).toHaveLength(2);
    expect(inserts[1].values[4]).toBe("{}");
    expect(inserts[1].values[8]).toBe(5);
  });
});
