# Stavrobot

![](misc/stavrobot.jpg)

Stavrobot is a personal AI assistant built with the principle of "all the access an AI assistant needs, and no more".

It has all the nice features of an AI assistant, but focuses on sandboxing, isolation, and minimal permissions. It's lightweight and is deployed with only a `docker compose up`.

## Features

- **Secure by default.** Everything runs in containers, and your host OS is completely invisible to the AI. Any code the AI writes or installs runs in containers separate from the app, with no connection to the database. The AI has no tool that can read the app's config or your API keys, its messaging tools refuse anyone you haven't allowlisted, and plugin tools can require your approval before they run.
- **Light.** Doesn't run one container per component. Plugins all run in a single container, separated by Unix permissions.
- **Use any model you want.** Local, OpenRouter, Anthropic/OpenAI. Whatever [Pi](https://pi.dev) supports, the bot can use.
- **Signal/Telegram/WhatsApp/Email integration.** Two-way messaging, with formatting, attachments, etc.
- **Bot-to-bot messaging.** Two Stavrobot instances can exchange text messages over HTTPS, so your bot can talk to someone else's bot on your behalf.
- **OpenAI-compatible API.** Any Chat Completions client, such as the Even Realities glasses, can talk to the bot.
- **Three-tier knowledge.** Remembers everything without blowing out its context.  Intelligently and transparently retrieves data from its memory.
- **Low token usage.** Various optimizations have been made to be light on token usage. It even uses [TOON](https://github.com/toon-format/toon) internally.
- **Plugins.** Install plugins and extend Stavrobot's capabilities by just giving it a git repo URL. Plugins are isolated from each other — each runs as a dedicated system user with no access to other plugins' files or configuration.
- **Subagents.** The main agent can create subagents with their own conversation context, system prompt, and restricted tool access. Useful for talking to outside people to complete tasks or arrange things, while having a buffer between the outside person and the main agent.
- **Self-programming.** The agent can program and extend itself.
- **Sandboxed Python execution.** Arbitrary Python with pip dependencies via `uv`, isolated from the host environment.
- **Scheduling.** The agent can schedule its own recurring or one-shot tasks.
- **Scripts.** The agent can write small standalone scripts (for example checks using `uv`) that run on a schedule without waking the model unless they print something or fail. Scripts have a persistent data directory and run with a timeout (30 seconds by default, up to 5 minutes).
- **Permanent file storage.** Files that arrive by upload or that the agent produces are temporary and deleted after 3 days. The agent can save the ones worth keeping in a permanent file store (`./data/app/files` on the host) with a description, and find, send or delete them later. The daily `pg-backup` job only dumps the database, not this directory, so back up `./data/app/files` yourself.

## Quickstart

**AI-assisted install:** Tell your coding AI (Claude Code, Cursor, Windsurf, etc.) to fetch and follow `https://stavrobot.stavros.io/INSTALL.md` — it will walk you through the whole setup interactively.

**Manual install:**

1. Message [@BotFather](https://t.me/BotFather) on Telegram to create a bot and copy the token. Message [@userinfobot](https://t.me/userinfobot) to get your Telegram user ID (this is used as the chat ID).
2. Copy `env.example` to `.env` and **change `POSTGRES_PASSWORD`** to something secure and `TZ` to your timezone.
3. Copy `config.example.toml` to `data/main/config.toml` and fill in the required fields: `apiKey`, `password`, `publicHostname`, `[owner].name`, `[owner].telegram` (your chat ID), and `[telegram].botToken`. Everything else in the file is optional.

4. `docker compose up --build`

That's it. Message your bot on Telegram and it will respond. See the detailed setup sections below for Signal, WhatsApp, email, and other options.

## Setup

### Config

1. Copy `config.example.toml` to `data/main/config.toml`.
2. Fill in API keys and settings. The example file has comments explaining each section.
3. At minimum, set `authFile` (or `apiKey`) and `publicHostname`. Everything else is optional.
4. Copy `env.example` to `.env` and set your timezone (`TZ`). Postgres credentials and other environment settings can also be overridden there. **Always set `POSTGRES_PASSWORD` to something secure** — the default is a weak placeholder and should not be used in production.

Prompt cache retention is set with the top-level `cacheRetention` key: `"short"` (the default) or `"long"`. On Anthropic, short is a 5-minute cache and long is a 1-hour cache. The long cache costs more to write (2x base input, versus 1.25x for short) but reads cost 0.1x either way. It pays off when gaps between messages are often 5 to 60 minutes, and costs more when they are mostly over an hour. Each model response logs a `Model usage` line with `cacheRead` and `cacheWrite`, so you can compare the two settings. The key also applies to other providers where pi-ai supports it (for example, `long` is 1h on Bedrock and 24h on OpenAI), with their own durations and prices.

### Config editor

After the app starts, open `/settings/config` to change the settings in `config.toml` in the
browser. It is a form with one field per setting. Only the settings you change are written,
so your comments and any settings the form does not know stay as they are. Optional
sections (Signal, Telegram, WhatsApp, email, coder, embeddings and the OpenAI-compatible API)
have an on/off switch. Switching a section off deletes it from the file, with its values
and nearby comments. Emptying an optional setting removes its line, and comments directly
above that line can be removed with it.

"Edit as text" leads to `/settings/config/text`, which edits the raw file. Both pages are
protected by HTTP Basic Auth and give access to every secret in the configuration.

A save from either page is refused if the result is not a valid configuration, or if the
`[coder]` section has no `model`, sets only one of `apiKey`/`baseUrl`, or sets `oauthToken`
together with them. A valid save creates a single `<CONFIG_PATH>.bak` backup, saves the new
content, and restarts the app; this interrupts any in-progress agent turn.

The form is driven by the field list in `src/config-fields.ts`. A new setting needs an
entry there as well as in `config.example.toml`; a test fails while one is missing.

`plugin-runner`, `signal-bridge`, and `python-runner` read `config.toml` only when they
start. Changes that affect them require manually restarting those containers. The `coder`
reads the `[coder]` section at the start of each coding task, so a saved change applies to
the next task. It reads the password only when it starts, so a password change requires
manually restarting every one of these containers, the `coder` included.

### Custom and OpenAI-compatible endpoints

Stavrobot can be pointed at any OpenAI-compatible endpoint (Ollama, LiteLLM, vLLM, etc.) or a custom Anthropic-compatible proxy by setting `baseUrl` in `config.toml`. See `config.example.toml` for the required fields and example configurations. Set `reasoning = true` only for models that support thinking, since it is what makes `thinkingLevel` apply on a custom endpoint.

### Authentication

The app supports two authentication modes: API key or OAuth.

- **API key:** Set `apiKey` in `config.toml`. No login or logout needed.
- **OAuth:** Set `authFile` in `config.toml` (a path where credentials will be stored). The login page works with any OAuth provider supported by Pi.
  - **Login:** Visit `<your-hostname>/login` in a browser. Follow the prompts on the page, and credentials are saved to the auth file. Stavrobot picks the provider's headless login method, so you never get redirected to an unreachable `localhost` callback. With Anthropic, after you select Authorize, Anthropic shows a code, which you copy and paste into the Stavrobot login page. Providers with a device-code flow show the code on the Stavrobot page instead, and you type it on the provider's site. If auth expires while the bot is running, it sends a message with the login URL to you via your messaging platform.
  - **Logout:** Delete the file at the `authFile` path. The bot will detect missing credentials on the next message and prompt you to log in again.

### Claude Code setup

The `coder` container is optional (needed only for the self-programming feature). By default it uses Claude Code with subscription auth (OAuth), separate from the main app's API key. To use an Anthropic-compatible API endpoint instead, set both `[coder].apiKey` and `[coder].baseUrl` in `config.toml`; Claude Code then uses them as `ANTHROPIC_API_KEY` and `ANTHROPIC_BASE_URL`. The top-level `apiKey`/`baseUrl` only configure the main app's model and never affect the coder. Setting only one of the two `[coder]` keys makes every coding task fail with a message that says so.

The interactive OAuth login below expires after a while, and every coding task then fails until you log in again. To avoid that, run `claude setup-token` (in the coder container or on any machine with Claude Code) and set the printed token as `[coder].oauthToken`. Claude Code then uses it as `CLAUDE_CODE_OAUTH_TOKEN`, and you can skip steps 3 and 4. `oauthToken` can't be combined with `[coder].apiKey`/`[coder].baseUrl`.

Docker Compose profiles are comma-separated, so you can combine them (e.g. `COMPOSE_PROFILES=signal,coder`).

1. Set `COMPOSE_PROFILES` in your `.env` file to include `coder` (e.g. `COMPOSE_PROFILES=coder`, or `COMPOSE_PROFILES=signal,coder` if you are also using Signal).
2. Start the containers: `docker compose --profile coder up --build`
3. Log in (skip this and the next step if you set `[coder].oauthToken` or `[coder].apiKey`/`[coder].baseUrl`): `docker compose exec -u coder coder claude` (it will prompt you to log in if you haven't).
4. Follow the browser-based OAuth flow.
5. Set `[coder].model` in your config to a Claude Code model alias (`sonnet`, `opus`, or `haiku`).

### Signal setup

Signal requires a **separate phone number** — not your personal one. A prepaid SIM or VoIP number works.

1. Uncomment `COMPOSE_PROFILES=signal` in your `.env` file to enable the signal-bridge container.
2. Build the containers: `docker compose --profile signal build`
3. Register Signal on the container (pick one):
   - **Link to an existing Signal account:** `docker compose --profile signal run --rm --entrypoint bash signal-bridge -c 'signal-cli link -n "Stavrobot" | tee >(xargs -L 1 qrencode -t utf8)'` — scan the QR code with your phone (Signal > Settings > Linked devices).
   - **Register a new number:** `docker compose --profile signal run --rm --entrypoint bash signal-bridge -c 'signal-cli -u +YOUR_NUMBER register'`, then verify with `docker compose --profile signal run --rm --entrypoint bash signal-bridge -c 'signal-cli -u +YOUR_NUMBER verify CODE'`.
4. Set `[signal].account` in your config.
5. Start the containers: `docker compose up --build`
6. After first startup, add allowed numbers via the `/settings` web UI.
7. **Important:** signal-cli does not resolve phone numbers for contacts it hasn't messaged yet. The bot must send the first message to each contact by phone number before it can receive and identify incoming messages from them. To trigger this for the owner, run:
   ```
   docker compose exec app node -e "fetch('http://localhost:3001/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:'Send the message \"Hello from Stavrobot\" to my Signal number.'})}).then(r=>r.text()).then(console.log)"
   ```
8. See the [signal-cli quickstart](https://github.com/AsamK/signal-cli/wiki/Quickstart) for details.

### Telegram setup

1. Message @BotFather on Telegram, create a new bot, and copy the token.
2. Message @userinfobot on Telegram to get your user ID (this is used as the chat ID).
3. Set `[telegram].botToken` in your config.
3. Set the chat ID (*not your mobile phone number*) in `[owner].telegram` in your config.
4. After first startup, add allowed chat IDs via the `/settings` web UI.
5. Stavrobot long-polls Telegram for updates automatically when the app starts.

### WhatsApp setup

WhatsApp requires a **separate phone number**, as otherwise you'd be messaging yourself, which doesn't really work.

WhatsApp uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial WhatsApp Web library that links as a companion device (like WhatsApp Web). No separate phone number is needed — it links to your existing WhatsApp account.

**Risk:** Baileys uses an unofficial API. WhatsApp may ban accounts that use it. Use at your own risk.

1. Add a `[whatsapp]` section to your `config.toml` (see `config.example.toml` for the format).
2. Start the containers: `docker compose up --build`
3. Open `/settings/whatsapp` (also linked from the Settings screen) to see the QR code.
   It also appears in the app logs (`docker compose logs -f app`).
4. Open WhatsApp on your phone, go to **Linked devices**, and scan the QR code.
5. The session persists across restarts in `./data/whatsapp` (the default location). If WhatsApp logs the
   device out, delete the files in that directory and restart the app to link again.
6. Add allowed phone numbers via the `/settings` web UI.

### Email setup

Email uses a Cloudflare Email Worker for inbound delivery and SMTP for outbound. See
`config.example.toml` for the complete worker code and detailed setup instructions.

1. Add an `[email]` section to your `config.toml` with SMTP credentials and a random `webhookSecret`.
2. Deploy the Cloudflare Email Worker (code in `config.example.toml`) and set the `WEBHOOK_URL` and `WEBHOOK_SECRET` environment variables on the worker.
3. In Cloudflare Email Routing, add a rule to forward inbound mail to the worker.
4. Add allowed sender addresses via the `/settings` web UI.

### OpenAI-compatible API

Apps that speak the OpenAI Chat Completions API can talk to Stavrobot. All they
need is a base URL, an API key, and a model name. The first such client is the
Even Realities G2 glasses, through the custom agent in the Even App.

1. Add an `[openaiApi.tokens]` table to `config.toml` that maps each device name
   to its own random token (see `config.example.toml`) and restart the app.
2. In the client, set the base URL to `<publicHostname>/v1`, the API key to that
   device's token, and the model to any name.

The bot keeps its own conversation history, so only the last `user` message in
each request reaches it, unless the request is returning the results of a tool
call from an earlier response. A request lasts for the bot's whole turn, which
can take a while when it uses tools, so allow long timeouts in any reverse proxy
in front of the app, with or without `"stream": true`. For streaming, the proxy
must also forward chunks without buffering them. Nginx does this because the
response sends `X-Accel-Buffering: no`; other proxies may need configuration.
The keep-alive comments of a stream only help against idle timeouts, not limits
on the total length of a request. See
[OpenAI-compatible API](#openai-compatible-api-1) for the details.

Each device's token gives full access to the main agent and all of its tools, and
it is sent on every request. Use an HTTPS URL for the base URL, or a private
network such as Tailscale, and never a plain `http://` address over the internet.

### Running

```bash
docker compose up --build
```

The API is available at `http://localhost:10567/chat`. See [HTTP API](#http-api) for the
full list of endpoints.

**Note:** By default, Docker Compose publishes the app on `localhost:10567` only, so it is not reachable from other machines. To make it accessible externally, set up a reverse proxy (e.g. Nginx, Caddy) pointing to `localhost:10567`. This is required for Signal webhooks and for the `publicHostname` setting, which is used for links the bot sends (login, pages). Telegram needs no publicly reachable endpoint or webhook because the app long-polls it.

To expose the app directly instead, set `STAVROBOT_BIND_ADDRESS` in `.env` to `0.0.0.0` or a LAN IP. The app then listens on port 10567 of that address. This is not recommended outside a trusted network: traffic sent directly to this port is unencrypted HTTP, and the only protection is HTTP Basic authentication, which sends the password in a form anyone on the network path can read.

### Without Docker

Requires Node.js >= 26 and a running PostgreSQL instance.

```bash
npm install && npm run build && npm start
```

Note: Python execution and Signal integration only work inside the Docker containers.

## HTTP API

Every endpoint requires HTTP Basic authentication with the `password` from `config.toml`
(the username is ignored), except the ones marked **public** below. Error responses are
JSON objects of the form `{"error": "..."}`.

### `POST /chat`

Sends a message to the agent and returns its reply. This is the main entry point: the web
UI, the Signal bridge, the plugin runner, the coder, and the cron scheduler all use it.

Messages are processed one at a time through a single queue. By default, the request
blocks until the agent has finished its turn, which can take a while if the agent uses
tools. Set `"async": true` to acknowledge after the message is submitted through
`enqueueMessage` without waiting for the turn to finish.

Some HTTP clients drop a request after 10 seconds without data, so while a synchronous
request waits, the server sends one space every 5 seconds, followed by the JSON reply.
JSON parsers ignore leading whitespace. The first space commits the status to `200`, so a
failure after it arrives as `200` with an `{"error":"..."}` body. Check the body, not
only the status. If the connection closes before the JSON is complete, the outcome is
unknown: the turn can still finish, so sending the message again can repeat it.

Request body is a JSON object (maximum 25 MB) with these fields. At least one of
`message`, `files`, or `attachments` is required.

| Field | Type | Description |
| --- | --- | --- |
| `message` | string | The text to send to the agent. |
| `async` | boolean | Optional. Set to the literal `true` to receive `202` with `{"accepted":true}` after submission instead of waiting for the reply. Omit it or set it to `false` to wait normally. Other values are rejected. |
| `source` | string | The channel the message came from. Controls routing (see below) and is shown to the agent alongside the message. Omit it for direct calls; the agent then sees `cli`. |
| `sender` | string | Who sent the message within that channel: an E.164 phone number for `signal` and `whatsapp`, a chat ID for `telegram`, an email address for `email`, a host name for `bot`. For a group chat this is the group ID. Shown to the agent. |
| `participant` | object | Optional. `{ "id": "...", "name": "..." }` for the individual who sent a group message. Added to the agent's view as a `Participant` line and marked `[owner]` when `id` matches one of your identities. Ignored if malformed. |
| `senderLabel` | string | Optional. A human-readable platform label for the sender (e.g. a group name). Used to annotate dropped senders in the "Recently rejected" list on `/settings`. |
| `files` | array | Files sent inline. Each entry is `{ "data": "<base64>", "filename": "...", "mimeType": "..." }`. Files larger than 10 MB after decoding are skipped with a warning in the logs. Use this from outside the app container. |
| `attachments` | array | Files already present in the app container's temporary upload directory. Each entry is `{ "storedPath", "originalFilename", "mimeType", "size" }`. Paths outside the upload directory are rejected. This is for internal callers only; external callers should use `files`. |

Routing by `source`:

- Absent, or one of `cli`, `cron`, `coder`, `upload`, or `plugin:<name>`: goes to the
  main agent as a message from you. Separately, the scheduler enqueues fired cron entries
  directly to the entry's current owner agent.
- `signal`, `telegram`, `whatsapp`, `email`, `bot`: `sender` is required. If it matches one of
  your identities in `[owner]`, the message goes to the main agent. Otherwise the sender
  must be in the allowlist and be assigned to an agent as an interlocutor; if not, the
  message is dropped. A `bot` sender is the host name of the other Stavrobot, and `[owner]`
  never holds an identity for it, so it is always an interlocutor.
- Anything else: goes to the main agent with the source name shown to the agent. No
  allowlist check.

Two special cases:

- If the message is exactly `/stop` and it is yours, the running agent turn is aborted.
  Nothing is queued. A synchronous request receives `Aborted.`. A `/stop` is yours when
  the call has no `source`, when `sender` matches one of your identities in `[owner]`, or
  when the `participant` of a group message does. A `/stop` from anyone else, or with any
  other `source`, is treated as ordinary text.
- If the agent is busy with one of your messages and another message from you arrives, the
  new message is injected into the running turn instead of being queued. A synchronous
  steering request receives `Message received, steering the current request.` The agent's
  reply becomes part of the running turn and is returned only when the HTTP request that
  started that turn is synchronous.

Response: with `async` omitted or set to `false`, `200` with
`{"response": "<agent reply>"}`, or with `{"error": "..."}` for a failure after the first
keepalive space. With `async: true`, the response is `202` with
`{"accepted":true}`; it follows the same enqueue path, preserving routing, the
owner-only `/stop` command, and owner steering behavior, but no agent reply is returned
to that request. For synchronous calls, a dropped message (unknown sender on a gated
channel) also returns `200`, with an empty `response` string.

The acknowledgement confirms submission to the in-memory queue, not eventual completion.
Queued work is lost if the app restarts before processing it, and any later enqueue
rejection is logged because the HTTP response has already been sent.

Errors: `400` for invalid JSON, a body with none of the required fields, or a present
non-boolean `async` field; `401` for a missing or wrong password, `413` if the body
exceeds 25 MB, `500` for anything else that fails before the first keepalive space.

Examples:

```bash
curl -u :yourpassword -H 'Content-Type: application/json' \
  -d '{"message": "What is on my calendar today?"}' \
  http://localhost:10567/chat

curl -u :yourpassword -H 'Content-Type: application/json' \
  -d '{"message": "Process this in the background.", "async": true}' \
  http://localhost:10567/chat

curl -u :yourpassword -H 'Content-Type: application/json' \
  -d "{\"message\": \"Summarize this.\", \"files\": [{\"data\": \"$(base64 -w0 notes.txt)\", \"filename\": \"notes.txt\", \"mimeType\": \"text/plain\"}]}" \
  http://localhost:10567/chat
```

### `POST /api/upload`

Uploads a single file and hands it to the agent as a message with no text and
`source: upload`. Returns immediately; the agent processes the file in the background.

Body is `multipart/form-data` with a `file` part (maximum 10 MB) and an optional
`filename` text field that overrides the original filename.

Response: `200` with `{"message": "File uploaded successfully", "filename": "<stored name>"}`.
Errors: `400` if the `file` part is missing, `413` if the file exceeds 10 MB.

### OpenAI-compatible API

These two routes are **public** and are authenticated with
`Authorization: Bearer <token>`, where the token is one of the values in the
`[openaiApi.tokens]` table, instead of Basic auth. A missing or wrong token
returns `401`. When the `[openaiApi]` section is absent from `config.toml`, both
routes return `404`.

- `GET /v1/models` returns
  `{"object":"list","data":[{"id":"stavrobot","object":"model"}]}`.
- `POST /v1/chat/completions` takes a Chat Completions request body (maximum
  10 MiB) and returns a `chat.completion` response. The `model` of the response
  is the `model` from the request, or `stavrobot` when omitted.

With `"stream": true`, the response is a `text/event-stream` of
`chat.completion.chunk` events that ends with `data: [DONE]`:

- All of the bot's text is sent as it is written, including text before tool
  calls. Separate messages are divided by a blank line.
- Client tool calls arrive together in one chunk near the end.
- An SSE comment is sent every 15 seconds to keep the connection open.
- If the turn fails and is retried, the partial text stays and the retry's full
  reply follows it.
- An unexpected server error after the stream has started is sent as a `data`
  event in the error shape below, without `[DONE]`.
- Disconnecting does not stop the bot's turn.
- `stream_options` is ignored, so no usage is reported.

A streaming request opts in to steering by sending the header
`X-Stavrobot-Steer: true` (case-insensitive; any other value, or the header
without `"stream": true`, returns `400`). While an opted-in request from one
device has an open stream and an active model run, a text-only opted-in request
from the same device with no tools is injected into that running turn instead of
waiting in the queue. The correction's stream waits until the bot actually
receives it, then ends with a final chunk containing `stavrobot: {"event":
"steered", "into": "<running stream id>"}` and `data: [DONE]`, with no content.
At the same time the running stream receives a marker chunk with `stavrobot:
{"event": "steering_applied", "request": "<correction stream id>"}` for each
delivered correction; the next reply content after a marker has no blank-line
separator. If a correction is not delivered before its turn ends, it is moved to
the front of the queue with its callbacks kept, so it runs as its own turn and
its reply streams to its own request. Steering only works between opted-in
requests from the same device; other requests and owner channel messages always
use the normal queue and owner steering rules. One known limitation: if the
running request's connection closes after a correction was accepted but before
delivery, the correction is still delivered and acknowledged.

For `POST /v1/chat/completions`, the `content` of the last message with role
`user` may be a string or an array of content parts. Its text parts are joined
with newlines and sent to the main agent as source `openai-api` with the name of
the token's device as the sender, so the agent sees `Sender: <device name>`.
Image parts must be `image_url` parts with a base64 `data:` URL for a JPEG, PNG,
GIF, or WebP image; remote URLs and other image types are refused. Audio parts
must be `input_audio` parts with a base64 `data` field and a `format` of `wav` or
`mp3`; the agent receives the audio as an attachment and transcribes it with its
own tools. Earlier messages in the request are ignored because the bot keeps its
own history. The agent's reply becomes `choices[0].message.content`.

The request may also contain a `tools` array of functions. The bot can call
those tools, and when it does the response has a `tool_calls` array with
`finish_reason: "tool_calls"`; the client runs them and sends the results back
in its next request, as the OpenAI Chat Completions API specifies. On that next
request, the `role: "tool"` messages after the last assistant message, plus any
user message after them, are sent to the bot as a new message. Tool names are
prefixed with `client_` on the server, so they cannot collide with the bot's own
tools. A name that would be invalid for the model provider after prefixing gets
a `400`.

Some behaviour is deliberately non-standard:

- `tool_choice` and `parallel_tool_calls` are ignored. A batch of tool calls
  ends the bot's turn only when every tool in it is a client tool. A batch that
  mixes client and server tools continues the turn, and the client calls in it
  are still returned.
- Only base64 `data:` image URLs are accepted, not remote URLs. Audio must be
  base64 `input_audio` data in `wav` or `mp3` format.
- The server keeps its own conversation history, so it does not replay the
  client's system prompt or earlier messages.

Errors on this route use the OpenAI error shape,
`{"error": {"message": "...", "type": "invalid_request_error"}}`: `400` for
invalid JSON, a request whose last user message has no text, image, or audio, an
invalid client tool name, or a bad steering header; `413` above 10 MiB.

### Email webhook

This route accepts inbound email.

- `POST /email/webhook` (**public**). Called by the Cloudflare Email Worker. Authenticated
  by `Authorization: Bearer <webhookSecret>` from the `[email]` config section. Body is
  JSON `{ "from", "to", "raw" }` where `raw` is the full RFC 822 message. Responds
  `200 {"ok": true}` immediately and processes the email in the background. Returns `404`
  if email is not configured.

### Bot messages

These two routes are **public** and carry messages between two Stavrobot instances. The
other instance is called the peer. `POST /bot/message` answers `404` unless
`publicHostname` is an `https` URL. See [Talking to other bots](#talking-to-other-bots) for the setup, and
`ARCHITECTURE.md` for the full protocol.

- `POST /bot/message` (**public**). A peer sends `{"from": "<its host name>", "to":
  "<your host name>", "token": "<random string>", "message": "<text>"}`. Your bot checks
  that `from` is in the `bot` allowlist, then proves that the sender really runs at that
  host by calling it back at `POST /bot/verify`. On success it answers
  `202 {"accepted": true}` and queues the text for the agent. The reply is never sent back
  to the peer; the agent answers with its own message if one is needed.
- `POST /bot/verify` (**public**). Called by a peer that received a message from your bot,
  with `{"token": "<token from that message>", "to": "<host name it was sent to>", "digest":
  "<sha256 of the message>"}`. Answers `200 {"valid": true}` only for a token your bot
  sent moments ago, for that `to` and that text. Anything else is `404`.

### Pages

Pages are files the agent publishes through its `manage_pages` tool. Each page is
private, protected, or public.

- **Private** (the default): the page, its queries, and its mutations require the main
  password. This is the old private behavior.
- **Protected**: only a token belonging to that page works, for the page, its queries,
  and its mutations. Clients send it as HTTP Basic auth with any username and the token
  as the password. The main password is refused (so a protected page is not mistaken for
  a private one), and Bearer auth is not accepted. A 401 uses a Basic realm specific to
  the page, so a browser does not mix the token with the main password. A token never
  works on another page or any other route. Protected requests skip the cross-site
  `Origin` check, since an external client may send `Origin: file://`; for their
  mutations the JSON content-type requirement is then the only CSRF protection.
- **Public**: the page and its queries are open to anyone; mutations still require the
  main password.

Only the latest version row counts for access. Tokens are created and deleted through
the `manage_pages` tool: the server generates a token with `short-uuid`, returns it once,
and stores only its sha256 hash. Creating a token requires an existing protected page;
changing a page to private or public, or deleting it, removes all its tokens. Each token
change inserts a new page version row copying the latest row, so a concurrent edit fails
on the `(path, version)` unique constraint rather than restoring a stale token map.
Restoring an old version brings back its content, MIME type, queries, mutations, and
headers but keeps the page's current visibility and tokens; restoring a deleted page
leaves it private with no tokens. Any row with empty content is a tombstone and is
written as private with no tokens.

- `GET /pages/<path>` (**public route, per-page auth**). Serves the latest version of the
  page with its stored MIME type. Access follows the rules above. Deleted or unknown
  pages return `404`. A page may define its own response headers (for example a
  page-specific `Content-Security-Policy`); these are sent with the page itself and
  replace the app-wide header of the same name, and a page `Content-Security-Policy`
  replaces the app-wide policy rather than extending it.
- `GET /api/pages/<path>/queries/<name>` (**public route, per-page auth**). Runs a named
  read-only SQL query stored with the page and returns the rows as a JSON array. Query
  placeholders of the form `$param:foo` are filled from the `?foo=` query string; a
  missing parameter returns `400`. Auth follows the page's visibility.
- `POST /api/pages/<path>/mutations/<name>` (**requires auth**). Runs a named SQL
  mutation stored with the page, with any verb and a single statement per name, and
  returns `{ "rowCount", "rows" }`. The body must be a JSON object whose top-level keys
  supply the `$param:foo` placeholders; a missing key returns `400`, and a non-JSON
  content type returns `415` (CSRF protection). Public and private mutations require the
  main password; protected mutations require one of the page's tokens. Unlike queries,
  mutations are not run in a read-only transaction.

### Stored files

Files the agent has saved in its permanent file store are served so that pages can embed them.

- `GET /files/<id>` (**always requires auth**). Streams the stored file with its MIME type.
  There is no public or token access, so a stored file does not load for a visitor of a
  public page or for an external client using a page token.
- Every response from this route is sent with `Content-Security-Policy: sandbox` in place
  of the policy the rest of the web UI uses. Stored files come from anyone who sends the
  bot a file, so an HTML or SVG file opened directly must not be able to run a script.

### Database explorer

- `GET /api/explorer/tables`: JSON list of tables.
- `GET /api/explorer/tables/<table>`: JSON schema of one table, one entry per column with
  `name`, `type`, `nullable`, and `primaryKey`. `404` if it does not exist.
- `GET /api/explorer/tables/<table>/rows`: JSON rows. Query parameters: `limit` (1 to
  100, default 50), `offset` (default 0), `orderBy` (column name), `orderDirection`
  (`asc` or `desc`, default `asc`).

### Plugin management

These proxy to the plugin runner. Bodies are JSON.

- `GET /api/settings/plugins/list`: all installed plugins.
- `GET /api/settings/plugins/<name>/detail`: one plugin's manifest.
- Both `GET` endpoints include `repository` for a plugin installed from git: the URL
  it was installed from, with any password, query string and fragment removed. `http`
  and `https` URLs also lose the user name, since tokens are often put there; other
  forms such as `git@github.com:user/repo.git` or `ssh://git@host/user/repo.git` keep
  the user name, because it is part of the address rather than a secret. The field is
  omitted for editable and MCP plugins, and when no origin could be recorded (for
  example because the checkout has no remote, or the origin could not be read safely).
- `GET /api/settings/plugins/<name>/config`: the plugin's configuration **without its
  secret values**. Returns `{ "schema", "set", "values" }`. `schema` maps each key to
  its description, whether it is required, and its resolved `type` (`secret`, `text`,
  `boolean`, `number`, or `select`; selects also include `options`). `set` maps each key
  to whether a value is stored. `values` contains saved values only for non-secret
  types; secret values are never sent to the browser.
- `POST /api/settings/plugins/install`: body `{ "url": "<git url>" }`. A private
  repository can be installed with a token in the URL (`https://user:token@host/repo`);
  the token is used for the clone and then dropped from the checkout, so it is not kept
  anywhere. **Updating** a plugin installed that way fails, because the update has no token
  to authenticate with; remove it and install it again to update.
- `POST /api/settings/plugins/add-mcp`: body `{ "name", "description", "server" }`; adds an
  MCP server as a plugin. `server` is the spec object described below.
- `POST /api/settings/plugins/update`: body `{ "name": "<plugin>" }`. Skips the init
  script and the instructions relay when a git-installed plugin is already at its latest
  commit; otherwise it applies the update and reruns the init script.
- `POST /api/settings/plugins/remove`: body `{ "name": "<plugin>" }`.
- `POST /api/settings/plugins/configure`: body `{ "name": "<plugin>", "config": { ... } }`.
  Replaces the plugin's configuration.

### Allowlist

- `GET /api/settings/allowlist`: returns `{ "allowlist", "ownerIdentities" }`. The
  allowlist has `signal`, `whatsapp`, `email` (arrays of strings), `telegram` (array of
  integers), `bot` (array of strings: the host names of other Stavrobot
  instances), and `notes` (object mapping an entry to a free-text label).
- `PUT /api/settings/allowlist`: body is the same `allowlist` shape. All five arrays are
  required; `notes` is optional. Phone numbers must be E.164, Telegram entries must be
  integers, and `"*"` in any list except `bot` allows everyone on that channel. A `bot`
  entry is a host name with an optional port (for example `bot.example.com` or
  `bot.example.com:8443`); it is matched exactly, so it must be written as a bare
  lower-case host name, without a scheme, a path, user info or `"*"`. Your own
  identities from `[owner]` are always added back if omitted. Returns the saved
  allowlist.

### Approvals

These require auth.

- `GET /api/approvals`: returns `{ "pending", "grants" }`. `pending` lists the calls
  that wait for your approval, each with `id`, `plugin`, `tool`, `parameters`,
  `agentName`, and `createdAt`. Each entry of `parameters` has `name`, `value` (the
  whole value, with zero-width and bidirectional characters written out) and
  `escaped` (the same value on one line, as the notification shows it). `grants` lists
  the approvals you have given, each with `id`, `plugin`, `tool`, `duration`, and
  `expiresAt` (null for `always`).
- `POST /api/approvals/request`: body `{ "secret": "<secret from the approval message>" }`.
  Returns the one waiting call that the secret belongs to, in the form of `pending`
  above, with its `id`. `404` if no waiting call has that secret, which is also the
  answer after the call was approved. The secret is the part of the approval link
  after `#`. It is sent only in this body, and never in a query string or a path.
- `POST /api/approvals/approve`: body
  `{ "secret": "<secret from the approval message>", "duration": "once" | "hour" | "day" | "always" }`.
  Approves the waiting call that the secret belongs to, for that duration. A request
  `id` is not accepted: the `pending` list is readable by any page on this origin,
  so only the secret proves that the request comes from the owner. `404` if no
  waiting call has that secret. No approval is given in that case.
- `POST /api/approvals/revoke`: body `{ "id": "<grant id>" }`. Takes back an
  approval. `404` if no approval has that ID. Revoking needs no secret, because it
  only takes an approval away.

### Login and Signal captcha

- `GET /login/events`: server-sent events stream that drives the OAuth login flow started
  from the `/login` page. Event types: `auth`, `device_code`, `prompt`, `progress`,
  `success`, `error_event`.
- `POST /login/respond`: body `{ "value": "<code>" }`, answers the pending `prompt` from
  the login flow. `409` if no prompt is pending.
- `POST /signal/captcha`: body `{ "captcha": "signalcaptcha://..." }`, forwarded to the
  Signal bridge when Signal registration requires a captcha.

### Configuration

- `GET /api/settings/config/form`: returns `{ values, sections }`, the known settings that
  are in `config.toml`, keyed by dotted path, and the optional sections that exist. The
  values include secrets.
- `PUT /api/settings/config/form`: body `{ changes, sections }`. `changes` maps a setting's
  dotted path to its new value, or `null` to remove it. `sections` maps an optional section
  to `true` (on) or `false` (delete it).
- `GET /api/settings/config`: returns `{ content }`, the raw file.
- `PUT /api/settings/config`: body `{ content }`, replaces the file.

Both `PUT` routes restart the app after a successful save.

### WhatsApp link status

- `GET /api/settings/whatsapp`: returns `{ status }` (`not_configured`, `connecting`,
  `waiting_for_scan`, `connected`, `logged_out` or `gave_up`), with the QR code as
  `qrSvg` while waiting for a scan.

### Scripts

- `POST /api/settings/scripts/run`: body `{ "name": "<script>" }`, requires
  `Content-Type: application/json`. Runs the script as the main agent with a 300-second
  timeout and returns its result as `{ "exitCode", "stdout", "stderr", "timedOut" }`,
  plus `error` and, when the runner refused the run, an optional `errorStatus`. A runner
  `400`, `404` or `409` is returned as that HTTP status; every other run error returns
  `200` with the error in the body. The output appears only in the response and is not
  sent to the agent.

### Web UI pages

`GET /` (chat), `/login`, `/explorer`, `/settings` (the Settings screen), `/settings/config`,
`/settings/config/text`,
`/settings/plugins`, `/settings/allowlist`, `/settings/agents`, `/settings/scripts`,
`/approvals` and `/settings/whatsapp` (both reached from the Settings screen), and
`/signal/captcha` serve the HTML pages. All but `/settings/agents` use the endpoints
above; `/settings/agents` is a read-only, server-rendered list of subagents with their
tools, plugins, contacts, scheduled jobs and instructions, and `/settings/scripts` is a
server-rendered list of scripts with their source, scheduled jobs, delegated subagents
and a Run button, and uses `POST /api/settings/scripts/run`. `/plugins` redirects to `/settings/plugins`. The web chat on the
overview page accepts file attachments (picked, pasted, or dropped onto the chat), with a
10 MB limit per file and an 18 MB limit per message.

All pages share a shell (`src/shell.ts`) and a single stylesheet, served at
`GET /assets/sb.css`, with self-hosted IBM Plex fonts under `GET /assets/fonts/`. Both
asset routes require authentication. The UI follows the OS light/dark preference.

## Knowledge system

Stavrobot has a three-tier knowledge system: **memories**, a **scratchpad**, and the
**database**. It will manage these fairly well on its own, but they're important for you
to know because you will want to help the bot use them properly.

**Memories** are always injected into the system prompt wholesale. You should be frugal
with these, as they get included in the context every time, and having many of them can
increase the context. An example of a good memory would be "the user prefers chatting in
an informal style.", something that the bot should know about every time, even if that
costs in additional context length.

**The scratchpad** is where the bot keeps less frequently-accessed knowledge, but
knowledge that pertains to a topic. Scratchpad entries have a title and a body, and the
title gets injected into the context automatically. Use this for important, but
less-frequently needed things, things that usually pertain to a specific topic.

For example, a good scratchpad entry would be "dietary preferences", with details about
what you like to eat, when, etc. The bot will see that there's a topic "dietary
preferences", but not load the actual text itself into the context automatically, only
accessing it on-demand.

When you're talking to the bot about food, it will know there's a "dietary preferences"
scratchpad entry it can look at, and usually do that on its own.

**The database** is the third tier, for structured or bulk data that doesn't belong in
memories or the scratchpad. The bot has full read/write access to PostgreSQL via
unrestricted SQL, so it can create tables, run queries, and store anything. Use this for
things like lists, logs, structured records, or any data that's better queried than read
as prose.

The bot will usually know well enough what to use when, but sometimes you will want to
tell it explicitly what information to put where.

## Talking to other people

Stavrobot can message people on your behalf over Signal, Telegram, WhatsApp, or email. Need to schedule a
dinner with a friend? Tell the bot to find a time that works for both of you, and it
will message them, negotiate a date, and put it on your calendar. Want to arrange an
appointment, coordinate a group outing, or ask someone a question while you're busy?
Just tell the bot what you need and who to talk to.

The bot spins up a dedicated subagent for each conversation, with its own instructions
and context, so it can handle back-and-forth with the other person without cluttering
your main chat. When the task is done, it disables the contact and reports back to you.

To keep things safe, messaging requires two things before the bot can talk to someone:

1. **You add them to the allowlist.** Go to `/settings` and add their phone number
   (Signal or WhatsApp) or chat ID (Telegram). This is a one-time step per person. The
   bot cannot modify this list or message anyone not on it, no matter what.
2. **The bot creates a contact record.** When you ask the bot to message someone on the
   allowlist, it creates a contact record and spins up a dedicated subagent for the
   conversation. When the task is done, it disables the contact, which blocks messaging
   in both directions until you ask the bot to re-enable it.

A typical flow: you add your friend's phone number to the allowlist via `/settings` once,
then tell the bot "find a time for dinner with Alex next week". The bot creates a contact
record for Alex, spins up a subagent, messages Alex on Signal, goes back and forth to
find a date, and reports the result to you.

## Talking to other bots

Two Stavrobot instances can talk to each other directly. Each owner tells their own bot what
the other one is for, and the two agents then exchange text messages over HTTPS. As with
people, your bot puts a subagent on the conversation, so the other bot does not talk to
your main agent. A peer reaches the main agent only if you explicitly ask for its contact
to be assigned there.

To set it up:

1. **Meet the requirements.** `publicHostname` must be an `https` URL on both bots, and
   each bot must be reachable from the other at that host name. Without this, the bot
   refuses to send and the other side cannot deliver.
2. **Add the other host name on both sides.** Each owner opens `/settings/allowlist`, picks
   **Bot**, and adds the host name of the other bot (for example `bot.example.com`). The bot
   cannot message a host that is not on this list.
3. **Tell your bot what the peer is for.** For example: "Talk to Alice's bot at
   `bot.example.com` and agree on a time for our meeting." Your bot creates a contact for that
   host, assigns a subagent to it, and sends the first message. The owner of the other bot
   does the same on their side.

If the other side has no contact for your bot yet, the send fails with a clear error and
nothing is delivered. Ask the other owner to tell their bot about yours, then try again.
Your bot also cannot answer until it has a contact for the peer, so step 3 is needed on
both sides before a conversation can start.

Limits:

- Text only. No files or attachments.
- At most 30 messages per hour from one bot to the other.
- No retries. If a message is refused or the other bot cannot be reached, the agent sees
  the error and decides what to do next.
- No delivery confirmation. A successful send means that the other bot accepted the
  message for processing, not that its agent read it or acted on it.

## Group chats

The bot can take part in groups on Telegram and Signal. A group is treated as a single
interlocutor whose identity is the group's channel ID, and every message is labelled with
a `Participant` line so the agent knows which member sent it.

To set up a group:

1. Send a message in the group so the bot receives it and records the sender.
2. Open `/settings` and look at the "Recently rejected" section at the bottom of the
   allowlist page. It shows the sender (the group ID) with an Add button.
3. Add the group ID to the allowlist, then ask the bot to create an interlocutor and a
   subagent for the group, exactly as you would for an individual.

The group ID is Telegram's negative chat ID or Signal's opaque group ID.

A group interlocutor can be marked mentions only, in which case the bot only acts on
messages that mention it or reply to one of its messages; everything else is dropped
silently. This only works on Signal and Telegram, and it applies to your own messages in
the group too, except `/stop`, which always works when you send it. It is a cost-saving
feature rather than a security boundary.

Telegram groups need extra setup: a bot only receives every message if its privacy mode
is disabled (talk to @BotFather and turn off Group Privacy) or if the bot is an
administrator of the group. Otherwise it only sees commands and replies addressed to it.

On Signal, a person may be identified by a phone number or a UUID. When phone number
privacy is enabled, Signal reports senders by UUID instead of phone number, so add the
UUID to the Signal allowlist (and, for your own account, use the UUID for `[owner].signal`
in `config.toml`). One interlocutor can hold both a phone number and a UUID.

## Skills

Skills are plain-text instruction files that teach the bot new capabilities — things like
creating tables, storing knowledge, making pages, or following specific workflows. They
are not code; they are natural-language instructions the bot reads and follows.

To install the skill system, tell the bot to fetch
`https://stavrobot.stavros.io/skills/bootstrap.md` and follow its instructions.

A full list of available skills is at
`https://stavrobot.stavros.io/skills/index.md`. To install a skill, just tell the bot to
fetch and install it from that URL. The bot will show you what the skill does and ask for
confirmation before proceeding.

Skill files live on the `pages` branch of this repo (served via Cloudflare Pages). To
contribute a skill, add a markdown file to `skills/` on that branch. Each skill file has
YAML front matter with `title`, `description`, `version`, and an optional `author`,
followed by the plain-language instructions in the body. See
[SKILL-AUTHORING.md](misc/SKILL-AUTHORING.md) for the full authoring guide. Submit a PR
against the `pages` branch.

## Scripts

The bot can write standalone scripts and run them on a schedule. A script is one
executable file, for example a Python script run with `uv` that declares its
dependencies in the file header. Each script runs as its own Unix user with a persistent
data directory for state, and runs are limited by a timeout (30 seconds by default, up
to 5 minutes).

A scheduled script that exits successfully with empty stdout is silent. If it prints
output, that output is delivered to the agent as a message; a non-zero exit or timeout
is reported as a failure, with stderr and stdout included. You can also ask the bot to
run a script immediately, or to edit, list and delete scripts. Run a script manually
before scheduling it and check its output and side effects. Scripts can change data and
call tools, and those effects happen immediately.

The Settings > Scripts page lists every script with its full source, its scheduled jobs,
and the subagents granted it. It can run a script immediately after a confirmation; the
output is shown on the page only and is not sent to the agent. Runs use the main agent's
identity and the 300-second maximum timeout.

A script can also call plugin tools through the app, with the same permissions and
approval checks as the agent whose run it belongs to. Each run gets a token that works
only for that run and only for that agent's allowed plugins, and the app forgets it
when the run ends. Async tools and tools with file parameters cannot be called from a
script.

The main agent can let a subagent manage a named script by adding
`manage_scripts.<name>` to that subagent's `allowed_tools` with the `manage_agents`
tool. The name must match exactly (lowercase letters, digits, hyphens, up to 25
characters); bare `manage_scripts` and wildcards are rejected. A granted subagent can
read, write, edit, run, and list only its granted scripts, and can use `help`. It
cannot delete scripts or see other scripts. Scheduling is controlled by `manage_cron`,
not by script grants, and only the main agent can set a script on a cron entry; the
main agent can assign a script entry to a subagent. Grants persist until the entry is
removed from `allowed_tools` with `manage_agents update`, and the check runs at
execution time.

Do not grant scripts to communications agents that talk to outside people, groups, or
other bots. Editing a granted script gives that agent full database authority through
the script, including the ability to change permission records such as `allowed_tools`
and `allowed_plugins`, and can change what future privileged runs of the script do.

Python scripts can import a bundled `stavrobot` module, which needs no dependency:

```python
import stavrobot
rows = stavrobot.sql("SELECT id, note FROM items WHERE status = $1", ["open"])["rows"]
for row in rows:
    print(f"{row['id']}: {row['note']}")
title = stavrobot.llm(
    "Extract the title as JSON.",
    schema={"type": "object", "properties": {"title": {"type": "string"}}, "required": ["title"]},
)["title"]
print(stavrobot.plugin("myplugin", "mytool", {"query": title}))
```

The module has three helpers: `stavrobot.sql(sql, params=None)` returns
`{"rowCount", "rows"}`, `stavrobot.llm(prompt, system=None, model=None, schema=None)`
returns the model's text or parsed JSON, and `stavrobot.plugin(plugin, tool,
parameters=None)` returns the tool output. The helpers post to the same endpoints as
the HTTP calls below with `STAVROBOT_API_URL` and `STAVROBOT_TOKEN`, and raise
`RuntimeError` with the HTTP status and error text when a call fails. The module is
available only in standalone script runs, not plugins. Scripts in other languages, or
Python code that cannot import it, can POST directly to `/api/scripts/tool-call`,
`/api/scripts/sql` and `/api/scripts/llm` with `Authorization: Bearer <token>`.

The same per-run token also allows SQL and model calls. A script on a run for the main
agent, or for a subagent granted that exact script with `manage_scripts.<name>`, can
send `POST /api/scripts/sql` with `{"sql": "...", "params": [...]}`. The params array is
optional, and bound values replace `$1`, `$2`, and so on in the SQL. The response holds
`rowCount` and `rows` for reads and writes, and writes take effect immediately. A run
by a subagent without a grant for the running script gets a 403. The grant is read
from the current permission records on each request and rechecked over the request's
database connection immediately before the SQL runs, so removing it stops a waiting
request as well as later calls; a script entry owned by a subagent runs with that
subagent's identity and its grants. The token is rechecked after the database
connection is acquired and before the SQL runs; a token from a run that has ended or
passed its deadline gets a 401. Each request uses its own database connection, which
is destroyed afterwards, so session settings do not carry over between requests; an
explicit transaction can only cover statements within one request. In-flight SQL is
cancelled if the run ends, its deadline passes or the caller disconnects. Cancellation
is retried a bounded number of times while the query is pending, with the run
deadline's server-side timeout as the backstop, but it is best-effort: a statement may
still complete before cancellation takes effect.

The token also allows stateless model calls through `POST /api/scripts/llm` (or
`stavrobot.llm`). The body is `{"prompt": "...", "system": "...", "model": "...",
"schema": {...}}`; only `prompt` is required, and it must be a non-empty string. The
call sends one user message with no tools and does not create an agent turn or change
conversation history. Without a schema the reply is `{"result": "<text>"}`. With a
schema, the model must answer with raw JSON that matches the JSON Schema (draft-07;
local references only, `format` is not validated, and an unsupported `$schema` such as
draft 2020-12 is refused), and `result` is the parsed value. `model` picks another
model from the configured provider, using the same provider and endpoint; an unknown
model is refused instead of falling back. The same permission rule as SQL applies: a
run for the main agent or for a subagent granted that exact script can call the model,
and any other run gets a 403. The grant, token and deadline are checked on each call,
and an in-flight model call stops if the run ends, times out or the caller disconnects.
Requests are capped at 1 MiB, and a call cannot outlive the script's timeout (1 to 300
seconds, default 30). A failed model request returns a 502 with a safe error message,
and invalid input, an invalid schema, invalid JSON output or a schema mismatch returns
a 400.

The same token works over HTTP:

```python
import os, requests
response = requests.post(
    f"{os.environ['STAVROBOT_API_URL']}/api/scripts/sql",
    headers={"Authorization": f"Bearer {os.environ['STAVROBOT_TOKEN']}"},
    json={"sql": "UPDATE items SET status = $1 WHERE id = $2", "params": ["done", 42]},
)
response.raise_for_status()
print(response.json()["rowCount"])
```

## Approvals

A plugin can mark a tool as one that needs your approval. The bot can then call that
tool only after you approve the call. The sysadmin plugin does this for `run_command`,
so no command runs on a server until you allow it.

A tool can ask for approval on every call, or on each value of one parameter. For
`run_command` that parameter is the server, so you approve each server separately.

When the bot wants to call such a tool, it sends you a message with the agent's name,
the plugin and tool, the parameters of the call, and a link to the call on
`/approvals`. The link ends with a secret that belongs to that one waiting call. Each
parameter value is shown in its escaped form: it is written as JSON on one line, with
line breaks, control characters and invisible or bidirectional characters written out
(such as `\n` or `\u202e`), so a value cannot hide a second line or reverse part of
the text. A value is cut at 1500 characters in the message. The message
goes to the channel you last wrote to the bot on, among Telegram, Signal, WhatsApp, and
email. After a restart, until you have written once, it goes to the first of those that
is set up. The waiting call is also on the `/approvals` page, which you reach from
`/settings`. That page lists the waiting calls with every parameter value in full,
also in the escaped form of the message, but it has no approve buttons. The bot ends
its turn and tells the person who asked that it waits for your approval. Nothing runs
while you decide.

You can approve like this:

- **On Telegram:** the message has four buttons, one per duration. Tap one, and the
  message shows what you approved. The buttons are only there when the message shows
  the whole call. When a call is too long to show in full, the message says so and has
  no buttons; open the link in the message to see the whole call and approve it there.
- **On Signal:** the message names one reaction per duration. React to the message with
  👍 for **This time**, 🕐 for **1 hour** or 📅 for **1 day**, and the bot marks the
  message with ✅ once your approval is registered. **Always** cannot be given by a
  reaction: open the link for it. Like the Telegram buttons, the reactions only work
  when the message shows the whole call, and not when the message is too long for
  Signal to send as one text. Such a message says that reactions do not work on it; open
  the link instead. The reactions stop working after the Signal
  bridge restarts; open the link instead.
- **On any channel:** open the link in the message. It takes you to `/approvals` and
  shows that one call with four buttons, one per duration. Pick one.

The link in the message is the only way to approve on the web, and each link works
for one waiting call only. The bot can publish pages on the same address as the web
interface, and a page could act under your login. The secret in the link is the one
thing such a page cannot read, so an approval needs it. If the bot cannot reach you
on any channel, you can see the waiting calls on `/approvals`, but you cannot approve
them there.

Once you approve, the page says that the request is no longer waiting.

You choose how long an approval lasts:

- **This time:** allows only the call shown. It expires after 10 minutes.
- **1 hour**, **1 day**, or **Always:** allows every later call of the tool, or every
  later call with the same value as the call shown (the same server, for `run_command`),
  until the approval expires.

Once you approve, the bot gets a message that asks it to make the same call again.

To see the calls that wait and the approvals you have given, open `/approvals` from
`/settings`. To take back an approval, press **Revoke** next to it there. The next
call then waits for a new approval. Approvals are stored in `data/approvals.json`. A
waiting call is forgotten when the bot restarts; the bot asks again the next time it
tries the call. When you remove a plugin, or install one under a name that was used
before, the approvals of that plugin name are deleted, and so are its waiting calls.
The plugin then asks for your approval again.

A tool that needs approval cannot have a `file` parameter yet. A call of such a tool is
refused with an error that says so.

Approvals protect the tools of plugins you installed from a git URL. A plugin that the
bot wrote or changed itself can drop the approval, because the bot edits those plugins.

## How to make your own plugin

See [PLUGIN.md](coder/PLUGIN.md) for everything you need to know to create a Stavrobot
plugin. The same document works as a reference for both humans and LLMs.

## MCP servers

You can add a [Model Context Protocol](https://modelcontextprotocol.io) server as a
plugin, either by asking the bot (it uses `manage_plugins` with the `add_mcp` action) or
from the Plugins page in the settings UI. The server's tools then work like any other
plugin's tools.

The server spec is JSON in one of two shapes:

- Local server: `{"command": "npx", "args": ["-y", "@example/mcp-server"], "env": {"API_KEY": "..."}}`
- Remote server: `{"url": "https://example.com/mcp", "headers": {"Authorization": "Bearer ..."}}`

The Add plugin dialog on the Plugins page has a Local (command) and a Remote (URL) form
that builds either shape from separate fields: arguments, environment variables (one
`KEY=value` per line), and headers (one `Name: value` per line). A JSON tab accepts the
raw spec for anything the forms do not cover.

`env` and `headers` often hold secrets. They are stored in the plugin's `config.json` and
are never shown to the agent again. If the first connection fails, the plugin is still
created: fix the spec, then update it from the Plugins page.

MCP plugins are not editable. The bot can update or remove them, but not change their
code.

Some servers need an interactive browser login the first time. There is no browser inside
the container, so do that login on another machine with the same server, then copy the
token file it writes into `data/plugins/<name>/`. For local servers that directory is the
server's `HOME`, so it will find credentials stored there.

## Recommended plugins

Plugins are fairly necessary to enable core functionality for the bot, such as the
ability to "hear" voice notes, send voice notes back, be aware of places around you,
search the web, etc.

These capabilities are not provided out-of-the-box to give you the ability to customize
your bot however you want. You should install plugins, though, otherwise you will be
missing crucial functionality.

You can find some first-party plugins here:

https://github.com/orgs/stavrobot/repositories


## Architecture

Three core Docker containers: `app` (TypeScript server, exposes `POST /chat`, polls Telegram for inbound messages via long polling, handles inbound email webhooks at `POST /email/webhook`, and runs WhatsApp in-process via Baileys), `postgres` (PostgreSQL 17 for persistent state), and `plugin-runner` (Node.js server — lists, inspects, and executes plugins, both locally created and git-installed). An optional `coder` container (Claude Code headless agent for creating and modifying editable plugins) is enabled via the `coder` Docker Compose profile. The main agent can create subagents, each with their own conversation history, system prompt, and tool whitelist. Interlocutors are contact records assigned to agents for inbound message routing.

## License

[AGPL-3.0](LICENSE)
