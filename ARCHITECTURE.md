# Architecture

Stavrobot is a single-user LLM-powered assistant (Anthropic Claude by default) exposed
as an HTTP server. It wraps the `@earendil-works/pi-agent-core` Agent class, persists
conversation history in PostgreSQL, and extends the agent with a plugin system that runs
arbitrary scripts in isolated Unix user accounts.

---

## Containers (docker-compose.yml)

| Service | Image / Build | Port | Networks | Role |
|---|---|---|---|---|
| `postgres` | `pgvector/pgvector:pg17` | internal | `database` | Primary database (with pgvector extension) |
| `app` | `./Dockerfile` | 10567→3000 | `default`, `database` | Main HTTP server + LLM agent |
| `plugin-runner` | `./plugin-runner` | internal:3003 | `default` | Executes plugin scripts |
| `coder` | `./coder` | internal:3002 | `default` | Runs `claude -p` for plugin authoring (optional, `coder` profile) |
| `python-runner` | `./python-runner` | internal | `default` | Executes Python snippets |
| `pg-backup` | `pgvector/pgvector:pg17` | — | `database` | Hourly pg_dump to `./data/db-backups` |
| `signal-bridge` | `./signal-bridge` | internal:8081 | `default` | Signal protocol bridge (optional profile) |

`postgres` is only on the `database` network, and only `app` and `pg-backup` join it.
The containers that run untrusted code (`python-runner`, `plugin-runner`, `coder`) and
`signal-bridge` are only on the default network, so they cannot resolve or connect to
the database. `app` joins both networks, so it can still reach the runners by service
name. The `database` network is `internal: true`, so it has no route to the internet;
neither `postgres` nor `pg-backup` needs one.

The app mounts `./data/main` read-write at `/app/config` so its configuration editor can
update `config.toml`. `plugin-runner`, `coder`, `signal-bridge`, and `python-runner`
mount it read-only and load it only when they start. The `plugin-runner` and `coder`
containers share `./data/plugins` and `./cache/plugins`.

---

## Message flow

```
External caller (Telegram / Signal / WhatsApp / email / another bot / Pebble Index / OpenAI API / CLI)
  → POST /chat  (or webhook endpoint)
  → request handler  (src/index.ts)
  → enqueueMessage  (src/queue.ts)
  → processQueue  (single-threaded, serialises all turns)
  → resolveTargetAgent  (allowlist + interlocutor lookup + mentions-only gate)
  → startTypingIndicator  (src/typing.ts, stopped in a finally around the attempt)
  → handlePrompt  (src/agent/index.ts)
  → Agent.prompt  (@earendil-works/pi-agent-core)
  → tool callbacks (execute_sql, manage_plugins, run_plugin_tool, …)
  → response string returned to synchronous callers
```

Webhook handlers acknowledge the request before their queued message is processed.

`POST /chat` also accepts an optional boolean `async` field. With `async: true`, the
handler validates the request and submits it through `enqueueMessage` once, then returns
`202 {"accepted":true}` without awaiting the turn. When the field is omitted or `false`,
the caller waits for the normal response string. The async path does not bypass the
queue, so its serialization, routing, owner-only `/stop`, and owner-steering behavior
remain the same. A present non-boolean `async` value is rejected before raw file
attachments are written.

`POST /chat` also accepts two optional fields that channels may supply:
`participant` (`{ id, name }`, the individual who sent a group message) and
`senderLabel` (a human-readable platform label for the sender). Malformed values are
ignored. The participant is threaded through the queue into `formatUserMessage`, which
adds a `Participant: <name> (<id>)` line between Sender and Text and appends ` [owner]`
when the participant id matches an owner identity. `senderLabel` is used only to annotate
rejected senders in the buffer below; it never overrides the Sender line, which is the
owner-controlled interlocutor display name.

`POST /chat` also accepts an optional boolean `addressedToBot`, which a channel sets when
the message mentions the bot or replies to one of its messages. Only a literal `true`
counts; absent or any other value means the message does not address the bot. It feeds
the mentions-only gate described below. The Telegram channel sets it when a message
mentions the bot by username or replies to one of the bot's messages.

On Telegram, a message that replies to another gets a one-line
`[In reply to <author>: "<quoted text>"]` prefix added to its text before it reaches the
agent, except when the message has no text of its own or its text starts with `/`.
Attachment-only replies stay textless, and commands must keep their exact text. The
quoted text has whitespace runs collapsed to one space and is truncated at 300 code
points; the author reads `you` when the bot wrote the
replied-to message and `unknown` when it cannot be resolved. A forum topic's
topic-creation service message is not treated as a reply.

Group messages are routed by the group's channel ID, carried in `sender`: a Telegram group
uses its negative chat ID and a Signal group uses its group ID. The allowlist and the
interlocutor lookup match against that ID, so a group is a first-class interlocutor rather
than a collection of its members. The `Participant` line names the individual member who
sent the message within the group.

An interlocutor with `mentions_only` set drops messages that do not address the bot. The
gate runs in `resolveTargetAgent` after the interlocutor lookup and only applies to
the channels whose record in the channel table (`src/channels.ts`, field `reportsMentions`)
says they can report a mention; on every other source
the flag has no effect, because those channels cannot detect a mention and the flag would
drop everything. Dropped messages are not recorded as rejected senders and log a single
text-free info line instead of the warn-level unresolved-target line. Owner direct chats
return earlier in `resolveTargetAgent`, so the flag does not affect them.

Owner messages arriving while a turn is in progress are **steered** into the running
turn via `Agent.steer()` rather than queued. This applies to a message from an owner
identity on a channel with `ownerMessagesSteer` set in the channel table
(`src/channels.ts`), and to a direct call with no source (the CLI), which is always
treated as the owner. Non-owner messages are always queued.
A message with one or more attachments is never steered, because a steered message
carries text only and the files would be lost. It is queued and runs as its own turn
with its attachments, even when its sender would otherwise qualify for steering.

The queue is a plain in-memory array (`queue: QueueEntry[]`) with a single `processing`
boolean flag. It is strictly single-threaded — only one `handlePrompt` call runs at a
time. `handlePrompt` additionally enforces this with a module-level `handlePromptInProgress`
flag that throws if re-entered, turning any future queue re-entrancy bug into a loud
failure instead of silent state corruption.

While a turn runs, the chat that triggered it shows a typing indicator (`src/typing.ts`),
started after routing succeeds (so dropped messages never show it) and stopped in a
`finally` around that single attempt, which clears it on success, error, `/stop` abort and
before the 30 s retry sleep. It only applies to channel entries that have a sender and a
transport in the `createTypingChannel` switch (`telegram`, `signal` and `whatsapp`; the
`email` and `bot` cases return no indicator); a group message shows it only when the message
addresses the bot (`addressedToBot`), since unaddressed group chatter is not answered. Every other
source (cron, cli, agent, plugins) gets nothing. Telegram refreshes `sendChatAction
action=typing` every 4 s and clears the timer on stop, because the client hides the
indicator itself. Signal refreshes `POST /typing` on the bridge every 10 s and sends
`{ stop: true }` on stop. WhatsApp sends `sendPresenceUpdate('composing', jid)` every
10 s and `'paused'` on stop, skipping silently when the socket is not connected. The
indicator calls are fire-and-forget: failures are logged at warn level and never fail,
delay or retry the turn. Every show and clear goes through one module-level serial
promise chain, so a slow show cannot land after a later clear and each turn's clear runs
before the next turn's show; refresh ticks are skipped while a show is still pending and
queued shows are skipped once the indicator is stopped. Telegram and Signal HTTP calls
are bounded by a 5 s timeout so a stuck request cannot stall the chain.

Retries: up to 3 attempts with a 30-second delay between them. A turn that fails *before*
any message beyond the initial user row is persisted is retried normally. A turn that
fails *after* the subscribe callback has persisted an assistant or toolResult message
throws `TurnProgressPersistedError` from `handlePrompt`; the queue treats this as
terminal (no retry) because reloading the persisted messages would replay every tool
side effect that already ran (duplicate outbound messages, duplicate external calls).
The same applies to other non-retryable failures: `AbortError`, `AuthError`, and
HTTP 400/401 provider errors bypass the retry loop and resolve with a user-facing
message. Only 400 and 401 are special-cased; other 4xx errors (e.g. 429 rate
limits, 403 forbidden) follow the normal retry path.

---

## Async tool callback flow

