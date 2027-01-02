import { createHash, timingSafeEqual } from "crypto";
import { createReadStream, type Stats } from "node:fs";
import fs from "node:fs/promises";
import http from "http";
import path from "path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "url";
import type { Pool } from "pg";
import type { Config } from "./config.js";
import { loadConfig } from "./config.js";
import { loadAllowlist } from "./allowlist.js";
import { initInternalFetch } from "./internal-fetch.js";
import { handleScriptLlmRequest, handleScriptSqlRequest, handleScriptToolCallRequest } from "./scripts.js";
import { startBackgroundTokenRefresh } from "./auth.js";
import { connectDatabase, seedCronEntries, seedOwner, getPageByPath, getPageQueryByPath, getPageMutationByPath } from "./database.js";
import type { PageTokens, PageVisibility } from "./database.js";
import { runMigrations } from "./migrations.js";
import { createAgent } from "./agent/index.js";
import { initializeQueue, enqueueMessage, type Participant } from "./queue.js";
import { initializeScheduler } from "./scheduler.js";
import { initializeEmbeddingsWorker } from "./embeddings.js";
import { startTelegramPolling } from "./telegram.js";
import { serveLoginPage, handleLoginEvents, handleLoginRespond } from "./login.js";
import {
  serveExplorerPage,
  handleTablesRequest,
  handleTableSchemaRequest,
  handleTableRowsRequest,
} from "./explorer.js";
import { handleUploadRequest, saveAttachment } from "./uploads.js";
import type { FileAttachment } from "./uploads.js";
import { TEMP_ATTACHMENTS_DIR } from "./temp-dir.js";
import {
  servePluginsPage,
  handlePluginsListRequest,
  handlePluginDetailRequest,
  handlePluginConfigRequest,
  handlePluginInstallRequest,
  handlePluginAddMcpRequest,
  handlePluginUpdateRequest,
  handlePluginRemoveRequest,
  handlePluginConfigureRequest,
} from "./plugins.js";
import {
  serveSettingsHubPage,
  serveAllowlistPage,
  handleGetAllowlistRequest,
  handlePutAllowlistRequest,
} from "./settings.js";
import {
  handleGetConfigRequest,
  handlePutConfigRequest,
  handleGetConfigFormRequest,
  handlePutConfigFormRequest,
} from "./config-settings.js";
import { serveConfigFormPage, serveConfigTextPage } from "./config-page.js";
import { serveSignalCaptchaPage, handleSignalCaptchaSubmit } from "./signal-captcha.js";
import { serveWhatsappPage, handleGetWhatsappRequest } from "./whatsapp-page.js";
import { initializeWhatsApp } from "./whatsapp.js";
import { serveHomePage } from "./home.js";
import { serveAgentsPage } from "./agents-page.js";
import { handleRunScriptRequest, serveScriptsPage } from "./scripts-page.js";
import { serveSharedStylesheet, serveFontFile } from "./assets.js";
import { handleEmailWebhookRequest } from "./email.js";
import { handleOpenAiApiRequest } from "./openai-api.js";
import { handleBotMessageRequest, handleBotVerifyRequest } from "./bot.js";
import { initializeEmailTransport } from "./email-api.js";
import { log } from "./log.js";
import { CSP_HEADER_VALUE } from "./csp.js";
import { getStoredFile, isStoredFileId } from "./stored-files.js";
import { validatePageHeaders, validatePageMimetype } from "./pages.js";
import { registerApprovalMessageSender, registerApprovalNotifier } from "./approvals.js";
import { notifyOwnerOfApprovalRequest } from "./approval-notifier.js";
import { serveApprovalsPage, handleGetApprovalsRequest, handleApproveRequest, handleApprovalRequestLookup, handleRevokeRequest } from "./approvals-page.js";

export function isPublicRoute(method: string, pathname: string): boolean {
  if (method === "POST" && pathname === "/email/webhook") {
    return true;
  }
  // The OpenAI-compatible routes are public because their clients (e.g. the Even
  // glasses) cannot send Basic auth. The handler requires a bearer token from the
  // [openaiApi] config section instead, and answers 404 when the section is absent.
  if (method === "GET" && pathname === "/v1/models") {
    return true;
  }
  if (method === "POST" && pathname === "/v1/chat/completions") {
    return true;
  }
  // Bot messaging between two Stavrobot instances is public because the peer
  // cannot send this app's password. The message route checks the bot allowlist
  // and proves the sender by a call-back before it acts on anything the sender
  // supplied; the verify route answers only for a token this app issued itself.
  if (method === "POST" && (pathname === "/bot/message" || pathname === "/bot/verify")) {
    return true;
  }
  // Scripts cannot send the app password, so they authenticate with a per-run
  // bearer token instead. These routes are therefore public and skipped by the
  // cross-site write check, which is safe because the bearer token is not
  // ambient browser authority: a cross-site page cannot know a live token, and
  // the handlers refuse anything without one.
  if (method === "POST" && (pathname === "/api/scripts/tool-call" || pathname === "/api/scripts/sql" || pathname === "/api/scripts/llm")) {
    return true;
  }
  // Pages have per-row auth: the route handler checks visibility and enforces auth itself.
  if (method === "GET" && pathname.startsWith("/pages/")) {
    return true;
  }
  // Page queries have per-page auth: the handler checks visibility and enforces auth itself.
  if (method === "GET" && pathname.startsWith("/api/pages/") && pathname.includes("/queries/")) {
    return true;
  }
  // Page mutations are deliberately not public: private and public pages require
  // the main password, and protected pages require a page token. Protected mutations
  // are exempted from the central auth and cross-site checks in createAppServer so a
  // page token can be used.
  return false;
}

