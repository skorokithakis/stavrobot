import type http from "http";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildAgentTools } from "./agent/index.js";
import { filterToolsForSubagent } from "./agent/plugins.js";
import { serveAgentsPage } from "./agents-page.js";
import type { Config } from "./config.js";

// The page reads the time zone when it loads, so it has to be fixed before the imports.
vi.hoisted((): void => {
  process.env.TZ = "UTC";
});

vi.mock("./database.js", async () => {
  const actual = await vi.importActual<typeof import("./database.js")>("./database.js");
  return { ...actual, getMainAgentId: (): number => 1 };
});

interface Rows {
  agents?: unknown[];
  activity?: unknown[];
  contacts?: unknown[];
  cronEntries?: unknown[];
}

function makeAgentRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 2,
    name: "helper",
    system_prompt: "",
    allowed_tools: [],
    allowed_plugins: [],
    created_at: new Date("2026-11-01T10:00:00Z"),
    ...overrides,
  };
}

function makePool(rows: Rows): pg.Pool {
  return {
    query: vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes("FROM agents")) return { rows: rows.agents ?? [] };
      if (sql.includes("FROM messages")) return { rows: rows.activity ?? [] };
      if (sql.includes("FROM interlocutors")) return { rows: rows.contacts ?? [] };
      if (sql.includes("FROM cron_entries")) return { rows: rows.cronEntries ?? [] };
      throw new Error(`Unexpected query: ${sql}`);
    }),
  } as unknown as pg.Pool;
}

async function render(rows: Rows, config: Partial<Config> = {}): Promise<string> {
  let body = "";
  const response = {
    writeHead: vi.fn(),
    end(chunk: string): void {
      body = chunk;
    },
  } as unknown as http.ServerResponse;
  await serveAgentsPage(response, { model: "test-model", ...config } as Config, makePool(rows));
  return body;
}

function summaryText(html: string): string {
  const match = html.match(/<\/h2><span[^>]*>([^<]*)<\/span>/);
  if (match === null) throw new Error("No summary line");
  return match[1];
}

// Reduces one section of an agent row to its visible text.
function groupText(html: string, label: string): string {
  const start = html.indexOf(`>${label}</h3>`);
  const end = html.indexOf("</section>", start);
  return html.slice(start + 1, end).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

describe("serveAgentsPage — effective permissions", (): void => {
  it("shows the permissions that enforcement grants, not the raw lists", async (): Promise<void> => {
    const html = await render({
      agents: [
        makeAgentRow({
          allowed_tools: [
            "manage_uploads.write",
            "manage_uploads.read",
            "db_search.anything",
            "db_search",
            "manage_knowledge.read",
            "send_agent_message",
            "manage_scripts",
            "run_plugin_tool",
          ],
          allowed_plugins: ["weather.get_forecast", "weather", "caldav.list_events"],
        }),
      ],
    });

    expect(groupText(html, "Tools")).toBe(
      "Tools db_search All actions manage_knowledge All actions manage_uploads Only read, write",
    );
    expect(groupText(html, "Plugins")).toBe("Plugins caldav Only list_events weather All tools");
    expect(summaryText(html)).toBe("3 tools · 2 plugins");
  });

  it("marks a granted channel tool only when its channel is not set up", async (): Promise<void> => {
    const html = await render(
      { agents: [makeAgentRow({ allowed_tools: ["send_signal_message", "send_telegram_message"] })] },
      { signal: {} as Config["signal"] },
    );

    expect(groupText(html, "Tools")).toBe(
      "Tools manage_knowledge All actions send_signal_message All actions " +
        "send_telegram_message All actions Not available: this tool is not set up",
    );
  });

  it("lists the same tools as enforcement for wildcard and forbidden grants", async (): Promise<void> => {
    const allowedTools = [null, "*", "execute_sql", "manage_scripts", "db_search", "manage_uploads.read"] as unknown as string[];
    const html = await render({
      agents: [makeAgentRow({ allowed_tools: allowedTools, allowed_plugins: ["weather.get_forecast", "*"] })],
    });
    const enforced = filterToolsForSubagent(buildAgentTools({} as Config, makePool({})), allowedTools, []);

    expect(groupText(html, "Tools")).toBe(
      "Tools db_search All actions manage_knowledge All actions manage_uploads Only read",
    );
    expect(enforced.map((tool) => tool.name).sort()).toEqual(["db_search", "manage_knowledge", "manage_uploads"]);
    expect(groupText(html, "Plugins")).toBe("Plugins All plugins");
    expect(summaryText(html)).toBe("3 tools · All plugins");
  });
});

describe("serveAgentsPage — last activity", (): void => {
  afterEach((): void => {
    vi.useRealTimers();
  });

  it("shows each agent its own relative and exact activity time", async (): Promise<void> => {
    vi.useFakeTimers({ now: new Date("2026-12-22T12:00:00Z") });

    const html = await render({
      agents: [makeAgentRow(), makeAgentRow({ id: 3, name: "idle" })],
      activity: [{ agent_id: 2, last_activity: new Date("2026-12-22T09:00:00Z") }],
    });

    const [active, idle] = html.split('<details class="sb-disclosure sb-agent">').slice(1);
    expect(active).toContain(">Last active 3 hours ago</span></summary>");
    expect(active).toContain("Last active 22 Dec 2026, 09:00</p>");
    expect(idle).toContain(">Never active</span></summary>");
    expect(idle).not.toContain("Last active");
  });
});

describe("serveAgentsPage — escaping", (): void => {
  it("escapes every agent-written string", async (): Promise<void> => {
    const payload = (field: string): string => `<img src=x alt="${field}">`;
    const html = await render({
      agents: [
        makeAgentRow({
          name: payload("name"),
          system_prompt: payload("prompt"),
          allowed_tools: [payload("tool"), `manage_cron.${payload("action")}`],
          allowed_plugins: [payload("plugin"), `weather.${payload("plugintool")}`],
        }),
      ],
      contacts: [
        { id: 1, agent_id: 2, display_name: payload("contact"), enabled: true, service: "email", identifier: payload("identifier") },
      ],
      cronEntries: [
        { id: 1, agent_id: 2, cron_expression: payload("schedule"), fire_at: null, note: payload("note"), script: payload("script"), timeout_seconds: 30 },
      ],
    });

    expect(html).not.toContain("<img");
    for (const field of ["name", "prompt", "action", "plugin", "plugintool", "contact", "identifier", "schedule", "note", "script"]) {
      expect(html).toContain(`alt=&quot;${field}&quot;`);
    }
  });
});