Two patterns exist for long-running work that cannot block the HTTP response:

### Async plugin tools (`manifest.async = true`)
1. `app` calls `POST /bundles/<plugin>/tools/<tool>/run` on `plugin-runner`.
2. `plugin-runner` responds **202** immediately.
3. `plugin-runner` spawns the script in a detached `void (async () => { … })()` block
   with a 5-minute timeout.
4. On completion (success or failure), `plugin-runner` calls `postCallback()`, which
   POSTs `{ source: "plugin:<plugin>/<tool>", message: "…" }` to `app:3000/chat`.
5. The app enqueues this as a new message, which the agent processes as a follow-up.

### Async init scripts (`manifest.init.async = true`)
Same pattern, but triggered during `POST /install` or `POST /update`. The HTTP response
is sent before the init script runs. The source is `plugin:<plugin>/init`.

### Coder tasks (`request_coding_task` tool)
1. `app` calls `POST /code` on `coder` with `{ taskId, plugin, message }`.
2. `coder` responds **202** immediately and spawns a Python `Thread`.
3. The thread runs `claude -p` as the plugin's Unix user (10-minute timeout).
4. On completion, `coder` POSTs `{ source: "coder", message: "…" }` to `app:3000/chat`.
5. The app enqueues this as a new message.

All three callback paths re-enter the queue via `POST /chat` with Basic Auth using the
app password. The `source` field routes them to the main agent's conversation.

Each callback path (`postCallback` in the plugin-runner, `post_result` in the coder)
retries the POST with growing backoff (5s, 15s, 30s, 60s, 120s between attempts) on
network errors and non-2xx responses, so a brief app restart does not silently lose an
async result. There is no persistent outbox: if every retry fails, the result is logged
as an error and discarded.

---

## Agent setup (src/agent/index.ts)

The single `Agent` instance is created in `createAgent()` and shared across all
conversations. Per-turn, `handlePrompt()` swaps the conversation history and system
prompt by assigning `agent.state.messages` directly, with the rebuilt system prompt as
the leading `system` message. Since Pi 0.86 the transcript owns the prompt and
`agent.state.systemPrompt` is read-only. System messages are never persisted to the
`messages` table; only user, assistant, and toolResult rows are saved.

### Main agent identity

The main agent is seeded at startup by `seedOwner()` in `src/database.ts` with a fixed
`INSERT … VALUES (1, 'main', '', '{*}', '{*}') ON CONFLICT (id) DO UPDATE …`. Its
database ID is always `1` — this is an invariant of the seed INSERT and must not change.
After seeding, the ID is cached in a module-level variable and exposed via
`getMainAgentId()` (also in `src/database.ts`). All routing, permission checks, and
user-facing strings use `getMainAgentId()` rather than the literal `1`. The only places
the literal `1` appears are the seed INSERT itself (`src/database.ts`) and the baseline
migration's `memories`/`scratchpad`/`cron_entries` `agent_id` backfill, which runs
before `seedOwner()` and therefore cannot call `getMainAgentId()`. Because that migration
may run on a database that has memory, scratchpad, or cron rows but no agents yet, it
inserts the same main agent row
first (`ON CONFLICT (id) DO NOTHING`) so the backfill satisfies the foreign key; the
`seedOwner()` upsert still sets the final values. Because explicit IDs do not advance the
`agents.id` sequence, `seedOwner()` then calls `setval` to move the sequence to
`MAX(id)`, so the first subagent insert does not collide with the main agent.

### System prompt assembly (per turn)
- **Main agent**: `baseSystemPrompt` + optional `customPrompt` + timezone/hostname suffix
  + injected memories (full text) + scratchpad titles + plugin list.
- **Subagent**: `baseAgentPrompt` + timezone/hostname suffix + filtered plugin list
  (only plugins the subagent has access to, with tool-level detail) + subagent's own
  `system_prompt` from the DB + its own memories (full text) + its own scratchpad titles.

### Tool filtering for subagents
Subagents have `allowed_tools TEXT[]` and `allowed_plugins TEXT[]` in the DB.
`filterToolsForSubagent()` wraps tool `execute` functions to enforce action-level
restrictions (e.g. `"manage_interlocutors.list"` allows only the `list` action).
`run_plugin_tool` is controlled exclusively by `allowed_plugins`, not `allowed_tools`.
The main agent (id=1) always has `allowed_tools = '{*}'` and `allowed_plugins = '{*}'`.
Subagents never get `send_agent_message`, even if `allowed_tools` lists it. They report
to the main agent through their final text response (see "Subagent reports" below).
`manage_knowledge` is always granted to every subagent in full, regardless of
`allowed_tools`, so each agent can keep private memories and a scratchpad.
`manage_cron` can be granted through `allowed_tools`; a subagent can then only create,
list, update, and delete its own cron entries. Ownership is taken from the turn context,
so passing `agent_id` is rejected for subagents. Only the main agent sees all entries and
can create or reassign an entry for any agent.

