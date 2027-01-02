import fs from "fs";
import pg from "pg";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { loadPostgresConfig } from "./config.js";
import { CHANNEL_BEHAVIOUR, CHANNEL_NAMES } from "./channels.js";
import { encodeToToon } from "./toon.js";
import type { OwnerConfig } from "./config.js";
import { log } from "./log.js";
import { matchesEmailEntry } from "./allowlist.js";

export async function connectDatabase(): Promise<pg.Pool> {
  const config = loadPostgresConfig();
  if (config.password === "stavrobot") {
    // Postgres only applies POSTGRES_PASSWORD when it initialises an empty data
    // directory, so pointing an existing deployment at a new password is not enough.
    console.warn(
      `[stavrobot] Postgres is using the default password. Set POSTGRES_PASSWORD to a strong value, and run the SQL statement ALTER USER "${config.user.replaceAll("\"", "\"\"")}" WITH PASSWORD '<new password>'; on any existing database, because POSTGRES_PASSWORD only takes effect when the data directory is first initialised.`,
    );
  }
  const pool = new pg.Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
  });
  return pool;
}

// Set by seedOwner() on startup. Null until seeding completes.
let ownerInterlocutorId: number | null = null;
// Set by seedOwner() on startup. Null until seeding completes.
let mainAgentId: number | null = null;
// Keyed as "service:identifier" for O(1) lookup.
let ownerIdentitySet: Set<string> = new Set();
// Owner email patterns (may include wildcards) for use with matchesEmailEntry.
let ownerEmailEntries: string[] = [];

export function getOwnerInterlocutorId(): number {
  if (ownerInterlocutorId === null) {
    throw new Error("Owner interlocutor ID accessed before seedOwner() completed.");
  }
  return ownerInterlocutorId;
}

export function getMainAgentId(): number {
  if (mainAgentId === null) {
    throw new Error("Main agent ID accessed before seedOwner() completed.");
  }
  return mainAgentId;
}

export function isOwnerIdentity(service: string, identifier: string): boolean {
  if (service === "email") {
    return ownerEmailEntries.some((entry) => matchesEmailEntry(identifier, entry));
  }
  return ownerIdentitySet.has(`${service}:${identifier}`);
}

export async function seedOwner(pool: pg.Pool, ownerConfig: OwnerConfig): Promise<number> {
  // Seed the main agent with a fixed id=1. This id is an invariant: all routing and
  // permission checks use getMainAgentId() rather than the literal 1, with the sole
  // exception of this INSERT. Its system prompt is built at runtime from files, so we
  // store an empty string here and never read it back from the DB.
  const agentResult = await pool.query<{ id: number }>(
    `INSERT INTO agents (id, name, system_prompt, allowed_tools, allowed_plugins)
     VALUES (1, 'main', '', '{*}', '{*}')
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, allowed_plugins = '{*}'
     RETURNING id`,
  );
  const seededMainAgentId = agentResult.rows[0].id;
  log.info(`[stavrobot] Main agent seeded: id=${seededMainAgentId}`);

  // Explicit ids do not advance the SERIAL sequence, so without this the first
  // subagent insert would draw id 1 from the sequence and fail with a duplicate key.
  await pool.query(
    "SELECT setval(pg_get_serial_sequence('agents', 'id'), (SELECT MAX(id) FROM agents))",
  );

  // Backfill existing messages and compactions that predate the agents system.
  const messagesResult = await pool.query(
    "UPDATE messages SET agent_id = $1 WHERE agent_id IS NULL",
    [seededMainAgentId],
  );
  const compactionsResult = await pool.query(
    "UPDATE compactions SET agent_id = $1 WHERE agent_id IS NULL",
    [seededMainAgentId],
  );
  log.info(`[stavrobot] Backfilled ${messagesResult.rowCount ?? 0} message(s) and ${compactionsResult.rowCount ?? 0} compaction(s) to main agent`);

  // Use a select-then-insert/update pattern because the partial unique index on
  // owner=true cannot be used as an ON CONFLICT target in standard SQL.
  const existing = await pool.query<{ id: number }>(
    "SELECT id FROM interlocutors WHERE owner = true",
  );

  let ownerId: number;
  if (existing.rows.length > 0) {
    ownerId = existing.rows[0].id;
    await pool.query(
      "UPDATE interlocutors SET display_name = $1, agent_id = $2 WHERE id = $3",
      [ownerConfig.name, seededMainAgentId, ownerId],
    );
    log.info(`[stavrobot] Owner interlocutor updated: id=${ownerId}, name=${ownerConfig.name}`);
  } else {
    const result = await pool.query<{ id: number }>(
      "INSERT INTO interlocutors (display_name, owner, agent_id) VALUES ($1, true, $2) RETURNING id",
      [ownerConfig.name, seededMainAgentId],
    );
    ownerId = result.rows[0].id;
    log.info(`[stavrobot] Owner interlocutor created: id=${ownerId}, name=${ownerConfig.name}`);
  }

  // Upsert each configured identity for the owner.
  const identities: Array<{ service: string; identifier: string }> = [];
  for (const channel of CHANNEL_NAMES) {
    if (!CHANNEL_BEHAVIOUR[channel].ownerIdentityInConfig) {
      continue;
    }
    const value = ownerConfig[channel];
    if (value !== undefined) {
      const identifier = channel === "email" ? value.toLowerCase() : value;
      identities.push({ service: channel, identifier });
    }
  }

  for (const identity of identities) {
    // The partial unique index only covers rows where identifier IS NOT NULL, so
    // the ON CONFLICT clause must repeat the same WHERE predicate.
    await pool.query(
      `INSERT INTO interlocutor_identities (interlocutor_id, service, identifier)
       VALUES ($1, $2, $3)
       ON CONFLICT (service, identifier) WHERE identifier IS NOT NULL
       DO UPDATE SET interlocutor_id = $1`,
      [ownerId, identity.service, identity.identifier],
    );
    log.info(`[stavrobot] Owner identity upserted: service=${identity.service}, identifier=${identity.identifier}`);
  }

  ownerInterlocutorId = ownerId;
  mainAgentId = seededMainAgentId;
  ownerIdentitySet = new Set(identities.map(({ service, identifier }) => `${service}:${identifier}`));
  ownerEmailEntries = identities
    .filter(({ service }) => service === "email")
    .map(({ identifier }) => identifier);

  return ownerId;
}

