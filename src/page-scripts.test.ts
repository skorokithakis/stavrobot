import { readdirSync, readFileSync } from "fs";
import type http from "http";
import path from "path";
import type pg from "pg";
import vm from "vm";
import { describe, expect, it, vi } from "vitest";

vi.mock("./database.js", async () => {
  const actual = await vi.importActual<typeof import("./database.js")>("./database.js");
  return { ...actual, getMainAgentId: (): number => 1 };
});

vi.mock("./scripts.js", async () => {
  const actual = await vi.importActual<typeof import("./scripts.js")>("./scripts.js");
  return {
    ...actual,
    listScriptNames: vi.fn().mockResolvedValue([]),
    readScriptContent: vi.fn().mockResolvedValue({ error: "not found" }),
  };
});

import { serveApprovalsPage } from "./approvals-page.js";
import type { Config } from "./config.js";
import { serveConfigFormPage, serveConfigTextPage } from "./config-page.js";
import { serveExplorerPage } from "./explorer.js";
import { serveHomePage } from "./home.js";
import { serveLoginPage } from "./login.js";
import { servePluginsPage } from "./plugins.js";
import { serveScriptsPage } from "./scripts-page.js";
import { serveAllowlistPage } from "./settings.js";
import { serveSignalCaptchaPage } from "./signal-captcha.js";
import { serveWhatsappPage } from "./whatsapp-page.js";

// Each page is a TypeScript template literal, so a string escape that is wrong
// once (a "\n" that the template turns into a real line break inside a string
// literal) shows up only in the HTML the browser receives. The browser then drops
// the whole script with a syntax error and the page stays dead, and nothing
// here runs the script, so the defect is found only by parsing the script the
// way the browser does. Parsing is all that happens: the scripts need a DOM
// the moment they start.

interface Page {
  name: string;
  serve(response: http.ServerResponse, config: Config): Promise<void> | void;
}

const STATS = { total: "0", web: "0", owner: "0", others: "0", agents: "0" };

function makeConfig(): Config {
  return {
    provider: "anthropic",
    model: "test-model",
    publicHostname: "https://example.com",
    password: "test-password",
    baseSystemPrompt: "",
    compactionPrompt: "",
    compactionBulletPrompt: "",
    baseAgentPrompt: "",
    owner: { name: "Owner" },
  } as unknown as Config;
}

function makePool(): pg.Pool {
  return { query: vi.fn().mockResolvedValue({ rows: [STATS] }) } as unknown as pg.Pool;
}

const PAGES: Page[] = [
  { name: "login", serve: serveLoginPage },
  {
    name: "overview",
    serve: (response, config) => serveHomePage(response, config, makePool()),
  },
  { name: "approvals", serve: serveApprovalsPage },
  { name: "allowlist", serve: serveAllowlistPage },
  { name: "Signal captcha", serve: (response) => serveSignalCaptchaPage(response) },
  { name: "config", serve: serveConfigFormPage },
  { name: "config text", serve: serveConfigTextPage },
  { name: "database", serve: serveExplorerPage },
  { name: "plugins", serve: servePluginsPage },
  {
    name: "scripts",
    serve: (response, config) => serveScriptsPage(response, config, makePool()),
  },
  { name: "WhatsApp", serve: serveWhatsappPage },
];

async function renderHtml(page: Page): Promise<string> {
  let html = "";
  const response = {
    writeHead(status: number): void {
      expect(status).toBe(200);
    },
    end(body: string): void {
      html = body;
    },
  } as unknown as http.ServerResponse;
  await page.serve(response, makeConfig());
  return html;
}

interface ScriptElement {
  attributes: string;
  code: string;
}

function scriptElements(html: string): ScriptElement[] {
  const elements: ScriptElement[] = [];
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    elements.push({ attributes: match[1], code: match[2] });
  }
  return elements;
}

// Every page today has only two kinds of script: a bare <script> with classic code,
// and a <script src=...> with no code of its own. Any other form (a type, a
// module, a data attribute) fails here, so the test is extended on purpose
// instead of skipping or misparsing a script without notice.
function isInlineJavaScript(element: ScriptElement): boolean {
  if (/^\s+src=/i.test(element.attributes)) {
    return false;
  }
  expect(element.attributes.trim(), "a script tag with attributes this test does not know how to parse").toBe("");
  return true;
}

function inlineScripts(page: Page, html: string): string[] {
  const scripts = scriptElements(html).filter(isInlineJavaScript).map((element) => element.code);
  expect(scripts.length, `the ${page.name} page embeds no inline script, so there is nothing checked`).toBeGreaterThan(0);
  return scripts;
}

describe("inline scripts of server-rendered pages", (): void => {
  it.each(PAGES)("parses every inline script of the $name page", async (page: Page): Promise<void> => {
    const html = await renderHtml(page);
    inlineScripts(page, html).forEach((code, index) => {
      expect(() => new vm.Script(code, { filename: `${page.name} page, inline script ${index + 1}` })).not.toThrow();
    });
  });

  // A page added later is checked only if it is listed above, so this fails when
  // a module starts to embed a script and is not in the list.
  it("lists every module that embeds a script", (): void => {
    const sourceDirectory = import.meta.dirname;
    const embedding = readdirSync(sourceDirectory, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .filter((file) => /<script\b/i.test(readFileSync(path.join(sourceDirectory, file), "utf8")))
      .map((file) => file.slice(0, -".ts".length))
      .sort();
    expect(embedding).toEqual(["approvals-page", "config-page", "explorer", "home", "login", "plugins", "scripts-page", "settings", "signal-captcha", "whatsapp-page"]);
  });
});
