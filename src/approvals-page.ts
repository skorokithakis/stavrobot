import http from "http";
import type { Pool } from "pg";
import type { Config } from "./config.js";
import {
  approveWithSecret,
  findPendingApprovalRequest,
  isApprovalDuration,
  listApprovalGrants,
  listPendingApprovalRequests,
  revoke,
  type ApprovalDuration,
  type ApprovalGrant,
  type PendingApprovalRequest,
} from "./approvals.js";
import { loadAgent } from "./database.js";
import { log } from "./log.js";
import { renderPageShell } from "./shell.js";
import { getUptime } from "./uptime.js";
import { describeApprovalParameters, type ApprovalParameter } from "./approval-notifier.js";

const APPROVALS_PAGE_CONTENT = `<div class="sb-page-h">
    <div>
      <h1 class="sb-h1">Approvals</h1>
      <p>Some plugin tools wait for your approval before they run. Approve a waiting call from the link in the approval message, or take back an approval you have given here.</p>
    </div>
    <span class="sb-feedback" id="approvals-feedback" role="status" hidden></span>
  </div>

  <div class="sb-stack" id="approvals-root">
    <section class="sb-card" style="overflow:hidden" id="linked-request" hidden>
      <div class="sb-card-h">
        <div><h2 class="sb-h2">Approve this call</h2><div class="sb-small sb-muted">The link in the approval message opened this call. Check it, then pick how long the approval lasts.</div></div>
      </div>
      <div id="linked-body"></div>
    </section>

    <section class="sb-card" style="overflow:hidden">
      <div class="sb-card-h">
        <div><h2 class="sb-h2">Waiting for your approval</h2><div class="sb-small sb-muted">These calls are not run until you approve them from the link in the approval message.</div></div>
        <span class="sb-badge sb-badge-solid" id="pending-count">0</span>
      </div>
      <div id="pending-list"></div>
    </section>

    <section class="sb-card" style="overflow:hidden">
      <div class="sb-card-h">
        <div><h2 class="sb-h2">Approvals you have given</h2><div class="sb-small sb-muted">A revoked approval stops matching calls at once.</div></div>
        <span class="sb-badge sb-badge-solid" id="grant-count">0</span>
      </div>
      <div id="grant-list"></div>
    </section>
  </div>`;

