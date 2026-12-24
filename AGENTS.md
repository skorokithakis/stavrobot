# Agents

This file contains instructions for AI coding agents operating in this repository.

The project's GitHub URL is https://github.com/skorokithakis/stavrobot/.

## Architecture reference

`ARCHITECTURE.md` is the authoritative reference for how the system works: containers,
message flow, database schema, security model, plugin system, and more. Read it before
exploring the repo — it will answer most structural questions faster than grepping. After
any change that affects architecture (new containers, endpoints, tools, database tables,
security boundaries, message flow, etc.), update `ARCHITECTURE.md` to reflect the new
state.

## Project overview

Stavrobot is a TypeScript HTTP server that wraps an LLM-powered agent (Anthropic Claude
by default) with access to a PostgreSQL database via a SQL execution tool. It exposes a
single `POST /chat` endpoint. The project is containerized with Docker and docker-compose.

## Build, run, and test commands

```bash
# Install dependencies
npm install

# Build (compile TypeScript to dist/)
npm run build

# Run the compiled server
npm start

# Run in dev mode (tsx, no compile step)
npm run dev

# Type-check without emitting (useful for CI or quick validation)
npx tsc --noEmit

# Run tests
npm test

# Docker
docker compose up --build
```

Tests use vitest. Run `npm test` after changes that touch request handling, auth,
or database logic.

There is no linter or formatter configured. If one is added, use Biome (single tool for
both linting and formatting with good TypeScript ESM support).

## Code style: TypeScript

### Module system

- The project uses ESM (`"type": "module"` in package.json, `"module": "NodeNext"` in
  tsconfig).
- All local imports must use the `.js` extension (e.g., `import { loadConfig } from
  "./config.js"`), even though the source files are `.ts`. This is required by NodeNext
  module resolution.

### Imports

- Use `import type` for type-only imports (e.g., `import type { Config } from
  "./config.js"`). This is enforced by strict mode and tree-shaking.
- Order: third-party modules first, then local modules (with `./` prefix).
- Named exports only. No default exports.

### Typing

- `strict: true` is enabled in tsconfig. All code must satisfy strict type checking.
- All functions must have explicit return type annotations, including `Promise<void>`.
- Use interfaces for object shapes (e.g., `Config`, `PostgresConfig`).
- Use `unknown` instead of `any` for untyped data, then narrow with type guards or
  assertions. The only exception is when a library API forces `any`.
- Type assertions should be used sparingly. When necessary, cast through `unknown` first
  (e.g., `TOML.parse(content) as unknown as Config`).

### Naming

- `camelCase` for variables, functions, and parameters.
- `PascalCase` for interfaces and type aliases.
- No abbreviations. Prefer `message` over `msg`, `response` over `res`, `request` over
  `req`.

### Functions and structure

- Use standalone `async` functions, not classes, for application logic.
- The `Agent` class from the library is the only class used directly.
- Keep functions small and focused. Each file in `src/` has a clear responsibility:
  `config.ts` (loading config), `database.ts` (Postgres operations), `agent.ts`
  (LLM agent setup and prompting), `index.ts` (HTTP server and entry point).

### Logging

- Add `console.log` statements to trace code flow at a high level. Not every line, but
  enough to follow what's happening in the logs: tool invocations, external API calls,
  key decision points, and results (or at least their size/shape).
- Use the `[stavrobot]` prefix for all log lines (e.g.,
  `console.log("[stavrobot] web_search called:", query)`).
- Use `console.error` for errors and `console.warn` for warnings.

### Error handling

- Let exceptions propagate. Do not add defensive try/catch blocks unless the function
  is the boundary where the error must be handled (e.g., the HTTP request handler in
  `index.ts`).
- At HTTP boundaries, catch errors and return structured JSON error responses with
  appropriate status codes.
- Use `error instanceof Error ? error.message : String(error)` when converting unknown
  caught values to strings.

### Comments

- Comments explain "why", not "what". Do not add comments that just describe what the
  next few lines do.
- Comments should be full sentences, properly capitalized, ending with a full stop.
- Currently the codebase has almost no comments because the code is straightforward. Do
  not add unnecessary comments.

### Formatting

- Use double quotes for strings.
- Use `const` by default, `let` only when reassignment is needed. Never use `var`.
- Trailing commas in multiline constructs.
- Semicolons at end of statements.
- 2-space indentation.

## Configuration

- Runtime config is loaded from `config.toml` (or path in `CONFIG_PATH` env var).
- `config.toml` is gitignored. `config.example.toml` is the template.
- Do not commit secrets or API keys.

## Docker

