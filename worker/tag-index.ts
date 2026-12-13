import { isMap, isScalar, isSeq, parseDocument, visit } from "yaml";
import { noteTagKey, parseNoteMarkdown, parseNoteTagOccurrences } from "../shared/note-markdown";
import { indexNoteHashtags } from "./note-hashtag-index";

export const TAG_INDEX_PAGE_SIZE = 24;
export const TAG_SNAPSHOT_MAX_NOTES = 500;
export const TAG_SNAPSHOT_MAX_BYTES = 1024 * 1024;
export const TAG_DESCRIPTION_MAX_BYTES = 128 * 1024;
export const TAG_REWRITE_MAX_NOTES = 20;
export const TAG_INDEX_ERRORS = {
  limit: "工作區筆記超出標籤檢查上限（500 篇或正文合計 1 MiB）。",
  changed: "工作區筆記在標籤檢查期間已變更，請重新載入後再試。",
  unavailable: "無法完整讀取工作區筆記以檢查標籤，請稍後再試。"
};

export type TagScope = { owner_id: string; workspace_id: string };
export type TagState = { status: "pending" | "ready" | "failed"; indexed: number; total: number };
export type WorkspaceTagState = TagState & { noteIndex: TagState; tagPageIndex: TagState };
export type TagName = { key: string; label: string; is_primary: number };
export type TagPage = {
  id: string;
  name: string;
  description_md: string;
  version: number;
  aliases: string[];
  use_count: number | null;
};

type IndexedNote = { id: string; version: number; body: string };
type TagSnapshotNote = IndexedNote & { path: string; title: string };
type CandidateName = { id: string; key: string; label: string; sources: Array<{ id: string; version: number }> };

export function validateTagName(input: unknown, maxCodePoints = Number.POSITIVE_INFINITY) {
  if (typeof input !== "string") return null;
  const label = input.trim();
  const key = label.startsWith("#") ? null : noteTagKey(label);
  if (!key || [...label].length > maxCodePoints) return null;
  return { key, label };
}

export function parseTagPageMarkdown(markdown: string, expectedId?: string): {
  id: string; name: string; aliases: string[]; description: string;
} | null {
  const opening = /^---[\t ]*(\r\n|\n|\r)/.exec(markdown);
  if (!opening) return null;
  const end = /^---[\t ]*(?:\r\n|\n|\r|$)/m.exec(markdown.slice(opening[0].length));
  if (!end) return null;
  const source = markdown.slice(opening[0].length, opening[0].length + end.index);
  const document = parseDocument(source, { schema: "core" });
  if (document.errors.length || document.warnings.length) return null;
  let hasAlias = false;
  visit(document, { Alias: () => { hasAlias = true; return visit.BREAK; } });
  if (hasAlias || !isMap(document.contents) || document.contents.anchor || document.contents.tag) return null;
  const allowed = new Set(["kind", "schema", "id", "name", "tag_aliases"]);
  const values = new Map<string, unknown>();
  for (const pair of document.contents.items) {
    if (!isScalar(pair.key) || pair.key.anchor || pair.key.tag || typeof pair.key.value !== "string"
      || !allowed.has(pair.key.value) || values.has(pair.key.value)) return null;
    const key = pair.key.value;
    const value = pair.value;
    if (key === "tag_aliases") {
      if (!isSeq(value) || value.anchor || value.tag) return null;
      const aliases: string[] = [];
      for (const item of value.items) {
        if (!isScalar(item) || typeof item.value !== "string" || item.anchor || item.tag) return null;
        aliases.push(item.value);
      }
      values.set(key, aliases);
    } else {
      if (!isScalar(value) || value.anchor || value.tag) return null;
      values.set(key, value.value);
    }
  }
  if (values.get("kind") !== "impeller-tag" || values.get("schema") !== 1
    || typeof values.get("id") !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(values.get("id") as string)
    || (expectedId && values.get("id") !== expectedId)) return null;
  const name = validateTagName(values.get("name"));
  const aliases = values.get("tag_aliases");
  if (!name || name.label !== values.get("name") || !Array.isArray(aliases) || aliases.length > 64) return null;
  const seen = new Set([name.key]);
  for (const alias of aliases) {
    const valid = validateTagName(alias);
    if (!valid || valid.label !== alias || seen.has(valid.key)) return null;
    seen.add(valid.key);
  }
  const description = markdown.slice(opening[0].length + end.index + end[0].length);
  if (new TextEncoder().encode(description).byteLength > TAG_DESCRIPTION_MAX_BYTES) return null;
  return { id: values.get("id") as string, name: name.label, aliases, description };
}

export function serializeTagPage(page: { id: string; name: string; aliases: string[]; description: string }) {
  const aliases = page.aliases.length ? `tag_aliases: [${page.aliases.map((value) => JSON.stringify(value)).join(", ")}]\n` : "tag_aliases: []\n";
  return `---\nkind: impeller-tag\nschema: 1\nid: ${JSON.stringify(page.id)}\nname: ${JSON.stringify(page.name)}\n${aliases}---\n${page.description}`;
}

function uniqueCandidates(notes: readonly IndexedNote[]) {
  const names = new Map<string, CandidateName>();
  for (const note of notes) {
    for (const tag of parseNoteMarkdown(note.body).tags) {
      const candidate = names.get(tag.key) ?? { id: crypto.randomUUID(), key: tag.key, label: tag.label, sources: [] };
      candidate.sources.push({ id: note.id, version: note.version });
      names.set(tag.key, candidate);
    }
  }
  return [...names.values()];
}

function noteTagGroups(body: string) {
  const parsed = parseNoteMarkdown(body).tags;
  const validKeys = new Set(parsed.map(({ key }) => key));
  const groups = new Map<string, { key: string; label: string; occurrences: number }>();
  for (const tag of parseNoteTagOccurrences(body)) {
    if (!tag.counted || !validKeys.has(tag.key)) continue;
    const current = groups.get(tag.key);
    if (current) current.occurrences++;
    else groups.set(tag.key, { key: tag.key, label: tag.label, occurrences: 1 });
  }
  return groups;
}

function tagDefinitionStatements(db: D1Database, scope: TagScope, notes: readonly IndexedNote[]) {
  const candidates = uniqueCandidates(notes);
  if (!candidates.length) return [] as D1PreparedStatement[];
  const { owner_id, workspace_id } = scope;
  const payload = JSON.stringify(candidates);
  return [
    db.prepare(`INSERT OR IGNORE INTO tag_pages (id, owner_id, workspace_id)
      SELECT json_extract(candidate.value, '$.id'), ?, ? FROM json_each(?) candidate
      WHERE NOT EXISTS (SELECT 1 FROM tag_names n WHERE n.owner_id = ? AND n.workspace_id = ?
        AND n.key = json_extract(candidate.value, '$.key'))
        AND EXISTS (SELECT 1 FROM json_each(json_extract(candidate.value, '$.sources')) source
          JOIN notes current ON current.id = json_extract(source.value, '$.id') AND current.version = json_extract(source.value, '$.version')
            AND current.owner_id = ? AND current.workspace_id = ?)`).bind(owner_id, workspace_id, payload, owner_id, workspace_id, owner_id, workspace_id),
    db.prepare(`INSERT OR IGNORE INTO tag_names (owner_id, workspace_id, key, tag_id, label, is_primary)
      SELECT ?, ?, json_extract(candidate.value, '$.key'), json_extract(candidate.value, '$.id'), json_extract(candidate.value, '$.label'), 1
      FROM json_each(?) candidate JOIN tag_pages p ON p.id = json_extract(candidate.value, '$.id') AND p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active'
      WHERE NOT EXISTS (SELECT 1 FROM tag_names n WHERE n.owner_id = ? AND n.workspace_id = ?
        AND n.key = json_extract(candidate.value, '$.key'))`).bind(owner_id, workspace_id, payload, owner_id, workspace_id, owner_id, workspace_id)
  ];
}

function noteTagIndexStatements(db: D1Database, scope: TagScope, note: IndexedNote) {
  const { owner_id, workspace_id } = scope;
  const groups = noteTagGroups(note.body);
  const entries = JSON.stringify([...groups.values()]);
  const statements: D1PreparedStatement[] = [db.prepare(`DELETE FROM note_tag_tokens WHERE owner_id = ? AND workspace_id = ? AND note_id = ?
    AND EXISTS (SELECT 1 FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ? AND version = ?)`)
    .bind(owner_id, workspace_id, note.id, note.id, owner_id, workspace_id, note.version)];
  if (groups.size) {
    statements.push(db.prepare(`INSERT INTO note_tag_tokens (owner_id, workspace_id, note_id, tag_id, key, label, occurrences)
      SELECT ?, ?, ?, names.tag_id, json_extract(value, '$.key'), json_extract(value, '$.label'), json_extract(value, '$.occurrences')
      FROM json_each(?) JOIN tag_names names ON names.owner_id = ? AND names.workspace_id = ?
        AND names.key = json_extract(value, '$.key')
      JOIN tag_pages pages ON pages.owner_id = names.owner_id AND pages.workspace_id = names.workspace_id
        AND pages.id = names.tag_id AND pages.status = 'active'
      WHERE EXISTS (SELECT 1 FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ? AND version = ?)`)
      .bind(owner_id, workspace_id, note.id, entries, owner_id, workspace_id, note.id, owner_id, workspace_id, note.version));
  }
  statements.push(db.prepare(`INSERT INTO note_tag_index (owner_id, workspace_id, note_id, indexed_version)
      SELECT ?, ?, id, version FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ? AND version = ?
      ON CONFLICT(owner_id, workspace_id, note_id) DO UPDATE SET indexed_version = excluded.indexed_version`)
    .bind(owner_id, workspace_id, note.id, owner_id, workspace_id, note.version));
  return statements;
}

export async function indexTagNote(db: D1Database, scope: TagScope, note: IndexedNote) {
  const statements = [...tagDefinitionStatements(db, scope, [note]), ...noteTagIndexStatements(db, scope, note)];
  await db.batch(statements);
}

type IndexedTagPage = { id: string; version: number; description_md: string };

function tagPageCandidates(pages: readonly IndexedTagPage[]) {
  const candidates = new Map<string, CandidateName>();
  for (const page of pages) {
    for (const tag of parseNoteMarkdown(page.description_md).tags) {
      const candidate = candidates.get(tag.key) ?? { id: crypto.randomUUID(), key: tag.key, label: tag.label, sources: [] };
      candidate.sources.push({ id: page.id, version: page.version });
      candidates.set(tag.key, candidate);
    }
  }
  return [...candidates.values()];
}

