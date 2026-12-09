import http from "http";
import { deletePluginApprovals } from "./approvals.js";
import type { Config } from "./config.js";
import { log } from "./log.js";
import { internalFetch } from "./internal-fetch.js";
import { renderPageShell } from "./shell.js";
import { getUptime } from "./uptime.js";

const PLUGIN_RUNNER_BASE_URL = "http://plugin-runner:3003";

async function readRequestBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The plugin name in a JSON body that the plugin-runner accepted, which is the
// request body of a remove or the answer to an install. A body the plugin-runner
// accepted always names the plugin; one that does not is reported as an error
// instead of being skipped, because the grants of the name would otherwise
// carry over to a plugin installed later.
function pluginNameIn(jsonText: string): string {
  const name = (JSON.parse(jsonText) as Record<string, unknown>)["name"];
  if (typeof name !== "string") {
    throw new Error("The plugin-runner's answer does not name the plugin, so the approvals of that plugin name could not be deleted.");
  }
  return name;
}

export type PluginConfigFieldType = "secret" | "text" | "boolean" | "number" | "select";

export interface PluginConfigFieldSchema {
  description: string;
  required: boolean;
  type: PluginConfigFieldType;
  options?: string[];
}

function resolveConfigFieldType(rawType: unknown): PluginConfigFieldType {
  if (rawType === "text" || rawType === "boolean" || rawType === "number" || rawType === "select") {
    return rawType;
  }
  // Defence in depth: the plugin-runner already resolves unknown types to
  // secret, so anything unexpected here must be treated as secret too.
  return "secret";
}

function resolveConfigFieldOptions(rawOptions: unknown): string[] | null {
  if (
    Array.isArray(rawOptions) &&
    rawOptions.length > 0 &&
    // An empty option would collide with the "not set" placeholder.
    rawOptions.every((option) => typeof option === "string" && option.length > 0)
  ) {
    return rawOptions as string[];
  }
  return null;
}

export interface PluginConfigProxyResponse {
  schema: Record<string, PluginConfigFieldSchema>;
  set: Record<string, boolean>;
  values: Record<string, unknown>;
}

export async function handlePluginsListRequest(
  response: http.ServerResponse,
): Promise<void> {
  log.debug("[stavrobot] handlePluginsListRequest: proxying GET /bundles");
  const pluginResponse = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/bundles`);
  const body = await pluginResponse.text();
  log.debug("[stavrobot] handlePluginsListRequest: response status", pluginResponse.status);
  response.writeHead(pluginResponse.status, { "Content-Type": "application/json" });
  response.end(body);
}

export async function handlePluginDetailRequest(
  response: http.ServerResponse,
  pluginName: string,
): Promise<void> {
  log.debug("[stavrobot] handlePluginDetailRequest: proxying GET /bundles/:name for", pluginName);
  const pluginResponse = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/bundles/${encodeURIComponent(pluginName)}`);
  const body = await pluginResponse.text();
  log.debug("[stavrobot] handlePluginDetailRequest: response status", pluginResponse.status);
  response.writeHead(pluginResponse.status, { "Content-Type": "application/json" });
  response.end(body);
}

// The plugin-runner returns config values that may contain secrets. The browser
// must never receive them: this proxy rewrites the response to report, per key,
// only whether a value is set, plus the (non-secret) manifest schema. Fields
// whose resolved type is not `secret` are explicitly non-sensitive, so their
// saved values are included for editing in the settings UI. The configure
// endpoint still accepts values and merges them server-side.
export async function handlePluginConfigRequest(
  response: http.ServerResponse,
  pluginName: string,
  password: string | undefined,
): Promise<void> {
  if (password === undefined) {
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Server password not configured; cannot proxy config request." }));
    return;
  }
  log.debug("[stavrobot] handlePluginConfigRequest: proxying GET /bundles/:name/config for", pluginName);
  const pluginResponse = await internalFetch(
    `${PLUGIN_RUNNER_BASE_URL}/bundles/${encodeURIComponent(pluginName)}/config`,
  );
  const body = await pluginResponse.text();
  log.debug("[stavrobot] handlePluginConfigRequest: response status", pluginResponse.status);

  if (!pluginResponse.ok) {
    response.writeHead(pluginResponse.status, { "Content-Type": "application/json" });
    response.end(body);
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    response.writeHead(502, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Invalid response from plugin-runner." }));
    return;
  }

  const schemaSource = isRecord(parsed) && isRecord(parsed["schema"]) ? parsed["schema"] : {};
  const valuesSource = isRecord(parsed) && isRecord(parsed["values"]) ? parsed["values"] : {};

  // Rebuild the schema from known fields only. In particular, drop the
  // manifest's `default`, which may in principle hold a sensitive value. The
  // plugin-runner resolves the legacy `secret` flag to a `type` before sending
  // this, but an unknown or malformed type is downgraded to secret here too.
  const schema: Record<string, PluginConfigFieldSchema> = {};
  for (const [key, entry] of Object.entries(schemaSource)) {
    if (!isRecord(entry)) {
      continue;
    }
    let type = resolveConfigFieldType(entry["type"]);
    const options = type === "select" ? resolveConfigFieldOptions(entry["options"]) : null;
    // A select without usable options cannot be rendered as a drop-down.
    if (type === "select" && options === null) {
      type = "secret";
    }
    const field: PluginConfigFieldSchema = {
      description: typeof entry["description"] === "string" ? entry["description"] : "",
      required: entry["required"] === true,
      type,
    };
    if (type === "select" && options !== null) {
      field.options = options;
    }
    schema[key] = field;
  }

  const set: Record<string, boolean> = {};
  const values: Record<string, unknown> = {};
  for (const key of Object.keys(schema)) {
    const isSet = Object.prototype.hasOwnProperty.call(valuesSource, key);
    set[key] = isSet;
    if (isSet && schema[key].type !== "secret") {
      values[key] = valuesSource[key];
    }
  }

  const result: PluginConfigProxyResponse = { schema, set, values };
  response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(result));
}

export async function handlePluginInstallRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const body = await readRequestBody(request);
  log.debug("[stavrobot] handlePluginInstallRequest: proxying POST /install");
  const pluginResponse = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  const responseBody = await pluginResponse.text();
  // A plugin installed under a name that was used before starts with no grant
  // and no pending request. Only a successful install replaces the plugin of
  // that name, so the grants are deleted only then.
  if (pluginResponse.status === 200) {
    // The only catch in this handler. These handlers run unawaited with nothing
    // behind them, so an error here would be an unhandled rejection and the
    // browser would wait for an answer that never comes. The cleanup reads the
    // approvals file, which the owner may edit by hand, so it can throw after
    // the plugin-runner has already installed the plugin. The owner must then
    // hear that the plugin is installed but that its earlier approvals may
    // still be in place.
    try {
      deletePluginApprovals(pluginNameIn(responseBody));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log.error(`[stavrobot] handlePluginInstallRequest: plugin installed, but its approvals were not deleted: ${reason}`);
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: `The plugin was installed, but its approvals could not be deleted: ${reason}. Remove any approval of this plugin name on the Approvals page before you use it.` }));
      return;
    }
  }
  log.debug("[stavrobot] handlePluginInstallRequest: response status", pluginResponse.status);
  response.writeHead(pluginResponse.status, { "Content-Type": "application/json" });
  response.end(responseBody);
}

export async function handlePluginAddMcpRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  // Require a JSON content type. Adding an MCP server can start a command, so a
  // cross-site HTML form must not be able to POST here: browsers cannot send
  // this content type without a CORS preflight, which we never answer.
  const contentType = request.headers["content-type"];
  const mediaType = typeof contentType === "string" ? contentType.split(";")[0].trim().toLowerCase() : "";
  if (mediaType !== "application/json") {
    response.writeHead(415, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Content-Type must be application/json" }));
    return;
  }

  const body = await readRequestBody(request);
  log.debug("[stavrobot] handlePluginAddMcpRequest: proxying POST /add-mcp");
  const pluginResponse = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/add-mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  const responseBody = await pluginResponse.text();
  log.debug("[stavrobot] handlePluginAddMcpRequest: response status", pluginResponse.status);
  response.writeHead(pluginResponse.status, { "Content-Type": "application/json" });
  response.end(responseBody);
}

export async function handlePluginUpdateRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const body = await readRequestBody(request);
  log.debug("[stavrobot] handlePluginUpdateRequest: proxying POST /update");
  const pluginResponse = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/update`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  const responseBody = await pluginResponse.text();
  log.debug("[stavrobot] handlePluginUpdateRequest: response status", pluginResponse.status);
  response.writeHead(pluginResponse.status, { "Content-Type": "application/json" });
  response.end(responseBody);
}

export async function handlePluginRemoveRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const body = await readRequestBody(request);
  log.debug("[stavrobot] handlePluginRemoveRequest: proxying POST /remove");
  const pluginResponse = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/remove`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  const responseBody = await pluginResponse.text();
  // The grants and pending requests of a removed plugin are deleted, so a
  // plugin installed later under the same name starts with none. A failed
  // remove leaves the plugin installed, and its grants belong to it.
  if (pluginResponse.status === 200) {
    // See handlePluginInstallRequest for why this one call is caught here.
    try {
      deletePluginApprovals(pluginNameIn(body));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log.error(`[stavrobot] handlePluginRemoveRequest: plugin removed, but its approvals were not deleted: ${reason}`);
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: `The plugin was removed, but its approvals could not be deleted: ${reason}. Remove any approval of this plugin name on the Approvals page before you install a plugin under the same name.` }));
      return;
    }
  }
  log.debug("[stavrobot] handlePluginRemoveRequest: response status", pluginResponse.status);
  response.writeHead(pluginResponse.status, { "Content-Type": "application/json" });
  response.end(responseBody);
}

