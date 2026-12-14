import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Pool, QueryResult } from "pg";

vi.mock("./embeddings.js", async () => {
  const actual = await vi.importActual<typeof import("./embeddings.js")>("./embeddings.js");
  return {
    fetchEmbeddings: vi.fn(),
    extractText: vi.fn().mockImplementation((content: unknown) => {
      if (typeof content === "string") return content;
      return "";
    }),
    AUTO_SEARCH_BLOCK_HEADER: actual.AUTO_SEARCH_BLOCK_HEADER,
    stripAutoSearchBlock: actual.stripAutoSearchBlock,
  };
});
vi.mock("./database.js", () => ({
  getMainAgentId: vi.fn().mockReturnValue(1),
  loadLatestCompaction: vi.fn(),
}));
vi.mock("./toon.js", () => ({
  encodeToToon: vi.fn().mockReturnValue(""),
}));
vi.mock("./log.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { AUTO_SEARCH_BLOCK_HEADER, fetchEmbeddings } from "./embeddings.js";
import { loadLatestCompaction } from "./database.js";
import { createSearchTool, runSearch } from "./search.js";
import type { EmbeddingsConfig } from "./config.js";

const fetchEmbeddingsMock = vi.mocked(fetchEmbeddings);
const loadLatestCompactionMock = vi.mocked(loadLatestCompaction);

beforeEach(() => {
  vi.clearAllMocks();
  // Default: no compaction exists.
  loadLatestCompactionMock.mockResolvedValue(null);
});

function makeMockPool(queryImpl: (text: string, values?: unknown[]) => Promise<QueryResult>): Pool {
  return {
    query: vi.fn().mockImplementation(queryImpl),
  } as unknown as Pool;
}

const isColumnDiscoveryQuery = (text: string): boolean => text.includes("information_schema");
const isFullTextMessageQuery = (text: string): boolean =>
  text.includes("FROM messages") && text.includes("m.role") && !text.includes("JOIN message_embeddings");
const isSemanticMessageQuery = (text: string): boolean =>
  text.includes("JOIN message_embeddings");

// Returns a pool where message queries return empty results.
// Used when a compaction is configured via loadLatestCompactionMock.
function poolWithEmptyMessages(): Pool {
  return makeMockPool(() =>
    Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult),
  );
}

const embeddingsConfig: EmbeddingsConfig = { apiKey: "test-key" };

describe("runSearch — queryEmbedding in SearchResults", () => {
  it("populates queryEmbedding when embeddings are configured and the API call succeeds", async () => {
    const embedding = [0.1, 0.2, 0.3];
    fetchEmbeddingsMock.mockResolvedValueOnce([embedding]);
    loadLatestCompactionMock.mockResolvedValue({ id: 1, summary: "s", upToMessageId: 100 });

    const pool = poolWithEmptyMessages();
    const results = await runSearch(pool, "hello world", 5, 1, embeddingsConfig);

    expect(results.queryEmbedding).toEqual(embedding);
  });

  it.each([
    {
      label: "embeddings are not configured",
      embeddingsConfig: undefined,
      apiFails: false,
    },
    {
      label: "the embedding API call fails",
      embeddingsConfig,
      apiFails: true,
    },
  ])("leaves queryEmbedding undefined when $label", async ({ embeddingsConfig: config, apiFails }) => {
    if (apiFails) {
      fetchEmbeddingsMock.mockRejectedValueOnce(new Error("API error"));
    }
    loadLatestCompactionMock.mockResolvedValue({ id: 1, summary: "s", upToMessageId: 100 });

    const pool = poolWithEmptyMessages();
    const results = await runSearch(pool, "hello world", 5, 1, config);

    expect(results.queryEmbedding).toBeUndefined();
  });
});

