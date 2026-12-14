import pg from "pg";
import { Type } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { EmbeddingsConfig } from "./config.js";
import { fetchEmbeddings, extractText, stripAutoSearchBlock } from "./embeddings.js";
import { getMainAgentId, loadLatestCompaction } from "./database.js";
import type { Compaction } from "./database.js";
import { encodeToToon } from "./toon.js";
import { log } from "./log.js";
import { toolSuccess } from "./tool-result.js";

const EXCLUDED_TABLES = new Set(["messages", "compactions"]);
// Tables whose rows belong to a single agent. Every search filters these to the
// searching agent, and subagents search only these tables.
const AGENT_SCOPED_TABLES = new Set(["memories", "scratchpad"]);
const TEXT_LIKE_TYPES = new Set(["text", "varchar", "character", "character varying"]);
const LIMIT_DEFAULT = 10;
const LIMIT_MAX = 20;
const RRF_K = 60;
const TEXT_TRUNCATION_LIMIT = 4000;

interface ColumnRow {
  table_name: string;
  column_name: string;
  has_created_at: boolean;
}

export interface TableResult {
  tableName: string;
  matchCount: number;
  rows: Record<string, unknown>[];
}

interface MessageRow {
  id: number;
  role: string;
  content: unknown;
  created_at: Date;
}

export interface RankedMessage {
  id: number;
  role: string;
  content: unknown;
  created_at: Date;
  score: number;
}

export interface SearchResults {
  tableResults: TableResult[];
  messages: RankedMessage[];
  queryEmbedding?: number[];
}

export interface SearchOptions {
  // Rows whose cosine distance from the query vector is greater than this are
  // dropped from the semantic message search before the limit applies.
  maximumSemanticDistance?: number;
  // Tables left out of the generic text scan, for callers that already have the
  // rows in their prompt.
  excludedTableNames?: ReadonlySet<string>;
  // Drops messages that an earlier auto-search block already showed, for as long
  // as that block is still in the model's context.
  excludePreviouslyShownMessages?: boolean;
}

const NO_EXCLUDED_TABLE_NAMES: ReadonlySet<string> = new Set();

// Cap total table result rows at 5 across all tables (naive truncation, no ranking).
const TABLE_RESULT_ROW_LIMIT = 5;

function capTableResults(tableResults: TableResult[]): TableResult[] {
  let remainingRows = TABLE_RESULT_ROW_LIMIT;
  const capped: TableResult[] = [];
  for (const tableResult of tableResults) {
    if (remainingRows <= 0) {
      break;
    }
    const rows = tableResult.rows.slice(0, remainingRows);
    capped.push({ ...tableResult, rows });
    remainingRows -= rows.length;
  }
  return capped;
}

interface SemanticResults {
  ranks: Map<number, number>;
  rows: Map<number, MessageRow>;
  queryEmbedding?: number[];
}

