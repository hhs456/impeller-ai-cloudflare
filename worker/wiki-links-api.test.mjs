import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { verifyNoteProposal } from "./index.ts";
import { loadWikiSnapshot, renameAgentWikiNote, WIKI_SNAPSHOT_MAX_BYTES, WIKI_SNAPSHOT_MAX_NOTES } from "./wiki-links.ts";

const owner = "email:notes@example.com";
const workspace = "mine";
const scope = { owner_id: owner, workspace_id: workspace };
const databases = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.restoreAllMocks();
});

function setup() {
  const sql = new DatabaseSync(":memory:");
  databases.push(sql);
  for (const filename of ["0001_initial.sql", "0003_note_context_and_usage.sql", "0023_wiki_link_lookup_indexes.sql"]) {
    sql.exec(readFileSync(new URL(`../migrations/${filename}`, import.meta.url), "utf8"));
  }
  sql.exec(`INSERT INTO users (owner_id, email) VALUES ('${owner}', 'notes@example.com'), ('foreign-owner', 'foreign@example.com');
    INSERT INTO workspaces (id, owner_id, name) VALUES ('mine', '${owner}', 'Mine'), ('second', '${owner}', 'Second'), ('foreign', 'foreign-owner', 'Foreign');`);
  const insert = sql.prepare("INSERT INTO notes (id, workspace_id, owner_id, path, title, body) VALUES (?, ?, ?, ?, ?, ?)");
  const note = (id, path, body = "", workspaceId = workspace, ownerId = owner) =>
    insert.run(id, workspaceId, ownerId, path, path.split("/").at(-1).replace(/\.md$/i, ""), body);
  const hooks = {};
  const DB = {
    prepare(query) {
      return { bind(...values) {
        return {
          async first() {
            if (query.includes("UPDATE notes SET")) hooks.beforeWrite?.(query);
            if (query.includes("UPDATE notes SET path = ?")) hooks.beforeRename?.();
            if (query.includes("DELETE FROM notes")) hooks.beforeDelete?.();
            return sql.prepare(query).get(...values) ?? null;
          },
          async all() {
            if (query.includes("SELECT n.id, n.version") && hooks.beforePage?.() === false) return { success: false, results: [] };
            return { success: true, results: sql.prepare(query).all(...values) };
          },
          async run() {
            hooks.beforeWrite?.(query);
            return { meta: sql.prepare(query).run(...values) };
          },
          get isRead() { return query.startsWith("SELECT"); }
        };
      } };
    },
    async batch(statements) { return Promise.all(statements.map((statement) => statement.isRead ? statement.all() : statement.run())); }
  };
  const env = { DB, APP_ENV: "development", DEV_AUTH_EMAIL: "notes@example.com", ACCESS_ALLOWED_EMAIL: "notes@example.com",
    NOTE_INDEX: { async deleteByIds() {} }, AI: { async run() { return {}; } } };
  const request = async (path, input, method = "PUT") => {
    const deferred = [];
    const response = await worker.fetch(new Request(`http://localhost${path}`, input === undefined ? undefined : {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(input)
    }), env, { waitUntil: (promise) => deferred.push(promise) });
    await Promise.all(deferred);
    return { status: response.status, payload: await response.json() };
  };
  const anchor = (id) => sql.prepare("INSERT INTO conversations (id, owner_id, workspace_id, model, note_id) VALUES ('chat', ?, ?, 'vendor/model', ?)")
    .run(owner, workspace, id);
  const stored = (id = "plan") => sql.prepare("SELECT path, body, version FROM notes WHERE id = ?").get(id);
  const preflight = (candidate) => request("/api/notes/plan/wiki-impact", candidate, "POST");
  const proposal = async (candidate) => {
    const deferred = [];
    const response = await verifyNoteProposal(env, { waitUntil: (promise) => deferred.push(promise) }, owner, "plan", candidate.version, candidate.body);
    await Promise.all(deferred);
    return { status: response.status, payload: await response.json() };
  };
  return { sql, DB, hooks, note, anchor, request, stored, preflight, proposal };
}

