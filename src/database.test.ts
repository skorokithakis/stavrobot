import { describe, it, expect, vi, beforeAll } from "vitest";
import type { Pool, QueryResult } from "pg";

// Mock config and log dependencies so the module loads without real infrastructure.
vi.mock("./config.js", () => ({
  loadPostgresConfig: vi.fn().mockReturnValue({}),
}));
vi.mock("./log.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("./toon.js", () => ({
  encodeToToon: vi.fn(),
}));
vi.mock("fs");

import fs from "fs";
import { resolveInterlocutor, seedOwner, seedCronEntries, upsertPage, deletePage, getPageByPath, getPageQueryByPath, getPageMutationByPath, readPage, listPageVersions, restorePageVersion, createPageToken, deletePageToken, readScratchpad, loadAllMemories, upsertMemory, deleteMemory, loadAllScratchpadTitles, upsertScratchpad, deleteScratchpad, saveCompaction, createCronEntry, listCronEntryIdsByScript } from "./database.js";
import type { OwnerConfig } from "./config.js";

// Seed the owner so getOwnerInterlocutorId() doesn't throw. The mock pool
// returns a stable owner ID of 42 for all tests in this file.
const OWNER_ID = 42;

beforeAll(async () => {
  const seedPool = {
    query: vi.fn().mockImplementation((text: string) => {
      if (typeof text === "string" && text.includes("INSERT INTO agents")) {
        return Promise.resolve({ rows: [{ id: 1 }], rowCount: 1 } as unknown as QueryResult);
      }
      if (typeof text === "string" && text.includes("SELECT id FROM interlocutors WHERE owner")) {
        return Promise.resolve({ rows: [{ id: OWNER_ID }], rowCount: 1 } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    }),
  } as unknown as Pool;
  const ownerConfig: OwnerConfig = { name: "Test Owner" };
  await seedOwner(seedPool, ownerConfig);
});

function makeMockPool(queryImpl: (text: string, values?: unknown[]) => Promise<QueryResult>): Pool {
  return {
    query: vi.fn().mockImplementation(queryImpl),
  } as unknown as Pool;
}

describe("resolveInterlocutor — email wildcard matching", () => {
  it("matches a wildcard pattern *@example.com against user@example.com", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [
          {
            interlocutor_id: 1,
            identity_id: 10,
            agent_id: 5,
            display_name: "Example Corp",
            identifier: "*@example.com",
            mentions_only: true,
          },
        ],
        rowCount: 1,
      } as unknown as QueryResult),
    );
    const result = await resolveInterlocutor(pool, "email", "user@example.com");
    expect(result).not.toBeNull();
    expect(result?.interlocutorId).toBe(1);
    expect(result?.identityId).toBe(10);
    expect(result?.agentId).toBe(5);
    expect(result?.displayName).toBe("Example Corp");
    expect(result?.mentionsOnly).toBe(true);
  });

  it("does not match *@example.com against user@other.com", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [
          {
            interlocutor_id: 1,
            identity_id: 10,
            agent_id: 5,
            display_name: "Example Corp",
            identifier: "*@example.com",
          },
        ],
        rowCount: 1,
      } as unknown as QueryResult),
    );
    // The SQL LIKE filter already excludes this, but we simulate a row being returned
    // to verify the application-level matchesEmailEntry check also rejects it.
    const result = await resolveInterlocutor(pool, "email", "user@other.com");
    expect(result).toBeNull();
  });

  it("returns null when the matched interlocutor has no agent_id", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [
          {
            interlocutor_id: 3,
            identity_id: 30,
            agent_id: null,
            display_name: "Unassigned",
            identifier: "*@example.com",
          },
        ],
        rowCount: 1,
      } as unknown as QueryResult),
    );
    const result = await resolveInterlocutor(pool, "email", "user@example.com");
    expect(result).toBeNull();
  });

  it("uses the first matching row when multiple identities match", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [
          {
            interlocutor_id: 4,
            identity_id: 40,
            agent_id: 8,
            display_name: "First",
            identifier: "*@example.com",
          },
          {
            interlocutor_id: 5,
            identity_id: 50,
            agent_id: 9,
            display_name: "Second",
            identifier: "user@example.com",
          },
        ],
        rowCount: 2,
      } as unknown as QueryResult),
    );
    const result = await resolveInterlocutor(pool, "email", "user@example.com");
    expect(result?.interlocutorId).toBe(4);
  });

  it("is case-insensitive when matching email patterns", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [
          {
            interlocutor_id: 6,
            identity_id: 60,
            agent_id: 11,
            display_name: "Case Test",
            identifier: "*@example.com",
          },
        ],
        rowCount: 1,
      } as unknown as QueryResult),
    );
    const result = await resolveInterlocutor(pool, "email", "User@EXAMPLE.COM");
    expect(result).not.toBeNull();
    expect(result?.interlocutorId).toBe(6);
  });
});

