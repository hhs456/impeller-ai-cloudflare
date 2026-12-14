import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import JSZip from "jszip";
import { afterEach, describe, expect, it } from "vitest";
import worker from "./index.ts";
import { serializeTagPage } from "./tag-index.ts";

const owner = "email:tags@example.com";
const workspace = "mine";
const databases = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function setup() {
  const sql = new DatabaseSync(":memory:");
  databases.push(sql);
  sql.exec("PRAGMA foreign_keys = ON");
  for (const file of ["0001_initial.sql", "0020_workspace_tag_management.sql", "0021_tag_page_tag_index.sql", "0022_note_hashtag_targets.sql", "0023_wiki_link_lookup_indexes.sql"]) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
  }
  sql.exec(`INSERT INTO users (owner_id, email) VALUES ('${owner}', 'tags@example.com');
    INSERT INTO workspaces (id, owner_id, name) VALUES ('mine', '${owner}', 'Mine');`);
  let batchTail = Promise.resolve();
  const DB = {
    beforeNoteWrite: null,
    prepare(query) {
      return { bind(...values) {
        const statement = {
          isRead: /^\s*SELECT\b/i.test(query),
          async first() { return sql.prepare(query).get(...values) ?? null; },
          async all() { return { success: true, results: sql.prepare(query).all(...values) }; },
          async run() {
            if (DB.beforeNoteWrite && /^\s*(INSERT INTO notes|UPDATE notes SET body)/i.test(query)) DB.beforeNoteWrite(sql, query, values);
            return { meta: sql.prepare(query).run(...values) };
          }
        };
        return statement;
      } };
    },
    async batch(statements) {
      const pending = batchTail;
      let release;
      batchTail = new Promise((resolve) => { release = resolve; });
      await pending;
      sql.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const statement of statements) results.push(statement.isRead ? await statement.all() : await statement.run());
        sql.exec("COMMIT");
        return results;
      } catch (cause) { sql.exec("ROLLBACK"); throw cause; }
      finally { release(); }
    }
  };
  const note = (id, path, body) => sql.prepare("INSERT INTO notes (id, workspace_id, owner_id, path, title, body) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, workspace, owner, path, path.replace(/\.md$/i, ""), body);
  const env = { DB, APP_ENV: "development", DEV_AUTH_EMAIL: "tags@example.com", ACCESS_ALLOWED_EMAIL: "tags@example.com",
    NOTE_INDEX: { async deleteByIds() {}, async upsert() {} }, AI: { async run() { return { data: [[0.1]] }; } } };
  const request = async (path, input, method = "GET", contentType = "application/json") => {
    const deferred = [];
    const body = input === undefined ? undefined : contentType === "application/json" ? JSON.stringify(input) : input;
    const response = await worker.fetch(new Request(`http://localhost${path}`, {
      method, ...(body === undefined ? {} : { headers: { "content-type": contentType }, body })
    }), env, { waitUntil: (promise) => deferred.push(promise) });
    await Promise.all(deferred);
    const responseType = response.headers.get("content-type") ?? "";
    return { status: response.status, response, payload: responseType.includes("application/json") ? await response.json() : null };
  };
  return { sql, DB, env, note, request };
}

function duplicateCentralEntry(source) {
  const sourceView = new DataView(source.buffer, source.byteOffset, source.byteLength);
  let end = source.length - 22;
  while (end >= 0 && sourceView.getUint32(end, true) !== 0x06054b50) end--;
  const centralStart = sourceView.getUint32(end + 16, true);
  const nameLength = sourceView.getUint16(centralStart + 28, true);
  const extraLength = sourceView.getUint16(centralStart + 30, true);
  const commentLength = sourceView.getUint16(centralStart + 32, true);
  const recordLength = 46 + nameLength + extraLength + commentLength;
  const record = source.slice(centralStart, centralStart + recordLength);
  const duplicated = new Uint8Array(source.length + recordLength);
  duplicated.set(source.subarray(0, end), 0);
  duplicated.set(record, end);
  duplicated.set(source.subarray(end), end + recordLength);
  const view = new DataView(duplicated.buffer);
  const nextEnd = end + recordLength;
  view.setUint16(nextEnd + 8, view.getUint16(nextEnd + 8, true) + 1, true);
  view.setUint16(nextEnd + 10, view.getUint16(nextEnd + 10, true) + 1, true);
  view.setUint32(nextEnd + 12, view.getUint32(nextEnd + 12, true) + recordLength, true);
  return duplicated;
}