describe("runSearch — recent-message exclusion", () => {
  const embedding = [0.1, 0.2, 0.3];
  const compaction = { id: 1, summary: "s", upToMessageId: 75 };

  interface MessageQueryCase {
    label: string;
    isMessageQuery: (text: string) => boolean;
    embeddingsConfig: EmbeddingsConfig | undefined;
    compaction: typeof compaction | null;
    expectIdBound: boolean;
    expectedUpToMessageId: number | undefined;
  }

  const cases: MessageQueryCase[] = [
    {
      label: "full-text path, no compaction",
      isMessageQuery: isFullTextMessageQuery,
      embeddingsConfig: undefined,
      compaction: null,
      expectIdBound: false,
      expectedUpToMessageId: undefined,
    },
    {
      label: "semantic path, no compaction",
      isMessageQuery: isSemanticMessageQuery,
      embeddingsConfig,
      compaction: null,
      expectIdBound: false,
      expectedUpToMessageId: undefined,
    },
    {
      label: "full-text path, with a compaction",
      isMessageQuery: isFullTextMessageQuery,
      embeddingsConfig: undefined,
      compaction,
      expectIdBound: true,
      expectedUpToMessageId: compaction.upToMessageId,
    },
    {
      label: "semantic path, with a compaction",
      isMessageQuery: isSemanticMessageQuery,
      embeddingsConfig,
      compaction,
      expectIdBound: true,
      expectedUpToMessageId: compaction.upToMessageId,
    },
  ];

  it.each(cases)("$label", async (testCase) => {
    loadLatestCompactionMock.mockResolvedValue(testCase.compaction);
    if (testCase.embeddingsConfig !== undefined) {
      fetchEmbeddingsMock.mockResolvedValueOnce([embedding]);
    }

    let messageQuery: { text: string; values?: unknown[] } | undefined;

    const pool = makeMockPool((text, values) => {
      if (testCase.isMessageQuery(text)) {
        messageQuery = { text, values };
      }
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    });

    await runSearch(pool, "test", 5, 1, testCase.embeddingsConfig);

    expect(messageQuery).toBeDefined();
    // The compaction rows must carry the $4 bound specifically, so a clause that
    // refers to the wrong parameter fails; the no-compaction rows must carry no
    // bound at all.
    expect(messageQuery!.text.includes("m.id <=")).toBe(testCase.expectIdBound);
    expect(messageQuery!.text.includes("m.id <= $4")).toBe(testCase.expectIdBound);
    expect(messageQuery!.values?.[3]).toBe(testCase.expectedUpToMessageId);
  });
});

describe("runSearch — agent scoping", () => {
  const columnRows = [
    { table_name: "notes", column_name: "body", has_created_at: false },
    { table_name: "memories", column_name: "content", has_created_at: true },
    { table_name: "scratchpad", column_name: "title", has_created_at: true },
  ];

  interface CapturedQuery {
    text: string;
    values?: unknown[];
  }

  function scopingPool(captured: CapturedQuery[]): Pool {
    return makeMockPool((text, values) => {
      if (isColumnDiscoveryQuery(text)) {
        return Promise.resolve({
          rows: columnRows,
          rowCount: columnRows.length,
        } as unknown as QueryResult);
      }
      captured.push({ text, values });
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    });
  }

  it("filters memories and scratchpad to the main agent", async () => {
    const captured: CapturedQuery[] = [];
    await runSearch(scopingPool(captured), "test", 10, 1, undefined);

    const memoriesQuery = captured.find((query) => query.text.includes(`FROM "memories"`));
    expect(memoriesQuery).toBeDefined();
    expect(memoriesQuery?.text).toContain(`"agent_id" = $2`);
    expect(memoriesQuery?.values).toEqual(["test", 1]);

    const scratchpadQuery = captured.find((query) => query.text.includes(`FROM "scratchpad"`));
    expect(scratchpadQuery).toBeDefined();
    expect(scratchpadQuery?.text).toContain(`"agent_id" = $2`);
    expect(scratchpadQuery?.values).toEqual(["test", 1]);

    // Other tables are not agent-scoped for the main agent.
    const notesQuery = captured.find((query) => query.text.includes(`FROM "notes"`));
    expect(notesQuery).toBeDefined();
    expect(notesQuery?.text).not.toContain(`"agent_id"`);
    expect(notesQuery?.values).toEqual(["test"]);
  });

  it("searches only messages, memories, and scratchpad for a subagent", async () => {
    const captured: CapturedQuery[] = [];
    const pool = scopingPool(captured);

    await runSearch(pool, "test", 10, 2, undefined);

    expect(captured.some((query) => query.text.includes(`FROM "notes"`))).toBe(false);

    const memoriesQuery = captured.find((query) => query.text.includes(`FROM "memories"`));
    expect(memoriesQuery?.values).toEqual(["test", 2]);

    const scratchpadQuery = captured.find((query) => query.text.includes(`FROM "scratchpad"`));
    expect(scratchpadQuery?.values).toEqual(["test", 2]);

    const fullTextQuery = captured.find((query) => isFullTextMessageQuery(query.text));
    expect(fullTextQuery?.values?.[2]).toBe(2);

    expect(loadLatestCompactionMock).toHaveBeenCalledWith(pool, 2);
  });

  it("db_search searches as the currently running agent", async () => {
    const captured: CapturedQuery[] = [];
    const pool = scopingPool(captured);
    const tool = createSearchTool(pool, () => 2, undefined);

    await tool.execute("call-1", { query: "test" });

    const fullTextQuery = captured.find((query) => isFullTextMessageQuery(query.text));
    expect(fullTextQuery?.values?.[2]).toBe(2);
  });
});

