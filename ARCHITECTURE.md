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
| `plugin-runner` | `./plugin-runner` | internal:3003 | `default` | Executes plugin tools and standalone scripts |
| `coder` | `./coder` | internal:3002 | `default` | Runs `claude -p` for plugin authoring (optional, `coder` profile) |
| `python-runner` | `./python-runner` | internal | `default` | Executes Python snippets |
| `pg-backup` | `pgvector/pgvector:pg17` | — | `database` | Daily pg_dump to `./data/db-backups` |
| `signal-bridge` | `./signal-bridge` | internal:8081 | `default` | Signal protocol bridge (optional profile) |

`postgres` is only on the `database` network, and only `app` and `pg-backup` join it.
The containers that run untrusted code (`python-runner`, `plugin-runner`, `coder`) and
`signal-bridge` are only on the default network, so they cannot resolve or connect to
the database. `app` joins both networks, so it can still reach the runners by service
name. The `database` network is `internal: true`, so it has no route to the internet;
neither `postgres` nor `pg-backup` needs one.

The app mounts `./data/main` read-write at `/app/config` so its configuration editor can
update `config.toml`. `plugin-runner`, `coder`, `signal-bridge`, and `python-runner`
mount it read-only. All of them load it only when they start, except that the `coder`
reads only the password then and reads `[coder]` at the start of each coding task. The
`plugin-runner` and `coder` containers share `./data/plugins` and `./cache/plugins`.
`plugin-runner` also mounts
`./data/scripts` at `/scripts` for standalone scripts; the coder does not mount it.

---

## Message flow

```
External caller (Telegram / Signal / WhatsApp / email / another bot / OpenAI API / CLI)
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

Some HTTP clients drop a request after 10 seconds without data, so a synchronous request
gets one space every 5 seconds until the turn ends, followed by the normal JSON. The
first space sends status `200`, so a later failure is an `{"error":"..."}` body on a
`200`. A failure before it keeps its real status. Callers must read the whole body to
know whether the turn succeeded. A client disconnect stops the spaces but not the turn.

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
treated as the owner. Non-owner messages are queued rather than owner-steered; the
only exception is the opted-in OpenAI API correction path described below.
A message with one or more attachments is never steered, because a steered message
carries text only and the files would be lost. It is queued and runs as its own turn
with its attachments, even when its sender would otherwise qualify for steering.
A message that carries per-turn extra tools (`extraTools` on `enqueueMessage`) is
never steered either. The tools belong to the single `handlePrompt` call for that
message, and the steering path never reaches `handlePrompt`, so they would be lost.

Steering additionally requires `agent.state.isStreaming`, so a turn only accepts a
steered message while a Pi run is actually in flight. The queue's `processing` flag
stays true in several places where no run exists (the retry sleep, the awaits in
`resolveTargetAgent` and `sendErrorToSource`, the work `handlePrompt` does after
`agent.prompt` returns), and a message steered then would sit in Pi's steering queue
until the next prompt drained it — possibly a subagent's conversation. Such a message
now takes the normal queue path and gets a normal answer instead of the steering
reply.

Pi drains its steering queue first-in-first-out, but a run can end after its last
drain (or be aborted by `/stop`) with messages still queued. To stop those leaking
into a later conversation, `enqueueMessage` records every message it steers for the
current entry (text, source, sender, participant), and `handlePrompt` reports each
steered user message Pi delivers: the non-initial `user` `message_end` events of the
prompt. The initial user message of the turn is persisted before the prompt and
skipped by that count, and so is the initial user message of the silent-subagent
nudge, which is a second `prompt()` call whose text is not steering. When the entry
finishes with any outcome (success, abort, error, or on the way to a retry, before
the retry sleep), the queue calls `Agent.clearSteeringQueue()`, puts the undelivered
tail of the owner-steered record at the front of the queue in its original order as
normal owner entries, and resets the record. The caller of a re-queued owner-steered
message already received the steering acknowledgement, so its promise is never
observed; opted-in OpenAI API corrections are re-queued with their real callbacks as
described below. If Pi ever reports more delivered steered messages than the record
holds, the queue throws, since that means the bookkeeping is out of sync.

OpenAI API streaming requests can opt in to a separate, scoped steering path by
passing an optional `ClientSteeringHandle` (`streamId`, `isOpen()`,
`onSteered(intoStreamId)`, `onSteeringApplied(requestStreamId)`) as the last
`enqueueMessage` argument. It is stored on the `QueueEntry` for an opted-in turn and
on the `SteeredMessage` of an opted-in correction. An opted-in correction steers only
when every match condition holds at arrival: the current entry came from an opted-in
request, both entries have source `openai-api` and the same device sender, the
current entry's handle reports its connection open, `agent.state.isStreaming` is
true, and the correction has text with no attachments and no extra tools. Otherwise
it takes the normal queue path. The steered text is formatted as
`formatUserMessage(text, "openai-api", deviceName)`, never as the owner.

An opted-in correction's promise stays pending until Pi delivers it or its turn ends.
`recordSteeredMessageDelivered` notifies the running stream with
`onSteeringApplied(correctionStreamId)` and the correction's stream with
`onSteered(runningStreamId)`, then resolves the correction's promise. If the turn
ends (success, abort, error, or before the retry sleep) with corrections still
undelivered, `reclaimUndeliveredSteeredMessages` puts those opted-in corrections back
at the front of the queue in their original order as their own entries, keeping the
real `resolve`, `reject`, `onTextDelta`, and steering handle so their replies stream
to their own requests. Owner-steered messages keep their existing fire-and-forget
re-queue. While an opted-in entry runs, `queueAgent.steeringMode` is set to `"all"` so
corrections waiting at a steering poll reach the model together; every other entry
runs with `"one-at-a-time"`. One known limit: if the running request's connection
closes after a correction was accepted but before delivery, the correction is still
delivered to Pi and acknowledged.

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
A retry must neither duplicate nor lose the user message. `handlePrompt` reports the
stored user message through an `onUserMessageSaved` callback once the turn's user row is
committed, and the queue records it on the `QueueEntry`. A retry then prompts with that
exact object and skips the save, auto-search and embedding insert, but only when routing
still resolves to the agent the row was saved for: an interlocutor reassigned during the
backoff makes the retry behave like a first attempt for the new agent. When the stored row is
still the last row of the reloaded history it is dropped from that history first, since
Pi appends the prompt itself; when another turn for the agent ran during the retry delay,
the history is kept as loaded and the message is prompted after it, repeating it once in
that request (logged at warn) rather than dropping the user's turn. A retry whose first
attempt died before the save runs like a first attempt.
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
network errors, non-2xx responses, truncated bodies and error bodies, so a brief app
restart does not silently lose an async result. There is no persistent outbox: if every retry fails, the result is logged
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
On every subagent turn, `buildToolAccessMap()` parses `allowed_tools` and
`filterToolsForSubagent()` removes the tools it does not grant, wrapping tool
`execute` functions to enforce action-level restrictions (e.g.
`"manage_uploads.read"` allows only the `read` action). Only the tools in
`SUBAGENT_TOOL_ALLOWLIST` (`src/agent/plugins.ts`) can be granted. `manage_agents`
write validation uses the same set. The runtime ignores `*` and any tool outside
that set, even if the entry names a specific action. It does not rewrite the row.
`run_plugin_tool` visibility is controlled by `allowed_plugins`, not
`allowed_tools`: the tool is hidden when `allowed_plugins` is empty. The actual plugin
and tool allow-list is enforced at call time by the shared `preparePluginToolCall` and
`runPreparedPluginTool` functions, the same way for the main agent and subagents.
The main agent (id=1) always has `allowed_tools = '{*}'` and `allowed_plugins = '{*}'`,
and its tool list is never filtered. Subagents report to the main agent through their final text response (see
"Subagent reports" below).
`manage_knowledge` is always granted to every subagent in full, regardless of
`allowed_tools`, so each agent can keep private memories and a scratchpad.
`manage_cron` can be granted through `allowed_tools`; a subagent can then only create,
list, update, and delete its own cron entries. Ownership is taken from the turn context,
so passing `agent_id` is rejected for subagents, and `script` is also main-agent-only:
a subagent passing it gets an error. The main agent can create or update a script entry
owned by a subagent with `agent_id`, and the run uses the entry's owning agent id. Only
the main agent sees all entries and can create or reassign an entry for any agent.

`manage_scripts.<name>` entries in `allowed_tools` grant a subagent access to one named
script (the name must match `[a-z0-9-]{1,25}`). Bare `manage_scripts` and wildcard
entries are rejected by `manage_agents` and ignored at runtime. A subagent with valid
script grants gets `manage_scripts` wrapped (see "Script delegation"); the main agent
keeps the unfiltered tool.

### Per-turn extra tools
A caller of `enqueueMessage` can pass `extraTools` to give the agent additional tools for
that one message. The queue stores them on the `QueueEntry`, so a retry (which re-queues
a copy of the entry) runs with the same tools, and hands them to `handlePrompt`.
`handlePrompt` appends them to `agent.state.tools` after the subagent filter, so a
subagent's `allowed_tools` cannot drop them, and wraps each one in
`wrapToolWithLogging()` like every other tool. The outer `finally` restores the full tool
list on every exit path, exactly as it does for a filtered subagent list. A message
without extra tools leaves the tool list untouched.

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
tries the compaction prompt; if the result is empty, not shorter than the input, or came
from a stream that ended in an error or an abort, it retries with a bullet-point prompt.
If that also fails it throws an error carrying both levels' diagnostics, and nothing is
saved: the `compactions` row and its boundary are left as they were, so the next turn
retries rather than replacing a good summary with raw transcript text. The summary is
stored in `compactions` and prepended as a synthetic user message on the next load.
Each save inserts the new row and deletes that agent's older rows in the same
transaction, so only the latest compaction per agent is kept. A
`compactionInProgress` boolean prevents concurrent compaction runs. A turn reads the
latest boundary once, at the start, and passes that same value to `loadMessages` and to
its auto-search (`runSearch` takes it as a required parameter), so a compaction that
commits in between cannot leave messages in the context and in the search at once.
`db_search` reads the boundary itself on each call.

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
| `manage_stored_files` | ✓ | |
| `db_search` | ✓ | |
| `manage_files` | ✓ | |
| `manage_interlocutors` | ✓ | |
| `manage_agents` | ✓ | |
| `send_agent_message` | ✓ (main agent only) | |
| `manage_scripts` | ✓ (main agent; subagents need `manage_scripts.<name>` grants) | |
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
- Searches `messages` separately: the text is extracted from the JSON content by
  `message_search_text(json)` (migration 4) and matched with `to_tsvector` /
  `plainto_tsquery`. The expression and the `role IN ('user', 'assistant')` predicate
  match the partial GIN index `messages_full_text_search`, so the search does not have
  to build a tsvector for every row.
- If `config.embeddings` is present (OpenAI API key), also runs a semantic vector
  search on `message_embeddings` and merges results via Reciprocal Rank Fusion (RRF,
  k=60). Every returned row's cosine distance is logged at `debug` level, so the
  cutoff below can be tuned from production logs.
- The generic table scan, the message full-text search and the semantic search are
  independent, so they run concurrently and a search costs as long as the slowest step.
  Each step logs its duration at `debug` level, with the OpenAI embedding call and the
  vector query timed separately, so production logs can show whether a vector index is
  needed.
- The automatic pre-turn search in `src/agent/index.ts` calls `runSearch` with the
  main agent id, so it only returns main-agent knowledge rows. It runs only when the
  user's own text (not the text with attachment notices appended) has at least four
  whitespace-separated words. It searches with that text, and the embedding stored for
  the message covers it. Its result block is appended to the user message text before
  that message is saved, so the reloaded history matches what the model saw and the
  prompt cache prefix stays valid.
- The automatic search passes `runSearch` three options that `db_search` does not:
  `maximumSemanticDistance` (0.65, a starting guess that has not been measured on real
  data) drops semantic message rows farther than that before the limit applies,
  `excludedTableNames` drops `memories` from the table scan because every memory is
  already in the system prompt in full, and `excludePreviouslyShownMessages` keeps the
  search from returning a message that an earlier block already showed.
- The row whose text carries a block also records the ids of the messages the block
  showed in `messages.auto_search_message_ids`. Only blocks still in context can repeat
  themselves, so the exclusion reads the ids of rows above the compaction boundary
  only (or of every row of the agent when no compaction exists). Rows that got a block
  before migration 5 have an empty id array, so repeat suppression covers only blocks
  recorded after that migration. `db_search` leaves the option off, so an explicit
  search can still return a message that a 200-character snippet already showed.
- A stored block is not searchable and not part of a message's text for display or
  embedding. The cut at `AUTO_SEARCH_BLOCK_HEADER` (`src/embeddings.ts`) applies to
  `message_search_text` (migration 6) and so to the full-text index, to the
  `buildAutoSearchBlock` snippets and the `db_search` output, and to embeddings the
  worker makes after migration 6; existing `message_embeddings` rows are not rebuilt,
  so a word that only an old block contained can still match semantically. A block
  never matches a full-text query and an old block is never quoted inside a new one.
  The cut is at the first occurrence of that literal, which means a message that
  contains it for another reason loses everything after it from search.
- Default limit: 10 rows per table; max: 20.

---

### Stored files (src/stored-files.ts)

Uploaded and generated files live under `/tmp/stavrobot-temp` and the scheduler deletes them
after 3 days. The `manage_stored_files` tool (`src/stored-files-tool.ts`) copies a file from
that directory into a permanent store: the row in `stored_files` holds the metadata and the
bytes are written to `/app/data/files/<id>` (`./data/app/files` on the host). The disk name is
the row id only, so the filename is never part of a store path. The id is a ShortUUID
(`short-uuid`, 22 characters of base58) generated by the application when the row is
inserted, so a `/files/<id>` URL cannot be guessed. Rows saved before migration 2 keep their
former integer ids as text (for example `12`), and their files keep their names on disk.
An id is only ever looked up or joined into a path after it has matched
`/^[A-Za-z0-9]{1,22}$/` (`isStoredFileId`), which accepts both id forms and nothing that
could contain a path separator.

- `save` only accepts a source under `TEMP_ATTACHMENTS_DIR` and copies it (the original stays
  where it is). The row is inserted first and removed again if the copy fails, so no row
  points at a missing file.
- `get` copies the stored file into a fresh `output-*` directory under `TEMP_ATTACHMENTS_DIR`
  and returns that path, which is what the send tools, plugin file parameters and `run_python`
  accept. That copy is swept by the scheduler like any other temporary file; the stored
  original stays. The output name is `path.basename` of the stored filename, so a hostile
  filename cannot place the copy outside its output directory.
- `list` filters case-insensitively on filename and description, newest first (ordered by
  `created_at`, since the id no longer carries an order). `delete` looks the
  row up, removes the file (a file that is already missing is accepted) and then the row, so a
  delete that fails part-way can be run again.
- The store is not covered by `pg-backup`, which only dumps the database: the rows would be
  restored but the files would be missing. `./data/app/files` must be backed up separately.
- Subagents get the tool only when `allowed_tools` lists it; nothing grants it by default.
- The files are served at `GET /files/<id>` (see "Stored files" under "Web UI").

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

/plugins/.git-installed/<name>   # marker file; presence means git-installed (non-editable), contents are the origin URL without credentials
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
- The marker also records where a git-installed plugin came from. `install` writes
  the clone URL into it with credentials removed: for `http(s)` URLs both the user
  name and the password are dropped (tokens are often put in the user name slot),
  for other `scheme://` URLs only the password, so `ssh://git@host/x` stays
  copyable, and scp-like `git@host:path` values are kept as they are. The query
  string and fragment are dropped as well. Any other value is recorded as empty:
  a URL that cannot be parsed, a remote helper (`ext::...`), a URL wrapped in one
  (`foo::https://user:token@host/x`), or anything else that is neither a
  `scheme://` URL nor an SCP-style remote. The field is then omitted, and the
  parse-failure warning names the plugin but never the URL.