// Nothing from the API reaches the HTML parser: every node is made with
// createElement and every string is set through textContent. The agent, the plugin
// and the tool all supply the strings shown here, and a script injected through
// them would run in the owner's session, where it could approve the very request
// that carries it. That is also why this script has no innerHTML at all.
//
// Only the request named by the secret in the address fragment has approve
// buttons. The fragment is the secret of the notification link, and it is the
// one thing a page the agent published cannot read: such a page runs on this
// origin with the owner's login and can read every request listed below, so a
// request id alone must not be enough to approve. The secret goes to the server
// only in the body of a POST, never in a query string or a path.
const APPROVALS_PAGE_SCRIPT = `<script>
(function () {
  var REFRESH_MS = 5000;
  // How long a list may stay as drawn when the data behind it has not changed.
  // Redrawing replaces the buttons under the pointer, which can swallow a click.
  var MAX_AGE_MS = 60000;

  var DURATION_LABEL = { once: "This time", hour: "1 hour", day: "1 day", always: "Always" };
  var DURATIONS = ["once", "hour", "day", "always"];

  var root = document.getElementById("approvals-root");
  var linkedSection = document.getElementById("linked-request");
  var linkedBody = document.getElementById("linked-body");
  var pendingList = document.getElementById("pending-list");
  var grantList = document.getElementById("grant-list");
  var pendingCount = document.getElementById("pending-count");
  var grantCount = document.getElementById("grant-count");
  var feedback = document.getElementById("approvals-feedback");

  var state = { loaded: false, loadError: false, loading: false, busy: false, pending: [], grants: [], linked: "loading", linkedRequest: null };
  // The secret from the link in the approval message, or "" when the page was
  // opened from Settings. It is read once, and the fragment is then replaced at
  // once so that the address of the tab no longer holds the secret: the address
  // would otherwise stay in the history of the tab, and a page the agent
  // published, opened later in the same tab, can read the same-origin entries of
  // that history. The script keeps the only copy from here on.
  var secret = location.hash.length > 1 ? location.hash.slice(1) : "";
  if (secret !== "") {
    history.replaceState(null, "", "/approvals");
  }
  var drawn = "";
  var drawnAt = 0;
  var feedbackTimer = null;

  function element(tag, className, text) {
    var node = document.createElement(tag);
    if (className) { node.className = className; }
    if (text !== undefined) { node.textContent = text; }
    return node;
  }
  function line(style, className, text) {
    var node = element("div", className, text);
    node.style.cssText = style;
    return node;
  }
  function button(label, className, onClick) {
    var node = element("button", className, label);
    node.type = "button";
    node.disabled = !state.loaded || state.busy;
    node.addEventListener("click", onClick);
    return node;
  }

  function pad(value) { return value < 10 ? "0" + value : String(value); }
  function formatTime(milliseconds) {
    var date = new Date(milliseconds);
    return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + " " + pad(date.getHours()) + ":" + pad(date.getMinutes());
  }
  function formatAgo(milliseconds) {
    var seconds = Math.max(0, Math.floor((Date.now() - milliseconds) / 1000));
    if (seconds < 60) { return "just now"; }
    var minutes = Math.floor(seconds / 60);
    if (minutes < 60) { return minutes + (minutes === 1 ? " minute ago" : " minutes ago"); }
    var hours = Math.floor(minutes / 60);
    if (hours < 24) { return hours + (hours === 1 ? " hour ago" : " hours ago"); }
    var days = Math.floor(hours / 24);
    return days + (days === 1 ? " day ago" : " days ago");
  }
  // The characters that can hide or reorder text but cannot break a line.
  // They are written out wherever a parameter name is shown, because a name
  // is a key of the call that the agent chooses.
  var FORMATTING_CHARACTERS = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
  function shownName(name) {
    return String(name).replace(FORMATTING_CHARACTERS, function (character) {
      return "\\\\u" + ("0000" + character.charCodeAt(0).toString(16)).slice(-4);
    });
  }

  function formatExpiry(grant) {
    if (grant.expiresAt === null) { return "Always"; }
    if (grant.duration === "once") { return "One call, expires " + formatTime(grant.expiresAt); }
    return "Expires " + formatTime(grant.expiresAt);
  }
  function coverage(request) {
    var target = request.parameter === null
      ? "any call of this tool"
      : "any call for " + shownName(request.parameter) + " " + JSON.stringify(request.scope);
    return "This time covers only the call shown. 1 hour, 1 day and Always cover " + target + ".";
  }

  function stateBlock(title, text, retry) {
    var block = element("div", "sb-state");
    block.appendChild(element("strong", "", title));
    block.appendChild(element("p", "", text));
    if (retry) {
      block.appendChild(button("Try again", "sb-btn sb-btn-secondary sb-btn-sm", load));
    }
    return block;
  }

  function parameterGrid(request) {
    var grid = element("div");
    grid.style.cssText = "display:grid;grid-template-columns:minmax(80px,160px) minmax(0,1fr);gap:4px 12px";
    for (var i = 0; i < request.parameters.length; i++) {
      var parameter = request.parameters[i];
      grid.appendChild(line("overflow-wrap:anywhere", "sb-mono sb-muted", parameter.name));
      // A long value scrolls inside its block, so one call cannot push the
      // approve buttons of the next call off the page.
      grid.appendChild(line("overflow-wrap:anywhere;white-space:pre-wrap;max-height:12rem;overflow:auto", "sb-mono", parameter.value));
    }
    return grid;
  }

  // The call as the notification shows it, so the owner can compare the two.
  function escapedBlock(request) {
    var block = element("div", "sb-mono");
    block.style.cssText = "overflow-wrap:anywhere;white-space:pre-wrap;max-height:12rem;overflow:auto";
    block.textContent = request.parameters.map(function (parameter) {
      return parameter.name === null ? parameter.escaped : parameter.name + ": " + parameter.escaped;
    }).join("\\n");
    return block;
  }

  // withButtons is true only for the request the secret in the link names. A
  // request from the list is shown without buttons, because the list holds the
  // request id and a page the agent published can read the list as the owner.
  function pendingBlock(request, withButtons) {
    var block = element("div", "sb-row");
    block.style.cssText = "flex-wrap:wrap;align-items:flex-start;row-gap:12px;padding:16px 20px";

    var head = element("div");
    head.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:8px;flex-basis:100%";
    head.appendChild(element("span", "sb-badge", request.agentName === null ? "Agent " + request.agentId + " (deleted)" : request.agentName));
    head.appendChild(element("strong", "", request.plugin + " / " + request.tool));
    head.appendChild(element("span", "sb-small sb-muted", "asked " + formatAgo(request.createdAt)));
    block.appendChild(head);
    block.appendChild(parameterGrid(request));

    var actions = element("div", "sb-stack");
    actions.style.cssText = "gap:8px;flex-basis:100%";
    if (withButtons) {
      var choices = element("div");
      choices.style.cssText = "display:flex;flex-wrap:wrap;gap:8px";
      for (var i = 0; i < DURATIONS.length; i++) {
        choices.appendChild(button(DURATION_LABEL[DURATIONS[i]], "sb-btn sb-btn-sm " + (i === 0 ? "sb-btn-primary" : "sb-btn-secondary"), makeApprove(secret, DURATIONS[i])));
      }
      actions.appendChild(choices);
      actions.appendChild(element("div", "sb-small sb-muted", coverage(request)));
    } else {
      actions.appendChild(element("div", "sb-small sb-muted", "Open the link in the approval message to approve."));
    }
    actions.appendChild(element("div", "sb-small sb-muted", "The same call as the notification shows it, with every line break and invisible character written out:"));
    actions.appendChild(escapedBlock(request));
    block.appendChild(actions);
    return block;
  }

  function grantRow(grant) {
    var row = element("div", "sb-row");
    row.style.cssText = "flex-wrap:wrap;align-items:center;row-gap:8px;padding:14px 20px";

    var detail = element("div");
    detail.style.cssText = "flex:1;min-width:220px;display:flex;flex-direction:column;gap:4px";
    detail.appendChild(element("strong", "", grant.plugin + " / " + grant.tool));
    // A grant read from the file has either both of parameter and scope or neither,
    // so the name is always there when a value is shown.
    var scope = element("div", "sb-small sb-muted", grant.scope === null ? "Covers the whole tool" : "Covers any call for " + shownName(grant.parameter) + " ");
    if (grant.scope !== null) {
      var value = element("span", "sb-mono", JSON.stringify(grant.scope));
      value.style.cssText = "overflow-wrap:anywhere";
      scope.appendChild(value);
    }
    detail.appendChild(scope);
    detail.appendChild(element("div", "sb-small sb-muted", formatExpiry(grant)));
    row.appendChild(detail);
    row.appendChild(button("Revoke", "sb-btn sb-btn-danger sb-btn-sm", makeRevoke(grant.id)));
    return row;
  }

  // The call the link opened is shown above with its buttons, so it is left out
  // of the list, where it would only show a second time without them.
  function listedPending() {
    if (state.linked !== "found") { return state.pending; }
    return state.pending.filter(function (request) { return request.id !== state.linkedRequest.id; });
  }
  function signature() {
    var listed = listedPending();
    // The linked state is part of it because it decides which empty message shows.
    return String(state.linked === "found") + JSON.stringify(listed) + JSON.stringify(state.grants) + JSON.stringify(listed.map(formatAgo));
  }

  function render() {
    var listed = listedPending();
    pendingCount.textContent = String(listed.length);
    grantCount.textContent = String(state.grants.length);

    if (!state.loaded) {
      var message = state.loadError
        ? stateBlock("Could not load approvals", "The server did not answer.", true)
        : stateBlock("Loading approvals...", "");
      pendingList.replaceChildren(message);
      grantList.replaceChildren();
      return;
    }
    drawn = signature();
    drawnAt = Date.now();

    var pendingNodes = [];
    if (listed.length === 0 && state.linked === "found") {
      pendingNodes.push(stateBlock("Nothing else is waiting", "Other calls that need your approval show up here."));
    } else if (listed.length === 0) {
      pendingNodes.push(stateBlock("Nothing is waiting", "When an agent calls a tool that needs your approval, the call shows up here."));
    }
    for (var i = 0; i < listed.length; i++) {
      pendingNodes.push(pendingBlock(listed[i], false));
    }
    pendingList.replaceChildren.apply(pendingList, pendingNodes);

    var grantNodes = [];
    if (state.grants.length === 0) {
      grantNodes.push(stateBlock("No approvals given", "Approvals you give are listed here until they expire or you revoke them."));
    }
    for (var j = 0; j < state.grants.length; j++) {
      grantNodes.push(grantRow(state.grants[j]));
    }
    grantList.replaceChildren.apply(grantList, grantNodes);
    renderLinked();
  }

  // The request the link names, above the lists. Its buttons are enabled only
  // while the lists are loaded, like every other button on the page.
  function renderLinked() {
    linkedSection.hidden = secret === "";
    if (secret === "") { return; }
    if (state.linked === "found") {
      linkedBody.replaceChildren(pendingBlock(state.linkedRequest, true));
    } else if (state.linked === "gone") {
      linkedBody.replaceChildren(stateBlock("This request is no longer waiting.", "It was approved, or it was dropped because you could not be asked. The agent asks again if it still needs the call."));
    } else if (state.linked === "error") {
      linkedBody.replaceChildren(stateBlock("Could not load the request", "The server did not answer.", true));
    } else {
      linkedBody.replaceChildren(stateBlock("Loading the request...", ""));
    }
  }

  // Returns true when the lists would look different from the ones on screen.
  function needsRender() {
    if (!state.loaded) { return true; }
    if (signature() !== drawn) { return true; }
    return Date.now() - drawnAt > MAX_AGE_MS;
  }

  function showFeedback(kind, text) {
    feedback.className = "sb-feedback" + (kind === "success" ? " is-success" : kind === "error" ? " is-error" : "");
    feedback.setAttribute("role", kind === "error" ? "alert" : "status");
    feedback.textContent = text;
    feedback.hidden = text === "";
    if (feedbackTimer) { clearTimeout(feedbackTimer); }
    feedbackTimer = text === "" || kind !== "success" ? null : setTimeout(function () { showFeedback("", ""); }, 4000);
  }

  function serverError(result, fallback) {
    if (result.data && typeof result.data.error === "string" && result.data.error) { return result.data.error; }
    return fallback;
  }
  function post(pathname, payload) {
    return fetch(pathname, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (response) {
      return response.json().then(function (data) {
        return { ok: response.ok, status: response.status, data: data };
      }, function () {
        return { ok: response.ok, status: response.status, data: {} };
      });
    });
  }

  function act(pathname, payload, successText, fallback) {
    if (!state.loaded || state.busy) { return; }
    state.busy = true;
    render();
    post(pathname, payload).then(function (result) {
      if (!result.ok) {
        showFeedback("error", serverError(result, fallback));
      } else {
        showFeedback("success", successText);
      }
    }).catch(function () {
      showFeedback("error", "The server did not answer. Try again.");
    }).finally(function () {
      state.busy = false;
      load();
    });
  }
  function makeApprove(secretOfRequest, duration) {
    return function () {
      act("/api/approvals/approve", { secret: secretOfRequest, duration: duration }, "Approved.", "Could not approve.");
    };
  }
  function makeRevoke(id) {
    return function () {
      act("/api/approvals/revoke", { id: id }, "Approval revoked.", "Could not revoke.");
    };
  }

  // Asks for the request the link names. A 404 means the request was approved
  // or dropped, and a secret is never used twice, so the request is not asked
  // for again.
  function loadLinked() {
    return post("/api/approvals/request", { secret: secret }).then(function (result) {
      if (result.ok) {
        state.linkedRequest = result.data;
        state.linked = "found";
      } else if (result.status === 404) {
        state.linkedRequest = null;
        state.linked = "gone";
      } else {
        state.linked = "error";
      }
    }, function () {
      state.linked = "error";
    }).then(function () {
      // The list leaves out the linked call, so it is redrawn only when the
      // answer changes what it shows. The age check stays with the list poll, so
      // the grant buttons are not rebuilt twice in one round.
      if (state.loaded && signature() !== drawn) { render(); } else { renderLinked(); }
    });
  }

  function load() {
    if (state.loading) { return; }
    state.loading = true;
    var linked = secret === "" || state.linked === "gone" ? Promise.resolve() : loadLinked();
    var lists = fetch("/api/approvals", { cache: "no-store" }).then(function (response) {
      if (!response.ok) { throw new Error("Could not load approvals."); }
      return response.json();
    }).then(function (data) {
      state.pending = data.pending || [];
      state.grants = data.grants || [];
      state.loaded = true;
      state.loadError = false;
      if (needsRender()) { render(); }
    }).catch(function () {
      state.loaded = false;
      state.loadError = true;
      render();
    });
    // Neither request rejects, so this waits for both.
    Promise.all([lists, linked]).finally(function () { state.loading = false; });
  }

  render();
  load();
  setInterval(load, REFRESH_MS);
})();
</script>`;