describe("resolveInterlocutor — non-email services (exact match)", () => {
  it("returns the interlocutor for an exact signal match", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [
          {
            interlocutor_id: 7,
            identity_id: 70,
            agent_id: 12,
            display_name: "Signal User",
            mentions_only: true,
          },
        ],
        rowCount: 1,
      } as unknown as QueryResult),
    );
    const result = await resolveInterlocutor(pool, "signal", "+1234567890");
    expect(result).not.toBeNull();
    expect(result?.interlocutorId).toBe(7);
    expect(result?.mentionsOnly).toBe(true);
  });

  it("returns null when the signal interlocutor has no agent_id", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [
          {
            interlocutor_id: 8,
            identity_id: 80,
            agent_id: null,
            display_name: "No Agent",
          },
        ],
        rowCount: 1,
      } as unknown as QueryResult),
    );
    const result = await resolveInterlocutor(pool, "signal", "+1234567890");
    expect(result).toBeNull();
  });
});

describe("seedCronEntries", () => {
  const readFileSyncMock = vi.mocked(fs.readFileSync);

  it("inserts a new cron entry when none exists", async () => {
    readFileSyncMock.mockReturnValue("do the nightly review");
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      // SELECT returns no existing rows.
      if (text.includes("SELECT")) {
        return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
    });

    await seedCronEntries(pool);

    const insertQuery = queries.find((q) => q.text.includes("INSERT INTO cron_entries"));
    expect(insertQuery).toBeDefined();
    expect(insertQuery?.values[0]).toBe(1);
    expect(insertQuery?.values[1]).toBe("0 3 * * *");
    expect(insertQuery?.values[2]).toBe("[nightly-review] do the nightly review");
  });

  it("updates an existing entry when the note has changed", async () => {
    readFileSyncMock.mockReturnValue("updated prompt text");
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      if (text.includes("SELECT")) {
        return Promise.resolve({
          rows: [{ id: 99, note: "[nightly-review] old prompt text" }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
    });

    await seedCronEntries(pool);

    const updateQuery = queries.find((q) => q.text.includes("UPDATE cron_entries"));
    expect(updateQuery).toBeDefined();
    expect(updateQuery?.values[0]).toBe("[nightly-review] updated prompt text");
    expect(updateQuery?.values[1]).toBe(99);
  });

  it("does not update when the note is already up to date", async () => {
    readFileSyncMock.mockReturnValue("same prompt");
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      if (text.includes("SELECT")) {
        // Return a matching up-to-date row for whichever marker is being queried.
        const likeParam = (values ?? [])[0] as string;
        const marker = likeParam.replace(/%$/, "");
        return Promise.resolve({
          rows: [{ id: 5, note: `${marker} same prompt` }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
    });

    await seedCronEntries(pool);

    const updateQuery = queries.find((q) => q.text.includes("UPDATE cron_entries"));
    expect(updateQuery).toBeUndefined();
    const insertQuery = queries.find((q) => q.text.includes("INSERT INTO cron_entries"));
    expect(insertQuery).toBeUndefined();
  });

  it("skips update when the existing note starts with the manual freeze prefix", async () => {
    readFileSyncMock.mockReturnValue("new prompt text");
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      if (text.includes("SELECT")) {
        // Return a manually-frozen row for whichever marker is being queried.
        const likeParam = (values ?? [])[0] as string;
        const marker = likeParam.replace(/%$/, "");
        return Promise.resolve({
          rows: [{ id: 7, note: `${marker}[manual] custom frozen note` }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
    });

    await seedCronEntries(pool);

    const updateQuery = queries.find((q) => q.text.includes("UPDATE cron_entries"));
    expect(updateQuery).toBeUndefined();
  });

  it("does not skip when [manual] appears in the note body but not as the freeze prefix", async () => {
    readFileSyncMock.mockReturnValue("new prompt text");
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      if (text.includes("SELECT")) {
        return Promise.resolve({
          rows: [{ id: 8, note: "[nightly-review] some [manual] note body" }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
    });

    await seedCronEntries(pool);

    // The note differs from the built note, so an update should be issued.
    const updateQuery = queries.find((q) => q.text.includes("UPDATE cron_entries"));
    expect(updateQuery).toBeDefined();
  });

  it("logs a warning and skips when the prompt file is missing", async () => {
    const enoentError = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    readFileSyncMock.mockImplementation(() => { throw enoentError; });
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    });

    await seedCronEntries(pool);

    // No DB writes should have occurred.
    const writeQuery = queries.find((q) => q.text.includes("INSERT") || q.text.includes("UPDATE"));
    expect(writeQuery).toBeUndefined();
  });

  it("re-throws non-ENOENT errors from readFileSync", async () => {
    const permissionError = Object.assign(new Error("EACCES"), { code: "EACCES" });
    readFileSyncMock.mockImplementation(() => { throw permissionError; });
    const pool = makeMockPool(() => Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult));

    await expect(seedCronEntries(pool)).rejects.toThrow("EACCES");
  });
});

describe("cron entry scripts", () => {
  it("stores and maps script and timeout_seconds", async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      return Promise.resolve({
        rows: [{
          id: 1,
          agent_id: 2,
          cron_expression: "0 9 * * *",
          fire_at: null,
          note: "Check site",
          script: "check",
          timeout_seconds: 45,
        }],
        rowCount: 1,
      } as unknown as QueryResult);
    });

    const entry = await createCronEntry(pool, 2, "0 9 * * *", null, "Check site", "check", 45);

    expect(entry).toEqual({
      id: 1,
      agentId: 2,
      cronExpression: "0 9 * * *",
      fireAt: null,
      note: "Check site",
      script: "check",
      timeoutSeconds: 45,
    });
    const insertQuery = queries.find((q) => q.text.includes("INSERT INTO cron_entries"));
    expect(insertQuery?.values).toEqual([2, "0 9 * * *", null, "Check site", "check", 45]);
  });

  it("lists the ids of cron entries that reference a script", async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      return Promise.resolve({
        rows: [{ id: 3 }, { id: 7 }],
        rowCount: 2,
      } as unknown as QueryResult);
    });

    expect(await listCronEntryIdsByScript(pool, "check")).toEqual([3, 7]);
    expect(queries[0].text).toContain("WHERE script = $1");
    expect(queries[0].values).toEqual(["check"]);
  });
});

