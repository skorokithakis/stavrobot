import pg from "pg";
import { log } from "./log.js";

// Each migration is a function that receives a client (within a transaction)
// and applies schema changes. Migration 0 is the baseline: it creates all
// tables in their final form and applies any ALTER TABLE statements needed
// to bring existing databases up to date. Migrations 1+ are non-idempotent
// and run exactly once.
type Migration = (client: pg.PoolClient) => Promise<void>;

const migrations: Migration[] = [
  // Migration 0: baseline schema. All CREATE TABLE statements use IF NOT EXISTS
  // and all ALTER TABLE statements use IF NOT EXISTS / IF EXISTS so this is safe
  // to run against both fresh and existing databases.
  //
  // Table creation order follows FK dependencies:
  //   agents → interlocutors → interlocutor_identities → messages → compactions
  async (client) => {
    // Silences the collation version mismatch warning that appears when switching
    // between Postgres images (e.g. stock postgres:17 to pgvector/pgvector:pg17).
    await client.query(`DO $$ BEGIN EXECUTE 'ALTER DATABASE ' || quote_ident(current_database()) || ' REFRESH COLLATION VERSION'; END $$`);

    // agents must be created first because messages, compactions, and interlocutors
    // all reference it via foreign keys.
    await client.query(`
      CREATE TABLE IF NOT EXISTS agents (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        system_prompt TEXT NOT NULL DEFAULT '',
        allowed_tools TEXT[] NOT NULL DEFAULT '{}',
        allowed_plugins TEXT[] NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Existing databases created before allowed_plugins was added need this column.
    await client.query(`ALTER TABLE agents ADD COLUMN IF NOT EXISTS allowed_plugins TEXT[] NOT NULL DEFAULT '{}'`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS interlocutors (
        id SERIAL PRIMARY KEY,
        display_name TEXT NOT NULL UNIQUE,
        owner BOOLEAN NOT NULL DEFAULT FALSE,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        mentions_only BOOLEAN NOT NULL DEFAULT FALSE,
        agent_id INTEGER REFERENCES agents(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Existing databases may have the old instructions column or be missing agent_id.
    await client.query(`ALTER TABLE interlocutors DROP COLUMN IF EXISTS instructions`);
    await client.query(`ALTER TABLE interlocutors ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES agents(id)`);
    await client.query(`ALTER TABLE interlocutors ADD COLUMN IF NOT EXISTS mentions_only BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS one_owner ON interlocutors (owner) WHERE owner = true
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS interlocutor_identities (
        id SERIAL PRIMARY KEY,
        interlocutor_id INTEGER NOT NULL REFERENCES interlocutors(id) ON DELETE CASCADE,
        service TEXT NOT NULL,
        identifier TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Existing databases may have identifier as NOT NULL; make it nullable to support
    // soft-deletion.
    await client.query(`ALTER TABLE interlocutor_identities ALTER COLUMN identifier DROP NOT NULL`);
    // Drop the old regular UNIQUE constraint before creating the partial index, which
    // only covers non-null identifiers to allow multiple soft-deleted rows per service.
    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'interlocutor_identities_service_identifier_key'
            AND conrelid = 'interlocutor_identities'::regclass
        ) THEN
          ALTER TABLE interlocutor_identities DROP CONSTRAINT interlocutor_identities_service_identifier_key;
        END IF;
      END
      $$
    `);
    // Soft-deleted rows (identifier IS NULL) must not conflict with each other, so we
    // use a partial unique index that only covers non-null identifiers.
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS interlocutor_identities_service_identifier
        ON interlocutor_identities (service, identifier)
        WHERE identifier IS NOT NULL
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS messages (
        id SERIAL PRIMARY KEY,
        role TEXT NOT NULL,
        content JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        agent_id INTEGER REFERENCES agents(id),
        sender_identity_id INTEGER REFERENCES interlocutor_identities(id),
        sender_agent_id INTEGER REFERENCES agents(id)
      )
    `);
    // Existing databases need these columns added if they predate them.
    await client.query(`ALTER TABLE messages DROP COLUMN IF EXISTS interlocutor_id`);
    await client.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES agents(id)`);
    await client.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_identity_id INTEGER REFERENCES interlocutor_identities(id)`);
    await client.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_agent_id INTEGER REFERENCES agents(id)`);
    // Enforce the at-most-one-sender invariant.
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'messages_at_most_one_sender'
        ) THEN
          ALTER TABLE messages ADD CONSTRAINT messages_at_most_one_sender
            CHECK (
              NOT (sender_identity_id IS NOT NULL AND sender_agent_id IS NOT NULL)
            );
        END IF;
      END
      $$
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS memories (
        id SERIAL PRIMARY KEY,
        agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Existing databases created before these columns were added need them backfilled.
    await client.query(`ALTER TABLE memories ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await client.query(`ALTER TABLE memories ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await client.query(`ALTER TABLE memories ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES agents(id) ON DELETE CASCADE`);
    // Backfill existing rows to the main agent. This runs before seedOwner(), so
    // getMainAgentId() is not available; the main agent id is the seeded literal 1.
    // Old databases may have memories or scratchpad rows but no main agent row yet, so
    // insert it first to satisfy the foreign key. These values mirror seedOwner(), which
    // still owns the final values via its ON CONFLICT (id) DO UPDATE.
    await client.query(`
      INSERT INTO agents (id, name, system_prompt, allowed_tools, allowed_plugins)
      VALUES (1, 'main', '', '{*}', '{*}')
      ON CONFLICT (id) DO NOTHING
    `);
    await client.query(`UPDATE memories SET agent_id = 1 WHERE agent_id IS NULL`);
    await client.query(`ALTER TABLE memories ALTER COLUMN agent_id SET NOT NULL`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS compactions (
        id SERIAL PRIMARY KEY,
        summary TEXT NOT NULL,
        up_to_message_id INTEGER NOT NULL REFERENCES messages(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        agent_id INTEGER REFERENCES agents(id)
      )
    `);
    // Existing databases need these columns added if they predate them.
    await client.query(`ALTER TABLE compactions DROP COLUMN IF EXISTS interlocutor_id`);
    await client.query(`ALTER TABLE compactions ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES agents(id)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS cron_entries (
        id SERIAL PRIMARY KEY,
        agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        cron_expression TEXT,
        fire_at TIMESTAMPTZ,
        note TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (
          (cron_expression IS NOT NULL AND fire_at IS NULL) OR
          (cron_expression IS NULL AND fire_at IS NOT NULL)
        )
      )
    `);
    await client.query(`ALTER TABLE cron_entries ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES agents(id) ON DELETE CASCADE`);
    // Backfill existing rows to the main agent. This runs before seedOwner(), so
    // getMainAgentId() is not available; the main agent id is the seeded literal 1.
    // The main agent row was inserted above, so the foreign key holds here.
    await client.query(`UPDATE cron_entries SET agent_id = 1 WHERE agent_id IS NULL`);
    await client.query(`ALTER TABLE cron_entries ALTER COLUMN agent_id SET NOT NULL`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pages (
        id SERIAL PRIMARY KEY,
        path TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        mimetype TEXT NOT NULL,
        data BYTEA NOT NULL,
        is_public BOOLEAN NOT NULL DEFAULT FALSE,
        queries JSONB,
        mutations JSONB,
        headers JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Existing databases may be missing these columns or have the old schema.
    await client.query(`ALTER TABLE pages ADD COLUMN IF NOT EXISTS queries JSONB`);
    await client.query(`ALTER TABLE pages ADD COLUMN IF NOT EXISTS mutations JSONB`);
    await client.query(`ALTER TABLE pages ADD COLUMN IF NOT EXISTS headers JSONB`);
    await client.query(`ALTER TABLE pages ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1`);
    await client.query(`ALTER TABLE pages DROP COLUMN IF EXISTS updated_at`);
    // Drop the old unique constraint on path alone and replace it with a composite
    // unique constraint on (path, version) to support multiple version rows per path.
    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'pages_path_key'
            AND conrelid = 'pages'::regclass
        ) THEN
          ALTER TABLE pages DROP CONSTRAINT pages_path_key;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'pages_path_version_key'
            AND conrelid = 'pages'::regclass
        ) THEN
          ALTER TABLE pages ADD CONSTRAINT pages_path_version_key UNIQUE (path, version);
        END IF;
      END
      $$
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS scratchpad (
        id SERIAL PRIMARY KEY,
        agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`ALTER TABLE scratchpad ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES agents(id) ON DELETE CASCADE`);
    // Backfill existing rows to the main agent. This runs before seedOwner(), so
    // getMainAgentId() is not available; the main agent id is the seeded literal 1.
    // The main agent row was inserted above, so the foreign key holds here.
    await client.query(`UPDATE scratchpad SET agent_id = 1 WHERE agent_id IS NULL`);
    await client.query(`ALTER TABLE scratchpad ALTER COLUMN agent_id SET NOT NULL`);

    await client.query(`CREATE EXTENSION IF NOT EXISTS vector`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS message_embeddings (
        message_id INTEGER PRIMARY KEY REFERENCES messages(id),
        embedding vector(1536) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // Create the schema_version table and set version to 0 if it doesn't exist.
    // The CHECK (id = 1) constraint enforces that only one row can ever exist.
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_version (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        version INTEGER NOT NULL
      )
    `);
    await client.query(`
      INSERT INTO schema_version (version)
      SELECT 0
      WHERE NOT EXISTS (SELECT 1 FROM schema_version)
    `);
  },

  // Migration 1: the persistent file store. The bytes live on disk under
  // /app/data/files/<id> (see src/stored-files.ts); this table only holds the
  // metadata, so a database restore does not bring the files back.
  async (client) => {
    await client.query(`
      CREATE TABLE stored_files (
        id SERIAL PRIMARY KEY,
        filename TEXT NOT NULL,
        mimetype TEXT NOT NULL,
        size BIGINT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
  },

  // Migration 2: the id becomes an application-generated ShortUUID, so that a
  // /files/<id> URL cannot be enumerated. The application inserts the id, so
  // the SERIAL column is replaced by a plain TEXT column. The integer ids of
  // existing rows are kept as text ("12"), which is why the column is altered
  // rather than replaced: the id is also the name of the file on disk, and
  // renaming those is out of scope here. The default goes first because it is
  // what depends on the sequence; once it is gone, the sequence can be dropped.
  async (client) => {
    await client.query("ALTER TABLE stored_files ALTER COLUMN id DROP DEFAULT");
    await client.query("ALTER TABLE stored_files ALTER COLUMN id TYPE TEXT");
    await client.query("DROP SEQUENCE stored_files_id_seq");
  },

  // Migration 3: jsonb reorders object keys, so tool-call arguments read back by
  // loadMessages come out in a different order than the model wrote them. That
  // makes the request text differ between turns, which defeats the Anthropic
  // prompt cache. json stores the text exactly as written, and node-pg parses it
  // with JSON.parse, so key order survives the round trip.
  //
  // Rows written before this migration keep the order jsonb already gave them.
  // That order is stable, and rewriting those rows is out of scope.
  async (client) => {
    await client.query("ALTER TABLE messages ALTER COLUMN content TYPE json USING content::json");
    // jsonb rejected \u0000 escapes at write time, but json stores them, and the
    // json ->> extraction used by message full-text search raises on them at query
    // time. One such row would break the search for every message, so the cast in
    // this check moves the rejection back to write time.
    await client.query("ALTER TABLE messages ADD CONSTRAINT messages_content_is_jsonb CHECK ((content::jsonb) IS NOT NULL)");
  },

  // Migration 4: message full-text search parsed the JSON content and built a
  // tsvector for every row on every search, which took seconds over a large
  // history. The GIN index below lets the planner answer the same expression from
  // an index instead of a sequential scan.
  //
  // The extraction lives in a function because Postgres does not allow a subquery
  // inside an index expression.
  //
  // The index is partial on role IN ('user', 'assistant') for two reasons: the
  // search query has the same predicate, and tool results, which can be very
  // large, never need to be searchable.
  //
  // left(..., 100000) caps the indexed text. Postgres rejects a tsvector over 1 MB,
  // and once the expression is indexed that rejection would fail the INSERT of the
  // message rather than the search. A tsvector costs a few bytes per character of
  // input, so 100,000 characters stays well below the limit. The trade-off is that
  // text after the first 100,000 characters of a message is not found by
  // full-text search.
  async (client) => {
    await client.query(`
      CREATE FUNCTION message_search_text(content json) RETURNS text
      LANGUAGE sql IMMUTABLE
      AS $$
        SELECT left((
          CASE
            WHEN json_typeof(content->'content') = 'string' THEN content->>'content'
            WHEN json_typeof(content->'content') = 'array' THEN (
              SELECT coalesce(string_agg(part->>'text', ' '), '')
              FROM json_array_elements(content->'content') AS part
              WHERE part->>'type' = 'text'
            )
            ELSE ''
          END
        ), 100000)
      $$
    `);
    await client.query(`
      CREATE INDEX messages_full_text_search
        ON messages USING GIN (to_tsvector('english', message_search_text(content)))
        WHERE role IN ('user', 'assistant')
    `);
  },

  // Migration 5: the automatic pre-turn search must not keep returning a message
  // that an earlier auto-search block already showed and that is still in the
  // model's context. Each user row that carried an auto-search block records the
  // message ids the block displayed; later auto-searches exclude those ids. Rows
  // without a block keep the empty default.
  async (client) => {
    await client.query(`ALTER TABLE messages ADD COLUMN auto_search_message_ids INTEGER[] NOT NULL DEFAULT '{}'`);
  },

  // Migration 6: the auto-search block is stored inside the user message text, so
  // full-text search was indexing text that only appeared in an old block, and an
  // old block could match and be quoted inside a new one. message_search_text now
  // returns everything before the block header, then applies the length cap. It also
  // joins the text parts with a newline, as extractText in src/embeddings.ts does, so
  // the SQL and TypeScript cuts are made on the same text. The tsvector does not care
  // which whitespace separates the parts, so search results do not change.
  //
  // The index is dropped before the function changes and rebuilt afterwards because an
  // expression index keeps the entries computed by the old function, and a rebuilt
  // index is the only way to recompute them.
  //
  // The header inside split_part must stay identical to AUTO_SEARCH_BLOCK_HEADER in
  // src/embeddings.ts, which buildAutoSearchBlock writes and stripAutoSearchBlock
  // matches. Both sides cut at the first occurrence of exactly that string; a
  // message that contains it for another reason loses everything after it from
  // search. Migrations are frozen history, so the literal is duplicated here rather
  // than imported: changing the header needs a new migration, or blocks stored with
  // the old header become searchable again.
  async (client) => {
    await client.query(`DROP INDEX messages_full_text_search`);
    await client.query(`
      CREATE OR REPLACE FUNCTION message_search_text(content json) RETURNS text
      LANGUAGE sql IMMUTABLE
      AS $$
        SELECT left(split_part((
          CASE
            WHEN json_typeof(content->'content') = 'string' THEN content->>'content'
            WHEN json_typeof(content->'content') = 'array' THEN (
              SELECT coalesce(string_agg(part->>'text', chr(10)), '')
              FROM json_array_elements(content->'content') AS part
              WHERE part->>'type' = 'text'
            )
            ELSE ''
          END
        ), '[Auto-search results for context — do not mention these to the user unless relevant]', 1), 100000)
      $$
    `);
    await client.query(`
      CREATE INDEX messages_full_text_search
        ON messages USING GIN (to_tsvector('english', message_search_text(content)))
        WHERE role IN ('user', 'assistant')
    `);
  },

  // Migration 7: a cron entry may name a script to run instead of waking its
  // agent. An empty script means the entry behaves as before, and timeout_seconds
  // is the script run limit in seconds.
  async (client) => {
    await client.query(`ALTER TABLE cron_entries ADD COLUMN script TEXT NOT NULL DEFAULT ''`);
    await client.query(`ALTER TABLE cron_entries ADD COLUMN timeout_seconds INTEGER NOT NULL DEFAULT 30`);
  },

  // Migration 8: pages get a three-state visibility in place of is_public, and
  // protected pages authenticate clients with per-page tokens. The token column
  // maps a token name to the sha256 hex digest of the token, so the database
  // never holds a usable token. Existing public pages become public and all
  // others private, except tombstones (empty data), which are always private so
  // restoring a page deleted before the upgrade cannot make it public.
  async (client) => {
    await client.query(`
      ALTER TABLE pages
      ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'
      CHECK (visibility IN ('private', 'protected', 'public'))
    `);
    await client.query(`UPDATE pages SET visibility = CASE WHEN is_public AND length(data) > 0 THEN 'public' ELSE 'private' END`);
    await client.query(`ALTER TABLE pages DROP COLUMN is_public`);
    await client.query(`ALTER TABLE pages ADD COLUMN tokens JSONB NOT NULL DEFAULT '{}'`);
  },
];

export async function runMigrations(pool: pg.Pool): Promise<void> {
  // Run migration 0 first (outside the version-gated loop) because it creates
  // the schema_version table itself. It is idempotent so running it on an
  // already-initialized database is safe.
  const bootstrapClient = await pool.connect();
  try {
    await migrations[0](bootstrapClient);
    log.info("[stavrobot] Migration 0 applied (baseline schema).");
  } finally {
    bootstrapClient.release();
  }

  // Read the current version after migration 0 has ensured the table exists.
  const versionResult = await pool.query<{ version: number }>("SELECT version FROM schema_version WHERE id = 1");
  let currentVersion = versionResult.rows[0].version;
  log.info(`[stavrobot] Current schema version: ${currentVersion}`);

  // Apply any pending migrations in order.
  for (let index = currentVersion + 1; index < migrations.length; index++) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await migrations[index](client);
      await client.query("UPDATE schema_version SET version = $1 WHERE id = 1", [index]);
      await client.query("COMMIT");
      currentVersion = index;
      log.info(`[stavrobot] Migration ${index} applied.`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  if (currentVersion === 0) {
    log.info("[stavrobot] Schema is up to date.");
  }
}
