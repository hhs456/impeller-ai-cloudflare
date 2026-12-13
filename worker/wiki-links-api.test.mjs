import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import worker from "./index.ts";
import { loadWikiSnapshot, renameAgentWikiNote, WIKI_SNAPSHOT_MAX_BYTES, WIKI_SNAPSHOT_MAX_NOTES } from "./wiki-links.ts";

const owner = "email:notes@example.com";
const workspace = "mine";
const scope = { owner_id: owner, workspace_id: workspace };
const databases = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function setup() {
  const sql = new DatabaseSync(":memory:");
  databases.push(sql);
  for (const filename of ["0001_initial.sql", "0003_note_context_and_usage.sql"]) {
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
            if (query.includes("UPDATE notes SET path = ?")) hooks.beforeRename?.();
            return sql.prepare(query).get(...values) ?? null;
          },
          async all() {
            if (query.includes("SELECT n.id, n.version")) hooks.beforePage?.();
            return { success: true, results: sql.prepare(query).all(...values) };
          },
          async run() { return { meta: sql.prepare(query).run(...values) }; },
          get isRead() { return query.startsWith("SELECT"); }
        };
      } };
    },
    async batch(statements) { return Promise.all(statements.map((statement) => statement.isRead ? statement.all() : statement.run())); }
  };
  const env = { DB, APP_ENV: "development", DEV_AUTH_EMAIL: "notes@example.com", ACCESS_ALLOWED_EMAIL: "notes@example.com",
    NOTE_INDEX: { async deleteByIds() {} }, AI: { async run() { return {}; } } };
  const request = async (path, input) => {
    const deferred = [];
    const response = await worker.fetch(new Request(`http://localhost${path}`, input === undefined ? undefined : {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(input)
    }), env, { waitUntil: (promise) => deferred.push(promise) });
    await Promise.all(deferred);
    return { status: response.status, payload: await response.json() };
  };
  const anchor = (id) => sql.prepare("INSERT INTO conversations (id, owner_id, workspace_id, model, note_id) VALUES ('chat', ?, ?, 'vendor/model', ?)")
    .run(owner, workspace, id);
  const stored = (id = "plan") => sql.prepare("SELECT path, body, version FROM notes WHERE id = ?").get(id);
  return { sql, DB, hooks, note, anchor, request, stored };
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