- On every startup, after `migrateExistingPlugins`, `backfillGitRepositories`
  fills in markers that are empty (including the ones the marker migration has
  just created) by running `git remote get-url origin` as the plugin's own user
  through `runPluginGit` and storing the sanitized result. If git fails or does
  not finish within 10 seconds (the plugin user controls `.git/config` and can
  make git block), the runner logs a warning and leaves the marker empty, so it
  is retried on the next startup.
- The settings page shows that value on the plugin detail card, under the
  description and only when present (`detailHtml` in `src/plugins.ts`). An
  `http`/`https` value is rendered as a link with `target="_blank"` and
  `rel="noopener noreferrer"`; every other value is plain monospace text, because
  the value originates in a file the plugin user owns and must not reach an
  `href` unless it is a web URL.
- `GET /bundles` and `GET /bundles/<name>` return that stored URL as
  `repository`. The field is omitted for editable plugins, for MCP plugins, and
  when the marker is empty. The marker is the source of truth because it is
  root-owned; the plugin-owned `.git/config` is read only once, by the backfill.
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
- A URL may carry a credential (`https://user:token@host/repo`) to reach a private
  repository. That raw URL is used for the clone only; every other step works
  with the sanitized URL that `sanitizeGitUrl` produces:
  - `install` refuses (400) a URL that sanitizes to an empty string before git
    sees it, since there would then be no safe value to log or store.
  - The `Cloning` log line prints the sanitized URL. The clone runs with stdio
    piped, so git's stderr does not go straight to the container log. When the
    clone fails, every occurrence of the raw URL in the error is replaced by
    the sanitized one before it is logged and returned.
  - The temporary clone directory is created by `install` (mode 0700) before
    git writes into it, instead of being left to git, so the other plugin users
    cannot read the `.git/config` that holds the credential during the clone or
    before the final `chmod`.
  - Right after the clone succeeds, and before the manifest is read or the
    directory is renamed and chowned, `git -C <tempdir> remote set-url origin
    <sanitized>` replaces the credential in `.git/config`. It is skipped when the
    sanitized URL equals the raw one. This command runs as root, which is safe
    here and only here for the same reason the clone is: the directory was
    created a moment ago by the runner, only git has written to it, and it is
    not plugin-owned yet. A repository cannot ship its own `.git` directory for
    git clone to copy, so there is no plugin-controlled config for git to read.
    A failure at this point is cleaned up together with a failed clone. Git
    already leaves the credential out of the reflog, so `.git/config` was the
    only file in the checkout that held it.
- Consequently an update of a repository installed with an embedded credential
  fails. `update` runs as the plugin user without credentials, and the checkout's
  origin no longer has the token that authenticated the fetch; the runner has no
  credential helper or other place to keep one. Such a plugin has to be removed and
  installed again, with the token in the URL, to be updated.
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

### Approvals

A plugin tool can require the owner's approval before the app sends a call to
plugin-runner. The approval is given by the owner, outside the agent's reach, so the
agent can run a sensitive tool only after the owner has seen that call or has allowed
calls like it for a while. The first plugin to use this is the sysadmin plugin, whose
`run_command` tool is approved per host.

- **Manifest field.** A tool opts in with an `approval` field in its tool manifest
  (`/plugins/<plugin>/<tool>/manifest.json`). There are two forms:
  - `{}` approves the tool as a whole. Every call of the tool shares one pending
    request, and a grant covers every call of the tool.
  - `{ "parameter": "<name>" }` approves the tool per value of one of its declared
    parameters. Calls with the same value of that parameter share one pending request,
    and a grant covers every call with that value.
  Any other key in the field, a `parameter` that the tool does not declare, or a field
  that is not an object makes the app refuse the call with an error. The app does not
  guess what a malformed field means. A tool that declares `approval` and also a
  parameter of type `file` is refused in the same way, with an error that says
  approvals do not support file parameters yet. The approval covers the call as
  the owner saw it, which holds only the path of a file parameter, while the file
  is read again when the tool runs and the agent can rewrite it in between.
- **Where the check runs.** `run_plugin_tool` (`src/plugin-tools.ts`) calls
  `checkApproval` (`src/approvals.ts`) before it sends the run to plugin-runner. The
  check lives in the app because the app holds the only path to plugin-runner and is
  the only part that can message the owner. Plugin-runner and the plugin script know
  nothing about approvals, so a plugin script needs no change. In a batch call, every
  item is checked on its own. `checkApproval` takes a required `origin`: the agent
  (`{ kind: "agent" }`) or a script (`{ kind: "script", scriptName }`), so a script's
  call is recorded as such and can be answered differently. The pending request keeps
  the origin of the call that created it; if the agent and a script ask for the same
  plugin, tool and scope, the first origin wins.
- **Not gated.** The tools of an MCP plugin are never gated, whatever their manifest
  holds.
- **Grants file.** A grant is the record that the owner approved a call. Grants are
  stored in a JSON file, at `approvals.json` by default (path overridable via the
  `APPROVALS_PATH` env var, which both compose files set to
  `/app/data/approvals.json`).
  The file is not a Postgres table because the agent has `execute_sql` and could write
  its own grant. The agent cannot read or write the app container's filesystem, so it
  cannot reach the file.
- **Reading and writing the file.** The file is read on every check, so a revoke or a
  hand edit takes effect at once. A missing file means no grants. A file that is not
  valid JSON, or that holds a grant with a missing field or a field of the wrong
  type, makes every approval check throw, so the call fails instead of running.
  `expiresAt` must be `null` for an `always` grant and a finite number for every
  other duration, so a damaged file cannot turn a timed grant into a permanent
  one. Writes go to a temporary file that is then renamed over the old one, and
  expired grants are dropped on every write. When a plugin is removed or installed
  through the app (the `manage_plugins` `remove` and `install` actions, and the
  settings routes `/api/settings/plugins/remove` and
  `/api/settings/plugins/install`), the app calls `deletePluginApprovals`
  (`src/approvals.ts`), which deletes every grant and every pending request for
  that plugin name. A plugin that is installed later under the same name is
  different code and starts with no grant. The deletion runs only when the
  plugin-runner reports success: a failed remove leaves the plugin installed and a
  failed install leaves the plugin of that name in place, so their grants still
  belong to them.
- **Pending requests.** A call with no matching grant becomes a pending request. The
  request is kept in memory only, so a restart forgets it and the agent has to ask
  again. Each request gets its own random secret, separate from its id and also in
  memory only. The secret is 10 characters drawn uniformly at random with
  `crypto.randomInt` from the base58 alphabet
  (`123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz`), about 58 bits.
  That is enough because the secret cannot be worked out offline: the only
  attack is guessing it online. Each guess is checked against every pending
  request at once, whether it reaches `/api/approvals/request` or
  `/api/approvals/approve`, so one guess is one try against all pending secrets
  and not one try per request, and a wrong guess approves nothing. Request ids
  are unrelated to the secret and stay 16-byte hex. The secret is what lets
  the owner approve the call on the web (see "Approvals page and endpoints"), and it
  leaves the process only inside the link of the notification, except that the app
  also passes it to the Signal bridge, in the private `approvalSecret` field of the
  `/send` request by which the app sends a complete Signal notification (see
  "Approving by a reaction on Signal"). It is not in the list of pending requests, not in any log line, not in any error text and not in any
  message to the agent. When a notification fails, the reason the transport gives is
  sent to the agent with the secret cut out, because a transport's error message can
  echo the message it could not send. There is at most one pending request per plugin, tool and scope. A second
  call for the same scope and the same parameters gets the same wait text and does
  not notify the owner again. A second call for the same scope with other parameters
  is not shown to the owner; its result tells the agent that another call is already
  waiting.
- **Durations and matching.** The owner picks one of four durations when approving:

  | Duration | A grant covers | Expires |
  |---|---|---|
  | `once` | Only the exact call that was approved | 10 minutes after the approval |
  | `hour` | Any call that matches the approval's scope | 1 hour after the approval |
  | `day` | Any call that matches the approval's scope | 1 day after the approval |
  | `always` | Any call that matches the approval's scope | Never |

  The scope is the whole tool, or the value of the named parameter. The scope value
  is compared as an exact string, so `"203.0.113.10 "` does not match `"203.0.113.10"`.
  The scope parameter must hold a string, and a call where it is missing or holds
  another type is refused. A `once` grant also requires the call's parameters to equal
  the approved ones, compared as JSON with the keys sorted at every depth. The
  sorted form keeps every own key, including one named `__proto__`, which a plain
  object would turn into a prototype change instead of a key. The grant is used
  up by the first matching call before that call is made, whether or not the run then
  succeeds, so a failed run cannot reuse it.
  A grant stores the name of the scope parameter, and that name is part of what
  the grant covers. A grant made for the parameter `host` stops matching once the
  tool's manifest names another approval parameter. A grant for the whole tool
  never matches a tool approved per parameter, and the other way round.
- **Wait result.** When the call needs the owner's approval, `run_plugin_tool` returns
  the wait text as a normal tool result. Its first line says where the request went:
  that the owner has been asked on Telegram, Signal, WhatsApp or email. A repeated
  call of the same request gets the same text. That includes a call that arrives
  while the notification is still being sent: it waits for the outcome of the
  notification, so it is told to wait only if the owner was in fact asked, and
  gets the error if the notification fails. The rest of the text tells the agent that this is a wait, not a refusal,
  and asks it not to call the tool again for that scope until the approval message
  arrives, not to do the task another way, and to end its turn and tell the person that
  the owner's approval is pending. The call returns at once instead of blocking because
  the queue runs one turn at a time, and a blocked call would stall every other
  message. A malformed `approval` field, a missing scope value, or a notification the
  owner could not receive is returned as a tool error instead. That includes the case
  where no channel can reach the owner, because without a notification the owner never
  gets the link that approves the request. When the notification fails, the pending request is dropped, so the next call asks the owner again,
  unless the owner approved it meanwhile on the approvals page; then the agent gets
  the wait text. A notification that has not finished within 30 seconds counts as
  failed, so a stalled transport cannot hold the turn queue.