describe("Worker Wiki backlinks", () => {
  it("uses unique resolution of the saved Markdown, deduplicates sources and scopes them to the owner and workspace", async () => {
    const { note, sql, request } = setup();
    note("plan", "A/Plan.md", "---\naliases: [Roadmap]\n---\n");
    note("duplicate", "B/Plan.md");
    note("by-path", "By Path.md", "[[A/Plan]] [[A/Plan.md#h|label]]");
    note("by-alias", "By Alias.md", "[[roadmap]]");
    note("ambiguous", "Ambiguous.md", "[[Plan]]");
    note("invalid", "Invalid.md", "[[../A/Plan.md]] [[Missing/Plan.md]]");
    note("code", "Code.md", "`[[Roadmap]]` \\[[Roadmap]]\n\n```md\n[[Roadmap]]\n```");
    note("other-workspace", "Other.md", "[[A/Plan.md]]", "second");
    note("foreign", "Foreign.md", "[[A/Plan.md]]", "foreign", "foreign-owner");
    sql.prepare("INSERT INTO note_links (owner_id, workspace_id, source_note_id, target_title) VALUES (?, ?, 'ambiguous', 'Plan')").run(owner, workspace);

    await expect(request("/api/notes/plan/backlinks")).resolves.toEqual({ status: 200, payload: { backlinks: [
      { id: "by-alias", path: "By Alias.md", title: "By Alias" }, { id: "by-path", path: "By Path.md", title: "By Path" }
    ] } });
    await expect(request("/api/notes/duplicate/backlinks")).resolves.toEqual({ status: 200, payload: { backlinks: [] } });
    await expect(request("/api/notes/foreign/backlinks")).resolves.toMatchObject({ status: 404 });
  });

  it("fails closed on byte, note-count and incomplete-read limits", async () => {
    const { note, sql, hooks, request } = setup();
    note("plan", "Plan.md");
    note("source", "Source.md", "字".repeat(Math.ceil(WIKI_SNAPSHOT_MAX_BYTES / 3)));
    await expect(request("/api/notes/plan/backlinks")).resolves.toEqual({ status: 503, payload: { error: expect.any(String) } });
    await expect(request("/api/notes/plan", { path: "New.md", version: 1, body: "" })).resolves.toMatchObject({ status: 503 });

    sql.exec("DELETE FROM notes WHERE id = 'source'");
    for (let i = 0; i < WIKI_SNAPSHOT_MAX_NOTES; i++) note(`note-${i}`, `Note${i}.md`);
    await expect(request("/api/notes/plan/backlinks")).resolves.toMatchObject({ status: 503 });
    sql.exec("DELETE FROM notes WHERE id = 'note-0'");
    await expect(request("/api/notes/plan/backlinks")).resolves.toMatchObject({ status: 200, payload: { backlinks: [] } });

    hooks.beforePage = () => sql.exec("UPDATE notes SET version = version + 1 WHERE id = 'plan'");
    await expect(request("/api/notes/plan/backlinks")).resolves.toEqual({ status: 409, payload: { error: expect.any(String) } });
  });

  it("preserves bounded graph lookup results with the title and path indexes", () => {
    const { sql } = setup();
    const outgoing = `SELECT id, path, title FROM (
      SELECT n.id AS id, n.path AS path, n.title AS title FROM note_links l CROSS JOIN notes n
        WHERE n.workspace_id = l.workspace_id AND n.owner_id = l.owner_id AND lower(n.title) = lower(l.target_title)
          AND l.owner_id = ? AND l.workspace_id = ? AND l.source_note_id IN (?, ?)
      UNION
      SELECT n.id AS id, n.path AS path, n.title AS title FROM note_links l CROSS JOIN notes n
        WHERE n.workspace_id = l.workspace_id AND n.owner_id = l.owner_id AND lower(n.path) = lower(l.target_title || '.md')
          AND l.owner_id = ? AND l.workspace_id = ? AND l.source_note_id IN (?, ?)
    ) ORDER BY path LIMIT 100`;
    const incoming = `SELECT DISTINCT n.id, n.path, n.title FROM note_links l
      JOIN notes n ON n.id = l.source_note_id AND n.owner_id = l.owner_id AND n.workspace_id = l.workspace_id
      WHERE l.owner_id = ? AND l.workspace_id = ? AND (lower(l.target_title) = lower(?) OR lower(l.target_title) = lower(?)) ORDER BY n.path LIMIT 100`;
    const anchorOutgoing = `SELECT DISTINCT l.target_title, n.id, n.path, n.title, n.body FROM note_links l JOIN notes n
      ON n.workspace_id = l.workspace_id AND n.owner_id = l.owner_id
        AND (lower(n.title) = lower(l.target_title) OR lower(n.path) = lower(l.target_title || '.md'))
      WHERE l.owner_id = ? AND l.workspace_id = ? AND l.source_note_id = ? ORDER BY l.target_title LIMIT 40`;
    const anchorIncoming = `SELECT DISTINCT n.id, n.path, n.title, n.body FROM note_links l JOIN notes n
      ON n.id = l.source_note_id AND n.owner_id = l.owner_id AND n.workspace_id = l.workspace_id
      WHERE l.owner_id = ? AND l.workspace_id = ? AND (lower(l.target_title) = lower(?) OR lower(l.target_title) = lower(?))
      ORDER BY n.updated_at DESC, n.path LIMIT 12`;
    const source = (id, path, title = path.replace(/\.md$/i, ""), workspaceId = workspace, ownerId = owner) =>
      sql.prepare("INSERT INTO notes (id, workspace_id, owner_id, path, title) VALUES (?, ?, ?, ?, ?)").run(id, workspaceId, ownerId, path, title);
    source("seed", "Seed.md");
    source("ascii-title", "Ascii.md", "roadmap");
    source("path-hit", "Folder/Plan.md");
    source("title-hit", "Other.md", "Folder/Plan");
    source("alias-only", "Alias.md");
    sql.prepare("UPDATE notes SET body = ? WHERE id = 'alias-only'").run("---\naliases: [Alias Only]\n---\n");
    source("unicode", "Unicode.md", "Café");
    source("unicode-no-match", "Unicode No Match.md", "ÉCLAIR");
    source("foreign", "Foreign.md", "roadmap", "foreign", "foreign-owner");
    source("other-space", "Other Space.md", "roadmap", "second");
    for (let i = 0; i < 18; i++) source(`layer-${String(i).padStart(2, "0")}`, `Layer${i}.md`, `Layer ${String(i).padStart(2, "0")}`);
    const link = sql.prepare("INSERT INTO note_links (owner_id, workspace_id, source_note_id, target_title) VALUES (?, ?, ?, ?)");
    for (const [sourceId, target] of [["seed", "ROADMAP"], ["seed", "roadmap"], ["seed", "Folder/Plan"], ["seed", "Alias Only"],
      ["seed", "Missing"], ["seed", "Folder/Plan.md"], ["seed", "Café"], ["seed", "CAFÉ"], ["seed", "éclair"],
      ["ascii-title", "Folder/Plan"]]) {
      link.run(owner, workspace, sourceId, target);
    }
    for (let i = 0; i < 18; i++) link.run(owner, workspace, "seed", `Layer ${String(i).padStart(2, "0")}`);
    link.run(owner, "second", "other-space", "roadmap");
    link.run("foreign-owner", "foreign", "foreign", "roadmap");

    const select = (query, values) => sql.prepare(query).all(...values);
    const outValues = [owner, workspace, "seed", "ascii-title", owner, workspace, "seed", "ascii-title"];
    const inValues = [owner, workspace, "Roadmap", "Folder/Plan"];
    const anchorOutValues = [owner, workspace, "seed"];
    const anchorInValues = [owner, workspace, "Roadmap", "Folder/Plan"];

    sql.exec("DROP INDEX idx_notes_workspace_title_lower; DROP INDEX idx_notes_workspace_path_lower;");
    const before = { outgoing: select(outgoing, outValues), incoming: select(incoming, inValues),
      anchorOutgoing: select(anchorOutgoing, anchorOutValues), anchorIncoming: select(anchorIncoming, anchorInValues) };
    sql.exec(readFileSync(new URL("../migrations/0023_wiki_link_lookup_indexes.sql", import.meta.url), "utf8"));
    const after = { outgoing: select(outgoing, outValues), incoming: select(incoming, inValues),
      anchorOutgoing: select(anchorOutgoing, anchorOutValues), anchorIncoming: select(anchorIncoming, anchorInValues) };

    expect(after).toEqual(before);
    expect(before.outgoing).toHaveLength(22);
    expect(after.outgoing.slice(0, 16).map(({ id }) => id)).toEqual(before.outgoing.slice(0, 16).map(({ id }) => id));
    expect(before.incoming.map(({ id }) => id)).toEqual(["ascii-title", "seed"]);
    expect(before.outgoing.map(({ id }) => id)).toContain("unicode");
    expect(before.outgoing.map(({ id }) => id)).not.toContain("alias-only");
    expect(before.outgoing.map(({ id }) => id)).not.toContain("unicode-no-match");
  });

  it("uses title and path expression indexes for the highest-read forward graph query", () => {
    const { sql } = setup();
    const seeds = [];
    const insertNote = sql.prepare("INSERT INTO notes (id, workspace_id, owner_id, path, title) VALUES (?, ?, ?, ?, ?)");
    const insertLink = sql.prepare("INSERT INTO note_links (owner_id, workspace_id, source_note_id, target_title) VALUES (?, ?, ?, ?)");
    for (let i = 0; i < 16; i++) {
      const sourceId = `seed-${i}`;
      seeds.push(sourceId);
      insertNote.run(sourceId, workspace, owner, `${sourceId}.md`, sourceId);
      insertLink.run(owner, workspace, sourceId, `Target ${i}`);
    }
    for (let i = 0; i < 32; i++) {
      const target = `Target ${i}`;
      const title = i % 2 ? `Other ${i}` : target;
      const path = i % 2 ? `${target}.md` : `Title${i}.md`;
      insertNote.run(`target-${i}`, workspace, owner, path, title);
      insertNote.run(`irrelevant-${i}`, workspace, owner, `Other${i}.md`, `Unrelated ${i}`);
    }
    const placeholders = seeds.map(() => "?").join(",");
    const legacyQuery = `SELECT DISTINCT n.id, n.path, n.title FROM note_links l
      JOIN notes n ON n.workspace_id = l.workspace_id AND n.owner_id = l.owner_id
      AND (lower(n.title) = lower(l.target_title) OR lower(n.path) = lower(l.target_title || '.md'))
      WHERE l.owner_id = ? AND l.workspace_id = ? AND l.source_note_id IN (${placeholders}) LIMIT ?`;
    const optimizedQuery = `SELECT id, path, title FROM (
      SELECT n.id AS id, n.path AS path, n.title AS title FROM note_links l CROSS JOIN notes n
        WHERE n.workspace_id = l.workspace_id AND n.owner_id = l.owner_id AND lower(n.title) = lower(l.target_title)
          AND l.owner_id = ? AND l.workspace_id = ? AND l.source_note_id IN (${placeholders})
      UNION
      SELECT n.id AS id, n.path AS path, n.title AS title FROM note_links l CROSS JOIN notes n
        WHERE n.workspace_id = l.workspace_id AND n.owner_id = l.owner_id AND lower(n.path) = lower(l.target_title || '.md')
          AND l.owner_id = ? AND l.workspace_id = ? AND l.source_note_id IN (${placeholders})
    ) ORDER BY path LIMIT ?`;
    const legacyValues = [owner, workspace, ...seeds, 100];
    const optimizedValues = [owner, workspace, ...seeds, owner, workspace, ...seeds, 100];
    const explain = (statement, values) => sql.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...values).map(({ detail }) => detail).join("\n");
    sql.exec("DROP INDEX idx_notes_workspace_title_lower; DROP INDEX idx_notes_workspace_path_lower; ANALYZE;");
    const baselinePlan = explain(legacyQuery, legacyValues);
    const baselineRows = sql.prepare(legacyQuery).all(...legacyValues);

    sql.exec(readFileSync(new URL("../migrations/0023_wiki_link_lookup_indexes.sql", import.meta.url), "utf8"));
    sql.exec("ANALYZE;");
    const indexedPlan = explain(optimizedQuery, optimizedValues);
    const indexedRows = sql.prepare(optimizedQuery).all(...optimizedValues);

    expect(baselinePlan).toContain("sqlite_autoindex_notes_2");
    expect(indexedPlan).toContain("idx_notes_workspace_title_lower");
    expect(indexedPlan).toContain("idx_notes_workspace_path_lower");
    expect(indexedRows).toEqual(baselineRows);
    expect(new Set(indexedRows.map(({ id }) => id))).toEqual(new Set(Array.from({ length: 16 }, (_, i) => `target-${i}`)));
  });

  it("blocks deletion redirects, preserves source references when deletion only makes them missing, and rejects stale snapshots", async () => {
    const { note, sql, hooks, request, stored } = setup();
    note("target", "Target.md");
    note("redirect", "Redirect.md", "---\naliases: [Target]\n---\n");
    note("source", "Source.md", "[[Target]]");
    note("other-workspace-source", "Other Workspace.md", "[[Target]]", "second");
    note("foreign-owner-source", "Foreign Owner.md", "[[Target]]", "foreign", "foreign-owner");
    sql.prepare("INSERT INTO note_links (owner_id, workspace_id, source_note_id, target_title) VALUES (?, ?, 'source', 'Target')")
      .run(owner, workspace);
    const blocked = await request("/api/notes/target", {}, "DELETE");
    expect(blocked).toMatchObject({ status: 409, payload: { code: "wiki_link_impact",
      affectedLinks: [{ id: "source", path: "Source.md", target: "Target", status: "redirected" }], hasMore: false } });
    expect(blocked.payload.error).toContain("Source.md");
    expect(stored("target")).toMatchObject({ path: "Target.md", version: 1 });

    sql.prepare("DELETE FROM notes WHERE id = 'redirect'").run();
    await expect(request("/api/notes/target", {}, "DELETE")).resolves.toMatchObject({ status: 200, payload: { ok: true } });
    expect(sql.prepare("SELECT body FROM notes WHERE id = 'source'").get()).toEqual({ body: "[[Target]]" });
    expect(sql.prepare("SELECT target_title FROM note_links WHERE source_note_id = 'source'").get()).toEqual({ target_title: "Target" });

    note("self-only", "Self Only.md", "[[Self Only]]");
    note("self-alias", "Self Alias.md", "---\naliases: [Self Only]\n---\n");
    await expect(request("/api/notes/self-only", {}, "DELETE")).resolves.toMatchObject({ status: 200, payload: { ok: true } });

    note("stale", "Stale.md");
    note("other", "Other.md");
    hooks.beforeDelete = () => sql.exec("UPDATE notes SET version = version + 1 WHERE id = 'other'");
    await expect(request("/api/notes/stale", {}, "DELETE")).resolves.toMatchObject({ status: 409 });
    expect(stored("stale")).toMatchObject({ path: "Stale.md", version: 1 });
  });
});