export interface Agent {
  id: number;
  name: string;
  systemPrompt: string;
  allowedTools: string[];
  allowedPlugins: string[];
  createdAt: Date;
}

export async function loadAgent(pool: pg.Pool | pg.PoolClient, agentId: number): Promise<Agent | null> {
  const result = await pool.query<{
    id: number;
    name: string;
    system_prompt: string;
    allowed_tools: string[];
    allowed_plugins: string[];
    created_at: Date;
  }>(
    "SELECT id, name, system_prompt, allowed_tools, allowed_plugins, created_at FROM agents WHERE id = $1",
    [agentId],
  );
  if (result.rows.length === 0) {
    return null;
  }
  const row = result.rows[0];
  return {
    id: row.id,
    name: row.name,
    systemPrompt: row.system_prompt,
    allowedTools: row.allowed_tools,
    allowedPlugins: row.allowed_plugins,
    createdAt: row.created_at,
  };
}

export async function createAgent(
  pool: pg.Pool,
  name: string,
  systemPrompt: string,
  allowedTools: string[],
  allowedPlugins: string[],
): Promise<number> {
  const result = await pool.query<{ id: number }>(
    "INSERT INTO agents (name, system_prompt, allowed_tools, allowed_plugins) VALUES ($1, $2, $3, $4) RETURNING id",
    [name, systemPrompt, allowedTools, allowedPlugins],
  );
  const newId = result.rows[0].id;
  log.info(`[stavrobot] Agent created: id=${newId}, name=${name}`);
  return newId;
}

export async function updateAgent(
  pool: pg.Pool,
  agentId: number,
  fields: { name?: string; systemPrompt?: string; allowedTools?: string[]; allowedPlugins?: string[] },
): Promise<void> {
  const setClauses: string[] = [];
  const values: unknown[] = [];
  let paramIndex = 1;

  if (fields.name !== undefined) {
    setClauses.push(`name = $${paramIndex++}`);
    values.push(fields.name);
  }
  if (fields.systemPrompt !== undefined) {
    setClauses.push(`system_prompt = $${paramIndex++}`);
    values.push(fields.systemPrompt);
  }
  if (fields.allowedTools !== undefined) {
    setClauses.push(`allowed_tools = $${paramIndex++}`);
    values.push(fields.allowedTools);
  }
  if (fields.allowedPlugins !== undefined) {
    setClauses.push(`allowed_plugins = $${paramIndex++}`);
    values.push(fields.allowedPlugins);
  }

  if (setClauses.length === 0) {
    return;
  }

  values.push(agentId);
  await pool.query(
    `UPDATE agents SET ${setClauses.join(", ")} WHERE id = $${paramIndex}`,
    values,
  );
  log.info(`[stavrobot] Agent updated: id=${agentId}`);
}

export async function listAgents(pool: pg.Pool): Promise<Agent[]> {
  const result = await pool.query<{
    id: number;
    name: string;
    system_prompt: string;
    allowed_tools: string[];
    allowed_plugins: string[];
    created_at: Date;
  }>(
    "SELECT id, name, system_prompt, allowed_tools, allowed_plugins, created_at FROM agents ORDER BY id",
  );
  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    systemPrompt: row.system_prompt,
    allowedTools: row.allowed_tools,
    allowedPlugins: row.allowed_plugins,
    createdAt: row.created_at,
  }));
}

export interface Memory {
  id: number;
  content: string;
  createdAt: Date;
  updatedAt: Date;
}

export async function loadAllMemories(pool: pg.Pool, agentId: number): Promise<Memory[]> {
  const result = await pool.query(
    "SELECT id, content, created_at, updated_at FROM memories WHERE agent_id = $1 ORDER BY created_at",
    [agentId],
  );
  return result.rows.map((row) => ({
    id: row.id as number,
    content: row.content as string,
    createdAt: row.created_at as Date,
    updatedAt: row.updated_at as Date,
  }));
}

export async function upsertMemory(pool: pg.Pool, agentId: number, id: number | undefined, content: string): Promise<{ id: number; rowCount: number }> {
  if (id === undefined) {
    const result = await pool.query(
      "INSERT INTO memories (agent_id, content) VALUES ($1, $2) RETURNING id",
      [agentId, content]
    );
    return { id: result.rows[0].id as number, rowCount: 1 };
  } else {
    const result = await pool.query(
      "UPDATE memories SET content = $1, updated_at = NOW() WHERE id = $2 AND agent_id = $3",
      [content, id, agentId]
    );
    return { id, rowCount: result.rowCount ?? 0 };
  }
}

export async function deleteMemory(pool: pg.Pool, agentId: number, id: number): Promise<number> {
  const result = await pool.query("DELETE FROM memories WHERE id = $1 AND agent_id = $2", [id, agentId]);
  return result.rowCount ?? 0;
}

export interface Compaction {
  id: number;
  summary: string;
  upToMessageId: number;
}

export interface InterlocutorInfo {
  interlocutorId: number;
  identityId: number;
  agentId: number;
  isOwner: boolean;
  displayName: string;
  mentionsOnly: boolean;
}

