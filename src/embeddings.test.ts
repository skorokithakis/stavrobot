import { describe, it, expect } from "vitest";
import fs from "node:fs";
import { AUTO_SEARCH_BLOCK_HEADER } from "./embeddings.js";

describe("AUTO_SEARCH_BLOCK_HEADER", () => {
  // The SQL that builds the full-text index is frozen in a migration and duplicates
  // the literal, because a migration must keep working unchanged. If the header moves,
  // the index would keep cutting at the old one and blocks stored with the new one
  // would be indexed again, so a header change has to come with a new migration.
  it("is the literal the migrations cut indexed text at", () => {
    const migrationsSource = fs.readFileSync(new URL("./migrations.ts", import.meta.url), "utf-8");
    expect(migrationsSource).toContain(AUTO_SEARCH_BLOCK_HEADER);
  });
});