describe("manual Worker rename", () => {
  it("allows a retained alias and ignores a self-link the draft actually removed", async () => {
    const { note, request, stored } = setup();
    note("plan", "A/Plan.md", "[[A/Plan.md|old self]]");
    note("source", "Source.md", "[[Plan]]");
    const body = "---\naliases: [Plan]\n---\n[[Roadmap]] #retained";

    await expect(request("/api/notes/plan", { path: "Roadmap.md", version: 1, body })).resolves.toMatchObject({ status: 200,
      payload: { note: { path: "Roadmap.md", body, version: 2 } } });
    expect(stored("source")).toMatchObject({ body: "[[Plan]]", version: 1 });
    await expect(request("/api/notes/plan/backlinks")).resolves.toMatchObject({ status: 200,
      payload: { backlinks: [{ id: "plan" }, { id: "source" }] } });
  });

  it("blocks a retained explicit self-link even if case, extension, fragment, and label changed", async () => {
    const { note, request, stored } = setup();
    note("plan", "A/Plan.md", "[[A/Plan.md#old|old]]");
    const result = await request("/api/notes/plan", { path: "Roadmap.md", version: 1, body: "[[a/PLAN#new|new]]" });
    expect(result).toMatchObject({ status: 409, payload: { affectedLinks: [{ id: "plan", target: "A/Plan.md", status: "missing" }], hasMore: false } });
    expect(stored()).toMatchObject({ path: "A/Plan.md", version: 1 });
  });

  it.each([
    ["Old.md", "Name.md", "Name", "redirected"],
    ["Archive/Old.md", "Archive/Plan.md", "Plan", "ambiguous"],
    ["Old.md", "New.md", "Old.md", "missing"]
  ])("protects a link when renaming %s to %s", async (oldPath, path, target, status) => {
    const { note, request } = setup();
    note("plan", oldPath);
    if (status === "redirected") note("other", "Other.md", "---\naliases: [Name]\n---\n");
    if (status === "ambiguous") note("other", "Other/Plan.md");
    note("source", "Source.md", `[[${target}]]`);
    const draft = status === "missing" ? "---\naliases: [Old]\n---\n" : "";
    await expect(request("/api/notes/plan", { path, version: 1, body: draft })).resolves.toMatchObject({ status: 409,
      payload: { affectedLinks: [{ id: "source", target, status }] } });
  });

  it("caps reported impacts without losing the conflict and bounds the submitted draft", async () => {
    const { note, request, stored } = setup();
    note("plan", "Plan.md");
    for (let i = 0; i < 51; i++) note(`source-${i}`, `Source${i}.md`, "[[Plan]] [[PLAN|duplicate]]");
    const result = await request("/api/notes/plan", { path: "Roadmap.md", version: 1, body: "" });
    expect(result).toMatchObject({ status: 409, payload: { hasMore: true } });
    expect(result.payload.affectedLinks).toHaveLength(50);
    await expect(request("/api/notes/plan", { path: "Roadmap.md", version: 1, body: "a".repeat(WIKI_SNAPSHOT_MAX_BYTES) }))
      .resolves.toMatchObject({ status: 503 });
    expect(stored()).toMatchObject({ path: "Plan.md", version: 1 });
  });

  it("does not reject a change outside the owner's workspace", async () => {
    const { note, sql, hooks, request } = setup();
    note("plan", "Plan.md");
    note("source", "Source.md", "[[Plan]]", "second");
    hooks.beforeRename = () => sql.exec("UPDATE notes SET version = version + 1 WHERE id = 'source'");
    await expect(request("/api/notes/plan", { path: "Roadmap.md", version: 1, body: "" })).resolves.toMatchObject({ status: 200 });
  });

  it.each(["insert", "delete", "replace", "move-out", "move-in", "edit"])("rejects a concurrent %s at the atomic write", async (change) => {
    const { note, sql, request, hooks, stored } = setup();
    note("plan", "Plan.md");
    note("source", "Source.md");
    note("incoming", "Incoming.md", "", "second");
    hooks.beforeRename = () => {
      if (change === "delete" || change === "replace") sql.exec("DELETE FROM notes WHERE id = 'source'");
      if (change === "insert" || change === "replace") note("new", "New Source.md");
      if (change === "move-out") sql.exec("UPDATE notes SET workspace_id = 'second', version = version + 1 WHERE id = 'source'");
      if (change === "move-in") sql.exec("UPDATE notes SET workspace_id = 'mine', version = version + 1 WHERE id = 'incoming'");
      if (change === "edit") sql.exec("UPDATE notes SET body = '[[Plan]]', version = version + 1 WHERE id = 'source'");
    };

    await expect(request("/api/notes/plan", { path: "Roadmap.md", version: 1, body: "draft" })).resolves.toMatchObject({ status: 409,
      payload: { current: { id: "plan", path: "Plan.md", version: 1 } } });
    expect(stored()).toMatchObject({ path: "Plan.md", body: "", version: 1 });
  });
});