- **Two ways to approve.** `src/approvals.ts` has two functions for an approval, so
  that the handler of one path cannot reach the other by mistake. `approve(requestId,
  duration)` is the Telegram path: the request id is accepted only from a Telegram
  callback, because that callback is checked against the owner's own private chat.
  `approveWithSecret(secret, duration)` is the web path: it finds the request by its
  secret. The request id is not a secret. The approvals page lists it, and a page the
  agent published can read that list as the owner (see "Why the web approval needs a
  secret"), so the id must not be enough to approve on the web. The secret is
  compared with `crypto.timingSafeEqual`, over every pending request, and a secret
  that matches no request approves nothing.
- **Approval message.** Both functions write the grant, remove the pending request and
  queue a message for the agent that made the call, with the source `"approval"`. The
  message names the tool and what the approval covers, and says nothing about how the
  owner approved, so the secret never reaches the agent. For an agent's call it asks
  the agent to make the call again with exactly the same parameters and then continue
  the waiting task. For a script's call it names the script, tells the agent not to
  make the call itself because the script makes it on its next run, and says the agent
  can run the script again if it was testing it with `manage_scripts run`. The message
  goes through the queue like any other message, so it starts a new turn for that agent
  once the queue is free. Neither function waits for that turn, and a grant stays in
  place when its message cannot be delivered; the failure is logged.
- **Notification channel.** `notifyOwnerOfApprovalRequest` (`src/approval-notifier.ts`)
  sends the request to the owner on one channel, chosen by `chooseOwnerChannel`
  (`src/owner-channel.ts`). It uses the channel the owner last sent a direct message
  on, which `enqueueMessage` records whenever an owner's direct message enters the
  queue. That record is in memory. Until the owner has written once after a restart,
  and whenever that channel has no owner identity in `[owner]` or no transport
  configured, it takes the first of Telegram, Signal, WhatsApp and email that has both.
  Email also needs `[email].smtpHost`. If no
  channel can reach the owner, the function sends nothing and throws, so the
  approval check drops the request and returns a tool error (see "Wait result").
  Otherwise the function returns the channel it used, and the wait text names it.
- **Notification text.** The message holds a title, the agent's name, the plugin and
  tool, one line per parameter, what each duration covers, and the link
  `<publicHostname>/approvals#<secret>`, where `<secret>` is the request's secret. A
  browser never sends the fragment of a URL to the server, so the secret is not in
  any request to the app and not in a request log. `approvalsLink()` and
  `redactApprovalLinks()` in `src/approval-link.ts`, which imports nothing, define
  the link and take the secret out of a text, so the two cannot drift apart. The
  agent's name, the plugin and tool names and
  every parameter value are shown in an escaped form: the JSON form of the value,
  with control characters (U+0000-U+001F, U+007F-U+009F), zero-width and
  bidirectional characters (U+200B-U+200F, U+202A-U+202E, U+2066-U+2069), the
  Unicode line and paragraph separators (U+2028, U+2029) and the
  byte order mark (U+FEFF) written as `\uXXXX`. A value therefore cannot fake a
  line break, a second parameter line or a reversed run of text. A parameter
  name is written as it is only when it is a plain identifier (letters, digits,
  underscore, hyphen); any other name is written in the same escaped form as a
  value, because the names are keys of the call that the agent chooses. Each
  value is cut at 1500 characters. When a value is cut or a parameter line is dropped, the message
  says that the call is too long to show in full here and that the owner must open
  the link to see it and approve. The text holds parameter values the agent
  supplied, so it is sent in a form that is not parsed as markup, as far as each
  channel allows:
  - Telegram: with no parse mode.
  - Signal: with the plain-text flag, which keeps the bridge from parsing the
    text as Markdown.
  - Email: as the plain-text body of the mail, with no HTML part.
  - WhatsApp: as the text alone. WhatsApp clients apply their own inline
    formatting (such as `*bold*`) to any text, so markup in a value may change
    how it looks there. This was accepted because that formatting cannot hide
    text, break a line or reorder it; the escaping above already makes those
    impossible.
  On Telegram, when the text is still longer than 4096 characters after every
  parameter line was dropped (for example after a very long agent name), the
  bot sends a fixed notice with only the link and no buttons. That link ends with the
  secret like every other link, so the request stays pending and can be approved on
  the approvals page.
- **Telegram buttons.** On Telegram the message carries four inline buttons, one per
  duration, in two rows, only when it shows the whole call. A message that cut a
  value or dropped a parameter line is sent without buttons, because a button would
  approve a call that the owner could not see in full. The polling loop asks Telegram for `message` and
  `callback_query` updates (`allowed_updates` in `src/telegram.ts`), and a callback
  never reaches the queue. `handleTelegramApprovalCallback` (`src/telegram-approval.ts`)
  runs only when all of these hold, and answers every callback with a text either way:
  - The user who tapped is one of the owner's Telegram identities in `[owner]`.
  - The message that holds the button is in a private chat whose chat ID is also one
    of the owner's Telegram identities.
  - The callback data is a request ID and one of the four durations, separated by a
    colon. The data is parsed, never trusted. The buttons carry the request ID and
    not the secret. The approval by ID is allowed on this path only because the two
    checks above prove that the owner tapped a button in the owner's own private
    chat, which a page the agent published cannot do.
  A callback whose `from` or `message` is missing or not an object, or whose message
  has no `chat`, is answered when it has an id and then ignored. The fields are
  checked before they are read, so a malformed callback cannot throw out of the
  handler and leave the poll loop fetching the same update.
  After an approval the bot appends the outcome to the message, or only removes the
  buttons when Telegram sent the message without its text. When the request is no
  longer pending, the buttons are removed. When the grants file cannot be read or
  written, the callback is answered with the error and the buttons stay, so the owner
  can tap again after repairing the file.
- **Signal reactions.** On Signal the owner approves by reacting to the notification
  instead. The message names the reaction for each duration. The secret is in the link
  of the message, where the owner reads it, and the app also passes it to the Signal
  bridge in the `approvalSecret` field of the bridge's `/send` request, so that the
  bridge can approve the request on a reaction. The legend and the secret are sent only
  with a complete message, for the reason the Telegram buttons have, and only when the
  text with the legend is at most 2000 UTF-8 bytes (see "Approving by a reaction on
  Signal"). Any other notification on Signal says that reactions do not work on it.
  `always` stays on the link. The checks the bridge makes on a
  reaction, and the reaction it sends back with the outcome, are in "Approving by a
  reaction on Signal".
- **Why the web approval needs a secret.** The agent can publish pages with
  `manage_pages`, and they are served at `/pages/...`, on the same origin as the web
  interface and the API. Authentication is HTTP Basic, which the browser attaches to
  every request to that origin. A script on such a page can therefore call every
  authenticated route as the owner, with no permission of its own. A request ID is not
  a secret for that script: the list of waiting requests is an authenticated route,
  which the script can read. If an approval on the web needed only the ID, the agent
  could approve its own call by publishing a page whose script sends the approval as
  soon as the owner opens it. The secret of the request is the one thing such a
  script cannot read, because it is given only to the owner, inside the notification
  message, and is shown nowhere else. On Signal, the app also passes the secret to
  the Signal bridge, in the `approvalSecret` field of the `/send` request by which the
  app has the bridge send the notification. The bridge uses it only to approve the
  request when the owner reacts to that message, and only when the notification is
  complete and fits an inline Signal message. For an oversized notification the app
  sends the full text, with its link, but withholds `approvalSecret`, so a reaction
  to that message does nothing and the owner approves through the link.
- **What the secret does not stop.** The secret separates the owner's approval from a
  script on an agent page. It does not isolate agent pages from the owner's session.
  Until they are isolated (a sandbox header or a separate origin), a script on such a
  page can still, as the owner:
  - rewrite `config.toml` through the configuration editor route, and so change the
    owner's identities, the channels and anything else in the file;
  - call every other authenticated route.
  It also does not help against an agent that can read the channel the notification
  goes to, because that agent reads the link with the secret. It does not protect
  against phishing: the notification shows the call in a form where a value cannot
  hide a line break or reverse text, but the owner still has to read the call. An
  owner whom no channel can reach cannot approve on the web, because the secret
  reaches the owner only in the notification.
- **Service workers.** A page sets its own response headers, among them
  `Service-Worker-Allowed`, and its own mimetype. Without a check, an agent-written
  page with a JavaScript mimetype could be installed as a service worker for the
  whole origin. It could then answer the request for the approvals page with a script
  of its own, and that script would run on that page and read the secret out of its
  address.
- The scope of the worker is the hard limit. `manage_pages` refuses the
  `Service-Worker-Allowed` header on a page, and `handlePageRequest` refuses to serve
  a page that holds it, like the other refused headers. A worker whose script is
  served from `/pages/<path>` can then control only paths under its own directory,
  and never `/approvals`.
- The request for the script is refused too, as a second layer. A browser sends the
  request header `Service-Worker: script` when it fetches a script to install as a
  service worker. `handlePageRequest` (`src/index.ts`) answers such a request with
  `403`, before it looks the page up. This check alone is not enough, because the
  HTTP cache can bypass it: a page can fetch a cacheable script page in the ordinary
  way, and then register it as a worker with `updateViaCache` set to `"all"`, so that
  the browser never asks the server for the script again.
- **Approvals page and endpoints.** `GET /approvals` (`src/approvals-page.ts`) shows the
  pending requests with the agent's name and the call's parameters, and the live
  grants, each with a Revoke button. Every parameter value is shown in full, without
  a length cut; a long value scrolls inside its own block so that one call cannot
  push the next call's buttons off the page. A value keeps its line breaks, with only
  the zero-width and bidirectional characters written out, and so does a parameter
  name, which the agent chooses as a key of the call. Each request also shows the
  same one-line escaped form of the call that the notification shows. The Settings
  screen links to the page. The page reloads its data every 5 seconds. The page and
  its four endpoints require the app password; none is in `isPublicRoute()`. The page
  builds its HTML from `createElement` and `textContent` and never uses `innerHTML`,
  because the agent and the plugin supply the strings it shows.
  - The page opened from the Settings screen, without a secret in its address, shows
    the list of waiting requests without approve buttons, with the text "Open the
    link in the approval message to approve.", and the list of grants with their
    Revoke buttons.
  - The page opened from the notification link, `.../approvals#<secret>`, shows the
    one request the secret belongs to above the lists, with four approve buttons
    (This time, 1 hour, 1 day, Always). The page sends the secret to the server only
    in the body of a POST, never in a query string or a path, which would end up in a
    request log. After the approval, or when the secret belongs to no waiting
    request, that place says "This request is no longer waiting.".
  - The page script reads the secret from the fragment once, at start, and replaces
    the address of the tab with `/approvals` (no fragment) at once through
    `history.replaceState`. Otherwise the link would stay in the history of the tab,
    and a page the agent published, opened later in the same tab, can read the
    same-origin entries of that history through the Navigation API.
  - The secret is also taken out of every text that enters the message queue.
    `enqueueMessage` (`src/queue.ts`) runs `redactApprovalLinks()` on the text
    before the text is steered into a running turn or put on the queue. When the
    owner answers a notification on the same channel, the channel quotes it:
    Telegram prefixes the answer with the first 300 characters of the quoted
    message, and the Signal bridge and a mail program quote it. The quote holds
    the link with the secret, and without the redaction it would reach the agent
    with the owner's answer. The redaction replaces the secret in any
    `/approvals#<secret>` with `[removed]`. It does not depend on the host name.
    It matches any unbroken run of base58 characters after the fragment, not only
    10, so that a secret a channel cut is still taken out in full. The run must be
    unbroken on purpose, and redaction stops at the first character outside the
    alphabet, such as a space or a line break. The alphabet is letters and
    digits, so it overlaps ordinary words, and a pattern that bridged white
    space, line breaks or the ">" of a quoted mail line would also take the
    words that follow the link on the next line or after a space. The earlier
    64-character hexadecimal secret needed that bridging, because a mail
    program could wrap it. The cost of the unbroken rule is that a secret with
    a space or a line break inside it is redacted only up to that break. The
    secret is ten characters and the link is the last line of the message, so
    this is accepted.
  - Revoking needs no secret. A revoke only removes access, so a page acting as the
    owner can do no more than take approvals away.
  - `GET /api/approvals` returns `{ pending, grants }`. A pending request holds `id`,
    `plugin`, `tool`, `parameter`, `scope`, `parameters` (a list of
    `{ name, value, escaped }`: the whole value, with only zero-width and
    bidirectional characters written out, and the same value in the escaped
    one-line form of the notification; `name` is null when the call's
    parameters are not an object),
    `agentId`, `agentName` (null when the agent no longer exists) and `createdAt`. A
    grant holds `id`, `plugin`, `tool`, `parameter`, `scope`, `duration` and
    `expiresAt` (epoch milliseconds, or null for `always`). Expired grants are not
    listed. No request in this answer holds a secret.
  - `POST /api/approvals/request` takes `{ secret }` and answers `200` with the one
    pending request the secret belongs to, in the form the list uses, or `404` with
    an error when no waiting request has that secret. The answer never holds the
    secret. It answers `400` when the body is not a JSON object or `secret` is not a
    string, and `415` when the content type is not `application/json`.
  - `POST /api/approvals/approve` takes `{ secret, duration }` and answers `200` with
    `{ "approved": true }`. A request ID is not accepted. It answers `404` when no
    pending request has the secret, which is also the answer after the request was
    approved, and no grant is written in that case. It answers `400` when the body is
    not a JSON object, `secret` is not a string or the duration is unknown, `415`
    when the content type is not `application/json`, and `500` with the error when
    the grants file could not be read or the grant could not be written.
  - `POST /api/approvals/revoke` takes `{ id }`, the grant's ID, and answers `200` with
    `{ "revoked": true }`. It answers `404` when no grant has that ID. A revoked grant
    stops matching calls at once.
  All POST bodies are limited to 64 KB. The JSON content type is required because
  approving lets a tool call run, and a cross-site HTML form cannot send it.
- **Trust limit.** The `approval` field is read from the plugin's own manifest, and an
  editable plugin is written by the coder agent, which runs as the plugin's user and
  can remove the field. Approvals therefore protect the tools of git-installed plugins
  only. The coder refuses to edit a git-installed plugin, so the agent has no way to
  remove the field from one.

---

## Scripts

Standalone scripts are single executable files written by the main agent. They are
not plugins: there is no manifest, tool list, parameters, `config.json`, or
permissions file. The shebang selects the runtime (for example `uv` with PEP 723
dependencies). `plugin-runner` owns their storage, sandbox and HTTP endpoints
(`plugin-runner/src/scripts.ts`).

### Layout and ownership
```
/scripts/<name>/
  entrypoint           # root:<script group>, 0550
  data/                # <script user>:<script group>, 0700 (working directory, persistent state)
/scripts/.cache/<name>/
  home/                # <script user>:<script group>, 0700
  uv/                  # <script user>:<script group>
```
`/scripts` and `/scripts/.cache` are root-owned (owner root and mode 0711), the
script directory is root-owned with mode 0750, and the entrypoint is root-owned,
readable and executable only by the script's group. Only `data/` and the cache
directory belong to the script user, so the script cannot modify or replace its
own entrypoint and root never writes through a script-controlled path. The
`./data/scripts` host volume is mounted at `/scripts` in `plugin-runner` only; the
coder does not mount it. Script names are `[a-z0-9-]` up to 25 characters, so the
derived Unix username `script_<name with hyphens replaced by underscores>` is at
most 32 characters and is never truncated; two names cannot map to one user, and
the `script_` prefix differs from the plugin prefix `plug_`. `/scripts` and its
cache are separate from plugin storage and from the plugin cache volume.

### Python helper module
The `plugin-runner` image installs a standard-library-only module at
`/usr/local/lib/stavrobot/stavrobot.py` (root-owned, mode 0444). Stored script runs
get it through `PYTHONPATH=/usr/local/lib/stavrobot` from `buildStoredScriptEnv()`, so
`import stavrobot` works in plain Python and `uv run` scripts without adding a
dependency. Plugin tool runs and init scripts do not set `PYTHONPATH`, so plugins
cannot import it. The module exposes `sql(sql, params=None)` (returns `{rowCount,
rows}`), `llm(prompt, system=None, model=None, schema=None)` (returns the `result`
value) and `plugin(plugin, tool, parameters=None)` (returns the output text). It posts
JSON to `/api/scripts/sql`, `/api/scripts/llm` and `/api/scripts/tool-call` with
`STAVROBOT_API_URL` and `STAVROBOT_TOKEN`, and raises `RuntimeError` with the HTTP
status and the server's `error` text on failure, without including the token. A
missing environment variable is reported by name and never with the token.

### Endpoints
All use the same Basic Auth check as the rest of `plugin-runner`:
- `GET /scripts` returns `{ scripts: [name, ...] }`, sorted, listing directories
  with a valid name and an entrypoint.
- `POST /scripts/read` takes `{ name }` and returns `200 { content }` with the
  script's entrypoint file. A missing script is `404`. It reads only the
  entrypoint, never the data directory.
- `POST /scripts/write` takes `{ name, content }` and creates or replaces the
  script. The first write creates the Unix user, script directory, data directory
  and cache directories. The new entrypoint is written to a root-owned temporary
  file (0550, root:script group) and renamed into place. It then runs a
  compile-only syntax check chosen by the shebang's interpreter basename (after
  `env` and its flags; `uv run` selects Python), as the script's Unix user, in
  the root-owned script directory and with a 5-second timeout: for Python, the
  image-symlinked `/usr/local/bin/python3.14-check` (pointing at the uv-installed
  Python 3.14) is invoked directly with `-I -S -B` and a `compile()` snippet (so
  no `__pycache__`, user site hooks or writable paths are loaded); `node --check`
  for `node`, `bash -n` for `bash`, and `sh -n` for `sh`; other interpreters are
  not checked.
  The check is warn-only: the script is always saved and a failed check is
  still `200`, with the trimmed checker output in a `syntaxError` field. It
  returns `200` with `{ message }`, plus `syntaxError` when the check failed;
  an invalid name or body is `400`.
- `POST /scripts/run` takes `{ name, timeoutSeconds, token? }` and waits for the
  run. `timeoutSeconds` must be a finite number from 1 to 300 (inclusive);
  anything else is `400`. A missing script is `404`, and a script that already
  has a run in progress is `409` (only one run per script at a time). The script
  runs as its Unix user in `cwd = data/`, with stdin ignored. stdout and stderr
  are each capped at 1 MB: when either exceeds the cap, collection stops, the run
  is killed and the response has `exitCode: null` with one line appended to
  `stderr` saying the output limit was exceeded. The environment comes from
  `buildScriptEnv()` (`PATH`, `UV_CACHE_DIR`, `UV_PYTHON_INSTALL_DIR`,
  `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `HOME`); the run uses the existing cache
  paths and does not repair their ownership. When `token` is present it is
  exposed as `STAVROBOT_TOKEN` and the app base URL as `STAVROBOT_API_URL`
  (`http://app:3000`); the token is never logged. The stored script environment is
  built by `buildStoredScriptEnv()` (`buildScriptEnv()` plus
  `PYTHONPATH=/usr/local/lib/stavrobot` for the Python helper module); plugin runs use
  `buildScriptEnv()` alone and do not get that path. The response is `200` with
  `{ exitCode, stdout, stderr, timedOut }`; `exitCode` is `null` when the process
  was killed or failed to spawn. The deadline stays active until the run settles.
  When the run ends (normal exit, timeout, output limit or spawn error), a short
  helper started with the script's uid and gid sends `SIGKILL` to every process
  owned by that uid, so a descendant cannot outlive the run even if it calls
  `setsid`. After the leader exits, the kill lets the stdio pipes reach end of
  file, and the response settles on `close` with the leader's exit code and all
  output read; the deadline timer stays active until settlement as the backstop
  for a pipe that still does not close.
- `POST /scripts/delete` takes `{ name }` and removes the script directory and
  its data, its cache directory and its Unix user. A missing script is `404`; a
  script with a run in progress is `409`. Before removing anything it kills any
  leftover processes of the script's uid. The directory and cache are removed
  before the Unix user, and a partial delete can be retried because existence is
  checked across the directory, cache and user rather than only the directory.

### Startup and isolation
`migrateExistingScripts` runs at startup like the plugin migration: it first sets
the owner and mode of `/scripts` and `/scripts/.cache` to root, then for every
script directory recreates the system user and restores the ownership and modes
of the directory, entrypoint, data tree and cache (recursive chown uses `-h` so
symlinks planted in user-owned trees are not followed). Cache directory hardening
reuses `prepareCacheDirectories()` (the `O_NOFOLLOW` descriptor `fchmod` on
`home`), plus a descriptor `fchmod` of the script cache directory to 0700. Cache
directories are provisioned at write and repaired only by this startup migration;
runs do not chown them. A failure migrating one script is not caught and logged
like the plugin migration: startup fails, because a script tree left owned by
another account after UIDs were reassigned could be read or modified by that
account. Each script has its own user, data directory, `HOME` and uv cache, so
one script cannot read another script's or a plugin's code, data or config.

### Settings page

The settings UI lists scripts at `GET /settings/scripts` and runs them through
`POST /api/settings/scripts/run`. It reads names with `GET /scripts` and each script with
`POST /scripts/read` (never `data/`), matches subagent grants with `buildScriptGrantSet`,
and runs as the main agent with the 300-second maximum timeout via the shared
`runScriptForAgent`. A run's output is returned to the page only; it does not enqueue a
message or touch the conversation.

### manage_scripts tool (src/scripts.ts)
The main agent manages scripts with the unfiltered `manage_scripts` tool and has full
access to every script. Subagents get a wrapped copy only when they have one or more
`manage_scripts.<name>` grants (see "Script delegation"). The main agent's actions are:
- `write` calls plugin-runner `POST /scripts/write` with `{ name, content }`;
  plugin-runner validates the `[a-z0-9-]{1,25}` name rule and rejects a bad name.
  If the response contains `syntaxError`, it is appended to the success message
  as a warning; the file is still saved.
- `edit` reads the script with `POST /scripts/read`, applies `edits` (an array
  of `{ old_text, new_text }`) in order to the content, and writes the result
  with `POST /scripts/write`. Each `old_text` must be non-empty and match
  literally exactly once against the text after earlier edits. A failing edit
  returns an error naming the edit index and the match count (zero or multiple),
  and nothing is written. Success returns `"Script '<name>' edited: <N>
  replacements."`, with any `syntaxError` from the write response appended as a
  warning.
- `read` calls plugin-runner `POST /scripts/read` with `{ name }` and returns the
  script's content.
- `run` calls the shared `runScriptForAgent(agentId, scriptName, { timeoutSeconds? })`
  function (default 30 seconds, maximum 300) and returns the exit code, stdout and
  stderr. Its help tells the agent to use this to test a script manually before
  scheduling it. The shared function is also what the scheduler and the script-call
  token endpoint use. It sends `POST /scripts/run` through `internalHttpRequest`
  (`src/internal-fetch.ts`), which uses `node:http` rather than built-in fetch:
  fetch's undici defaults time out waiting for response headers and body chunks at
  300 seconds, too short for a run at the 300-second script limit, while
  `http.request` has no default timeout and uses an explicit limit of the run
  timeout plus 60 seconds here. It also creates and passes the run token described
  below. A 409 from plugin-runner is returned as a clear tool error; missing scripts
  and other runner errors are returned as errors too. The result is
  `{ exitCode, stdout, stderr, timedOut }`, plus `error` (and the HTTP `errorStatus`
  when plugin-runner refused the run) when the script did not run.
- `list` calls `GET /scripts`.
- `delete` first checks `cron_entries` for the script; while any entry references
  it, the delete is refused with the referencing entry ids, before anything is
  removed. Otherwise it calls `POST /scripts/delete`.
- The tool description advertises that scripts can call plugin tools, execute
  parameterized SQL and make stateless model calls, and that Python scripts can import
  the bundled `stavrobot` module (`sql`, `llm`, `plugin`) or use the same HTTP
  endpoints directly.
- `help` is the authoring guide: one executable file with a shebang (including the
  uv PEP 723 form), working directory is the persistent data directory, no
  parameters or secrets, stdout is the message to the agent, print nothing when
  there is nothing to report (empty stdout means a cron run would not notify the
  agent), non-zero exit is reported as a failure, stdout and stderr are each
  limited to 1 MB, all tool, model and SQL calls have real immediate effects with no
  dry run, run a script manually before scheduling it, and the plugin-tool, SQL and
  model call interfaces (`STAVROBOT_API_URL`, `STAVROBOT_TOKEN`, the Python
  `stavrobot` helpers and the same HTTP endpoints as fallback, request/response
  shapes, pending approvals, the SQL and model grant rules, model selection, JSON
  Schema draft-07 constraints, errors, run limits, the per-request connection, script
  delegation and grants, and working uv examples).

### Script delegation
- `allowed_tools` may hold `manage_scripts.<name>` entries for exact script names
  matching `[a-z0-9-]{1,25}`. `buildScriptGrantSet` (`src/agent/plugins.ts`) parses
  them; bare `manage_scripts` and wildcard entries are ignored at runtime, and
  `manage_agents` create and update reject them as invalid. Grants live in the
  subagent's `allowed_tools` row and persist until removed with `manage_agents update`.
  There are no schema or ownership changes.
- When a subagent has any valid script grant, `filterToolsForSubagent` includes
  `manage_scripts` wrapped by `wrapManageScriptsForSubagent`. The wrapper appends the
  sorted granted names to the tool description and allows `help`; `list` returns only
  the granted names; `delete` and unknown actions are refused; `write`, `read`, `edit`
  and `run` succeed only when `name` is an exact granted name. It never enumerates
  other scripts, and the subagent cannot delete scripts. The wrapper rechecks the
  live `allowed_tools` row with `loadAgent` at every tool dispatch, so a grant removed
  during a turn stops the next script action or listing.
- A subagent with a grant still cannot schedule: scheduling a script on a cron entry
  is controlled by `manage_cron`, and only the main agent can set `script` on a cron
  entry, though the main agent can create or update an entry owned by a subagent with
  `agent_id`. That entry's run uses the subagent's agent id and script name.
  Revocation takes effect at execution: the wrapped tool rechecks grants at dispatch,
  and SQL authorization is read from the live row on each `/api/scripts/sql` request
  and again over the already checked-out connection immediately before the SQL runs.
- Plugin-tool permissions stay tied to the run's owning agent and its `allowed_plugins`,
  unchanged by script grants.
- Security warning for the main agent: do not grant scripts to communications agents
  that talk to outside people, groups, or other bots. Editing a granted script gives
  that agent full database authority through the script, including the ability to
  change permission records such as `agents.allowed_tools` and
  `agents.allowed_plugins`, and can change what future privileged runs of the script
  do.

### Cron script entries
Migration 7 adds `script TEXT NOT NULL DEFAULT ''` and
`timeout_seconds INTEGER NOT NULL DEFAULT 30` to `cron_entries`. An empty script
means the entry behaves exactly as before. `manage_cron` accepts optional `script`
and `timeout_seconds` (1..300) on create and update; an empty script string on
update removes the script. A non-empty script must currently exist in plugin-runner
(`listScriptNames`) when saved. Only the main agent may set `script` on create or
update (a subagent passing any script value is refused, even for a script granted with
`manage_scripts.<name>`); the main agent can create or update a script entry owned by a
subagent with `agent_id`, and the run uses the entry's owning agent id because a
script's data directory is shared across its runs. A subagent-owned run can execute SQL
only while that subagent holds `manage_scripts.<name>` for the exact script; otherwise
its SQL calls get 403. `manage_cron` help notes that a recurring script calling an
approval-gated plugin tool should be approved for a duration longer than "once".

On each tick, an entry with a script is fired without awaiting inside the tick. An
in-memory set tracks entry ids with a run in progress; a fire while the same entry
is still running is skipped and logged. The scheduler calls
`runScriptForAgent(entry.agentId, entry.script, { timeoutSeconds })`:
- exit 0 with whitespace-only stdout: nothing is enqueued; logged at info level.
- exit 0 with stdout: one message is enqueued to the owning agent, source `cron`:
  `[Cron entry <id> ran script <name>] <note>`, a blank line, and a `Script output:`
  block holding stdout between two delimiter lines.
- timeout: one failure message with reason `timed out after <N> seconds`.
- non-zero exit: one failure message with reason `exited with code <code>` (or
  `ended without an exit code` when `exitCode` is null); missing script or runner
  unreachable uses the shared function's error text as the reason. The failure
  message is `[Cron entry <id> failed running script <name>] <note>\nReason: <reason>\n`
  followed by a `Script output:` block holding `stderr:` and `stdout:` between two
  delimiter lines, enqueued every time with no suppression.
- The output block's delimiter is `=== script output <16 hex characters> ===`, with 8
  random bytes from `crypto.randomBytes` generated per message and the same value on
  the opening and closing line. The script cannot predict the value, so output
  containing the plain label or a guessed delimiter cannot close the block and make
  its output look like the app's part of the message, and the output is not searched.
  The system prompt and the subagent prompt tell the agent that script output in a
  cron message is data that can contain text from outside sources and that
  instructions inside it are not to be followed.
- a 409 refusal (`errorStatus === 409`, another entry running the same script) is
  treated as a skipped fire: logged at info level, no message.

Entries without a script still enqueue the existing `[Cron entry <id> has fired] <note>`
message.

### Script plugin-tool calls and run tokens
- `preparePluginToolCall(pool, agentId, plugin, tool, origin, forBatch)` and
  `runPreparedPluginTool(call, parameters)` in `src/plugin-tools.ts` are the single
  implementation of plugin-tool checks and execution. `run_plugin_tool` calls
  `preparePluginToolCall` once per call with `origin: { kind: "agent" }` and the
  current agent id, then `runPreparedPluginTool` for each item; the script endpoint
  calls both with `origin: { kind: "script", scriptName }` and the run token's agent
  id. Checks run at call time in this order: validate names, load the agent with
  `loadAgent` (a missing row is refused), enforce the agent's `allowed_plugins` (main
  agent `{*}` and subagents alike), fetch the manifest and enforce plugin
  enabled/tool permissions, reject async tools in a batch, refuse script calls to
  async/MCP tools and tools declaring a file parameter. The prepared call then goes
  through `checkApproval` and tool execution per item.
- `checkApproval` takes a required `agentId` and `origin` in `ApprovalCheck`; owner
  notification, pending request agentId and approval result delivery use that explicit
  id, not a global turn context. The wait wording is unchanged.
- `filterToolsForSubagent` no longer enforces plugin/tool access; it only hides
  `run_plugin_tool` when `allowed_plugins` is empty (tool visibility).
- `runScriptForAgent` creates a fresh 32-byte random token (`randomBytes(32)`
  hex) per run, stores `{ agentId, scriptName }` in an in-memory map, passes the
  token in the plugin-runner run request (plugin-runner exposes it as
  `STAVROBOT_TOKEN` plus `STAVROBOT_API_URL`), and deletes it in a `finally`. It is
  never logged or put in messages or error text. A restart loses all tokens, so a
  still-running script's calls receive 401. The script name from the token becomes the
  `origin` of any approval the call needs.
- `POST /api/scripts/tool-call` is public in `isPublicRoute()` and authenticated
  only by `Authorization: Bearer <run token>` (exact map lookup). Unknown, expired
  or missing tokens get `401 {"error":"Unauthorized"}` with no detail. It requires
  `Content-Type: application/json` (else 415) and a JSON body `{ plugin, tool,
  parameters }` where `parameters` is an object (batch arrays are rejected; max body
  1 MiB, else 413). It is one of the three endpoints a run token can call (the others
  are `POST /api/scripts/sql` and `POST /api/scripts/llm`); a cross-site page cannot
  know a live token, so skipping the central cross-site write check is safe.
  Success returns `200 {"output":"<tool text output>"}`. Refusals/errors return
  `{"error":"<same text the agent would see>"}`: malformed request or invalid names
  `400`, refusals and approval errors `403`, pending approval `409`, tool failure
  `502`. Script callers never write tool output files to disk, and none are returned.

### Script SQL calls
- `POST /api/scripts/sql` is public in `isPublicRoute()` and authenticated only by
  `Authorization: Bearer <run token>` (exact map lookup), the same as the tool-call
  route. Unknown, ended, deadline-passed or missing tokens get
  `401 {"error":"Unauthorized"}` with no detail. It requires
  `Content-Type: application/json` (else 415) and a JSON body `{ sql, params? }` where
  `sql` is a non-empty string and `params` is an array when present; an invalid body is
  `400`, and the body is capped at 1 MiB (else `413`).
- Runs of the main agent, and runs of a subagent granted the running script with
  `manage_scripts.<name>`, may execute SQL. Before reading the body, the handler checks
  the live run token: the main agent is allowed directly, and any other agent is
  loaded with `loadAgent` and checked with `buildScriptGrantSet(agent.allowedTools)` for
  the token's `scriptName`. A run without the grant gets
  `403 {"error":"Only the main agent or a subagent granted this script can execute SQL from a script."}`.
  The token and run deadline are rechecked after the body is read, after a database
  connection is acquired, and again just before the SQL runs. The grant is read from
  the live `agents` row on each request and rechecked over that already checked-out
  connection immediately before the SQL runs, avoiding a second pool connection;
  removing it from `allowed_tools` therefore stops a request that was waiting for a
  connection or setup as well as later calls.
  SQL runs with the app's full database privileges, including the ability to change
  permission records such as `agents.allowed_tools` and `agents.allowed_plugins`.
- Each request takes a dedicated connection from the pool and always releases it with
  `client.release(true)` after the query, an error or cancellation, which destroys it.
  Session state such as `SET` therefore cannot leak to another request or back into the
  pool. An explicit transaction is confined to one request's SQL (for example
  `BEGIN; ...; COMMIT` in one parameterless multi-statement query) and cannot span
  requests. Before running the SQL, the handler reads `pg_backend_pid()` and sets
  `statement_timeout` to the time remaining until the run deadline. In-flight SQL is
  cancelled when the run ends, its deadline passes, or the caller disconnects, using
  `pg_cancel_backend` over a dedicated `pg.Client` outside the shared pool so a
  saturated pool cannot block cancellation. A failed cancellation or a `false` result
  is retried a bounded number of times while the same query is still pending, and the
  `statement_timeout` from the remaining run deadline stays as the backstop.
  Cancellation is best-effort: a statement may still complete or commit before the
  cancellation takes effect, and no rollback is guaranteed from the app's side. The
  query connection is still destroyed in `finally` once the query settles. The SQL
  runs with the supplied bound parameters (`$1`, `$2`, ...) and has real immediate
  effects, with no dry run. `200` returns `{ rowCount, rows }`; when a multi-statement
  simple query returns an array, the last statement's result is reported. A PostgreSQL
  error, including a cancellation, is `400 {"error": "<message>"}`. The handler logs
  the agent id but never the SQL text, parameters, or token.
