import fs from "fs";
import { describe, expect, it } from "vitest";
import { CONFIG_SECTIONS } from "./config-fields.js";

// Settings in the example are lines "key = value" or "[table]", live or
// commented out with "# ". Deeper indentation is prose or the worker code.
function exampleSettings(): string[] {
  const settings: string[] = [];
  let table = "";
  for (const line of fs.readFileSync("config.example.toml", "utf-8").split("\n")) {
    const header = /^(?:# )?\[([\w.]+)\]\s*$/.exec(line);
    if (header !== null) {
      table = header[1];
      settings.push(table);
      continue;
    }
    const assignment = /^(?:# )?(\w+) = /.exec(line);
    if (assignment !== null) {
      settings.push(table === "" ? assignment[1] : `${table}.${assignment[1]}`);
    }
  }
  return settings;
}

describe("the config field list", (): void => {
  it("has every setting and section of config.example.toml", (): void => {
    const fields = CONFIG_SECTIONS.flatMap((section) => section.fields);
    const known = new Set([
      ...fields.map((field) => field.path),
      ...CONFIG_SECTIONS.flatMap((section) => section.table ?? []),
      "owner",
    ]);
    const tokenMaps = fields.filter((field) => field.type === "tokenMap").map((field) => `${field.path}.`);
    const settings = exampleSettings();

    expect(settings).toEqual(expect.arrayContaining(["apiKey", "email", "email.smtpPort", "openaiApi.tokens"]));
    expect(settings.filter((setting) => !known.has(setting) && !tokenMaps.some((prefix) => setting.startsWith(prefix)))).toEqual([]);
  });
});