export function serveApprovalsPage(response: http.ServerResponse, config: Config): void {
  const html = renderPageShell({
    title: "Approvals",
    content: APPROVALS_PAGE_CONTENT + APPROVALS_PAGE_SCRIPT,
    // The page is reached from Settings and has no main navigation item of its own,
    // so the Settings item is the one shown as active.
    nav: { active: "settings", model: config.model, uptime: getUptime() },
  });
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end(html);
}

export interface ApprovalRequestView {
  id: string;
  plugin: string;
  tool: string;
  // The name of the parameter the approval is scoped to, or null for a whole-tool
  // approval.
  parameter: string | null;
  scope: string | null;
  // The names and values of the call's parameters, each in full. A name has
  // only its zero-width and bidirectional characters written out, and is null
  // when the call's parameters are not an object. A value keeps its line breaks;
  // "escaped" holds the same value on one line, with every control and invisible
  // character written out, as the notification shows it.
  parameters: ApprovalParameter[];
  agentId: number;
  // Null when the agent that asked no longer exists.
  agentName: string | null;
  // Epoch milliseconds.
  createdAt: number;
}

export interface ApprovalGrantView {
  id: string;
  plugin: string;
  tool: string;
  // The name of the parameter the approval is scoped to, or null for a whole-tool
  // grant.
  parameter: string | null;
  // The exact value of the scope parameter, or null for a whole-tool grant.
  scope: string | null;
  duration: ApprovalDuration;
  // Epoch milliseconds, or null for a grant that never expires.
  expiresAt: number | null;
}