function tagPageDefinitionStatements(db: D1Database, scope: TagScope, pages: readonly IndexedTagPage[]) {
  const candidates = tagPageCandidates(pages);
  if (!candidates.length) return [] as D1PreparedStatement[];
  const { owner_id, workspace_id } = scope;
  const payload = JSON.stringify(candidates);
  return [
    db.prepare(`INSERT OR IGNORE INTO tag_pages (id, owner_id, workspace_id)
      SELECT json_extract(candidate.value, '$.id'), ?, ? FROM json_each(?) candidate
      WHERE NOT EXISTS (SELECT 1 FROM tag_names n WHERE n.owner_id = ? AND n.workspace_id = ?
        AND n.key = json_extract(candidate.value, '$.key'))
        AND EXISTS (SELECT 1 FROM json_each(json_extract(candidate.value, '$.sources')) source
          JOIN tag_pages current ON current.id = json_extract(source.value, '$.id')
            AND current.version = json_extract(source.value, '$.version') AND current.status = 'active'
            AND current.owner_id = ? AND current.workspace_id = ?)`)
      .bind(owner_id, workspace_id, payload, owner_id, workspace_id, owner_id, workspace_id),
    db.prepare(`INSERT OR IGNORE INTO tag_names (owner_id, workspace_id, key, tag_id, label, is_primary)
      SELECT ?, ?, json_extract(candidate.value, '$.key'), json_extract(candidate.value, '$.id'), json_extract(candidate.value, '$.label'), 1
      FROM json_each(?) candidate JOIN tag_pages p ON p.id = json_extract(candidate.value, '$.id')
        AND p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active'
      WHERE NOT EXISTS (SELECT 1 FROM tag_names n WHERE n.owner_id = ? AND n.workspace_id = ?
        AND n.key = json_extract(candidate.value, '$.key'))`)
      .bind(owner_id, workspace_id, payload, owner_id, workspace_id, owner_id, workspace_id)
  ];
}

function tagPageTagIndexStatements(db: D1Database, scope: TagScope, page: IndexedTagPage) {
  return tagPageTagIndexStatementsForPages(db, scope, [page]);
}

function tagPageTagIndexStatementsForPages(db: D1Database, scope: TagScope, pages: readonly IndexedTagPage[]) {
  const { owner_id, workspace_id } = scope;
  const payload = JSON.stringify(pages.map((page) => ({ id: page.id, version: page.version,
    tokens: [...noteTagGroups(page.description_md).values()] })));
  return [
    db.prepare(`DELETE FROM tag_page_tag_tokens WHERE owner_id = ? AND workspace_id = ?
      AND EXISTS (SELECT 1 FROM json_each(?) source JOIN tag_pages current
        ON current.id = json_extract(source.value, '$.id') AND current.version = json_extract(source.value, '$.version')
          AND current.owner_id = ? AND current.workspace_id = ? AND current.status = 'active'
        WHERE current.id = tag_page_tag_tokens.source_tag_id)`)
      .bind(owner_id, workspace_id, payload, owner_id, workspace_id),
    db.prepare(`INSERT INTO tag_page_tag_tokens (owner_id, workspace_id, source_tag_id, target_tag_id, key, label, occurrences)
      SELECT ?, ?, json_extract(source.value, '$.id'), names.tag_id, json_extract(token.value, '$.key'),
        json_extract(token.value, '$.label'), json_extract(token.value, '$.occurrences')
      FROM json_each(?) source JOIN json_each(json_extract(source.value, '$.tokens')) token
      JOIN tag_names names ON names.owner_id = ? AND names.workspace_id = ? AND names.key = json_extract(token.value, '$.key')
      JOIN tag_pages target ON target.owner_id = names.owner_id AND target.workspace_id = names.workspace_id
        AND target.id = names.tag_id AND target.status = 'active'
      WHERE EXISTS (SELECT 1 FROM tag_pages current WHERE current.id = json_extract(source.value, '$.id')
        AND current.version = json_extract(source.value, '$.version') AND current.owner_id = ?
        AND current.workspace_id = ? AND current.status = 'active')`)
      .bind(owner_id, workspace_id, payload, owner_id, workspace_id, owner_id, workspace_id),
    db.prepare(`INSERT INTO tag_page_tag_index (owner_id, workspace_id, source_tag_id, indexed_version)
      SELECT ?, ?, current.id, current.version FROM json_each(?) source
      JOIN tag_pages current ON current.id = json_extract(source.value, '$.id')
        AND current.version = json_extract(source.value, '$.version') AND current.owner_id = ? AND current.workspace_id = ?
      WHERE current.status = 'active'
      ON CONFLICT(owner_id, workspace_id, source_tag_id) DO UPDATE SET indexed_version = excluded.indexed_version`)
      .bind(owner_id, workspace_id, payload, owner_id, workspace_id)
  ];
}

function bumpTagPageTagIndexVersion(db: D1Database, scope: TagScope, tagId: string, currentVersion: number) {
  return db.prepare(`UPDATE tag_page_tag_index SET indexed_version = ?
    WHERE owner_id = ? AND workspace_id = ? AND source_tag_id = ? AND indexed_version = ?`)
    .bind(currentVersion + 1, scope.owner_id, scope.workspace_id, tagId, currentVersion);
}

export async function indexTagPageDescription(db: D1Database, scope: TagScope, page: IndexedTagPage) {
  await db.batch([
    ...tagPageDefinitionStatements(db, scope, [page]),
    ...tagPageTagIndexStatements(db, scope, page)
  ]);
}

export async function getTagPageTagIndexState(db: D1Database, scope: TagScope): Promise<TagState> {
  const { owner_id, workspace_id } = scope;
  const [state, counts, stale] = await Promise.all([
    db.prepare("SELECT status FROM tag_page_tag_index_state WHERE owner_id = ? AND workspace_id = ?")
      .bind(owner_id, workspace_id).first<{ status: TagState["status"] }>(),
    db.prepare(`SELECT count(*) AS total, sum(CASE WHEN i.indexed_version = p.version THEN 1 ELSE 0 END) AS indexed
      FROM tag_pages p LEFT JOIN tag_page_tag_index i ON i.owner_id = p.owner_id AND i.workspace_id = p.workspace_id AND i.source_tag_id = p.id
      WHERE p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active'`).bind(owner_id, workspace_id)
      .first<{ total: number; indexed: number | null }>(),
    db.prepare(`SELECT 1 AS stale FROM tag_pages p LEFT JOIN tag_page_tag_index i
      ON i.owner_id = p.owner_id AND i.workspace_id = p.workspace_id AND i.source_tag_id = p.id
      WHERE p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active'
        AND (i.source_tag_id IS NULL OR i.indexed_version != p.version) LIMIT 1`).bind(owner_id, workspace_id).first()
  ]);
  const status = stale ? state?.status === "failed" ? "failed" : "pending" : "ready";
  return { status, total: Number(counts?.total ?? 0), indexed: Number(counts?.indexed ?? 0) };
}

export async function runTagPageTagIndexPage(db: D1Database, scope: TagScope, pageSize = TAG_INDEX_PAGE_SIZE): Promise<TagState> {
  const { owner_id, workspace_id } = scope;
  try {
    await db.prepare(`INSERT INTO tag_page_tag_index_state (owner_id, workspace_id, status) VALUES (?, ?, 'pending')
      ON CONFLICT(owner_id, workspace_id) DO NOTHING`).bind(owner_id, workspace_id).run();
    const page = await db.prepare(`SELECT p.id, p.version, p.description_md FROM tag_pages p
      LEFT JOIN tag_page_tag_index i ON i.owner_id = p.owner_id AND i.workspace_id = p.workspace_id AND i.source_tag_id = p.id
      WHERE p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active'
        AND (i.source_tag_id IS NULL OR i.indexed_version != p.version) ORDER BY p.id LIMIT ?`)
      .bind(owner_id, workspace_id, Math.max(1, Math.min(64, pageSize))).all<IndexedTagPage>();
    for (const tagPage of page.results) await indexTagPageDescription(db, scope, tagPage);
    const pending = await db.prepare(`SELECT count(*) AS total FROM tag_pages p
      LEFT JOIN tag_page_tag_index i ON i.owner_id = p.owner_id AND i.workspace_id = p.workspace_id AND i.source_tag_id = p.id
      WHERE p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active'
        AND (i.source_tag_id IS NULL OR i.indexed_version != p.version)`).bind(owner_id, workspace_id).first<{ total: number }>();
    const status = Number(pending?.total ?? 0) ? "pending" : "ready";
    await db.prepare(`UPDATE tag_page_tag_index_state SET status = ?, cursor_tag_id = ?, updated_at = datetime('now')
      WHERE owner_id = ? AND workspace_id = ?`).bind(status, page.results.at(-1)?.id ?? "", owner_id, workspace_id).run();
    return getTagPageTagIndexState(db, scope);
  } catch {
    await db.prepare(`INSERT INTO tag_page_tag_index_state (owner_id, workspace_id, status) VALUES (?, ?, 'failed')
      ON CONFLICT(owner_id, workspace_id) DO UPDATE SET status = 'failed', updated_at = datetime('now')`)
      .bind(owner_id, workspace_id).run().catch(() => {});
    return getTagPageTagIndexState(db, scope);
  }
}

async function combineTagIndexStates(noteIndex: TagState, tagPageIndex: TagState): Promise<WorkspaceTagState> {
  const status = noteIndex.status === "failed" || tagPageIndex.status === "failed" ? "failed"
    : noteIndex.status === "pending" || tagPageIndex.status === "pending" ? "pending" : "ready";
  return { status, indexed: noteIndex.indexed + tagPageIndex.indexed, total: noteIndex.total + tagPageIndex.total,
    noteIndex, tagPageIndex };
}

export async function getWorkspaceTagIndexState(db: D1Database, scope: TagScope) {
  const [noteIndex, tagPageIndex] = await Promise.all([getTagIndexState(db, scope), getTagPageTagIndexState(db, scope)]);
  return combineTagIndexStates(noteIndex, tagPageIndex);
}

export async function runTagIndexPage(db: D1Database, scope: TagScope, pageSize = TAG_INDEX_PAGE_SIZE): Promise<TagState> {
  const { owner_id, workspace_id } = scope;
  try {
    await db.prepare(`INSERT INTO tag_index_state (owner_id, workspace_id, status) VALUES (?, ?, 'pending')
      ON CONFLICT(owner_id, workspace_id) DO NOTHING`).bind(owner_id, workspace_id).run();
    const page = await db.prepare(`SELECT n.id, n.version, n.body FROM notes n
      LEFT JOIN note_tag_index i ON i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id AND i.note_id = n.id
      WHERE n.owner_id = ? AND n.workspace_id = ? AND (i.note_id IS NULL OR i.indexed_version != n.version)
      ORDER BY n.id LIMIT ?`).bind(owner_id, workspace_id, Math.max(1, Math.min(64, pageSize))).all<IndexedNote>();
    for (const note of page.results) await indexTagNote(db, scope, note);
    const pending = await db.prepare(`SELECT count(*) AS total FROM notes n
      LEFT JOIN note_tag_index i ON i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id AND i.note_id = n.id
      WHERE n.owner_id = ? AND n.workspace_id = ? AND (i.note_id IS NULL OR i.indexed_version != n.version)`)
      .bind(owner_id, workspace_id).first<{ total: number }>();
    const status = Number(pending?.total ?? 0) === 0 ? "ready" : "pending";
    const cursor = page.results.at(-1)?.id ?? "";
    await db.prepare(`UPDATE tag_index_state SET status = ?, cursor_note_id = ?, updated_at = datetime('now')
      WHERE owner_id = ? AND workspace_id = ?`).bind(status, cursor, owner_id, workspace_id).run();
    return await getTagIndexState(db, scope);
  } catch {
    await db.prepare(`INSERT INTO tag_index_state (owner_id, workspace_id, status) VALUES (?, ?, 'failed')
      ON CONFLICT(owner_id, workspace_id) DO UPDATE SET status = 'failed', updated_at = datetime('now')`)
      .bind(owner_id, workspace_id).run().catch(() => {});
    return await getTagIndexState(db, scope);
  }
}