describe("workspace tag management Worker API", () => {
  it("exposes guarded hashtag indexing, target resolution, and reverse note usage", async () => {
    const { note, request } = setup();
    note("target", "Target.md", "");
    note("source", "Source.md", "#Target #target");

    await request("/api/workspaces/mine/tags");
    expect(await request("/api/workspaces/mine/tag-targets/index", undefined, "POST")).toMatchObject({
      status: 200, payload: { status: "ready", indexed: 2, total: 2, enabled: false }
    });
    expect(await request("/api/workspaces/mine/tag-targets/resolve?key=TARGET")).toMatchObject({
      status: 200, payload: { status: "ready", enabled: false, resolution: "note",
        note: { id: "target", title: "Target", path: "Target.md" } }
    });
    expect(await request("/api/workspaces/mine/tag-targets?q=target")).toMatchObject({
      status: 200, payload: { status: "ready", enabled: false, total: 1,
        targets: [{ kind: "note", id: "target", name: "Target", use_count: 1 }] }
    });
    expect(await request("/api/workspaces/mine/tag-targets/note/target/notes")).toMatchObject({
      status: 200, payload: { status: "ready", notes: [{ id: "source", matched_labels: "Target", occurrences: 2 }] }
    });
    expect((await request("/api/workspaces/foreign/tag-targets/resolve?key=target")).status).toBe(404);
  });

  it("loads general-tag source notes through indexed tokens and validates the tag scope", async () => {
    const { sql, note, request } = setup();
    note("first", "Collision.md", "");
    note("second", "Other.md", "---\naliases: [Collision]\n---\n");
    note("source", "Source.md", "#collision #COLLISION");
    await request("/api/workspaces/mine/tags");
    await request("/api/workspaces/mine/tag-targets/index", undefined, "POST");
    const tagId = sql.prepare("SELECT tag_id FROM tag_names WHERE owner_id = ? AND workspace_id = ? AND key = 'collision'")
      .get(owner, workspace).tag_id;
    expect(await request(`/api/workspaces/mine/tag-targets/tag/${tagId}/notes`)).toMatchObject({
      status: 200, payload: { status: "ready", notes: [{ id: "source", matched_labels: "collision", occurrences: 2 }] }
    });
    expect((await request("/api/workspaces/mine/tag-targets/tag/foreign/notes")).status).toBe(404);
  });

  it("enables semantic targets only after all indices are ready and every fallback resolves", async () => {
    const { sql, note, request } = setup();
    note("target", "Target.md", "");
    note("source", "Source.md", "#target #missing");
    await request("/api/workspaces/mine/tags");
    await request("/api/workspaces/mine/tag-targets/index", undefined, "POST");
    const fallback = sql.prepare("SELECT tag_id, label FROM tag_names WHERE owner_id = ? AND workspace_id = ? AND key = 'missing'")
      .get(owner, workspace);
    sql.prepare("DELETE FROM tag_names WHERE owner_id = ? AND workspace_id = ? AND key = 'missing'").run(owner, workspace);
    expect(await request("/api/workspaces/mine/tag-targets/enable", {}, "POST")).toMatchObject({
      status: 409, payload: { ok: false, enabled: false, status: "unresolved" }
    });

    sql.prepare("INSERT INTO tag_names (owner_id, workspace_id, key, tag_id, label, is_primary) VALUES (?, ?, 'missing', ?, ?, 1)")
      .run(owner, workspace, fallback.tag_id, fallback.label);
    expect(await request("/api/workspaces/mine/tag-targets/enable", {}, "POST")).toMatchObject({
      status: 200, payload: { ok: true, enabled: true, status: "ready" }
    });
  });

  it("creates, lists, renames, merges, deletes and scopes tag pages", async () => {
    const { note, request, sql } = setup();
    note("one", "one.md", "#old #old");
    const listing = await request("/api/workspaces/mine/tags");
    expect(listing).toMatchObject({ status: 200, payload: { index: { status: "ready", noteIndex: { total: 1 } } } });
    const old = listing.payload.tags.find((tag) => tag.name === "old");
    expect(old.use_count).toBe(1);
    const created = await request("/api/workspaces/mine/tags", { name: "new", description: "#old" }, "POST");
    expect(created).toMatchObject({ status: 201, payload: { tag: { name: "new", use_count: 0 }, existing: false } });
    expect((await request(`/api/workspaces/mine/tags/${created.payload.tag.id}`)).payload.taggedTags)
      .toEqual([{ id: old.id, name: "old", occurrences: 1 }]);
    const conflict = await request("/api/workspaces/mine/tags", { name: "OLD" }, "POST");
    expect(conflict).toMatchObject({ status: 200, payload: { tag: { id: old.id }, existing: true } });

    const preview = await request(`/api/workspaces/mine/tags/${old.id}/rename-preview`, { name: "renamed" }, "POST");
    expect(preview.payload).toMatchObject({ status: "ready", useCount: 1, totalOccurrences: 2 });
    expect(await request(`/api/workspaces/mine/tags/${old.id}/rename`, { version: old.version, name: "renamed",
      expectedReferences: preview.payload.references.map(({ id, version }) => ({ id, version })) }, "POST")).toMatchObject({ status: 200, payload: { ok: true } });
    expect(sql.prepare("SELECT body, version FROM notes WHERE id = 'one'").get()).toEqual({ body: "#old #old", version: 1 });

    const other = await request("/api/workspaces/mine/tags", { name: "target" }, "POST");
    const merge = await request(`/api/workspaces/mine/tags/${old.id}/merge-preview`, { targetId: other.payload.tag.id }, "POST");
    expect(merge.payload.status).toBe("ready");
    const merged = await request(`/api/workspaces/mine/tags/${old.id}/merge`, {
      targetId: other.payload.tag.id, sourceVersion: merge.payload.source.version, targetVersion: merge.payload.target.version,
      appendSourceDescription: false, sourceReferences: merge.payload.sourceReferences.map(({ id, version }) => ({ id, version })),
      targetReferences: merge.payload.targetReferences.map(({ id, version }) => ({ id, version }))
    }, "POST");
    expect(merged.status).toBe(200);
    const mergedTag = (await request("/api/workspaces/mine/tags")).payload.tags.find((tag) => tag.id === other.payload.tag.id);
    expect(new Set(mergedTag.aliases)).toEqual(new Set(["renamed", "old"]));
    expect(mergedTag.use_count).toBe(1);
    expect((await request(`/api/workspaces/mine/tags/${created.payload.tag.id}`)).payload.taggedTags)
      .toEqual([{ id: other.payload.tag.id, name: "target", occurrences: 1 }]);

    const zero = created.payload.tag;
    expect(await request(`/api/workspaces/mine/tags/${zero.id}/delete-preview`, {}, "POST")).toMatchObject({ status: 200, payload: { deletable: true } });
    expect(await request(`/api/workspaces/mine/tags/${zero.id}/delete`, { version: zero.version }, "POST")).toMatchObject({ status: 200, payload: { ok: true } });
    expect((await request(`/api/workspaces/foreign/tags`)).status).toBe(404);
  });

  it("detects duplicate raw ZIP entry paths before JSZip can collapse them", async () => {
    const { request } = setup();
    const zip = new JSZip();
    zip.file("Duplicate.md", "#one");
    const bytes = duplicateCentralEntry(await zip.generateAsync({ type: "uint8array" }));
    expect(await request("/api/workspaces/mine/import/preview", bytes, "POST", "application/zip"))
      .toMatchObject({ status: 409, payload: { error: expect.stringContaining("重複原始 entry path") } });
  });

  it("blocks note import when its selected ZIP tag definition is skipped, then maps it when selected", async () => {
    const { request, sql } = setup();
    const tagId = "550e8400-e29b-41d4-a716-446655440000";
    const zip = new JSZip();
    zip.file("New.md", "#team");
    zip.file(`.impeller/tags/${tagId}.md`, serializeTagPage({ id: tagId, name: "team", aliases: [], description: "" }));
    const bytes = await zip.generateAsync({ type: "uint8array" });
    const preview = await request("/api/workspaces/mine/import/preview", bytes, "POST", "application/zip");
    expect(preview.payload.items[0].blockedByTags).toEqual(["team"]);
    expect(preview.payload.tags[0].blockedNotes).toEqual(["New.md"]);

    const skipped = await request("/api/workspaces/mine/import", { items: preview.payload.items, tags: preview.payload.tags,
      conflicts: {}, tagDecisions: { [tagId]: "skip" } }, "POST");
    expect(skipped).toMatchObject({ status: 200, payload: { complete: true, imported: 0, blocked: 1, skipped: 1, tagsImported: 0 } });
    expect(sql.prepare("SELECT count(*) AS count FROM notes WHERE path = 'New.md'").get().count).toBe(0);

    const applied = await request("/api/workspaces/mine/import", { items: preview.payload.items, tags: preview.payload.tags,
      conflicts: {}, tagDecisions: { [tagId]: "apply" } }, "POST");
    expect(applied).toMatchObject({ status: 200, payload: { complete: true, imported: 1, blocked: 0, tagsImported: 1 } });
    expect(sql.prepare("SELECT tag_id, key FROM note_tag_tokens WHERE note_id = (SELECT id FROM notes WHERE path = 'New.md')")
      .get()).toEqual({ tag_id: tagId, key: "team" });
  });

  it("blocks a manual ZIP overwrite that would break existing Wiki references", async () => {
    const { note, request, sql } = setup();
    note("target", "Target.md", "---\naliases: [Old Name]\n---\noriginal");
    note("source", "Source.md", "[[Old Name]]");
    const item = { path: "Target.md", content: "---\naliases: [New Name]\n---\nreplacement", conflict: true,
      existingNoteId: "target", existingVersion: 1 };

    await expect(request("/api/workspaces/mine/import", { items: [item], conflicts: { "Target.md": "replace" }, tags: [] }, "POST"))
      .resolves.toMatchObject({ status: 200, payload: { complete: true, imported: 0, skipped: 1,
        wikiBlocked: [{ path: "Target.md", code: "wiki_link_impact", affectedLinks: [{ id: "source", target: "Old Name", status: "missing" }] }] } });
    expect(sql.prepare("SELECT body, version FROM notes WHERE id = 'target'").get())
      .toEqual({ body: "---\naliases: [Old Name]\n---\noriginal", version: 1 });

    item.content = "---\naliases: [Old Name, New Name]\n---\nsafe replacement";
    await expect(request("/api/workspaces/mine/import", { items: [item], conflicts: { "Target.md": "replace" }, tags: [] }, "POST"))
      .resolves.toMatchObject({ status: 200, payload: { complete: true, imported: 1, wikiBlocked: [] } });
    expect(sql.prepare("SELECT body, version FROM notes WHERE id = 'target'").get())
      .toEqual({ body: item.content, version: 2 });
  });

  it("reports partial ZIP progress and re-previews before retrying without overwriting a racing note", async () => {
    const { DB, sql, request } = setup();
    const zip = new JSZip();
    zip.file("First.md", "#first");
    zip.file("Second.md", "#second");
    const bytes = await zip.generateAsync({ type: "uint8array" });
    const preview = await request("/api/workspaces/mine/import/preview", bytes, "POST", "application/zip");
    let writeCount = 0;
    DB.beforeNoteWrite = (database) => {
      if (++writeCount === 2) database.prepare("INSERT INTO notes (id, workspace_id, owner_id, path, title, body) VALUES ('racing', 'mine', ?, 'Second.md', 'Second', '#user')")
        .run(owner);
    };
    const partial = await request("/api/workspaces/mine/import", { items: preview.payload.items, tags: [], conflicts: {} }, "POST");
    expect(partial).toMatchObject({ status: 200, payload: { complete: false, imported: 1, failedPath: "Second.md", remainingPaths: ["Second.md"] } });
    expect(sql.prepare("SELECT body FROM notes WHERE path = 'First.md'").get().body).toBe("#first");
    expect(sql.prepare("SELECT body FROM notes WHERE path = 'Second.md'").get().body).toBe("#user");

    DB.beforeNoteWrite = null;
    const retryPreview = await request("/api/workspaces/mine/import/preview", bytes, "POST", "application/zip");
    expect(retryPreview.payload.items).toMatchObject([
      { path: "First.md", unchanged: true }, { path: "Second.md", conflict: true, existingVersion: 1 }
    ]);
    const retry = await request("/api/workspaces/mine/import", {
      items: retryPreview.payload.items, tags: [], conflicts: { "Second.md": "skip" }
    }, "POST");
    expect(retry).toMatchObject({ status: 200, payload: { complete: true, imported: 0, skipped: 1, unchanged: 1 } });
    expect(sql.prepare("SELECT body FROM notes WHERE path = 'Second.md'").get().body).toBe("#user");
  });

  it("round-trips reserved ZIP tag pages manually and rejects stale note preview versions", async () => {
    const { sql, note, request } = setup();
    note("source", "Source.md", "#research");
    const tags = await request("/api/workspaces/mine/tags");
    const tag = tags.payload.tags[0];
    const exported = await request("/api/workspaces/mine/export.zip", undefined, "GET", "application/zip");
    expect(exported.status).toBe(200);
    const archive = await JSZip.loadAsync(await exported.response.arrayBuffer());
    expect(Object.keys(archive.files)).toContain(`.impeller/tags/${tag.id}.md`);
    expect(await archive.file(`.impeller/tags/${tag.id}.md`).async("string")).toContain("kind: impeller-tag");

    const updatedPage = serializeTagPage({ id: tag.id, name: "research", aliases: ["study"], description: "hand imported" });
    const newId = "550e8400-e29b-41d4-a716-446655440000";
    const zip = new JSZip();
    zip.file("Source.md", "#research");
    zip.file("Added.md", "#study");
    zip.file(`.impeller/tags/${tag.id}.md`, updatedPage);
    zip.file(`.impeller/tags/${newId}.md`, serializeTagPage({ id: newId, name: "new-page", aliases: [], description: "zero" }));
    const bytes = await zip.generateAsync({ type: "uint8array" });
    const preview = await request("/api/workspaces/mine/import/preview", bytes, "POST", "application/zip");
    expect(preview).toMatchObject({ status: 200, payload: { items: expect.any(Array), tags: expect.any(Array) } });
    expect(preview.payload.tags.find((page) => page.id === tag.id)).toMatchObject({ conflict: "content", existingVersion: tag.version });
    expect((await request("/api/workspaces/mine/agent-import-handoffs", bytes, "POST", "application/zip")).status).toBe(409);

    const applied = await request("/api/workspaces/mine/import", {
      items: preview.payload.items, conflicts: { "Source.md": "skip" }, tags: preview.payload.tags,
      tagDecisions: { [tag.id]: "replace" }
    }, "POST");
    expect(applied).toMatchObject({ status: 200, payload: { imported: 1, unchanged: 1, tagsImported: 2 } });
    expect((await request("/api/workspaces/mine/tags")).payload.tags.find((page) => page.id === tag.id))
      .toMatchObject({ name: "research", aliases: ["study"], description_md: "hand imported" });
    const added = await request("/api/workspaces/mine/tags");
    const newPage = added.payload.tags.find((page) => page.id === newId);
    expect(newPage).toMatchObject({ name: "new-page", use_count: 0 });
    expect(sql.prepare("SELECT count(*) AS count FROM note_tag_tokens t JOIN notes n ON n.id = t.note_id WHERE n.path = 'Added.md' AND t.tag_id = ?")
      .get(tag.id).count).toBe(1);

    const stalePreview = await request("/api/workspaces/mine/import/preview", bytes, "POST", "application/zip");
    sql.prepare("UPDATE notes SET body = '#changed', version = version + 1 WHERE path = 'Source.md'").run();
    const staleApply = await request("/api/workspaces/mine/import", { items: stalePreview.payload.items, tags: [], conflicts: {} }, "POST");
    expect(staleApply.status).toBe(409);
  });
});