export interface ApprovalsResponse {
  pending: ApprovalRequestView[];
  grants: ApprovalGrantView[];
}

async function requestView(pool: Pool, request: PendingApprovalRequest): Promise<ApprovalRequestView> {
  const agent = await loadAgent(pool, request.agentId);
  return {
    id: request.id,
    plugin: request.plugin,
    tool: request.tool,
    parameter: request.parameter,
    scope: request.scope,
    parameters: describeApprovalParameters(request.parameters),
    agentId: request.agentId,
    agentName: agent === null ? null : agent.name,
    createdAt: request.createdAt,
  };
}

function grantView(grant: ApprovalGrant): ApprovalGrantView {
  return {
    id: grant.id,
    plugin: grant.plugin,
    tool: grant.tool,
    parameter: grant.parameter,
    scope: grant.scope,
    duration: grant.duration,
    expiresAt: grant.expiresAt,
  };
}

export async function handleGetApprovalsRequest(response: http.ServerResponse, pool: Pool): Promise<void> {
  try {
    const pending = listPendingApprovalRequests();
    const grants = listApprovalGrants();
    log.debug(`[stavrobot] handleGetApprovalsRequest: ${pending.length} pending request(s), ${grants.length} grant(s)`);
    const pendingViews = [];
    for (const request of pending) {
      pendingViews.push(await requestView(pool, request));
    }
    const body: ApprovalsResponse = { pending: pendingViews, grants: grants.map(grantView) };
    response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(JSON.stringify(body));
  } catch (error) {
    log.error("[stavrobot] Error handling approvals request:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: errorMessage }));
  }
}

async function readRequestBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    totalBytes += (chunk as Buffer).length;
    if (totalBytes > 64 * 1024) {
      request.destroy();
      throw new Error("Request body too large");
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

// Returns null when the body is not a JSON object, after answering the request with
// the matching error so the caller only has to return.
async function readJsonObject(request: http.IncomingMessage, response: http.ServerResponse): Promise<Record<string, unknown> | null> {
  const body = await readRequestBody(request);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Invalid JSON" }));
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Request body must be a JSON object" }));
    return null;
  }
  return parsed as Record<string, unknown>;
}

// Require a JSON content type. Approving lets a tool call run, so a cross-site HTML
// form must not be able to POST here: browsers cannot send this content type without
// a CORS preflight, which we never answer.
function rejectNonJson(request: http.IncomingMessage, response: http.ServerResponse): boolean {
  const contentType = request.headers["content-type"];
  const mediaType = typeof contentType === "string" ? contentType.split(";")[0].trim().toLowerCase() : "";
  if (mediaType === "application/json") {
    return false;
  }
  response.writeHead(415, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ error: "Content-Type must be application/json" }));
  return true;
}