describe("Agent Worker rename", () => {
  it("uses the same resolution guard, then permits a rename that preserves inbound links without changing any body", async () => {
    const { DB, note, stored, sql } = setup();
    note("plan", "A/Plan.md", "# body");
    note("source", "Source.md", "[[A/Plan.md]]");
    await expect(renameAgentWikiNote(DB, scope, "A/Plan.md", "Roadmap.md")).resolves.toMatchObject({
      payload: { affectedLinks: [{ id: "source", target: "A/Plan.md", status: "missing" }] }
    });
    sql.exec("UPDATE notes SET body = '[[Plan]]', version = version + 1 WHERE id = 'source'");
    await expect(renameAgentWikiNote(DB, scope, "A/Plan.md", "B/Plan.md")).resolves.toMatchObject({
      payload: { renamed: true, note: { id: "plan", path: "B/Plan.md", version: 2 } }
    });
    expect(stored()).toMatchObject({ body: "# body", version: 2 });
    expect(stored("source")).toMatchObject({ body: "[[Plan]]", version: 2 });
  });

  it("retains title and anchor restrictions and rejects an anchor created at the write boundary", async () => {
    const { DB, note, anchor, hooks, stored, sql } = setup();
    note("plan", "Plan.md");
    note("conflict", "Docs/Roadmap.md");
    await expect(renameAgentWikiNote(DB, scope, "Plan.md", "New/Roadmap.md")).resolves.toMatchObject({
      payload: { existing: [{ id: "conflict", path: "Docs/Roadmap.md" }] }
    });
    anchor("plan");
    await expect(renameAgentWikiNote(DB, scope, "Plan.md", "New.md")).resolves.toMatchObject({ label: "錨定筆記受保護" });
    sql.exec("DELETE FROM conversations");
    hooks.beforeRename = () => anchor("plan");
    await expect(renameAgentWikiNote(DB, scope, "Plan.md", "New.md")).resolves.toMatchObject({ label: "版本或錨定衝突" });
    expect(stored()).toMatchObject({ path: "Plan.md", version: 1 });

    const failedDB = { prepare() { throw new Error("read failed"); } };
    await expect(loadWikiSnapshot(failedDB, scope)).resolves.toEqual({ status: "unavailable" });
  });
});