export async function handlePluginConfigureRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const body = await readRequestBody(request);
  log.debug("[stavrobot] handlePluginConfigureRequest: proxying POST /configure");
  const pluginResponse = await internalFetch(`${PLUGIN_RUNNER_BASE_URL}/configure`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  const responseBody = await pluginResponse.text();
  log.debug("[stavrobot] handlePluginConfigureRequest: response status", pluginResponse.status);
  response.writeHead(pluginResponse.status, { "Content-Type": "application/json" });
  response.end(responseBody);
}

function buildPluginsContent(): string {
  return `<div style="display: flex; align-items: flex-start; justify-content: space-between; gap: 16px" data-add-header-row data-add-inert>
  <div class="sb-desktop-only">
    <h1 class="sb-h1">Plugins</h1>
    <p style="margin: 6px 0 0; color: var(--muted); font-size: 14px">Plugins give Stavrobot tools. Install one from a git repository or add an MCP server.</p>
  </div>
  <button class="sb-btn sb-btn-primary" type="button" data-open-add-plugin style="margin-left: auto; flex: none"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"></path></svg>Add plugin</button>
</div>
<span class="sb-feedback" data-page-feedback role="status"></span>

<div class="sb-add-overlay" data-add-overlay hidden>
  <div class="sb-scrim" data-add-close></div>
  <div data-add-dialog></div>
</div>

<div class="sb-plugins-layout" data-add-inert>
  <section class="sb-card" id="installed-card" style="overflow: hidden" aria-labelledby="installed-heading">
    <div class="sb-card-h"><h2 class="sb-h2" id="installed-heading">Installed</h2><span class="sb-badge sb-badge-solid" data-count-badge>0</span></div>
    <div data-plugin-filter-wrap hidden><div style="padding: 8px; border-bottom: 1px solid var(--border)"><div class="sb-search"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-4-4"></path></svg><input class="sb-input" type="search" data-plugin-filter placeholder="Filter plugins and tools" style="height: 32px" aria-label="Filter plugins"></div></div></div>
    <div data-list-body><div class="sb-state"><span class="sb-spinner sb-spinner-lg" style="color: var(--muted)"></span><strong>Loading plugins...</strong></div></div>
  </section>
  <section class="sb-card sb-detail-card" id="plugin-detail" hidden></section>
</div>

<div class="sb-confirm-mobile" data-confirm-mobile hidden>
  <div class="sb-confirm-scrim" data-confirm-cancel></div>
  <div class="sb-sheet" role="dialog" aria-modal="true" aria-labelledby="confirm-title-mobile">
    <div class="sb-sheet-grip"></div>
    <strong id="confirm-title-mobile" style="font-size: 17px" data-confirm-title></strong>
    <p class="sb-muted" style="margin: 0; font-size: 15px">Stavrobot loses its tools and its saved settings. You cannot undo this.</p>
    <span class="sb-feedback" data-confirm-feedback role="alert"></span>
    <button class="sb-btn sb-btn-danger-fill sb-btn-lg sb-btn-block" type="button" data-confirm-delete>Delete plugin</button>
    <button class="sb-btn sb-btn-secondary sb-btn-lg sb-btn-block" type="button" data-confirm-cancel>Cancel</button>
  </div>
</div>

<script>
(function () {
  var LIST_URL = "/api/settings/plugins/list";
  var CONFIGURE_URL = "/api/settings/plugins/configure";
  var UPDATE_URL = "/api/settings/plugins/update";
  var REMOVE_URL = "/api/settings/plugins/remove";
  var INSTALL_URL = "/api/settings/plugins/install";
  var ADD_MCP_URL = "/api/settings/plugins/add-mcp";

  var state = { plugins: [], selectedName: null, mobileShowDetail: false, confirmName: null, addKind: "git", addServerKind: "local", addBusy: false };
  var mobileQuery = window.matchMedia("(max-width: 768px)");
  var DETAIL_HISTORY_STATE = { pluginDetail: true };
  // history.back() is asynchronous, so a removal request stays "pending" until
  // its popstate lands. This prevents duplicate back() calls and lets a detail
  // reopened in the meantime keep a fresh marker.
  var detailHistoryPending = false;
  var detailHistoryReopened = false;
  var listScrollY = 0;
  var addReturnFocus = null;
  var addRequestId = 0;

  var listBody = document.querySelector("[data-list-body]");
  var pluginFilterWrap = document.querySelector("[data-plugin-filter-wrap]");
  var pluginFilter = document.querySelector("[data-plugin-filter]");
  var countBadge = document.querySelector("[data-count-badge]");
  var listCard = document.getElementById("installed-card");
  var detailCard = document.getElementById("plugin-detail");
  var confirmMobile = document.querySelector("[data-confirm-mobile]");
  var addOverlay = document.querySelector("[data-add-overlay]");
  var addDialog = document.querySelector("[data-add-dialog]");
  var addHeaderRow = document.querySelector("[data-add-header-row]");
  var shellHeader = document.querySelector(".sb-page > .sb-m-header");
  var mobileHeading = shellHeader ? shellHeader.querySelector("h1") : null;
  var originalHeading = mobileHeading ? mobileHeading.textContent : "Plugins";

  var CHECK = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10"></path></svg>';
  var CHECK_SM = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10"></path></svg>';
  var ERROR = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v5M12 16v.5"></path></svg>';
  var ERROR_SM = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v5M12 16v.5"></path></svg>';
  var CHEV = '<svg class="sb-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"></path></svg>';
  var SELECT_CHEV = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"></path></svg>';
  var SEARCH = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-4-4"></path></svg>';
  var UPDATE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"></path></svg>';
  var TRASH = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"></path></svg>';
  var BACK = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 12H5M11 6l-6 6 6 6"></path></svg>';
  var CLOSE = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"></path></svg>';
  var SPINNER = '<span class="sb-spinner"></span>';

  function esc(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function findPlugin(name) {
    for (var i = 0; i < state.plugins.length; i++) {
      if (state.plugins[i].name === name) {
        return state.plugins[i];
      }
    }
    return null;
  }

  function fetchJson(url, options) {
    return fetch(url, options).then(function (response) {
      return response.json().then(function (data) {
        return { ok: response.ok, status: response.status, data: data };
      });
    });
  }

  function fetchDetail(name) {
    return fetchJson("/api/settings/plugins/" + encodeURIComponent(name) + "/detail");
  }

  function fetchConfig(name) {
    return fetchJson("/api/settings/plugins/" + encodeURIComponent(name) + "/config");
  }

  function permissionMode(plugin) {
    var permissions = plugin.permissions || [];
    if (permissions.length === 1 && permissions[0] === "*") {
      return "all";
    }
    if (permissions.length === 0) {
      return "none";
    }
    return "selected";
  }

  function selectedToolCount(plugin) {
    var permissions = plugin.permissions || [];
    var tools = plugin.tools || [];
    var count = 0;
    for (var i = 0; i < tools.length; i++) {
      if (permissions.indexOf(tools[i].name) !== -1) {
        count++;
      }
    }
    return count;
  }

  function missingRequired(plugin) {
    var schema = plugin.schema || {};
    var set = plugin.set || {};
    var missing = 0;
    for (var key in schema) {
      if (Object.prototype.hasOwnProperty.call(schema, key) && schema[key].required && !set[key]) {
        missing++;
      }
    }
    return missing;
  }

  function permissionStatusHtml(plugin) {
    var mode = permissionMode(plugin);
    if (mode === "all") {
      return '<span class="sb-status is-on" style="font-size: 12px"><span class="sb-dot sb-dot-on"></span>All tools</span>';
    }
    if (mode === "none") {
      return '<span class="sb-status is-err" style="font-size: 12px"><span class="sb-dot sb-dot-err"></span>No tools</span>';
    }
    return '<span class="sb-status is-warn" style="font-size: 12px"><span class="sb-dot sb-dot-warn"></span>Selected tools (' + selectedToolCount(plugin) + " of " + (plugin.tools || []).length + ")</span>";
  }

  function firstMatchingTool(plugin, query) {
    var tools = plugin.tools || [];
    for (var i = 0; i < tools.length; i++) {
      if (String(tools[i].name).toLowerCase().indexOf(query) !== -1) {
        return tools[i].name;
      }
    }
    return null;
  }

  function pluginFilterQuery() {
    return pluginFilter ? pluginFilter.value.trim() : "";
  }

  // renderList() and the arrow-key handler share this so the keyboard never
  // lands on a plugin the filter has hidden.
  function filteredPlugins() {
    var query = pluginFilterQuery().toLowerCase();
    var matches = [];
    for (var i = 0; i < state.plugins.length; i++) {
      var plugin = state.plugins[i];
      if (query === "" || plugin.name.toLowerCase().indexOf(query) !== -1) {
        matches.push({ plugin: plugin, matchedTool: null });
        continue;
      }
      var matchedTool = firstMatchingTool(plugin, query);
      if (matchedTool !== null) {
        matches.push({ plugin: plugin, matchedTool: matchedTool });
      }
    }
    return matches;
  }

  function renderList() {
    if (countBadge) {
      countBadge.textContent = String(state.plugins.length);
    }
    if (!listBody) {
      return;
    }
    if (pluginFilterWrap) {
      pluginFilterWrap.hidden = state.plugins.length === 0;
    }
    if (state.plugins.length === 0) {
      listBody.innerHTML = '<div class="sb-state"><div class="sb-state-icon"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0zM12 17v5"></path></svg></div><strong>No plugins installed</strong><p>Use Add plugin to install one.</p></div>';
      return;
    }
    var matches = filteredPlugins();
    var html = "";
    for (var i = 0; i < matches.length; i++) {
      html += listItemHtml(matches[i].plugin, matches[i].matchedTool);
    }
    if (matches.length === 0) {
      html = '<div class="sb-state"><strong>No plugins match</strong><p>No plugin or tool name contains "' + esc(pluginFilterQuery()) + '".</p></div>';
    }
    listBody.innerHTML = html;
  }

  function listItemHtml(plugin, matchedTool) {
    var isActive = plugin.name === state.selectedName && (!mobileQuery.matches || state.mobileShowDetail);
    var badge = plugin.type === "mcp"
      ? '<span class="sb-badge" style="margin-left: 6px">mcp</span>'
      : plugin.editable
        ? '<span class="sb-badge sb-badge-accent" style="margin-left: 6px">editable</span>'
        : '<span class="sb-badge" style="margin-left: 6px">git</span>';
    var notConfigured = missingRequired(plugin) > 0
      ? '<span class="sb-status is-err" style="font-size: 12px">Not configured</span>'
      : "";
    var matchedToolHtml = matchedTool
      ? '<span class="sb-muted" style="font-size: 12px">Tool: <span class="sb-mono">' + esc(matchedTool) + "</span></span>"
      : "";
    var subStyle = notConfigured || matchedToolHtml ? ' style="display: flex; gap: 10px"' : "";
    return '<button class="sb-list-item' + (isActive ? " is-active" : "") + '" type="button" data-name="' + esc(plugin.name) + '"' + (isActive ? ' aria-current="true"' : "") + ">"
      + '<span class="sb-list-item-main"><span>' + esc(plugin.name) + " " + badge + "</span>"
      + '<span class="sb-list-item-sub"' + subStyle + ">" + permissionStatusHtml(plugin) + notConfigured + matchedToolHtml + "</span></span>"
      + CHEV + "</button>";
  }

  function settingsStatusHtml(plugin) {
    var missing = missingRequired(plugin);
    if (missing > 0) {
      var noun = missing === 1 ? "field is" : "fields are";
      return '<span class="sb-status is-err sb-small"><span class="sb-dot sb-dot-err"></span>Not configured: ' + missing + " required " + noun + " missing</span>";
    }
    return '<span class="sb-status is-on sb-small"><span class="sb-dot sb-dot-on"></span>Configured</span>';
  }

  function configValueText(value) {
    return typeof value === "string" ? value : JSON.stringify(value);
  }

  function configFieldType(field) {
    var type = field ? field.type : null;
    if (type === "text" || type === "boolean" || type === "number" || type === "select") {
      return type;
    }
    return "secret";
  }

  function configFieldHtml(key, field, isSet, value) {
    var type = configFieldType(field);
    var requiredBadge = field.required ? '<span class="sb-req">Required</span>' : '<span class="sb-opt">(optional)</span>';
    var hint = field.description ? '<span class="sb-hint">' + esc(field.description) + "</span>" : "";
    var label = esc(key) + " " + requiredBadge;
    var errorId = "cfge-" + esc(key);
    var invalid = Boolean(field.required) && !isSet;
    var invalidClass = invalid ? " is-invalid" : "";
    var invalidAttributes = invalid ? ' aria-invalid="true" aria-describedby="' + errorId + '"' : "";
    var errorHtml = invalid ? '<span id="' + errorId + '" class="sb-field-error">' + ERROR_SM + "Required. The plugin does not work until this is set.</span>" : "";
    if (type === "text" || type === "number") {
      return '<div class="sb-field" data-field="' + esc(key) + '">'
        + '<label for="cfg-' + esc(key) + '">' + label + "</label>"
        + '<input id="cfg-' + esc(key) + '" class="sb-input sb-mono' + invalidClass + '" type="' + type + '" data-config-input="' + esc(key) + '"'
        + (type === "number" ? ' step="any"' : "")
        + ' value="' + esc(isSet ? configValueText(value) : "") + '"'
        + invalidAttributes
        + ' placeholder="' + esc(field.description) + '">'
        + errorHtml + hint + "</div>";
    }
    if (type === "boolean") {
      return '<div class="sb-field" data-field="' + esc(key) + '">'
        + '<label class="sb-check"><input class="sb-checkbox" type="checkbox" data-config-input="' + esc(key) + '"'
        + (isSet && value === true ? " checked" : "")
        + invalidAttributes + "><span>" + label + "</span></label>"
        + errorHtml + hint + "</div>";
    }
    if (type === "select") {
      var options = Array.isArray(field.options) ? field.options : [];
      var currentValue = isSet && typeof value === "string" ? value : "";
      var optionHtml = "";
      // An unset or stale value must not silently select the first option.
      if (options.indexOf(currentValue) === -1) {
        optionHtml += '<option value="" selected>Not set</option>';
      }
      for (var optionIndex = 0; optionIndex < options.length; optionIndex++) {
        optionHtml += '<option value="' + esc(options[optionIndex]) + '"'
          + (options[optionIndex] === currentValue ? " selected" : "") + ">"
          + esc(options[optionIndex]) + "</option>";
      }
      return '<div class="sb-field" data-field="' + esc(key) + '">'
        + '<label for="cfg-' + esc(key) + '">' + label + "</label>"
        + '<div class="sb-select-wrap"><select id="cfg-' + esc(key) + '" class="sb-input' + invalidClass + '" data-config-input="' + esc(key) + '"'
        + invalidAttributes + ">" + optionHtml + "</select>" + SELECT_CHEV + "</div>"
        + errorHtml + hint + "</div>";
    }
    if (isSet) {
      return '<div class="sb-field" data-field="' + esc(key) + '">'
        + '<span class="sb-field-label">' + label + "</span>"
        + '<div class="sb-secret" data-secret><span class="sb-status is-on" style="font-size: 13px">' + CHECK_SM + "Set</span>"
        + '<span class="sb-dots">\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022</span>'
        + '<button class="sb-btn sb-btn-ghost sb-btn-sm" type="button" data-replace="' + esc(key) + '">Replace</button></div>'
        + hint + "</div>";
    }
    if (field.required) {
      return '<div class="sb-field" data-field="' + esc(key) + '">'
        + '<label for="cfg-' + esc(key) + '">' + label + "</label>"
        + '<input id="cfg-' + esc(key) + '" class="sb-input sb-mono is-invalid" type="text" data-config-input="' + esc(key) + '" placeholder="Not set: ' + esc(field.description) + '"'
        + invalidAttributes + ">"
        + errorHtml + "</div>";
    }
    return '<div class="sb-field" data-field="' + esc(key) + '">'
      + '<span class="sb-field-label">' + label + "</span>"
      + '<div class="sb-secret" data-secret><span class="sb-status is-off" style="font-size: 13px">Not set</span>'
      + '<span class="sb-dots"></span>'
      + '<button class="sb-btn sb-btn-ghost sb-btn-sm" type="button" data-replace="' + esc(key) + '">Set value</button></div>'
      + hint + "</div>";
  }

  function settingsSectionHtml(plugin) {
    var schema = plugin.schema || {};
    var set = plugin.set || {};
    var values = plugin.values || {};
    var fields = "";
    for (var key in schema) {
      if (Object.prototype.hasOwnProperty.call(schema, key)) {
        fields += configFieldHtml(key, schema[key], Boolean(set[key]), values[key]);
      }
    }
    return '<div class="sb-detail-sec" data-settings-section>'
      + '<div class="sb-sec-h"><h3 class="sb-h3">Settings</h3>' + settingsStatusHtml(plugin) + "</div>"
      + fields
      + '<div class="sb-controls-row"><button class="sb-btn sb-btn-primary" type="button" data-save-settings disabled>Save settings</button><span class="sb-hint">Secret values are never shown again. Use Replace to change one.</span></div>'
      + "</div>";
  }

  function toolRowsHtml(plugin) {
    var tools = plugin.tools || [];
    var permissions = plugin.permissions || [];
    var mode = permissionMode(plugin);
    var html = "";
    for (var i = 0; i < tools.length; i++) {
      var tool = tools[i];
      var checked = mode === "all" || (mode === "selected" && permissions.indexOf(tool.name) !== -1);
      html += '<label class="sb-check" data-tool-row="' + esc(tool.name) + '">'
        + '<input class="sb-checkbox" type="checkbox" data-tool="' + esc(tool.name) + '"' + (checked ? " checked" : "") + ">"
        + '<span><span class="sb-mono" style="display: block">' + esc(tool.name) + "</span>";
      if (tool.description) {
        html += '<span class="sb-muted sb-small">' + esc(tool.description) + "</span>";
      }
      html += "</span></label>";
    }
    return html;
  }

  function permissionsSectionHtml(plugin) {
    var mode = permissionMode(plugin);
    var tools = plugin.tools || [];
    var many = tools.length > 8;
    var html = '<div class="sb-detail-sec" data-perm-section>'
      + '<h3 class="sb-h3">Permissions</h3>'
      + '<div class="sb-field" style="width: 300px"><label for="perm-select">Agents can use</label>'
      + '<div class="sb-select-wrap"><select class="sb-input" id="perm-select" data-perm-select>'
      + '<option value="all"' + (mode === "all" ? " selected" : "") + ">All tools</option>"
      + '<option value="selected"' + (mode === "selected" ? " selected" : "") + ">Selected tools</option>"
      + '<option value="none"' + (mode === "none" ? " selected" : "") + ">No tools</option>"
      + "</select>" + SELECT_CHEV + "</div></div>"
      + '<div class="sb-checklist' + (mode === "selected" ? "" : " is-readonly") + '" data-checklist>'
      + '<div class="sb-checklist-h" data-checklist-h><label class="sb-check" style="font-weight: 500"><input class="sb-checkbox" type="checkbox" data-select-all>Select all</label><span class="sb-muted" data-count></span></div>';
    if (many) {
      html += '<div data-filter-wrap' + (mode === "selected" ? "" : " hidden") + '><div style="padding: 8px; border-bottom: 1px solid var(--border)"><div class="sb-search">' + SEARCH + '<input class="sb-input" type="search" data-filter placeholder="Filter ' + tools.length + ' tools" style="height: 32px" aria-label="Filter tools"></div></div></div>';
    }
    html += '<div class="sb-checklist-body" data-checklist-body>' + toolRowsHtml(plugin) + "</div></div>"
      + '<div class="sb-controls-row"><button class="sb-btn sb-btn-primary" type="button" data-save-permissions>Save permissions</button><span class="sb-feedback" data-perm-feedback role="status"></span></div>'
      + '<span class="sb-hint">With "All tools" or "No tools", the list shows the tools without checkboxes.</span>'
      + "</div>";
    return html;
  }

  function dangerZoneHtml(plugin) {
    return '<div class="sb-danger-zone"><div><strong>Delete this plugin</strong><span>Stavrobot loses its tools and its saved settings. You cannot undo this.</span></div>'
      + '<div class="sb-confirm"><button class="sb-btn sb-btn-danger" type="button" data-delete>' + TRASH + "Delete</button>"
      + '<div class="sb-popover sb-confirm-pop" data-confirm-pop role="dialog" aria-modal="true" aria-labelledby="confirm-title-desktop" hidden>'
      + '<strong id="confirm-title-desktop" data-confirm-title></strong>'
      + "<p>Stavrobot loses its tools and its saved settings. You cannot undo this.</p>"
      + '<span class="sb-feedback" data-confirm-feedback role="alert"></span>'
      + '<div class="sb-actions"><button class="sb-btn sb-btn-secondary sb-btn-sm" type="button" data-confirm-cancel>Cancel</button><button class="sb-btn sb-btn-danger-fill sb-btn-sm" type="button" data-confirm-delete>Delete</button></div>'
      + "</div></div></div>";
  }

  function detailHtml(plugin) {
    var tools = plugin.tools || [];
    var schema = plugin.schema || {};
    var badge = plugin.type === "mcp"
      ? '<span class="sb-badge">mcp</span>'
      : plugin.editable
        ? '<span class="sb-badge sb-badge-accent">editable</span>'
        : '<span class="sb-badge">git</span>';
    var updateButton = plugin.editable
      ? ""
      : '<button class="sb-btn sb-btn-secondary" type="button" data-update>' + UPDATE + "Update</button>";
    var mobileUpdateButton = plugin.editable
      ? ""
      : '<button class="sb-btn sb-btn-secondary sb-btn-lg sb-btn-block" type="button" data-update>' + UPDATE + "Update</button>";
    var html = '<div class="sb-card-h sb-detail-h">'
      + '<div class="sb-detail-title"><h2 class="sb-h2" style="font-size: 22px">' + esc(plugin.name) + "</h2>" + badge + "</div>"
      + '<div style="display: flex; align-items: center; gap: 12px"><span class="sb-feedback" data-detail-feedback role="status"></span>' + updateButton + "</div>"
      + "</div>"
      + '<div class="sb-detail-b">';
    if (plugin.description) {
      html += '<p style="margin: 0; max-width: 720px">' + esc(plugin.description) + "</p>";
    }
    // The value comes from a file the plugin user owns, so only an http(s) URL
    // may become a link; anything else (javascript:, data:, a stray protocol
    // relative URL) is rendered as text rather than put in an href. SSH and
    // git URLs are text anyway, since the browser cannot open them. This page
    // is a template literal, so the check avoids regular expressions: a
    // backslash escape in them would be eaten before the browser sees it.
    if (plugin.repository) {
      var repository = esc(plugin.repository);
      var isWebUrl = plugin.repository.indexOf("https://") === 0 || plugin.repository.indexOf("http://") === 0;
      html += isWebUrl
        ? '<p style="margin: 0"><a class="sb-mono" href="' + repository + '" target="_blank" rel="noopener noreferrer">' + repository + "</a></p>"
        : '<p style="margin: 0"><code class="sb-mono">' + repository + "</code></p>";
    }
    // On mobile the header row is hidden, so the action block lives in the body
    // directly under the description. Editable plugins have no Update button, but
    // the feedback span still needs a mobile home.
    html += '<div class="sb-detail-mobile-actions">'
      + mobileUpdateButton
      + '<span class="sb-feedback" data-detail-feedback role="status"></span>'
      + "</div>";
    if (plugin.error) {
      html += '<span class="sb-feedback is-error" role="status" style="margin: 0">' + ERROR + esc(plugin.error) + "</span>";
    }
    if (tools.length === 0) {
      html += '<div class="sb-detail-sec"><h3 class="sb-h3">Tools (0)</h3><div class="sb-state" style="padding: 20px; border: 1px dashed var(--border-strong); border-radius: 10px"><strong style="font-size: 14px">This plugin has no tools</strong><p style="font-size: 13px">Agents cannot call it, so it has no permissions.</p></div></div>';
    }
    if (Object.keys(schema).length > 0) {
      html += settingsSectionHtml(plugin);
    }
    if (tools.length > 0) {
      html += permissionsSectionHtml(plugin);
    }
    html += dangerZoneHtml(plugin) + "</div>";
    return html;
  }

  function renderDetail() {
    var plugin = findPlugin(state.selectedName);
    if (!plugin) {
      detailCard.innerHTML = "";
      return;
    }
    detailCard.innerHTML = detailHtml(plugin);
    updateSettingsDirty();
    applyPermissionMode();
  }

  function updateView() {
    var plugin = findPlugin(state.selectedName);
    // The tab bar is rendered after this script, so look it up lazily.
    var tabbar = document.querySelector(".sb-tabbar");
    if (mobileQuery.matches) {
      var showDetail = state.mobileShowDetail && plugin !== null;
      listCard.hidden = showDetail;
      detailCard.hidden = !showDetail;
      if (addHeaderRow) {
        addHeaderRow.hidden = showDetail;
      }
      if (showDetail) {
        setMobileHeaderDetail(plugin.name);
      } else {
        resetMobileHeader();
      }
      if (tabbar) {
        tabbar.hidden = showDetail;
      }
    } else {
      listCard.hidden = false;
      detailCard.hidden = plugin === null;
      if (addHeaderRow) {
        addHeaderRow.hidden = false;
      }
      resetMobileHeader();
      if (tabbar) {
        tabbar.hidden = false;
      }
    }
  }

  function setMobileHeaderDetail(name) {
    if (!shellHeader) {
      return;
    }
    if (mobileHeading) {
      mobileHeading.textContent = name;
    }
    var logo = shellHeader.querySelector(".sb-logo");
    if (logo) {
      logo.hidden = true;
    }
    var pill = shellHeader.querySelector(".sb-pill");
    if (pill) {
      pill.hidden = true;
    }
    var back = shellHeader.querySelector("[data-back]");
    if (!back) {
      back = document.createElement("button");
      back.type = "button";
      back.className = "sb-btn sb-btn-ghost sb-btn-icon sb-btn-lg";
      back.setAttribute("data-back", "");
      back.setAttribute("aria-label", "Back to plugins");
      back.innerHTML = BACK;
      shellHeader.insertBefore(back, shellHeader.firstChild);
    }
  }

  function resetMobileHeader() {
    if (!shellHeader) {
      return;
    }
    if (mobileHeading) {
      mobileHeading.textContent = originalHeading;
    }
    var logo = shellHeader.querySelector(".sb-logo");
    if (logo) {
      logo.hidden = false;
    }
    var pill = shellHeader.querySelector(".sb-pill");
    if (pill) {
      pill.hidden = false;
    }
    var back = shellHeader.querySelector("[data-back]");
    if (back) {
      back.remove();
    }
  }

  function selectPlugin(name, focusItem) {
    state.selectedName = name;
    if (mobileQuery.matches) {
      if (!state.mobileShowDetail) {
        listScrollY = window.scrollY;
      }
      state.mobileShowDetail = true;
    }
    renderList();
    renderDetail();
    updateView();
    if (mobileQuery.matches && !detailCard.hidden) {
      if (detailHistoryPending) {
        detailHistoryReopened = true;
      } else {
        pushDetailHistory();
      }
    }
    // On mobile the detail replaces the list in the same window scroll, so
    // without this it opens at the list's offset (often clamped to the bottom).
    // This must run after the history push: the browser saves the scroll
    // position of the entry being left and restores it on back, so scrolling
    // first would make back restore the top instead of the list position.
    if (mobileQuery.matches) {
      window.scrollTo(0, 0);
    }
    if (focusItem) {
      var item = listBody.querySelector('[data-name="' + name + '"]');
      if (item) {
        item.focus();
      }
    }
  }

  function backToDetailList() {
    state.mobileShowDetail = false;
    renderList();
    updateView();
    window.scrollTo(0, listScrollY);
  }

  function isDetailHistoryCurrent() {
    return history.state !== null && history.state.pluginDetail === true;
  }

  function pushDetailHistory() {
    if (!isDetailHistoryCurrent()) {
      history.pushState(DETAIL_HISTORY_STATE, "", window.location.href);
    }
  }

  function clearDetailHistory() {
    if (isDetailHistoryCurrent() && !detailHistoryPending) {
      detailHistoryPending = true;
      history.back();
    }
  }

  function dismissDetail() {
    if (isDetailHistoryCurrent() && !detailHistoryPending) {
      clearDetailHistory();
    } else {
      backToDetailList();
    }
  }

  async function reloadPlugin(name) {
    var plugin = findPlugin(name);
    if (!plugin) {
      return null;
    }
    var results = await Promise.all([fetchDetail(name), fetchConfig(name)]);
    var detail = results[0];
    var config = results[1];
    if (detail.ok && detail.data && typeof detail.data === "object") {
      plugin.description = detail.data.description || plugin.description;
      plugin.editable = detail.data.editable !== undefined ? detail.data.editable : plugin.editable;
      plugin.type = detail.data.type || plugin.type;
      plugin.error = detail.data.error || "";
      plugin.permissions = detail.data.permissions || plugin.permissions;
      plugin.tools = detail.data.tools || [];
      plugin.repository = typeof detail.data.repository === "string" ? detail.data.repository : "";
    }
    if (config.ok && config.data && typeof config.data === "object") {
      plugin.schema = config.data.schema || {};
      plugin.set = config.data.set || {};
      plugin.values = config.data.values || {};
    }
    return plugin;
  }

  async function loadAll() {
    if (listBody) {
      listBody.innerHTML = '<div class="sb-state"><span class="sb-spinner sb-spinner-lg" style="color: var(--muted)"></span><strong>Loading plugins...</strong></div>';
    }
    var listResult = await fetchJson(LIST_URL);
    if (!listResult.ok) {
      throw new Error(listResult.data && listResult.data.error ? listResult.data.error : "Could not load the plugin list.");
    }
    var list = listResult.data && Array.isArray(listResult.data.plugins) ? listResult.data.plugins : [];
    var loaded = [];
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      var results = await Promise.all([fetchDetail(item.name), fetchConfig(item.name)]);
      var detail = results[0].ok && results[0].data ? results[0].data : {};
      var config = results[1].ok && results[1].data ? results[1].data : {};
      loaded.push({
        name: item.name,
        description: detail.description || item.description || "",
        editable: detail.editable !== undefined ? detail.editable : item.editable,
        type: detail.type || item.type || "script",
        error: detail.error || "",
        permissions: detail.permissions || item.permissions || ["*"],
        tools: detail.tools || [],
        repository: typeof detail.repository === "string" ? detail.repository : "",
        schema: config.schema || {},
        set: config.set || {},
        values: config.values || {},
      });
    }
    state.plugins = loaded;
    if (findPlugin(state.selectedName) === null) {
      state.selectedName = loaded.length > 0 ? loaded[0].name : null;
      state.mobileShowDetail = false;
      clearDetailHistory();
    }
  }

  function setAddFeedback(text, kind) {
    var element = addDialog ? addDialog.querySelector("[data-add-feedback]") : null;
    if (!element) {
      return;
    }
    element.className = "sb-feedback" + (kind === true ? " is-success" : kind === false ? " is-error" : "");
    if (kind === true) {
      element.innerHTML = CHECK + esc(text);
    } else if (kind === false) {
      element.innerHTML = ERROR + esc(text);
    } else {
      element.innerHTML = text ? SPINNER + esc(text) : "";
    }
  }

  function setPageFeedback(text, kind) {
    var element = document.querySelector("[data-page-feedback]");
    if (!element) {
      return;
    }
    element.className = "sb-feedback" + (kind === true ? " is-success" : kind === false ? " is-error" : "");
    if (kind === true) {
      element.innerHTML = CHECK + esc(text);
    } else if (kind === false) {
      element.innerHTML = ERROR + esc(text);
    } else {
      element.innerHTML = text ? SPINNER + esc(text) : "";
    }
  }

  function setDetailFeedback(text, kind) {
    // The desktop header and the mobile action block each carry a feedback span,
    // so keep both in sync.
    var elements = detailCard.querySelectorAll("[data-detail-feedback]");
    for (var i = 0; i < elements.length; i++) {
      var element = elements[i];
      element.className = "sb-feedback" + (kind === true ? " is-success" : kind === false ? " is-error" : "");
      if (kind === true) {
        element.innerHTML = CHECK + esc(text);
      } else if (kind === false) {
        element.innerHTML = ERROR + esc(text);
      } else {
        element.innerHTML = text ? SPINNER + esc(text) : "";
      }
    }
  }

  function setPermFeedback(text, kind) {
    var element = detailCard.querySelector("[data-perm-feedback]");
    if (!element) {
      return;
    }
    element.className = "sb-feedback" + (kind === true ? " is-success" : kind === false ? " is-error" : "");
    if (kind === true) {
      element.innerHTML = CHECK + esc(text);
    } else if (kind === false) {
      element.innerHTML = ERROR + esc(text);
    } else {
      element.innerHTML = text ? SPINNER + esc(text) : "";
    }
  }

  function setButtonBusy(buttons, label) {
    for (var i = 0; i < buttons.length; i++) {
      if (buttons[i]._originalHtml === undefined) {
        buttons[i]._originalHtml = buttons[i].innerHTML;
      }
      buttons[i].disabled = true;
      buttons[i].classList.add("is-loading");
      buttons[i].innerHTML = SPINNER + label;
    }
  }

  function restoreButtons(buttons) {
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].disabled = false;
      buttons[i].classList.remove("is-loading");
      if (buttons[i]._originalHtml !== undefined) {
        buttons[i].innerHTML = buttons[i]._originalHtml;
      }
    }
  }

  function applyAddDialogLayout() {
    if (!addDialog || !addOverlay) {
      return;
    }
    var sheet = mobileQuery.matches;
    addDialog.className = "sb-add-dialog " + (sheet ? "sb-sheet is-sheet" : "sb-dialog");
    addOverlay.className = "sb-add-overlay" + (sheet ? " is-sheet" : "");
    var grip = addDialog.querySelector("[data-add-grip]");
    if (grip) {
      grip.hidden = !sheet;
    }
  }

  function renderAddDialog() {
    if (!addDialog) {
      return;
    }
    addDialog.setAttribute("role", "dialog");
    addDialog.setAttribute("aria-modal", "true");
    addDialog.setAttribute("aria-labelledby", "add-plugin-title");
    addDialog.innerHTML =
      '<div class="sb-sheet-grip" data-add-grip hidden></div>'
      + '<div class="sb-add-h"><h2 class="sb-h2" id="add-plugin-title">Add plugin</h2>'
      + '<button class="sb-btn sb-btn-ghost sb-btn-icon" type="button" data-add-close aria-label="Close">' + CLOSE + '</button></div>'
      + '<form class="sb-add-form" data-add-form novalidate>'
      + '<div class="sb-add-body">'
      + '<div class="sb-seg sb-add-seg" role="group" aria-label="Plugin type" style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr))">'
      + '<button type="button" data-add-kind="git" class="is-active" aria-pressed="true" style="justify-content: center">Git repository</button>'
      + '<button type="button" data-add-kind="mcp" aria-pressed="false" style="justify-content: center">MCP server</button>'
      + '</div>'
      + '<div class="sb-field" data-add-panel="git">'
      + '<label for="add-plugin-url">Repository URL</label>'
      + '<input id="add-plugin-url" class="sb-input sb-mono" data-add-url placeholder="https://github.com/example/stavrobot-plugin.git" autocomplete="off" spellcheck="false">'
      + '</div>'
      + '<div style="display: flex; flex-direction: column; gap: 14px" data-add-panel="mcp" hidden>'
      + '<div class="sb-field"><label for="add-plugin-name">Name</label><input id="add-plugin-name" class="sb-input sb-mono" data-add-name placeholder="lowercase, digits, hyphens" pattern="[a-z0-9-]+" title="Lowercase letters, digits, and hyphens only" autocomplete="off" spellcheck="false"><span class="sb-hint">Lowercase letters, digits, and hyphens only.</span></div>'
      + '<div class="sb-field"><label for="add-plugin-description">Description</label><input id="add-plugin-description" class="sb-input" data-add-description placeholder="What this server gives Stavrobot" autocomplete="off"></div>'
      + '<div class="sb-seg sb-add-seg" role="group" aria-label="MCP server type" style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr))">'
      + '<button type="button" data-add-server-kind="local" class="is-active" aria-pressed="true" style="justify-content: center">Local (command)</button>'
      + '<button type="button" data-add-server-kind="remote" aria-pressed="false" style="justify-content: center">Remote (URL)</button>'
      + '<button type="button" data-add-server-kind="json" aria-pressed="false" style="justify-content: center">JSON</button>'
      + '</div>'
      + '<div class="sb-add-subpanel" data-add-panel="local">'
      + '<div class="sb-field"><label for="add-plugin-command">Command</label><input id="add-plugin-command" class="sb-input sb-mono" data-add-command placeholder="npx" autocomplete="off" spellcheck="false"></div>'
      + '<div class="sb-field"><label for="add-plugin-args">Arguments</label><textarea id="add-plugin-args" class="sb-input sb-textarea sb-mono" data-add-args spellcheck="false" placeholder="-y&#10;@example/mcp-server"></textarea><span class="sb-hint">One argument per line.</span></div>'
      + '<div class="sb-field"><label for="add-plugin-env">Environment variables <span class="sb-opt">(optional)</span></label><textarea id="add-plugin-env" class="sb-input sb-textarea sb-mono" data-add-env spellcheck="false" placeholder="API_KEY=..."></textarea><span class="sb-hint">One KEY=value per line. Saved as configuration and never shown again.</span></div>'
      + '</div>'
      + '<div class="sb-add-subpanel" data-add-panel="remote" hidden>'
      + '<div class="sb-field"><label for="add-plugin-remote-url">URL</label><input id="add-plugin-remote-url" class="sb-input sb-mono" data-add-remote-url placeholder="https://example.com/mcp" autocomplete="off" spellcheck="false"></div>'
      + '<div class="sb-field"><label for="add-plugin-headers">Headers <span class="sb-opt">(optional)</span></label><textarea id="add-plugin-headers" class="sb-input sb-textarea sb-mono" data-add-headers spellcheck="false" placeholder="Authorization: Bearer ..."></textarea><span class="sb-hint">One Name: value per line. The server must support streamable HTTP. OAuth-only or SSE-only servers can use <span class="sb-mono">npx mcp-remote &lt;url&gt;</span> as a local command instead.</span></div>'
      + '</div>'
      + '<div class="sb-field" data-add-panel="json" hidden>'
      + '<label for="add-plugin-server">Server spec JSON</label>'
      + '<textarea id="add-plugin-server" class="sb-input sb-textarea sb-mono" data-add-server spellcheck="false" placeholder="{ &quot;command&quot;: &quot;npx&quot;, &quot;args&quot;: [&quot;-y&quot;, &quot;@example/mcp-server&quot;] }"></textarea>'
      + '</div>'
      + '</div>'
      + '</div>'
      + '<div class="sb-add-foot"><span class="sb-feedback" data-add-feedback role="status" style="min-height: 0"></span>'
      + '<div class="sb-add-actions">'
      + '<button class="sb-btn sb-btn-secondary" type="button" data-add-close>Cancel</button>'
      + '<button class="sb-btn sb-btn-primary" type="submit" data-add-submit>Install</button>'
      + '</div></div>'
      + '</form>';
    applyAddDialogLayout();
    setAddKind(state.addKind);
    setAddServerKind(state.addServerKind);
  }

  function updateAddSubmit() {
    if (!addDialog) {
      return;
    }
    var button = addDialog.querySelector("[data-add-submit]");
    if (button) {
      if (state.addBusy) {
        button.innerHTML = SPINNER + (state.addKind === "git" ? "Installing..." : "Adding...");
        button.classList.add("is-loading");
      } else {
        button.innerHTML = state.addKind === "git" ? "Install" : "Add MCP server";
        button.classList.remove("is-loading");
      }
      button.disabled = state.addBusy;
      button.setAttribute("aria-busy", state.addBusy ? "true" : "false");
    }
    var closers = addDialog.querySelectorAll("[data-add-close]");
    for (var i = 0; i < closers.length; i++) {
      closers[i].disabled = state.addBusy;
    }
  }

  function setAddKind(kind) {
    if (!addDialog) {
      return;
    }
    state.addKind = kind;
    var buttons = addDialog.querySelectorAll("[data-add-kind]");
    for (var i = 0; i < buttons.length; i++) {
      var active = buttons[i].getAttribute("data-add-kind") === kind;
      if (active) {
        buttons[i].classList.add("is-active");
      } else {
        buttons[i].classList.remove("is-active");
      }
      buttons[i].setAttribute("aria-pressed", active ? "true" : "false");
    }
    var gitPanel = addDialog.querySelector('[data-add-panel="git"]');
    var mcpPanel = addDialog.querySelector('[data-add-panel="mcp"]');
    if (gitPanel) {
      gitPanel.hidden = kind !== "git";
    }
    if (mcpPanel) {
      mcpPanel.hidden = kind !== "mcp";
    }
    updateAddSubmit();
    setAddFeedback("", null);
  }

  function setAddServerKind(kind) {
    if (!addDialog) {
      return;
    }
    state.addServerKind = kind;
    var buttons = addDialog.querySelectorAll("[data-add-server-kind]");
    for (var i = 0; i < buttons.length; i++) {
      var active = buttons[i].getAttribute("data-add-server-kind") === kind;
      if (active) {
        buttons[i].classList.add("is-active");
      } else {
        buttons[i].classList.remove("is-active");
      }
      buttons[i].setAttribute("aria-pressed", active ? "true" : "false");
    }
    var kinds = ["local", "remote", "json"];
    for (var j = 0; j < kinds.length; j++) {
      var panel = addDialog.querySelector('[data-add-panel="' + kinds[j] + '"]');
      if (panel) {
        panel.hidden = kinds[j] !== kind;
      }
    }
    setAddFeedback("", null);
  }

  function setAddBackgroundInert(isInert) {
    var elements = document.querySelectorAll("[data-add-inert], .sb-sidebar, .sb-page > .sb-m-header, .sb-tabbar");
    for (var i = 0; i < elements.length; i++) {
      if (isInert) {
        elements[i].setAttribute("inert", "");
      } else {
        elements[i].removeAttribute("inert");
      }
    }
  }

  function openAddDialog() {
    if (!addDialog || !addOverlay) {
      return;
    }
    addReturnFocus = document.activeElement;
    applyAddDialogLayout();
    setAddFeedback("", null);
    setPageFeedback("", null);
    addOverlay.hidden = false;
    setAddBackgroundInert(true);
    var field = state.addKind === "git"
      ? addDialog.querySelector("[data-add-url]")
      : addDialog.querySelector("[data-add-name]");
    if (field) {
      field.focus();
    }
  }

  function closeAddDialog() {
    if (!addOverlay || state.addBusy) {
      return;
    }
    addOverlay.hidden = true;
    setAddBackgroundInert(false);
    if (addReturnFocus && addReturnFocus.focus) {
      addReturnFocus.focus();
    }
    addReturnFocus = null;
  }

  function resetAddDialog() {
    if (!addDialog) {
      return;
    }
    var fields = addDialog.querySelectorAll("[data-add-url], [data-add-name], [data-add-description], [data-add-command], [data-add-args], [data-add-env], [data-add-remote-url], [data-add-headers], [data-add-server]");
    for (var i = 0; i < fields.length; i++) {
      fields[i].value = "";
    }
    state.addBusy = false;
    setAddKind("git");
    setAddServerKind("local");
  }

  function splitNonBlankLines(text) {
    var lines = text.split("\\n");
    var values = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (line !== "") {
        values.push(line);
      }
    }
    return values;
  }

  // Error messages name the line and never include the value: environment
  // variables and headers routinely hold secrets.
  function parseKeyedLines(text, label, separator) {
    var lines = text.split("\\n");
    // A null prototype keeps a literal "__proto__" key as data instead of
    // letting the assignment change the object's prototype and drop the key.
    var result = Object.create(null);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (line === "") {
        continue;
      }
      var index = line.indexOf(separator);
      if (index === -1) {
        return { error: "Line " + (i + 1) + " in " + label + " has no '" + separator + "'." };
      }
      var key = line.slice(0, index).trim();
      var value = line.slice(index + 1).trim();
      if (key === "") {
        return { error: "Line " + (i + 1) + " in " + label + " has an empty name." };
      }
      result[key] = value;
    }
    return { value: result };
  }

  function buildMcpServerSpec() {
    if (state.addServerKind === "json") {
      var jsonInput = addDialog.querySelector("[data-add-server]");
      var jsonText = jsonInput ? jsonInput.value.trim() : "";
      if (!jsonText) {
        return { error: "Enter the server spec as JSON.", input: jsonInput };
      }
      try {
        return { server: JSON.parse(jsonText) };
      } catch (error) {
        return { error: "The server spec is not valid JSON.", input: jsonInput };
      }
    }
    if (state.addServerKind === "local") {
      var commandInput = addDialog.querySelector("[data-add-command]");
      var command = commandInput ? commandInput.value.trim() : "";
      if (!command) {
        return { error: "Enter the command to run.", input: commandInput };
      }
      var server = { command: command };
      var argsInput = addDialog.querySelector("[data-add-args]");
      var args = argsInput ? splitNonBlankLines(argsInput.value) : [];
      if (args.length > 0) {
        server.args = args;
      }
      var envInput = addDialog.querySelector("[data-add-env]");
      var env = envInput ? parseKeyedLines(envInput.value, "environment variables", "=") : { value: {} };
      if (env.error) {
        return { error: env.error, input: envInput };
      }
      if (Object.keys(env.value).length > 0) {
        server.env = env.value;
      }
      return { server: server };
    }
    var urlInput = addDialog.querySelector("[data-add-remote-url]");
    var url = urlInput ? urlInput.value.trim() : "";
    if (!url) {
      return { error: "Enter the server URL.", input: urlInput };
    }
    var remoteServer = { url: url };
    var headersInput = addDialog.querySelector("[data-add-headers]");
    var headers = headersInput ? parseKeyedLines(headersInput.value, "headers", ":") : { value: {} };
    if (headers.error) {
      return { error: headers.error, input: headersInput };
    }
    if (Object.keys(headers.value).length > 0) {
      remoteServer.headers = headers.value;
    }
    return { server: remoteServer };
  }

  async function submitAddPlugin() {
    if (state.addBusy || !addDialog) {
      return;
    }
    var kind = state.addKind;
    var requestBody;
    var addedName = null;
    if (kind === "git") {
      var urlInput = addDialog.querySelector("[data-add-url]");
      var url = urlInput ? urlInput.value.trim() : "";
      if (!url) {
        setAddFeedback("Enter a git repository URL.", false);
        if (urlInput) {
          urlInput.focus();
        }
        return;
      }
      requestBody = { url: url };
    } else {
      var nameInput = addDialog.querySelector("[data-add-name]");
      var descriptionInput = addDialog.querySelector("[data-add-description]");
      var name = nameInput ? nameInput.value.trim() : "";
      var description = descriptionInput ? descriptionInput.value.trim() : "";
      if (!name) {
        setAddFeedback("Enter a name.", false);
        if (nameInput) {
          nameInput.focus();
        }
        return;
      }
      if (!/^[a-z0-9-]+$/.test(name)) {
        setAddFeedback("The name can only use lowercase letters, digits, and hyphens.", false);
        if (nameInput) {
          nameInput.focus();
        }
        return;
      }
      if (!description) {
        setAddFeedback("Enter a description.", false);
        if (descriptionInput) {
          descriptionInput.focus();
        }
        return;
      }
      var spec = buildMcpServerSpec();
      if (spec.error) {
        setAddFeedback(spec.error, false);
        if (spec.input) {
          spec.input.focus();
        }
        return;
      }
      addedName = name;
      requestBody = { name: name, description: description, server: spec.server };
    }
    var requestId = addRequestId + 1;
    addRequestId = requestId;
    state.addBusy = true;
    updateAddSubmit();
    setAddFeedback("", null);
    try {
      var result = await fetchJson(kind === "git" ? INSTALL_URL : ADD_MCP_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });
      if (!result.ok) {
        var failure = result.data && result.data.error
          ? result.data.error
          : kind === "git"
            ? "Installation failed."
            : "Could not add the MCP server.";
        setAddFeedback(failure, false);
        return;
      }
      if (kind === "git" && result.data && result.data.name) {
        addedName = result.data.name;
      }
      var warnings = result.data && Array.isArray(result.data.warnings) ? result.data.warnings : [];
      var message = kind === "git"
        ? addedName
          ? 'Installed "' + addedName + '".'
          : "Installed."
        : result.data && result.data.message
          ? result.data.message
          : 'Added "' + addedName + '".';
      setPageFeedback(warnings.length > 0 ? message + " " + warnings.join(" ") : message, warnings.length === 0);
      var reloadError = null;
      try {
        await loadAll();
      } catch (error) {
        reloadError = error;
      }
      if (requestId !== addRequestId) {
        return;
      }
      state.addBusy = false;
      closeAddDialog();
      resetAddDialog();
      if (reloadError !== null) {
        renderList();
        renderDetail();
        updateView();
        var reloadMessage = reloadError && reloadError.message ? reloadError.message : String(reloadError);
        setPageFeedback("Added, but could not reload the plugin list: " + reloadMessage, false);
        return;
      }
      if (addedName) {
        selectPlugin(addedName);
      } else {
        renderList();
        renderDetail();
        updateView();
      }
      if (kind === "git") {
        var plugin = addedName ? findPlugin(addedName) : null;
        if (plugin) {
          var count = (plugin.tools || []).length;
          message += count === 0 ? " It has no tools." : " It has " + count + " tool" + (count === 1 ? "." : "s.");
          setPageFeedback(warnings.length > 0 ? message + " " + warnings.join(" ") : message, warnings.length === 0);
        }
      }
    } catch (error) {
      if (addOverlay && !addOverlay.hidden) {
        setAddFeedback("Could not reach the server.", false);
      } else {
        setPageFeedback("Could not reach the server.", false);
      }
    } finally {
      if (requestId === addRequestId) {
        state.addBusy = false;
        updateAddSubmit();
      }
    }
  }

  async function updatePlugin() {
    var plugin = findPlugin(state.selectedName);
    if (!plugin || plugin.editable) {
      return;
    }
    setDetailFeedback("Updating...", null);
    var buttons = detailCard.querySelectorAll("[data-update]");
    setButtonBusy(buttons, "Updating...");
    try {
      var result = await fetchJson(UPDATE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: plugin.name }),
      });
      if (result.ok) {
        await reloadPlugin(plugin.name);
        renderList();
        renderDetail();
        updateView();
        var unchanged = result.data && result.data.changed === false;
        setDetailFeedback(unchanged ? "Already up to date" : "Updated", true);
      } else {
        setDetailFeedback(result.data && result.data.error ? result.data.error : "Update failed.", false);
      }
    } catch (error) {
      setDetailFeedback("Could not reach the server.", false);
    } finally {
      restoreButtons(buttons);
    }
  }

  function updateSettingsDirty() {
    var inputs = detailCard.querySelectorAll("[data-config-input]");
    var dirty = false;
    for (var i = 0; i < inputs.length; i++) {
      if (inputs[i]._edited === true) {
        dirty = true;
        break;
      }
    }
    var button = detailCard.querySelector("[data-save-settings]");
    if (button) {
      button.disabled = !dirty;
    }
  }

  function revealConfigInput(key) {
    var field = detailCard.querySelector('[data-field="' + key + '"]');
    if (!field) {
      return;
    }
    var secret = field.querySelector("[data-secret]");
    if (!secret) {
      return;
    }
    var input = document.createElement("input");
    input.type = "text";
    input.className = "sb-input sb-mono";
    input.setAttribute("data-config-input", key);
    input.placeholder = "New value";
    secret.parentNode.replaceChild(input, secret);
    input.focus();
    updateSettingsDirty();
  }

  async function saveSettings() {
    var plugin = findPlugin(state.selectedName);
    if (!plugin) {
      return;
    }
    var inputs = detailCard.querySelectorAll("[data-config-input]");
    var config = {};
    var hasEdited = false;
    for (var i = 0; i < inputs.length; i++) {
      if (inputs[i]._edited !== true) {
        continue;
      }
      var configKey = inputs[i].getAttribute("data-config-input");
      var field = plugin.schema ? plugin.schema[configKey] : null;
      var type = configFieldType(field);
      if (type === "boolean") {
        config[configKey] = inputs[i].checked;
      } else if (type === "number") {
        // An empty number input is not a number; send null so the plugin-runner
        // rejects it with the same 400 it uses for any other wrong type.
        config[configKey] = inputs[i].value.trim() === "" ? null : Number(inputs[i].value);
      } else if (type === "select") {
        if (inputs[i].value === "") {
          continue;
        }
        config[configKey] = inputs[i].value;
      } else {
        config[configKey] = inputs[i].value;
      }
      hasEdited = true;
    }
    if (!hasEdited) {
      return;
    }
    var saveButtons = detailCard.querySelectorAll("[data-save-settings]");
    setButtonBusy(saveButtons, "Saving...");
    for (var j = 0; j < inputs.length; j++) {
      inputs[j].disabled = true;
    }
    setDetailFeedback("Saving...", null);
    try {
      var result = await fetchJson(CONFIGURE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: plugin.name, config: config }),
      });
      if (result.ok) {
        plugin.values = plugin.values || {};
        for (var key in config) {
          if (Object.prototype.hasOwnProperty.call(config, key)) {
            plugin.set[key] = true;
            if (plugin.schema && plugin.schema[key] && configFieldType(plugin.schema[key]) !== "secret") {
              plugin.values[key] = config[key];
            }
          }
        }
        renderList();
        renderDetail();
        updateView();
        setDetailFeedback("Saved", true);
      } else {
        setDetailFeedback(result.data && result.data.error ? result.data.error : "Failed to save settings.", false);
      }
    } catch (error) {
      setDetailFeedback("Could not reach the server.", false);
    } finally {
      // On success the detail view has been re-rendered, so these nodes are
      // detached and restoring them is harmless.
      restoreButtons(saveButtons);
      for (var k = 0; k < inputs.length; k++) {
        inputs[k].disabled = false;
      }
    }
  }

  function applyPermissionMode() {
    var select = detailCard.querySelector("[data-perm-select]");
    if (!select) {
      return;
    }
    var mode = select.value;
    var checklist = detailCard.querySelector("[data-checklist]");
    var filterWrap = detailCard.querySelector("[data-filter-wrap]");
    var checkboxes = detailCard.querySelectorAll("[data-tool]");
    if (mode === "selected") {
      if (checklist) {
        checklist.classList.remove("is-readonly");
      }
      if (filterWrap) {
        filterWrap.hidden = false;
      }
    } else {
      if (checklist) {
        checklist.classList.add("is-readonly");
      }
      var checked = mode === "all";
      for (var i = 0; i < checkboxes.length; i++) {
        checkboxes[i].checked = checked;
      }
      if (filterWrap) {
        filterWrap.hidden = true;
      }
      var filter = detailCard.querySelector("[data-filter]");
      if (filter) {
        filter.value = "";
      }
      applyToolFilter();
    }
    updatePermCount();
  }

  function updatePermCount() {
    var checkboxes = detailCard.querySelectorAll("[data-tool]");
    var total = checkboxes.length;
    var count = 0;
    for (var i = 0; i < total; i++) {
      if (checkboxes[i].checked) {
        count++;
      }
    }
    var countElement = detailCard.querySelector("[data-count]");
    if (countElement) {
      countElement.textContent = count + " of " + total + " tools";
    }
    var selectAll = detailCard.querySelector("[data-select-all]");
    if (selectAll) {
      selectAll.checked = total > 0 && count === total;
      selectAll.indeterminate = count > 0 && count < total;
    }
  }

  function toggleSelectAll(checked) {
    var checkboxes = detailCard.querySelectorAll("[data-tool]");
    for (var i = 0; i < checkboxes.length; i++) {
      checkboxes[i].checked = checked;
    }
  }

  function applyToolFilter() {
    var filter = detailCard.querySelector("[data-filter]");
    var query = filter ? filter.value.trim().toLowerCase() : "";
    var rows = detailCard.querySelectorAll("[data-tool-row]");
    for (var i = 0; i < rows.length; i++) {
      var name = (rows[i].getAttribute("data-tool-row") || "").toLowerCase();
      rows[i].hidden = query !== "" && name.indexOf(query) === -1;
    }
    updatePermCount();
  }

  async function savePermissions() {
    var plugin = findPlugin(state.selectedName);
    if (!plugin) {
      return;
    }
    var select = detailCard.querySelector("[data-perm-select]");
    var mode = select ? select.value : "all";
    var permissions;
    if (mode === "all") {
      permissions = ["*"];
    } else if (mode === "none") {
      permissions = [];
    } else {
      permissions = [];
      var checkboxes = detailCard.querySelectorAll("[data-tool]");
      for (var i = 0; i < checkboxes.length; i++) {
        if (checkboxes[i].checked) {
          permissions.push(checkboxes[i].getAttribute("data-tool"));
        }
      }
    }
    setPermFeedback("Saving...", null);
    try {
      var result = await fetchJson(CONFIGURE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: plugin.name, config: { permissions: permissions } }),
      });
      if (result.ok) {
        plugin.permissions = permissions;
        renderList();
        setPermFeedback("Saved", true);
      } else {
        setPermFeedback(result.data && result.data.error ? result.data.error : "Failed to save permissions.", false);
      }
    } catch (error) {
      setPermFeedback("Could not reach the server.", false);
    }
  }

  function openConfirm(name) {
    if (!name) {
      return;
    }
    state.confirmName = name;
    var titles = document.querySelectorAll("[data-confirm-title]");
    for (var i = 0; i < titles.length; i++) {
      titles[i].textContent = 'Delete plugin "' + name + '"?';
    }
    var popover = detailCard.querySelector("[data-confirm-pop]");
    if (popover) {
      popover.hidden = false;
    }
    confirmMobile.hidden = false;
    var feedbacks = document.querySelectorAll("[data-confirm-feedback]");
    for (var f = 0; f < feedbacks.length; f++) {
      feedbacks[f].className = "sb-feedback";
      feedbacks[f].textContent = "";
    }
    var cancel = mobileQuery.matches
      ? confirmMobile.querySelector("[data-confirm-cancel]")
      : popover
        ? popover.querySelector("[data-confirm-cancel]")
        : null;
    if (cancel) {
      cancel.focus();
    }
  }

  function closeConfirm() {
    state.confirmName = null;
    var popover = detailCard.querySelector("[data-confirm-pop]");
    if (popover) {
      popover.hidden = true;
    }
    if (confirmMobile) {
      confirmMobile.hidden = true;
    }
  }

  async function confirmDelete() {
    var name = state.confirmName;
    if (!name) {
      return;
    }
    var deleteButtons = document.querySelectorAll("[data-confirm-delete]");
    setButtonBusy(deleteButtons, "Removing...");
    var feedbacks = document.querySelectorAll("[data-confirm-feedback]");
    function setConfirmError(message) {
      for (var f = 0; f < feedbacks.length; f++) {
        feedbacks[f].className = "sb-feedback is-error";
        feedbacks[f].innerHTML = ERROR + esc(message);
      }
    }
    try {
      var result = await fetchJson(REMOVE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name }),
      });
      if (result.ok) {
        closeConfirm();
        state.selectedName = null;
        await loadAll();
        renderList();
        renderDetail();
        updateView();
      } else {
        setConfirmError(result.data && result.data.error ? result.data.error : "Delete failed.");
      }
    } catch (error) {
      setConfirmError("Could not reach the server.");
    } finally {
      restoreButtons(deleteButtons);
    }
  }

  document.addEventListener("click", function (event) {
    var target = event.target;
    if (!target || !target.closest) {
      return;
    }
    if (target.closest("[data-confirm-delete]")) {
      confirmDelete();
      return;
    }
    if (target.closest("[data-confirm-cancel]")) {
      closeConfirm();
      return;
    }
    if (target.closest("[data-open-add-plugin]")) {
      openAddDialog();
      return;
    }
    if (target.closest("[data-add-close]")) {
      closeAddDialog();
      return;
    }
    if (target.closest("[data-add-kind]")) {
      setAddKind(target.closest("[data-add-kind]").getAttribute("data-add-kind"));
      return;
    }
    if (target.closest("[data-add-server-kind]")) {
      setAddServerKind(target.closest("[data-add-server-kind]").getAttribute("data-add-server-kind"));
      return;
    }
    if (target.closest("[data-retry]")) {
      init();
      return;
    }
    if (target.closest("[data-back]")) {
      dismissDetail();
      return;
    }
    if (target.closest("[data-replace]")) {
      revealConfigInput(target.closest("[data-replace]").getAttribute("data-replace"));
      return;
    }
    if (target.closest("[data-save-settings]")) {
      saveSettings();
      return;
    }
    if (target.closest("[data-save-permissions]")) {
      savePermissions();
      return;
    }
    if (target.closest("[data-update]")) {
      updatePlugin();
      return;
    }
    if (target.closest("[data-delete]")) {
      openConfirm(state.selectedName);
      return;
    }
    var listItem = target.closest("[data-name]");
    if (listItem) {
      selectPlugin(listItem.getAttribute("data-name"));
    }
  });

  document.addEventListener("change", function (event) {
    var target = event.target;
    if (!target || !target.matches) {
      return;
    }
    if (target.matches("[data-perm-select]")) {
      applyPermissionMode();
      return;
    }
    if (target.matches("[data-select-all]")) {
      toggleSelectAll(target.checked);
      updatePermCount();
      return;
    }
    if (target.matches("[data-config-input]")) {
      target._edited = true;
      updateSettingsDirty();
      return;
    }
    if (target.matches("[data-tool]")) {
      updatePermCount();
    }
  });

  document.addEventListener("input", function (event) {
    var target = event.target;
    if (!target || !target.matches) {
      return;
    }
    if (target.matches("[data-plugin-filter]")) {
      renderList();
      return;
    }
    if (target.matches("[data-filter]")) {
      applyToolFilter();
      return;
    }
    if (target.matches("[data-config-input]")) {
      target._edited = true;
      updateSettingsDirty();
    }
  });

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && state.confirmName !== null) {
      closeConfirm();
      return;
    }
    if (event.key === "Escape" && addOverlay && !addOverlay.hidden) {
      closeAddDialog();
      return;
    }
  });

  document.addEventListener("submit", function (event) {
    if (!event.target || !event.target.matches || !event.target.matches("[data-add-form]")) {
      return;
    }
    event.preventDefault();
    submitAddPlugin();
  });

  listCard.addEventListener("keydown", function (event) {
    if (event.isComposing || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) {
      return;
    }
    var fromFilter = event.target && event.target.matches && event.target.matches("[data-plugin-filter]");
    if (fromFilter && event.key === "ArrowUp") {
      return;
    }
    var matches = filteredPlugins();
    if (matches.length === 0) {
      return;
    }
    event.preventDefault();
    // From the filter box, ArrowDown enters the results at the top rather than
    // stepping past the currently selected plugin, which may be far down the list.
    if (fromFilter) {
      selectPlugin(matches[0].plugin.name, true);
      return;
    }
    var index = -1;
    for (var i = 0; i < matches.length; i++) {
      if (matches[i].plugin.name === state.selectedName) {
        index = i;
      }
    }
    var next = event.key === "ArrowDown" ? index + 1 : index - 1;
    if (next < 0) {
      next = 0;
    }
    if (next >= matches.length) {
      next = matches.length - 1;
    }
    selectPlugin(matches[next].plugin.name, true);
  });

  if (mobileQuery.addEventListener) {
    mobileQuery.addEventListener("change", function () {
      state.mobileShowDetail = false;
      clearDetailHistory();
      renderList();
      updateView();
      if (addOverlay && !addOverlay.hidden) {
        applyAddDialogLayout();
      }
    });
  }

  window.addEventListener("popstate", function () {
    var pending = detailHistoryPending;
    detailHistoryPending = false;
    if (pending && detailHistoryReopened) {
      detailHistoryReopened = false;
      if (state.mobileShowDetail) {
        pushDetailHistory();
      }
    } else if (state.mobileShowDetail) {
      backToDetailList();
    }
    if (!state.mobileShowDetail && isDetailHistoryCurrent()) {
      history.replaceState(null, "", window.location.href);
    }
  });

  async function init() {
    renderAddDialog();
    try {
      await loadAll();
      renderList();
      renderDetail();
      updateView();
    } catch (error) {
      if (listBody) {
        listBody.innerHTML = '<div class="sb-state is-error"><div class="sb-state-icon">' + ERROR + '</div><strong>Could not load plugins</strong><p>' + esc(error && error.message ? error.message : String(error)) + '</p><button class="sb-btn sb-btn-secondary sb-btn-sm" type="button" data-retry>' + UPDATE + "Try again</button></div>";
      }
      detailCard.hidden = true;
    }
  }

  init();
})();
</script>`;
}

export function servePluginsPage(response: http.ServerResponse, config: Config): void {
  const html = renderPageShell({
    title: "Plugins",
    content: buildPluginsContent(),
    nav: { active: "plugins", model: config.model, uptime: getUptime() },
  });
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end(html);
}
