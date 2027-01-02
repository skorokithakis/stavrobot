import http from "http";
import type pg from "pg";
import { buildScriptGrantSet } from "./agent/plugins.js";
import type { Config } from "./config.js";
import {
  getMainAgentId,
  listAgents,
  listCronEntries,
  type Agent,
  type CronEntry,
} from "./database.js";
import { log } from "./log.js";
import {
  CHEVRON_ICON,
  TIME_ZONE,
  formatCronSchedule,
  renderGroup,
  renderItem,
} from "./page-helpers.js";
import {
  MAX_SCRIPT_TIMEOUT_SECONDS,
  listScriptNames,
  readScriptContent,
  readScriptRequestBody,
  runScriptForAgent,
} from "./scripts.js";
import { escapeHtml, renderPageShell } from "./shell.js";
import { getUptime } from "./uptime.js";

interface ScriptDetails {
  name: string;
  source: string | null;
  sourceError: string | null;
  cronEntries: CronEntry[];
  grantees: Agent[];
}

function renderCronEntry(entry: CronEntry, agentNames: Map<number, string>): string {
  const agentName = agentNames.get(entry.agentId) ?? `Agent ${entry.agentId}`;
  return renderItem(
    `<span class="sb-pre">${escapeHtml(entry.note)}</span>`,
    "",
    [`Schedule: ${formatCronSchedule(entry)} · Owner: ${escapeHtml(agentName)}`],
  );
}

function renderSource(details: ScriptDetails): string {
  if (details.source !== null) {
    return `<div class="sb-value-block">${escapeHtml(details.source)}</div>`;
  }
  return `<p class="sb-agent-empty">${escapeHtml(details.sourceError ?? "Could not read this script.")}</p>`;
}

function renderScriptRow(details: ScriptDetails, index: number, agentNames: Map<number, string>): string {
  const jobCount = details.cronEntries.length;
  const cronItems = details.cronEntries.map((entry) => renderCronEntry(entry, agentNames));
  const granteeItems = details.grantees.map((agent) => renderItem(`<span>${escapeHtml(agent.name)}</span>`));
  return `<details class="sb-disclosure sb-agent">
    <summary>${CHEVRON_ICON}<h2 class="sb-h3">${escapeHtml(details.name)}</h2><span class="sb-agent-counts sb-small sb-muted">${jobCount} scheduled job${jobCount === 1 ? "" : "s"}</span></summary>
    <div class="sb-agent-body">
      <section class="sb-agent-group"><h3 class="sb-h3">Source</h3>${renderSource(details)}</section>
      <div class="sb-agent-grid">
        ${renderGroup("Scheduled jobs", cronItems, "No scheduled jobs")}
        ${renderGroup("Subagents", granteeItems, "No subagents")}
      </div>
      <section class="sb-agent-group">
        <h3 class="sb-h3">Run</h3>
        <div class="sb-script-run">
          <button class="sb-btn sb-btn-primary sb-btn-sm" type="button" data-run-script data-script-name="${escapeHtml(details.name)}" data-output-id="script-output-${index}">Run</button>
          <div class="sb-value-block" id="script-output-${index}" role="status" hidden></div>
        </div>
      </section>
    </div>
  </details>`;
}

function buildContent(scripts: ScriptDetails[], agentNames: Map<number, string>): string {
  const heading = '<div class="sb-page-h"><h1 class="sb-h1">Scripts</h1></div>';
  if (scripts.length === 0) {
    return `${heading}
  <div class="sb-card"><div class="sb-state"><strong>No scripts yet</strong><p>Scripts appear here once the main agent creates them.</p></div></div>`;
  }
  // These notes are outside the page heading because that is hidden on mobile.
  return `${heading}
  <div class="sb-small sb-muted">
    <div>Times are in ${escapeHtml(TIME_ZONE)}.</div>
    <div>Runs happen immediately and their effects are real. Output appears only on this page.</div>
  </div>
  <div class="sb-card">
  ${scripts.map((details, index) => renderScriptRow(details, index, agentNames)).join("\n  ")}
  </div>`;
}

