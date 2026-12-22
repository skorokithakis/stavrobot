import http from "http";
import type pg from "pg";
import { buildAgentTools } from "./agent/index.js";
import { allowsAllTools, buildPluginAccessMap, buildToolAccessMap } from "./agent/plugins.js";
import type { Config } from "./config.js";
import { getMainAgentId, listAgents, listCronEntries, type Agent, type CronEntry } from "./database.js";
import { log } from "./log.js";
import { escapeHtml, renderPageShell } from "./shell.js";
import { getUptime } from "./uptime.js";

interface ContactRow {
  id: number;
  agent_id: number;
  display_name: string;
  enabled: boolean;
  service: string | null;
  identifier: string | null;
}

interface Contact {
  name: string;
  enabled: boolean;
  identities: string[];
}

interface AgentDetails {
  agent: Agent;
  lastActivity: Date | undefined;
  contacts: Contact[];
  cronEntries: CronEntry[];
}

// The scheduler reads cron expressions in the server's local time zone, so
// showing every time in that zone keeps schedules and timestamps comparable.
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

const TIME_FORMAT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: TIME_ZONE,
});

function formatTime(date: Date): string {
  return escapeHtml(TIME_FORMAT.format(date));
}

function renderItem(title: string, details: string[] = []): string {
  const detailLines = details.map((detail) => `<span class="sb-list-item-sub sb-pre">${detail}</span>`).join("");
  return `<div class="sb-item">${title}${detailLines}</div>`;
}

function renderGroup(label: string, items: string[], emptyText: string = ""): string {
  const body = items.length > 0 ? items.join("") : `<div class="sb-item sb-muted">${emptyText}</div>`;
  return `<div class="sb-item-group"><h3 class="sb-label">${label}</h3>${body}</div>`;
}

function renderGrant(name: string, access: Set<string> | "*", allText: string, notes: string[] = []): string {
  const scope = access === "*" ? allText : `Only ${[...access].sort().map(escapeHtml).join(", ")}`;
  return renderItem(`<span class="sb-mono">${escapeHtml(name)}</span>`, [scope, ...notes]);
}

function renderTools(allowedTools: string[], registeredTools: Set<string>): string {
  if (allowsAllTools(allowedTools)) {
    return renderGroup("Tools", [renderItem("All tools", ["Includes send_agent_message and manage_scripts"])]);
  }
  const grants = [...buildToolAccessMap(allowedTools)].sort(([first], [second]) => first.localeCompare(second));
  return renderGroup(
    "Tools",
    grants.map(([name, access]) => {
      const notes = registeredTools.has(name) ? [] : ["Not available: this tool is not set up"];
      return renderGrant(name, access, "All actions", notes);
    }),
  );
}

function renderPlugins(allowedPlugins: string[]): string {
  // The plugin call check treats a wildcard anywhere in the list as access to
  // everything, whatever else is listed.
  if (allowedPlugins.includes("*")) {
    return renderGroup("Plugins", [renderItem("All plugins")]);
  }
  const grants = [...buildPluginAccessMap(allowedPlugins)].sort(([first], [second]) => first.localeCompare(second));
  return renderGroup("Plugins", grants.map(([name, access]) => renderGrant(name, access, "All tools")), "No plugins");
}

function renderContact(contact: Contact): string {
  const status = contact.enabled
    ? '<span class="sb-status is-on"><span class="sb-dot sb-dot-on"></span>Enabled</span>'
    : '<span class="sb-status is-off"><span class="sb-dot"></span>Disabled</span>';
  return renderItem(
    `<div class="sb-item-head"><span>${escapeHtml(contact.name)}</span>${status}</div>`,
    contact.identities.map(escapeHtml),
  );
}

function renderCronEntry(entry: CronEntry): string {
  const when = entry.fireAt !== null
    ? `<span>Once, ${formatTime(entry.fireAt)}</span>`
    : `<span class="sb-mono">${escapeHtml(entry.cronExpression ?? "")}</span>`;
  const details = [escapeHtml(entry.note)];
  if (entry.script !== "") {
    details.push(`Script: ${escapeHtml(entry.script)}`);
  }
  return renderItem(when, details);
}

function renderInstructions(systemPrompt: string): string {
  if (systemPrompt.trim() === "") {
    return renderGroup("Instructions", [], "No instructions");
  }
  return `<details><summary class="sb-label">Instructions</summary><div class="sb-value-block">${escapeHtml(systemPrompt)}</div></details>`;
}