describe("Worker Wiki alias changes", () => {
  const aliases = (names, body = "") => `---\naliases: [${names}]\n---\n${body}`;
  const put = (request, body, version = 1, path) => request("/api/notes/plan", { body, version, path });

  it("reports all three reasons with full paths, even when a title hides an alias", async () => {
    const { note, preflight, request, stored } = setup();
    note("plan", "Drafts/Plan.md", aliases("Keep"));
    note("other-title", "Docs/Caf\u00e9.md");
    note("other-alias", "Other/Hidden.md", aliases("CAF\u00c9, Keep"));
    note("source", "Source.md", "[[Caf\u00e9]]");
    const body = aliases("Keep, pLaN, Cafe\u0301");
    const payload = { code: "alias_name_conflict", nameConflicts: [
      { alias: "pLaN", path: "Drafts/Plan.md", reason: "self_title" },
      { alias: "Cafe\u0301", path: "Docs/Caf\u00e9.md", reason: "other_title" },
      { alias: "Cafe\u0301", path: "Other/Hidden.md", reason: "other_alias" }
    ], hasMore: false };
    await expect(preflight({ body, version: 1 })).resolves.toMatchObject({ status: 409, payload });
    await expect(put(request, body)).resolves.toMatchObject({ status: 409, payload });
    expect(stored()).toMatchObject({ version: 1, body: aliases("Keep") });

    await expect(put(request, aliases("Keep, Plan"), 1, "Drafts/Next.md")).resolves.toMatchObject({ status: 200 });
  });

  it("keeps a clear preflight read-only and rechecks new references before writing", async () => {
    const { note, preflight, request, stored, hooks, sql } = setup();
    note("plan", "Plan.md", aliases("Old, Keep"));
    note("other-workspace", "New.md", aliases("New, Old"), "second");
    // The fixture deliberately puts another owner's note in the same workspace ID.
    note("foreign", "Hidden.md", aliases("New", "[[Old]]"), workspace, "foreign-owner");
    const body = aliases("Keep, New");
    const writes = [];
    hooks.beforeWrite = (query) => writes.push(query);
    await expect(preflight({ body, version: 1 })).resolves.toEqual({ status: 200, payload: { ok: true } });
    expect(writes).toEqual([]);
    expect(stored()).toMatchObject({ version: 1, body: aliases("Old, Keep") });
    note("new-source", "Docs/Source.md", "[[Old#heading|label]] [[OLD|duplicate]] `[[Old]]` \\[[Old]]");
    await expect(put(request, body)).resolves.toMatchObject({ status: 409, payload: { code: "wiki_link_impact", affectedLinks: [
      { id: "new-source", path: "Docs/Source.md", target: "Old", status: "missing" }
    ], hasMore: false } });
    expect(stored()).toMatchObject({ version: 1 });
    await expect(put(request, body, 2)).resolves.toMatchObject({ status: 409, payload: { code: "note_version_conflict", current: { version: 1 } } });
    sql.exec("UPDATE notes SET body = '[[Plan.md]]', version = 2 WHERE id = 'new-source'");
    await expect(put(request, body)).resolves.toMatchObject({ status: 200, payload: { note: { body, version: 2 } } });
  });

  it("ignores removed self-links, code and escapes, and does not fall back from explicit paths", async () => {
    const { note, request } = setup();
    note("plan", "Folder/Plan.md", aliases("Old", "[[OLD|self]]"));
    note("code", "Code.md", "`[[Old]]` \\[[Old]]\n\n```md\n[[Old]]\n```");
    note("path", "Path.md", "[[Old.md]] [[Missing/Old]] [[Folder/Plan]]");
    await expect(put(request, aliases("New"))).resolves.toMatchObject({ status: 200 });
    await expect(request("/api/notes/plan/backlinks")).resolves.toMatchObject({ status: 200,
      payload: { backlinks: [{ id: "path" }] } });
  });

  it("checks the final path, title and aliases together for a redirect", async () => {
    const { note, request, preflight, stored } = setup();
    note("plan", "Plan.md", aliases("Old"));
    note("hidden-alias", "Hidden.md", aliases("Plan"));
    note("source", "Source.md", "[[Plan#heading|label]]");
    const candidate = { path: "Next.md", version: 1, body: aliases("New") };
    const expected = { status: 409, payload: { code: "wiki_link_impact", affectedLinks: [{ id: "source", target: "Plan", status: "redirected" }] } };
    await expect(preflight(candidate)).resolves.toMatchObject(expected);
    await expect(request("/api/notes/plan", candidate)).resolves.toMatchObject(expected);
    expect(stored()).toMatchObject({ path: "Plan.md", body: aliases("Old"), version: 1 });
  });

  it.each([
    "---\naliases: [Old\n---\n",
    "---\naliases: [Old]\n",
    "\ufeff---",
    "---\naliases: [Old]\naliases: []\n---\n",
    "---\nold: &list [Old]\naliases: *list\n---\n"
  ])("refuses to remove effective aliases through corrupt YAML %j", async (body) => {
    const { note, preflight, request, stored } = setup();
    note("plan", "Plan.md", aliases("Old"));
    await expect(preflight({ body, version: 1 })).resolves.toMatchObject({ status: 409, payload: { code: "invalid_alias_metadata" } });
    await expect(put(request, body)).resolves.toMatchObject({ status: 409, payload: { code: "invalid_alias_metadata" } });
    expect(stored()).toMatchObject({ version: 1, body: aliases("Old") });
  });

  it("uses the light version check for ordinary edits and effective-equivalent reorderings", async () => {
    const { note, request, hooks, preflight } = setup();
    note("plan", "Plan.md", aliases("CaF\u00e9, Keep"));
    note("existing-conflict", "Keep.md");
    note("large", "Large.md", "a".repeat(WIKI_SNAPSHOT_MAX_BYTES));
    hooks.beforePage = () => { throw new Error("should not scan"); };
    await expect(put(request, aliases("CaF\u00e9, Keep", "changed body"))).resolves.toMatchObject({ status: 200 });
    const body = aliases("keep, Cafe\u0301", "changed body");
    await expect(preflight({ body, version: 2 })).resolves.toEqual({ status: 200, payload: { ok: true } });
    await expect(put(request, body, 2)).resolves.toMatchObject({ status: 200, payload: { note: { body, version: 3 } } });
    await expect(put(request, aliases("New, Keep"), 3)).resolves.toMatchObject({ status: 503, payload: { code: "wiki_snapshot_limit" } });
  });

  it("rejects candidate bytes, incomplete reads and concurrent edits before writing", async () => {
    const { note, request, preflight, hooks, stored, sql } = setup();
    note("plan", "Plan.md", aliases("Old"));
    note("other", "Other.md", "body");
    await expect(put(request, aliases("New", "a".repeat(WIKI_SNAPSHOT_MAX_BYTES)))).resolves.toMatchObject({ status: 503,
      payload: { code: "wiki_snapshot_limit" } });
    const body = aliases("New");
    hooks.beforePage = () => false;
    await expect(preflight({ body, version: 1 })).resolves.toMatchObject({ status: 503, payload: { code: "wiki_snapshot_unavailable" } });
    await expect(put(request, body)).resolves.toMatchObject({ status: 503, payload: { code: "wiki_snapshot_unavailable" } });
    hooks.beforePage = () => sql.exec("UPDATE notes SET version = version + 1 WHERE id = 'other'");
    await expect(put(request, body)).resolves.toMatchObject({ status: 409, payload: { code: "wiki_snapshot_changed" } });
    expect(stored()).toMatchObject({ version: 1, body: aliases("Old") });
  });

  it.each(["workspace", "target"])("rejects concurrent %s updates at the same-path SQL write", async (change) => {
    const { note, request, hooks, stored, sql } = setup();
    note("plan", "Plan.md", aliases("Old"));
    hooks.beforeRename = () => {
      if (change === "workspace") note("new-source", "New.md", "[[Old]]");
      else sql.exec("UPDATE notes SET version = version + 1 WHERE id = 'plan'");
    };
    await expect(put(request, aliases("New"))).resolves.toMatchObject({ status: 409, payload: {
      code: change === "workspace" ? "wiki_snapshot_changed" : "note_version_conflict"
    } });
    expect(stored()).toMatchObject({ version: change === "workspace" ? 1 : 2, body: aliases("Old") });
  });

  it("caps and deduplicates alias impacts", async () => {
    const { note, preflight } = setup();
    note("plan", "Plan.md", aliases("Old"));
    for (let i = 0; i < 51; i++) note(`source-${i}`, `Source${i}.md`, "[[Old]] [[OLD#heading|duplicate]]");
    const result = await preflight({ body: aliases("New"), version: 1 });
    expect(result).toMatchObject({ status: 409, payload: { code: "wiki_link_impact", hasMore: true } });
    expect(result.payload.affectedLinks).toHaveLength(50);
    expect(new Set(result.payload.affectedLinks.map(({ id }) => id)).size).toBe(50);
  });

  it("guards the shared Agent proposal write and reports success once the body has committed", async () => {
    const { note, proposal, hooks, stored, sql } = setup();
    note("plan", "Plan.md", aliases("Old"));
    note("source", "Source.md", "[[Old]]");
    const body = aliases("New");
    await expect(proposal({ body, version: 1 })).resolves.toMatchObject({ status: 409, payload: { code: "wiki_link_impact" } });
    expect(stored()).toMatchObject({ version: 1, body: aliases("Old") });
    sql.exec("UPDATE notes SET body = '[[Plan.md]]', version = 2 WHERE id = 'source'");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    hooks.beforeWrite = (query) => {
      if (query.startsWith("DELETE FROM note_links")) throw new Error("index unavailable");
    };
    await expect(proposal({ body, version: 1 })).resolves.toMatchObject({ status: 200, payload: { note: { body, version: 2 } } });
    expect(log).toHaveBeenCalledWith("Failed to update derived note links", "plan", expect.any(Error));
    expect(stored()).toMatchObject({ body, version: 2 });
  });

  it("does not replace newer derived links and tags with a late refresh", async () => {
    const { note, request, hooks, sql } = setup();
    note("plan", "Plan.md");
    await expect(put(request, "[[Initial]] #initial")).resolves.toMatchObject({ status: 200 });
    expect(sql.prepare("SELECT target_title FROM note_links").all()).toEqual([{ target_title: "Initial" }]);
    expect(sql.prepare("SELECT tag FROM tags").all()).toEqual([{ tag: "initial" }]);

    hooks.beforeWrite = (query) => {
      if (!query.startsWith("DELETE FROM note_links")) return;
      sql.exec("UPDATE notes SET version = 4, body = '[[Latest]] #latest' WHERE id = 'plan';"
        + "UPDATE note_links SET target_title = 'Latest'; UPDATE tags SET tag = 'latest';");
    };
    await expect(request("/api/notes/plan", { body: "[[Delayed]] #delayed", version: 2 })).resolves.toMatchObject({ status: 200 });
    expect(sql.prepare("SELECT target_title FROM note_links").all()).toEqual([{ target_title: "Latest" }]);
    expect(sql.prepare("SELECT tag FROM tags").all()).toEqual([{ tag: "latest" }]);
  });
});