- Multi-stage Dockerfile: build stage compiles TypeScript, production stage copies only
  compiled JS and production dependencies.
- docker-compose runs Postgres 17 and the app, with a health check on Postgres before
  the app starts.
- The app listens on port 3000 by default (configurable via `PORT` env var).
- After completing a feature, run `docker compose build` to verify all containers build
  successfully.
- `docker-compose.harbormaster.yml` is an override file that replaces `./data` volume
  paths with `{{ HM_DATA_DIR }}`. Whenever `docker-compose.yml` changes (new services,
  volume mounts, etc.), update `docker-compose.harbormaster.yml` to match. The volume
  paths in both files must stay in sync.
- NEVER mount the Docker socket (`/var/run/docker.sock`) into any container. The LLM
  agents have shell access and could use the socket to introspect or control the entire
  Docker host.
- Never mount single files as Docker volumes. Mount entire directories instead and place
  the files inside them. Docker creates a directory with the file's name if the file
  doesn't exist on the host at container start time.
- Secret isolation pattern for LLM containers: create the service user with UID 9999
  (`useradd -m -u 9999 <user>`). Mount the config directory read-write. In the
  entrypoint (running as root), `chmod 600` the config file so only root can read it,
  extract the values the service needs into a separate file owned by the service user,
  then exec the service process as that user. This way the LLM (which has shell access)
  cannot read secrets from the config file.

## LLM isolation

- The LLM agent must never be able to read files from the app container's filesystem. All code execution happens in separate containers with no shared filesystem mounts between the app and runner containers.
- No tool may give the LLM the ability to read arbitrary files from the app container. If a new tool needs filesystem access, it must run in a dedicated separate container.
- The app container must not have code execution runtimes (Python, uv, etc.) installed. These belong in their dedicated runner containers.
- Plugin configuration files (`config.json`) may contain secrets (API keys, tokens, etc.). No API endpoint or tool may ever return config values to the LLM agent. The agent can write config via `configure_plugin`, but must never be able to read it back. When reporting config status (e.g., after an update), only report which keys are present or missing, never their values.

## Version control

- When asked to commit, run `git diff` first, then git commit with a message describing
  the whole change.
- Do not mention AI in commit messages. Write them as if the human wrote the code.
- DO NOT REVERT ANY CHANGES. If you notice unrelated changes in the repo, pause and ask
  the user, as they might be changes the user has made.
- When a change fixes a GitHub issue, include `Fixes #<number>` in the commit message
  so the issue is closed automatically when pushed.

## Branches

`master` and `pages` are **separate, independent histories** with no common ancestor —
they are not related branches and must never be merged. `master` is the application
source code. `pages` is the documentation/GitHub Pages branch (skills, install guides,
etc.) served via Cloudflare Pages at `stavrobot.stavros.io`. Changes to one branch have
no effect on the other.

## Coder subsystem

The self-programming feature is split across two containers:

- **Plugin runner (`plugin-runner/`):** Node.js HTTP server with no LLM. Handles both
  locally created (editable) plugins and git-installed plugins. Creates a dedicated
  system user per plugin and restricts each plugin's directory to its own user
  (`chmod 700`), so plugins cannot read each other's files or config. Endpoints:
  - `GET /bundles` — list all plugins
  - `GET /bundles/:name` — get plugin manifest
  - `POST /bundles/:name/tools/:tool/run` — execute a plugin tool
  - `POST /install` — install a plugin from a git URL
  - `POST /update` — update an installed plugin
  - `POST /remove` — remove a plugin
  - `POST /configure` — set plugin configuration
  - `POST /create` — create a new empty editable plugin
  - `POST /add-mcp` — add an MCP server as a plugin
  - `GET /scripts` — list script names
  - `POST /scripts/read` — read a script's content with `{ name }` and return `{ content }`
  - `POST /scripts/write` — create or replace a script with `{ name, content }`
  - `POST /scripts/run` — run a script with `{ name, timeoutSeconds, token? }` and wait for `{ exitCode, stdout, stderr, timedOut }`
  - `POST /scripts/delete` — remove a script, its data, its cache and its Unix user
- **Claude Code container (`coder/`):** Python HTTP server that wraps the `claude`
  headless binary. Receives coding tasks for a specific plugin, runs as that plugin's
  user, and works in `/plugins/<plugin>/`. Posts results back to the main app via
  `POST /chat`. Endpoint:
  - `POST /code` — submit a coding task with `{ taskId, plugin, message }` (returns 202 immediately)