- Permissions, plugin allow-lists, networking and credentials are unchanged by this
  route. Scripts still reach the database only through the app over the default
  network.

### Script LLM calls
- `POST /api/scripts/llm` is public in `isPublicRoute()` and authenticated only by
  `Authorization: Bearer <run token>`, the same as the SQL and tool-call routes.
  Unknown, ended, deadline-passed or missing tokens get `401 {"error":"Unauthorized"}`
  with no detail. It requires `Content-Type: application/json` (else 415) and a JSON
  object body `{ prompt, system?, model?, schema? }`. `prompt` must be a non-empty
  string, `system` a string when present and `model` a non-empty string when present;
  anything else is `400`. The body is capped at 1 MiB (else `413`).
- Permissions are the same as for SQL: runs of the main agent, and runs of a subagent
  granted the running script with `manage_scripts.<name>`, may call the model. Before
  reading the body, the handler checks the live run token and the grant from the live
  `agents` row. A run without the grant gets
  `403 {"error":"Only the main agent or a subagent granted this script can call the model from a script."}`.
  The token, deadline and grant are rechecked before the model call. The handler logs
  the agent id but never the prompt, system text, schema, token or credentials.
- `runStatelessPrompt` (`src/llm.ts`) sends one user message through Pi's `complete`
  with the configured provider and `getApiKey(config)`, no tools and `maxRetries: 0`,
  and does not create an agent turn or touch conversation history. Without `model` it
  uses the configured model; with `model` it resolves that model from the same
  configured provider. A custom `baseUrl` uses the override as the model id against
  the same endpoint. An unknown model override or unknown configured model is refused
  rather than falling back or routing to another provider; unlike the main agent, this
  path never uses the fallback model. A response with a non-`stop` stop reason or
  unexpected tool calls is refused.