export async function resolveInterlocutorByName(
  pool: pg.Pool,
  displayName: string,
): Promise<{ id: number } | null> {
  const result = await pool.query<{ id: number }>(
    "SELECT id FROM interlocutors WHERE display_name = $1",
    [displayName],
  );
  if (result.rows.length === 0) {
    return null;
  }
  return { id: result.rows[0].id };
}

export async function resolveRecipient(
  pool: pg.Pool,
  displayName: string,
  service: string,
): Promise<{ identifier: string } | { disabled: true; displayName: string } | null> {
  const result = await pool.query<{ identifier: string | null; enabled: boolean }>(
    // Exclude soft-deleted identities (identifier IS NULL) from recipient resolution.
    `SELECT ii.identifier, i.enabled
     FROM interlocutors i
     LEFT JOIN interlocutor_identities ii ON ii.interlocutor_id = i.id AND ii.service = $2 AND ii.identifier IS NOT NULL
     WHERE i.display_name = $1`,
    [displayName, service],
  );
  if (result.rows.length === 0) {
    return null;
  }
  const row = result.rows[0];
  if (!row.enabled) {
    return { disabled: true, displayName };
  }
  if (row.identifier === null) {
    return null;
  }
  return { identifier: row.identifier };
}

export async function resolveInterlocutor(
  pool: pg.Pool,
  service: string,
  identifier: string,
): Promise<InterlocutorInfo | null> {
  if (service === "email") {
    const atIndex = identifier.lastIndexOf("@");
    const domain = atIndex !== -1 ? identifier.slice(atIndex + 1) : identifier;
    // LIKE treats % and _ as wildcards in the pattern. The domain is parameterized
    // (no SQL injection risk), but an unescaped % or _ in the domain would widen
    // the match beyond the intended exact-domain filter.
    const safeDomain = domain.replace(/%/g, "\\%").replace(/_/g, "\\_");
    const result = await pool.query<{
      interlocutor_id: number;
      identity_id: number;
      agent_id: number | null;
      display_name: string;
      identifier: string;
      mentions_only: boolean;
    }>(
      `SELECT i.id AS interlocutor_id, ii.id AS identity_id, i.agent_id,
              i.display_name, ii.identifier, i.mentions_only
       FROM interlocutor_identities ii
       JOIN interlocutors i ON i.id = ii.interlocutor_id
       WHERE ii.service = 'email' AND i.enabled = true
         AND ii.identifier LIKE '%@' || $1`,
      [safeDomain],
    );
    const matchedRow = result.rows.find((row) => matchesEmailEntry(identifier, row.identifier));
    if (matchedRow === undefined) {
      return null;
    }
    // Interlocutors with no assigned agent have their messages dropped by the queue.
    if (matchedRow.agent_id === null) {
      return null;
    }
    return {
      interlocutorId: matchedRow.interlocutor_id,
      identityId: matchedRow.identity_id,
      agentId: matchedRow.agent_id,
      isOwner: matchedRow.interlocutor_id === getOwnerInterlocutorId(),
      displayName: matchedRow.display_name,
      mentionsOnly: matchedRow.mentions_only,
    };
  }

  const result = await pool.query<{
    interlocutor_id: number;
    identity_id: number;
    agent_id: number | null;
    display_name: string;
    mentions_only: boolean;
  }>(
    `SELECT i.id AS interlocutor_id, ii.id AS identity_id, i.agent_id, i.display_name,
            i.mentions_only
     FROM interlocutor_identities ii
     JOIN interlocutors i ON i.id = ii.interlocutor_id
     WHERE ii.service = $1 AND ii.identifier = $2 AND i.enabled = true`,
    [service, identifier],
  );
  if (result.rows.length === 0) {
    return null;
  }
  const row = result.rows[0];
  // Interlocutors with no assigned agent have their messages dropped by the queue.
  if (row.agent_id === null) {
    return null;
  }
  return {
    interlocutorId: row.interlocutor_id,
    identityId: row.identity_id,
    agentId: row.agent_id,
    isOwner: row.interlocutor_id === getOwnerInterlocutorId(),
    displayName: row.display_name,
    mentionsOnly: row.mentions_only,
  };
}

export async function loadLatestCompaction(pool: pg.Pool, agentId: number): Promise<Compaction | null> {
  const result = await pool.query(
    "SELECT id, summary, up_to_message_id FROM compactions WHERE agent_id = $1 ORDER BY id DESC LIMIT 1",
    [agentId],
  );
  if (result.rows.length === 0) {
    return null;
  }
  const row = result.rows[0];
  return {
    id: row.id as number,
    summary: row.summary as string,
    upToMessageId: row.up_to_message_id as number,
  };
}