The async workflow: main app sends `POST /code` with `{ taskId, plugin, message }` to
`coder` → `coder` spawns `claude -p` as a subprocess in `/plugins/<plugin>/` as the
plugin's user → on completion, posts result to `app:3000/chat` with `source: "coder"`.

Configuration: the `coder` server (running as root) reads only the password from
`config.toml` at startup. It reads and validates `[coder]` at the start of each task;
an invalid section fails that task with a message, without config values, that is
posted back to the app. The server runs as root so it can switch to different plugin
users per task.
Before each task, it copies `.credentials.json` from `/home/coder/.claude/` into the
plugin directory (owned by the plugin user), runs claude, then copies refreshed
credentials back and cleans up. The LLM process cannot read `config.toml` directly.

When changing the plugin system (plugin-runner endpoints, manifest schema, runtime
environment, lifecycle hooks, etc.), ALWAYS update `coder/PLUGIN.md` to reflect the
changes.  This file is the plugin authoring guide used by the coder agent.

## Pi library versions

- Only the main app (`package.json`) depends on packages from the Pi mono repo. The
  coder no longer has Pi dependencies. When Pi package versions are updated, only the
  main app's `package.json` needs to be kept in sync.

## Context7

- The LLM agent library used in this project is from the Pi mono repo. The Context7
  library ID is `/earendil-works/pi`.

## Deployment model

- This is a single-user bot. One person chats with it at a time.

## Library boundaries

