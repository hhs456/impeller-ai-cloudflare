import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  addTagAlias, applyTagPageImports, commitTagDelete, commitTagMerge, commitTagNameRemoval, commitTagRename, createTagPage,
  commitTagRewrite, getTagPage, indexTagNote, listTagPages, parseTagPageMarkdown, previewTagDelete, previewTagMerge,
  previewTagNameRemoval, previewTagRename, previewTagRewrite, runTagIndexPage, runTagPageTagIndexPage,
  serializeTagPage, updateTagDescription
} from "./tag-index.ts";

const owner = "owner:test";
const scope = { owner_id: owner, workspace_id: "primary" };
const openDatabases = [];

afterEach(() => { for (const db of openDatabases.splice(0)) db.close(); });

function setup() {
  const sql = new DatabaseSync(":memory:");
  openDatabases.push(sql);
  sql.exec("PRAGMA foreign_keys = ON");
  sql.exec(readFileSync(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8"));
  for (const file of ["0020_workspace_tag_management.sql", "0021_tag_page_tag_index.sql"]) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
  }
  sql.exec(`INSERT INTO users (owner_id, email) VALUES ('${owner}', 'test@example.com'), ('other', 'other@example.com');
    INSERT INTO workspaces (id, owner_id, name) VALUES
      ('primary', '${owner}', 'Primary'), ('second', '${owner}', 'Second'), ('foreign', 'other', 'Foreign');`);
  const DB = {
    beforeBatch: null,
    prepare(query) {
      return { bind(...values) {
        const statement = {
          isRead: /^\s*(SELECT|WITH\b[\s\S]*?SELECT)\b/i.test(query),
          async first() { return sql.prepare(query).get(...values) ?? null; },
          async all() { return { success: true, results: sql.prepare(query).all(...values) }; },
          async run() { return { meta: sql.prepare(query).run(...values) }; }
        };
        return statement;
      } };
    },
    async batch(statements) {
      const beforeBatch = DB.beforeBatch;
      DB.beforeBatch = null;
      beforeBatch?.(sql);
      sql.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const statement of statements) {
          if (statement.isRead) results.push(await statement.all());
          else results.push(await statement.run());
        }
        sql.exec("COMMIT");
        return results;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    }
  };
  const insert = sql.prepare("INSERT INTO notes (id, workspace_id, owner_id, path, title, body) VALUES (?, ?, ?, ?, ?, ?)");
  const note = (id, body, workspaceId = scope.workspace_id, ownerId = owner) =>
    insert.run(id, workspaceId, ownerId, `${id}.md`, id, body);
  return { sql, DB, note };
}

async function indexAll(DB, targetScope = scope, size = 24) {
  let state = await runTagIndexPage(DB, targetScope, size);
  while (state.status === "pending") state = await runTagIndexPage(DB, targetScope, size);
  let tagPageState = await runTagPageTagIndexPage(DB, targetScope, size);
  while (tagPageState.status === "pending") tagPageState = await runTagPageTagIndexPage(DB, targetScope, size);
  return state;
}

describe("workspace tag page Markdown", () => {
  it("serializes only supported fields and rejects unsafe or inconsistent metadata", () => {
    const page = { id: "550e8400-e29b-41d4-a716-446655440000", name: "調研", aliases: ["研究", "research"], description: "# 說明\n\n**正文**" };
    const markdown = serializeTagPage(page);
    expect(parseTagPageMarkdown(markdown, page.id)).toEqual({ ...page, description: page.description });
    expect(parseTagPageMarkdown(markdown, "550e8400-e29b-41d4-a716-446655440001")).toBeNull();
    expect(parseTagPageMarkdown(markdown.replace("schema: 1", "schema: \"1\""))).toBeNull();
    expect(parseTagPageMarkdown(markdown.replace("name: \"調研\"", "name: \"調研\"\nname: \"duplicate\""))).toBeNull();
    expect(parseTagPageMarkdown(markdown.replace("tag_aliases: [\"研究\", \"research\"]", "tag_aliases: [*unsafe]\nunsafe: &unsafe value"))).toBeNull();
    expect(parseTagPageMarkdown(markdown.replace("name: \"調研\"", "name: \"#調研\""))).toBeNull();
    expect(parseTagPageMarkdown(markdown.replace("kind: impeller-tag", "kind: &kind impeller-tag"))).toBeNull();
    expect(parseTagPageMarkdown(markdown.replace("name: \"調研\"", "name: \" 調研 \""))).toBeNull();
  });
});