export async function saveCompaction(pool: pg.Pool, summary: string, upToMessageId: number, agentId: number): Promise<void> {
  if (summary.trim().length === 0) {
    throw new Error("saveCompaction: summary must not be empty or whitespace-only");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<{ id: number }>(
      "INSERT INTO compactions (summary, up_to_message_id, agent_id) VALUES ($1, $2, $3) RETURNING id",
      [summary, upToMessageId, agentId],
    );
    // Only the latest compaction per agent is ever read, so drop older rows for
    // this agent in the same transaction. Rows for other agents are untouched.
    await client.query(
      "DELETE FROM compactions WHERE agent_id = $1 AND id <> $2",
      [agentId, result.rows[0].id],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function loadMessages(
  pool: pg.Pool,
  agentId: number,
  compaction: Compaction | null,
): Promise<AgentMessage[]> {
  if (compaction === null) {
    const result = await pool.query(
      "SELECT content FROM messages WHERE agent_id = $1 ORDER BY id",
      [agentId],
    );
    return result.rows.map((row) => row.content as AgentMessage);
  }

  const result = await pool.query(
    "SELECT content FROM messages WHERE agent_id = $1 AND id > $2 ORDER BY id",
    [agentId, compaction.upToMessageId],
  );
  let messages = result.rows.map((row) => row.content as AgentMessage);

  // Drop any leading toolResult messages. These can appear when the compaction
  // boundary landed just before a tool-result row that belongs to a tool-use
  // block already included in the summary. Keeping them would produce an
  // orphaned tool_result with no preceding assistant/tool_use, which the API
  // rejects with a 400.
  let firstNonToolResult = 0;
  while (firstNonToolResult < messages.length && messages[firstNonToolResult].role === "toolResult") {
    firstNonToolResult++;
  }
  if (firstNonToolResult > 0) {
    messages = messages.slice(firstNonToolResult);
  }

  const syntheticMessage: AgentMessage = {
    role: "user",
    content: [{ type: "text", text: `[Summary of earlier conversation]\n${compaction.summary}` }],
    timestamp: Date.now(),
  };

  return [syntheticMessage, ...messages];
}

export async function saveMessage(
  pool: pg.Pool,
  message: AgentMessage,
  agentId: number,
  senderIdentityId?: number,
  senderAgentId?: number,
  autoSearchMessageIds: number[] = [],
): Promise<number> {
  const result = await pool.query<{ id: number }>(
    "INSERT INTO messages (role, content, agent_id, sender_identity_id, sender_agent_id, auto_search_message_ids) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
    [message.role, message, agentId, senderIdentityId ?? null, senderAgentId ?? null, autoSearchMessageIds],
  );
  return result.rows[0].id;
}

interface SeededCronEntry {
  marker: string;
  cronExpression: string;
  promptFile: string;
}

const SEEDED_CRON_ENTRIES: SeededCronEntry[] = [
  {
    marker: "[nightly-review]",
    cronExpression: "0 3 * * *",
    promptFile: "prompts/nightly-checkup-cron.txt",
  },
  {
    marker: "[daily-maintenance]",
    cronExpression: "0 4 * * *",
    promptFile: "prompts/daily-maintenance-cron.txt",
  },
];

export async function seedCronEntries(pool: pg.Pool): Promise<void> {
  for (const entry of SEEDED_CRON_ENTRIES) {
    let promptText: string;
    try {
      promptText = fs.readFileSync(entry.promptFile, "utf-8").trimEnd();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        log.warn(`[stavrobot] ${entry.promptFile} not found, skipping cron seed for ${entry.marker}.`);
        continue;
      }
      throw error;
    }

    const note = `${entry.marker} ${promptText}`;
    const manualFreezePrefix = `${entry.marker}[manual]`;

    // Scope the seed to the main agent's own entries. A subagent entry must never be
    // mistaken for the seeded maintenance job, or it could suppress or overwrite it.
    const existing = await pool.query<{ id: number; note: string }>(
      "SELECT id, note FROM cron_entries WHERE note LIKE $1 AND agent_id = $2",
      [`${entry.marker}%`, getMainAgentId()],
    );

    if (existing.rows.length === 0) {
      await pool.query(
        "INSERT INTO cron_entries (agent_id, cron_expression, note) VALUES ($1, $2, $3)",
        [getMainAgentId(), entry.cronExpression, note],
      );
      log.info(`[stavrobot] Cron entry created for ${entry.marker}.`);
    } else {
      const row = existing.rows[0];
      if (row.note.startsWith(manualFreezePrefix)) {
        log.info(`[stavrobot] Cron entry for ${entry.marker} is manually frozen, skipping update.`);
      } else if (row.note !== note) {
        await pool.query(
          "UPDATE cron_entries SET note = $1 WHERE id = $2 AND agent_id = $3",
          [note, row.id, getMainAgentId()],
        );
        log.info(`[stavrobot] Cron entry updated for ${entry.marker}.`);
      } else {
        log.info(`[stavrobot] Cron entry for ${entry.marker} is up to date.`);
      }
    }
  }
}

export interface CronEntry {
  id: number;
  agentId: number;
  cronExpression: string | null;
  fireAt: Date | null;
  note: string;
  script: string;
  timeoutSeconds: number;
}

function rowToCronEntry(row: Record<string, unknown>): CronEntry {
  return {
    id: row.id as number,
    agentId: row.agent_id as number,
    cronExpression: row.cron_expression as string | null,
    fireAt: row.fire_at as Date | null,
    note: row.note as string,
    script: row.script as string,
    timeoutSeconds: row.timeout_seconds as number,
  };
}

export async function createCronEntry(
  pool: pg.Pool,
  agentId: number,
  cronExpression: string | null,
  fireAt: Date | null,
  note: string,
  script: string,
  timeoutSeconds: number,
): Promise<CronEntry> {
  const result = await pool.query(
    "INSERT INTO cron_entries (agent_id, cron_expression, fire_at, note, script, timeout_seconds) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, agent_id, cron_expression, fire_at, note, script, timeout_seconds",
    [agentId, cronExpression, fireAt, note, script, timeoutSeconds],
  );
  return rowToCronEntry(result.rows[0]);
}

// ownerAgentId scopes the update to that agent's entries. When it is omitted the
// caller is the main agent, which may update any entry.
export async function updateCronEntry(
  pool: pg.Pool,
  id: number,
  fields: {
    agentId?: number;
    cronExpression?: string | null;
    fireAt?: Date | null;
    note?: string;
    script?: string;
    timeoutSeconds?: number;
  },
  ownerAgentId?: number,
): Promise<CronEntry | null> {
  const setClauses: string[] = [];
  const values: unknown[] = [];
  let paramIndex = 1;

  if ("agentId" in fields) {
    setClauses.push(`agent_id = $${paramIndex++}`);
    values.push(fields.agentId);
  }
  if ("cronExpression" in fields) {
    setClauses.push(`cron_expression = $${paramIndex++}`);
    values.push(fields.cronExpression);
  }
  if ("fireAt" in fields) {
    setClauses.push(`fire_at = $${paramIndex++}`);
    values.push(fields.fireAt);
  }
  if ("note" in fields) {
    setClauses.push(`note = $${paramIndex++}`);
    values.push(fields.note);
  }
  if ("script" in fields) {
    setClauses.push(`script = $${paramIndex++}`);
    values.push(fields.script);
  }
  if ("timeoutSeconds" in fields) {
    setClauses.push(`timeout_seconds = $${paramIndex++}`);
    values.push(fields.timeoutSeconds);
  }

  values.push(id);
  let where = `id = $${paramIndex++}`;
  if (ownerAgentId !== undefined) {
    where += ` AND agent_id = $${paramIndex++}`;
    values.push(ownerAgentId);
  }
  const result = await pool.query(
    `UPDATE cron_entries SET ${setClauses.join(", ")} WHERE ${where} RETURNING id, agent_id, cron_expression, fire_at, note, script, timeout_seconds`,
    values,
  );
  if (result.rows.length === 0) {
    return null;
  }
  return rowToCronEntry(result.rows[0]);
}

// Returns the number of deleted rows so the caller can report a not-found entry
// when ownerAgentId scoped the delete to another agent's rows.
export async function deleteCronEntry(pool: pg.Pool, id: number, ownerAgentId?: number): Promise<number> {
  const result = ownerAgentId === undefined
    ? await pool.query("DELETE FROM cron_entries WHERE id = $1", [id])
    : await pool.query("DELETE FROM cron_entries WHERE id = $1 AND agent_id = $2", [id, ownerAgentId]);
  return result.rowCount ?? 0;
}

export async function listCronEntries(pool: pg.Pool, agentId?: number): Promise<CronEntry[]> {
  const result = agentId === undefined
    ? await pool.query(
      "SELECT id, agent_id, cron_expression, fire_at, note, script, timeout_seconds FROM cron_entries ORDER BY id",
    )
    : await pool.query(
      "SELECT id, agent_id, cron_expression, fire_at, note, script, timeout_seconds FROM cron_entries WHERE agent_id = $1 ORDER BY id",
      [agentId],
    );
  return result.rows.map(rowToCronEntry);
}

export async function listCronEntryIdsByScript(pool: pg.Pool, scriptName: string): Promise<number[]> {
  const result = await pool.query<{ id: number }>(
    "SELECT id FROM cron_entries WHERE script = $1 ORDER BY id",
    [scriptName],
  );
  return result.rows.map((row) => row.id);
}

export type PageVisibility = "private" | "protected" | "public";

export function isPageVisibility(value: string): value is PageVisibility {
  return value === "private" || value === "protected" || value === "public";
}

// Maps each token name to the sha256 hex digest of the token.
export type PageTokens = Record<string, string>;

export interface Page {
  mimetype: string;
  data: Buffer;
  visibility: PageVisibility;
  tokens: PageTokens;
  queries: Record<string, string> | null;
  mutations: Record<string, string> | null;
  headers: Record<string, string> | null;
}

export async function getPageByPath(pool: pg.Pool, path: string): Promise<Page | null> {
  const result = await pool.query(
    "SELECT mimetype, data, visibility, tokens, queries, mutations, headers FROM pages WHERE path = $1 ORDER BY version DESC LIMIT 1",
    [path],
  );
  if (result.rows.length === 0) {
    return null;
  }
  const row = result.rows[0];
  const data = row.data as Buffer;
  // An empty data buffer is a tombstone left by deletePage(); treat it as not found.
  if (data.length === 0) {
    return null;
  }
  return {
    mimetype: row.mimetype as string,
    data,
    visibility: row.visibility as PageVisibility,
    tokens: row.tokens as PageTokens,
    queries: row.queries as Record<string, string> | null,
    mutations: row.mutations as Record<string, string> | null,
    headers: row.headers as Record<string, string> | null,
  };
}

export async function getPageQueryByPath(
  pool: pg.Pool,
  pagePath: string,
  queryName: string,
): Promise<{ query: string | null; visibility: PageVisibility; tokens: PageTokens } | null> {
  const result = await pool.query(
    "SELECT queries->>$2 AS query, visibility, tokens, data FROM pages WHERE path = $1 ORDER BY version DESC LIMIT 1",
    [pagePath, queryName],
  );
  if (result.rows.length === 0) {
    return null;
  }
  const row = result.rows[0];
  const data = row.data as Buffer;
  // An empty data buffer is a tombstone left by deletePage(); treat it as not found.
  if (data.length === 0) {
    return null;
  }
  return {
    query: row.query as string | null,
    visibility: row.visibility as PageVisibility,
    tokens: row.tokens as PageTokens,
  };
}

export async function getPageMutationByPath(
  pool: pg.Pool,
  pagePath: string,
  mutationName: string,
): Promise<{ mutation: string | null; visibility: PageVisibility; tokens: PageTokens } | null> {
  const result = await pool.query(
    "SELECT mutations->>$2 AS mutation, visibility, tokens, data FROM pages WHERE path = $1 ORDER BY version DESC LIMIT 1",
    [pagePath, mutationName],
  );
  if (result.rows.length === 0) {
    return null;
  }
  const row = result.rows[0];
  const data = row.data as Buffer;
  // An empty data buffer is a tombstone left by deletePage(); treat it as not found.
  if (data.length === 0) {
    return null;
  }
  return {
    mutation: row.mutation as string | null,
    visibility: row.visibility as PageVisibility,
    tokens: row.tokens as PageTokens,
  };
}

export async function upsertPage(
  pool: pg.Pool,
  path: string,
  mimetype?: string,
  content?: string,
  visibility?: PageVisibility,
  queries?: Record<string, string>,
  mutations?: Record<string, string>,
  headers?: Record<string, string>,
): Promise<string> {
  // Fetch the latest existing version (if any) to carry forward unchanged fields
  // and to compute the next version number.
  const existing = await pool.query<{
    version: number;
    mimetype: string;
    data: Buffer;
    visibility: PageVisibility;
    tokens: PageTokens;
    queries: Record<string, string> | null;
    mutations: Record<string, string> | null;
    headers: Record<string, string> | null;
  }>(
    "SELECT version, mimetype, data, visibility, tokens, queries, mutations, headers FROM pages WHERE path = $1 ORDER BY version DESC LIMIT 1",
    [path],
  );

  if (existing.rows.length === 0) {
    // New page: content and mimetype are required.
    if (content === undefined || mimetype === undefined) {
      return "Error: content and mimetype are required when creating a new page.";
    }
    // Empty data is a tombstone, so it must never carry visibility or tokens.
    const newVisibility = content === "" ? "private" : (visibility ?? "private");
    await pool.query(
      `INSERT INTO pages (path, mimetype, data, visibility, queries, mutations, headers, version)
       VALUES ($1, $2, convert_to($3, 'UTF8'), $4, $5, $6, $7, 1)`,
      [path, mimetype, content, newVisibility, queries !== undefined ? JSON.stringify(queries) : null, mutations !== undefined ? JSON.stringify(mutations) : null, headers !== undefined ? JSON.stringify(headers) : null],
    );
    return `Page created at /pages/${path}`;
  }

  const latest = existing.rows[0];

  // For updates, at least one field must be provided.
  if (mimetype === undefined && content === undefined && visibility === undefined && queries === undefined && mutations === undefined && headers === undefined) {
    return "Error: no fields to update. Provide at least one of mimetype, content, visibility, queries, mutations, or headers.";
  }

  const nextVersion = latest.version + 1;
  const newMimetype = mimetype ?? latest.mimetype;
  const willHaveEmptyData = content === undefined ? latest.data.length === 0 : content === "";
  // Empty data is a tombstone, so any row written with it must be private with
  // no tokens, or a later restore could revive access to a deleted page.
  const newVisibility = willHaveEmptyData ? "private" : (visibility ?? latest.visibility);
  // Edits keep tokens while the page stays protected; leaving protected drops
  // them, because a token for a public or private page must never work again.
  const newTokens = willHaveEmptyData || newVisibility !== "protected" ? "{}" : JSON.stringify(latest.tokens ?? {});
  const newQueries = queries !== undefined ? JSON.stringify(queries) : (latest.queries !== null ? JSON.stringify(latest.queries) : null);
  const newMutations = mutations !== undefined ? JSON.stringify(mutations) : (latest.mutations !== null ? JSON.stringify(latest.mutations) : null);
  const newHeaders = headers !== undefined ? JSON.stringify(headers) : (latest.headers !== null ? JSON.stringify(latest.headers) : null);

  if (content !== undefined) {
    await pool.query(
      `INSERT INTO pages (path, mimetype, data, visibility, tokens, queries, mutations, headers, version)
       VALUES ($1, $2, convert_to($3, 'UTF8'), $4, $5, $6, $7, $8, $9)`,
      [path, newMimetype, content, newVisibility, newTokens, newQueries, newMutations, newHeaders, nextVersion],
    );
  } else {
    // Carry forward the existing data unchanged.
    await pool.query(
      `INSERT INTO pages (path, mimetype, data, visibility, tokens, queries, mutations, headers, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [path, newMimetype, latest.data, newVisibility, newTokens, newQueries, newMutations, newHeaders, nextVersion],
    );
  }

  return `Page updated at /pages/${path}`;
}

export async function deletePage(pool: pg.Pool, path: string): Promise<boolean> {
  // Fetch the latest version to carry forward metadata and compute the next version.
  const existing = await pool.query<{
    version: number;
    mimetype: string;
    data: Buffer;
    visibility: PageVisibility;
    tokens: PageTokens;
    queries: Record<string, string> | null;
    mutations: Record<string, string> | null;
    headers: Record<string, string> | null;
  }>(
    "SELECT version, mimetype, data, visibility, tokens, queries, mutations, headers FROM pages WHERE path = $1 ORDER BY version DESC LIMIT 1",
    [path],
  );

  if (existing.rows.length === 0) {
    return false;
  }

  const latest = existing.rows[0];

  // If the latest version is already a tombstone, the page is already deleted.
  if (latest.data.length === 0) {
    return false;
  }

  const nextVersion = latest.version + 1;
  await pool.query(
    `INSERT INTO pages (path, mimetype, data, visibility, tokens, queries, mutations, headers, version)
     VALUES ($1, $2, convert_to('', 'UTF8'), 'private', '{}', $3, $4, $5, $6)`,
    [path, latest.mimetype, latest.queries !== null ? JSON.stringify(latest.queries) : null, latest.mutations !== null ? JSON.stringify(latest.mutations) : null, latest.headers !== null ? JSON.stringify(latest.headers) : null, nextVersion],
  );
  return true;
}

export interface PageVersion {
  path: string;
  version: number;
  mimetype: string;
  data: string;
  visibility: PageVisibility;
  tokenNames: string[];
  queries: Record<string, string> | null;
  mutations: Record<string, string> | null;
  headers: Record<string, string> | null;
  createdAt: Date;
}

export async function readPage(pool: pg.Pool, path: string, version?: number): Promise<PageVersion | null> {
  let result;
  if (version !== undefined) {
    result = await pool.query<{
      path: string;
      version: number;
      mimetype: string;
      data: string;
      visibility: PageVisibility;
      tokens: PageTokens;
      queries: Record<string, string> | null;
      mutations: Record<string, string> | null;
      headers: Record<string, string> | null;
      created_at: Date;
    }>(
      "SELECT path, version, mimetype, convert_from(data, 'UTF8') AS data, visibility, tokens, queries, mutations, headers, created_at FROM pages WHERE path = $1 AND version = $2",
      [path, version],
    );
  } else {
    result = await pool.query<{
      path: string;
      version: number;
      mimetype: string;
      data: string;
      visibility: PageVisibility;
      tokens: PageTokens;
      queries: Record<string, string> | null;
      mutations: Record<string, string> | null;
      headers: Record<string, string> | null;
      created_at: Date;
    }>(
      "SELECT path, version, mimetype, convert_from(data, 'UTF8') AS data, visibility, tokens, queries, mutations, headers, created_at FROM pages WHERE path = $1 ORDER BY version DESC LIMIT 1",
      [path],
    );
  }
  if (result.rows.length === 0) {
    return null;
  }
  const row = result.rows[0];
  return {
    path: row.path,
    version: row.version,
    mimetype: row.mimetype,
    data: row.data,
    visibility: row.visibility,
    tokenNames: Object.keys(row.tokens ?? {}).sort(),
    queries: row.queries,
    mutations: row.mutations,
    headers: row.headers,
    createdAt: row.created_at,
  };
}

export interface PageVersionSummary {
  version: number;
  createdAt: Date;
  isEmpty: boolean;
}

export async function listPageVersions(pool: pg.Pool, path: string): Promise<PageVersionSummary[]> {
  const result = await pool.query<{
    version: number;
    created_at: Date;
    data: Buffer;
  }>(
    "SELECT version, created_at, data FROM pages WHERE path = $1 ORDER BY version DESC",
    [path],
  );
  return result.rows.map((row) => ({
    version: row.version,
    createdAt: row.created_at,
    isEmpty: (row.data as Buffer).length === 0,
  }));
}

export async function restorePageVersion(pool: pg.Pool, path: string, version: number): Promise<string> {
  const sourceResult = await pool.query<{
    mimetype: string;
    data: Buffer;
    queries: Record<string, string> | null;
    mutations: Record<string, string> | null;
    headers: Record<string, string> | null;
  }>(
    "SELECT mimetype, data, queries, mutations, headers FROM pages WHERE path = $1 AND version = $2",
    [path, version],
  );
  if (sourceResult.rows.length === 0) {
    return `Error: version ${version} of page '${path}' not found.`;
  }
  const source = sourceResult.rows[0];

  // Restoring content keeps the page's current visibility and tokens, so a
  // restored deleted page stays private with no tokens.
  const latestResult = await pool.query<{
    version: number;
    visibility: PageVisibility;
    tokens: PageTokens;
  }>(
    "SELECT version, visibility, tokens FROM pages WHERE path = $1 ORDER BY version DESC LIMIT 1",
    [path],
  );
  if (latestResult.rows.length === 0) {
    return `Error: page '${path}' not found.`;
  }
  const latest = latestResult.rows[0];
  const nextVersion = latest.version + 1;
  // Empty data is a tombstone, so restoring one must leave the page private
  // with no tokens rather than carrying the current access settings forward.
  const sourceIsTombstone = source.data.length === 0;
  const restoredVisibility = sourceIsTombstone ? "private" : latest.visibility;
  const restoredTokens = sourceIsTombstone ? "{}" : JSON.stringify(latest.tokens ?? {});

  await pool.query(
    `INSERT INTO pages (path, mimetype, data, visibility, tokens, queries, mutations, headers, version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [path, source.mimetype, source.data, restoredVisibility, restoredTokens, source.queries !== null ? JSON.stringify(source.queries) : null, source.mutations !== null ? JSON.stringify(source.mutations) : null, source.headers !== null ? JSON.stringify(source.headers) : null, nextVersion],
  );

  return `Page '${path}' restored from version ${version} as version ${nextVersion}.`;
}

export type PageTokenUpdateResult =
  | "created"
  | "deleted"
  | "page_not_found"
  | "not_protected"
  | "token_exists"
  | "token_not_found";

interface PageTokenLatestRow {
  version: number;
  mimetype: string;
  data: Buffer;
  visibility: PageVisibility;
  tokens: PageTokens;
  queries: Record<string, string> | null;
  mutations: Record<string, string> | null;
  headers: Record<string, string> | null;
}

const PAGE_TOKEN_LATEST_SELECT = "SELECT version, mimetype, data, visibility, tokens, queries, mutations, headers FROM pages WHERE path = $1 ORDER BY version DESC LIMIT 1";

async function insertPageVersionWithTokens(
  pool: pg.Pool,
  path: string,
  latest: PageTokenLatestRow,
  tokens: PageTokens,
): Promise<void> {
  // Token changes insert a new version row rather than updating the latest row in
  // place. An edit that read the old token map before a concurrent create_token or
  // delete_token would otherwise insert that stale map as the next version, losing
  // the new token or reviving a revoked one; with append-only versions the UNIQUE
  // (path, version) constraint makes the stale writer fail loudly instead of
  // silently winning.
  await pool.query(
    `INSERT INTO pages (path, mimetype, data, visibility, tokens, queries, mutations, headers, version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      path,
      latest.mimetype,
      latest.data,
      latest.visibility,
      JSON.stringify(tokens),
      latest.queries !== null ? JSON.stringify(latest.queries) : null,
      latest.mutations !== null ? JSON.stringify(latest.mutations) : null,
      latest.headers !== null ? JSON.stringify(latest.headers) : null,
      latest.version + 1,
    ],
  );
}

export async function createPageToken(
  pool: pg.Pool,
  path: string,
  tokenName: string,
  tokenHash: string,
): Promise<PageTokenUpdateResult> {
  const existing = await pool.query<PageTokenLatestRow>(PAGE_TOKEN_LATEST_SELECT, [path]);
  if (existing.rows.length === 0) {
    return "page_not_found";
  }
  const latest = existing.rows[0];
  if (latest.data.length === 0) {
    return "page_not_found";
  }
  if (latest.visibility !== "protected") {
    return "not_protected";
  }
  if (Object.prototype.hasOwnProperty.call(latest.tokens, tokenName)) {
    return "token_exists";
  }
  await insertPageVersionWithTokens(pool, path, latest, { ...latest.tokens, [tokenName]: tokenHash });
  return "created";
}

export async function deletePageToken(
  pool: pg.Pool,
  path: string,
  tokenName: string,
): Promise<PageTokenUpdateResult> {
  const existing = await pool.query<PageTokenLatestRow>(PAGE_TOKEN_LATEST_SELECT, [path]);
  if (existing.rows.length === 0) {
    return "page_not_found";
  }
  const latest = existing.rows[0];
  if (latest.data.length === 0) {
    return "page_not_found";
  }
  if (latest.visibility !== "protected") {
    return "not_protected";
  }
  if (!Object.prototype.hasOwnProperty.call(latest.tokens, tokenName)) {
    return "token_not_found";
  }
  const tokens = { ...latest.tokens };
  delete tokens[tokenName];
  await insertPageVersionWithTokens(pool, path, latest, tokens);
  return "deleted";
}

export interface ScratchpadTitle {
  id: number;
  title: string;
}

export interface ScratchpadEntry {
  id: number;
  title: string;
  body: string;
}

export async function readScratchpad(pool: pg.Pool, agentId: number, id: number): Promise<ScratchpadEntry | null> {
  const result = await pool.query<{ id: number; title: string; body: string }>(
    "SELECT id, title, body FROM scratchpad WHERE id = $1 AND agent_id = $2",
    [id, agentId],
  );
  if (result.rows.length === 0) {
    return null;
  }
  const row = result.rows[0];
  return {
    id: row.id,
    title: row.title,
    body: row.body,
  };
}

export async function loadAllScratchpadTitles(pool: pg.Pool, agentId: number): Promise<ScratchpadTitle[]> {
  const result = await pool.query(
    "SELECT id, title FROM scratchpad WHERE agent_id = $1 ORDER BY created_at",
    [agentId],
  );
  return result.rows.map((row) => ({
    id: row.id as number,
    title: row.title as string,
  }));
}

export async function upsertScratchpad(pool: pg.Pool, agentId: number, id: number | undefined, title: string, body: string): Promise<{ id: number; rowCount: number }> {
  if (id === undefined) {
    const result = await pool.query(
      "INSERT INTO scratchpad (agent_id, title, body) VALUES ($1, $2, $3) RETURNING id",
      [agentId, title, body],
    );
    return { id: result.rows[0].id as number, rowCount: 1 };
  } else {
    const result = await pool.query(
      "UPDATE scratchpad SET title = $1, body = $2, updated_at = NOW() WHERE id = $3 AND agent_id = $4",
      [title, body, id, agentId],
    );
    return { id, rowCount: result.rowCount ?? 0 };
  }
}

export async function deleteScratchpad(pool: pg.Pool, agentId: number, id: number): Promise<number> {
  const result = await pool.query("DELETE FROM scratchpad WHERE id = $1 AND agent_id = $2", [id, agentId]);
  return result.rowCount ?? 0;
}

const MAX_SQL_RESULT_BYTES = 50 * 1024;

export interface StoredFile {
  id: string;
  filename: string;
  mimetype: string;
  size: number;
  description: string;
  createdAt: Date;
}

function rowToStoredFile(row: Record<string, unknown>): StoredFile {
  return {
    id: row["id"] as string,
    filename: row["filename"] as string,
    mimetype: row["mimetype"] as string,
    // pg returns BIGINT columns as strings, because a JavaScript number cannot
    // hold every 64-bit integer.
    size: Number(row["size"]),
    description: row["description"] as string,
    createdAt: row["created_at"] as Date,
  };
}

const STORED_FILE_COLUMNS = "id, filename, mimetype, size, description, created_at";

export async function insertStoredFile(pool: pg.Pool, id: string, filename: string, mimetype: string, size: number, description: string): Promise<void> {
  await pool.query(
    "INSERT INTO stored_files (id, filename, mimetype, size, description) VALUES ($1, $2, $3, $4, $5)",
    [id, filename, mimetype, size, description],
  );
}

export async function listStoredFiles(pool: pg.Pool): Promise<StoredFile[]> {
  const result = await pool.query<Record<string, unknown>>(
    `SELECT ${STORED_FILE_COLUMNS} FROM stored_files ORDER BY created_at DESC`,
  );
  return result.rows.map(rowToStoredFile);
}

export async function loadStoredFile(pool: pg.Pool, id: string): Promise<StoredFile | null> {
  const result = await pool.query<Record<string, unknown>>(
    `SELECT ${STORED_FILE_COLUMNS} FROM stored_files WHERE id = $1`,
    [id],
  );
  if (result.rows.length === 0) {
    return null;
  }
  return rowToStoredFile(result.rows[0]);
}

export async function deleteStoredFile(pool: pg.Pool, id: string): Promise<number> {
  const result = await pool.query("DELETE FROM stored_files WHERE id = $1", [id]);
  return result.rowCount ?? 0;
}

export async function executeSql(pool: pg.Pool, sql: string): Promise<string> {
  const result = await pool.query(sql);

  if (result.command === "SELECT") {
    const encoded = encodeToToon(result.rows);
    if (encoded.length > MAX_SQL_RESULT_BYTES) {
      const truncated = encoded.slice(0, MAX_SQL_RESULT_BYTES);
      return `${truncated}\n\n[TRUNCATED — result was ${encoded.length} bytes, showing first ${MAX_SQL_RESULT_BYTES}. Use LIMIT or narrow your SELECT to reduce output.]`;
    }
    return encoded;
  } else {
    return encodeToToon({ rowCount: result.rowCount });
  }
}