export async function getTagIndexState(db: D1Database, scope: TagScope): Promise<TagState> {
  const { owner_id, workspace_id } = scope;
  const [state, counts, stale] = await Promise.all([
    db.prepare("SELECT status FROM tag_index_state WHERE owner_id = ? AND workspace_id = ?")
      .bind(owner_id, workspace_id).first<{ status: TagState["status"] }>(),
    db.prepare(`SELECT count(*) AS total, sum(CASE WHEN i.indexed_version = n.version THEN 1 ELSE 0 END) AS indexed
      FROM notes n LEFT JOIN note_tag_index i ON i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id AND i.note_id = n.id
      WHERE n.owner_id = ? AND n.workspace_id = ?`).bind(owner_id, workspace_id)
      .first<{ total: number; indexed: number | null }>(),
    db.prepare(`SELECT 1 AS stale FROM notes n LEFT JOIN note_tag_index i ON i.owner_id = n.owner_id
      AND i.workspace_id = n.workspace_id AND i.note_id = n.id WHERE n.owner_id = ? AND n.workspace_id = ?
      AND (i.note_id IS NULL OR i.indexed_version != n.version) LIMIT 1`).bind(owner_id, workspace_id).first()
  ]);
  const status = stale ? state?.status === "failed" ? "failed" : "pending" : "ready";
  return { status, total: Number(counts?.total ?? 0), indexed: Number(counts?.indexed ?? 0) };
}

export async function listTagPages(db: D1Database, scope: TagScope, query = "") {
  const noteIndex = await runTagIndexPage(db, scope);
  const tagPageIndex = await runTagPageTagIndexPage(db, scope);
  const state = await combineTagIndexStates(noteIndex, tagPageIndex);
  const params: unknown[] = [scope.owner_id, scope.workspace_id];
  let filter = "";
  if (query.trim()) {
    const term = `%${query.trim().toLocaleLowerCase()}%`;
    filter = "AND EXISTS (SELECT 1 FROM tag_names found WHERE found.owner_id = p.owner_id AND found.workspace_id = p.workspace_id AND found.tag_id = p.id AND lower(found.label) LIKE ?)";
    params.push(term);
  }
  const rows = await db.prepare(`SELECT p.id, p.description_md, p.version,
      (SELECT n.label FROM tag_names n WHERE n.owner_id = p.owner_id AND n.workspace_id = p.workspace_id AND n.tag_id = p.id AND n.is_primary = 1 LIMIT 1) AS name,
      (SELECT json_group_array(json_object('label', n.label, 'key', n.key, 'primary', n.is_primary)) FROM tag_names n
        WHERE n.owner_id = p.owner_id AND n.workspace_id = p.workspace_id AND n.tag_id = p.id) AS names,
      ${noteIndex.status === "ready" ? "(SELECT count(DISTINCT t.note_id) FROM note_tag_tokens t JOIN notes n ON n.id = t.note_id AND n.owner_id = t.owner_id AND n.workspace_id = t.workspace_id JOIN note_tag_index i ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id AND i.indexed_version = n.version WHERE t.owner_id = p.owner_id AND t.workspace_id = p.workspace_id AND t.tag_id = p.id)" : "NULL"} AS use_count
    FROM tag_pages p WHERE p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active' ${filter}
    ORDER BY lower(name), p.id`).bind(...params).all<{ id: string; description_md: string; version: number; name: string; names: string; use_count: number | null }>();
  const tags: TagPage[] = rows.results.map(({ names, ...page }) => {
    let parsed: Array<{ label: string; primary: number }> = [];
    try { parsed = JSON.parse(names) as typeof parsed; } catch { /* no aliases */ }
    return { ...page, aliases: parsed.filter((name) => !name.primary).map((name) => name.label), use_count: page.use_count == null ? null : Number(page.use_count) };
  });
  return { index: state, tags };
}

export async function getTagPage(db: D1Database, scope: TagScope, tagId: string) {
  const rows = await db.prepare(`SELECT p.id, p.description_md, p.version,
      (SELECT n.label FROM tag_names n WHERE n.owner_id = p.owner_id AND n.workspace_id = p.workspace_id AND n.tag_id = p.id AND n.is_primary = 1 LIMIT 1) AS name,
      (SELECT json_group_array(json_object('label', n.label, 'key', n.key, 'primary', n.is_primary)) FROM tag_names n
        WHERE n.owner_id = p.owner_id AND n.workspace_id = p.workspace_id AND n.tag_id = p.id) AS names,
      (SELECT count(DISTINCT t.note_id) FROM note_tag_tokens t JOIN notes n ON n.id = t.note_id AND n.owner_id = t.owner_id AND n.workspace_id = t.workspace_id
        JOIN note_tag_index i ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id AND i.indexed_version = n.version
        WHERE t.owner_id = p.owner_id AND t.workspace_id = p.workspace_id AND t.tag_id = p.id) AS use_count
    FROM tag_pages p WHERE p.owner_id = ? AND p.workspace_id = ? AND p.id = ? AND p.status = 'active'`)
    .bind(scope.owner_id, scope.workspace_id, tagId).first<{ id: string; description_md: string; version: number; name: string; names: string; use_count: number }>();
  if (!rows) return null;
  let parsed: Array<{ label: string; primary: number }> = [];
  try { parsed = JSON.parse(rows.names) as typeof parsed; } catch { /* no aliases */ }
  const [noteIndex, tagPageIndex, taggedTags] = await Promise.all([
    getTagIndexState(db, scope), getTagPageTagIndexState(db, scope),
    db.prepare(`SELECT target.id, primary_name.label AS name, sum(t.occurrences) AS occurrences
      FROM tag_page_tag_tokens t JOIN tag_pages target ON target.id = t.target_tag_id AND target.owner_id = t.owner_id
        AND target.workspace_id = t.workspace_id AND target.status = 'active'
      JOIN tag_names primary_name ON primary_name.owner_id = target.owner_id AND primary_name.workspace_id = target.workspace_id
        AND primary_name.tag_id = target.id AND primary_name.is_primary = 1
      WHERE t.owner_id = ? AND t.workspace_id = ? AND t.source_tag_id = ?
      GROUP BY target.id ORDER BY lower(primary_name.label), target.id`)
      .bind(scope.owner_id, scope.workspace_id, tagId).all<{ id: string; name: string; occurrences: number }>()
  ]);
  const index = await combineTagIndexStates(noteIndex, tagPageIndex);
  return { tag: { ...rows, aliases: parsed.filter((name) => !name.primary).map((name) => name.label),
    use_count: noteIndex.status === "ready" ? Number(rows.use_count) : null },
    taggedTags: tagPageIndex.status === "ready" ? taggedTags.results : null, index };
}

export async function listTagNotes(db: D1Database, scope: TagScope, tagId: string, cursor = "", limit = 40) {
  const index = await getTagIndexState(db, scope);
  if (index.status !== "ready") return { index, notes: [], hasMore: false, nextCursor: null };
  const result = await db.prepare(`SELECT n.id, n.path, n.title, n.version,
      group_concat(DISTINCT t.label) AS matched_labels, sum(t.occurrences) AS occurrences
    FROM note_tag_tokens t JOIN notes n ON n.id = t.note_id AND n.owner_id = t.owner_id AND n.workspace_id = t.workspace_id
    JOIN note_tag_index i ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id AND i.indexed_version = n.version
    WHERE t.owner_id = ? AND t.workspace_id = ? AND t.tag_id = ? AND n.id > ?
    GROUP BY n.id ORDER BY n.id LIMIT ?`).bind(scope.owner_id, scope.workspace_id, tagId, cursor, Math.max(1, Math.min(101, limit + 1)))
    .all<{ id: string; path: string; title: string; version: number; matched_labels: string; occurrences: number }>();
  const notes = result.results.slice(0, limit);
  return { index, notes, hasMore: result.results.length > limit, nextCursor: result.results.length > limit ? notes.at(-1)?.id ?? null : null };
}

export async function createTagPage(db: D1Database, scope: TagScope, rawName: unknown, description: unknown = "") {
  const name = validateTagName(rawName, 80);
  if (!name || typeof description !== "string" || new TextEncoder().encode(description).byteLength > TAG_DESCRIPTION_MAX_BYTES) {
    return { status: "invalid" as const };
  }
  const existing = await db.prepare(`SELECT p.id, p.version, p.description_md,
      (SELECT n.label FROM tag_names n WHERE n.owner_id = p.owner_id AND n.workspace_id = p.workspace_id AND n.tag_id = p.id AND n.is_primary = 1 LIMIT 1) AS name
    FROM tag_names n JOIN tag_pages p ON p.owner_id = n.owner_id AND p.workspace_id = n.workspace_id AND p.id = n.tag_id
    WHERE n.owner_id = ? AND n.workspace_id = ? AND n.key = ? AND p.status = 'active'`)
    .bind(scope.owner_id, scope.workspace_id, name.key).first<{ id: string; version: number; name: string; description_md: string }>();
  if (existing) return { status: "existing" as const, tag: (await getTagPage(db, scope, existing.id))?.tag };
  const tagId = crypto.randomUUID();
  try {
    await db.batch([
      db.prepare("INSERT INTO tag_pages (id, owner_id, workspace_id, description_md) VALUES (?, ?, ?, ?)")
        .bind(tagId, scope.owner_id, scope.workspace_id, description),
      db.prepare("INSERT INTO tag_names (owner_id, workspace_id, key, tag_id, label, is_primary) VALUES (?, ?, ?, ?, ?, 1)")
        .bind(scope.owner_id, scope.workspace_id, name.key, tagId, name.label),
      ...tagPageDefinitionStatements(db, scope, [{ id: tagId, version: 1, description_md: description }]),
      ...tagPageTagIndexStatements(db, scope, { id: tagId, version: 1, description_md: description })
    ]);
  } catch {
    return { status: "conflict" as const };
  }
  return { status: "created" as const, tag: (await getTagPage(db, scope, tagId))?.tag };
}

export type TagImportRequest = { id: string; path: string; content: string; existingVersion?: number };

