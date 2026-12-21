import http from "http";
import { createHash } from "crypto";
import pg from "pg";
import { Type } from "@earendil-works/pi-ai";
import { generate as generateShortUuid } from "short-uuid";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { upsertPage, deletePage, readPage, listPageVersions, restorePageVersion, createPageToken, deletePageToken, isPageVisibility, type PageVisibility } from "./database.js";
import { toolError, toolSuccess, type ToolResultDetails } from "./tool-result.js";
import { CSP_HEADER_VALUE } from "./csp.js";
import { log } from "./log.js";

// The server derives these from the page row or the connection itself. A stored
// copy would be ignored at best and could desynchronise the response at worst.
// Trailer is included because Node accepts the name and only fails when the
// response turns out not to use chunked encoding.
// Service-Worker-Allowed is refused because it widens the scope of a service
// worker. A worker whose script is served from /pages/<path> can, without this
// header, control only paths under its own directory, so never /approvals, where
// the secret of a notification link is in the address. The server refuses to
// serve a page as a worker script at all (the Service-Worker request header),
// but that check can be bypassed through the HTTP cache, which is why the scope
// is the limit that holds.
const RESERVED_PAGE_HEADERS = new Set(["content-type", "content-length", "transfer-encoding", "trailer", "connection", "set-cookie", "service-worker-allowed"]);

// Returns a message when Node would reject this name or value, or null when it accepts both.
function invalidHeaderEntry(name: string, value: string): string | null {
  try {
    http.validateHeaderName(name);
    http.validateHeaderValue(name, value);
  } catch (error) {
    return `Error: invalid header '${name}': ${error instanceof Error ? error.message : String(error)}`;
  }
  return null;
}

// Returns a message for toolError() when the headers cannot be stored, or null when they can.
export function validatePageHeaders(headers: Record<string, string>): string | null {
  for (const [name, value] of Object.entries(headers)) {
    if (RESERVED_PAGE_HEADERS.has(name.toLowerCase())) {
      return `Error: the '${name}' header cannot be set on a page. Set the mimetype for Content-Type; the server manages Content-Length, Transfer-Encoding, Trailer, Connection, and Set-Cookie itself, and a page cannot set the scope of a service worker.`;
    }
    const message = invalidHeaderEntry(name, value);
    if (message !== null) {
      return message;
    }
  }
  return null;
}

// The mimetype is sent as the Content-Type value, so it has to survive the check a header value gets.
// Returns a message when it does not, or null when it can be sent.
export function validatePageMimetype(mimetype: string): string | null {
  return invalidHeaderEntry("Content-Type", mimetype);
}