// The one parser for the three page routes, shared by the access decision and the
// handlers so they cannot disagree about which page a request is for.
export type PageRoute =
  | { kind: "page"; pagePath: string }
  | { kind: "query"; pagePath: string; queryName: string }
  | { kind: "mutation"; pagePath: string; mutationName: string };

export function parsePageRoute(method: string, pathname: string): PageRoute | null {
  if (method === "GET" && pathname.startsWith("/pages/")) {
    const pagePath = pathname.slice("/pages/".length).replace(/\/+$/, "");
    return pagePath === "" ? null : { kind: "page", pagePath };
  }
  if (method === "GET" && pathname.startsWith("/api/pages/") && pathname.includes("/queries/")) {
    const marker = "/queries/";
    const markerIndex = pathname.lastIndexOf(marker);
    const pagePath = pathname.slice("/api/pages/".length, markerIndex);
    const queryName = pathname.slice(markerIndex + marker.length);
    return pagePath === "" || queryName === "" ? null : { kind: "query", pagePath, queryName };
  }
  if (method === "POST" && pathname.startsWith("/api/pages/") && pathname.includes("/mutations/")) {
    const marker = "/mutations/";
    const markerIndex = pathname.lastIndexOf(marker);
    const pagePath = pathname.slice("/api/pages/".length, markerIndex);
    const mutationName = pathname.slice(markerIndex + marker.length);
    return pagePath === "" || mutationName === "" ? null : { kind: "mutation", pagePath, mutationName };
  }
  return null;
}

// Browsers attach the owner's Basic auth to any request a page makes to this app,
// including a cross-site HTML form POST, so a route that is not protected by a JSON
// content-type check (POST /chat, the plugin settings routes, /api/upload, ...) can be
// written to by any website the owner visits. Browsers always send an Origin header on
// such a POST, so a write whose Origin is not this app's own host is refused here.
// Requests without an Origin header come from non-browser callers (the coder, the
// signal bridge, internalFetch, scripts) and are left alone.
export function crossSiteWriteReason(
  method: string,
  pathname: string,
  headers: http.IncomingHttpHeaders,
): string | null {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS" || isPublicRoute(method, pathname)) {
    return null;
  }
  const origin = headers.origin;
  if (origin === undefined) {
    return null;
  }
  // "null" is what a browser sends for an opaque origin (a sandboxed frame, a data: or
  // file: page), so it identifies the request as cross-site without naming a host.
  if (origin === "null") {
    return "an opaque origin";
  }
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return "a malformed origin";
  }
  // Origins such as file:// or data: parse with an empty host. They are opaque
  // or local origins and must never match a missing header that normalizes to ''.
  if (originHost === "") {
    return `origin ${origin} with an empty host`;
  }
  // Host names are case-insensitive and the URL parser lowercases the origin, so the
  // headers are compared the same way. X-Forwarded-Host is accepted because a reverse
  // proxy may rewrite Host to the internal address. Only its first value counts, since
  // a cross-site page cannot set that header without a CORS preflight, which this app
  // never answers.
  const forwardedHost = headers["x-forwarded-host"];
  const normalize = (value: string | undefined): string => (value ?? "").trim().toLowerCase();
  const allowedHosts = [
    normalize(headers.host),
    normalize((Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost)?.split(",")[0]),
  ];
  if (allowedHosts.includes(originHost)) {
    return null;
  }
  return `origin ${origin}`;
}

function basicAuthPassword(request: http.IncomingMessage): string | undefined {
  const authHeader = request.headers["authorization"];
  if (authHeader === undefined || !authHeader.startsWith("Basic ")) {
    return undefined;
  }
  const base64 = authHeader.slice("Basic ".length);
  const decoded = Buffer.from(base64, "base64").toString();
  // The Basic auth format is "username:password". We ignore the username.
  const colonIndex = decoded.indexOf(":");
  return colonIndex === -1 ? decoded : decoded.slice(colonIndex + 1);
}

