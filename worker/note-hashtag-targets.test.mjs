import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { indexNoteHashtags } from "./note-hashtag-index.ts";
import { listNoteHashtagSources, listNoteHashtagTagSources, listNoteHashtagTargets, resolveNoteHashtagTarget } from "./note-hashtag-targets.ts";

const owner = "owner:targets";
const scope = { owner_id: owner, workspace_id: "primary" };
const openDatabases = [];

afterEach(() => { for (const db of openDatabases.splice(0)) db.close(); });

function setup() {
  const sql = new DatabaseSync(":memory:");
  openDatabases.push(sql);
  sql.exec("PRAGMA foreign_keys = ON");
  for (const migration of ["0001_initial.sql", "0020_workspace_tag_management.sql", "0021_tag_page_tag_index.sql", "0022_note_hashtag_targets.sql"]) {
    sql.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), "utf8"));
  }
  sql.exec(`INSERT INTO users (owner_id, email) VALUES ('${owner}', 'targets@example.com'), ('other', 'other@example.com');
    INSERT INTO workspaces (id, owner_id, name) VALUES
      ('primary', '${owner}', 'Primary'), ('second', '${owner}', 'Second'), ('other-space', 'other', 'Other');`);
  const queries = [];
  const DB = {
    prepare(query) {
      return { bind(...values) {
        queries.push({ query, values });
        return {
          async first() { return sql.prepare(query).get(...values) ?? null; },
          async all() { return { success: true, results: sql.prepare(query).all(...values) }; },
          async run() { return { meta: sql.prepare(query).run(...values) }; }
        };
      } };
    },
    async batch(statements) {
      sql.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sql.exec("COMMIT");
        return results;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    }
  };
  const insert = sql.prepare("INSERT INTO notes (id, workspace_id, owner_id, path, title, body, version) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const note = (id, title, body = "", targetScope = scope, version = 1) => {
    insert.run(id, targetScope.workspace_id, targetScope.owner_id, `${id}.md`, title, body, version);
    return { id, title, body, version };
  };
  const addTag = (id, key, label = key, targetScope = scope) => {
    sql.prepare("INSERT INTO tag_pages (id, owner_id, workspace_id) VALUES (?, ?, ?)")
      .run(id, targetScope.owner_id, targetScope.workspace_id);
    sql.prepare("INSERT INTO tag_names (owner_id, workspace_id, key, tag_id, label, is_primary) VALUES (?, ?, ?, ?, ?, 1)")
      .run(targetScope.owner_id, targetScope.workspace_id, key, id, label);
  };
  return { sql, DB, queries, note, addTag };
}

async function index(DB, note, targetScope = scope) {
  await indexNoteHashtags(DB, targetScope, note);
}