export async function applyTagPageImports(db: D1Database, scope: TagScope, entries: readonly TagImportRequest[],
  decisions: Record<string, "apply" | "replace" | "skip"> = {}) {
  if (!entries.length) return { status: "applied" as const, applied: 0, skipped: 0, preservedAliases: [] as string[] };
  if (entries.length > 500) return { status: "invalid" as const };
  const parsed = new Map<string, NonNullable<ReturnType<typeof parseTagPageMarkdown>>>();
  const paths = new Set<string>();
  for (const entry of entries) {
    if (typeof entry.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(entry.id)
      || entry.path !== `.impeller/tags/${entry.id}.md` || paths.has(entry.path)) return { status: "invalid" as const };
    paths.add(entry.path);
    const page = parseTagPageMarkdown(entry.content, entry.id);
    if (!page) return { status: "invalid" as const };
    parsed.set(entry.id, page);
  }
  const incomingNameOwners = new Map<string, Set<string>>();
  for (const [tagId, page] of parsed) {
    for (const label of [page.name, ...page.aliases]) {
      const key = noteTagKey(label)!;
      const owners = incomingNameOwners.get(key) ?? new Set<string>();
      owners.add(tagId);
      incomingNameOwners.set(key, owners);
    }
  }
  const index = await getWorkspaceTagIndexState(db, scope);
  if (index.status !== "ready") return { status: index.status, applied: 0, skipped: 0, preservedAliases: [] as string[] };
  const currentRows = await db.prepare(`SELECT p.id, p.status, p.description_md, p.version, n.key, n.label, n.is_primary
    FROM tag_pages p LEFT JOIN tag_names n ON n.owner_id = p.owner_id AND n.workspace_id = p.workspace_id AND n.tag_id = p.id
    WHERE p.owner_id = ? AND p.workspace_id = ?`).bind(scope.owner_id, scope.workspace_id)
    .all<{ id: string; status: string; description_md: string; version: number; key: string | null; label: string | null; is_primary: number | null }>();
  const usedNameRows = await db.prepare(`SELECT DISTINCT t.tag_id, t.key FROM note_tag_tokens t
      JOIN json_each(?) selected ON selected.value = t.tag_id WHERE t.owner_id = ? AND t.workspace_id = ?`)
    .bind(JSON.stringify(entries.map((entry) => entry.id)), scope.owner_id, scope.workspace_id)
    .all<{ tag_id: string; key: string }>();
  const usedTagNameRows = await db.prepare(`SELECT DISTINCT t.target_tag_id AS tag_id, t.key FROM tag_page_tag_tokens t
      JOIN json_each(?) selected ON selected.value = t.target_tag_id WHERE t.owner_id = ? AND t.workspace_id = ?`)
    .bind(JSON.stringify(entries.map((entry) => entry.id)), scope.owner_id, scope.workspace_id)
    .all<{ tag_id: string; key: string }>();
  const usedNames = new Set([...usedNameRows.results, ...usedTagNameRows.results].map((row) => `${row.tag_id}\u0000${row.key}`));
  const currentPages = new Map<string, { status: string; description: string; version: number; names: TagName[] }>();
  const nameOwners = new Map<string, string>();
  for (const row of currentRows.results) {
    const current = currentPages.get(row.id) ?? { status: row.status, description: row.description_md, version: row.version, names: [] };
    if (row.key && row.label) {
      current.names.push({ key: row.key, label: row.label, is_primary: row.is_primary ?? 0 });
      if (row.status === "active") nameOwners.set(row.key, row.id);
    }
    currentPages.set(row.id, current);
  }
  const proposedOwners = new Map<string, string>();

  const groups: Array<{ id: string; expectedVersion: number | null; description: string;
    names: Array<{ key: string; tag_id: string; label: string; primary: number }>;
    removedNames: Array<{ key: string; tag_id: string }> }> = [];
  let skipped = 0;
  const preservedAliases: string[] = [];
  for (const entry of entries) {
    const page = parsed.get(entry.id)!;
    const current = currentPages.get(entry.id);
    const decision = decisions[entry.id];
    if (current && current.status !== "active") {
      if (decision === "skip") { skipped++; continue; }
      return { status: "tombstone" as const, id: entry.id, applied: 0, skipped, preservedAliases };
    }
    const importedNames = [
      { key: noteTagKey(page.name)!, tag_id: entry.id, label: page.name, primary: 1 },
      ...page.aliases.map((label) => ({ key: noteTagKey(label)!, tag_id: entry.id, label, primary: 0 }))
    ];
    let unchanged = false;
    if (current) {
      const old = [...current.names].sort((a, b) => a.key.localeCompare(b.key));
      const next = [...importedNames].map(({ key, label, primary }) => ({ key, label, is_primary: primary }))
        .sort((a, b) => a.key.localeCompare(b.key));
      unchanged = current.description === page.description && JSON.stringify(old) === JSON.stringify(next);
      if (!unchanged && decision !== "replace") { skipped++; continue; }
      if (!unchanged && entry.existingVersion !== current.version) return { status: "stale" as const, id: entry.id, applied: 0, skipped, preservedAliases };
    } else if (decision === "replace") {
      return { status: "stale" as const, id: entry.id, applied: 0, skipped, preservedAliases };
    } else if (decision === "skip") {
      skipped++;
      continue;
    }
    if (unchanged) { skipped++; continue; }

    const finalNames = new Map(importedNames.map((name) => [name.key, name]));
    const oldPrimary = current?.names.find((name) => name.is_primary === 1);
    if (oldPrimary && !finalNames.has(oldPrimary.key)) finalNames.set(oldPrimary.key,
      { key: oldPrimary.key, tag_id: entry.id, label: oldPrimary.label, primary: 0 });
    if (current) {
      const references = current.names.filter((name) => !finalNames.has(name.key));
      for (const oldName of references) {
        if (usedNames.has(`${entry.id}\u0000${oldName.key}`)) {
          finalNames.set(oldName.key, { key: oldName.key, tag_id: entry.id, label: oldName.label, primary: 0 });
          preservedAliases.push(oldName.label);
        }
      }
    }
    if (!finalNames.size || [...finalNames.values()].filter((name) => name.primary).length !== 1 || finalNames.size > 65) {
      return { status: "alias-limit" as const, id: entry.id, applied: 0, skipped, preservedAliases };
    }
    let nameConflict: { name: string; ownerTagId: string } | null = null;
    for (const name of finalNames.values()) {
      const currentOwner = nameOwners.get(name.key);
      const proposedOwner = proposedOwners.get(name.key);
      const conflictingOwner = currentOwner && currentOwner !== entry.id ? currentOwner
        : proposedOwner && proposedOwner !== entry.id ? proposedOwner : null;
      if (conflictingOwner) {
        nameConflict = { name: name.label, ownerTagId: conflictingOwner };
        break;
      }
    }
    if (nameConflict) {
      if (decision === "skip") { skipped++; continue; }
      return { status: "name-conflict" as const, ...nameConflict, applied: 0, skipped, preservedAliases };
    }
    for (const name of finalNames.values()) proposedOwners.set(name.key, entry.id);
    groups.push({ id: entry.id, expectedVersion: current?.version ?? null, description: page.description,
      names: [...finalNames.values()], removedNames: current?.names.filter((name) => !finalNames.has(name.key))
        .map((name) => ({ key: name.key, tag_id: entry.id })) ?? [] });
  }
  let applicableGroups = [...groups];
  let dependenciesChanged = true;
  while (dependenciesChanged) {
    dependenciesChanged = false;
    const selectedIds = new Set(applicableGroups.map((group) => group.id));
    const next = applicableGroups.filter((group) => {
      const page = parsed.get(group.id)!;
      return !parseNoteMarkdown(page.description).tags.some((tag) => {
        const owners = incomingNameOwners.get(tag.key);
        if (!owners) return false;
        const currentOwner = nameOwners.get(tag.key);
        if (currentOwner && owners.has(currentOwner)) return false;
        const proposedOwner = proposedOwners.get(tag.key);
        return !proposedOwner || !owners.has(proposedOwner) || !selectedIds.has(proposedOwner);
      });
    });
    if (next.length !== applicableGroups.length) {
      dependenciesChanged = true;
      applicableGroups = next;
    }
  }
  const applicableIds = new Set(applicableGroups.map((group) => group.id));
  const blockedTagPages = groups.filter((group) => !applicableIds.has(group.id)).map((group) => group.id);
  skipped += blockedTagPages.length;
  if (!applicableGroups.length) return { status: "applied" as const, applied: 0, skipped, preservedAliases, blockedTagPages };

  const pageJson = JSON.stringify(applicableGroups.map(({ id, expectedVersion, description }) => ({ id, expectedVersion, description })));
  const nameJson = JSON.stringify(applicableGroups.flatMap((group) => group.names));
  const removedNameJson = JSON.stringify(applicableGroups.flatMap((group) => group.removedNames));
  const indexedPages: IndexedTagPage[] = applicableGroups.map((group) => ({ id: group.id,
    version: (group.expectedVersion ?? 0) + 1, description_md: group.description }));
  const payloadBytes = new TextEncoder().encode(JSON.stringify([pageJson, nameJson, removedNameJson,
    indexedPages.map((page) => [page.id, page.version, page.description_md]), tagPageCandidates(indexedPages)])).byteLength;
  if (payloadBytes > 900_000) return { status: "payload-limit" as const, applied: 0, skipped, preservedAliases };
  const token = crypto.randomUUID();
  try {
    await db.batch([
      db.prepare(`WITH pages(data) AS (VALUES (?)), names(data) AS (VALUES (?)), removed(data) AS (VALUES (?))
          INSERT INTO tag_write_assertions (owner_id, workspace_id, token, ok)
          SELECT ?, ?, ?, CASE WHEN NOT EXISTS (SELECT 1 FROM notes n LEFT JOIN note_tag_index i
              ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id
              WHERE n.owner_id = ? AND n.workspace_id = ? AND (i.note_id IS NULL OR i.indexed_version != n.version))
            AND NOT EXISTS (SELECT 1 FROM tag_pages p LEFT JOIN tag_page_tag_index i
              ON i.source_tag_id = p.id AND i.owner_id = p.owner_id AND i.workspace_id = p.workspace_id
              WHERE p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active'
                AND (i.source_tag_id IS NULL OR i.indexed_version != p.version))
            AND NOT EXISTS (SELECT 1 FROM json_each((SELECT data FROM pages)) expected
              LEFT JOIN tag_pages p ON p.id = json_extract(expected.value, '$.id') AND p.owner_id = ? AND p.workspace_id = ?
              WHERE (json_extract(expected.value, '$.expectedVersion') IS NULL AND p.id IS NOT NULL)
                OR (json_extract(expected.value, '$.expectedVersion') IS NOT NULL AND
                  (p.id IS NULL OR p.version != json_extract(expected.value, '$.expectedVersion') OR p.status != 'active')))
            AND NOT EXISTS (SELECT 1 FROM json_each((SELECT data FROM names)) incoming
              JOIN tag_names existing ON existing.owner_id = ? AND existing.workspace_id = ?
                AND existing.key = json_extract(incoming.value, '$.key')
              WHERE existing.tag_id != json_extract(incoming.value, '$.tag_id'))
            AND NOT EXISTS (SELECT 1 FROM json_each((SELECT data FROM removed)) old_name
              JOIN note_tag_tokens used ON used.owner_id = ? AND used.workspace_id = ?
                AND used.tag_id = json_extract(old_name.value, '$.tag_id')
                AND used.key = json_extract(old_name.value, '$.key'))
            AND NOT EXISTS (SELECT 1 FROM json_each((SELECT data FROM removed)) old_name
              JOIN tag_page_tag_tokens used ON used.owner_id = ? AND used.workspace_id = ?
                AND used.target_tag_id = json_extract(old_name.value, '$.tag_id')
                AND used.key = json_extract(old_name.value, '$.key'))
            THEN 1 ELSE 0 END`)
          .bind(pageJson, nameJson, removedNameJson, scope.owner_id, scope.workspace_id, token,
            scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id,
            scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id,
            scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id),
        db.prepare(`INSERT INTO tag_pages (id, owner_id, workspace_id, description_md)
          SELECT json_extract(value, '$.id'), ?, ?, json_extract(value, '$.description') FROM json_each(?) WHERE 1
          ON CONFLICT(owner_id, workspace_id, id) DO UPDATE SET description_md = excluded.description_md,
            version = tag_pages.version + 1, updated_at = datetime('now') WHERE tag_pages.status = 'active'`)
          .bind(scope.owner_id, scope.workspace_id, pageJson),
        db.prepare(`DELETE FROM tag_names WHERE owner_id = ? AND workspace_id = ?
          AND tag_id IN (SELECT json_extract(value, '$.id') FROM json_each(?))`)
          .bind(scope.owner_id, scope.workspace_id, pageJson),
        db.prepare(`INSERT INTO tag_names (owner_id, workspace_id, key, tag_id, label, is_primary)
          SELECT ?, ?, json_extract(value, '$.key'), json_extract(value, '$.tag_id'), json_extract(value, '$.label'), json_extract(value, '$.primary')
          FROM json_each(?) WHERE 1 ON CONFLICT(owner_id, workspace_id, key) DO UPDATE SET
            tag_id = excluded.tag_id, label = excluded.label, is_primary = excluded.is_primary`)
          .bind(scope.owner_id, scope.workspace_id, nameJson),
      ...tagPageDefinitionStatements(db, scope, indexedPages),
      ...tagPageTagIndexStatementsForPages(db, scope, indexedPages),
      db.prepare("DELETE FROM tag_write_assertions WHERE owner_id = ? AND workspace_id = ? AND token = ?")
        .bind(scope.owner_id, scope.workspace_id, token)
    ]);
    return { status: "applied" as const, applied: applicableGroups.length, skipped, preservedAliases, blockedTagPages };
  } catch {
    return { status: "stale" as const, applied: 0, skipped, preservedAliases };
  }
}