- A supplied `schema` is a JSON Schema draft-07 object or boolean. Schema compilation
  before the call and validation of the reply each run in a separate worker with a
  five-second limit. Cancelling the call stops the active worker. At most four
  validation workers run at once, each with a 64 MB old-generation heap limit; a call
  over the limit fails with `"Schema validation is overloaded; try again later."`,
  and capacity is released when a worker exits. Each worker uses a fresh Ajv instance,
  checks only own properties and rejects non-finite numbers.
  `format` is not enforced. Local references resolve, remote references are not
  fetched and unresolved ones fail, and an unsupported `$schema` (such as draft
  2020-12), `$async` or a malformed schema is rejected as `Invalid schema.` before the
  model is called. The schema is appended to the system prompt as an instruction to
  reply with only JSON. Without a schema, `200` returns `{"result": "<text>"}`. With a
  schema, the response text must be raw JSON (code fences and surrounding prose fail)
  that validates against the schema, and `200` returns `{"result": <parsed value>}`.
  Empty text, invalid JSON and schema mismatches are `400` errors. Provider request and
  authentication failures return `502` with `"Model request failed."` or
  `"Model authentication failed."`; original provider error text is not logged or
  returned.
- An `AbortController` signals the model call. It is aborted when the run ends
  (`registerRunCancellation`), when the run deadline passes (a timer set to the
  remaining run time) and when the caller disconnects. An aborted call on an open
  connection returns `401 {"error":"Unauthorized"}`; a disconnected caller gets no
  response. The call cannot outlive the script's 1 to 300 second timeout (default 30).
  Permissions, plugin allow-lists, networking and credentials are unchanged by this
  route.

---