describe("upsertPage — versioned inserts", () => {
  it("inserts version max+1 when existing rows are present", async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      if (text.includes("SELECT")) {
        return Promise.resolve({
          rows: [{ version: 3, mimetype: "text/html", data: Buffer.from("old"), visibility: "private", tokens: {}, queries: null }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
    });

    const result = await upsertPage(pool, "about", undefined, "<h1>New</h1>");

    expect(result).toBe("Page updated at /pages/about");
    const insertQuery = queries.find((q) => q.text.includes("INSERT INTO pages"));
    expect(insertQuery).toBeDefined();
    // version = 4 (max 3 + 1) is the last positional parameter.
    expect(insertQuery?.values[insertQuery.values.length - 1]).toBe(4);
  });

  it("carries forward mimetype, visibility, tokens, and mutations when not provided on update", async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const tokens = { watch: "a".repeat(64) };
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      if (text.includes("SELECT")) {
        return Promise.resolve({
          rows: [{
            version: 1,
            mimetype: "text/css",
            data: Buffer.from("body{}"),
            visibility: "protected",
            tokens,
            queries: null,
            mutations: { m: "UPDATE t SET x = 1" },
          }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
    });

    await upsertPage(pool, "style", undefined, "body { color: red; }");

    const insertQuery = queries.find((q) => q.text.includes("INSERT INTO pages"));
    expect(insertQuery).toBeDefined();
    // Parameter order: path, mimetype, data, visibility, tokens, queries, mutations, headers, version.
    expect(insertQuery?.values[1]).toBe("text/css");
    expect(insertQuery?.values[3]).toBe("protected");
    expect(insertQuery?.values[4]).toBe(JSON.stringify(tokens));
    expect(insertQuery?.values[6]).toBe(JSON.stringify({ m: "UPDATE t SET x = 1" }));
  });

  it.each(["private", "public"] as const)("clears tokens when visibility changes to %s", async (visibility) => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      if (text.includes("SELECT")) {
        return Promise.resolve({
          rows: [{
            version: 1,
            mimetype: "text/html",
            data: Buffer.from("content"),
            visibility: "protected",
            tokens: { watch: "a".repeat(64) },
            queries: null,
            mutations: null,
            headers: null,
          }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
    });

    await upsertPage(pool, "map", undefined, undefined, visibility);

    const insertQuery = queries.find((q) => q.text.includes("INSERT INTO pages"));
    expect(insertQuery?.values[3]).toBe(visibility);
    expect(insertQuery?.values[4]).toBe("{}");
  });
});

describe("upsertPage — empty data tombstones", () => {
  it("writes empty content as a private tombstone with no tokens", async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      if (text.includes("SELECT")) {
        return Promise.resolve({
          rows: [{
            version: 1,
            mimetype: "text/html",
            data: Buffer.from("content"),
            visibility: "protected",
            tokens: { watch: "a".repeat(64) },
            queries: null,
            mutations: null,
            headers: null,
          }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
    });

    await upsertPage(pool, "map", undefined, "", "protected");

    const insertQuery = queries.find((q) => q.text.includes("INSERT INTO pages"));
    expect(insertQuery?.values[3]).toBe("private");
    expect(insertQuery?.values[4]).toBe("{}");
  });

  it("forces a new page with empty content private even when visibility is protected", async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      if (text.includes("SELECT")) {
        return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
    });

    await upsertPage(pool, "map", "text/html", "", "protected");

    const insertQuery = queries.find((q) => q.text.includes("INSERT INTO pages"));
    expect(insertQuery?.values[3]).toBe("private");
  });
});

describe("deletePage — tombstone inserts", () => {
  it("inserts a tombstone with empty data and no tokens when the page exists", async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      if (text.includes("SELECT")) {
        return Promise.resolve({
          rows: [{ version: 2, mimetype: "text/html", data: Buffer.from("content"), visibility: "protected", tokens: { watch: "a".repeat(64) }, queries: null }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
    });

    const deleted = await deletePage(pool, "about");

    expect(deleted).toBe(true);
    const insertQuery = queries.find((q) => q.text.includes("INSERT INTO pages"));
    expect(insertQuery).toBeDefined();
    expect(insertQuery?.text).toContain("'private', '{}'");
    // version = 3 (max 2 + 1).
    expect(insertQuery?.values[insertQuery.values.length - 1]).toBe(3);
  });

  it("returns false when the latest version is already a tombstone", async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      if (text.includes("SELECT")) {
        return Promise.resolve({
          rows: [{ version: 3, mimetype: "text/html", data: Buffer.alloc(0), visibility: "private", tokens: {}, queries: null }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
    });

    const deleted = await deletePage(pool, "about");

    expect(deleted).toBe(false);
    const insertQuery = queries.find((q) => q.text.includes("INSERT INTO pages"));
    expect(insertQuery).toBeUndefined();
  });
});

describe("getPageByPath — versioned reads", () => {
  it("returns null when the latest version is a tombstone (empty data)", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [{ mimetype: "text/html", data: Buffer.alloc(0), visibility: "private", tokens: {}, queries: null }],
        rowCount: 1,
      } as unknown as QueryResult),
    );

    const page = await getPageByPath(pool, "about");

    expect(page).toBeNull();
  });

  it("returns the page when the latest version has non-empty data", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [{ mimetype: "text/html", data: Buffer.from("<h1>Hi</h1>"), visibility: "public", tokens: {}, queries: null }],
        rowCount: 1,
      } as unknown as QueryResult),
    );

    const page = await getPageByPath(pool, "about");

    expect(page).not.toBeNull();
    expect(page?.mimetype).toBe("text/html");
    expect(page?.visibility).toBe("public");
  });
});