async function searchTables(
  pool: pg.Pool,
  query: string,
  limit: number,
  agentId: number,
  isMainAgent: boolean,
  excludedTableNames: ReadonlySet<string>,
): Promise<TableResult[]> {
  const start = Date.now();

  const columnsResult = await pool.query<ColumnRow>(
    `SELECT
       c.table_name,
       c.column_name,
       EXISTS (
         SELECT 1
         FROM information_schema.columns c2
         WHERE c2.table_schema = 'public'
           AND c2.table_name = c.table_name
           AND c2.column_name = 'created_at'
       ) AS has_created_at
     FROM information_schema.columns c
     WHERE c.table_schema = 'public'
       AND c.data_type = ANY($1)
     ORDER BY c.table_name, c.column_name`,
    [Array.from(TEXT_LIKE_TYPES)],
  );

  // Group text-like columns by table, skipping excluded tables. Subagents search
  // only their own knowledge, so the generic table scan is limited to the
  // agent-scoped tables for them.
  const tableColumns = new Map<string, string[]>();
  const tableHasCreatedAt = new Map<string, boolean>();
  for (const row of columnsResult.rows) {
    if (EXCLUDED_TABLES.has(row.table_name) || excludedTableNames.has(row.table_name)) {
      continue;
    }
    if (!isMainAgent && !AGENT_SCOPED_TABLES.has(row.table_name)) {
      continue;
    }
    const columns = tableColumns.get(row.table_name) ?? [];
    columns.push(row.column_name);
    tableColumns.set(row.table_name, columns);
    tableHasCreatedAt.set(row.table_name, row.has_created_at);
  }

  const tableResults: TableResult[] = [];

  for (const [tableName, columns] of tableColumns) {
    // Build a tsvector expression that concatenates all text columns.
    const tsvectorExpr = columns
      .map((column) => `coalesce("${column}", '')`)
      .join(" || ' ' || ");

    const orderClause = tableHasCreatedAt.get(tableName) === true
      ? `ORDER BY "created_at" DESC`
      : "";

    const agentScoped = AGENT_SCOPED_TABLES.has(tableName);
    const agentClause = agentScoped ? `AND "agent_id" = $2` : "";
    const params = agentScoped ? [query, agentId] : [query];

    const searchQuery = `
      SELECT *
      FROM "${tableName}"
      WHERE to_tsvector('english', ${tsvectorExpr}) @@ plainto_tsquery('english', $1)
      ${agentClause}
      ${orderClause}
      LIMIT ${limit}
    `;

    const searchResult = await pool.query(searchQuery, params);

    if (searchResult.rows.length > 0) {
      tableResults.push({
        tableName,
        matchCount: searchResult.rows.length,
        rows: searchResult.rows as Record<string, unknown>[],
      });
      log.debug(`[stavrobot] search: table "${tableName}" returned ${searchResult.rows.length} match(es)`);
    }
  }

  log.debug(`[stavrobot] search: table scan took ${Date.now() - start}ms`);
  return tableResults;
}

// An auto-search block records the message ids it displayed on the user row that
// carried it. Only blocks that are still in the model's context can repeat
// themselves, so rows at or below the compaction boundary no longer count.
async function loadPreviouslyShownMessageIds(
  pool: pg.Pool,
  agentId: number,
  compaction: Compaction | null,
): Promise<number[]> {
  const contextClause = compaction !== null ? "AND id > $2" : "";
  const params: unknown[] = compaction !== null ? [agentId, compaction.upToMessageId] : [agentId];
  const result = await pool.query<{ auto_search_message_ids: number[] }>(
    `SELECT auto_search_message_ids
     FROM messages
     WHERE agent_id = $1
       AND cardinality(auto_search_message_ids) > 0
       ${contextClause}`,
    params,
  );
  return result.rows.flatMap((row) => row.auto_search_message_ids);
}

async function searchMessagesFullText(
  pool: pg.Pool,
  query: string,
  limit: number,
  agentId: number,
  compaction: Compaction | null,
  excludedMessageIds: number[],
): Promise<MessageRow[]> {
  const start = Date.now();

  // Full-text search on messages. The text extraction lives in the
  // message_search_text function (migration 4, changed in migration 6 to cut at the
  // auto-search block header) because the partial GIN index is built on exactly this
  // expression, and Postgres does not allow a subquery inside an index expression.
  // The role predicate and the expression below have to stay identical to the
  // index, or the planner silently falls back to a sequential scan.
  const params: unknown[] = [query, limit, agentId];
  const filters: string[] = [];
  if (compaction !== null) {
    params.push(compaction.upToMessageId);
    filters.push(`AND m.id <= $${params.length}`);
  }
  if (excludedMessageIds.length > 0) {
    params.push(excludedMessageIds);
    filters.push(`AND m.id <> ALL($${params.length}::integer[])`);
  }
  const result = await pool.query<MessageRow>(
    `SELECT m.id, m.role, m.content, m.created_at
     FROM messages m
     WHERE m.role IN ('user', 'assistant')
       AND m.agent_id = $3
       ${filters.join("\n       ")}
       AND to_tsvector('english', message_search_text(m.content)) @@ plainto_tsquery('english', $1)
     ORDER BY m.created_at DESC
     LIMIT $2`,
    params,
  );
  log.debug(`[stavrobot] search: messages full-text returned ${result.rows.length} match(es)`);
  log.debug(`[stavrobot] search: messages full-text took ${Date.now() - start}ms`);
  return result.rows;
}