export function checkBasicAuth(request: http.IncomingMessage, password: string): boolean {
  const providedPassword = basicAuthPassword(request);
  if (providedPassword === undefined) {
    return false;
  }
  // Compare sha256 digests rather than the raw passwords so the lengths passed to
  // timingSafeEqual are always equal (it throws on length mismatch) and the
  // comparison runs in constant time to avoid timing-based password recovery.
  const providedDigest = createHash("sha256").update(providedPassword).digest();
  const expectedDigest = createHash("sha256").update(password).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

const MAIN_PAGE_REALM = "stavrobot";

// A distinct realm per page keeps a browser from offering the page's token on
// unrelated requests, and from mixing it with the main password.
export function protectedPageRealm(pagePath: string): string {
  return `stavrobot-page-${createHash("sha256").update(pagePath).digest("hex")}`;
}

function matchingTokenName(request: http.IncomingMessage, tokens: PageTokens): string | null {
  const providedPassword = basicAuthPassword(request);
  if (providedPassword === undefined) {
    return null;
  }
  const providedDigest = createHash("sha256").update(providedPassword).digest();
  let matchedName: string | null = null;
  for (const [name, hash] of Object.entries(tokens)) {
    const expectedDigest = Buffer.from(hash, "hex");
    if (expectedDigest.length === providedDigest.length && timingSafeEqual(providedDigest, expectedDigest)) {
      matchedName = name;
    }
  }
  return matchedName;
}

export interface PageAccessDecision {
  allowed: boolean;
  tokenName?: string;
  realm: string;
}

export function decidePageAccess(
  request: http.IncomingMessage,
  page: { visibility: PageVisibility; tokens: PageTokens },
  pagePath: string,
  password: string | undefined,
  mutation: boolean,
): PageAccessDecision {
  if (page.visibility === "protected") {
    const tokenName = matchingTokenName(request, page.tokens);
    if (tokenName === null) {
      return { allowed: false, realm: protectedPageRealm(pagePath) };
    }
    return { allowed: true, tokenName, realm: protectedPageRealm(pagePath) };
  }
  if (page.visibility === "public" && !mutation) {
    return { allowed: true, realm: MAIN_PAGE_REALM };
  }
  if (password !== undefined && !checkBasicAuth(request, password)) {
    return { allowed: false, realm: MAIN_PAGE_REALM };
  }
  return { allowed: true, realm: MAIN_PAGE_REALM };
}

function sendUnauthorized(response: http.ServerResponse, realm: string): void {
  response.writeHead(401, {
    "Content-Type": "application/json",
    "WWW-Authenticate": `Basic realm="${realm}"`,
  });
  response.end(JSON.stringify({ error: "Unauthorized" }));
}

export async function readRequestBody(
  request: http.IncomingMessage,
  maxBytes: number = 1 * 1024 * 1024,
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    totalBytes += (chunk as Buffer).length;
    if (totalBytes > maxBytes) {
      request.destroy();
      throw new Error("Request body too large");
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

// Some HTTP clients drop a request after 10 seconds without data.
const CHAT_KEEP_ALIVE_INTERVAL_MS = 5_000;

// Sends one space per interval. Whitespace before a JSON value is valid, so the
// body still parses. The status is committed by the first space rather than up
// front so that fast failures keep their real status.
function startChatKeepAlive(response: http.ServerResponse): NodeJS.Timeout | undefined {
  // A response that is already closed will not emit "close" again, so a timer
  // started for it would run until the turn ends.
  if (response.destroyed) {
    return undefined;
  }
  const keepAliveTimer = setInterval(() => {
    if (!response.headersSent) {
      // Nginx buffers proxied responses by default, which would hold the spaces
      // back until the turn ends.
      response.writeHead(200, { "Content-Type": "application/json", "X-Accel-Buffering": "no" });
    }
    response.write(" ");
  }, CHAT_KEEP_ALIVE_INTERVAL_MS);
  // The turn keeps running after a disconnect. Stopping the timer here means
  // nothing is written to the closed response.
  response.once("close", () => clearInterval(keepAliveTimer));
  return keepAliveTimer;
}

export async function handleChatRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse
): Promise<void> {
  let keepAliveTimer: NodeJS.Timeout | undefined;
  try {
    const body = await readRequestBody(request, 25 * 1024 * 1024);
    let parsedBody: unknown;
    
    try {
      parsedBody = JSON.parse(body);
    } catch {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Invalid JSON" }));
      return;
    }

    if (typeof parsedBody !== "object" || parsedBody === null) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Request body must be a JSON object" }));
      return;
    }

    let asyncRequested = false;
    if ("async" in parsedBody) {
      if (typeof parsedBody.async !== "boolean") {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "'async' must be a boolean" }));
        return;
      }
      asyncRequested = parsedBody.async;
    }

    const message = "message" in parsedBody && typeof parsedBody.message === "string" ? parsedBody.message : undefined;

    let attachments: FileAttachment[] | undefined;
    if ("attachments" in parsedBody && Array.isArray(parsedBody.attachments)) {
      const uploadsPrefix = TEMP_ATTACHMENTS_DIR.endsWith("/") ? TEMP_ATTACHMENTS_DIR : `${TEMP_ATTACHMENTS_DIR}/`;
      attachments = (parsedBody.attachments as unknown[]).filter((item): item is FileAttachment => {
        if (
          typeof item !== "object" ||
          item === null ||
          typeof (item as Record<string, unknown>).storedPath !== "string" ||
          typeof (item as Record<string, unknown>).originalFilename !== "string" ||
          typeof (item as Record<string, unknown>).mimeType !== "string" ||
          typeof (item as Record<string, unknown>).size !== "number"
        ) {
          return false;
        }
        // Reject paths outside the uploads directory to prevent arbitrary file reads.
        const normalized = path.normalize((item as Record<string, unknown>).storedPath as string);
        if (!normalized.startsWith(uploadsPrefix)) {
          log.warn("[stavrobot] Rejecting attachment with path outside uploads directory:", normalized);
          return false;
        }
        return true;
      });
      if (attachments.length === 0) {
        attachments = undefined;
      }
    }

    const source = "source" in parsedBody && typeof parsedBody.source === "string" ? parsedBody.source : undefined;
    const sender = "sender" in parsedBody && typeof parsedBody.sender === "string" ? parsedBody.sender : undefined;

    let participant: Participant | undefined;
    if ("participant" in parsedBody && typeof parsedBody.participant === "object" && parsedBody.participant !== null) {
      const candidate = parsedBody.participant as Record<string, unknown>;
      if (typeof candidate.id === "string" && typeof candidate.name === "string") {
        participant = { id: candidate.id, name: candidate.name };
      }
    }
    const senderLabel = "senderLabel" in parsedBody && typeof parsedBody.senderLabel === "string" ? parsedBody.senderLabel : undefined;
    // Only a literal true counts, because channels that cannot detect a mention
    // omit the field entirely and a false or malformed value must not be read as
    // one.
    const addressedToBot = "addressedToBot" in parsedBody && parsedBody.addressedToBot === true ? true : undefined;

    // Parse raw file data sent by external callers (e.g. the Signal bridge) that
    // cannot write to the app container's filesystem directly.
    interface RawFileEntry {
      data: string;
      filename: string;
      mimeType: string;
    }
    let savedFromFiles: FileAttachment[] = [];
    if ("files" in parsedBody && Array.isArray(parsedBody.files)) {
      const rawFiles = (parsedBody.files as unknown[]).filter((item): item is RawFileEntry => {
        return (
          typeof item === "object" &&
          item !== null &&
          typeof (item as Record<string, unknown>).data === "string" &&
          typeof (item as Record<string, unknown>).filename === "string" &&
          typeof (item as Record<string, unknown>).mimeType === "string"
        );
      });
      log.debug("[stavrobot] Received", rawFiles.length, "file(s) via 'files' field");
      for (const rawFile of rawFiles) {
        const buffer = Buffer.from(rawFile.data, "base64");
        if (buffer.length > 10 * 1024 * 1024) {
          log.warn("[stavrobot] Skipping file", rawFile.filename, "— decoded size", buffer.length, "exceeds 10 MB limit");
          continue;
        }
        const { storedPath } = await saveAttachment(buffer, rawFile.filename, rawFile.mimeType);
        savedFromFiles.push({
          storedPath,
          originalFilename: rawFile.filename,
          mimeType: rawFile.mimeType,
          size: buffer.length,
        });
      }
    }

    const combinedAttachments: FileAttachment[] | undefined =
      (attachments !== undefined || savedFromFiles.length > 0)
        ? [...(attachments ?? []), ...savedFromFiles]
        : undefined;

    if (message === undefined && combinedAttachments === undefined) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "At least one of 'message', 'attachments', or 'files' must be present" }));
      return;
    }

    const enqueuePromise = enqueueMessage(message, source, sender, combinedAttachments, undefined, participant, senderLabel, addressedToBot);
    if (asyncRequested) {
      // Keep async calls on the same queue so ordering and owner steering still apply.
      void enqueuePromise.catch((error: unknown) => {
        log.error("[stavrobot] Error processing asynchronous chat request:", error);
      });
      response.writeHead(202, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ accepted: true }));
      return;
    }

    keepAliveTimer = startChatKeepAlive(response);
    const assistantResponse = await enqueuePromise;

    if (!response.headersSent) {
      response.writeHead(200, { "Content-Type": "application/json" });
    }
    response.end(JSON.stringify({ response: assistantResponse }));
  } catch (error) {
    if (error instanceof Error && error.message === "Request body too large") {
      response.writeHead(413, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Request body too large" }));
      return;
    }
    log.error("[stavrobot] Error handling request:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (!response.headersSent) {
      response.writeHead(500, { "Content-Type": "application/json" });
    }
    response.end(JSON.stringify({ error: errorMessage }));
  } finally {
    clearInterval(keepAliveTimer);
  }
}