const SCRIPTS_PAGE_SCRIPT = `<script>
(function () {
  function formatResult(data) {
    var exitCode = data.exitCode === null || data.exitCode === undefined ? "none" : String(data.exitCode);
    var timedOut = data.timedOut ? "yes" : "no";
    var stdout = typeof data.stdout === "string" ? data.stdout : "";
    var stderr = typeof data.stderr === "string" ? data.stderr : "";
    return "Exit code: " + exitCode + "\\n" +
      "Timed out: " + timedOut + "\\n" +
      "stdout:\\n" + stdout + "\\n" +
      "stderr:\\n" + stderr;
  }

  function showResult(output, text) {
    output.textContent = text;
    output.hidden = false;
  }

  var buttons = document.querySelectorAll("[data-run-script]");
  for (var i = 0; i < buttons.length; i++) {
    buttons[i].addEventListener("click", function (event) {
      var button = event.currentTarget;
      var name = button.getAttribute("data-script-name");
      var output = document.getElementById(button.getAttribute("data-output-id"));
      if (!name || !output) { return; }
      if (!window.confirm("Run script '" + name + "'? It runs immediately; its effects are real.")) { return; }
      button.disabled = true;
      button.classList.add("is-loading");
      output.hidden = false;
      output.textContent = "Running...";
      fetch("/api/settings/scripts/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name })
      }).then(function (response) {
        return response.text().then(function (text) {
          var data = null;
          try { data = JSON.parse(text); } catch (error) { data = null; }
          return { status: response.status, data: data, text: text };
        });
      }).then(function (result) {
        if (result.data !== null && typeof result.data.error === "string") {
          showResult(output, "Error: " + result.data.error);
          return;
        }
        if (result.data === null) {
          showResult(output, "The server returned an unreadable response (HTTP " + result.status + "), so the script may have run. Check its effects before running it again.");
          return;
        }
        showResult(output, formatResult(result.data));
      }).catch(function () {
        showResult(output, "Could not reach the server, so the script may have run. Check its effects before running it again.");
      }).finally(function () {
        button.disabled = false;
        button.classList.remove("is-loading");
      });
    });
  }
})();
</script>`;

async function loadScripts(pool: pg.Pool): Promise<{ scripts: ScriptDetails[]; agentNames: Map<number, string> }> {
  const [names, cronEntries, agents] = await Promise.all([
    listScriptNames(),
    listCronEntries(pool),
    listAgents(pool),
  ]);
  const reads = await Promise.all(names.map((name) => readScriptContent(name)));
  const mainAgentId = getMainAgentId();
  const agentNames = new Map(agents.map((agent) => [agent.id, agent.name]));
  const scripts = names.map((name, index) => {
    const read = reads[index];
    return {
      name,
      source: "content" in read ? read.content : null,
      sourceError: "error" in read ? read.error : null,
      cronEntries: cronEntries.filter((entry) => entry.script === name),
      grantees: agents.filter(
        (agent) => agent.id !== mainAgentId && buildScriptGrantSet(agent.allowedTools).has(name),
      ),
    };
  });
  return { scripts, agentNames };
}

export async function serveScriptsPage(
  response: http.ServerResponse,
  config: Config,
  pool: pg.Pool,
): Promise<void> {
  try {
    const { scripts, agentNames } = await loadScripts(pool);
    const html = renderPageShell({
      title: "Scripts",
      content: buildContent(scripts, agentNames) + SCRIPTS_PAGE_SCRIPT,
      nav: { active: "scripts", model: config.model, uptime: getUptime() },
    });
    log.debug(`[stavrobot] serveScriptsPage: serving ${scripts.length} script(s)`);
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(html);
  } catch (error) {
    log.error("[stavrobot] Error serving scripts page:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: errorMessage }));
  }
}

function sendJson(response: http.ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

export async function handleRunScriptRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  try {
    const contentType = request.headers["content-type"];
    const mediaType = typeof contentType === "string" ? contentType.split(";")[0].trim().toLowerCase() : "";
    if (mediaType !== "application/json") {
      sendJson(response, 415, { error: "Content-Type must be application/json" });
      return;
    }
    let body: string;
    try {
      body = await readScriptRequestBody(request);
    } catch (error) {
      if (error instanceof Error && error.message === "Request body too large") {
        sendJson(response, 413, { error: "Request body too large" });
        return;
      }
      throw error;
    }
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(body) as unknown;
    } catch {
      sendJson(response, 400, { error: "Invalid JSON" });
      return;
    }
    if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
      sendJson(response, 400, { error: "Request body must be a JSON object" });
      return;
    }
    const name = (parsedBody as Record<string, unknown>)["name"];
    if (typeof name !== "string") {
      sendJson(response, 400, { error: '"name" must be a string' });
      return;
    }
    log.info(`[stavrobot] Settings page requested script run ${JSON.stringify(name)}`);
    const result = await runScriptForAgent(getMainAgentId(), name, { timeoutSeconds: MAX_SCRIPT_TIMEOUT_SECONDS });
    const status = result.error !== undefined && result.errorStatus !== undefined &&
      (result.errorStatus === 400 || result.errorStatus === 404 || result.errorStatus === 409)
      ? result.errorStatus
      : 200;
    sendJson(response, status, result);
  } catch (error) {
    log.error("[stavrobot] Error handling script run request:", error);
    const message = error instanceof Error ? error.message : String(error);
    sendJson(response, 500, { error: message });
  }
}