describe("getPageQueryByPath — versioned reads", () => {
  it("returns null when the latest version is a tombstone (empty data)", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [{ query: "SELECT 1", visibility: "private", tokens: {}, data: Buffer.alloc(0) }],
        rowCount: 1,
      } as unknown as QueryResult),
    );

    const result = await getPageQueryByPath(pool, "about", "myquery");

    expect(result).toBeNull();
  });

  it("returns the query when the latest version has non-empty data", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [{ query: "SELECT 1", visibility: "public", tokens: {}, data: Buffer.from("content") }],
        rowCount: 1,
      } as unknown as QueryResult),
    );

    const result = await getPageQueryByPath(pool, "about", "myquery");

    expect(result).not.toBeNull();
    expect(result?.query).toBe("SELECT 1");
    expect(result?.visibility).toBe("public");
  });

  it("returns the page row with a null query so the handler can authenticate first", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [{ query: null, visibility: "protected", tokens: { watch: "hash" }, data: Buffer.from("content") }],
        rowCount: 1,
      } as unknown as QueryResult),
    );

    const result = await getPageQueryByPath(pool, "about", "missing");

    expect(result).not.toBeNull();
    expect(result?.query).toBeNull();
    expect(result?.visibility).toBe("protected");
  });
});

describe("getPageMutationByPath — versioned reads", () => {
  it("returns null when the latest version is a tombstone (empty data)", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [{ mutation: "UPDATE t SET x = 1", visibility: "private", tokens: {}, data: Buffer.alloc(0) }],
        rowCount: 1,
      } as unknown as QueryResult),
    );

    const result = await getPageMutationByPath(pool, "about", "mymutation");

    expect(result).toBeNull();
  });

  it("returns the page row with a null mutation so the handler can authenticate first", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [{ mutation: null, visibility: "protected", tokens: { watch: "hash" }, data: Buffer.from("content") }],
        rowCount: 1,
      } as unknown as QueryResult),
    );

    const result = await getPageMutationByPath(pool, "about", "mymutation");

    expect(result).not.toBeNull();
    expect(result?.mutation).toBeNull();
    expect(result?.visibility).toBe("protected");
  });

  it("returns the mutation and visibility when the latest version has non-empty data", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [{ mutation: "UPDATE t SET x = 1", visibility: "protected", tokens: {}, data: Buffer.from("content") }],
        rowCount: 1,
      } as unknown as QueryResult),
    );

    const result = await getPageMutationByPath(pool, "about", "mymutation");

    expect(result).not.toBeNull();
    expect(result?.mutation).toBe("UPDATE t SET x = 1");
    expect(result?.visibility).toBe("protected");
  });
});