// Returns an error message string if the SQL contains more than one statement, or null if it is valid.
function validateSingleStatement(sql: string): string | null {
  // Strip one optional trailing semicolon, then reject if any remain — this
  // blocks multi-statement injection like "SELECT 1; DELETE FROM users".
  if (sql.replace(/;$/, "").includes(";")) {
    return "Multiple SQL statements are not allowed";
  }
  return null;
}

// Returns an error message string if the SQL is not a valid read-only query, or null if it is valid.
function validateReadOnlySql(sql: string): string | null {
  if (!sql.match(/^(SELECT|WITH)\b/i)) {
    return "Only SELECT queries are allowed";
  }
  return validateSingleStatement(sql);
}

// Rewrites $param:name placeholders to positional $1, $2, ... placeholders and
// returns the names in first-seen order. Shared by page queries and page mutations.
function parseParamPlaceholders(sql: string): { parameterizedSql: string; paramNames: string[] } {
  const paramRegex = /\$param:(\w+)/g;
  const paramNames: string[] = [];
  const seenParams = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = paramRegex.exec(sql)) !== null) {
    const name = match[1];
    if (!seenParams.has(name)) {
      seenParams.add(name);
      paramNames.push(name);
    }
  }

  // Replace each unique $param:name with its positional placeholder $1, $2, etc.
  let paramIndex = 0;
  const paramMap = new Map<string, string>();
  for (const name of paramNames) {
    paramMap.set(name, `$${++paramIndex}`);
  }
  const parameterizedSql = sql.replace(/\$param:(\w+)/g, (_full, name: string) => paramMap.get(name) ?? "");
  return { parameterizedSql, paramNames };
}