function renderAgentCard(details: AgentDetails, registeredTools: Set<string>): string {
  const { agent, lastActivity, contacts, cronEntries } = details;
  const headingId = `agent-${agent.id}`;
  return `<section class="sb-card sb-agent" aria-labelledby="${headingId}">
    <div class="sb-card-h"><h2 class="sb-h2" id="${headingId}">${escapeHtml(agent.name)}</h2><span class="sb-small sb-muted">Agent ${agent.id}</span></div>
    <div class="sb-card-b sb-stack">
      <div class="sb-agent-grid">
        ${renderGroup("Created", [renderItem(formatTime(agent.createdAt))])}
        ${renderGroup("Last activity", [renderItem(lastActivity === undefined ? "Never" : formatTime(lastActivity))])}
        ${renderTools(agent.allowedTools, registeredTools)}
        ${renderPlugins(agent.allowedPlugins)}
        ${renderGroup("Contacts", contacts.map(renderContact), "No contacts")}
        ${renderGroup("Scheduled jobs", cronEntries.map(renderCronEntry), "No scheduled jobs")}
      </div>
      ${renderInstructions(agent.systemPrompt)}
    </div>
  </section>`;
}

function buildContent(agents: AgentDetails[], registeredTools: Set<string>): string {
  const heading = '<div class="sb-page-h"><h1 class="sb-h1">Agents</h1></div>';
  if (agents.length === 0) {
    return `${heading}
  <div class="sb-card"><div class="sb-state"><strong>No subagents yet</strong><p>Subagents appear here once the main agent creates them.</p></div></div>`;
  }
  // These notes are outside the page heading because that is hidden on mobile.
  return `${heading}
  <div class="sb-small sb-muted">
    <div>Times are in ${escapeHtml(TIME_ZONE)}.</div>
    <div>Plugin access is what the subagent was given. The <a href="/settings/plugins">Plugins page</a> shows which plugins and tools are turned on.</div>
  </div>
  <div class="sb-stack">
  ${agents.map((details) => renderAgentCard(details, registeredTools)).join("\n  ")}
  </div>`;
}

function groupContacts(rows: ContactRow[]): Map<number, Contact[]> {
  const contactsById = new Map<number, Contact>();
  const contactsByAgent = new Map<number, Contact[]>();
  for (const row of rows) {
    let contact = contactsById.get(row.id);
    if (contact === undefined) {
      contact = { name: row.display_name, enabled: row.enabled, identities: [] };
      contactsById.set(row.id, contact);
      const agentContacts = contactsByAgent.get(row.agent_id) ?? [];
      agentContacts.push(contact);
      contactsByAgent.set(row.agent_id, agentContacts);
    }
    if (row.service !== null && row.identifier !== null) {
      contact.identities.push(`${row.service}: ${row.identifier}`);
    }
  }
  return contactsByAgent;
}

async function loadAgentDetails(pool: pg.Pool): Promise<AgentDetails[]> {
  const mainAgentId = getMainAgentId();
  const [agents, activity, contactRows, cronEntries] = await Promise.all([
    listAgents(pool),
    pool.query<{ agent_id: number; last_activity: Date }>(
      "SELECT agent_id, MAX(created_at) AS last_activity FROM messages WHERE agent_id <> $1 GROUP BY agent_id",
      [mainAgentId],
    ),
    pool.query<ContactRow>(
      `SELECT i.id, i.agent_id, i.display_name, i.enabled, ii.service, ii.identifier
       FROM interlocutors i
       LEFT JOIN interlocutor_identities ii ON ii.interlocutor_id = i.id AND ii.identifier IS NOT NULL
       WHERE i.agent_id <> $1
       ORDER BY i.id, ii.id`,
      [mainAgentId],
    ),
    listCronEntries(pool),
  ]);

  const lastActivityByAgent = new Map(activity.rows.map((row) => [row.agent_id, row.last_activity]));
  const contactsByAgent = groupContacts(contactRows.rows);

  return agents
    .filter((agent) => agent.id !== mainAgentId)
    .map((agent) => ({
      agent,
      lastActivity: lastActivityByAgent.get(agent.id),
      contacts: contactsByAgent.get(agent.id) ?? [],
      cronEntries: cronEntries.filter((entry) => entry.agentId === agent.id),
    }));
}

export async function serveAgentsPage(
  response: http.ServerResponse,
  config: Config,
  pool: pg.Pool,
): Promise<void> {
  try {
    const agents = await loadAgentDetails(pool);
    const registeredTools = new Set(buildAgentTools(config, pool).map((tool) => tool.name));
    const html = renderPageShell({
      title: "Agents",
      content: buildContent(agents, registeredTools),
      nav: { active: "agents", model: config.model, uptime: getUptime() },
    });
    log.debug(`[stavrobot] serveAgentsPage: serving ${agents.length} subagent(s)`);
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(html);
  } catch (error) {
    log.error("[stavrobot] Error serving agents page:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: errorMessage }));
  }
}