describe("readPage", () => {
  it("returns the latest version and token names without token hashes", async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const createdAt = new Date("2026-01-01T00:00:00Z");
    const hash = "b".repeat(64);
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      return Promise.resolve({
        rows: [{
          path: "about",
          version: 3,
          mimetype: "text/html",
          data: "<h1>About</h1>",
          visibility: "protected",
          tokens: { watch: hash },
          queries: null,
          created_at: createdAt,
        }],
        rowCount: 1,
      } as unknown as QueryResult);
    });

    const result = await readPage(pool, "about");

    expect(result).not.toBeNull();
    expect(result?.version).toBe(3);
    expect(result?.data).toBe("<h1>About</h1>");
    expect(result?.mimetype).toBe("text/html");
    expect(result?.visibility).toBe("protected");
    expect(result?.tokenNames).toEqual(["watch"]);
    expect(JSON.stringify(result)).not.toContain(hash);
    expect(result?.createdAt).toBe(createdAt);
    // Should use ORDER BY version DESC LIMIT 1 (no version filter).
    const query = queries[0];
    expect(query.text).toMatch(/ORDER BY version DESC LIMIT 1/);
    expect(query.values).toEqual(["about"]);
  });

  it("fetches a specific version when version is provided", async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      queries.push({ text, values: values ?? [] });
      return Promise.resolve({
        rows: [{
          path: "about",
          version: 2,
          mimetype: "text/html",
          data: "<h1>Old</h1>",
          visibility: "public",
          tokens: {},
          queries: null,
          created_at: new Date(),
        }],
        rowCount: 1,
      } as unknown as QueryResult);
    });

    const result = await readPage(pool, "about", 2);

    expect(result).not.toBeNull();
    expect(result?.version).toBe(2);
    // Should filter by version, not use ORDER BY.
    const query = queries[0];
    expect(query.text).toMatch(/version = \$2/);
    expect(query.values).toEqual(["about", 2]);
  });

  it("returns tombstone versions (empty data) without filtering them out", async () => {
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [{
          path: "about",
          version: 4,
          mimetype: "text/html",
          data: "",
          visibility: "private",
          tokens: {},
          queries: null,
          created_at: new Date(),
        }],
        rowCount: 1,
      } as unknown as QueryResult),
    );

    const result = await readPage(pool, "about");

    expect(result).not.toBeNull();
    expect(result?.data).toBe("");
  });
});

describe("listPageVersions", () => {
  it("returns versions ordered by version descending with isEmpty flag", async () => {
    const date1 = new Date("2026-01-03T00:00:00Z");
    const date2 = new Date("2026-01-02T00:00:00Z");
    const date3 = new Date("2026-01-01T00:00:00Z");
    const pool = makeMockPool(() =>
      Promise.resolve({
        rows: [
          { version: 3, created_at: date1, data: Buffer.alloc(0) },
          { version: 2, created_at: date2, data: Buffer.from("content") },
          { version: 1, created_at: date3, data: Buffer.from("old") },
        ],
        rowCount: 3,
      } as unknown as QueryResult),
    );

    const result = await listPageVersions(pool, "about");

    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ version: 3, createdAt: date1, isEmpty: true });
    expect(result[1]).toEqual({ version: 2, createdAt: date2, isEmpty: false });
    expect(result[2]).toEqual({ version: 1, createdAt: date3, isEmpty: false });
  });
});