export async function updateTagDescription(db: D1Database, scope: TagScope, tagId: string, version: number, description: unknown) {
  if (typeof description !== "string" || new TextEncoder().encode(description).byteLength > TAG_DESCRIPTION_MAX_BYTES) return "invalid" as const;
  const assertion = crypto.randomUUID();
  try {
    await db.batch([
      db.prepare(`INSERT INTO tag_write_assertions (owner_id, workspace_id, token, ok)
        SELECT ?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM tag_pages p WHERE p.owner_id = ? AND p.workspace_id = ? AND p.id = ? AND p.status = 'active' AND p.version = ?)
          THEN 1 ELSE 0 END`)
        .bind(scope.owner_id, scope.workspace_id, assertion, scope.owner_id, scope.workspace_id, tagId, version),
      db.prepare(`UPDATE tag_pages SET description_md = ?, version = version + 1, updated_at = datetime('now')
        WHERE owner_id = ? AND workspace_id = ? AND id = ? AND status = 'active' AND version = ?`)
        .bind(description, scope.owner_id, scope.workspace_id, tagId, version),
      ...tagPageDefinitionStatements(db, scope, [{ id: tagId, version: version + 1, description_md: description }]),
      ...tagPageTagIndexStatements(db, scope, { id: tagId, version: version + 1, description_md: description }),
      db.prepare("DELETE FROM tag_write_assertions WHERE owner_id = ? AND workspace_id = ? AND token = ?")
        .bind(scope.owner_id, scope.workspace_id, assertion)
    ]);
    return "updated" as const;
  } catch {
    return "stale" as const;
  }
}

async function loadTagWorkspaceSnapshot(db: D1Database, scope: TagScope, includeBodies = false) {
  const columns = includeBodies ? "id, version, path, title, body" : "id, version, path, title, length(CAST(body AS BLOB)) AS bytes";
  const rows = await db.prepare(`SELECT ${columns} FROM notes WHERE owner_id = ? AND workspace_id = ? ORDER BY id LIMIT ?`)
    .bind(scope.owner_id, scope.workspace_id, TAG_SNAPSHOT_MAX_NOTES + 1).all<{ id: string; version: number; bytes?: number; body?: string; path: string; title: string }>();
  const bytes = rows.results.reduce((total, note) => total + (note.bytes ?? new TextEncoder().encode(note.body ?? "").byteLength), 0);
  if (rows.results.length > TAG_SNAPSHOT_MAX_NOTES || bytes > TAG_SNAPSHOT_MAX_BYTES) return { status: "limit" as const };
  const membership = JSON.stringify(rows.results.map(({ id, version }) => [id, version]));
  return { status: "ready" as const, notes: rows.results, membership, bytes };
}

async function tagReferences(db: D1Database, scope: TagScope, tagId: string) {
  return db.prepare(`SELECT n.id, n.version, n.path, n.title, sum(t.occurrences) AS occurrences,
      group_concat(DISTINCT t.label) AS matched_labels
    FROM note_tag_tokens t JOIN notes n ON n.id = t.note_id AND n.owner_id = t.owner_id AND n.workspace_id = t.workspace_id
    JOIN note_tag_index i ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id AND i.indexed_version = n.version
    WHERE t.owner_id = ? AND t.workspace_id = ? AND t.tag_id = ?
    GROUP BY n.id ORDER BY n.path`).bind(scope.owner_id, scope.workspace_id, tagId)
    .all<{ id: string; version: number; path: string; title: string; occurrences: number; matched_labels: string }>();
}

export async function previewTagRename(db: D1Database, scope: TagScope, tagId: string, rawName: unknown) {
  const name = validateTagName(rawName, 80);
  if (!name) return { status: "invalid" as const };
  const [index, page] = await Promise.all([getWorkspaceTagIndexState(db, scope), getTagPage(db, scope, tagId)]);
  if (!page) return { status: "missing" as const };
  if (index.status !== "ready") return { status: index.status };
  const occupied = await db.prepare(`SELECT n.tag_id, n.label, p.status,
      (SELECT primary_name.label FROM tag_names primary_name WHERE primary_name.owner_id = n.owner_id AND primary_name.workspace_id = n.workspace_id
        AND primary_name.tag_id = n.tag_id AND primary_name.is_primary = 1 LIMIT 1) AS primary_name
    FROM tag_names n JOIN tag_pages p ON p.owner_id = n.owner_id AND p.workspace_id = n.workspace_id AND p.id = n.tag_id
    WHERE n.owner_id = ? AND n.workspace_id = ? AND n.key = ? AND p.status = 'active'`)
    .bind(scope.owner_id, scope.workspace_id, name.key).first<{ tag_id: string; label: string; primary_name: string }>();
  if (occupied && occupied.tag_id !== tagId) return { status: "conflict" as const, occupied };
  const refs = await tagReferences(db, scope, tagId);
  return { status: "ready" as const, tag: page.tag, name, references: refs.results,
    useCount: refs.results.length, totalOccurrences: refs.results.reduce((sum, row) => sum + Number(row.occurrences), 0) };
}

const exactTagReferences = `
  (SELECT count(*) FROM (
    SELECT DISTINCT n.id, n.version FROM note_tag_tokens t JOIN notes n
      ON n.id = t.note_id AND n.owner_id = t.owner_id AND n.workspace_id = t.workspace_id
    WHERE t.owner_id = ? AND t.workspace_id = ? AND t.tag_id = ?
  )) = json_array_length((SELECT data FROM tag_refs))
  AND NOT EXISTS (
    SELECT 1 FROM json_each((SELECT data FROM tag_refs)) expected
    LEFT JOIN notes n ON n.id = json_extract(expected.value, '$[0]')
      AND n.version = json_extract(expected.value, '$[1]') AND n.owner_id = ? AND n.workspace_id = ?
    WHERE n.id IS NULL OR NOT EXISTS (SELECT 1 FROM note_tag_tokens t WHERE t.note_id = n.id
      AND t.owner_id = ? AND t.workspace_id = ? AND t.tag_id = ?)
  )`;

export async function commitTagRename(db: D1Database, scope: TagScope, tagId: string,
  version: number, rawName: unknown, expectedReferences: readonly { id: string; version: number }[]) {
  const name = validateTagName(rawName, 80);
  if (!name) return "invalid" as const;
  const current = await getTagPage(db, scope, tagId);
  if (!current) return "missing" as const;
  if (current.index.status !== "ready") return current.index.status;
  const oldPrimary = await db.prepare(`SELECT key, label FROM tag_names WHERE owner_id = ? AND workspace_id = ? AND tag_id = ? AND is_primary = 1`)
    .bind(scope.owner_id, scope.workspace_id, tagId).first<{ key: string; label: string }>();
  if (!oldPrimary) return "missing" as const;
  const refs = JSON.stringify(expectedReferences.map(({ id, version }) => [id, version]));
  const token = crypto.randomUUID();
  const primarySteps: D1PreparedStatement[] = [];
  if (oldPrimary.key !== name.key) {
    primarySteps.push(db.prepare(`UPDATE tag_names SET is_primary = 0 WHERE owner_id = ? AND workspace_id = ? AND tag_id = ? AND is_primary = 1`)
      .bind(scope.owner_id, scope.workspace_id, tagId));
    primarySteps.push(db.prepare(`UPDATE tag_names SET label = ?, is_primary = 1 WHERE owner_id = ? AND workspace_id = ? AND tag_id = ? AND key = ?`)
      .bind(name.label, scope.owner_id, scope.workspace_id, tagId, name.key));
    primarySteps.push(db.prepare(`INSERT INTO tag_names (owner_id, workspace_id, key, tag_id, label, is_primary)
      SELECT ?, ?, ?, ?, ?, 1 WHERE NOT EXISTS (SELECT 1 FROM tag_names WHERE owner_id = ? AND workspace_id = ? AND key = ?)`)
      .bind(scope.owner_id, scope.workspace_id, name.key, tagId, name.label, scope.owner_id, scope.workspace_id, name.key));
  } else {
    primarySteps.push(db.prepare(`UPDATE tag_names SET label = ? WHERE owner_id = ? AND workspace_id = ? AND tag_id = ? AND key = ?`)
      .bind(name.label, scope.owner_id, scope.workspace_id, tagId, name.key));
  }
  try {
    await db.batch([
      db.prepare(`WITH tag_refs(data) AS (VALUES (?))
        INSERT INTO tag_write_assertions (owner_id, workspace_id, token, ok)
        SELECT ?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM tag_pages p WHERE p.owner_id = ? AND p.workspace_id = ? AND p.id = ? AND p.status = 'active' AND p.version = ?)
          AND NOT EXISTS (SELECT 1 FROM notes n LEFT JOIN note_tag_index i ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id
            WHERE n.owner_id = ? AND n.workspace_id = ? AND (i.note_id IS NULL OR i.indexed_version != n.version))
          AND NOT EXISTS (SELECT 1 FROM tag_pages p LEFT JOIN tag_page_tag_index i
            ON i.source_tag_id = p.id AND i.owner_id = p.owner_id AND i.workspace_id = p.workspace_id
            WHERE p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active'
              AND (i.source_tag_id IS NULL OR i.indexed_version != p.version))
          AND NOT EXISTS (SELECT 1 FROM tag_names other JOIN tag_pages p ON p.owner_id = other.owner_id AND p.workspace_id = other.workspace_id AND p.id = other.tag_id
            WHERE other.owner_id = ? AND other.workspace_id = ? AND other.key = ? AND other.tag_id != ? AND p.status = 'active')
          AND ${exactTagReferences} THEN 1 ELSE 0 END`)
        .bind(refs, scope.owner_id, scope.workspace_id, token, scope.owner_id, scope.workspace_id, tagId, version,
          scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id, name.key, tagId,
          scope.owner_id, scope.workspace_id, tagId,
          scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id, tagId),
      ...primarySteps,
      db.prepare(`UPDATE tag_pages SET version = version + 1, updated_at = datetime('now') WHERE owner_id = ? AND workspace_id = ? AND id = ? AND version = ? AND status = 'active'`)
        .bind(scope.owner_id, scope.workspace_id, tagId, version),
      bumpTagPageTagIndexVersion(db, scope, tagId, version),
      db.prepare("DELETE FROM tag_write_assertions WHERE owner_id = ? AND workspace_id = ? AND token = ?")
        .bind(scope.owner_id, scope.workspace_id, token)
    ]);
    return "renamed" as const;
  } catch {
    return "stale" as const;
  }
}