function respondError(response: http.ServerResponse, status: number, error: string): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ error }));
}

function readId(body: Record<string, unknown>): string | null {
  return typeof body["id"] === "string" ? body["id"] : null;
}

function readSecret(body: Record<string, unknown>): string | null {
  return typeof body["secret"] === "string" ? body["secret"] : null;
}

// The web path to an approval. It takes the secret of the notification link and
// nothing else: a request id must not be enough here, because a page the agent
// published runs on this origin with the owner's login and can read every
// request id from GET /api/approvals. The secret is never logged and never put
// in an error text.
export async function handleApproveRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
  try {
    if (rejectNonJson(request, response)) {
      return;
    }
    const body = await readJsonObject(request, response);
    if (body === null) {
      return;
    }
    const secret = readSecret(body);
    if (secret === null) {
      respondError(response, 400, "'secret' must be a string");
      return;
    }
    const duration = body["duration"];
    // Checked here so that an unknown duration is a bad request, not the exception
    // approveWithSecret throws, and so that it is never reached with a value
    // outside the four it knows.
    if (!isApprovalDuration(duration)) {
      respondError(response, 400, `Unknown approval duration "${String(duration)}". It must be one of: once, hour, day, always.`);
      return;
    }
    log.info(`[stavrobot] approvals: approve request as ${duration}`);
    const result = await approveWithSecret(secret, duration);
    if (!result.approved) {
      respondError(response, 404, "This request is no longer waiting.");
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(JSON.stringify({ approved: true }));
  } catch (error) {
    log.error("[stavrobot] Error handling approve request:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    respondError(response, 500, errorMessage);
  }
}

// Returns the one pending request that a secret belongs to, in the form of the
// list, for the approvals page to show it with its approve buttons. The secret
// travels in the body of this POST and in no query string or path, because
// those end up in request logs. The secret itself is never part of the answer.
export async function handleApprovalRequestLookup(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  pool: Pool,
): Promise<void> {
  try {
    if (rejectNonJson(request, response)) {
      return;
    }
    const body = await readJsonObject(request, response);
    if (body === null) {
      return;
    }
    const secret = readSecret(body);
    if (secret === null) {
      respondError(response, 400, "'secret' must be a string");
      return;
    }
    const pending = findPendingApprovalRequest(secret);
    if (pending === null) {
      log.info("[stavrobot] approvals: request asked for with a secret that matches no pending request");
      respondError(response, 404, "This request is no longer waiting.");
      return;
    }
    const view = await requestView(pool, pending);
    response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(JSON.stringify(view));
  } catch (error) {
    log.error("[stavrobot] Error handling approval request lookup:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    respondError(response, 500, errorMessage);
  }
}

export async function handleRevokeRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
  try {
    if (rejectNonJson(request, response)) {
      return;
    }
    const body = await readJsonObject(request, response);
    if (body === null) {
      return;
    }
    const id = readId(body);
    if (id === null) {
      respondError(response, 400, "'id' must be a string");
      return;
    }
    log.info(`[stavrobot] approvals: revoke request for grant ${id}`);
    const result = revoke(id);
    if (!result.revoked) {
      respondError(response, 404, "That approval no longer exists.");
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ revoked: true }));
  } catch (error) {
    log.error("[stavrobot] Error handling revoke request:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    respondError(response, 500, errorMessage);
  }
}