async function searchMessagesSemantic(
  pool: pg.Pool,
  query: string,
  limit: number,
  agentId: number,
  compaction: Compaction | null,
  embeddingsConfig: EmbeddingsConfig,
  maximumSemanticDistance: number | undefined,
  excludedMessageIds: number[],
): Promise<SemanticResults> {
  const start = Date.now();
  const results: SemanticResults = { ranks: new Map(), rows: new Map() };

  const truncatedQuery = query.slice(0, TEXT_TRUNCATION_LIMIT);
  try {
    const embeddingStart = Date.now();
    const embeddings = await fetchEmbeddings([truncatedQuery], embeddingsConfig.apiKey);
    log.debug(`[stavrobot] search: embedding call took ${Date.now() - embeddingStart}ms`);
    // Kept on the result before the vector query runs, so a failed query still
    // returns the embedding the callers can reuse.
    const queryEmbedding = embeddings[0];
    results.queryEmbedding = queryEmbedding;
    const queryVector = `[${queryEmbedding.join(",")}]`;

    const params: unknown[] = [queryVector, limit, agentId];
    const filters: string[] = [];
    if (compaction !== null) {
      params.push(compaction.upToMessageId);
      filters.push(`AND m.id <= $${params.length}`);
    }
    if (maximumSemanticDistance !== undefined) {
      params.push(maximumSemanticDistance);
      // Messages without text carry a zero vector, whose cosine distance is NaN,
      // and Postgres sorts NaN above every number, so this also drops them.
      filters.push(`AND (me.embedding <=> $1) <= $${params.length}`);
    }
    if (excludedMessageIds.length > 0) {
      params.push(excludedMessageIds);
      filters.push(`AND m.id <> ALL($${params.length}::integer[])`);
    }

    const vectorStart = Date.now();
    const semanticResult = await pool.query<MessageRow & { distance: number }>(
      `SELECT m.id, m.role, m.content, m.created_at, me.embedding <=> $1 AS distance
       FROM messages m
       JOIN message_embeddings me ON me.message_id = m.id
       WHERE m.role IN ('user', 'assistant')
         AND m.agent_id = $3
         ${filters.join("\n         ")}
       ORDER BY me.embedding <=> $1
       LIMIT $2`,
      params,
    );
    log.debug(`[stavrobot] search: vector query took ${Date.now() - vectorStart}ms`);
    log.debug(`[stavrobot] search: messages semantic returned ${semanticResult.rows.length} match(es)`);

    for (const row of semanticResult.rows) {
      log.debug(`[stavrobot] search: message ${row.id} cosine distance ${row.distance}`);
    }

    for (let index = 0; index < semanticResult.rows.length; index++) {
      const row = semanticResult.rows[index];
      results.ranks.set(row.id, index + 1);
      results.rows.set(row.id, row);
    }
  } catch (error) {
    log.error("[stavrobot] search: semantic search failed, falling back to full-text only:", error instanceof Error ? error.message : String(error));
  }

  log.debug(`[stavrobot] search: messages semantic took ${Date.now() - start}ms`);
  return results;
}