- Never rely on undocumented or internal behaviour of third-party libraries (e.g.,
  reading private fields, depending on internal error propagation paths, importing from
  `dist/` subpaths that aren't part of the public API).
- When a workaround requires reaching into library internals, flag it explicitly and
  discuss with the user before proceeding. Document the dependency clearly in a comment.

## Documentation

- When adding significant user-facing features (new integrations like Telegram, new UI
  pages like the database explorer, new API endpoints, etc.), update the README to
  document them. Users should be able to discover and understand major functionality by
  reading the README.

## Authentication

- All HTTP endpoints must require authentication by default. The only exceptions are
  endpoints that explicitly need to be public, such as incoming webhooks from external
  services (Telegram, Signal, etc.).
- Public routes are whitelisted in the `isPublicRoute` function in `index.ts`. When
  adding a new endpoint, do NOT add it to the whitelist unless it genuinely needs to be
  accessible without authentication.
- When in doubt, require auth. It is better to accidentally require auth on something
  that could be public than to accidentally expose something that should be private.
- Every write request (any method other than GET, HEAD or OPTIONS) to a non-public route
  is covered by the central cross-site check in `createAppServer` (`crossSiteWriteReason`
  in `index.ts`): a request with an `Origin` header that is not this app's own host is
  refused with 403. New routes are covered automatically. Do not bypass it, do not
  re-implement it per route, and do not make a write route public in `isPublicRoute`
  just to avoid it. Requests without an `Origin` header come from non-browser callers
  and are allowed through.

## Pages

- The `pages` table schema: `id` (serial PK), `path` (text), `version` (integer), `mimetype` (text), `data` (BYTEA), `visibility` (text, default `'private'`, checked against `'private'`, `'protected'`, `'public'`), `tokens` (JSONB, default `'{}'`, mapping token names to sha256 hex digests), `queries` (JSONB, nullable), `mutations` (JSONB, nullable), `headers` (JSONB, nullable), `created_at` (timestamptz). Unique constraint on `(path, version)`. Only the latest version row counts for access.
- Versioning model: every edit inserts a new version row; token creation and deletion also insert a new version row copying the latest one with the new token map, so a stale writer fails on the `(path, version)` unique constraint instead of reviving a revoked token. A delete inserts a tombstone (empty data, visibility private, no tokens). Any row written with empty data is private with no tokens. Old versions are never removed.
- Pages are served at `GET /pages/<path>` — the latest version is returned. If the latest version is a tombstone (empty data), the page is treated as deleted (404).
- Access rules for `GET /pages/<path>`, `GET /api/pages/<path>/queries/<name>`, and `POST /api/pages/<path>/mutations/<name>`:
  - `private` (default): the main password for all three.
  - `protected`: ONLY one of this page's tokens, for all three. HTTP Basic with any username and the token as the password; the main password gets 401 and Bearer is not accepted. A token never works on another page or any other route. A protected page is still 401 without a token when no main password is configured. A 401 uses a Basic realm specific to that page (`protectedPageRealm()` in `src/index.ts`).
  - `public`: page and queries open to anyone; mutations require the main password.
- Protected-page requests skip the cross-site `Origin` check (an external client may send `Origin: file://`); private and public pages keep it. The application/json requirement on mutations stays and is the only CSRF protection for protected mutations. A mutation request loads the page row once and uses that snapshot for the Origin exemption, authentication, and SQL.
- On a protected page, queries and mutations authenticate before checking whether the named operation exists; an unauthenticated caller gets 401 for an unknown name and 404 only after a valid token. Private, public, unknown, and deleted pages keep their old answers for unknown names.
- `parsePageRoute()` in `src/index.ts` is the shared parser for the three page routes, used by both the access decision and the handlers.
- The LLM agent manages pages via the `manage_pages` tool (not `execute_sql`). `upsert` takes `visibility` instead of `is_public`. `create_token` and `delete_token` take `path` and `token_name`; there is no parameter for a token value. `create_token` works only on an existing protected page, refuses an existing name, and generates the token with `short-uuid` (as stored files do), returning it once in the conversation while its result sets the optional `details.logMessage` to a token-free line that `wrapToolWithLogging` logs. `read` returns `visibility` and `token_names`, never hashes. An edit keeps visibility and tokens; changing to private or public, or deleting the page, removes all tokens. `restore_version` restores content, mimetype, queries, mutations, and headers but keeps the current visibility and tokens, so restoring a deleted page leaves it private with no tokens; restoring a tombstone version also writes a private tombstone with no tokens. Migration 8 maps pre-upgrade tombstones to private.
- The `/pages/` prefix and `GET /api/pages/.../queries/...` are whitelisted in `isPublicRoute` so those routes are reachable without a session cookie, but the route handlers enforce page access themselves. Page mutations stay non-public; `createAppServer` skips the central auth and cross-site checks only for a known protected page's mutation and lets the handler enforce the token.
- Named queries: pages can define SQL queries in the `queries` JSONB column, fetchable via `GET /api/pages/<path>/queries/<name>`.
- Named mutations: pages can define SQL mutations in the `mutations` JSONB column, run via `POST /api/pages/<path>/mutations/<name>`. Mutation endpoints always require auth (main password for private/public pages, page token for protected pages), require a JSON content type (CSRF protection), allow any SQL verb but only a single statement, and are not run in a read-only transaction.
- Custom headers: pages can define response headers in the `headers` JSONB column (a name-to-string map), sent on the 200 response of `GET /pages/<path>` only. They are validated at `manage_pages` upsert with `http.validateHeaderName`/`http.validateHeaderValue`; `Content-Type`, `Content-Length`, `Transfer-Encoding`, `Trailer`, `Connection`, `Set-Cookie`, and `Service-Worker-Allowed` are refused (the last one so that a service worker installed from a page can never reach paths outside the page's own directory). The same check runs on the stored mimetype and headers before a page is served. A page `Content-Security-Policy` replaces the global one (`CSP_HEADER_VALUE` in `src/csp.ts`) and is never merged with it.
- The token name used is logged; the token value and its hash are never logged or returned by `read`.

## Stored files

- The `stored_files` table schema: `id` (TEXT PK), `filename` (text), `mimetype` (text), `size` (bigint), `description` (text, default ''), `created_at` (timestamptz).
- The id is a ShortUUID (`short-uuid`'s `generate()`, 22 base58 characters) that the app generates and passes to `insertStoredFile`; the database does not assign ids. Rows that predate migration 2 keep their old numeric ids as text (e.g. `'12'`), and their files keep their names on disk. `isStoredFileId` (`/^[A-Za-z0-9]{1,22}$/`) accepts both forms, and every id is checked with it before it reaches Postgres or the filesystem. The bytes are not in the database: they live at `/app/data/files/<id>` (`./data/app/files` on the host), named by the row id only. The filename is metadata and is never part of a store path.
- The LLM agent manages stored files via the `manage_stored_files` tool (`src/stored-files-tool.ts`).
- Files are served at `GET /files/<id>` by `handleStoredFileRequest` in `src/index.ts`. The route is never added to `isPublicRoute`, so the central Basic auth check covers it; there are no public stored files and a page token does not work on this route.
- Every `/files` response must carry `Content-Security-Policy: sandbox` in place of the global `CSP_HEADER_VALUE` (never both). Stored files come from arbitrary senders and share the origin of the authenticated web UI, so an HTML or SVG file opened directly must not run a script. Keep `X-Content-Type-Options: nosniff`. The stored mimetype is validated with `validatePageMimetype` before it is sent.

## General rules

- Do not write forgiving code. Let errors propagate rather than silently catching them.
- Titles and headings: capitalize only the first letter, not every word.
- No emojis unless explicitly requested.
- If unsure what to do, stop and ask for instructions rather than guessing.
- When adding new features, present a plan and ask for confirmation before implementing.