describe("restorePageVersion", () => {
  it("returns an error when the specified version does not exist", async () => {
    const pool = makeMockPool((text) => {
      if (text.includes("SELECT mimetype")) {
        return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    });

    const result = await restorePageVersion(pool, "about", 99);

    expect(result).toMatch(/not found/);
    expect(result).toMatch(/version 99/);
  });

  it("keeps the current visibility and tokens while restoring other fields", async () => {
    const insertedRows: Array<{ text: string; values: unknown[] }> = [];
    const tokens = { watch: "c".repeat(64) };
    const pool = makeMockPool((text, values) => {
      if (text.includes("SELECT mimetype")) {
        return Promise.resolve({
          rows: [{ mimetype: "text/html", data: Buffer.from("<h1>Old</h1>"), queries: null }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      if (text.includes("SELECT version, visibility, tokens")) {
        return Promise.resolve({
          rows: [{ version: 3, visibility: "protected", tokens }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      if (text.includes("INSERT INTO pages")) {
        insertedRows.push({ text, values: values ?? [] });
        return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    });

    const result = await restorePageVersion(pool, "about", 2);

    expect(result).toMatch(/restored from version 2 as version 4/);
    expect(insertedRows).toHaveLength(1);
    // version = latest(3) + 1 = 4 is the last positional parameter.
    expect(insertedRows[0].values[insertedRows[0].values.length - 1]).toBe(4);
    // mimetype carried from source.
    expect(insertedRows[0].values[1]).toBe("text/html");
    // Current visibility and tokens are kept rather than taken from the source.
    expect(insertedRows[0].values[3]).toBe("protected");
    expect(insertedRows[0].values[4]).toBe(JSON.stringify(tokens));
  });

  it("restores a deleted page as private with no tokens", async () => {
    const insertedRows: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      if (text.includes("SELECT mimetype")) {
        return Promise.resolve({
          rows: [{ mimetype: "text/html", data: Buffer.from("content"), queries: null }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      if (text.includes("SELECT version, visibility, tokens")) {
        return Promise.resolve({
          rows: [{ version: 4, visibility: "private", tokens: {} }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      if (text.includes("INSERT INTO pages")) {
        insertedRows.push({ text, values: values ?? [] });
        return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    });

    const result = await restorePageVersion(pool, "about", 1);

    expect(result).toMatch(/version 1/);
    expect(insertedRows[0].values[3]).toBe("private");
    expect(insertedRows[0].values[4]).toBe("{}");
    expect(insertedRows[0].values[insertedRows[0].values.length - 1]).toBe(5);
  });

  it("restoring a tombstone version leaves the page private with no tokens", async () => {
    const insertedRows: Array<{ text: string; values: unknown[] }> = [];
    const pool = makeMockPool((text, values) => {
      if (text.includes("SELECT mimetype")) {
        return Promise.resolve({
          rows: [{ mimetype: "text/html", data: Buffer.alloc(0), queries: null }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      if (text.includes("SELECT version, visibility, tokens")) {
        return Promise.resolve({
          rows: [{ version: 5, visibility: "protected", tokens: { watch: "a".repeat(64) } }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      if (text.includes("INSERT INTO pages")) {
        insertedRows.push({ text, values: values ?? [] });
        return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    });

    const result = await restorePageVersion(pool, "about", 4);

    expect(result).toMatch(/version 4/);
    expect(insertedRows[0].values[3]).toBe("private");
    expect(insertedRows[0].values[4]).toBe("{}");
  });
});

describe("page token storage", () => {
  interface LatestPage {
    version: number;
    mimetype: string;
    data: Buffer;
    visibility: "private" | "protected" | "public";
    tokens: Record<string, string>;
    queries: Record<string, string> | null;
    mutations: Record<string, string> | null;
    headers: Record<string, string> | null;
  }

  function makeTokenPool(initial: LatestPage): { pool: Pool; inserts: Array<{ text: string; values: unknown[] }>; getLatest: () => LatestPage } {
    const inserts: Array<{ text: string; values: unknown[] }> = [];
    let latest = initial;
    const pool = makeMockPool((text, values) => {
      if (text.includes("SELECT version, mimetype, data, visibility, tokens")) {
        return Promise.resolve({ rows: [latest], rowCount: 1 } as unknown as QueryResult);
      }
      if (text.includes("INSERT INTO pages")) {
        const insertValues = values ?? [];
        inserts.push({ text, values: insertValues });
        latest = {
          version: insertValues[8] as number,
          mimetype: insertValues[1] as string,
          data: insertValues[2] as Buffer,
          visibility: insertValues[3] as "private" | "protected" | "public",
          tokens: JSON.parse(insertValues[4] as string) as Record<string, string>,
          queries: insertValues[5] === null ? null : JSON.parse(insertValues[5] as string) as Record<string, string>,
          mutations: insertValues[6] === null ? null : JSON.parse(insertValues[6] as string) as Record<string, string>,
          headers: insertValues[7] === null ? null : JSON.parse(insertValues[7] as string) as Record<string, string>,
        };
        return Promise.resolve({ rows: [], rowCount: 1 } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    });
    return { pool, inserts, getLatest: () => latest };
  }

  it("inserts a new version copying the latest page with the new token map and refuses duplicates", async () => {
    const initial: LatestPage = {
      version: 2,
      mimetype: "text/html",
      data: Buffer.from("content"),
      visibility: "protected",
      tokens: {},
      queries: { q: "SELECT 1" },
      mutations: { m: "UPDATE t SET x = 1" },
      headers: { "X-Test": "1" },
    };
    const { pool, inserts } = makeTokenPool(initial);

    expect(await createPageToken(pool, "map", "watch", "a".repeat(64))).toBe("created");
    expect(inserts).toHaveLength(1);
    expect(inserts[0].values).toEqual([
      "map",
      "text/html",
      initial.data,
      "protected",
      JSON.stringify({ watch: "a".repeat(64) }),
      JSON.stringify({ q: "SELECT 1" }),
      JSON.stringify({ m: "UPDATE t SET x = 1" }),
      JSON.stringify({ "X-Test": "1" }),
      3,
    ]);
    expect(await createPageToken(pool, "map", "watch", "b".repeat(64))).toBe("token_exists");
    expect(inserts).toHaveLength(1);
  });

  it("refuses to create a token unless the page exists and is protected", async () => {
    const { pool } = makeTokenPool({
      version: 1,
      mimetype: "text/html",
      data: Buffer.from("content"),
      visibility: "private",
      tokens: {},
      queries: null,
      mutations: null,
      headers: null,
    });

    expect(await createPageToken(pool, "map", "watch", "a".repeat(64))).toBe("not_protected");

    const missingPool = makeMockPool(() =>
      Promise.resolve({
        rows: [{
          version: 1,
          mimetype: "text/html",
          data: Buffer.alloc(0),
          visibility: "protected",
          tokens: {},
          queries: null,
          mutations: null,
          headers: null,
        }],
        rowCount: 1,
      } as unknown as QueryResult),
    );
    expect(await createPageToken(missingPool, "map", "watch", "a".repeat(64))).toBe("page_not_found");
  });

  it("deletes a token by inserting a new version and reports an unknown name", async () => {
    const initial: LatestPage = {
      version: 3,
      mimetype: "text/html",
      data: Buffer.from("content"),
      visibility: "protected",
      tokens: { watch: "a".repeat(64), phone: "b".repeat(64) },
      queries: null,
      mutations: null,
      headers: null,
    };
    const { pool, inserts } = makeTokenPool(initial);

    expect(await deletePageToken(pool, "map", "missing")).toBe("token_not_found");
    expect(inserts).toHaveLength(0);
    expect(await deletePageToken(pool, "map", "watch")).toBe("deleted");
    expect(inserts).toHaveLength(1);
    expect(inserts[0].values[4]).toBe(JSON.stringify({ phone: "b".repeat(64) }));
    expect(inserts[0].values[8]).toBe(4);
  });
});

describe("per-agent knowledge scoping", () => {
  it.each([
    {
      operation: "loadAllMemories",
      run: (pool: Pool) => loadAllMemories(pool, 2),
      rows: [],
      sqlFragment: "WHERE agent_id = $1",
      values: [2],
      result: [],
    },
    {
      operation: "upsertMemory insert",
      run: (pool: Pool) => upsertMemory(pool, 2, undefined, "A fact."),
      rows: [{ id: 5 }],
      sqlFragment: "INSERT INTO memories (agent_id, content)",
      values: [2, "A fact."],
      result: { id: 5, rowCount: 1 },
    },
    {
      operation: "upsertMemory update",
      run: (pool: Pool) => upsertMemory(pool, 2, 7, "Changed."),
      rows: [],
      sqlFragment: "WHERE id = $2 AND agent_id = $3",
      values: ["Changed.", 7, 2],
      result: { id: 7, rowCount: 0 },
    },
    {
      operation: "deleteMemory",
      run: (pool: Pool) => deleteMemory(pool, 2, 7),
      rows: [],
      sqlFragment: "WHERE id = $1 AND agent_id = $2",
      values: [7, 2],
      result: 0,
    },
    {
      operation: "loadAllScratchpadTitles",
      run: (pool: Pool) => loadAllScratchpadTitles(pool, 2),
      rows: [],
      sqlFragment: "WHERE agent_id = $1",
      values: [2],
      result: [],
    },
    {
      operation: "upsertScratchpad insert",
      run: (pool: Pool) => upsertScratchpad(pool, 2, undefined, "Title", "Body"),
      rows: [{ id: 9 }],
      sqlFragment: "INSERT INTO scratchpad (agent_id, title, body)",
      values: [2, "Title", "Body"],
      result: { id: 9, rowCount: 1 },
    },
    {
      operation: "upsertScratchpad update",
      run: (pool: Pool) => upsertScratchpad(pool, 2, 9, "Title", "Body"),
      rows: [],
      sqlFragment: "WHERE id = $3 AND agent_id = $4",
      values: ["Title", "Body", 9, 2],
      result: { id: 9, rowCount: 0 },
    },
    {
      operation: "deleteScratchpad",
      run: (pool: Pool) => deleteScratchpad(pool, 2, 9),
      rows: [],
      sqlFragment: "WHERE id = $1 AND agent_id = $2",
      values: [9, 2],
      result: 0,
    },
    {
      operation: "readScratchpad",
      run: (pool: Pool) => readScratchpad(pool, 2, 3),
      rows: [{ id: 3, title: "Test", body: "Body text." }],
      sqlFragment: "agent_id = $2",
      values: [3, 2],
      result: { id: 3, title: "Test", body: "Body text." },
    },
  ])("scopes $operation to the owner agent", async ({ run, rows, sqlFragment, values, result }) => {
    let capturedText: string | undefined;
    let capturedValues: unknown[] | undefined;
    const pool = makeMockPool((text, queryValues) => {
      capturedText = text;
      capturedValues = queryValues;
      return Promise.resolve({ rows, rowCount: rows.length } as unknown as QueryResult);
    });

    const actual = await run(pool);

    expect(capturedText).toContain(sqlFragment);
    expect(capturedValues).toEqual(values);
    expect(actual).toEqual(result);
  });
});

describe("saveCompaction — keeps only the latest row per agent", () => {
  interface RecordedQuery {
    text: string;
    values?: unknown[];
  }

  function makeTransactionalPool(options: { failOnDelete?: boolean } = {}): {
    pool: Pool;
    queries: RecordedQuery[];
    released: () => boolean;
  } {
    const queries: RecordedQuery[] = [];
    let released = false;
    const client = {
      query: vi.fn().mockImplementation((text: string, values?: unknown[]) => {
        queries.push({ text, values });
        if (text.includes("INSERT INTO compactions")) {
          return Promise.resolve({ rows: [{ id: 99 }], rowCount: 1 } as unknown as QueryResult);
        }
        if (text.includes("DELETE FROM compactions")) {
          if (options.failOnDelete === true) {
            return Promise.reject(new Error("delete failed"));
          }
          return Promise.resolve({ rows: [], rowCount: 2 } as unknown as QueryResult);
        }
        return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
      }),
      release: vi.fn().mockImplementation(() => {
        released = true;
      }),
    };
    const pool = {
      connect: vi.fn().mockResolvedValue(client),
    } as unknown as Pool;
    return { pool, queries, released: () => released };
  }

  it("inserts the new row and deletes older rows for the same agent inside one transaction", async () => {
    const { pool, queries, released } = makeTransactionalPool();

    await saveCompaction(pool, "a summary", 10, 3);

    const statements = queries.map((query) => query.text);
    expect(statements[0]).toBe("BEGIN");
    expect(statements[1]).toMatch(/INSERT INTO compactions/);
    expect(statements[2]).toMatch(/DELETE FROM compactions/);
    expect(statements[3]).toBe("COMMIT");

    // The delete keeps the freshly inserted row and is scoped to this agent.
    const deleteQuery = queries.find((query) => query.text.includes("DELETE FROM compactions"));
    expect(deleteQuery?.values).toEqual([3, 99]);
    expect(released()).toBe(true);
  });

  it("rolls back and releases the client when the delete fails", async () => {
    const { pool, queries, released } = makeTransactionalPool({ failOnDelete: true });

    await expect(saveCompaction(pool, "a summary", 10, 3)).rejects.toThrow("delete failed");

    expect(queries.some((query) => query.text === "ROLLBACK")).toBe(true);
    expect(queries.some((query) => query.text === "COMMIT")).toBe(false);
    expect(released()).toBe(true);
  });

  it("rejects an empty summary before touching the database", async () => {
    const { pool, queries } = makeTransactionalPool();

    await expect(saveCompaction(pool, "   ", 10, 3)).rejects.toThrow(/must not be empty/);

    expect(queries).toHaveLength(0);
  });
});