describe("workspace tag indexing and operations", () => {
  it("backfills in resumable pages without changing notes and counts distinct notes and all occurrences", async () => {
    const { sql, DB, note } = setup();
    note("one", "#Research #research [#Visible](https://example.test/#url) `#code`\n#Research");
    note("two", "#RESEARCH #other");
    note("other-space", "#Research", "second");
    note("other-owner", "#Research", "foreign", "other");
    const before = sql.prepare("SELECT id, body, version FROM notes ORDER BY id").all();

    expect(await runTagIndexPage(DB, scope, 1)).toMatchObject({ status: "pending", total: 2, indexed: 1 });
    expect(await indexAll(DB)).toMatchObject({ status: "ready", total: 2, indexed: 2 });
    expect(sql.prepare("SELECT id, body, version FROM notes ORDER BY id").all()).toEqual(before);

    const { tags, index } = await listTagPages(DB, scope);
    expect(index.status).toBe("ready");
    const research = tags.find((tag) => tag.name.toLocaleLowerCase() === "research");
    expect(research).toMatchObject({ use_count: 2 });
    const page = await getTagPage(DB, scope, research.id);
    expect(page.tag.use_count).toBe(2);
    expect(sql.prepare("SELECT sum(occurrences) AS count FROM note_tag_tokens WHERE note_id = 'one' AND tag_id = ?").get(research.id).count).toBe(3);
    expect(tags.some((tag) => tag.name.toLocaleLowerCase() === "visible")).toBe(true);
    expect(tags.some((tag) => tag.name.toLocaleLowerCase() === "code")).toBe(false);
  });

  it("keeps zero-reference pages and scopes the same name independently", async () => {
    const { DB, note } = setup();
    note("seed", "#Research");
    await indexAll(DB);
    const { tags: primary } = await listTagPages(DB, scope);
    const existing = await createTagPage(DB, scope, "RESEARCH");
    expect(existing.status).toBe("existing");
    expect(existing.tag.id).toBe(primary[0].id);
    const created = await createTagPage(DB, { ...scope, workspace_id: "second" }, "Research");
    expect(created.status).toBe("created");
    expect(created.tag.use_count).toBe(0);
  });

  it("indexes hashtags in tag-page descriptions as separate tag-to-tag relations", async () => {
    const { DB } = setup();
    const source = await createTagPage(DB, scope, "topic", "#method #METHOD");
    expect(source.status).toBe("created");
    await indexAll(DB);
    let detail = await getTagPage(DB, scope, source.tag.id);
    expect(detail.taggedTags).toMatchObject([{ name: "method", occurrences: 2 }]);
    const method = (await listTagPages(DB, scope)).tags.find((tag) => tag.name === "method");
    expect(method).toMatchObject({ use_count: 0 });
    expect((await previewTagDelete(DB, scope, method.id)).tagPageReferences).toMatchObject([{ id: source.tag.id, name: "topic" }]);
    expect(await commitTagDelete(DB, scope, method.id, method.version)).toBe("stale");

    expect(await updateTagDescription(DB, scope, source.tag.id, source.tag.version, "#plan")).toBe("updated");
    await indexAll(DB);
    detail = await getTagPage(DB, scope, source.tag.id);
    expect(detail.taggedTags).toMatchObject([{ name: "plan", occurrences: 1 }]);
    expect(await commitTagDelete(DB, scope, method.id, method.version)).toBe("deleted");
  });

  it("protects aliases referenced by other tag-page descriptions", async () => {
    const { DB } = setup();
    const primary = await createTagPage(DB, scope, "primary");
    await addTagAlias(DB, scope, primary.tag.id, primary.tag.version, "legacy");
    const parent = await createTagPage(DB, scope, "parent", "#legacy");
    await indexAll(DB);
    const current = (await getTagPage(DB, scope, primary.tag.id)).tag;
    const preview = await previewTagNameRemoval(DB, scope, current.id, "legacy");
    expect(preview).toMatchObject({ status: "ready", references: [], tagPageReferences: [{ id: parent.tag.id, name: "parent" }] });
    expect(await commitTagNameRemoval(DB, scope, current.id, current.version, "legacy")).toBe("stale");
    expect((await previewTagDelete(DB, scope, current.id)).tagPageReferences).toHaveLength(1);
  });

  it("retargets tag-page relationships to the surviving ID during tag merge", async () => {
    const { DB } = setup();
    const source = await createTagPage(DB, scope, "source");
    const target = await createTagPage(DB, scope, "target");
    const parent = await createTagPage(DB, scope, "parent", "#source");
    await indexAll(DB);
    const sourcePage = (await getTagPage(DB, scope, source.tag.id)).tag;
    const targetPage = (await getTagPage(DB, scope, target.tag.id)).tag;
    const preview = await previewTagMerge(DB, scope, source.tag.id, target.tag.id);
    expect(preview.sourceTagPageReferences).toMatchObject([{ id: parent.tag.id, name: "parent" }]);
    expect(await commitTagMerge(DB, scope, source.tag.id, target.tag.id, sourcePage.version, targetPage.version,
      false, preview.sourceReferences, preview.targetReferences)).toBe("merged");
    const parentAfter = await getTagPage(DB, scope, parent.tag.id);
    expect(parentAfter.taggedTags).toEqual([{ id: target.tag.id, name: "target", occurrences: 1 }]);
  });

  it("moves tag-page relationships to the surviving ID during tag merge", async () => {
    const { DB } = setup();
    const source = await createTagPage(DB, scope, "source");
    const target = await createTagPage(DB, scope, "target");
    const parent = await createTagPage(DB, scope, "parent", "#source");
    await indexAll(DB);
    const sourcePage = (await getTagPage(DB, scope, source.tag.id)).tag;
    const targetPage = (await getTagPage(DB, scope, target.tag.id)).tag;
    const preview = await previewTagMerge(DB, scope, source.tag.id, target.tag.id);
    expect(await commitTagMerge(DB, scope, source.tag.id, target.tag.id, sourcePage.version, targetPage.version,
      false, preview.sourceReferences, preview.targetReferences)).toBe("merged");
    const parentAfter = await getTagPage(DB, scope, parent.tag.id);
    expect(parentAfter.taggedTags).toEqual([{ id: target.tag.id, name: "target", occurrences: 1 }]);
  });

  it("renames atomically, promotes an alias, and leaves the body and version untouched", async () => {
    const { sql, DB, note } = setup();
    note("one", "#old #old");
    await indexAll(DB);
    const { tags } = await listTagPages(DB, scope);
    const tag = tags.find((item) => item.name === "old");
    const preview = await previewTagRename(DB, scope, tag.id, "new");
    expect(preview).toMatchObject({ status: "ready", useCount: 1, totalOccurrences: 2 });
    expect(await commitTagRename(DB, scope, tag.id, tag.version, "new", preview.references)).toBe("renamed");
    const renamed = (await getTagPage(DB, scope, tag.id)).tag;
    expect(renamed).toMatchObject({ name: "new", aliases: ["old"], use_count: 1 });
    expect(sql.prepare("SELECT body, version FROM notes WHERE id = 'one'").get()).toEqual({ body: "#old #old", version: 1 });
    await indexAll(DB);
    expect(await commitTagRename(DB, scope, tag.id, renamed.version, "old", preview.references)).toBe("renamed");
    expect((await getTagPage(DB, scope, tag.id)).tag).toMatchObject({ name: "old", aliases: ["new"] });
  });

  it("adds and removes only unused aliases and blocks removal while references remain", async () => {
    const { DB, note } = setup();
    const page = await createTagPage(DB, scope, "primary");
    let tag = page.tag;
    expect((await addTagAlias(DB, scope, tag.id, tag.version, "secondary")).status).toBe("updated");
    tag = (await getTagPage(DB, scope, tag.id)).tag;
    note("one", "#secondary");
    await indexAll(DB);
    const used = await previewTagNameRemoval(DB, scope, tag.id, "secondary");
    expect(used).toMatchObject({ status: "ready", references: [{ id: "one" }] });
    expect(await commitTagNameRemoval(DB, scope, tag.id, tag.version, "secondary")).toBe("stale");
    expect((await previewTagDelete(DB, scope, tag.id)).status).toBe("ready");
    expect(await commitTagDelete(DB, scope, tag.id, tag.version)).toBe("stale");
    expect((await getTagPage(DB, scope, tag.id)).tag.aliases).toEqual(["secondary"]);
  });

  it("merges tag IDs, preserves source names as aliases, and deduplicates note usage", async () => {
    const { DB, note, sql } = setup();
    note("both", "#source #target");
    await indexAll(DB);
    const { tags } = await listTagPages(DB, scope);
    const source = tags.find((tag) => tag.name === "source");
    const target = tags.find((tag) => tag.name === "target");
    const preview = await previewTagMerge(DB, scope, source.id, target.id, true);
    expect(preview).toMatchObject({ status: "ready", resultingUseCount: 1 });
    expect(await commitTagMerge(DB, scope, source.id, target.id, source.version, target.version, true,
      preview.sourceReferences, preview.targetReferences)).toBe("merged");
    expect(await getTagPage(DB, scope, source.id)).toBeNull();
    expect((await getTagPage(DB, scope, target.id)).tag).toMatchObject({ name: "target", aliases: ["source"], use_count: 1 });
    expect(sql.prepare("SELECT count(DISTINCT note_id) AS count FROM note_tag_tokens WHERE tag_id = ?").get(target.id).count).toBe(1);
  });

  it("previews and atomically rewrites safe occurrences while retaining the alias", async () => {
    const { sql, DB, note } = setup();
    const primary = await createTagPage(DB, scope, "new");
    let tag = primary.tag;
    expect((await addTagAlias(DB, scope, tag.id, tag.version, "old")).status).toBe("updated");
    tag = (await getTagPage(DB, scope, tag.id)).tag;
    note("one", "#OLD #old\r\nBody");
    await indexAll(DB);

    const preview = await previewTagRewrite(DB, scope, tag.id, "old");
    expect(preview).toMatchObject({ status: "ready", useCount: 1, totalOccurrences: 2 });
    expect(preview.changes[0]).toMatchObject({ path: "one.md", diffs: [
      { before: "#OLD #old", after: "#new #old" }, { before: "#OLD #old", after: "#OLD #new" }
    ] });
    const result = await commitTagRewrite(DB, scope, tag.id, tag.version, "old", preview.fingerprint);
    expect(result).toMatchObject({ status: "rewritten", notes: [{ id: "one", version: 2 }] });
    expect(sql.prepare("SELECT body, version FROM notes WHERE id = 'one'").get()).toEqual({ body: "#new #new\r\nBody", version: 2 });
    expect(sql.prepare("SELECT key, occurrences FROM note_tag_tokens WHERE note_id = 'one'").all()).toEqual([{ key: "new", occurrences: 2 }]);
    expect((await getTagPage(DB, scope, tag.id)).tag.aliases).toEqual(["old"]);
    expect((await runTagIndexPage(DB, scope)).status).toBe("ready");
  });

  it("blocks mixed safe and unsafe rewrite locations and rejects stale snapshots", async () => {
    const { DB, note, sql } = setup();
    const primary = await createTagPage(DB, scope, "new");
    await addTagAlias(DB, scope, primary.tag.id, primary.tag.version, "old");
    note("unsafe", "#old [link #old](https://example.test)");
    await indexAll(DB);
    const unsafe = await previewTagRewrite(DB, scope, primary.tag.id, "old");
    expect(unsafe).toMatchObject({ status: "unsafe", unsafe: [{ path: "unsafe.md", occurrences: 2 }] });
    expect(sql.prepare("SELECT body FROM notes WHERE id = 'unsafe'").get().body).toBe("#old [link #old](https://example.test)");

    sql.prepare("UPDATE notes SET body = '#old', version = version + 1 WHERE id = 'unsafe'").run();
    await indexAll(DB);
    const preview = await previewTagRewrite(DB, scope, primary.tag.id, "old");
    note("new-note", "#old");
    await indexTagNote(DB, scope, { id: "new-note", version: 1, body: "#old" });
    expect(await commitTagRewrite(DB, scope, primary.tag.id, primary.tag.version + 1, "old", preview.fingerprint))
      .toMatchObject({ status: "stale" });
    expect(sql.prepare("SELECT body FROM notes WHERE id = 'unsafe'").get().body).toBe("#old");
  });

  it("imports definitions before notes, preserves referenced old names, and makes unchanged imports no-ops", async () => {
    const { DB, note, sql } = setup();
    const created = await createTagPage(DB, scope, "research", "old description");
    const pageId = created.tag.id;
    let tag = created.tag;
    await addTagAlias(DB, scope, pageId, tag.version, "legacy");
    tag = (await getTagPage(DB, scope, pageId)).tag;
    note("one", "#research #legacy");
    await indexAll(DB);
    const importContent = serializeTagPage({ id: pageId, name: "study", aliases: ["fresh"], description: "updated description" });
    const request = { id: pageId, path: `.impeller/tags/${pageId}.md`, content: importContent, existingVersion: tag.version };

    expect(await applyTagPageImports(DB, scope, [request], { [pageId]: "replace" })).toMatchObject({ status: "applied", applied: 1 });
    const updated = (await getTagPage(DB, scope, pageId)).tag;
    expect(updated).toMatchObject({ name: "study", description_md: "updated description", use_count: 1 });
    expect(new Set(updated.aliases)).toEqual(new Set(["fresh", "legacy", "research"]));
    expect(sql.prepare("SELECT body, version FROM notes WHERE id = 'one'").get()).toEqual({ body: "#research #legacy", version: 1 });

    const identical = serializeTagPage({ id: pageId, name: updated.name, aliases: updated.aliases, description: updated.description_md });
    const repeat = await applyTagPageImports(DB, scope, [{ id: pageId, path: `.impeller/tags/${pageId}.md`, content: identical, existingVersion: updated.version }]);
    expect(repeat).toMatchObject({ status: "applied", applied: 0, skipped: 1 });
    expect((await getTagPage(DB, scope, pageId)).tag.version).toBe(updated.version);
  });

  it("imports tag-page hashtags as workspace-scoped tag relationships without inflating note usage", async () => {
    const { DB } = setup();
    const targetId = "550e8400-e29b-41d4-a716-446655440000";
    const sourceId = "550e8400-e29b-41d4-a716-446655440001";
    const files = [
      { id: targetId, path: `.impeller/tags/${targetId}.md`, content: serializeTagPage({ id: targetId, name: "method", aliases: [], description: "" }) },
      { id: sourceId, path: `.impeller/tags/${sourceId}.md`, content: serializeTagPage({ id: sourceId, name: "topic", aliases: [], description: "#method #METHOD" }) }
    ];
    expect(await applyTagPageImports(DB, scope, files)).toMatchObject({ status: "applied", applied: 2 });
    await indexAll(DB);
    const source = await getTagPage(DB, scope, sourceId);
    expect(source.taggedTags).toEqual([{ id: targetId, name: "method", occurrences: 2 }]);
    expect(source.tag.use_count).toBe(0);
    expect((await previewTagDelete(DB, scope, targetId)).tagPageReferences).toMatchObject([{ id: sourceId, name: "topic" }]);

    const replacement = { id: sourceId, path: `.impeller/tags/${sourceId}.md`,
      content: serializeTagPage({ id: sourceId, name: "topic", aliases: [], description: "#other" }), existingVersion: source.tag.version };
    expect(await applyTagPageImports(DB, scope, [replacement], { [sourceId]: "replace" })).toMatchObject({ status: "applied", applied: 1 });
    await indexAll(DB);
    expect(await commitTagDelete(DB, scope, targetId, (await getTagPage(DB, scope, targetId)).tag.version)).toBe("deleted");
  });

  it("does not import a tag page when its ZIP target tag definition is skipped", async () => {
    const { DB } = setup();
    const targetId = "550e8400-e29b-41d4-a716-446655440010";
    const sourceId = "550e8400-e29b-41d4-a716-446655440011";
    const files = [
      { id: targetId, path: `.impeller/tags/${targetId}.md`, content: serializeTagPage({ id: targetId, name: "method", aliases: [], description: "" }) },
      { id: sourceId, path: `.impeller/tags/${sourceId}.md`, content: serializeTagPage({ id: sourceId, name: "topic", aliases: [], description: "#method" }) }
    ];
    const result = await applyTagPageImports(DB, scope, files, { [targetId]: "skip" });
    expect(result).toMatchObject({ status: "applied", applied: 0, skipped: 2, blockedTagPages: [sourceId] });
    expect(await getTagPage(DB, scope, targetId)).toBeNull();
    expect(await getTagPage(DB, scope, sourceId)).toBeNull();
  });

  it("keeps name conflicts and tombstones from being silently replaced", async () => {
    const { DB } = setup();
    const occupied = await createTagPage(DB, scope, "occupied");
    const incomingId = "550e8400-e29b-41d4-a716-446655440000";
    const incoming = { id: incomingId, path: `.impeller/tags/${incomingId}.md`,
      content: serializeTagPage({ id: incomingId, name: "occupied", aliases: [], description: "" }) };
    expect(await applyTagPageImports(DB, scope, [incoming], { [incomingId]: "skip" })).toMatchObject({ status: "applied", applied: 0, skipped: 1 });
    expect((await getTagPage(DB, scope, occupied.tag.id)).tag.name).toBe("occupied");
    expect(await commitTagDelete(DB, scope, occupied.tag.id, occupied.tag.version)).toBe("deleted");
    const tombstone = { ...incoming, content: serializeTagPage({ id: occupied.tag.id, name: "occupied", aliases: [], description: "" }),
      id: occupied.tag.id, path: `.impeller/tags/${occupied.tag.id}.md` };
    expect(await applyTagPageImports(DB, scope, [tombstone], { [occupied.tag.id]: "replace" })).toMatchObject({ status: "tombstone" });
  });

  it("rechecks removed alias references inside the tag import transaction", async () => {
    const { DB, sql } = setup();
    const created = await createTagPage(DB, scope, "primary");
    await addTagAlias(DB, scope, created.tag.id, created.tag.version, "legacy");
    const current = (await getTagPage(DB, scope, created.tag.id)).tag;
    const replacement = { id: current.id, path: `.impeller/tags/${current.id}.md`,
      content: serializeTagPage({ id: current.id, name: "renamed", aliases: [], description: "" }), existingVersion: current.version };
    DB.beforeBatch = (database) => {
      database.prepare("INSERT INTO notes (id, workspace_id, owner_id, path, title, body) VALUES ('raced', 'primary', ?, 'raced.md', 'raced', '#legacy')")
        .run(owner);
      database.prepare("INSERT INTO note_tag_tokens (owner_id, workspace_id, note_id, tag_id, key, label, occurrences) VALUES (?, 'primary', 'raced', ?, 'legacy', 'legacy', 1)")
        .run(owner, current.id);
      database.prepare("INSERT INTO note_tag_index (owner_id, workspace_id, note_id, indexed_version) VALUES (?, 'primary', 'raced', 1)")
        .run(owner);
    };

    expect(await applyTagPageImports(DB, scope, [replacement], { [current.id]: "replace" }))
      .toMatchObject({ status: "stale", applied: 0 });
    expect((await getTagPage(DB, scope, current.id)).tag).toMatchObject({ name: "primary", aliases: ["legacy"] });
    expect(sql.prepare("SELECT tag_id, key FROM note_tag_tokens WHERE note_id = 'raced'").all())
      .toEqual([{ tag_id: current.id, key: "legacy" }]);
  });
});