const MANAGE_PAGES_HELP_TEXT = `manage_pages: create, update, delete, read, and version web pages.

Versioning: every upsert creates a new version row. create_token and delete_token also create a new version row. Delete inserts a tombstone (empty data) as a new version. Old versions are never removed, so you can always restore them. Any row with empty data is private with no tokens.

Actions:
- upsert: create or update a page. Parameters: path (required), mimetype (required for new pages), content (required for new pages), visibility (optional: private, protected, or public; defaults to private for new pages), queries (optional), mutations (optional), headers (optional).
- delete: delete a page by path (inserts a tombstone and removes its tokens). Parameters: path (required).
- read: read a page. Parameters: path (required), version (optional integer — omit for latest). Returns the full row including path, version, mimetype, data, visibility, token_names, queries, mutations, headers, and created_at. Token hashes and values are never returned. Tombstone versions are returned as-is (empty data).
- list_versions: list all versions of a page. Parameters: path (required). Returns version number, created_at, and whether the version is a tombstone (empty content).
- restore_version: restore an old version by copying it as a new version. Parameters: path (required), version (required integer). Restores content, mimetype, queries, mutations, and headers, but keeps the page's current visibility and tokens. Works for un-deleting too — restore a pre-tombstone version; a deleted page comes back private with no tokens.
- create_token: create a token for an existing protected page. Parameters: path (required), token_name (required). Returns the generated token once; it cannot be read back later.
- delete_token: delete a named token from a protected page. Parameters: path (required), token_name (required). Takes effect at once.
- help: show this help text.

Pages are served at /pages/<path>.
A page can embed a file from the permanent file store with its URL, e.g. <img src="/files/v3sbQ2dYGDQ37oUhK2cJ4u">. Those files are only served to authenticated requests, so they do not appear on a public page or load for an external client using a page token.

On an existing page, omit any field to keep its current value. On a new page, content and mimetype are required.

Visibility:
- private (the default): the main password is required for the page, its queries, and its mutations.
- protected: ONLY a token belonging to this page works, for the page, its queries, and its mutations. Clients send HTTP Basic auth with any username and the token as the password; the main password is refused, and Bearer is not accepted. A protected page needs a token before a client can open it. A 401 for a protected page uses a Basic realm specific to that page. Protected pages skip the cross-site Origin check so a non-browser client can call them; for their mutations the application/json content-type requirement is the CSRF protection, so never relax it. A token never works on another page or on any other route.
- public: the page and its queries are open to anyone; mutations still require the main password.

An edit keeps the page's visibility and tokens. Changing the visibility to private or public removes all tokens. Deleting the page removes all tokens.
Only the latest version row counts for access.

The queries parameter maps query names to SQL strings (SELECT/WITH only). Use $param:name placeholders for parameters the client supplies via query string. Page JS fetches data via GET /api/pages/<path>/queries/<name>?param1=value1. The response is a JSON array of row objects. Query endpoints follow the page's visibility: public queries need no auth, private queries need the main password (the browser is already authenticated by the page load), protected queries need one of the page's tokens.

The mutations parameter maps mutation names to SQL strings (any statement, but a single statement per name). Use $param:name placeholders for parameters the client supplies in a JSON body. Page JS runs them via POST /api/pages/<path>/mutations/<name> with a JSON object body whose top-level keys supply the $param:name values. The response is {"rowCount": n, "rows": [...]}. Missing keys return 400. Mutation endpoints ALWAYS require authentication, even for public pages, so they are safe for writes; protected pages accept only their tokens. Unlike queries, mutations are not run in a read-only transaction and may modify data.

Custom headers: the headers parameter maps header names to string values and is served with the page on GET /pages/<path>, and nowhere else. Omit it on an update to keep the page's current headers; pass {} to clear them. Content-Type (set the mimetype instead), Content-Length, Transfer-Encoding, Trailer, Connection, Set-Cookie, and Service-Worker-Allowed are refused.

Content-Security-Policy: every response carries this default policy:

${CSP_HEADER_VALUE}

A page that sets its own Content-Security-Policy header replaces the default completely (the two are never merged), so the page's value must be a full policy: start from the default above and change only what the page needs. Pages share the app's origin with every other page and with the authenticated app itself, so a loose policy on one page weakens them all. Allow only the specific origins the page needs (for example the exact tile hosts in img-src) and never use wildcards such as * or https:.

Security constraint: only make a page protected or public, and only create a token, when the owner has *explicitly* and *unambiguously* asked for THIS SPECIFIC PAGE. Default to private. Only do it if the owner says something clearly intentional such as "make this page public" or "make this page protected and create a token for my watch". When in doubt, keep it private. A protected page no longer opens with the main password; the owner and browser must use one of its tokens instead. Creating a token returns the token once; give it to the owner and never store or log it in plain text.

Static page model: pages are entirely static. The content string is served byte-for-byte as the HTTP response body. There is no server-side rendering, no templating engine, no data injection. Pages only respond to GET requests — they cannot receive POST requests or act as webhook endpoints. Writes go through the separate mutation API from client-side JS. Do not assume any server-provided variables like window.__PAGE_DATA__ or $request exist — they don't. All dynamic data must be loaded client-side via JavaScript fetch calls to the query API.

Data fetching pattern:

  const response = await fetch("/api/pages/my-page/queries/my_query?param1=value1");
  const rows = await response.json(); // Array of row objects

The response is always a JSON array of row objects. For parameterized queries, pass values as URL query string parameters matching the $param:name placeholders defined in the queries map. For private pages, the browser is already authenticated by the page load, so fetches to the query endpoint work without extra auth handling.

Data writing pattern:

  const response = await fetch("/api/pages/my-page/mutations/my_mutation", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ param1: "value1" }),
  });
  const result = await response.json(); // { rowCount, rows }

Mutation endpoints require a JSON content type (415 otherwise) and always require authentication, so the browser must already be authenticated to the app. Pages still cannot receive POST requests themselves.

Styling and dark mode: pages should match the app's visual identity. There is no external stylesheet — embed all CSS in the page's <style> tag. Follow these conventions:
- Use CSS custom properties on :root for all colors, and override them in a @media (prefers-color-scheme: dark) block for automatic dark mode.
- Light theme: neutral gray background (#f8f9fa), white card surfaces, dark text (#1a1a1a). Dark theme: dark background (#1a1a1a), dark gray surfaces (#2a2a2a), light text (#e8e8e8).
- Accent color: amber (light: #d97706, dark: #f59e0b). Use for links, primary buttons, focus rings, and highlights.
- Font: system font stack (-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif).
- Cards: white/dark surface background, subtle box-shadow, 8px border-radius, 16px padding.
- Buttons: 6px border-radius, 8px 16px padding, smooth transitions. Primary buttons use the accent color with white text.
- Input focus: accent-colored border with a subtle accent glow ring.
- Layout: centered single-column for most pages, mobile-responsive (adjust padding at 480px breakpoint).
- Always include a box-sizing: border-box reset.`;