### Subagent reports
When a subagent turn ends successfully, `processQueue` (`src/queue.ts`) forwards the
final text to the main agent as an agent message (source `"agent"`, sender = the
subagent's ID). This happens for every trigger: an inbound interlocutor message, a
message from the main agent, or anything else. A final that is empty or exactly
`NOTHING_TO_REPORT` (trimmed, case-insensitive) is not forwarded. Failed and aborted
turns are not forwarded. The forward is enqueued without being awaited, because the
main agent's turn runs behind the current one in the same queue.

A subagent turn triggered by an inbound chat message is nudged when it ends without a call
to a send tool, but only if its final text is one the queue would forward to the main agent
(non-empty and not `NOTHING_TO_REPORT`). Which chat channels are nudged
(`nudgesSilentSubagent`) and which tool names count as a send (`sendToolName`) are recorded
per channel in the channel table (`src/channels.ts`). That catches a reply that was written
in the final text by mistake. An empty or `NOTHING_TO_REPORT` final is a deliberate silence
and is not nudged, so a reply is not required. Any send-tool call counts, even if its result
is an error. The nudge is a system-notice user message prompted once more within the same
turn
(persisted like a steered message). At most one nudge is sent; if the nudged turn still
makes no send call, the turn is accepted and its last text is returned. Turns triggered
by `agent`, email, CLI, cron, or any other non-chat source, and all main agent turns, are
never nudged.

### Context compaction
After every turn whose history exceeds the compaction threshold (60% of the effective
context budget), a background task (non-blocking) runs `escalatingSummarize()` on the
oldest messages. The summarizer input is first truncated to the compaction threshold, so
an oversized summary from a previous run cannot grow the compaction row. The summarizer
tries the compaction prompt; if the result is empty or not shorter than the input it
retries with a bullet-point prompt, and if that also fails it falls back to deterministic
truncation capped at 10% of the effective context, keeping the newest material. The summary
is stored in `compactions` and prepended as a synthetic user message on the next load.
Each save inserts the new row and deletes that agent's older rows in the same transaction,
so only the latest compaction per agent is kept. A `compactionInProgress` boolean prevents
concurrent compaction runs.

### Context truncation
`truncateContext()` trims the largest text blocks first (by character count) to fit
within 80% of the model's context window. Applied via `transformContext` callback on
every `Agent.prompt()` call.

---

## Built-in tools (src/agent/index.ts)

| Tool name | Always present | Conditional |
|---|---|---|
| `execute_sql` | ✓ | |
| `manage_knowledge` | ✓ | |
| `manage_cron` | ✓ | |
| `run_python` | ✓ | |
| `manage_pages` | ✓ | |
| `manage_uploads` | ✓ | |
| `db_search` | ✓ | |
| `manage_files` | ✓ | |
| `manage_interlocutors` | ✓ | |
| `manage_agents` | ✓ | |
| `send_agent_message` | ✓ (main agent only) | |
| `manage_plugins` | ✓ | |
| `run_plugin_tool` | ✓ | |
| `request_coding_task` | | `config.coder` present |
| `send_signal_message` | ✓ | |
| `send_telegram_message` | | `config.telegram` present |
| `send_whatsapp_message` | | `config.whatsapp` present |
| `send_email` | | `config.email.smtpHost` present |
| `send_bot_message` | ✓ | |

All tools are wrapped by `wrapToolWithLogging()` which logs the tool name, truncated
params, and truncated result at `info` level.

### db_search tool (src/search.ts)
- Tool name: `db_search`.
- Searches as the agent currently running the turn (`currentAgentId`). Messages and
  the compaction boundary are scoped to that agent, so no agent ever sees another
  agent's conversation history.
- `memories` and `scratchpad` results are always filtered to
  `agent_id = <searching agent>`, for both the main agent and subagents.
- The main agent searches all public tables with text-like columns via PostgreSQL
  full-text search (`to_tsvector` / `plainto_tsquery`). Excludes `messages` and
  `compactions` tables from the table scan.
- Subagents skip the generic table scan entirely and search only their own messages,
  memories, and scratchpad entries.
- Searches `messages` separately with a JSONB-aware text extraction query.
- If `config.embeddings` is present (OpenAI API key), also runs a semantic vector
  search on `message_embeddings` and merges results via Reciprocal Rank Fusion (RRF,
  k=60).
- The automatic pre-turn search in `src/agent/index.ts` calls `runSearch` with the
  main agent id, so it only returns main-agent knowledge rows.
- Default limit: 10 rows per table; max: 20.

---

## Plugin system

Plugins live in `/plugins/<name>/` (shared volume between `plugin-runner` and `coder`).

### Directory layout
```
/plugins/<name>/
  manifest.json          # bundle manifest (name, description, config schema, init)
  config.json            # runtime config (owned by the plugin's user, so plugin code can edit it)
  <tool-name>/
    manifest.json        # tool manifest (name, description, entrypoint, parameters, async?)
    <entrypoint>         # executable script (any language, run via shebang)

/plugins/.git-installed/<name>   # empty marker file; presence means git-installed (non-editable)
/plugins/.permissions/<name>.json # JSON array of permitted tool names; root-owned (`plugin-permissions.ts`)
```

### Git-installed vs editable plugins
- A plugin is **editable** unless `plugin-runner` installed it from git. The coder
  edits editable plugins, so this flag determines whether `manage_plugins update` and
  the coder may operate on a plugin.
- Editability is recorded by a marker file at `/plugins/.git-installed/<name>` (the
  directory is root-owned and not writable by plugin users). `isEditable(name)` is
  simply "marker does not exist" — the old check for a `.git` directory was wrong,
  because the coder may run `git init` in an editable plugin.
- `install` writes the marker once the clone is moved into place and removes it again
  if a later install step fails and the plugin directory is removed, so the marker
  only exists while its plugin does. `remove` deletes the marker (force, since editable
  plugins have none).
- On startup, if `/plugins/.git-installed/` does not exist it is created and a marker
  is written for every plugin directory that currently has a `.git` directory (one-time
  migration for plugins installed before markers existed). Markers are staged in a
  temporary dot-prefixed directory that is renamed into place once the scan completes,
  so a crash cannot leave a partial marker directory behind. If the directory already
  exists, startup does nothing, so a later `git init` does not reclassify a plugin.
- Directory scans (`loadBundles`, `migrateExistingPlugins`) skip all dot-prefixed
  entries (`.git-installed`, `.permissions`, `.git-installed-tmp`, `.tmp-install-*`); valid
  plugin names never start with a dot.

### Updating git-installed plugins
- Every git command on an existing checkout (the `HEAD` and `origin/HEAD`
  `rev-parse`s, `fetch --all`, `remote set-head origin --auto`, the changelog
  `log`, and both `reset --hard` calls, including the rollback after a failed
  sync init) runs as the plugin's own user, with only `PATH` and `HOME` in its
  environment and `HOME` set to `/cache/<name>/home`. The plugin user owns
  `.git/config`, and settings such as `core.fsmonitor` or `core.sshCommand` run
  commands, so git must never read that file as root. Consequently git no longer
  sees root's `~/.ssh`, `~/.git-credentials`, or `~/.gitconfig`, so an update can
  only fetch from a remote that needs no credentials.
- The initial clone in `install` still runs as root, because it works in a fresh
  temporary directory that holds no plugin-controlled config yet. The checkout is
  chowned to the plugin user right after, which is what lets git accept it: the
  image sets no `safe.directory` wildcard, so any git command that runs as root on
  a plugin-owned checkout would fail.
- Files written during a reset are created by the plugin user, so no chown is
  needed after it.
- `update` records `git rev-parse HEAD`, fetches, runs
  `git remote set-head origin --auto` (so clones without an `origin/HEAD` ref and
  remotes whose default branch was renamed both resolve), then resets hard to
  `origin/HEAD` and records HEAD again.
- If HEAD did not change, `update` returns with `changed: false`. It skips the init
  script (sync and async), config defaults, and the instructions relay.
- If HEAD changed, it computes a bounded changelog (`git log --oneline -n 21
  old..origin/HEAD`, truncated to 20 lines with a note) before the reset, runs the init
  script (sync or async), applies config defaults, and returns `changed: true` with the
  short `from` and `to` hashes. It includes the `instructions` field only when the
  manifest's `instructions` value differs from the pre-update manifest, along with the
  relay-instructions line.
- `manage_plugins` appends the `instructions` text to the tool result (under "Setup
  instructions:"), so the agent can relay instructions from both install and update
  responses.
- If the sync init fails, `update` resets the checkout back to the pre-update commit
  before returning 500, so the next update still sees a change and retries the
  init. Async init failures are reported through the callback and do not
  roll back the checkout.

### Plugin config schema
- A manifest's `config` entry may set `type`: `secret` (the default), `text`,
  `boolean`, `number`, or `select`. A `select` needs a non-empty `options` array of
  strings. `"secret": false` is the legacy spelling of `text`, and an explicit `type`
  wins over it.
- `resolveConfigSchema`/`resolveConfigField` in `bundle-registry.ts` are the single
  source of truth for the effective type. An unknown `type`, or a `select` without
  usable options, falls back to `secret` and logs a `console.warn` naming the plugin
  and key, so a malformed manifest never fails install or update.
- `GET /bundles/<name>/config` returns the resolved schema (`description`, `required`,
  `type`, and `options` for selects; no separate `secret` flag, because `type` is the
  single source of truth) alongside the raw values. `POST /configure` validates
  provided values against the resolved type: booleans must be JSON booleans, numbers
  finite JSON numbers, and select values one of the declared options. Rejections
  return 400 naming the key and the expected type, never the rejected value.
- Secret and text values are not type-checked, because the MCP plugin's `server` key
  is a secret field that legitimately accepts either an object or a JSON string.
- Manifest `default` values are not validated, and existing `config.json` values are
  not converted.

### MCP plugins
- A plugin can wrap an MCP (Model Context Protocol) server instead of scripts: its
  `manifest.json` declares `"type": "mcp"`, and its tools come from the live server, not
  from tool directories. The plugin directory holds `manifest.json` and `config.json`
  (the server spec under the single `server` key), and may also hold
  files a server needs, such as copied credentials.
- Supported spec shapes (an object or a JSON string is accepted; a Claude Desktop
  `"type": "stdio" | "http"` key is accepted and ignored, `command` vs `url` selects the
  transport, and unknown fields and non-http(s) URLs are rejected):
  - stdio: `{ "command": string, "args"?: string[], "env"?: Record<string, string> }`
  - streamable HTTP: `{ "url": string, "headers"?: Record<string, string> }`
- The spec usually contains secrets, so it can be written but is never returned to the
  agent. `configure` with `server` replaces the spec and disconnects the current
  connection, so the next use reconnects with the new spec.
- Stdio servers run as the plugin's user: the transport starts
  `setpriv --reuid=<uid> --regid=<gid> --clear-groups -- /usr/bin/env -- <spec env> <command> <args>`,
  with `cwd` and `HOME` set to the plugin directory. The spec's `env` is applied only
  after the privilege drop, so it cannot influence the launcher.
- Connections are on demand: the first tool call or detail request opens the transport,
  runs `listTools`, and caches the tools in memory; `add_mcp` and `update` also connect
  explicitly. `GET /bundles` (the listing) never connects and reports cached tools only;
  `GET /bundles/<name>` connects when needed and returns an `error` field if the server is
  unreachable. Connecting is bounded by the 30-second tool timeout. `update` disconnects
  and reconnects, refreshing the tool list; `remove` disconnects too.
- Permissions are checked before connecting, so a disabled or non-permitted tool never
  starts a server. A call that finishes within 30 seconds returns normally; a longer one
  returns `202` and its result or failure is posted back with `postCallback()` under
  `plugin:<name>/<tool>`. The whole call is capped at 5 minutes. MCP tool manifests are
  always marked async, so `run_plugin_tool` refuses to batch them.
- MCP plugins are never editable, so the coder refuses to work on them. `add_mcp` (app
  route `POST /api/settings/plugins/add-mcp`, proxied to plugin-runner `POST /add-mcp`)
  creates the plugin even if the first connection fails, and warns that the spec needs
  fixing; `update` retries.
- Dependency: `@modelcontextprotocol/client` (pinned `2.3.1`), plugin-runner's only
  runtime dependency; the stdio transport comes from its `/stdio` subpath.
- Non-goals: MCP resources, prompts, OAuth, and the deprecated HTTP+SSE transport.

### Security isolation
- Each plugin gets a dedicated system user `plug_<name>` (UID/GID created by
  `plugin-runner` via `useradd --system`).
- The plugin directory is `chmod 700` and owned by that user, so plugins cannot read
  each other's files or `config.json`.
- The plugin user can still replace its own `config.json` with a symlink to another
  plugin's `config.json`, so the root runner never follows one (`plugin-config.ts`).
  Reads by `configure`, the manifest-default application, the permissions
  migration, and `update`'s missing-config check open the file with `O_NOFOLLOW` and
  treat a symlink, a directory, or a file that is not a JSON object as an absent
  config, so the other plugin's values are never merged into the attacker's
  config. Every read of a plugin's `config.json` by the root runner uses this
  helper, so no root read of a plugin-owned `config.json` follows a symlink or
  reads a file that is not a regular file. Both the read and the write open are
  non-blocking, because the plugin user can replace the file with a FIFO and a
  blocking open would stall the single-threaded runner.
  Writes (`configure`, manifest defaults, the permissions migration) remove any
  existing symlink, then open or create the file with `O_NOFOLLOW` and
  `O_NONBLOCK` but without truncating. They check through the descriptor that it
  is a regular file with a single link and fail otherwise, and only then
  truncate, write, and set ownership with `fchown` on the open file rather than
  by path. A symlink, FIFO, or hard link planted in the gap before the open
  therefore makes the write fail instead of redirecting it or emptying the
  linked file.
- The plugin user owns `/cache/<name>/`, so it can also swap that directory's
  entries for symlinks. The runner's `chmod 700` of `/cache/<name>/home` before a
  script runs is done with `fchmod` on a descriptor opened with `O_DIRECTORY`
  and `O_NOFOLLOW`, so a symlink planted there fails instead of having its target
  chmodded.
- `manifest.json` reads in `loadBundles` and `writeMcpInstructions` do not use
  these helpers.
- Scripts are spawned with `spawn(entrypoint, [], { uid, gid })` — never as root.
- `config.json` is never returned to the LLM agent; only key presence/absence is
  reported. `config.json` holds no permissions; the user sets them through the web UI
  only, and the runner stores them outside the plugin directory (see Permissions).
- The app's plugin config proxy (`GET /api/settings/plugins/<name>/config`) likewise
  never returns secret config values to the browser: it rewrites the plugin-runner
  response to `{ schema, set, values }`, where `schema` holds only each key's
  description/required/type (`options` too for selects; manifest defaults are
  stripped), `set` is a boolean per key, and `values` holds saved values only for
  non-secret types. An unknown or malformed type is treated as secret. Saving still
  goes through `POST /configure`, which accepts values and merges them server-side.
- The Docker socket is never mounted into any container.
- Only `app` and `pg-backup` join the `database` network, which is `internal: true`.
  `postgres` is attached to that network alone, so the containers that run untrusted
  code (`python-runner`, `plugin-runner`, `coder`) cannot resolve the `postgres` hostname
  or open a connection to it, even though they share the default network with `app`.
  `pg-backup` needs the database to dump it; nothing else that runs LLM-controlled code
  does.
- `python-runner` (`run_python`) gives each call a fresh `/tmp/python-runner-run-<random>/`
  directory with a root-owned, mode 0711 parent. The root server writes the input files
  into `input/` while it is still root-owned, using `O_EXCL|O_NOFOLLOW` and `fchown`, and
  only then hands `input/` and `output/` to the `pythonrunner` user. The script runs with
  the run directory as its working directory, reads `input/<filename>` and writes
  `output/`. It starts in its own process group, which is sent `SIGKILL` when the run
  ends, and the run directory is deleted afterwards. A process that calls `setsid` can
  escape the group kill. All runs share the one `pythonrunner` user, so the per-run
  directories prevent planted symlinks but do not isolate runs from each other.

### Tool execution (sync)
- `plugin-runner` receives `POST /bundles/<plugin>/tools/<tool>/run` with JSON body.
- `run_plugin_tool` accepts either a single parameter object or a JSON array of them.
  An array runs the tool once per item, sequentially, and returns one result with each
  call numbered (1-based). A failed call does not stop the rest of the batch.
  File-type parameters are resolved per item. Arrays are rejected for async tools; empty
  arrays return an error.
- Each run gets a fresh `/tmp/stavrobot-run-<uuid>/` directory with a root-owned,
  mode 0711 parent and plugin-user-owned, mode 0700 `input/` and `output/`
  subdirectories. The parent is not owned by the plugin, so the plugin cannot
  rename the subdirectories or replace them with symlinks for the root runner to
  follow. Random names keep overlapping runs of the same plugin from colliding;
  they are not a security boundary between those runs, which share a Unix user.
- Parameters of type `"file"` are base64-decoded from the request and materialised by
  the root runner into the run's `input/` directory before the script runs. The input
  directory stays root-owned until every file is written, then it and its files are
  chowned to the plugin user, so a leftover plugin process cannot plant symlinks for
  the runner to follow. The materialised path is passed to the script as the parameter
  value.
- The script environment names the run directories as `STAVROBOT_INPUT_DIR` and
  `STAVROBOT_OUTPUT_DIR`. `STAVROBOT_TEMP_DIR` is a deprecated alias for the output
  directory, kept permanently so existing plugins that read it keep working.
- The script receives all parameters as JSON on stdin.
- stdout is captured and returned as `{ success: true, output: … }`.
- Files written to the run's `output/` directory by the script (top-level only) are
  base64-encoded and returned in `{ files: [{ filename, data }] }`. Input files are not
  scanned, so they are never returned as outputs or counted against the limit. Each
  output entry is opened with `O_NOFOLLOW` and must be a regular file, so a symlink
  planted by the plugin cannot redirect the root runner outside the run; other entry
  types are skipped with a warning.
- The run directory is deleted after the run, including on every early-return and error
  path. Leftover `/tmp/stavrobot-run-*` directories from a crashed process are removed
  at plugin-runner startup.
- Older runner versions used a shared `/tmp/<plugin>/` directory. After each run, if
  that legacy directory contains files, the runner logs a warning pointing at
  `STAVROBOT_OUTPUT_DIR` and deletes it without transporting those files.
- On the main app side, files returned by a run are written to a fresh
  `/tmp/stavrobot-temp/output-<uuid>/` directory (one per call; in a batch, one per item,
  and only when the call returned files). Nothing is cleared at call start, so files from
  earlier calls stay usable and parallel calls cannot delete each other's files. `run_python`
  uses the same scheme. The scheduler deletes `output-*` directories (recursively), and
  `upload-*` files, older than 3 days.
- Timeout: 30 seconds.

### Tool execution (async)
- Same as sync, but `plugin-runner` returns 202 and posts the result back via
  `postCallback()` when done.
- Timeout: 5 minutes.

### Permissions
- Each plugin has a `permissions` array: `["*"]` = all tools, `[]` = disabled,
  explicit list = only those tools. The HTTP API is unchanged: `GET /bundles` and
  `GET /bundles/<name>` include `permissions`, and `/configure` accepts the
  `permissions` key inside `config`.
- The value is stored in `/plugins/.permissions/<name>.json` (`plugin-permissions.ts`),
  not in `config.json`. That directory is root-owned with mode `0700`, so neither
  plugin code nor the coder agent can read or change the file; both run as the plugin's
  user and could edit `config.json`. Plugin names match `[a-z0-9-]+`, so a name cannot
  escape the directory. The file is written by `/configure`, git `install` and `add-mcp`
  (both `["*"]`), deleted by `remove`, and read on every tool run (no restart needed)
  and by `GET /bundles`.
- A missing file means `["*"]`. A file that exists but cannot be read or is not an
  array of strings means `[]`, so a damaged file disables the plugin rather than
  opening it up. `/create` writes `["*"]` too, so a plugin deleted by hand and recreated
  under the same name does not inherit the old file.
- Startup migration (`migratePermissions`, run from `loadBundles`): for a plugin with
  no permissions file, a valid `permissions` array is taken from `config.json`, or
  `["*"]` if there is none, and written to the file. The key is then removed from
  `config.json`. The migration runs once per plugin; afterwards `config.json` never
  holds permissions and is ignored if a plugin writes the key itself. A `permissions`
  key in a cloned repository's `config.json` is never adopted, because `install`
  writes the file first.
- The LLM cannot modify permissions; the `configure` action strips the `permissions`
  key before forwarding to `plugin-runner`.
- Plugins with an empty `permissions` array are hidden from the agent entirely (treated
  as not found in both `manage_plugins show` and `run_plugin_tool`).

---

## Database schema (key tables)

| Table | Purpose |
|---|---|
| `messages` | Per-agent conversation history (role, content JSONB, sender_identity_id, sender_agent_id) |
| `memories` | Per-agent always-injected knowledge (agent_id FK; short facts, full text in system prompt every turn) |
| `compactions` | Summarised history snapshots (up_to_message_id boundary); only the latest row per agent is retained |
| `scratchpad` | Per-agent on-demand knowledge (agent_id FK; title injected, body fetched on read via manage_knowledge) |
| `cron_entries` | Per-agent scheduled entries (agent_id FK; cron expression or one-shot fire_at). Fired entries are routed to their owning agent. |
| `pages` | LLM-authored pages (path, mimetype, data BYTEA, is_public, queries JSONB, mutations JSONB, headers JSONB, version INTEGER); append-only versioning — each update inserts a new row; empty `data` is a tombstone |
| `agents` | Subagent definitions (name, system_prompt, allowed_tools TEXT[], allowed_plugins TEXT[]) |
| `interlocutors` | Contact records (display_name, owner bool, enabled bool, mentions_only bool, agent_id FK) |
| `interlocutor_identities` | Per-channel identifiers (service, identifier; nullable for soft-delete) |
| `message_embeddings` | OpenAI vector embeddings for semantic search (vector(1536)) |

Schema is initialised at startup via `initializeSchema*` functions in `src/database.ts`.
Migrations are additive `ALTER TABLE … ADD COLUMN IF NOT EXISTS` statements.

---

## Authentication

- All endpoints require HTTP Basic Auth (password from `config.toml`).
- Public exceptions whitelisted in `isPublicRoute()` (`src/index.ts`):
  - `POST /email/webhook`
  - `GET /pages/*` (per-row `is_public` check inside the handler)
  - `GET /api/pages/*/queries/*` (per-page `is_public` check inside the handler)
  - `GET /v1/models` and `POST /v1/chat/completions` (bearer token from
    `[openaiApi]` inside the handler; see "OpenAI-compatible API")
  - `POST /bot/message` and `POST /bot/verify` (the peer bot cannot send this app's
    password; see "Bot channel" for how the message route authenticates the sender)
- `POST /api/pages/*/mutations/*` is deliberately not public. It always requires Basic
  Auth, regardless of the page's `is_public` flag, and also requires a JSON content type
  as CSRF protection.

### Response headers and Content-Security-Policy

- Every response gets `Content-Security-Policy` through `setHeader` when the request
  arrives, with the value `CSP_HEADER_VALUE` (`src/csp.ts`). That is the only header the
  server sets globally.
- A page row may carry `headers` (JSONB, a name-to-string map). `handlePageRequest`
  passes them to `writeHead` on the `200` response of `GET /pages/<path>`, where they
  replace any global header of the same name. A page `Content-Security-Policy` therefore
  replaces the global policy outright; the two are never merged. Error responses
  (`401`, `404`, `500`) and the query and mutation endpoints carry global headers only.
- `manage_pages` validates `headers` before storing them: names and values must pass
  Node's `http.validateHeaderName`/`http.validateHeaderValue`, and `Content-Type`,
  `Content-Length`, `Transfer-Encoding`, `Trailer`, `Connection`, and `Set-Cookie` are refused
  (case-insensitively) because the server or the connection owns them. Rows written by
  `execute_sql` bypass that check, so `handlePageRequest` runs the same check on the stored
  mimetype and headers before sending anything; a page that fails it answers `500` with
  global headers only.
- `POST /pebble-index/webhook` requires Basic Auth. It accepts a multipart Pebble Index
  ring recording and queues it directly for the main agent.
- `plugin-runner` and `coder` also enforce Basic Auth on all endpoints.
- Outbound callbacks from `plugin-runner` and `coder` to `app:3000/chat` use the same
  password, read from `config.toml` at startup.

## Web UI

- `GET /settings/config` serves the configuration editor. It loads the raw file through
  `GET /api/settings/config`, which returns `{ content }` from `CONFIG_PATH`.
- `PUT /api/settings/config` accepts `{ content: string }`, validates it with
  `parseConfig`, copies the current file to `<CONFIG_PATH>.bak`, and writes the raw
  submitted content. It responds before exiting after 500ms; Docker Compose restarts the
  app through its `restart: unless-stopped` policy.
- Saving interrupts any in-progress agent turn. `plugin-runner`, `coder`,
  `signal-bridge`, and `python-runner` do not reload `config.toml`, so changes affecting
  them require manually restarting those containers.

The configuration editor endpoints use the default Basic Auth policy and are never
public.

### Pages

- `GET /` is the Overview (chat) page. `GET /settings` is the Settings screen, which
  links to Config, provider login, and the Signal captcha; the desktop sidebar reaches
  the same destinations directly.
- `GET /settings/allowlist`, `GET /settings/plugins`, `GET /settings/config`,
  `GET /login`, `GET /explorer`, and `GET /signal/captcha` serve the remaining pages.
  `GET /plugins` redirects to `/settings/plugins`.
- Every page renders its content into the shared shell, except `/login` and
  `/signal/captcha`, which use the centered no-nav variant.
- The database explorer reads the schema from `GET /api/explorer/tables/<table>`, where
  each column carries `name`, `type`, `nullable`, and `primaryKey`.

### Shared UI assets and shell

- `GET /assets/sb.css` serves the shared admin stylesheet (kept as the TypeScript string
  module `src/sb-css.ts`, adapted from `design/sb.css`). Light is the default; dark is
  applied via `prefers-color-scheme`.
- `GET /assets/fonts/<file>.woff2` serves the self-hosted IBM Plex Sans (400/500/600) and
  IBM Plex Mono (400/500) latin subsets. The files are read from the `@fontsource`
  packages at startup; only a fixed allow-list of filenames is served.
- Both asset routes require Basic Auth (they are not in `isPublicRoute`), and the CSP
  includes `font-src 'self'`.
- `src/shell.ts` renders the shared page chrome: desktop sidebar with nav and an
  online/model/uptime footer, a mobile header and a five-tab bottom bar, or a centered
  card for no-nav pages (login, captcha). Pages render their own content into it.
- `src/uptime.ts` owns the process start time and uptime formatting so every page shell
  can display it.

---

## Allowlist (src/allowlist.ts)

- Stored in `allowlist.json` (path overridable via `ALLOWLIST_PATH` env var).
- Per-service arrays: `signal` (strings; E.164 phone numbers, UUIDs, or group IDs),
  `telegram` (numbers or `"*"`), `whatsapp` (strings), `email` (strings, supports `*`
  glob wildcard before `@`), `bot` (strings; canonical host names of other Stavrobot
  instances, with an optional port, matched exactly, with no wildcard; an entry that is not
  in canonical form, which only a hand-edited file can hold, never matches).
- Owner identities are auto-seeded into the allowlist from `config.toml` on startup.
  The `bot` service is the exception: the owner has no identity on it, so it is never
  seeded and the settings page shows no owner row for it.
- The allowlist is a **hard gate**: messages from senders not in the list are dropped
  before reaching the agent. The channel handlers for Telegram, email, and WhatsApp
  check the allowlist themselves and return before enqueuing, so they call
  `recordRejectedSender` at that early gate; the queue calls it for external sources
  that do not pre-check (the Signal bridge posts straight to `/chat`). Each rejection is
  therefore counted exactly once. The one exception is the bot channel: its route handler
  refuses an unlisted peer before anything reaches the queue, and a refused peer is never
  added to the rejected-sender buffer, because that buffer is a view of people who tried
  to message the bot and the queue skips the record for the `bot` source.
- Senders dropped by the hard gate are kept in an in-memory `recordRejectedSender` /
  `getRejectedSenders` buffer (last 50, newest first, deduplicated by
  `service` + `identifier`, each with `label`, `lastSeen`, and `count`). Soft-gate drops
  (unknown interlocutor) are not recorded. `GET /api/settings/allowlist` returns the
  buffer as `rejected`, and the settings page lists it under "Recently rejected" with an
  Add button that inserts the identifier into the matching allowlist. The buffer is
  in-memory only and is cleared on restart.
- A **soft gate** follows: the sender must also exist in `interlocutor_identities` for
  an enabled interlocutor with an assigned agent.
- Outbound send tools (`send_signal_message`, `send_telegram_message`, etc.) also check
  the allowlist before sending.

---

## LLM provider configuration

The provider and model are set at the top level of `config.toml`:

```toml
provider = "anthropic"          # any KnownProvider string from pi-ai
model    = "claude-opus-5-5"
```

`getBuiltinModel(provider, model)` from `@earendil-works/pi-ai/providers/all` looks up
the model in a static registry (`models.generated.js`). The registry maps `(provider,
modelId)` to a `Model` object that carries `api`, `baseUrl`, `contextWindow`,
`maxTokens`, and optional `compat` overrides.

### Supported providers (from pi-ai `KnownProvider` type)

`amazon-bedrock`, `ant-ling`, `anthropic`, `google`, `google-vertex`, `openai`,
`azure-openai-responses`, `openai-codex`, `radius`, `nvidia`, `deepseek`,
`github-copilot`, `xai`, `groq`, `cerebras`, `openrouter`, `vercel-ai-gateway`,
`zai`, `zai-coding-cn`, `mistral`, `minimax`, `minimax-cn`, `moonshotai`,
`moonshotai-cn`, `huggingface`, `fireworks`, `together`, `baseten`, `opencode`,
`opencode-go`, `kimi-coding`, `cloudflare-workers-ai`, `cloudflare-ai-gateway`,
`qwen-token-plan`, `qwen-token-plan-cn`, `qwen-token-plan-individual`, `xiaomi`,
`xiaomi-token-plan-cn`, `xiaomi-token-plan-ams`, `xiaomi-token-plan-sgp`.

### API backends (from pi-ai `KnownApi` type)

| API string |
|---|
| `openai-completions` |
| `mistral-conversations` |
| `openai-responses` |
| `azure-openai-responses` |
| `openai-codex-responses` |
| `anthropic-messages` |
| `bedrock-converse-stream` |
| `google-generative-ai` |
| `google-vertex` |
| `pi-messages` |

### Authentication

Exactly one of these must be set in `config.toml`:
- `apiKey = "..."` — static API key, passed directly to the provider.
- `authFile = "/path/to/auth.json"` — OAuth credentials file (for Claude Pro/Max
  subscriptions). `src/auth.ts` locates the provider with `builtinProviders()` from
  `@earendil-works/pi-ai/providers/all` and uses its `auth.oauth` implementation.
  Existing untagged OAuth records are normalized in memory; an expired credential is
  refreshed with `oauth.refresh(credential, AbortSignal.timeout(30_000))` and written
  back with its `"oauth"` type tag. `oauth.toAuth(credential)` derives the API key.

When the library's `oauth.login()` asks which login method to use (a `select` prompt),
`src/login.ts` prefers the headless methods in the order `copy_code`, `device_code`,
`device-code`, then `browser`, falling back to the first option. The browser flow's
loopback callback port (53692) is never reachable from the user's browser, so the
copy-code and device-code flows are the only usable ones. With Anthropic's `copy_code`,
the provider shows a code after authorization that the user pastes into the Stavrobot
login page. Device-code flows go the other way: Stavrobot shows the code and the user
enters it on the provider's site.

The `getApiKey(config)` function in `src/auth.ts` resolves whichever is configured and
returns a plain string. The `Agent` receives it through `getApiKey: () => getApiKey(config)`
and explicitly uses `streamFn: streamSimple` from `@earendil-works/pi-ai/compat`, which
forwards the key to the provider stream function as `options.apiKey`. `src/agent/index.ts`
wraps that stream function to pass the configured `cacheRetention` (`"short"` by default,
`"long"` optionally) on every model request. pi-ai maps `long` to a 1h cache on Anthropic
and Bedrock and 24h on OpenAI, so the setting is not Anthropic-only.

### OpenAI-compatible endpoints

Any provider whose models use `api: "openai-completions"` is handled by
`streamOpenAICompletions` in pi-ai. The OpenAI SDK client is constructed with
`baseURL: model.baseUrl`, so pointing `baseUrl` at a custom endpoint (LiteLLM, Ollama,
vLLM, etc.) is sufficient. Compatibility quirks (whether to send `store`, `developer`
role, `reasoning_effort`, `max_tokens` vs `max_completion_tokens`, etc.) are
auto-detected from the `baseUrl` or can be overridden via `model.compat`.

When `baseUrl` is set in `config.toml`, `src/agent/index.ts` constructs a `Model` object
manually instead of calling `getModel()`. `contextWindow` and `maxTokens` are required.
`api` defaults to `"openai-completions"` if omitted; the only accepted values are
`"openai-completions"` and `"anthropic-messages"`. `authFile` is forbidden (only `apiKey`
is supported with a custom endpoint). `reasoning` is opt-in and defaults to false; when set
to true it sets `reasoning: true` on the constructed `Model`, so Pi sends `thinkingLevel`
to the endpoint (as `reasoning_effort` for `openai-completions`). It is ignored when
`baseUrl` is not set.

---

## Configuration

- Runtime config: `config.toml` (path overridable via `CONFIG_PATH` env var).
- Template: `config.example.toml`.
- Postgres connection: environment variables (`PGHOST`, `PGPORT`, `PGUSER`,
  `PGPASSWORD`, `PGDATABASE`).
- Log level: `STAVROBOT_LOG_LEVEL` env var (`error`/`warn`/`info`/`debug`; default `info`).
- Feature gates in `config.toml` (presence of section enables the feature):
  - `[coder]` — enables `request_coding_task` tool and `manage_plugins create` action (also requires the `coder` Docker Compose profile).
  - `[telegram]` — enables Telegram long polling + `send_telegram_message` tool.
  - `[whatsapp]` — enables WhatsApp (Baileys) + `send_whatsapp_message` tool.
  - `[email]` with `smtpHost` — enables `send_email` tool and SMTP transport.
  - `[embeddings]` — enables OpenAI vector embeddings worker and semantic search in `db_search`.
  - `[signal]` — enables Signal bridge integration (separate Docker profile).
  - The bot channel has no section. It is always registered and works only when
    `publicHostname` is an `https` URL; see "Bot channel".
  - `[openaiApi]` — enables the OpenAI-compatible API routes below. `token` must be a
    non-empty string.

---

## OpenAI-compatible API (src/openai-api.ts)

Two routes let an OpenAI Chat Completions client talk to the main agent. The
first client is the Even Realities G2 glasses, which cannot send Basic auth, so
the routes are public in `isPublicRoute()` and the handler checks
`Authorization: Bearer <token>` against `[openaiApi].token` instead. The token is
compared through sha256 digests with `timingSafeEqual`, the same approach as
`checkBasicAuth`, and is never logged.

- `GET /v1/models` returns `{"object":"list","data":[{"id":"stavrobot","object":"model"}]}`.
- `POST /v1/chat/completions` reads the last message with role `user` from
  `messages`. Its `content` may be a string or an array of parts; the text parts
  are joined with newlines. The text is enqueued with
  `enqueueMessage(text, "openai-api")`, with no sender (the agent sees
  `Sender: openai-api`), and the request waits for
  the reply. The response is a non-streaming `chat.completion` object that echoes
  the request's `model` (or `stavrobot`).
- `"stream": true` and a last user message with no text both return `400`.
- When `[openaiApi]` is absent, both routes return `404`.

Errors on these routes use the OpenAI error shape,
`{"error": {"message", "type": "invalid_request_error"}}`.

There is no streaming, no timeout fallback, and no de-duplication of repeated
requests. The request holds the HTTP connection open for the whole agent turn.

---

## Inbound message sources

| Source string | Origin |
|---|---|
| `undefined` | Direct HTTP call (no source header) |
| `"signal"` | Signal bridge |
| `"telegram"` | Telegram long polling |
| `"whatsapp"` | WhatsApp (Baileys) |
| `"email"` | Email webhook |
| `"bot"` | Another Stavrobot instance, through `POST /bot/message` (sender is the peer's host name) |
| `"pebble-index"` | Pebble Index ring webhook |
| `"openai-api"` | OpenAI-compatible chat completions endpoint |
| `"cron"` | Scheduler |
| `"coder"` | Coder agent callback |
| `"plugin:<name>/<tool>"` | Async plugin tool callback |
| `"agent"` | Main agent to subagent message, or a forwarded subagent final response |
| `"upload"` | File upload trigger |

Internal sources (`cli`, `cron`, `coder`, `plugin:*`, `upload`) route to the main agent
by default. Cron entries carry an explicit target agent (the entry's owner), so a fired
entry goes to that agent instead. External sources that are chat channels (the channels
with `gated` set in the channel table) go through allowlist + interlocutor lookup to
determine the target agent. Any other source (such as `pebble-index`) routes directly to the
main agent without those gates. Every message needs both a source and a sender, and a
message missing either is dropped, with one exception: `openai-api` has no per-device
identity, so it is let through
without a sender. A senderless message is labelled with its source name, so the agent
sees `Sender: openai-api`. `openai-api` is not a channel in the channel table
(`src/channels.ts`), so it never steers a running turn and never triggers a typing indicator.

## Channels (src/channels.ts)

`src/channels.ts` is the source of truth for which chat channels exist (`signal`,
`telegram`, `whatsapp`, `email`, `bot`) and how each one behaves. Each channel is one record
in the `CHANNEL_BEHAVIOUR` table, and every behaviour is a required field of that record
(`gated`, `ownerMessagesSteer`, `reportsMentions`, `nudgesSilentSubagent`, `autoSearch`,
`ownerIdentityInConfig`, `sendToolName`), so a channel added without one of them does not
compile. The file imports nothing from the project, so any module can read it without an
import cycle. Each send tool in `src/send-tools.ts` takes its name from `sendToolName`, so
the name that the nudge looks for cannot differ from the name of the real tool.

Code that branches on a channel reads the table through `getChannel(source)?.<field>`, or
`toChannelName(source)` when it needs the channel name itself. A source string comes from
`POST /chat` and can be any text, so the lookup matches only the table's own keys and any
other value is "not a channel". Two behaviours need channel-specific transport code and
have no field: the typing indicator (`createTypingChannel` in `src/typing.ts`) and the
error notification sent when a turn fails (`sendErrorToSource` in `src/queue.ts`). Each is
a `switch` over the channel name with a case for every channel, so these two files also
name each channel. The compiler rejects a channel in the table that has no case. The check
is compile-time only and never throws at run time, because `sendErrorToSource` runs inside
the queue's error handler, where a throw would stop the queue.

Two channels behave differently from the rest in ways the table records. On `email`, turns
are never nudged because a forced reply can start a loop with an auto-responder. On `bot`,
the peer is never the owner: `ownerIdentityInConfig` is false, so `[owner]` holds no
identity for it, and `ownerMessagesSteer` is false, so a peer message can never steer a
running turn. `bot` sets `nudgesSilentSubagent`, because a subagent's final text reaches
only the main agent and the peer would otherwise never get the reply. The bot channel also
has no typing indicator and no error notification (see "Bot channel").

---

## Bot channel (src/bot.ts)

The bot channel lets two Stavrobot instances exchange text messages. Each side is the
other's peer. Both directions run over HTTPS: a bot sends to the peer's host name and
receives on its own host, which is `config.publicHostname` without the scheme. When
`publicHostname` is not an `https` URL the channel is off: the message route answers `404`
and `send_bot_message` returns an error.

The contact for a peer is an interlocutor with an identity of service `bot` whose
identifier is the peer's host name. The inbound sender and the outbound recipient are both
that host name, so the allowlist, the contact and the rate limit all key on the same
value. `send_bot_message` takes either the contact's display name or the host name as its
recipient, and requires the recipient to be in the `bot` allowlist and to be an enabled
contact, like every other send tool.

### Routes

Both routes are public (`isPublicRoute` in `src/index.ts`) because the peer cannot send this
app's password. The message route authenticates the sender itself; the verify route
answers only for tokens this app issued. Bodies are JSON, at most 256 KB on both
routes.

`POST /bot/message` accepts `{"from": "<peer host>", "to": "<this host>", "token":
"<hex string>", "message": "<text>"}`, with all four fields as non-empty strings.

| Reply | Condition |
|---|---|
| `404 {"error": "Not found"}` | `publicHostname` is not an `https` URL |
| `400 {"error": "bad_request"}` | Body over 256 KB, not JSON, or `from`, `to`, `token` or `message` missing, empty, or not a string |
| `400 {"error": "bad_request"}` | `to` is not this bot's own host |
| `403 {"error": "not_allowed"}` | `from` is not in the `bot` allowlist |
| `401 {"error": "verification_failed"}` | The call-back to `from` did not answer `200 {"valid": true}` |
| `429 {"error": "rate_limited"}` | The peer already has 5 call-backs in flight; no new call-back is started |
| `429 {"error": "rate_limited"}` | The peer has already had 30 messages admitted in the last hour |
| `403 {"error": "no_contact"}` | No enabled contact with an assigned agent has the identity (`bot`, `from`) |
| `202 {"accepted": true}` | The message is enqueued for the contact's agent |
| `500 {"error": "internal_error"}` | Any other failure, such as a database error or a client that disconnects mid-body |

The checks run in this order, and the first failure answers:

1. `publicHostname` is `https`.
2. The body can be read and parsed.
3. `to` is this bot's own host.
4. `from` is in the `bot` allowlist.
5. The peer has fewer than 5 call-backs in flight; otherwise `429` is answered without a
   call-back.
6. The sender passes the call-back.
7. The peer is under the rate limit.
8. A contact exists for the peer.

The last three are in that order for a reason. The rate limit is applied only after a
successful call-back, so a sender that fails verification cannot spend the quota of an
allowlisted host. The cap on call-backs in flight is checked before the call-back starts,
so an unauthenticated caller cannot hold more than 5 connections open to a host the owner
listed; a caller that sends 6 messages at once gets `429 {"error": "rate_limited"}` for
the sixth, and the count goes down again as call-backs finish. The contact lookup is run in the route even though the queue repeats
it, so a peer without a contact gets an error instead of a `202` followed by a silent
drop. After the `202` the message goes through `enqueueMessage(message, "bot", from)`
without being awaited, and the queue treats it like any other gated channel: the allowlist
and the contact are checked again and the message is routed to the contact's agent.

A peer's reply (the answer to a send, and the answer to a call-back) is read up to 8 KB. A
larger reply, or one that is not JSON, counts as no valid reply: the call-back then fails
with `401 {"error": "verification_failed"}`, and a send is reported by its status alone,
with no error code.

`POST /bot/verify` accepts `{"token": "<hex string>", "to": "<host>", "digest": "<sha256
hex of the message>"}`. It answers `200 {"valid": true}` when a send is in progress with
that token, it was sent to that `to`, and its message has that digest. Every other
outcome, including a malformed body, is `404 {"error": "Not found"}`, so the route does not
reveal which tokens exist.

### Sender verification

A host name in `from` is text the sender chose, so a message is accepted only after the
sender proves that it runs at that host. The receiving bot makes a `POST https://<from>/bot/verify`
call-back with `{ token, to, digest }`, with a 10 s timeout and redirects refused. Only the
peer that received the message sends this request, so the host in `from` is the host that
must answer.

The token is the proof. A sending bot draws 32 random bytes before each send and keeps
the token in memory, together with the `to` it was sent to and the sha256 of the message,
for exactly as long as that send is in progress. The send has a 30 s timeout that covers
the request, the peer's call-back and the read of the reply, so a token never lives longer
than that. The token is bound to those two values,
because an unbound token only proves that this bot sent something to someone. A peer
that received a token could then forward it to a third bot that also trusts this bot. With
the binding, the call-back succeeds only for the bot the message was addressed to, and only
for the message text that was sent, so the peer cannot alter the text either. A token is
deleted when it is verified, so each one confirms a single message. A replay finds nothing
pending and gets `404`.

The trust model rests on control of the host name, through DNS and TLS. The call-back
goes to `https://<from>/bot/verify` and the connection must present a certificate valid for
that host, so whoever answers controls the name in DNS. A redirect is refused on both the
send and the call-back, because the token and the message must not be handed to whatever
sits behind a redirect. The channel is HTTPS only: without TLS a token could be read on
the wire and replayed from another host.

The allowlist check runs before the call-back because the call-back makes this bot send a
request to a host the sender named in `from`. Without the check, anyone could point `from`
at any host and use this bot to send requests to it. With it, the request only ever goes
to a host the owner listed. The same bound keeps the rate-limit map small, as it holds one
entry per allowlisted host.

### Rate limit and state

A peer can have 30 messages admitted per rolling hour. Each admission is recorded with its
timestamp per peer host, and messages older than one hour are dropped from the count. The
timestamps are kept in memory, so a restart clears them, and a peer is then back to a full
quota. The same applies to tokens: a token lives only for one send and is lost on restart.
Nothing is stored in the database for the channel, apart from the contact itself.

### What the peer does not get

A peer gets no typing indicator and no error notice. The `bot` case in `createTypingChannel`
returns no indicator. The `bot` case in `sendErrorToSource` sends nothing, because an
error notice sent to a peer can start a reply loop between two bots and can leak internal
details to another owner's bot. A turn that fails is reported only in the logs.

The send tool never shows text supplied by the peer to the agent. The peer's reply is
reduced to an HTTP status and an error code, and the text the agent sees is chosen locally
from a fixed list, one entry per error code in the table above. A code that is not in the
contract is reported as the status alone, and only a known code is written to the log. The
peer's body is otherwise discarded.

### Non-goals

The channel carries text only. It has no attachments, no retries of a failed send, no outbox
for messages that arrive while the agent is busy, and no receipts, so the sender's agent
does not learn whether its message was read. Messages carry no conversation identifier, so
the two agents pair messages by contact alone. There are no keys or signatures: a message
is authenticated by the call-back alone. There are no shared tokens: nothing is configured
for the channel, and the only configuration is the allowlist entry on each side.

---

## Signal bridge (signal-bridge/bridge.py)

The `signal-bridge` container runs `signal-cli` in JSON-RPC daemon mode. It exposes an
HTTP server on port 8081 (the app calls it to send) and, for each inbound message, POSTs
to `app:3000/chat` with `source: "signal"` (it never replies on Signal directly).

Inbound: the bridge extracts text and attachments from each signal-cli envelope. A
message that carries `groupInfo` is routed by the group ID, with `participant` set to the
individual sender (`{ id, name }`) and `senderLabel` set to the group name. Outside a
group, the sender is the individual's phone number or, when no phone number is present
(e.g. phone number privacy is enabled), their UUID; `senderLabel` is the profile name.
Messages with neither text nor attachments are skipped.

The bridge sets `addressedToBot` when a mention or the quoted author matches the event's
`account`, which is the bot's own number. Each mention placeholder (`U+FFFC`) in the text
is replaced with `@<name>`, using the mention's name, number, or UUID in that order, and
the bot's own mention becomes `@you`. When `dataMessage.quote.text` is non-empty, one line
`[In reply to <author>: "<quoted text>"]` is prepended to the message text, with each run
of whitespace collapsed to one space, the result trimmed, and the quote cut at 300 code
points with an ellipsis; `<author>` is `you` when the bot wrote the quoted message and
`unknown` when no author field is present. The line is not added to a message with no text
of its own, nor to a message whose own text starts with `/`, so commands still match.
Message text and the agent response are logged by length only.

Outbound: `POST /send` accepts `{ recipient, message?, attachment?, attachmentFilename? }`.
A recipient that is an E.164 phone number (`+` followed by digits) or a UUID is addressed
with signal-cli's `recipient` list; anything else is treated as a base64 group ID and
addressed with the `groupId` parameter. `POST /typing` accepts `{ recipient, stop? }` and
calls signal-cli's `sendTyping` with the same recipient classification, passing `stop` to
clear the indicator. The bridge server stays single-threaded, so the `sendTyping` call
uses a 3 s connection timeout to keep a slow typing request from delaying `/send`.
`POST /challenge` supplies a captcha token when Signal rate-limits the account.

---

## Key source files

| File | Role |
|---|---|
| `src/index.ts` | HTTP server, routing, auth middleware, all endpoint handlers |
| `src/pebble-index.ts` | Pebble Index multipart ring webhook handler |
| `src/openai-api.ts` | OpenAI-compatible `GET /v1/models` and `POST /v1/chat/completions` handler |
| `src/bot.ts` | Bot channel: `POST /bot/message` and `POST /bot/verify` handlers, send to a peer, sender verification by call-back, rate limit |
| `src/agent/index.ts` | Agent setup, all built-in tool definitions, `handlePrompt`, compaction, truncation |
| `src/queue.ts` | Single-threaded message queue, routing, steering logic, retry |
| `src/channels.ts` | Table of the chat channels and their behaviour; the source of truth for which channels exist |
| `src/typing.ts` | Typing/presence indicator for the chat that triggered a turn |
| `src/database.ts` | All SQL queries, schema init, migrations |
| `src/config.ts` | Config loading and validation; loads prompt files |
| `src/search.ts` | `db_search` tool: full-text + optional semantic search with RRF merge |
| `src/plugin-tools.ts` | `manage_plugins`, `run_plugin_tool`, `request_coding_task` tools |
| `src/allowlist.ts` | Allowlist load/save/check; email glob matching |
| `src/scheduler.ts` | Cron scheduler |
| `src/embeddings.ts` | OpenAI embeddings worker (background polling loop) |
| `src/log.ts` | Levelled logger (`log.info`, `log.debug`, etc.) controlled by `STAVROBOT_LOG_LEVEL` |
| `src/assets.ts` | Shared stylesheet and self-hosted font HTTP handlers |
| `src/sb-css.ts` | Shared admin stylesheet as a TypeScript string, adapted from `design/sb.css` |
| `src/shell.ts` | Shared page shell (sidebar, mobile header and tab bar, centered no-nav layout) |
| `src/uptime.ts` | Process start time and uptime formatting |
| `prompts/system-prompt.txt` | Base system prompt for the main agent |
| `prompts/agent-prompt.txt` | Base system prompt for subagents |
| `prompts/compaction-prompt.txt` | Prompt used by the background compaction summariser |
| `plugin-runner/src/index.ts` | Plugin HTTP server (all logic in one file) |
| `plugin-runner/src/mcp-client.ts` | MCP client: spec validation, connections, cached tool list, call translation |
| `coder/server.py` | Coder HTTP server, `claude -p` subprocess management |
| `signal-bridge/bridge.py` | Signal bridge: signal-cli event handling, `/send`, `/typing`, `/challenge` |

---

## Coder subsystem

The `coder` container wraps the `claude` headless CLI binary. It:
1. Receives `POST /code { taskId, plugin, message }`.
2. Looks up the plugin directory's UID/GID from the filesystem.
3. Creates a matching Unix user in the coder container.
4. Copies `.credentials.json` into the plugin directory (owned by the plugin user).
5. Runs `claude -p <message> --output-format json --dangerously-skip-permissions` as
   the plugin user with `HOME` set to the plugin directory.
6. Copies refreshed credentials back and cleans up.
7. Posts the result to `app:3000/chat` with `source: "coder"`.

Both credential copies open `.claude` and `.credentials.json` relative to the plugin directory's file descriptor with `O_NOFOLLOW`, because the plugin user owns that directory and could otherwise swap in a symlink, and a plugin's `.credentials.json` is only copied back when it is a regular file with a single link, under 1 MB and valid JSON.

Authentication is selected from the `[coder]` section only. With no `[coder].apiKey`/`[coder].baseUrl` the coder uses the subscription OAuth credentials described above. When both are set, it passes them to `claude` as `ANTHROPIC_API_KEY`/`ANTHROPIC_BASE_URL` and skips the credentials copy. Setting only one of the two is a startup error, and the top-level `apiKey`/`baseUrl` never affect the coder. When `[coder].oauthToken` is set (a long-lived token from `claude setup-token`), it passes it as `CLAUDE_CODE_OAUTH_TOKEN` and also skips the credentials copy. Setting both `oauthToken` and `apiKey`/`baseUrl` is a startup error.

A background thread runs `claude update` as the coder user (uid/gid 9999) at startup
and every 24 hours, keeping the CLI current; the native installer swaps versions
atomically, so in-flight tasks are unaffected.

The LLM process cannot read `config.toml` because the entrypoint (running as root)
extracts only the needed values before exec-ing the server.