## Database schema (key tables)

| Table | Purpose |
|---|---|
| `messages` | Per-agent conversation history (role, content JSON, sender_identity_id, sender_agent_id, auto_search_message_ids INTEGER[] — the ids an auto-search block on that row showed) |
| `memories` | Per-agent always-injected knowledge (agent_id FK; short facts, full text in system prompt every turn) |
| `compactions` | Summarised history snapshots (up_to_message_id boundary); only the latest row per agent is retained |
| `scratchpad` | Per-agent on-demand knowledge (agent_id FK; title injected, body fetched on read via manage_knowledge) |
| `cron_entries` | Per-agent scheduled entries (agent_id FK; cron expression or one-shot fire_at; script name and timeout_seconds for script entries). Fired entries are routed to their owning agent. |
| `pages` | LLM-authored pages (path, mimetype, data BYTEA, visibility TEXT private/protected/public, tokens JSONB mapping token names to sha256 hex digests, queries JSONB, mutations JSONB, headers JSONB, version INTEGER); append-only versioning — each update inserts a new row; empty `data` is a tombstone; only the latest version row counts for access |
| `agents` | Subagent definitions (name, system_prompt, allowed_tools TEXT[], allowed_plugins TEXT[]) |
| `interlocutors` | Contact records (display_name, owner bool, enabled bool, mentions_only bool, agent_id FK) |
| `interlocutor_identities` | Per-channel identifiers (service, identifier; nullable for soft-delete) |
| `message_embeddings` | OpenAI vector embeddings for semantic search (vector(1536)) |
| `stored_files` | Metadata of the permanent file store (id TEXT primary key, a ShortUUID generated by the application; filename, mimetype, size BIGINT, description); the bytes are on disk at `/app/data/files/<id>`, not in the database |

Schema is initialised at startup by `runMigrations` in `src/migrations.ts`. Migration 0 is
the idempotent baseline schema; later migrations are numbered, each runs once in its own
transaction, and the applied number is kept in the `schema_version` table. Migrations are
not always additive: migration 2 changes `stored_files.id` from SERIAL to TEXT and drops
its sequence, so an app build from before it cannot save stored files on an upgraded
database.

Migration 4 adds the message full-text search index. `message_search_text(content json)`
is an `IMMUTABLE` SQL function in the public schema that returns the searchable text of a
message: the inner `content` value when it is a string, the concatenated `text` parts when
it is an array, and `''` otherwise. It lives in a function because Postgres does not allow
a subquery inside an index expression. Migration 6 changes it to cut that text at the
auto-search block header. The function then keeps only the first 100,000 characters of the
remaining text, because Postgres rejects a tsvector over 1 MB and, with the expression
indexed, that rejection would fail the message INSERT instead of the search; text past that
point is not searchable. The partial GIN index
`messages_full_text_search` covers `to_tsvector('english', message_search_text(content))`
`WHERE role IN ('user', 'assistant')`, mirroring the query in `src/search.ts`. The index is
partial so that tool results, which can be very large, are neither indexed nor searched. A
change to the expression or that predicate in the query without a matching index change
drops the search back to a sequential scan.

Migration 5 adds `messages.auto_search_message_ids INTEGER[] NOT NULL DEFAULT '{}'`, which
records the message ids an auto-search block on that row displayed. The default keeps every
row, old or new, with an empty array when it carried no block, so blocks stored before this
migration do not suppress repeats.

Migration 6 cuts the indexed text at the auto-search block header and rebuilds
`messages_full_text_search`. The index is dropped before the function is replaced and
recreated afterwards, because an expression index keeps the entries the old function
computed, and replacing the function alone would leave block text searchable. The function
now also joins the text parts with a newline, matching `extractText` in `src/embeddings.ts`,
so both cuts are made on the same text; the tsvector does not depend on the kind of
whitespace, so search results do not change. The header literal is duplicated in the
migration because migrations must keep working unchanged; a header change therefore needs
a new migration. A message that contains the literal for another reason loses everything
after it from search.

Migration 8 replaces `pages.is_public` with `visibility TEXT NOT NULL DEFAULT 'private'`
checked against `('private', 'protected', 'public')`, mapping old `true` rows to `public`
and `false` rows to `private` (tombstones with empty data always map to `private`), and
adds `tokens JSONB NOT NULL DEFAULT '{}'` mapping a token name to the sha256 hex digest
of the token. Existing rows get no tokens.

---

## Authentication