export async function handlePageQueryRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  pathname: string,
  password: string | undefined,
  pool: Pool,
  url: URL,
): Promise<void> {
  try {
    const route = parsePageRoute(request.method ?? "", pathname);
    if (route === null || route.kind !== "query") {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    const { pagePath, queryName } = route;

    const pageQuery = await getPageQueryByPath(pool, pagePath, queryName);
    if (pageQuery === null) {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    // On a protected page auth runs before the query name is checked, so an
    // unauthenticated caller cannot learn which query names exist. Private and
    // public pages keep their old answer of 404 for a missing query name.
    if (pageQuery.visibility === "protected" || pageQuery.query !== null) {
      const access = decidePageAccess(request, pageQuery, pagePath, password, false);
      if (!access.allowed) {
        sendUnauthorized(response, access.realm);
        return;
      }
      if (access.tokenName !== undefined) {
        log.info(`[stavrobot] Page query ${pagePath} authenticated with token '${access.tokenName}'`);
      }
    }

    if (pageQuery.query === null) {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    const sql = pageQuery.query.trim();
    const validationError = validateReadOnlySql(sql);
    if (validationError !== null) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: validationError }));
      return;
    }

    // Parse $param:name placeholders and replace them with positional $1, $2, etc.
    // Parameters are read from query string values.
    const { parameterizedSql, paramNames } = parseParamPlaceholders(sql);

    const paramValues: string[] = [];
    for (const name of paramNames) {
      const value = url.searchParams.get(name);
      if (value === null) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: `Missing query parameter: ${name}` }));
        return;
      }
      paramValues.push(value);
    }

    log.info(`[stavrobot] Page query: ${pagePath}/${queryName}`, parameterizedSql);
    const client = await pool.connect();
    let result;
    try {
      await client.query("BEGIN TRANSACTION READ ONLY");
      result = await client.query(parameterizedSql, paramValues);
      await client.query("COMMIT");
    } catch (queryError) {
      await client.query("ROLLBACK");
      throw queryError;
    } finally {
      client.release();
    }

    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(result.rows));
  } catch (error) {
    log.error("[stavrobot] Error handling page query request:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: errorMessage }));
  }
}

type PageMutationRoute = Extract<PageRoute, { kind: "mutation" }>;
type PageMutationLookup = Awaited<ReturnType<typeof getPageMutationByPath>>;

async function handlePageMutationSnapshot(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  route: PageMutationRoute,
  password: string | undefined,
  pool: Pool,
  pageMutation: PageMutationLookup,
): Promise<void> {
  if (pageMutation === null) {
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Not found" }));
    return;
  }
  const { pagePath, mutationName } = route;

  // On a protected page auth runs before the mutation name is checked, so an
  // unauthenticated caller cannot learn which mutation names exist. Private and
  // public pages keep their old answer for a missing mutation name.
  if (pageMutation.visibility === "protected" || pageMutation.mutation !== null) {
    const access = decidePageAccess(request, pageMutation, pagePath, password, true);
    if (!access.allowed) {
      sendUnauthorized(response, access.realm);
      return;
    }
    if (access.tokenName !== undefined) {
      log.info(`[stavrobot] Page mutation ${pagePath} authenticated with token '${access.tokenName}'`);
    }
  }

  if (pageMutation.mutation === null) {
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Not found" }));
    return;
  }

  // Require a JSON content type. This is CSRF protection: cross-site HTML forms
  // cannot send this content type without triggering a CORS preflight, which we
  // never answer. For a protected page the cross-site Origin check is skipped, so
  // this requirement is the only CSRF protection the mutation endpoint has.
  // Parameters such as "; charset=utf-8" are allowed.
  const contentType = request.headers["content-type"];
  const mediaType = typeof contentType === "string" ? contentType.split(";")[0].trim().toLowerCase() : "";
  if (mediaType !== "application/json") {
    response.writeHead(415, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Content-Type must be application/json" }));
    return;
  }

  const body = await readRequestBody(request);
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body);
  } catch {
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Invalid JSON" }));
    return;
  }

  if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Request body must be a JSON object" }));
    return;
  }
  const bodyObject = parsedBody as Record<string, unknown>;

  const sql = pageMutation.mutation.trim();
  const validationError = validateSingleStatement(sql);
  if (validationError !== null) {
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: validationError }));
    return;
  }

  // Parse $param:name placeholders and replace them with positional $1, $2, etc.
  // Parameters are read from the top-level keys of the JSON body. Values are
  // passed to pg unchanged as bound parameters.
  const { parameterizedSql, paramNames } = parseParamPlaceholders(sql);
  const paramValues: unknown[] = [];
  for (const name of paramNames) {
    if (!Object.prototype.hasOwnProperty.call(bodyObject, name)) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: `Missing mutation parameter: ${name}` }));
      return;
    }
    paramValues.push(bodyObject[name]);
  }

  // Mutations are not run in a READ ONLY transaction — they are allowed to write.
  log.info(`[stavrobot] Page mutation: ${pagePath}/${mutationName}`, parameterizedSql);
  const result = await pool.query(parameterizedSql, paramValues);

  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ rowCount: result.rowCount, rows: result.rows }));
}