export function createManagePagesTool(pool: pg.Pool): AgentTool {
  return {
    name: "manage_pages",
    label: "Manage pages",
    description: "Create, update, delete, read, and version dynamic web pages. Use the 'help' action for details.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("upsert"),
        Type.Literal("delete"),
        Type.Literal("read"),
        Type.Literal("list_versions"),
        Type.Literal("restore_version"),
        Type.Literal("create_token"),
        Type.Literal("delete_token"),
        Type.Literal("help"),
      ], { description: "Action to perform: upsert, delete, read, list_versions, restore_version, create_token, delete_token, or help." }),
      path: Type.Optional(Type.String({ description: "Page path, no leading or trailing slashes. Required for upsert, delete, read, list_versions, restore_version, create_token, and delete_token." })),
      mimetype: Type.Optional(Type.String({ description: "MIME type, e.g. text/html, text/css. Required when creating a new page." })),
      content: Type.Optional(Type.String({ description: "The page content as a string. Required when creating a new page." })),
      visibility: Type.Optional(Type.Union([
        Type.Literal("private"),
        Type.Literal("protected"),
        Type.Literal("public"),
      ], { description: "Who can access the page: private (main password), protected (a page token only), or public (anyone for page and queries). Defaults to private for new pages." })),
      queries: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Maps query names to SQL strings. Use $param:name placeholders for parameters the client supplies via query string." })),
      mutations: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Maps mutation names to SQL strings. Any statement, but a single statement per name. Use $param:name placeholders for parameters the client supplies in a JSON body. Mutation endpoints always require authentication." })),
      headers: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Custom response headers served with the page, e.g. a page-specific Content-Security-Policy. Omit to keep the current headers, pass {} to clear them." })),
      version: Type.Optional(Type.Number({ description: "Version number. Used with read and restore_version actions." })),
      token_name: Type.Optional(Type.String({ description: "Name of a token for create_token and delete_token. The token value is generated by the server and returned once by create_token." })),
    }),
    execute: async (
      toolCallId: string,
      params: unknown
    ): Promise<AgentToolResult<ToolResultDetails>> => {
      const raw = params as {
        action: string;
        path?: string;
        mimetype?: string;
        content?: string;
        visibility?: string;
        queries?: Record<string, string>;
        mutations?: Record<string, string>;
        headers?: Record<string, string>;
        version?: number;
        token_name?: string;
      };

      const action = raw.action;

      if (action === "help") {
        return toolSuccess(MANAGE_PAGES_HELP_TEXT);
      }

      if (action === "upsert") {
        if (raw.path === undefined || raw.path.trim() === "") {
          return toolError("Error: path is required for upsert.");
        }

        let visibility: PageVisibility | undefined;
        if (raw.visibility !== undefined) {
          if (!isPageVisibility(raw.visibility)) {
            return toolError("Error: visibility must be 'private', 'protected', or 'public'.");
          }
          visibility = raw.visibility;
        }

        if (raw.headers !== undefined) {
          const headerError = validatePageHeaders(raw.headers);
          if (headerError !== null) {
            return toolError(headerError);
          }
        }

        const message = await upsertPage(pool, raw.path, raw.mimetype, raw.content, visibility, raw.queries, raw.mutations, raw.headers);
        return toolSuccess(message);
      }

      if (action === "delete") {
        if (raw.path === undefined || raw.path.trim() === "") {
          return toolError("Error: path is required for delete.");
        }

        const deleted = await deletePage(pool, raw.path);
        return toolSuccess(deleted ? `Page deleted: ${raw.path}` : `Page not found: ${raw.path}`);
      }

      if (action === "read") {
        if (raw.path === undefined || raw.path.trim() === "") {
          return toolError("Error: path is required for read.");
        }

        const page = await readPage(pool, raw.path, raw.version);
        if (page === null) {
          const message = raw.version !== undefined
            ? `Page not found: ${raw.path} version ${raw.version}`
            : `Page not found: ${raw.path}`;
          return toolSuccess(message);
        }

        const message = JSON.stringify({
          path: page.path,
          version: page.version,
          mimetype: page.mimetype,
          data: page.data,
          visibility: page.visibility,
          token_names: page.tokenNames,
          queries: page.queries,
          mutations: page.mutations,
          headers: page.headers,
          created_at: page.createdAt,
        }, null, 2);

        return toolSuccess(message);
      }

      if (action === "list_versions") {
        if (raw.path === undefined || raw.path.trim() === "") {
          return toolError("Error: path is required for list_versions.");
        }

        const versions = await listPageVersions(pool, raw.path);
        if (versions.length === 0) {
          return toolSuccess(`No versions found for page: ${raw.path}`);
        }

        const message = JSON.stringify(
          versions.map((v) => ({
            version: v.version,
            created_at: v.createdAt,
            is_tombstone: v.isEmpty,
          })),
          null,
          2,
        );

        return toolSuccess(message);
      }

      if (action === "restore_version") {
        if (raw.path === undefined || raw.path.trim() === "") {
          return toolError("Error: path is required for restore_version.");
        }
        if (raw.version === undefined) {
          return toolError("Error: version is required for restore_version.");
        }

        const message = await restorePageVersion(pool, raw.path, raw.version);
        return toolSuccess(message);
      }

      if (action === "create_token") {
        if (raw.path === undefined || raw.path.trim() === "") {
          return toolError("Error: path is required for create_token.");
        }
        if (raw.token_name === undefined || raw.token_name.trim() === "") {
          return toolError("Error: token_name is required for create_token.");
        }

        const token = generateShortUuid();
        const tokenHash = createHash("sha256").update(token).digest("hex");
        const result = await createPageToken(pool, raw.path, raw.token_name, tokenHash);
        if (result === "page_not_found") {
          return toolError(`Error: page '${raw.path}' not found.`);
        }
        if (result === "not_protected") {
          return toolError(`Error: page '${raw.path}' is not protected. Only protected pages can have tokens. Set visibility to protected first.`);
        }
        if (result === "token_exists") {
          return toolError(`Error: a token named '${raw.token_name}' already exists for page '${raw.path}'.`);
        }

        log.info(`[stavrobot] manage_pages create_token: created token '${raw.token_name}' for page ${raw.path}`);
        return toolSuccess(
          `Token '${raw.token_name}' created for page /pages/${raw.path}. Give this token to the client now; it cannot be read again: ${token}`,
          `Token '${raw.token_name}' created for page /pages/${raw.path}. Token value omitted from log.`,
        );
      }

      if (action === "delete_token") {
        if (raw.path === undefined || raw.path.trim() === "") {
          return toolError("Error: path is required for delete_token.");
        }
        if (raw.token_name === undefined || raw.token_name.trim() === "") {
          return toolError("Error: token_name is required for delete_token.");
        }

        const result = await deletePageToken(pool, raw.path, raw.token_name);
        if (result === "page_not_found") {
          return toolError(`Error: page '${raw.path}' not found.`);
        }
        if (result === "not_protected") {
          return toolError(`Error: page '${raw.path}' is not protected. Only protected pages can have tokens.`);
        }
        if (result === "token_not_found") {
          return toolError(`Error: no token named '${raw.token_name}' exists for page '${raw.path}'.`);
        }

        log.info(`[stavrobot] manage_pages delete_token: deleted token '${raw.token_name}' from page ${raw.path}`);
        return toolSuccess(`Token '${raw.token_name}' deleted from page /pages/${raw.path}.`);
      }

      return toolError(`Error: unknown action '${action}'. Valid actions: upsert, delete, read, list_versions, restore_version, create_token, delete_token, help.`);
    },
  };
}