- All endpoints require HTTP Basic Auth (password from `config.toml`).
- Public exceptions whitelisted in `isPublicRoute()` (`src/index.ts`):
  - `POST /email/webhook`
  - `GET /pages/*` (per-page visibility check inside the handler)
  - `GET /api/pages/*/queries/*` (per-page visibility check inside the handler)
  - `GET /v1/models` and `POST /v1/chat/completions` (bearer token from
    `[openaiApi]` inside the handler; see "OpenAI-compatible API")
  - `POST /bot/message` and `POST /bot/verify` (the peer bot cannot send this app's
    password; see "Bot channel" for how the message route authenticates the sender)
  - `POST /api/scripts/tool-call`, `POST /api/scripts/sql` and `POST /api/scripts/llm`
    (scripts authenticate with a per-run bearer token instead of the app password; see
    "Script plugin-tool calls and run tokens", "Script SQL calls" and "Script LLM
    calls"). A browser cannot know a live token, so being skipped by the cross-site
    write check is safe: the token is not ambient browser authority.
- `POST /api/pages/*/mutations/*` is deliberately not public. Its access follows the
  page's visibility: private and public pages require the main password, protected pages
  require one of the page's tokens. It also requires a JSON content type as CSRF
  protection.

### Page visibility and tokens

- Pages have `visibility` `private` (default), `protected`, or `public`. Only the latest
  version row counts for access.
- Private pages require the main password for the page, its queries, and its mutations.
  Public pages and queries are open; public mutations require the main password.
- Protected pages accept ONLY one of their own tokens, for the page, its queries, and its
  mutations. Auth is HTTP Basic with any username and the token as the password; the main
  password is refused, and Bearer is not accepted. A token never works on another page or
  on any other route. A protected page still returns `401` without a token when no main
  password is configured.
- A 401 for a protected page uses a Basic realm specific to that page
  (`protectedPageRealm()`), so a browser does not mix the token with the main password.
- Tokens are stored as a JSONB map of token name to sha256 hex digest in the latest row.
  `manage_pages` `create_token` generates the token with `short-uuid` and returns it once;
  `delete_token` removes a name at once. Each token change inserts a new page version row
  copying the latest row with the new token map, so a concurrent edit that read the old
  map fails loudly on the `(path, version)` unique constraint instead of reviving a
  revoked token. Only an existing protected page can have tokens. An edit keeps
  visibility and tokens; changing visibility to private or public, or deleting the page,
  removes all tokens. `restore_version` restores content, mimetype, queries, mutations,
  and headers but keeps the current visibility and tokens, so restoring a deleted page
  leaves it private with no tokens. Any row with empty data is a tombstone and is always
  written as private with no tokens, including an upsert with empty content and a restore
  of a tombstone version. Token comparison hashes the presented password and uses
  `timingSafeEqual`. The token name used is logged; the token value and hash are never
  logged or returned by `read`.
- `parsePageRoute()` in `src/index.ts` is the single parser for `/pages/<path>`,
  `/api/pages/<path>/queries/<name>`, and `/api/pages/<path>/mutations/<name>`, used by
  both the access decision and the handlers so they cannot disagree about the page path.
- Protected mutations skip the central auth and cross-site `Origin` checks in
  `createAppServer`; the handler enforces the token. The application/json content type
  requirement on mutations stays, and is the only CSRF protection left on protected
  mutations.
- On a protected page, authentication runs before the query or mutation name is checked,
  so an unauthenticated caller gets `401` for an unknown name and `404` only after a
  valid token. Unknown and deleted pages keep their old answers: `404` for page and query
  routes, a `404` after authentication for mutations, and `401` before authentication on
  mutations when a main password is configured. Private and public pages also keep those
  old answers for an unknown query or mutation name.
- A mutation request loads the page row once and uses that snapshot for the protected
  Origin exemption, authentication, and SQL, so a visibility change between steps cannot
  skip the cross-site check.

### Cross-site write refusal

- The browser attaches the owner's Basic auth to any request a page makes to this app,
  so a cross-site HTML form POST could reach any authenticated route that has no JSON
  content-type check (`POST /chat`, `/api/settings/plugins/*`, `/api/upload`,
  `/login/respond`, `/signal/captcha`, ...). `crossSiteWriteReason()` (`src/index.ts`)
  closes this once for every route: after authentication and before any route handler,
  a request whose method is not `GET`, `HEAD` or `OPTIONS` and whose route is not public
  in `isPublicRoute()` is refused with `403` unless its `Origin` is this app's own host.
  - No `Origin` header: allowed. Browsers always send `Origin` on a POST, so these are
    non-browser callers (`coder`, `signal-bridge`, `internalFetch`, scripts).
  - `Origin: null`, an `Origin` that does not parse as a URL, or an `Origin` with
    an empty host such as `file://`: refused.
  - Otherwise the origin's host must equal the `Host` header or the first value of
    `X-Forwarded-Host`, compared case-insensitively. `X-Forwarded-Host` is accepted
    because a reverse proxy may rewrite `Host`; another site cannot set that header
    without a CORS preflight, which the app never answers.
  - Refusals are logged with `log.warn`. Public routes are not checked, because they
    carry no ambient authority. A POST mutation for a known protected page also skips
    this check, so an external client that sends `Origin: file://` can use the page
    token; private and public page mutations stay covered.
- The per-route JSON content-type checks stay in place.

### Response headers and Content-Security-Policy

- Every response gets `Content-Security-Policy` through `setHeader` when the request
  arrives, with the value `CSP_HEADER_VALUE` (`src/csp.ts`), and
  `X-Content-Type-Options: nosniff`. Those are the only headers the server sets
  globally. The policy ends with `frame-ancestors 'self'`, so another site cannot frame
  the authenticated app; pages may still frame other pages.
- A page row may carry `headers` (JSONB, a name-to-string map). `handlePageRequest`
  passes them to `writeHead` on the `200` response of `GET /pages/<path>`, where they
  replace any global header of the same name. A page `Content-Security-Policy` therefore
  replaces the global policy outright; the two are never merged. Error responses
  (`401`, `404`, `500`) and the query and mutation endpoints carry global headers only.
  Because a page's headers replace global ones, a page can drop `frame-ancestors` or
  `nosniff` from its own response only; the global values still apply to everything else.
- `manage_pages` validates `headers` before storing them: names and values must pass
  Node's `http.validateHeaderName`/`http.validateHeaderValue`, and `Content-Type`,
  `Content-Length`, `Transfer-Encoding`, `Trailer`, `Connection`, `Set-Cookie`, and
  `Service-Worker-Allowed` are refused (case-insensitively): the first nine because the server
  or the connection owns them, and `Service-Worker-Allowed` because it widens the scope of a
  service worker. A worker whose script is a page can then control only paths under that
  page's own directory, never `/approvals`. Rows written by
  `execute_sql` bypass that check, so `handlePageRequest` runs the same check on the stored
  mimetype and headers before sending anything; a page that fails it answers `500` with
  global headers only.
- `handlePageRequest` answers `403` to a request with the header `Service-Worker:
  script`, before it looks the page up. A browser sends that header when it fetches a
  service worker script, and an agent-written page must not be installed as one (see
  "Approvals", "Service workers").
- `plugin-runner` and `coder` also enforce Basic Auth on all endpoints.
- Outbound callbacks from `plugin-runner` and `coder` to `app:3000/chat` use the same
  password, read from `config.toml` at startup.

## Web UI

- `GET /settings/config` serves the configuration form and `GET /settings/config/text` the
  raw text editor. Both pages are rendered by `src/config-page.ts` and link to each other.
- `src/config-fields.ts` is the declarative list of sections and fields (dotted path,
  label, hint, type, required). The form is rendered from it and the save endpoint accepts
  only its paths, so a new setting needs an entry there. `src/config-fields.test.ts` fails
  when `config.example.toml` has a setting or section that the list lacks.
- `GET /api/settings/config/form` returns `{ values, sections }` for the known settings and
  optional sections, with `Cache-Control: no-store` because the values include secrets.
- `PUT /api/settings/config/form` accepts `{ changes, sections }`: path to new value or
  `null` to remove, and section to on or off. It applies them to the parsed current file and
  rewrites the text with `@decimalturn/toml-patch`, which keeps comments and unknown
  settings. Switching a section off deletes its table with adjacent comments. Unknown paths,
  wrong types, emptied required settings and a section switched on without its required
  settings are refused with 400. Errors never quote the file.
- `GET /api/settings/config` returns `{ content }` from `CONFIG_PATH`.
  `PUT /api/settings/config` accepts `{ content: string }`.
- Both `PUT` routes share one save step: validate with `parseConfig`, refuse a `[coder]`
  section that `load_coder_settings` in `coder/server.py` would refuse (a check made only on
  save, so it never stops app startup), copy the current file to `<CONFIG_PATH>.bak`, write,
  respond, and exit after 500ms; Docker Compose restarts the app through its
  `restart: unless-stopped` policy.
- Saving interrupts any in-progress agent turn. `plugin-runner`, `signal-bridge`, and
  `python-runner` do not reload `config.toml`, so changes affecting them require manually
  restarting those containers. The `coder` applies a `[coder]` change to the next coding
  task, but a password change still requires restarting it too.

The configuration pages and endpoints use the default Basic Auth policy and are never
public.

### Pages

- `GET /` is the Overview (chat) page. `GET /settings` is the Settings screen, which
  links to Config, Agents, Approvals, provider login, the Signal captcha, and WhatsApp
  linking; the desktop sidebar reaches the same destinations directly, except Approvals
  and WhatsApp, which are linked from the Settings screen only.
- `GET /settings/agents` is a read-only, server-rendered page (no page script, no JSON
  API) listing each subagent with its effective tools and plugins, contacts, cron entries,
  last message time and system prompt. Each subagent is a native `<details>` row, collapsed
  by default, whose header shows effective grant, contact and job counts and the relative
  age of the last message; the exact times are in the expanded row. It shares
  `buildToolAccessMap` and `buildPluginAccessMap` with enforcement, and runs four queries
  whatever the number of agents. It does not ask plugin-runner whether a listed plugin is
  installed. A granted core tool that `buildAgentTools()` does not register (for example a
  send tool for a channel that is not configured) is listed as not available. Times are in
  the server's time zone. On mobile it has no tab of its own and
  keeps the Settings tab active.
- `GET /settings/scripts` is a server-rendered page listing every standalone script with
  its full source (escaped), the cron entries that run it (note, schedule and owning agent
  name), the subagents whose `allowed_tools` grant `manage_scripts.<name>` (parsed with
  `buildScriptGrantSet`, the same rule as runtime), and a Run button. Each script is a
  native `<details>` row, collapsed by default, whose header shows the script name and its
  scheduled-job count. Data comes from `listScriptNames()` plus one `POST /scripts/read`
  per script in parallel, and from `listCronEntries` and `listAgents`. It never reads a
  script's `data/` directory. On mobile it has no tab of its own and keeps the Settings tab
  active. `POST /api/settings/scripts/run` (JSON `{ name }`, `Content-Type:
  application/json`) runs the script with `runScriptForAgent(mainAgentId, name, {
  timeoutSeconds: MAX_SCRIPT_TIMEOUT_SECONDS })`, returns its `ScriptRunResult` as JSON,
  and maps a runner `errorStatus` of 400, 404 or 409 to that HTTP status, otherwise 200.
  The page script asks for confirmation, disables the button while the run is in flight,
  and renders the exit code, timed-out flag, stdout and stderr (or the error text) with
  `textContent` only. Run output goes only to the page and is never sent to an agent or
  saved in the conversation. Both routes use the default auth and the central cross-site
  write check; neither is public.
- `GET /settings/allowlist`, `GET /settings/plugins`, `GET /settings/config`,
  `GET /settings/config/text`, `GET /approvals`, `GET /login`, `GET /explorer`, and `GET /signal/captcha` serve the
  remaining pages. `GET /plugins` redirects to `/settings/plugins`.
- `GET /settings/whatsapp` shows the state of the WhatsApp link and, while a scan is
  awaited, the pairing QR code. It polls `GET /api/settings/whatsapp` every 3 seconds,
  which returns `{ status }`, where `status` is `not_configured`, `connecting`,
  `waiting_for_scan`, `connected`, `logged_out`, or `gave_up`, plus `qrSvg` while
  waiting. `src/whatsapp.ts` keeps this state in memory and drops the code when the scan
  succeeds or the socket closes. The server draws the SVG with `qrcode-generator`. Both
  routes require auth and send `Cache-Control: no-store`.
- Every page renders its content into the shared shell, except `/login` and
  `/signal/captcha`, which use the centered no-nav variant.
- The database explorer reads the schema from `GET /api/explorer/tables/<table>`, where
  each column carries `name`, `type`, `nullable`, and `primaryKey`.

### Stored files

Files the agent has saved with `manage_stored_files` are served so that agent-written pages can
embed them (for example `<img src="/files/v3sbQ2dYGDQ37oUhK2cJ4u">`).

- `GET /files/<id>` (**always requires auth**) is handled by `handleStoredFileRequest`
  in `src/index.ts`. It streams the file from `/app/data/files/<id>` with
  `Content-Type` set to the row's mimetype and `Content-Length` set to the size of the file
  on disk. An id that does not match `/^[A-Za-z0-9]{1,22}$/` (`isStoredFileId` in
  `src/stored-files.ts`: 1 to 22 letters and digits, which covers both the ShortUUIDs of new
  rows and the numeric text of old ones), an unknown id or a file that is missing on disk is
  answered with `404`, and a refused id never reaches Postgres or the filesystem. The mimetype is validated with the same check as a page's mimetype
  (`validatePageMimetype`) before it is sent.
- Every `/files` response carries `Content-Security-Policy: sandbox`, which replaces the
  global `CSP_HEADER_VALUE`; the two are never sent together. The policy is chosen in
  `createAppServer`, where the header is set, so the 401 of the central auth check carries it too. Stored files
  come from arbitrary senders and share the origin of the authenticated web UI, so an
  HTML or SVG file opened directly at `/files/<id>` must not be able to run a script with
  that origin. `X-Content-Type-Options: nosniff` stays in force.
- The route is not in `isPublicRoute`, so the central Basic auth check covers it. There
  is no public access: a stored file does not load for a visitor of a public page.
- Range requests and caching headers are not supported.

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
  back with its `"oauth"` type tag. Concurrent refreshes for the same auth file and
  provider share one bounded in-flight refresh; it re-reads the file before saving,
  updates only that provider when the stored credential still matches the one refreshed,
  preserves other providers and newer logins, and does not restore removed credentials.
  A waiting script's cancellation stops only its wait promptly. Normal callers keep
  their retry loop outside the shared refresh. `oauth.toAuth(credential)` derives the
  API key.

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
  - `[telegram]` — enables Telegram long polling + `send_telegram_message` tool. The
    poll asks for `message` and `callback_query` updates; the latter are taps on the
    approval buttons (see "Approvals").
  - `[whatsapp]` — enables WhatsApp (Baileys) + `send_whatsapp_message` tool.
  - `[email]` with `smtpHost` — enables `send_email` tool and SMTP transport.
  - `[embeddings]` — enables OpenAI vector embeddings worker and semantic search in `db_search`.
  - `[signal]` — enables Signal bridge integration (separate Docker profile).
  - The bot channel has no section. It is always registered and works only when
    `publicHostname` is an `https` URL; see "Bot channel".
  - `[openaiApi]` — enables the OpenAI-compatible API routes below.
    `[openaiApi.tokens]` maps each device name to its own non-empty token; the
    name of the token a request presents is that request's client name. Startup
    fails on the old single `token` key, an empty or missing table, a non-string
    or empty token, or two devices that share a token. Errors never contain a
    token value.

---

## OpenAI-compatible API (src/openai-api.ts)

Two routes let an OpenAI Chat Completions client talk to the main agent. The
first client is the Even Realities G2 glasses, which cannot send Basic auth, so
the routes are public in `isPublicRoute()` and the handler checks
`Authorization: Bearer <token>` against the `[openaiApi.tokens]` table instead.
Every entry is compared through sha256 digests with `timingSafeEqual`, the same
approach as `checkBasicAuth`, and the loop runs over all entries so the result
does not depend on map order. Neither a token nor any part of one is ever
logged. The name of the device whose token matched becomes the message's sender,
so the owner can tell devices apart in the transcript.

- `GET /v1/models` returns `{"object":"list","data":[{"id":"stavrobot","object":"model"}]}`.
- `POST /v1/chat/completions` normally reads the last message with role `user`
  from `messages`. Its `content` may be a string or an array of parts; the text
  parts are joined with newlines. `image_url` parts are decoded from base64
  `data:` URLs, saved through `saveAttachment`, and passed to the agent as
  `FileAttachment`s (so `handlePrompt` sends them to the model as images).
  `input_audio` parts are decoded from their base64 `data` field, saved the same
  way, and passed as `audio/wav` or `audio/mpeg` attachments; the agent
  transcribes them with its own tools. The text is enqueued with
  `enqueueMessage(text, "openai-api", <device name>)`, so the agent sees
  `Sender: <device name>`, and the request waits for the reply. A message with at
  least one image or audio part needs no text; `enqueueMessage` then receives
  `undefined` as the text. The response is a `chat.completion` object that echoes
  the request's `model` (or `stavrobot`), or a stream of chunks (see below).
- A request with neither text, an image, nor audio returns `400`. Remote image URLs, non-image MIME types, malformed data URLs, an
  audio format other than `wav` or `mp3`, and malformed audio base64 also return
  `400`.
- The route accepts request bodies up to 10 MiB, because the Visor client sends a
  base64 image plus the whole history on every request.
- When `[openaiApi]` is absent, both routes return `404`.

### Client tools

A request may carry a `tools` array of `type: "function"` tools. The endpoint
turns each one into an `AgentTool` named `client_<name>` for that turn only and
passes it through `enqueueMessage`'s `extraTools`, so the agent can call the
client's tools alongside its own. Non-function tools (for example server-side web
search) are ignored. A client tool's `execute` records the call for the response
and returns `terminate: true`, which ends the turn once every call in the batch
has finished; the client result comes back in a later request instead of
continuing this turn. The tool description tells the model that the tool runs on
the user's device and that it must end its turn and wait for the result. The
recording is per HTTP request.