export async function handlePageMutationRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  pathname: string,
  password: string | undefined,
  pool: Pool,
): Promise<void> {
  try {
    const route = parsePageRoute(request.method ?? "", pathname);
    if (route === null || route.kind !== "mutation") {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    const pageMutation = await getPageMutationByPath(pool, route.pagePath, route.mutationName);
    await handlePageMutationSnapshot(request, response, route, password, pool, pageMutation);
  } catch (error) {
    log.error("[stavrobot] Error handling page mutation request:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: errorMessage }));
  }
}

async function handlePageRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  pathname: string,
  password: string | undefined,
  pool: Pool,
): Promise<void> {
  try {
    // A browser sends this header when it fetches a script to install as a
    // service worker. A page sets its own response headers, among them
    // Service-Worker-Allowed, and its own mimetype, so an agent-written page
    // could otherwise be installed as a service worker for this whole origin.
    // A service worker then sees every later request to the origin, the
    // approvals page included, and could act as the owner from there. The check
    // runs before the page is looked up, so the answer does not depend on
    // whether a page exists.
    if (request.headers["service-worker"] === "script") {
      log.warn(`[stavrobot] Refusing a service worker script request for ${pathname}`);
      response.writeHead(403, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "A page cannot be installed as a service worker" }));
      return;
    }
    const route = parsePageRoute(request.method ?? "", pathname);
    if (route === null || route.kind !== "page") {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    const { pagePath } = route;

    const page = await getPageByPath(pool, pagePath);
    if (page === null) {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    const access = decidePageAccess(request, page, pagePath, password, false);
    if (!access.allowed) {
      sendUnauthorized(response, access.realm);
      return;
    }
    if (access.tokenName !== undefined) {
      log.info(`[stavrobot] Page ${pagePath} authenticated with token '${access.tokenName}'`);
    }

    log.info(`[stavrobot] Serving page: ${pagePath} (visibility: ${page.visibility})`);
    // Rows written through execute_sql skip the upsert check, and writeHead applies
    // headers one at a time, so a header Node rejects part-way through would leave
    // the page's own Content-Security-Policy on the error response. Nothing from the
    // page is sent unless all of it can be.
    const invalidMimetype = validatePageMimetype(page.mimetype);
    const invalidHeader = page.headers === null ? null : validatePageHeaders(page.headers);
    if (invalidMimetype !== null || invalidHeader !== null) {
      log.error(`[stavrobot] Refusing to serve page with an unusable header: ${pagePath}`);
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Page has an invalid header" }));
      return;
    }
    // Headers given to writeHead replace the headers set earlier with setHeader
    // under the same case-insensitive name, so a page Content-Security-Policy
    // replaces the global one instead of being merged with it. Content-Type is
    // listed last because the page headers are refused it at upsert time.
    response.writeHead(200, { ...page.headers, "Content-Type": page.mimetype });
    response.end(page.data);
  } catch (error) {
    log.error("[stavrobot] Error handling page request:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: errorMessage }));
  }
}

// The route is not in isPublicRoute, so the central Basic auth check in
// createAppServer has already run when this is called.
async function handleStoredFileRequest(
  response: http.ServerResponse,
  pool: Pool,
  pathname: string,
): Promise<void> {
  try {
    const id = pathname.slice("/files/".length);
    if (!isStoredFileId(id)) {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    const stored = await getStoredFile(pool, id);
    if (stored === null) {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    // The mimetype is written by the agent, so it gets the same check a page's
    // mimetype gets before it is used as a header value.
    const invalidMimetype = validatePageMimetype(stored.file.mimetype);
    if (invalidMimetype !== null) {
      log.error(`[stavrobot] Refusing to serve stored file ${id} with an unusable mimetype: ${invalidMimetype}`);
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Stored file has an invalid mimetype" }));
      return;
    }

    // The file is checked before any header is sent, so a file that is missing
    // on disk is still answered as a not-found instead of a broken 200.
    let stats: Stats;
    try {
      stats = await fs.stat(stored.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      log.warn(`[stavrobot] Stored file ${id} has a row but no file on disk: ${stored.filePath}`);
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    log.info(`[stavrobot] Serving stored file ${id} (${stored.file.mimetype}, ${stats.size} bytes)`);
    response.writeHead(200, {
      "Content-Type": stored.file.mimetype,
      "Content-Length": stats.size,
    });
    // pipeline tears the source stream down on every exit, a client disconnect
    // included, so no file handle is left open. A failure from here on comes
    // after the status line, so it cannot be answered with an error status
    // any more; it is logged and the response stays cut short.
    await pipeline(createReadStream(stored.filePath), response).catch((error: Error) => {
      log.error(`[stavrobot] Error while streaming stored file ${id}:`, error);
    });
  } catch (error) {
    log.error("[stavrobot] Error handling stored file request:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: errorMessage }));
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.password === undefined) {
    throw new Error("Config must specify a password.");
  }
  initInternalFetch(config.password);
  loadAllowlist(config);
  const pool = await connectDatabase();
  await runMigrations(pool);
  await seedOwner(pool, config.owner);
  await seedCronEntries(pool);
  const agent = await createAgent(config, pool);
  initializeQueue(agent, pool, config);
  registerApprovalMessageSender((message, targetAgentId) =>
    enqueueMessage(message, "approval", undefined, undefined, targetAgentId),
  );
  registerApprovalNotifier((request) => notifyOwnerOfApprovalRequest(request, config, pool));
  await initializeScheduler(pool);
  initializeEmbeddingsWorker(pool, config);

  if (config.telegram !== undefined) {
    await startTelegramPolling(config.telegram);
  }

  if (config.whatsapp !== undefined) {
    await initializeWhatsApp(config.whatsapp);
  }

  if (config.email !== undefined && config.email.smtpHost !== undefined) {
    initializeEmailTransport(config.email);
  }

  const server = createAppServer(config, pool);
  const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  server.listen(port, () => {
    log.info(`Server listening on port ${port}`);
  });

  if (config.authFile !== undefined) {
    startBackgroundTokenRefresh(config);
  }
}

// Runs the central Basic auth check and cross-site write refusal, answering the
// request and returning true when either refuses it.
function rejectBeforePageAccess(
  config: Config,
  request: http.IncomingMessage,
  response: http.ServerResponse,
  method: string,
  pathname: string,
): boolean {
  if (config.password !== undefined && !isPublicRoute(method, pathname)) {
    if (!checkBasicAuth(request, config.password)) {
      log.info("[stavrobot] Unauthorized request:", method, pathname);
      sendUnauthorized(response, MAIN_PAGE_REALM);
      return true;
    }
  }

  const refusalReason = crossSiteWriteReason(method, pathname, request.headers);
  if (refusalReason !== null) {
    log.warn(`[stavrobot] Refusing ${method} ${pathname} from ${refusalReason}`);
    response.writeHead(403, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Cross-site request refused" }));
    return true;
  }
  return false;
}

// A protected page uses its own tokens instead of the main password, and skips
// the cross-site Origin check because external clients send Origin: file://.
// The page row is loaded once and that snapshot drives the exemption, the
// authentication, and the mutation, so a visibility change cannot make them
// disagree.
async function handlePageMutationRoute(
  config: Config,
  pool: Pool,
  request: http.IncomingMessage,
  response: http.ServerResponse,
  pathname: string,
  method: string,
  route: PageMutationRoute,
): Promise<void> {
  try {
    const pageMutation = await getPageMutationByPath(pool, route.pagePath, route.mutationName);
    const isProtected = pageMutation !== null && pageMutation.visibility === "protected";
    if (!isProtected && rejectBeforePageAccess(config, request, response, method, pathname)) {
      return;
    }
    await handlePageMutationSnapshot(request, response, route, config.password, pool, pageMutation);
  } catch (error) {
    log.error("[stavrobot] Error handling page mutation request:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: errorMessage }));
  }
}

export function createAppServer(config: Config, pool: Pool): http.Server {
  return http.createServer((request: http.IncomingMessage, response: http.ServerResponse): void => {
    // The request target is resolved against a fixed base instead of the Host header.
    // The Host header is attacker-controlled, and a malformed value (for example one
    // containing a space) used to make this constructor throw outside every try/catch,
    // which terminated the process before authentication ran. Only the pathname and
    // search parameters are read from the result, so the fixed base has no effect on
    // routing. An absolute-form target can still be malformed enough to throw, which is
    // answered as a bad request rather than an uncaught exception.
    let url: URL | null = null;
    try {
      url = new URL(request.url || "/", "http://localhost");
    } catch {
      log.warn("[stavrobot] Rejecting request with a malformed request target:", request.url);
    }

    // Stored files come from arbitrary senders and share the origin of the
    // authenticated web UI, so a stored HTML or SVG file opened directly must
    // not run any script with that origin. The policy is chosen here, where
    // the header is set, so every /files response carries the sandbox instead of
    // the policy that allows same-origin scripts: the 401 of the central auth
    // check, the 404 of an unknown id and the file itself alike.
    response.setHeader("Content-Security-Policy", url !== null && url.pathname.startsWith("/files/") ? "sandbox" : CSP_HEADER_VALUE);
    response.setHeader("X-Content-Type-Options", "nosniff");

    if (url === null) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Malformed request target" }));
      return;
    }
    const pathname = url.pathname;

    const method = request.method ?? "";
    const pageRoute = parsePageRoute(method, pathname);
    if (pageRoute !== null && pageRoute.kind === "mutation") {
      void handlePageMutationRoute(config, pool, request, response, pathname, method, pageRoute);
      return;
    }
    if (rejectBeforePageAccess(config, request, response, method, pathname)) {
      return;
    }

    if (request.method === "GET" && pathname === "/") {
      void serveHomePage(response, config, pool);
    } else if (request.method === "GET" && pathname === "/assets/sb.css") {
      serveSharedStylesheet(response);
    } else if (request.method === "GET" && pathname.startsWith("/assets/fonts/")) {
      serveFontFile(response, pathname.slice("/assets/fonts/".length));
    } else if (request.method === "POST" && pathname === "/api/upload") {
      void handleUploadRequest(request, response);
    } else if (request.method === "POST" && pathname === "/chat") {
      handleChatRequest(request, response);
    } else if (request.method === "POST" && pathname === "/email/webhook") {
      if (config.email !== undefined) {
        handleEmailWebhookRequest(request, response, config.email);
      } else {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "Not found" }));
      }
    } else if (
      (request.method === "GET" && pathname === "/v1/models") ||
      (request.method === "POST" && pathname === "/v1/chat/completions")
    ) {
      void handleOpenAiApiRequest(request, response, config.openaiApi?.tokens, pathname);
    } else if (request.method === "POST" && pathname === "/bot/message") {
      void handleBotMessageRequest(request, response, config, pool);
    } else if (request.method === "POST" && pathname === "/bot/verify") {
      void handleBotVerifyRequest(request, response);
    } else if (request.method === "POST" && pathname === "/api/scripts/tool-call") {
      void handleScriptToolCallRequest(request, response, pool);
    } else if (request.method === "POST" && pathname === "/api/scripts/sql") {
      void handleScriptSqlRequest(request, response, pool);
    } else if (request.method === "POST" && pathname === "/api/scripts/llm") {
      void handleScriptLlmRequest(request, response, pool, config);
    } else if (request.method === "GET" && pathname === "/login") {
      serveLoginPage(response, config);
    } else if (request.method === "GET" && pathname === "/login/events") {
      void handleLoginEvents(request, response, config);
    } else if (request.method === "POST" && pathname === "/login/respond") {
      void handleLoginRespond(request, response);
    } else if (request.method === "GET" && pathname === "/explorer") {
      serveExplorerPage(response, config);
    } else if (request.method === "GET" && pathname === "/api/explorer/tables") {
      void handleTablesRequest(response, pool);
    } else if (request.method === "GET" && pathname.startsWith("/api/explorer/tables/")) {
      const parts = pathname.slice("/api/explorer/tables/".length).split("/");
      const tableName = decodeURIComponent(parts[0]);
      if (parts.length === 1) {
        void handleTableSchemaRequest(response, pool, tableName);
      } else if (parts.length === 2 && parts[1] === "rows") {
        void handleTableRowsRequest(response, pool, tableName, url.searchParams);
      } else {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "Not found" }));
      }
    } else if (request.method === "GET" && pathname === "/plugins") {
      response.writeHead(302, { "Location": "/settings/plugins" });
      response.end();
    } else if (request.method === "GET" && pathname === "/settings/plugins") {
      servePluginsPage(response, config);
    } else if (request.method === "GET" && pathname === "/api/settings/plugins/list") {
      void handlePluginsListRequest(response);
    } else if (request.method === "GET" && pathname.startsWith("/api/settings/plugins/") && pathname.endsWith("/detail")) {
      const name = decodeURIComponent(pathname.slice("/api/settings/plugins/".length, -"/detail".length));
      void handlePluginDetailRequest(response, name);
    } else if (request.method === "GET" && pathname.startsWith("/api/settings/plugins/") && pathname.endsWith("/config")) {
      const name = decodeURIComponent(pathname.slice("/api/settings/plugins/".length, -"/config".length));
      void handlePluginConfigRequest(response, name, config.password);
    } else if (request.method === "POST" && pathname === "/api/settings/plugins/install") {
      void handlePluginInstallRequest(request, response);
    } else if (request.method === "POST" && pathname === "/api/settings/plugins/add-mcp") {
      void handlePluginAddMcpRequest(request, response);
    } else if (request.method === "POST" && pathname === "/api/settings/plugins/update") {
      void handlePluginUpdateRequest(request, response);
    } else if (request.method === "POST" && pathname === "/api/settings/plugins/remove") {
      void handlePluginRemoveRequest(request, response);
    } else if (request.method === "POST" && pathname === "/api/settings/plugins/configure") {
      void handlePluginConfigureRequest(request, response);
    } else if (request.method === "GET" && pathname === "/settings/agents") {
      void serveAgentsPage(response, config, pool);
    } else if (request.method === "GET" && pathname === "/settings/scripts") {
      void serveScriptsPage(response, config, pool);
    } else if (request.method === "POST" && pathname === "/api/settings/scripts/run") {
      void handleRunScriptRequest(request, response);
    } else if (request.method === "GET" && pathname === "/settings/config") {
      serveConfigFormPage(response, config);
    } else if (request.method === "GET" && pathname === "/settings/config/text") {
      serveConfigTextPage(response, config);
    } else if (request.method === "GET" && pathname === "/approvals") {
      serveApprovalsPage(response, config);
    } else if (request.method === "GET" && pathname === "/api/approvals") {
      void handleGetApprovalsRequest(response, pool);
    } else if (request.method === "POST" && pathname === "/api/approvals/approve") {
      void handleApproveRequest(request, response);
    } else if (request.method === "POST" && pathname === "/api/approvals/request") {
      void handleApprovalRequestLookup(request, response, pool);
    } else if (request.method === "POST" && pathname === "/api/approvals/revoke") {
      void handleRevokeRequest(request, response);
    } else if (request.method === "GET" && pathname === "/settings/allowlist") {
      serveAllowlistPage(response, config);
    } else if (request.method === "GET" && pathname === "/settings") {
      serveSettingsHubPage(response, config);
    } else if (request.method === "GET" && pathname === "/api/settings/allowlist") {
      handleGetAllowlistRequest(response, config);
    } else if (request.method === "PUT" && pathname === "/api/settings/allowlist") {
      void handlePutAllowlistRequest(request, response, config);
    } else if (request.method === "GET" && pathname === "/api/settings/config/form") {
      handleGetConfigFormRequest(response);
    } else if (request.method === "PUT" && pathname === "/api/settings/config/form") {
      void handlePutConfigFormRequest(request, response);
    } else if (request.method === "GET" && pathname === "/api/settings/config") {
      handleGetConfigRequest(response);
    } else if (request.method === "PUT" && pathname === "/api/settings/config") {
      void handlePutConfigRequest(request, response);
    } else if (request.method === "GET" && pathname === "/settings/whatsapp") {
      serveWhatsappPage(response, config);
    } else if (request.method === "GET" && pathname === "/api/settings/whatsapp") {
      handleGetWhatsappRequest(response);
    } else if (request.method === "GET" && pathname === "/signal/captcha") {
      serveSignalCaptchaPage(response);
    } else if (request.method === "POST" && pathname === "/signal/captcha") {
      void handleSignalCaptchaSubmit(request, response);
    } else if (request.method === "GET" && pathname.startsWith("/api/pages/") && pathname.includes("/queries/")) {
      void handlePageQueryRequest(request, response, pathname, config.password, pool, url);
    } else if (request.method === "POST" && pathname.startsWith("/api/pages/") && pathname.includes("/mutations/")) {
      void handlePageMutationRequest(request, response, pathname, config.password, pool);
    } else if (request.method === "GET" && pathname.startsWith("/pages/")) {
      void handlePageRequest(request, response, pathname, config.password, pool);
    } else if (request.method === "GET" && pathname.startsWith("/files/")) {
      void handleStoredFileRequest(response, pool, pathname);
    } else {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Not found" }));
    }
  });
}

// Only run main() when this file is the entry point, not when imported by tests.
// In ESM, import.meta.url is the file URL of this module; process.argv[1] is the
// path of the entry-point script. We compare them to detect the direct-run case.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
