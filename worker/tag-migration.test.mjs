import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { getTagPage, runTagIndexPage, runTagPageTagIndexPage } from "./tag-index.ts";

const migrationDirectory = new URL("../migrations/", import.meta.url);
const migrationNames = readdirSync(migrationDirectory).filter((name) => name.endsWith(".sql")).sort();

function applyMigrations(db, names) {
  for (const name of names) db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
}

function d1(db) {
  return {
    prepare(query) { return { bind(...values) { return {
      async first() { return db.prepare(query).get(...values) ?? null; },
      async all() { return { results: db.prepare(query).all(...values) }; },
      async run() { return { meta: db.prepare(query).run(...values) }; }
    }; } }; },
    async batch(statements) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const statement of statements) {
          const result = await statement.run();
          results.push(result);
        }
        db.exec("COMMIT");
        return results;
      } catch (cause) { db.exec("ROLLBACK"); throw cause; }
    }
  };
}

describe("workspace tag migration", () => {
  it("supports a clean install through the latest migration", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON");
      applyMigrations(db, migrationNames);
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
      expect(tables).toEqual(expect.arrayContaining(["tag_pages", "tag_names", "note_tag_tokens", "note_tag_index", "tag_index_state", "tag_page_tag_tokens", "tag_page_tag_index"]));
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { db.close(); }
  });

  it("upgrades a multi-owner 0019 fixture without modifying legacy notes or tags", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON");
      applyMigrations(db, migrationNames.filter((name) => !/^002[01]_/.test(name)));
      db.exec(`INSERT INTO users (owner_id, email) VALUES ('one', 'one@example.com'), ('two', 'two@example.com');
        INSERT INTO workspaces (id, owner_id, name) VALUES ('one-a', 'one', 'A'), ('one-b', 'one', 'B'), ('two-a', 'two', 'A');
        INSERT INTO notes (id, workspace_id, owner_id, path, title, body, version) VALUES
          ('a1', 'one-a', 'one', 'a.md', 'a', '#Research', 4),
          ('b1', 'one-b', 'one', 'b.md', 'b', '#research', 8),
          ('c1', 'two-a', 'two', 'c.md', 'c', '#Research', 2);
        INSERT INTO tags (owner_id, note_id, tag) VALUES ('one', 'a1', 'Research'), ('one', 'b1', 'research'), ('two', 'c1', 'Research');`);
      const beforeNotes = db.prepare("SELECT id, workspace_id, owner_id, body, version FROM notes ORDER BY id").all();
      const beforeTags = db.prepare("SELECT owner_id, note_id, tag FROM tags ORDER BY owner_id, note_id").all();
      applyMigrations(db, migrationNames.filter((name) => /^002[01]_/.test(name)));
      const DB = d1(db);
      const a = await runTagIndexPage(DB, { owner_id: "one", workspace_id: "one-a" });
      const b = await runTagIndexPage(DB, { owner_id: "one", workspace_id: "one-b" });
      const c = await runTagIndexPage(DB, { owner_id: "two", workspace_id: "two-a" });
      expect([a.status, b.status, c.status]).toEqual(["ready", "ready", "ready"]);
      const sourceId = db.prepare("SELECT tag_id FROM note_tag_tokens WHERE note_id = 'a1'").get().tag_id;
      db.prepare("UPDATE tag_pages SET description_md = '#Method #method', version = version + 1 WHERE id = ? AND workspace_id = 'one-a'").run(sourceId);
      let pageState = await runTagPageTagIndexPage(DB, { owner_id: "one", workspace_id: "one-a" });
      while (pageState.status === "pending") pageState = await runTagPageTagIndexPage(DB, { owner_id: "one", workspace_id: "one-a" });
      expect(pageState.status).toBe("ready");
      const source = await getTagPage(DB, { owner_id: "one", workspace_id: "one-a" }, sourceId);
      expect(source.taggedTags).toHaveLength(1);
      expect(source.taggedTags[0]).toMatchObject({ name: "Method", occurrences: 2 });
      const definitions = db.prepare("SELECT owner_id, workspace_id, key FROM tag_names ORDER BY owner_id, workspace_id").all();
      expect(definitions).toEqual([
        { owner_id: "one", workspace_id: "one-a", key: "method" },
        { owner_id: "one", workspace_id: "one-a", key: "research" },
        { owner_id: "one", workspace_id: "one-b", key: "research" },
        { owner_id: "two", workspace_id: "two-a", key: "research" }
      ]);
      expect(db.prepare("SELECT id, workspace_id, owner_id, body, version FROM notes ORDER BY id").all()).toEqual(beforeNotes);
      expect(db.prepare("SELECT owner_id, note_id, tag FROM tags ORDER BY owner_id, note_id").all()).toEqual(beforeTags);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { db.close(); }
  });
});