export async function runSearch(
  pool: pg.Pool,
  query: string,
  limit: number,
  agentId: number,
  compaction: Compaction | null,
  embeddingsConfig?: EmbeddingsConfig,
  options?: SearchOptions,
): Promise<SearchResults> {
  const isMainAgent = agentId === getMainAgentId();

  // The caller passes the boundary so a turn's history and its auto-search use the
  // same one; compaction runs in the background and can commit between two reads.
  // Messages with id > compaction.upToMessageId are still in context and are excluded
  // from search results to avoid redundancy. When no compaction exists, all messages
  // are in context but search is still useful, so no exclusion is applied.
  if (compaction !== null) {
    log.debug(`[stavrobot] search: excluding messages with id > ${compaction.upToMessageId} (still in active context)`);
  } else {
    log.debug("[stavrobot] search: no compaction found, searching all messages");
  }

  const excludedMessageIds = options?.excludePreviouslyShownMessages === true
    ? await loadPreviouslyShownMessageIds(pool, agentId, compaction)
    : [];

  // The three searches are independent, so they run together and the search costs
  // as long as the slowest one. Promise.all attaches a handler to every step
  // immediately, so a step that rejects after another one has already failed
  // runSearch is not reported as an unhandled rejection.
  const [tableResults, fullTextRows, semantic] = await Promise.all([
    searchTables(pool, query, limit, agentId, isMainAgent, options?.excludedTableNames ?? NO_EXCLUDED_TABLE_NAMES),
    searchMessagesFullText(pool, query, limit, agentId, compaction, excludedMessageIds),
    embeddingsConfig === undefined
      ? Promise.resolve<SemanticResults>({ ranks: new Map(), rows: new Map() })
      : searchMessagesSemantic(pool, query, limit, agentId, compaction, embeddingsConfig, options?.maximumSemanticDistance, excludedMessageIds),
  ]);

  // Assign RRF ranks to full-text results (1-indexed).
  const fullTextRanks = new Map<number, number>();
  for (let i = 0; i < fullTextRows.length; i++) {
    fullTextRanks.set(fullTextRows[i].id, i + 1);
  }

  // Merge full-text and semantic results using Reciprocal Rank Fusion.
  const allMessageIds = new Set<number>([
    ...fullTextRows.map((row) => row.id),
    ...semantic.ranks.keys(),
  ]);

  const mergedMessages: RankedMessage[] = [];
  for (const messageId of allMessageIds) {
    const ftRank = fullTextRanks.get(messageId);
    const semRank = semantic.ranks.get(messageId);

    let score = 0;
    if (ftRank !== undefined) {
      score += 1 / (RRF_K + ftRank);
    }
    if (semRank !== undefined) {
      score += 1 / (RRF_K + semRank);
    }

    // Prefer the row from full-text results; fall back to semantic results.
    const row = fullTextRows.find((candidate) => candidate.id === messageId) ?? semantic.rows.get(messageId);
    if (row === undefined) {
      continue;
    }

    mergedMessages.push({ ...row, score });
  }

  // Sort by descending RRF score and take the top N.
  mergedMessages.sort((a, b) => b.score - a.score);
  const topMessages = mergedMessages.slice(0, limit);

  return { tableResults: capTableResults(tableResults), messages: topMessages, queryEmbedding: semantic.queryEmbedding };
}

export function createSearchTool(pool: pg.Pool, getCurrentAgentId: () => number, embeddingsConfig?: EmbeddingsConfig): AgentTool {
  return {
    name: "db_search",
    label: "Search",
    description: "Search your conversation history and your memories and scratchpad entries, plus other database tables when running as the main agent. Always call this tool when the user asks about something that seems familiar but isn't in your current context — search before saying you don't remember.",
    parameters: Type.Object({
      query: Type.String({ description: "The text to search for" }),
      limit: Type.Optional(
        Type.Integer({
          description: `Maximum number of conversation messages to return. Default: ${LIMIT_DEFAULT}, max: ${LIMIT_MAX}. Table results are capped at ${TABLE_RESULT_ROW_LIMIT} rows in total regardless.`,
          default: LIMIT_DEFAULT,
        }),
      ),
    }),
    execute: async (
      toolCallId: string,
      params: unknown,
    ): Promise<AgentToolResult<{ message: string }>> => {
      const { query, limit: rawLimit } = params as { query: string; limit?: number };
      const limit = Math.min(LIMIT_MAX, Math.max(1, rawLimit ?? LIMIT_DEFAULT));

      const agentId = getCurrentAgentId();
      const compaction = await loadLatestCompaction(pool, agentId);
      const { tableResults, messages: topMessages } = await runSearch(pool, query, limit, agentId, compaction, embeddingsConfig);

      const parts: string[] = [];

      for (const tableResult of tableResults) {
        parts.push(`Table: ${tableResult.tableName} (${tableResult.matchCount} match(es))`);
        parts.push(encodeToToon(tableResult.rows));
      }

      if (topMessages.length > 0) {
        parts.push(`Messages (${topMessages.length} match(es)):`);
        for (const message of topMessages) {
          const timestamp = message.created_at.toISOString();
          // The content field may be a nested object with a content property (as
          // stored by the embeddings worker), or a plain string/array. A block stored
          // in the text is not part of what the user said, so it is not shown.
          const rawContent = (message.content as { content?: unknown }).content ?? message.content;
          const text = stripAutoSearchBlock(extractText(rawContent));
          parts.push(`[id:${message.id}] [${timestamp}] ${message.role}: ${text}`);
        }
      }

      if (parts.length === 0) {
        log.debug("[stavrobot] search: no results found");
        return toolSuccess(`No results found for "${query}".`);
      }

      return toolSuccess(parts.join("\n\n"));
    },
  };
}