export async function addTagAlias(db: D1Database, scope: TagScope, tagId: string, version: number, rawName: unknown) {
  const name = validateTagName(rawName, 80);
  if (!name) return { status: "invalid" as const };
  const [page, index, occupied] = await Promise.all([
    getTagPage(db, scope, tagId), getWorkspaceTagIndexState(db, scope),
    db.prepare(`SELECT n.tag_id, n.label, n.is_primary, p.status,
        (SELECT primary_name.label FROM tag_names primary_name WHERE primary_name.owner_id = n.owner_id AND primary_name.workspace_id = n.workspace_id
          AND primary_name.tag_id = n.tag_id AND primary_name.is_primary = 1 LIMIT 1) AS primary_name
      FROM tag_names n JOIN tag_pages p ON p.owner_id = n.owner_id AND p.workspace_id = n.workspace_id AND p.id = n.tag_id
      WHERE n.owner_id = ? AND n.workspace_id = ? AND n.key = ? AND p.status = 'active'`)
      .bind(scope.owner_id, scope.workspace_id, name.key).first<{ tag_id: string; label: string; is_primary: number; primary_name: string }>()
  ]);
  if (!page) return { status: "missing" as const };
  if (index.status !== "ready") return { status: index.status };
  if (occupied && occupied.tag_id !== tagId) return { status: "conflict" as const, occupied };
  const ownNames = 1 + page.tag.aliases.length;
  if (!occupied && ownNames >= 65) return { status: "limit" as const };
  const token = crypto.randomUUID();
  try {
    await db.batch([
      db.prepare(`INSERT INTO tag_write_assertions (owner_id, workspace_id, token, ok)
        SELECT ?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM tag_pages WHERE owner_id = ? AND workspace_id = ? AND id = ? AND status = 'active' AND version = ?)
          AND NOT EXISTS (SELECT 1 FROM notes n LEFT JOIN note_tag_index i ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id
            WHERE n.owner_id = ? AND n.workspace_id = ? AND (i.note_id IS NULL OR i.indexed_version != n.version))
          AND NOT EXISTS (SELECT 1 FROM tag_pages p LEFT JOIN tag_page_tag_index i
            ON i.source_tag_id = p.id AND i.owner_id = p.owner_id AND i.workspace_id = p.workspace_id
            WHERE p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active'
              AND (i.source_tag_id IS NULL OR i.indexed_version != p.version))
          AND NOT EXISTS (SELECT 1 FROM tag_names n JOIN tag_pages p ON p.owner_id = n.owner_id AND p.workspace_id = n.workspace_id AND p.id = n.tag_id
            WHERE n.owner_id = ? AND n.workspace_id = ? AND n.key = ? AND n.tag_id != ? AND p.status = 'active') THEN 1 ELSE 0 END`)
        .bind(scope.owner_id, scope.workspace_id, token, scope.owner_id, scope.workspace_id, tagId, version,
          scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id, name.key, tagId),
      occupied
        ? db.prepare("UPDATE tag_names SET label = ? WHERE owner_id = ? AND workspace_id = ? AND tag_id = ? AND key = ?")
          .bind(name.label, scope.owner_id, scope.workspace_id, tagId, name.key)
        : db.prepare("INSERT INTO tag_names (owner_id, workspace_id, key, tag_id, label, is_primary) VALUES (?, ?, ?, ?, ?, 0)")
          .bind(scope.owner_id, scope.workspace_id, name.key, tagId, name.label),
      db.prepare("UPDATE tag_pages SET version = version + 1, updated_at = datetime('now') WHERE owner_id = ? AND workspace_id = ? AND id = ? AND version = ?")
        .bind(scope.owner_id, scope.workspace_id, tagId, version),
      bumpTagPageTagIndexVersion(db, scope, tagId, version),
      db.prepare("DELETE FROM tag_write_assertions WHERE owner_id = ? AND workspace_id = ? AND token = ?")
        .bind(scope.owner_id, scope.workspace_id, token)
    ]);
    return { status: "updated" as const };
  } catch {
    return { status: "stale" as const };
  }
}

export async function previewTagNameRemoval(db: D1Database, scope: TagScope, tagId: string, rawName: unknown) {
  const name = validateTagName(rawName);
  if (!name) return { status: "invalid" as const };
  const [index, page, existing] = await Promise.all([
    getWorkspaceTagIndexState(db, scope), getTagPage(db, scope, tagId),
    db.prepare("SELECT label, is_primary FROM tag_names WHERE owner_id = ? AND workspace_id = ? AND tag_id = ? AND key = ?")
      .bind(scope.owner_id, scope.workspace_id, tagId, name.key).first<{ label: string; is_primary: number }>()
  ]);
  if (!page || !existing) return { status: "missing" as const };
  if (existing.is_primary) return { status: "primary" as const };
  if (index.status !== "ready") return { status: index.status };
  const references = await db.prepare(`SELECT n.id, n.version, n.path, n.title, sum(t.occurrences) AS occurrences
    FROM note_tag_tokens t JOIN notes n ON n.id = t.note_id AND n.owner_id = t.owner_id AND n.workspace_id = t.workspace_id
    JOIN note_tag_index i ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id AND i.indexed_version = n.version
    WHERE t.owner_id = ? AND t.workspace_id = ? AND t.tag_id = ? AND t.key = ? GROUP BY n.id ORDER BY n.path`)
    .bind(scope.owner_id, scope.workspace_id, tagId, name.key).all<{ id: string; version: number; path: string; title: string; occurrences: number }>();
  const tagPageReferences = await tagPageTagReferences(db, scope, tagId, name.key);
  return { status: "ready" as const, tag: page.tag, name: existing.label, references: references.results,
    tagPageReferences: tagPageReferences.results };
}

async function tagPageTagReferences(db: D1Database, scope: TagScope, targetTagId: string, key?: string) {
  return db.prepare(`SELECT source.id, source.version,
      (SELECT n.label FROM tag_names n WHERE n.owner_id = source.owner_id AND n.workspace_id = source.workspace_id
        AND n.tag_id = source.id AND n.is_primary = 1 LIMIT 1) AS name,
      group_concat(DISTINCT t.label) AS matched_labels, sum(t.occurrences) AS occurrences
    FROM tag_page_tag_tokens t JOIN tag_pages source ON source.owner_id = t.owner_id AND source.workspace_id = t.workspace_id
      AND source.id = t.source_tag_id AND source.status = 'active'
    WHERE t.owner_id = ? AND t.workspace_id = ? AND t.target_tag_id = ? ${key ? "AND t.key = ?" : ""}
    GROUP BY source.id ORDER BY lower(name), source.id`)
    .bind(scope.owner_id, scope.workspace_id, targetTagId, ...(key ? [key] : []))
    .all<{ id: string; version: number; name: string; matched_labels: string; occurrences: number }>();
}

export async function commitTagNameRemoval(db: D1Database, scope: TagScope, tagId: string, version: number, rawName: unknown) {
  const name = validateTagName(rawName);
  if (!name) return "invalid" as const;
  const token = crypto.randomUUID();
  try {
    await db.batch([
      db.prepare(`INSERT INTO tag_write_assertions (owner_id, workspace_id, token, ok)
        SELECT ?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM tag_pages p JOIN tag_names n ON n.owner_id = p.owner_id AND n.workspace_id = p.workspace_id AND n.tag_id = p.id
            WHERE p.owner_id = ? AND p.workspace_id = ? AND p.id = ? AND p.status = 'active' AND p.version = ? AND n.key = ? AND n.is_primary = 0)
          AND NOT EXISTS (SELECT 1 FROM tag_pages p LEFT JOIN tag_page_tag_index i
            ON i.source_tag_id = p.id AND i.owner_id = p.owner_id AND i.workspace_id = p.workspace_id
            WHERE p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active'
              AND (i.source_tag_id IS NULL OR i.indexed_version != p.version))
          AND NOT EXISTS (SELECT 1 FROM note_tag_tokens t JOIN notes n ON n.id = t.note_id AND n.owner_id = t.owner_id AND n.workspace_id = t.workspace_id
            JOIN note_tag_index i ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id AND i.indexed_version = n.version
            WHERE t.owner_id = ? AND t.workspace_id = ? AND t.tag_id = ? AND t.key = ?)
          AND NOT EXISTS (SELECT 1 FROM tag_page_tag_tokens t WHERE t.owner_id = ? AND t.workspace_id = ? AND t.target_tag_id = ? AND t.key = ?)
          AND NOT EXISTS (SELECT 1 FROM notes n LEFT JOIN note_tag_index i ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id
            WHERE n.owner_id = ? AND n.workspace_id = ? AND (i.note_id IS NULL OR i.indexed_version != n.version))
          AND NOT EXISTS (SELECT 1 FROM tag_pages p LEFT JOIN tag_page_tag_index i
            ON i.source_tag_id = p.id AND i.owner_id = p.owner_id AND i.workspace_id = p.workspace_id
            WHERE p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active'
              AND (i.source_tag_id IS NULL OR i.indexed_version != p.version)) THEN 1 ELSE 0 END`)
        .bind(scope.owner_id, scope.workspace_id, token, scope.owner_id, scope.workspace_id, tagId, version, name.key,
          scope.owner_id, scope.workspace_id,
          scope.owner_id, scope.workspace_id, tagId, name.key,
          scope.owner_id, scope.workspace_id, tagId, name.key, scope.owner_id, scope.workspace_id,
          scope.owner_id, scope.workspace_id),
      db.prepare("DELETE FROM tag_names WHERE owner_id = ? AND workspace_id = ? AND tag_id = ? AND key = ? AND is_primary = 0")
        .bind(scope.owner_id, scope.workspace_id, tagId, name.key),
      db.prepare("UPDATE tag_pages SET version = version + 1, updated_at = datetime('now') WHERE owner_id = ? AND workspace_id = ? AND id = ? AND version = ?")
        .bind(scope.owner_id, scope.workspace_id, tagId, version),
      bumpTagPageTagIndexVersion(db, scope, tagId, version),
      db.prepare("DELETE FROM tag_write_assertions WHERE owner_id = ? AND workspace_id = ? AND token = ?")
        .bind(scope.owner_id, scope.workspace_id, token)
    ]);
    return "removed" as const;
  } catch {
    return "stale" as const;
  }
}