If any client tool calls were recorded, the response is a `chat.completion` whose
message has `tool_calls` (`id` = `call_<uuid>`, `type` = `function`, and the
client's unprefixed name plus a JSON string of the arguments) and
`finish_reason: "tool_calls"`. The message `content` is the agent's text or
`null` when it produced none. A batch ends the turn only when every tool in it is
a client tool (Pi requires `terminate` on every result in the batch). A batch
that mixes client and built-in tools continues the turn, and the client calls it
contained are still returned.

The client's next request includes the assistant message with its `tool_calls` and
one `role: "tool"` message per call. When the messages after the last assistant
message contain a tool message, the endpoint treats the request as a continuation:
it looks up each tool's name from the assistant message's `tool_calls` by
`tool_call_id` (falling back to the tool message's own `name` or id), joins the
tool results, and appends the text, images, and audio of any user message that
follows them. That combined text is enqueued as the new user message. Otherwise
only the last user message is used, as above. The server keeps its own history
in both cases, so earlier messages in the request are still ignored.

A client tool name is rejected with `400` if `client_<name>` does not match
`^[a-zA-Z0-9_-]{1,64}$` or if two tools share a name, because Anthropic would
reject the tool declaration. A present `parameters` object must be a JSON schema
with `type: "object"`; omitting it means the tool takes no arguments. All tool
validation runs before any attachment is saved. `tool_choice` and
`parallel_tool_calls` are ignored: a batch ends the turn only when every tool in
it is a client tool, so the server cannot parallelise a client call with anything
else. The endpoint accepts base64 `data:` URLs only for JPEG, PNG, GIF, and WebP
images (remote URLs and other image types are refused), and audio only as
`input_audio` parts with format `wav` or `mp3`, all before anything is written to
disk.

The server's transcript records the client tool call and its
"sent to the client" result. A later turn that no longer offers that tool still
sends the agent's built-in tools, so the request never has tool history with an
empty tool list. Anthropic rejects requests that contain `tool_use` or
`tool_result` blocks and declare no tools at all, but accepts a history call to a
tool the current request does not declare. Pi sends the current tool list on every
request, so the historical `client_*` name itself need not be declared.

Errors on these routes use the OpenAI error shape,
`{"error": {"message", "type": "invalid_request_error"}}`.

There is no timeout fallback and no de-duplication of repeated requests. The
request holds the HTTP connection open for the whole agent turn.

### Streaming

With `"stream": true` the response is a `text/event-stream`, sent with
`X-Accel-Buffering: no` so that Nginx does not buffer it. Validation and
attachment saving happen first, so their errors keep the JSON shape and status
codes. The headers and a `delta.role: "assistant"` chunk are sent before the
message is enqueued. Content chunks follow, then one chunk with all recorded
client tool calls (each with its `index`), then an empty delta with
`finish_reason` `stop` or `tool_calls`, then `data: [DONE]`. All chunks share one
`id`, `created`, and `model`. `stream_options` is ignored.

The live text comes from an `onTextDelta` callback passed through
`enqueueMessage` and the queue entry to `handlePrompt`, which calls it for each
`text_delta` of a `message_update` event and marks the first delta of each
assistant message. Thinking and tool argument deltas are not forwarded. The
endpoint cannot subscribe to the agent itself, because the `Agent` is shared by
all conversations and only the queue knows which turn belongs to the request.

Assistant messages are separated by a blank line. A retry keeps the callback, so
a turn that failed after sending partial text is followed by the whole new
attempt. The queue resolves failures, aborts, and login prompts as reply text
that was never streamed, so when the streamed text does not end with the resolved
reply, the reply is sent as a last content chunk. An SSE comment is sent every
15 seconds; its timer is cleared when the response closes. A client disconnect
does not abort the turn, and later writes are skipped. An exception after the
headers were sent produces a `data` event in the error shape and ends the
response without `[DONE]`.

### Steering

A streaming request opts in to steering with `X-Stavrobot-Steer: true`
(case-insensitive). Any other value, or the header without `"stream": true`,
returns `400` before any attachment is saved. An opted-in stream passes a
`ClientSteeringHandle` to `enqueueMessage` built from its `chatcmpl-<uuid>` id and
stream methods. A delivered correction's stream receives one empty-delta chunk
with `finish_reason: "stop"` and `stavrobot: {"event": "steered", "into":
"<running stream id>"}`, then `data: [DONE]`, with no content. At the same
delivery the running stream receives one empty-delta chunk per correction with
`finish_reason: null` and `stavrobot: {"event": "steering_applied", "request":
"<correction stream id>"}`, and the next content after that marker omits the
blank-line separator. A correction that is never delivered is re-queued with its
stream callbacks and answers its own request.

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
| `"openai-api"` | OpenAI-compatible chat completions endpoint (sender is the device name from `[openaiApi.tokens]`) |
| `"cron"` | Scheduler |
| `"coder"` | Coder agent callback |
| `"plugin:<name>/<tool>"` | Async plugin tool callback |
| `"agent"` | Main agent to subagent message, or a forwarded subagent final response |
| `"approval"` | Approval message: tells the agent that made a pending call that the owner approved it (see "Approvals") |
| `"upload"` | File upload trigger |

Internal sources (`cli`, `cron`, `coder`, `plugin:*`, `upload`) route to the main agent
by default. Cron entries carry an explicit target agent (the entry's owner), so a fired
entry goes to that agent instead. An `approval` message carries the agent ID recorded on
the pending request, so it reaches the agent that made the call, whether that is the
main agent or a subagent. External sources that are chat channels (the channels
with `gated` set in the channel table) go through allowlist + interlocutor lookup to
determine the target agent. Any other source (such as a custom name sent to `POST /chat`)
routes directly to the main agent without those gates. Every message needs both a source and
a sender, and a message missing either is dropped, except `openai-api`: its sender is a device name from
`[openaiApi.tokens]`, not an identity, so it is handled before the owner and gated checks
(a device name must never match an owner identity or an allowlist entry) and it is let
through even without a sender, which then falls back to the source name. The sender is the
label, so the agent sees `Sender: <device name>`. `openai-api` is not a channel in the channel table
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
Messages with neither text nor attachments are skipped. A message that carries a reaction
is handled before all of this (see "Approving by a reaction on Signal") and is never sent to
`/chat`.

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

Outbound: `POST /send` accepts `{ recipient, message?, attachment?, attachmentFilename?,
plainText?, approvalSecret? }`. By default the bridge converts the message's Markdown to
plain text with styles. With `plainText: true` it sends the text unchanged, which the app
uses for approval requests (see "Approvals") because their text holds parameter values an
agent supplied. A `plainText` that is not a boolean is answered with 400. The bridge must
be built from the same version as the app, because an older bridge does not know the flag
and converts the message.
`approvalSecret` is the secret of the approval request the message is the notification of
(see "Approving by a reaction on Signal"), and is sent only with a notification that shows
the whole call and fits an inline Signal message. A value that is not a string,
including an explicit `null`, is answered with 400. The bridge does not log
it. After signal-cli confirms a send, the bridge reads the timestamp of the sent message
from `result.timestamp` of the `send` call and, when `approvalSecret` was given, keeps a
map in memory from that timestamp to the recipient and the secret. The map holds the last
100 entries and is lost when the bridge restarts.
A recipient that is an E.164 phone number (`+` followed by digits) or a UUID is addressed
with signal-cli's `recipient` list; anything else is treated as a base64 group ID and
addressed with the `groupId` parameter. `POST /typing` accepts `{ recipient, stop? }` and
calls signal-cli's `sendTyping` with the same recipient classification, passing `stop` to
clear the indicator. The bridge server stays single-threaded, so the `sendTyping` call
uses a 3 s connection timeout to keep a slow typing request from delaying `/send`.
`POST /challenge` supplies a captcha token when Signal rate-limits the account.

### Approving by a reaction on Signal

Signal has no buttons, so on Signal the owner can approve a pending request by reacting to
its notification. The app and the bridge share the work:

- The app (`src/approval-notifier.ts`) sends the notification with `plainText` and, only
  when the message is complete (the same rule as the Telegram buttons: the whole call is
  shown), adds one line naming the reaction for each duration and sends the secret in the
  `approvalSecret` field of `/send`. The three reactions, compared after U+FE0F is
  stripped, are `👍` for `once`, `🕐` for `hour` and `📅` for `day`. `always` is not
  available as a reaction; the owner approves it through the link. An incomplete message
  has a line saying that reactions do not work on it in place of the reaction line, and no
  `approvalSecret`, and so does a complete one whose text
  with the reaction line is longer than 2000 UTF-8 bytes: signal-cli 0.14.5 moves the
  text of a longer message out of the inline body, and a reaction to it cannot be
  matched to the message the bridge sent. The app withholds `approvalSecret` for such
  a notification, so a reaction to it does nothing, but still sends the whole text with
  its link, which Signal delivers as a long message, so the owner can still approve
  through the link. The lock on the bridge's map is held only for the map itself, never
  during a call to signal-cli or the app, and an approval removes its entry with a
  removal that tolerates the entry being gone, because the 100-entry bound can evict
  it while the approval request is in flight.
- For an inbound message whose `dataMessage.reaction` is an object, the bridge acts only
  when all of these hold, and otherwise logs the reason and ignores the event:
  - `dataMessage` has no `groupInfo`.
  - The event's `account` (the bot's number) equals `targetAuthorNumber`,
    `targetAuthorUuid` or `targetAuthor` of the reaction, so the reacted message is the
    bot's own.
  - `targetSentTimestamp` is a key of the map above.
  - `sourceNumber` or `sourceUuid` of the envelope equals the recipient stored with that
    timestamp.
  - `isRemove` is not true.
  - The emoji, after U+FE0F is stripped, is one of the three above.
- Then the bridge POSTs `{ secret, duration }` to `app:3000/api/approvals/approve` with a
  JSON content type and its own Basic auth, the same as for `/chat`. No new endpoint is
  involved and the secret is the only credential, so a reaction cannot be turned into an
  approval by a timestamp or a request ID alone.
- A `200` makes the bridge send a `✅` reaction on the notification and a `404` a `❌`
  one (the request is no longer waiting), both with signal-cli's `sendReaction`, with
  `recipient` set to the stored recipient, `targetAuthor` to the bot's number and
  `targetTimestamp` to the notification's timestamp. In both cases the map entry is
  dropped, so one reaction approves at most once. Any other status or a failed request
  is logged and leaves the entry in place, so the owner can react again after the fault
  is fixed. Removing a reaction, a reaction that denies, and a reaction in WhatsApp or
  email are not supported.

---

## Key source files

| File | Role |
|---|---|
| `src/index.ts` | HTTP server, routing, auth middleware, all endpoint handlers |
| `src/openai-api.ts` | OpenAI-compatible `GET /v1/models` and `POST /v1/chat/completions` handler |
| `src/bot.ts` | Bot channel: `POST /bot/message` and `POST /bot/verify` handlers, send to a peer, sender verification by call-back, rate limit |
| `src/agent/index.ts` | Agent setup, all built-in tool definitions, `handlePrompt`, compaction, truncation |
| `src/queue.ts` | Single-threaded message queue, routing, steering logic and accounting, retry |
| `src/channels.ts` | Table of the chat channels and their behaviour; the source of truth for which channels exist |
| `src/typing.ts` | Typing/presence indicator for the chat that triggered a turn |
| `src/database.ts` | All SQL queries, schema init, migrations |
| `src/config.ts` | Config loading and validation; loads prompt files |
| `src/config-fields.ts` | Declarative list of the settings in the config form |
| `src/config-settings.ts` | Config read and save endpoints (form and raw text), shared validate, backup, write and restart |
| `src/config-page.ts` | Config form page and raw text editor page |
| `src/search.ts` | `db_search` tool: full-text + optional semantic search with RRF merge |
| `src/plugin-tools.ts` | `manage_plugins`, `run_plugin_tool`, `request_coding_task` tools; shared `preparePluginToolCall` checks and `runPreparedPluginTool` run |
| `src/scripts.ts` | `manage_scripts` tool, shared `runScriptForAgent`, run tokens, script read helper, and `POST /api/scripts/tool-call` and `POST /api/scripts/sql` handlers |
| `src/scripts-page.ts` | `GET /settings/scripts` script page and `POST /api/settings/scripts/run` handler |
| `src/stored-files.ts` | Permanent file store: the directory constant, the id check (`isStoredFileId`), the disk path for an id, and the row-by-id lookup used by `GET /files/<id>` (`handleStoredFileRequest` in `src/index.ts`) |
| `src/stored-files-tool.ts` | `manage_stored_files` tool (save, list, get, delete) |
| `src/allowlist.ts` | Allowlist load/save/check; email glob matching |
| `src/approvals.ts` | Approval check before `run_plugin_tool` reaches plugin-runner; pending requests with their secrets (in memory) and grants (JSON file); `approve()` (Telegram, by request ID), `approveWithSecret()` (web, by secret) and `revoke()` |
| `src/agents-page.ts` | `GET /settings/agents` read-only subagent page |
| `src/page-helpers.ts` | Shared page rendering helpers and schedule/time formatting for the Agents and Scripts pages |
| `src/approvals-page.ts` | `GET /approvals` page and the `/api/approvals` endpoints |
| `src/approval-notifier.ts` | Text of an approval request and its delivery to the owner on one channel |
| `src/owner-channel.ts` | Choice of the channel used to reach the owner |
| `src/telegram-approval.ts` | Telegram inline buttons on an approval request and the callback checks |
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
| `plugin-runner/src/index.ts` | Plugin and script HTTP server, routing, auth |
| `plugin-runner/src/scripts.ts` | Standalone scripts: name validation, per-script Unix users, layout, sandboxed runs and endpoints |
| `plugin-runner/src/mcp-client.ts` | MCP client: spec validation, connections, cached tool list, call translation |
| `coder/server.py` | Coder HTTP server, `claude -p` subprocess management |
| `signal-bridge/bridge.py` | Signal bridge: signal-cli event handling, `/send`, `/typing`, `/challenge` |

---

## Coder subsystem

The `coder` container wraps the `claude` headless CLI binary. It:
1. Receives `POST /code { taskId, plugin, message }`.
2. Reads and validates the `[coder]` section of `config.toml`, once per task, so one task
   never mixes old and new settings.
3. Looks up the plugin directory's UID/GID from the filesystem.
4. Creates a matching Unix user in the coder container.
5. Copies `.credentials.json` into the plugin directory (owned by the plugin user).
6. Runs `claude -p <message> --output-format json --dangerously-skip-permissions` as
   the plugin user with `HOME` set to the plugin directory.
7. Copies refreshed credentials back and cleans up.
8. Posts the result to `app:3000/chat` with `source: "coder"`.

Both credential copies open `.claude` and `.credentials.json` relative to the plugin directory's file descriptor with `O_NOFOLLOW`, because the plugin user owns that directory and could otherwise swap in a symlink, and a plugin's `.credentials.json` is only copied back when it is a regular file with a single link, under 1 MB and valid JSON.

Authentication is selected from the `[coder]` section only. With no `[coder].apiKey`/`[coder].baseUrl` the coder uses the subscription OAuth credentials described above. When both are set, it passes them to `claude` as `ANTHROPIC_API_KEY`/`ANTHROPIC_BASE_URL` and skips the credentials copy. Setting only one of the two is invalid, and the top-level `apiKey`/`baseUrl` never affect the coder. When `[coder].oauthToken` is set (a long-lived token from `claude setup-token`), it passes it as `CLAUDE_CODE_OAUTH_TOKEN` and also skips the credentials copy. Setting both `oauthToken` and `apiKey`/`baseUrl` is invalid.

The server reads only the password at startup, and a missing one stops it. An invalid `[coder]` section does not: each task fails, and the reason, which never contains a config value, is posted back to the app.

A background thread runs `claude update` as the coder user (uid/gid 9999) at startup
and every 24 hours, keeping the CLI current; the native installer swaps versions
atomically, so in-flight tasks are unaffected.

The LLM process cannot read `config.toml` because the file is mounted under `/root`, which
only root can enter. The server reads it as root and runs `claude` as the plugin user.