describe("note hashtag target queries", () => {
  it("resolves unique notes first, reports ambiguity, and only reads existing active tag definitions", async () => {
    const { sql, DB, note, addTag } = setup();
    const first = note("first", "Research");
    const second = note("second", "Research");
    const unique = note("unique", "Unique");
    const ref = note("ref", "Reference", "#research #unique #tagonly #missing");
    const foreignUnique = note("foreign-unique", "Unique", "#unique", { owner_id: owner, workspace_id: "second" });
    for (const item of [first, second, unique, ref, foreignUnique]) {
      await index(DB, item, item.id === "foreign-unique" ? { owner_id: owner, workspace_id: "second" } : scope);
    }
    addTag("research-tag", "research", "Research tag");
    addTag("unique-tag", "unique", "Unique tag");
    addTag("only-tag", "tagonly", "Existing tag");

    expect(await resolveNoteHashtagTarget(DB, scope, "RESEARCH")).toEqual({
      status: "ready", target: { type: "ambiguous", candidates: [
        { id: "first", path: "first.md", title: "Research" }, { id: "second", path: "second.md", title: "Research" }
      ], key: "research" }
    });
    expect(await resolveNoteHashtagTarget(DB, scope, "UNIQUE")).toEqual({
      status: "ready", target: { type: "note", id: "unique", name: "Unique", path: "unique.md", key: "unique" }
    });
    expect(await resolveNoteHashtagTarget(DB, scope, "tagonly")).toEqual({
      status: "ready", target: { type: "tag", id: "only-tag", name: "Existing tag", key: "tagonly" }
    });
    expect(await resolveNoteHashtagTarget(DB, scope, "missing")).toEqual({
      status: "ready", target: { type: "missing", key: "missing" }
    });
    expect(sql.prepare("SELECT key FROM tag_names WHERE owner_id = ? AND workspace_id = ? ORDER BY key")
      .all(owner, "primary")).toEqual([
      { key: "research" }, { key: "tagonly" }, { key: "unique" }
    ]);
  });

  it("lists semantic targets with distinct source-note usage across multiple keys", async () => {
    const { DB, sql, note, addTag } = setup();
    const target = note("target", "Alpha", "---\naliases: [Alias]\n---\n");
    const collisionA = note("collision-a", "Collision");
    const collisionB = note("collision-b", "Other", "---\naliases: [Collision]\n---\n");
    const sourceA = note("source-a", "Source A", "#alpha #alias #collision #collision-alias #orphan");
    const sourceB = note("source-b", "Source B", "#ALIAS #collision #orphan");
    for (const item of [target, collisionA, collisionB, sourceA, sourceB]) await index(DB, item);
    addTag("collision-tag", "collision", "Collision tag");
    sql.prepare("INSERT INTO tag_names (owner_id, workspace_id, key, tag_id, label, is_primary) VALUES (?, ?, ?, ?, ?, 0)")
      .run(owner, "primary", "collision-alias", "collision-tag", "Collision Alias");
    expect(await resolveNoteHashtagTarget(DB, scope, "collision-alias")).toMatchObject({
      status: "ready", target: { type: "tag", id: "collision-tag", name: "Collision tag" }
    });

    const result = await listNoteHashtagTargets(DB, scope, { limit: 2 });
    expect(result).toMatchObject({ status: "ready", total: 2, limit: 2, offset: 0 });
    if (result.status !== "ready") throw new Error("Expected ready target list");
    expect(result.targets).toEqual([
      { type: "note", id: "target", name: "Alpha", path: "target.md", keys: ["alias", "alpha"], use_count: 2 },
      { type: "tag", id: "collision-tag", name: "Collision tag", keys: ["collision", "collision-alias"], use_count: 2 }
    ]);
    expect(await listNoteHashtagTargets(DB, scope, { limit: 2, offset: 2 })).toMatchObject({
      status: "ready", total: 2, targets: []
    });
    expect(await listNoteHashtagTargets(DB, scope, { query: "alpha" })).toMatchObject({
      status: "ready", total: 1, targets: [{ type: "note", id: "target", keys: ["alias", "alpha"] }]
    });
  });

  it("finds distinct sources only through keys uniquely owned by the target note", async () => {
    const { DB, note, queries } = setup();
    const target = note("target", "Goal", "---\naliases: [Alias, Shared]\n---\n");
    const other = note("other-target", "Other", "---\naliases: [Shared]\n---\n");
    const sourceA = note("source-a", "Source A", "#goal #alias #shared");
    const sourceB = note("source-b", "Source B", "#alias #shared");
    const outOfScope = note("outside", "Outside", "#goal", { owner_id: owner, workspace_id: "second" });
    for (const item of [target, other, sourceA, sourceB, outOfScope]) {
      await index(DB, item, item.id === "outside" ? { owner_id: owner, workspace_id: "second" } : scope);
    }

    const result = await listNoteHashtagSources(DB, scope, "target", { limit: 1 });
    expect(result).toMatchObject({ status: "ready", total: 2, limit: 1 });
    if (result.status !== "ready") throw new Error("Expected ready source list");
    expect(result.sources).toEqual([{ id: "source-a", title: "Source A", path: "source-a.md", version: 1,
      matched_labels: "alias, goal", occurrences: 2 }]);
    expect(await listNoteHashtagSources(DB, scope, "target", { limit: 1, offset: 1 })).toMatchObject({
      status: "ready", total: 2,
      sources: [{ id: "source-b", title: "Source B", path: "source-b.md", version: 1,
        matched_labels: "alias", occurrences: 1 }]
    });

    const queryLog = queries.filter(({ query }) => /note_hashtag_(names|tokens)/i.test(query));
    expect(queryLog.every(({ query }) => !/\bbody\b|group_concat/i.test(query))).toBe(true);
    const tokenQuery = queryLog.find(({ query }) => /eligible_sources/.test(query));
    const plan = DB.prepare(`EXPLAIN QUERY PLAN ${tokenQuery.query}`).bind(...tokenQuery.values);
    const planRows = (await plan.all()).results.map(({ detail }) => detail).join("\n");
    expect(planRows).toContain("idx_note_hashtag_tokens_key");
    expect(planRows).toContain("idx_note_hashtag_names_note");
  });

  it("finds general tag target sources from indexed tokens rather than note bodies", async () => {
    const { DB, sql, note, addTag, queries } = setup();
    const collisionA = note("collision-a", "Collision");
    const collisionB = note("collision-b", "Other", "---\naliases: [Collision]\n---\n");
    const sourceA = note("source-a", "Source A", "#collision #collision-alias");
    const sourceB = note("source-b", "Source B", "#collision");
    for (const item of [collisionA, collisionB, sourceA, sourceB]) await index(DB, item);
    addTag("collision-tag", "collision", "Collision tag");
    sql.prepare("INSERT INTO tag_names (owner_id, workspace_id, key, tag_id, label, is_primary) VALUES (?, ?, ?, ?, ?, 0)")
      .run(owner, "primary", "collision-alias", "collision-tag", "Collision Alias");

    const result = await listNoteHashtagTagSources(DB, scope, "collision-tag");
    expect(result).toMatchObject({ status: "ready", total: 2 });
    if (result.status !== "ready") throw new Error("Expected ready source list");
    expect(result.sources.map(({ id }) => id)).toEqual(["source-a", "source-b"]);
    expect(result.sources[0]).toMatchObject({ occurrences: 2, matched_labels: expect.stringContaining("collision") });
    expect(queries.filter(({ query }) => /eligible_sources/.test(query)).every(({ query }) => !/\bbody\b|group_concat/i.test(query))).toBe(true);
  });

  it("returns index status without partial results and observes version watermarks", async () => {
    const { sql, DB, note } = setup();
    const indexed = note("indexed", "Indexed", "#ready");
    await index(DB, indexed);
    const pending = note("pending", "Pending", "#ready");

    expect(await resolveNoteHashtagTarget(DB, scope, "ready")).toMatchObject({ status: "pending", index: { total: 2, indexed: 1 } });
    expect(await listNoteHashtagTargets(DB, scope)).toMatchObject({ status: "pending" });
    expect(await listNoteHashtagSources(DB, scope, "indexed")).toMatchObject({ status: "pending" });

    await index(DB, pending);
    sql.prepare("UPDATE note_hashtag_index_state SET status = 'failed' WHERE owner_id = ? AND workspace_id = ?")
      .run(owner, "primary");
    expect(await listNoteHashtagTargets(DB, scope)).toMatchObject({ status: "failed", index: { total: 2, indexed: 2 } });

    sql.prepare("UPDATE note_hashtag_index_state SET status = 'ready' WHERE owner_id = ? AND workspace_id = ?")
      .run(owner, "primary");
    sql.prepare("UPDATE notes SET version = version + 1 WHERE id = 'pending'").run();
    expect(await resolveNoteHashtagTarget(DB, scope, "ready")).toMatchObject({ status: "pending", index: { total: 2, indexed: 1 } });

    await index(DB, { ...pending, version: 2, body: "#new-key" });
    expect(await resolveNoteHashtagTarget(DB, scope, "new-key")).toEqual({
      status: "ready", target: { type: "missing", key: "new-key" }
    });
    expect(await listNoteHashtagTargets(DB, scope)).toMatchObject({ status: "ready", total: 0, targets: [] });
  });
});