export async function previewTagDelete(db: D1Database, scope: TagScope, tagId: string) {
  const [index, page] = await Promise.all([getWorkspaceTagIndexState(db, scope), getTagPage(db, scope, tagId)]);
  if (!page) return { status: "missing" as const };
  if (index.status !== "ready") return { status: index.status };
  const references = await tagReferences(db, scope, tagId);
  const tagPageReferences = await tagPageTagReferences(db, scope, tagId);
  return { status: "ready" as const, tag: page.tag, references: references.results,
    tagPageReferences: tagPageReferences.results, useCount: references.results.length,
    totalOccurrences: references.results.reduce((sum, row) => sum + Number(row.occurrences), 0) };
}

export async function commitTagDelete(db: D1Database, scope: TagScope, tagId: string, version: number) {
  const token = crypto.randomUUID();
  try {
    await db.batch([
      db.prepare(`INSERT INTO tag_write_assertions (owner_id, workspace_id, token, ok)
        SELECT ?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM tag_pages WHERE owner_id = ? AND workspace_id = ? AND id = ? AND status = 'active' AND version = ?)
          AND NOT EXISTS (SELECT 1 FROM note_tag_tokens t JOIN notes n ON n.id = t.note_id AND n.owner_id = t.owner_id AND n.workspace_id = t.workspace_id
            JOIN note_tag_index i ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id AND i.indexed_version = n.version
            WHERE t.owner_id = ? AND t.workspace_id = ? AND t.tag_id = ?)
          AND NOT EXISTS (SELECT 1 FROM tag_page_tag_tokens t WHERE t.owner_id = ? AND t.workspace_id = ? AND t.target_tag_id = ?)
          AND NOT EXISTS (SELECT 1 FROM notes n LEFT JOIN note_tag_index i ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id
            WHERE n.owner_id = ? AND n.workspace_id = ? AND (i.note_id IS NULL OR i.indexed_version != n.version))
          AND NOT EXISTS (SELECT 1 FROM tag_pages p LEFT JOIN tag_page_tag_index i
            ON i.source_tag_id = p.id AND i.owner_id = p.owner_id AND i.workspace_id = p.workspace_id
            WHERE p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active'
              AND (i.source_tag_id IS NULL OR i.indexed_version != p.version)) THEN 1 ELSE 0 END`)
        .bind(scope.owner_id, scope.workspace_id, token, scope.owner_id, scope.workspace_id, tagId, version,
          scope.owner_id, scope.workspace_id, tagId,
          scope.owner_id, scope.workspace_id, tagId, scope.owner_id, scope.workspace_id,
          scope.owner_id, scope.workspace_id),
      db.prepare("DELETE FROM tag_names WHERE owner_id = ? AND workspace_id = ? AND tag_id = ?")
        .bind(scope.owner_id, scope.workspace_id, tagId),
      db.prepare("UPDATE tag_pages SET status = 'deleted', version = version + 1, updated_at = datetime('now') WHERE owner_id = ? AND workspace_id = ? AND id = ? AND version = ? AND status = 'active'")
        .bind(scope.owner_id, scope.workspace_id, tagId, version),
      db.prepare("DELETE FROM tag_write_assertions WHERE owner_id = ? AND workspace_id = ? AND token = ?")
        .bind(scope.owner_id, scope.workspace_id, token)
    ]);
    return "deleted" as const;
  } catch {
    return "stale" as const;
  }
}

export async function previewTagMerge(db: D1Database, scope: TagScope, sourceId: string, targetId: string, appendSourceDescription = false) {
  if (!targetId || sourceId === targetId) return { status: "invalid" as const };
  const [index, source, target] = await Promise.all([
    getWorkspaceTagIndexState(db, scope), getTagPage(db, scope, sourceId), getTagPage(db, scope, targetId)
  ]);
  if (!source || !target) return { status: "missing" as const };
  if (index.status !== "ready") return { status: index.status };
  const [sourceNames, targetNames, sourceReferences, targetReferences, sourceTagPageReferences, targetTagPageReferences] = await Promise.all([
    db.prepare("SELECT key, label, is_primary FROM tag_names WHERE owner_id = ? AND workspace_id = ? AND tag_id = ? ORDER BY is_primary DESC, key")
      .bind(scope.owner_id, scope.workspace_id, sourceId).all<TagName>(),
    db.prepare("SELECT key, label, is_primary FROM tag_names WHERE owner_id = ? AND workspace_id = ? AND tag_id = ? ORDER BY is_primary DESC, key")
      .bind(scope.owner_id, scope.workspace_id, targetId).all<TagName>(),
    tagReferences(db, scope, sourceId), tagReferences(db, scope, targetId),
    tagPageTagReferences(db, scope, sourceId), tagPageTagReferences(db, scope, targetId)
  ]);
  const aliasCount = sourceNames.results.length + targetNames.results.length;
  if (aliasCount > 65) return { status: "alias-limit" as const, aliasCount };
  return { status: "ready" as const, source: source.tag, target: target.tag, sourceNames: sourceNames.results,
    targetNames: targetNames.results, sourceReferences: sourceReferences.results, targetReferences: targetReferences.results,
    sourceTagPageReferences: sourceTagPageReferences.results, targetTagPageReferences: targetTagPageReferences.results,
    resultingUseCount: new Set([...sourceReferences.results, ...targetReferences.results].map((note) => note.id)).size,
    appendSourceDescription, description: appendSourceDescription
      ? [target.tag.description_md, source.tag.description_md].filter(Boolean).join("\n\n") : target.tag.description_md };
}

export async function commitTagMerge(db: D1Database, scope: TagScope, sourceId: string, targetId: string,
  sourceVersion: number, targetVersion: number, appendSourceDescription: boolean,
  expectedSourceReferences: readonly { id: string; version: number }[], expectedTargetReferences: readonly { id: string; version: number }[]) {
  if (sourceId === targetId) return "invalid" as const;
  const [source, target] = await Promise.all([getTagPage(db, scope, sourceId), getTagPage(db, scope, targetId)]);
  if (!source || !target) return "missing" as const;
  if (source.index.status !== "ready" || target.index.status !== "ready") return "stale" as const;
  const combinedDescription = appendSourceDescription
    ? [target.tag.description_md, source.tag.description_md].filter(Boolean).join("\n\n") : target.tag.description_md;
  if (new TextEncoder().encode(combinedDescription).byteLength > TAG_DESCRIPTION_MAX_BYTES) return "limit" as const;
  const nameCount = await db.prepare(`SELECT count(*) AS count FROM tag_names WHERE owner_id = ? AND workspace_id = ? AND tag_id IN (?, ?)`)
    .bind(scope.owner_id, scope.workspace_id, sourceId, targetId).first<{ count: number }>();
  if (Number(nameCount?.count ?? 0) > 65) return "limit" as const;
  const sourceRefs = JSON.stringify(expectedSourceReferences.map(({ id, version }) => [id, version]));
  const targetRefs = JSON.stringify(expectedTargetReferences.map(({ id, version }) => [id, version]));
  const token = crypto.randomUUID();
  const referenceAssert = (cte: string) => `
    (SELECT count(*) FROM (SELECT DISTINCT n.id, n.version FROM note_tag_tokens t JOIN notes n
      ON n.id = t.note_id AND n.owner_id = t.owner_id AND n.workspace_id = t.workspace_id
      WHERE t.owner_id = ? AND t.workspace_id = ? AND t.tag_id = ?)) = json_array_length((SELECT data FROM ${cte}))
    AND NOT EXISTS (SELECT 1 FROM json_each((SELECT data FROM ${cte})) expected
      LEFT JOIN notes n ON n.id = json_extract(expected.value, '$[0]') AND n.version = json_extract(expected.value, '$[1]')
        AND n.owner_id = ? AND n.workspace_id = ? WHERE n.id IS NULL
        OR NOT EXISTS (SELECT 1 FROM note_tag_tokens t WHERE t.note_id = n.id AND t.owner_id = ? AND t.workspace_id = ? AND t.tag_id = ?))`;
  const assertSql = `WITH source_refs(data) AS (VALUES (?)), target_refs(data) AS (VALUES (?))
    INSERT INTO tag_write_assertions (owner_id, workspace_id, token, ok)
    SELECT ?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM tag_pages WHERE owner_id = ? AND workspace_id = ? AND id = ? AND status = 'active' AND version = ?)
      AND EXISTS (SELECT 1 FROM tag_pages WHERE owner_id = ? AND workspace_id = ? AND id = ? AND status = 'active' AND version = ?)
      AND NOT EXISTS (SELECT 1 FROM notes n LEFT JOIN note_tag_index i ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id
        WHERE n.owner_id = ? AND n.workspace_id = ? AND (i.note_id IS NULL OR i.indexed_version != n.version))
      AND NOT EXISTS (SELECT 1 FROM tag_pages p LEFT JOIN tag_page_tag_index i
        ON i.source_tag_id = p.id AND i.owner_id = p.owner_id AND i.workspace_id = p.workspace_id
        WHERE p.owner_id = ? AND p.workspace_id = ? AND p.status = 'active'
          AND (i.source_tag_id IS NULL OR i.indexed_version != p.version))
      AND ${referenceAssert("source_refs")} AND ${referenceAssert("target_refs")} THEN 1 ELSE 0 END`;
  try {
    await db.batch([
      db.prepare(assertSql).bind(sourceRefs, targetRefs, scope.owner_id, scope.workspace_id, token,
        scope.owner_id, scope.workspace_id, sourceId, sourceVersion, scope.owner_id, scope.workspace_id, targetId, targetVersion,
        scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id,
        scope.owner_id, scope.workspace_id, sourceId, scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id, sourceId,
        scope.owner_id, scope.workspace_id, targetId, scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id, targetId),
      db.prepare(`UPDATE tag_names SET tag_id = ?, is_primary = 0 WHERE owner_id = ? AND workspace_id = ? AND tag_id = ?`)
        .bind(targetId, scope.owner_id, scope.workspace_id, sourceId),
      db.prepare(`UPDATE note_tag_tokens SET tag_id = ? WHERE owner_id = ? AND workspace_id = ? AND tag_id = ?`)
        .bind(targetId, scope.owner_id, scope.workspace_id, sourceId),
      db.prepare(`UPDATE tag_page_tag_tokens SET target_tag_id = ? WHERE owner_id = ? AND workspace_id = ? AND target_tag_id = ?`)
        .bind(targetId, scope.owner_id, scope.workspace_id, sourceId),
      db.prepare(`UPDATE tag_pages SET description_md = ?, version = version + 1, updated_at = datetime('now')
        WHERE owner_id = ? AND workspace_id = ? AND id = ? AND status = 'active' AND version = ?`)
        .bind(combinedDescription, scope.owner_id, scope.workspace_id, targetId, targetVersion),
      ...tagPageDefinitionStatements(db, scope, [{ id: targetId, version: targetVersion + 1, description_md: combinedDescription }]),
      ...tagPageTagIndexStatements(db, scope, { id: targetId, version: targetVersion + 1, description_md: combinedDescription }),
      db.prepare(`UPDATE tag_pages SET status = 'merged', merged_into = ?, version = version + 1, updated_at = datetime('now')
        WHERE owner_id = ? AND workspace_id = ? AND id = ? AND status = 'active' AND version = ?`)
        .bind(targetId, scope.owner_id, scope.workspace_id, sourceId, sourceVersion),
      db.prepare("DELETE FROM tag_write_assertions WHERE owner_id = ? AND workspace_id = ? AND token = ?")
        .bind(scope.owner_id, scope.workspace_id, token)
    ]);
    return "merged" as const;
  } catch {
    return "stale" as const;
  }
}