describe("runSearch — step concurrency", () => {
  // The three searches used to run one after another, so the wall time was the sum
  // of the three. Each step is held on a gate here, so a sequential implementation
  // never gets more than one step in flight and the wait below times out.
  it("starts the table scan, the message full-text search and the embedding call before any of them finishes", async () => {
    const releaseFunctions: (() => void)[] = [];
    function gate(): Promise<void> {
      return new Promise<void>((resolve) => {
        releaseFunctions.push(resolve);
      });
    }

    const tableGate = gate();
    const fullTextGate = gate();
    const embeddingGate = gate();
    const started: string[] = [];

    const pool = makeMockPool((text) => {
      if (isColumnDiscoveryQuery(text)) {
        return Promise.resolve({
          rows: [{ table_name: "notes", column_name: "body", has_created_at: false }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      if (isFullTextMessageQuery(text)) {
        started.push("full-text");
        return fullTextGate.then(() => ({ rows: [], rowCount: 0 } as unknown as QueryResult));
      }
      if (isSemanticMessageQuery(text)) {
        return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
      }
      started.push("table");
      return tableGate.then(() => ({ rows: [], rowCount: 0 } as unknown as QueryResult));
    });
    fetchEmbeddingsMock.mockImplementation(() => {
      started.push("embedding");
      return embeddingGate.then(() => [[0.1, 0.2]]);
    });

    const search = runSearch(pool, "test", 5, 1, embeddingsConfig);
    try {
      await vi.waitFor(() => {
        expect(started).toEqual(expect.arrayContaining(["table", "full-text", "embedding"]));
      });
    } finally {
      for (const release of releaseFunctions) {
        release();
      }
    }

    const results = await search;
    expect(results.messages).toEqual([]);
  });
});

describe("runSearch — step failure", () => {
  it("rejects when the table scan fails while the other steps are still in flight", async () => {
    const pool = makeMockPool((text) => {
      if (isColumnDiscoveryQuery(text)) {
        return Promise.resolve({
          rows: [{ table_name: "notes", column_name: "body", has_created_at: false }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      if (isFullTextMessageQuery(text)) {
        // Rejects after the table scan has already failed, so the step is still
        // running when runSearch has returned its error.
        return new Promise<QueryResult>((_resolve, reject) => {
          setTimeout(() => { reject(new Error("full-text failed")); }, 0);
        });
      }
      return Promise.reject(new Error("table scan failed"));
    });

    await expect(runSearch(pool, "test", 5, 1, undefined)).rejects.toThrow("table scan failed");
    // Any rejection from the still-running step that nobody handles fails the test
    // run here, which is what the Promise.all in runSearch has to prevent.
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
});

describe("runSearch — table result row capping", () => {
  // Builds a pool that returns one fake table with `rowCount` rows. Queries are
  // dispatched by the table they select from, not by call order, so the tests do
  // not care how the searches are interleaved.
  function poolWithTableRows(rowCount: number): Pool {
    return makeMockPool((text) => {
      if (isColumnDiscoveryQuery(text)) {
        // Return one fake table with one text column.
        return Promise.resolve({
          rows: [{ table_name: "notes", column_name: "body", has_created_at: false }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      if (text.includes(`FROM "notes"`)) {
        const rows = Array.from({ length: rowCount }, (_, i) => ({ id: i + 1, body: `row${i + 1}` }));
        return Promise.resolve({ rows, rowCount } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    });
  }

  // Builds a pool that returns rows for two different tables.
  function poolWithTwoTableResults(firstCount: number, secondCount: number): Pool {
    const tableRows = (count: number, column: string, prefix: string): Record<string, unknown>[] =>
      Array.from({ length: count }, (_, i) => ({ id: i + 1, [column]: `${prefix}${i}` }));

    return makeMockPool((text) => {
      if (isColumnDiscoveryQuery(text)) {
        return Promise.resolve({
          rows: [
            { table_name: "notes", column_name: "body", has_created_at: false },
            { table_name: "tasks", column_name: "title", has_created_at: false },
          ],
          rowCount: 2,
        } as unknown as QueryResult);
      }
      if (text.includes(`FROM "notes"`)) {
        const rows = tableRows(firstCount, "body", "a");
        return Promise.resolve({ rows, rowCount: firstCount } as unknown as QueryResult);
      }
      if (text.includes(`FROM "tasks"`)) {
        const rows = tableRows(secondCount, "title", "b");
        return Promise.resolve({ rows, rowCount: secondCount } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    });
  }

  it("returns all rows when total is within the 5-row cap", async () => {
    const pool = poolWithTableRows(3);
    const results = await runSearch(pool, "test", 10, 1, undefined);

    const totalRows = results.tableResults.reduce((sum, t) => sum + t.rows.length, 0);
    expect(totalRows).toBe(3);
  });

  it("caps total table rows at 5 when a single table returns more", async () => {
    const pool = poolWithTableRows(10);
    const results = await runSearch(pool, "test", 10, 1, undefined);

    const totalRows = results.tableResults.reduce((sum, t) => sum + t.rows.length, 0);
    expect(totalRows).toBe(5);
  });

  it("caps total rows at 5 across two tables", async () => {
    // First table: 4 rows, second table: 4 rows — total should be capped at 5.
    const pool = poolWithTwoTableResults(4, 4);
    const results = await runSearch(pool, "test", 10, 1, undefined);

    const totalRows = results.tableResults.reduce((sum, t) => sum + t.rows.length, 0);
    expect(totalRows).toBe(5);
    // First table gets 4 rows, second gets only 1.
    expect(results.tableResults[0].rows).toHaveLength(4);
    expect(results.tableResults[1].rows).toHaveLength(1);
  });

  it("excludes tables entirely when the cap is already reached by earlier tables", async () => {
    // First table: 5 rows, second table: 3 rows — second table should be excluded.
    const pool = poolWithTwoTableResults(5, 3);
    const results = await runSearch(pool, "test", 10, 1, undefined);

    expect(results.tableResults).toHaveLength(1);
    expect(results.tableResults[0].rows).toHaveLength(5);
  });
});

describe("runSearch — auto-search options", () => {
  it("applies the semantic distance cutoff before the limit and skips excluded tables", async () => {
    fetchEmbeddingsMock.mockResolvedValueOnce([[0.1, 0.2, 0.3]]);

    const captured: { text: string; values?: unknown[] }[] = [];
    const pool = makeMockPool((text, values) => {
      if (isColumnDiscoveryQuery(text)) {
        return Promise.resolve({
          rows: [
            { table_name: "memories", column_name: "content", has_created_at: true },
            { table_name: "scratchpad", column_name: "title", has_created_at: true },
          ],
          rowCount: 2,
        } as unknown as QueryResult);
      }
      captured.push({ text, values });
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    });

    await runSearch(pool, "test", 5, 1, embeddingsConfig, {
      maximumSemanticDistance: 0.65,
      excludedTableNames: new Set(["memories"]),
    });

    const semanticQuery = captured.find((query) => isSemanticMessageQuery(query.text));
    expect(semanticQuery).toBeDefined();
    // The cutoff has to be a WHERE clause so the limit applies to the rows that
    // survive it, not the other way around.
    expect(semanticQuery!.text).toContain("(me.embedding <=> $1) <=");
    expect(semanticQuery!.text.indexOf("(me.embedding <=> $1) <=")).toBeLessThan(semanticQuery!.text.indexOf("LIMIT"));
    expect(semanticQuery!.values).toContain(0.65);

    expect(captured.some((query) => query.text.includes(`FROM "memories"`))).toBe(false);
    expect(captured.some((query) => query.text.includes(`FROM "scratchpad"`))).toBe(true);
  });
});

describe("runSearch — message ids an earlier auto-search block already showed", () => {
  const isShownIdsQuery = (text: string): boolean => text.includes("auto_search_message_ids");

  function poolReturningShownIds(
    captured: { text: string; values?: unknown[] }[],
    shownIds: number[],
  ): Pool {
    return makeMockPool((text, values) => {
      if (isColumnDiscoveryQuery(text)) {
        return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
      }
      captured.push({ text, values });
      if (isShownIdsQuery(text)) {
        return Promise.resolve({
          rows: [{ auto_search_message_ids: shownIds }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    });
  }

  it("excludes the ids of blocks still in context from both message searches", async () => {
    const compaction = { id: 1, summary: "s", upToMessageId: 75 };
    loadLatestCompactionMock.mockResolvedValue(compaction);
    fetchEmbeddingsMock.mockResolvedValueOnce([[0.1, 0.2]]);

    const captured: { text: string; values?: unknown[] }[] = [];
    const pool = poolReturningShownIds(captured, [7, 9]);

    await runSearch(pool, "test", 5, 1, embeddingsConfig, { excludePreviouslyShownMessages: true });

    // Only the block rows that are still in context can repeat themselves, so the
    // ids query stops at the compaction boundary.
    const shownIdsQuery = captured.find((query) => isShownIdsQuery(query.text));
    expect(shownIdsQuery?.values).toEqual([1, compaction.upToMessageId]);

    const messageQueries = captured.filter(
      (query) => isFullTextMessageQuery(query.text) || isSemanticMessageQuery(query.text),
    );
    expect(messageQueries).toHaveLength(2);
    for (const query of messageQueries) {
      expect(query.text).toContain("<> ALL");
      expect(query.text).toContain("::integer[])");
      expect(query.values).toContainEqual([7, 9]);
      // The exclusion has to be a WHERE clause so the limit applies after it.
      expect(query.text.indexOf("<> ALL")).toBeLessThan(query.text.indexOf("LIMIT"));
    }
  });

  it("does not exclude anything for an explicit search", async () => {
    fetchEmbeddingsMock.mockResolvedValueOnce([[0.1, 0.2]]);

    const captured: { text: string; values?: unknown[] }[] = [];
    const pool = poolReturningShownIds(captured, [7, 9]);

    await runSearch(pool, "test", 5, 1, embeddingsConfig);

    expect(captured.some((query) => isShownIdsQuery(query.text))).toBe(false);
    for (const query of captured) {
      if (isFullTextMessageQuery(query.text) || isSemanticMessageQuery(query.text)) {
        expect(query.text).not.toContain("<> ALL");
      }
    }
  });
});

describe("db_search — stored auto-search blocks", () => {
  it("shows a message's own text without the block stored after it", async () => {
    const storedMessage = `what did I ask about the boiler?\n\n${AUTO_SEARCH_BLOCK_HEADER}\n\nMessages (1 match(es)):\n- [2026-01-01T00:00:00.000Z] user: quoted text from an old message`;

    const pool = makeMockPool((text) => {
      if (isColumnDiscoveryQuery(text)) {
        return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
      }
      if (isFullTextMessageQuery(text)) {
        return Promise.resolve({
          rows: [{ id: 12, role: "user", content: storedMessage, created_at: new Date("2026-01-02T00:00:00Z") }],
          rowCount: 1,
        } as unknown as QueryResult);
      }
      return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
    });

    const tool = createSearchTool(pool, () => 1, undefined);
    const result = await tool.execute("call-1", { query: "boiler" });
    const text = (result.content[0] as { type: string; text: string }).text;

    expect(text).toContain("what did I ask about the boiler?");
    expect(text).not.toContain("quoted text from an old message");
  });
});