async function tagSnapshotFingerprint(notes: readonly IndexedNote[]) {
  const serialized = JSON.stringify(notes.map(({ id, version, body }) => [id, version, body]));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function previewTagRewrite(db: D1Database, scope: TagScope, tagId: string, rawAlias: unknown) {
  const alias = validateTagName(rawAlias);
  if (!alias) return { status: "invalid" as const };
  const [index, page, aliasRow, primaryRow, snapshot] = await Promise.all([
    getTagIndexState(db, scope), getTagPage(db, scope, tagId),
    db.prepare("SELECT label, is_primary FROM tag_names WHERE owner_id = ? AND workspace_id = ? AND tag_id = ? AND key = ?")
      .bind(scope.owner_id, scope.workspace_id, tagId, alias.key).first<{ label: string; is_primary: number }>(),
    db.prepare("SELECT key, label FROM tag_names WHERE owner_id = ? AND workspace_id = ? AND tag_id = ? AND is_primary = 1")
      .bind(scope.owner_id, scope.workspace_id, tagId).first<{ key: string; label: string }>(),
    loadTagWorkspaceSnapshot(db, scope, true)
  ]);
  if (!page || !aliasRow || !primaryRow) return { status: "missing" as const };
  if (aliasRow.is_primary) return { status: "primary" as const };
  if (index.status !== "ready") return { status: index.status };
  if (snapshot.status !== "ready") return snapshot;
  const snapshotNotes: TagSnapshotNote[] = snapshot.notes.map((note) => ({ ...note, body: note.body ?? "" }));
  const changes: Array<{ id: string; path: string; title: string; version: number; occurrences: number; labels: string[]; before: string; after: string; diffs: Array<{ before: string; after: string }> }> = [];
  const unsafe: Array<{ id: string; path: string; title: string; occurrences: number; labels: string[] }> = [];
  for (const note of snapshotNotes) {
    const occurrences = parseNoteTagOccurrences(note.body).filter((item) => item.counted && item.key === alias.key);
    if (!occurrences.length) continue;
    const labels = [...new Set(occurrences.map((item) => item.label))];
    if (occurrences.some((item) => !item.safeToRewrite)) {
      unsafe.push({ id: note.id, path: note.path, title: note.title, occurrences: occurrences.length, labels });
      continue;
    }
    let after = note.body;
    for (const occurrence of [...occurrences].sort((a, b) => b.start - a.start)) {
      after = `${after.slice(0, occurrence.start)}#${primaryRow.label}${after.slice(occurrence.end)}`;
    }
    const expectedTags = parseNoteTagOccurrences(note.body).filter((item) => item.counted)
      .map((item) => item.key === alias.key ? { key: primaryRow.key, label: primaryRow.label } : { key: item.key, label: item.label });
    const actualTags = parseNoteTagOccurrences(after).filter((item) => item.counted).map(({ key, label }) => ({ key, label }));
    const oldLinks = parseNoteMarkdown(note.body).links.map(({ target, label }) => [target, label]);
    const newLinks = parseNoteMarkdown(after).links.map(({ target, label }) => [target, label]);
    if (JSON.stringify(expectedTags) !== JSON.stringify(actualTags) || JSON.stringify(oldLinks) !== JSON.stringify(newLinks)) {
      unsafe.push({ id: note.id, path: note.path, title: note.title, occurrences: occurrences.length, labels });
      continue;
    }
    const diffs: Array<{ before: string; after: string }> = [];
    for (const occurrence of occurrences.slice(0, 3)) {
      const lineStart = Math.max(note.body.lastIndexOf("\n", occurrence.start - 1), note.body.lastIndexOf("\r", occurrence.start - 1)) + 1;
      const lineEnd = [note.body.indexOf("\n", occurrence.end), note.body.indexOf("\r", occurrence.end)].filter((value) => value >= 0).sort((a, b) => a - b)[0] ?? note.body.length;
      const beforeLine = note.body.slice(lineStart, lineEnd);
      const afterLine = beforeLine.replace(new RegExp(`#${escapeRegExp(occurrence.label)}`, "u"), `#${primaryRow.label}`);
      diffs.push({ before: beforeLine, after: afterLine });
    }
    changes.push({ id: note.id, path: note.path, title: note.title, version: note.version,
      occurrences: occurrences.length, labels, before: note.body, after, diffs });
  }
  if (unsafe.length) return { status: "unsafe" as const, tag: page.tag, alias: aliasRow.label, primary: primaryRow.label, unsafe };
  if (changes.length > TAG_REWRITE_MAX_NOTES) return { status: "rewrite-limit" as const, count: changes.length };
  const fingerprint = await tagSnapshotFingerprint(snapshotNotes);
  const payloadBytes = changes.reduce((total, change) => total + new TextEncoder().encode(change.before).byteLength
    + new TextEncoder().encode(change.after).byteLength, 0);
  if (payloadBytes > 2 * 1024 * 1024) return { status: "payload-limit" as const, count: changes.length };
  return { status: "ready" as const, tag: page.tag, alias: aliasRow.label, primary: primaryRow.label,
    useCount: changes.length, totalOccurrences: changes.reduce((sum, change) => sum + change.occurrences, 0),
    fingerprint, changes };
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function commitTagRewrite(db: D1Database, scope: TagScope, tagId: string, version: number,
  rawAlias: unknown, expectedFingerprint: string) {
  const alias = validateTagName(rawAlias);
  if (!alias || !/^[a-f0-9]{64}$/.test(expectedFingerprint)) return { status: "invalid" as const };
  const preview = await previewTagRewrite(db, scope, tagId, alias.label);
  if (preview.status !== "ready") return preview.status === "pending" || preview.status === "failed" || preview.status === "limit"
    || preview.status === "rewrite-limit" || preview.status === "payload-limit" || preview.status === "unsafe"
    ? { status: preview.status } as const : { status: "stale" as const };
  if (preview.tag.version !== version || preview.fingerprint !== expectedFingerprint) return { status: "stale" as const };
  if (!preview.changes.length) return { status: "empty" as const, notes: [] as IndexedNote[] };
  const snapshot = await loadTagWorkspaceSnapshot(db, scope, true);
  if (snapshot.status !== "ready") return { status: "stale" as const };
  const snapshotNotes: TagSnapshotNote[] = snapshot.notes.map((note) => ({ ...note, body: note.body ?? "" }));
  if (await tagSnapshotFingerprint(snapshotNotes) !== expectedFingerprint) return { status: "stale" as const };
  const token = crypto.randomUUID();
  const assertion = db.prepare(`WITH snapshot(data) AS (VALUES (?))
    INSERT INTO tag_write_assertions (owner_id, workspace_id, token, ok)
    SELECT ?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM tag_pages WHERE owner_id = ? AND workspace_id = ? AND id = ? AND status = 'active' AND version = ?)
      AND EXISTS (SELECT 1 FROM tag_names alias JOIN tag_names primary_name ON primary_name.owner_id = alias.owner_id AND primary_name.workspace_id = alias.workspace_id AND primary_name.tag_id = alias.tag_id AND primary_name.is_primary = 1
        WHERE alias.owner_id = ? AND alias.workspace_id = ? AND alias.tag_id = ? AND alias.key = ? AND alias.is_primary = 0)
      AND NOT EXISTS (SELECT 1 FROM notes n LEFT JOIN note_tag_index i ON i.note_id = n.id AND i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id
        WHERE n.owner_id = ? AND n.workspace_id = ? AND (i.note_id IS NULL OR i.indexed_version != n.version))
      AND (SELECT count(*) FROM notes WHERE owner_id = ? AND workspace_id = ?) = json_array_length((SELECT data FROM snapshot))
      AND NOT EXISTS (SELECT 1 FROM json_each((SELECT data FROM snapshot)) expected
        LEFT JOIN notes n ON n.id = json_extract(expected.value, '$[0]') AND n.version = json_extract(expected.value, '$[1]')
          AND n.owner_id = ? AND n.workspace_id = ? WHERE n.id IS NULL)
      THEN 1 ELSE 0 END`)
    .bind(JSON.stringify(snapshotNotes.map(({ id, version }) => [id, version])), scope.owner_id, scope.workspace_id, token, scope.owner_id, scope.workspace_id, tagId, version,
      scope.owner_id, scope.workspace_id, tagId, alias.key, scope.owner_id, scope.workspace_id,
      scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id);
  const statements: D1PreparedStatement[] = [assertion, ...tagDefinitionStatements(db, scope, preview.changes.map((change) => ({
    id: change.id, version: change.version + 1, body: change.after
  })))];
  for (const change of preview.changes) {
    const updated = { id: change.id, version: change.version + 1, body: change.after };
    statements.push(db.prepare(`UPDATE notes SET body = ?, version = version + 1, embedding_status = 'pending', updated_at = datetime('now')
      WHERE id = ? AND owner_id = ? AND workspace_id = ? AND version = ? AND body = ?`)
      .bind(change.after, change.id, scope.owner_id, scope.workspace_id, change.version, change.before));
    statements.push(...noteTagIndexStatements(db, scope, updated));
  }
  statements.push(
    db.prepare("UPDATE tag_index_state SET status = 'ready', cursor_note_id = '', updated_at = datetime('now') WHERE owner_id = ? AND workspace_id = ?")
      .bind(scope.owner_id, scope.workspace_id),
    db.prepare("DELETE FROM tag_write_assertions WHERE owner_id = ? AND workspace_id = ? AND token = ?")
      .bind(scope.owner_id, scope.workspace_id, token)
  );
  try {
    await db.batch(statements);
    for (const change of preview.changes) {
      await indexNoteHashtags(db, scope, { id: change.id, version: change.version + 1, title: change.title, body: change.after })
        .catch((cause) => console.error("Failed to update rewritten note hashtag index", change.id, cause));
    }
    return { status: "rewritten" as const, notes: preview.changes.map(({ id, version, after }) => ({ id, version: version + 1, body: after })) };
  } catch {
    return { status: "stale" as const };
  }
}
