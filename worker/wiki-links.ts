import { buildNoteIndex, normalizeWikiTarget, parseNoteMarkdown } from "../shared/note-markdown";
import { noteTitle } from "./domain";
import { matchNoteReference } from "./note-tools";

export const WIKI_SNAPSHOT_MAX_NOTES = 500;
export const WIKI_SNAPSHOT_MAX_BYTES = 1024 * 1024;
const SNAPSHOT_PAGE_SIZE = 32;
const MAX_AFFECTED_LINKS = 50;
export const WIKI_SNAPSHOT_ERRORS = {
  limit: "工作區筆記超出 Wiki 連結檢查上限（500 篇或正文合計 1 MiB）。",
  changed: "工作區筆記在 Wiki 連結檢查期間已變更，請重新載入後再試。",
  unavailable: "無法完整讀取工作區筆記以檢查 Wiki 連結，請稍後再試。"
};
export const WIKI_RENAME_LINK_ERROR = "改名會讓既有 Wiki 連結失效、產生歧義或指向其他筆記；請先處理受影響的連結。";
export const WIKI_ALIAS_LINK_ERROR = "這次筆記變更會讓既有 Wiki 連結失效、產生歧義或指向其他筆記；請保留舊別名，或先處理受影響的連結。";
export const WIKI_DELETE_LINK_ERROR = "刪除會讓既有 Wiki 連結改為指向其他筆記；請先處理受影響的連結。";

type NoteVersion = { id: string; version: number };
type WikiNote = NoteVersion & { path: string; title: string; body: string };
type Scope = { owner_id: string; workspace_id: string };
type WorkspaceSnapshot = Scope & { notes: WikiNote[]; membership: string; bodyBytes: number };
type LinkImpact = { id: string; path: string; title: string; target: string; status: "invalid" | "missing" | "ambiguous" | "redirected" };
type NameConflict = { alias: string; path: string; reason: "self_title" | "other_title" | "other_alias" };

function membership(notes: readonly NoteVersion[]) {
  return JSON.stringify(notes.map(({ id, version }) => [id, version]));
}

const exactMembership = `
  (SELECT count(*) FROM (SELECT 1 FROM notes WHERE owner_id = ? AND workspace_id = ? LIMIT ${WIKI_SNAPSHOT_MAX_NOTES + 1}))
    = json_array_length((SELECT data FROM membership))
  AND NOT EXISTS (
    SELECT 1 FROM json_each((SELECT data FROM membership)) AS expected
    LEFT JOIN notes AS live ON live.id = json_extract(expected.value, '$[0]')
      AND live.version = json_extract(expected.value, '$[1]') AND live.owner_id = ? AND live.workspace_id = ?
    WHERE live.id IS NULL
  )`;

export async function loadWikiSnapshot(db: D1Database, scope: Scope): Promise<
  { status: "ready"; snapshot: WorkspaceSnapshot } | { status: "limit" | "changed" | "unavailable" }
> {
  const { owner_id, workspace_id } = scope;
  try {
    const members = await db.prepare(`SELECT id, version, length(CAST(body AS BLOB)) AS bytes FROM notes
      WHERE owner_id = ? AND workspace_id = ? ORDER BY path LIMIT ?`)
      .bind(owner_id, workspace_id, WIKI_SNAPSHOT_MAX_NOTES + 1).all<NoteVersion & { bytes: number }>();
    if (!members.success) return { status: "unavailable" };
    const bodyBytes = members.results.reduce((total, note) => total + note.bytes, 0);
    if (members.results.length > WIKI_SNAPSHOT_MAX_NOTES || bodyBytes > WIKI_SNAPSHOT_MAX_BYTES) return { status: "limit" };

    const pages: D1PreparedStatement[] = [];
    const pageSizes: number[] = [];
    for (let offset = 0; offset < members.results.length; offset += SNAPSHOT_PAGE_SIZE) {
      const page = members.results.slice(offset, offset + SNAPSHOT_PAGE_SIZE);
      pageSizes.push(page.length);
      pages.push(db.prepare(`SELECT n.id, n.version, n.path, n.title, n.body FROM json_each(?) AS expected
        CROSS JOIN notes AS n ON n.id = json_extract(expected.value, '$[0]') AND n.version = json_extract(expected.value, '$[1]')
        WHERE n.owner_id = ? AND n.workspace_id = ? ORDER BY CAST(expected.key AS INTEGER)`)
        .bind(membership(page), owner_id, workspace_id));
    }
    const results = pages.length ? await db.batch<WikiNote>(pages) : [];
    if (results.length !== pages.length || results.some((page) => !page.success)) return { status: "unavailable" };
    if (results.some((page, index) => page.results.length !== pageSizes[index])) return { status: "changed" };

    const expected = membership(members.results);
    // Verify no note was added or removed between the membership read and the body pages.
    const verified = await db.prepare(`WITH membership(data) AS (VALUES (?)) SELECT (${exactMembership}) AS matched`)
      .bind(expected, owner_id, workspace_id, owner_id, workspace_id).first<{ matched: number }>();
    if (!verified) return { status: "unavailable" };
    return verified.matched === 1
      ? { status: "ready", snapshot: { owner_id, workspace_id, notes: results.flatMap((page) => page.results), membership: expected, bodyBytes } }
      : { status: "changed" };
  } catch {
    return { status: "unavailable" };
  }
}

export function wikiBacklinks(notes: readonly WikiNote[], noteId: string) {
  const index = buildNoteIndex(notes);
  return notes.filter(({ id }) => index.documents.get(id)!.links.some(({ target }) => {
    const resolved = index.resolve(target);
    return resolved.status === "resolved" && resolved.note.id === noteId;
  })).map(({ id, path, title }) => ({ id, path, title }));
}

export function checkWikiNoteChange(snapshot: WorkspaceSnapshot, note: WikiNote, path: string, title: string, body: string, addedAliases?: ReadonlySet<string>) {
  const changedBody = body !== note.body;
  if (changedBody && (body.length > WIKI_SNAPSHOT_MAX_BYTES
    || snapshot.bodyBytes - new TextEncoder().encode(note.body).byteLength + new TextEncoder().encode(body).byteLength > WIKI_SNAPSHOT_MAX_BYTES)) {
    return { status: "limit" } as const;
  }

  const before = buildNoteIndex(snapshot.notes);
  const document = changedBody ? parseNoteMarkdown(body) : before.documents.get(note.id)!;
  if (addedAliases?.size) {
    const added = new Map(document.aliases.flatMap((alias) => {
      const key = normalizeWikiTarget(alias)?.key;
      return key && addedAliases.has(key) ? [[key, alias] as const] : [];
    }));
    const nameConflicts: NameConflict[] = [];
    const record = (name: string, path: string, reason: NameConflict["reason"]) => {
      const key = normalizeWikiTarget(name)?.key;
      const alias = key && added.get(key);
      if (!alias) return false;
      if (nameConflicts.length === MAX_AFFECTED_LINKS) return true;
      nameConflicts.push({ alias, path, reason });
      return false;
    };
    const overflow = { status: "names", nameConflicts, hasMore: true } as const;
    record(title, path, "self_title");
    for (const source of snapshot.notes) {
      if (source.id === note.id) continue;
      if (record(source.title, source.path, "other_title")
        || before.documents.get(source.id)!.aliases.some((alias) => record(alias, source.path, "other_alias"))) return overflow;
    }
    if (nameConflicts.length) return { status: "names", nameConflicts, hasMore: false } as const;
  }
  const after = buildNoteIndex(snapshot.notes.map((source) => source.id === note.id ? { ...source, path, title, body } : source),
    (source) => source.id === note.id ? document : before.documents.get(source.id)!);
  const targetKey = (target: string) => {
    const normalized = normalizeWikiTarget(target);
    return normalized && `${normalized.kind}:${normalized.key}`;
  };
  const survivingTargets = changedBody ? new Set(after.documents.get(note.id)!.links.map(({ target }) => targetKey(target))) : null;
  const affectedLinks: LinkImpact[] = [];

  for (const { id, path, title } of snapshot.notes) {
    const seen = new Set<string>();
    for (const { target } of before.documents.get(id)!.links) {
      const key = targetKey(target);
      if (!key || seen.has(key) || (id === note.id && survivingTargets && !survivingTargets.has(key))) continue;
      seen.add(key);
      const previous = before.resolve(target);
      if (previous.status !== "resolved") continue;
      const next = after.resolve(target);
      if (next.status === "resolved" && next.note.id === previous.note.id) continue;
      if (affectedLinks.length === MAX_AFFECTED_LINKS) return { status: "affected", affectedLinks, hasMore: true } as const;
      affectedLinks.push({ id, path, title, target: target.slice(0, 400), status: next.status === "resolved" ? "redirected" : next.status });
    }
  }
  return affectedLinks.length ? { status: "affected", affectedLinks, hasMore: false } as const : { status: "clear" } as const;
}

export function checkWikiNoteDeletion(snapshot: WorkspaceSnapshot, note: WikiNote) {
  const before = buildNoteIndex(snapshot.notes);
  const after = buildNoteIndex(snapshot.notes.filter(({ id }) => id !== note.id));
  const affectedLinks: LinkImpact[] = [];

  for (const source of snapshot.notes) {
    if (source.id === note.id) continue;
    const seen = new Set<string>();
    for (const { target } of before.documents.get(source.id)!.links) {
      const normalized = normalizeWikiTarget(target);
      const key = normalized && `${normalized.kind}:${normalized.key}`;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const previous = before.resolve(target);
      if (previous.status !== "resolved" || previous.note.id !== note.id) continue;
      const next = after.resolve(target);
      if (next.status !== "resolved") continue;
      if (affectedLinks.length === MAX_AFFECTED_LINKS) return { status: "affected", affectedLinks, hasMore: true } as const;
      affectedLinks.push({ id: source.id, path: source.path, title: source.title, target: target.slice(0, 400), status: "redirected" });
    }
  }
  return affectedLinks.length ? { status: "affected", affectedLinks, hasMore: false } as const : { status: "clear" } as const;
}

export function writeWikiNoteChange<T>(db: D1Database, snapshot: WorkspaceSnapshot, note: WikiNote, path: string, title: string, body: string, agent = false) {
  const { owner_id, workspace_id } = snapshot;
  return db.prepare(`WITH membership(data) AS (VALUES (?))
    UPDATE notes SET path = ?, title = ?, body = ?, version = version + 1,
    embedding_status = 'pending', updated_at = datetime('now')
    WHERE id = ? AND owner_id = ? AND workspace_id = ? AND version = ? AND ${exactMembership}
    ${agent ? "AND NOT EXISTS (SELECT 1 FROM conversations WHERE owner_id = ? AND note_id = ?)" : ""}
    RETURNING *`)
    .bind(snapshot.membership, path, title, body, note.id, owner_id, workspace_id, note.version,
      owner_id, workspace_id, owner_id, workspace_id, ...(agent ? [owner_id, note.id] : [])).first<T>();
}

export function deleteWikiNote(db: D1Database, snapshot: WorkspaceSnapshot, note: WikiNote) {
  const { owner_id, workspace_id } = snapshot;
  return db.prepare(`WITH membership(data) AS (VALUES (?))
    DELETE FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ? AND version = ? AND ${exactMembership}
    RETURNING id`)
    .bind(snapshot.membership, note.id, owner_id, workspace_id, note.version, owner_id, workspace_id, owner_id, workspace_id)
    .first<{ id: string }>();
}

export async function renameAgentWikiNote<T extends WikiNote>(db: D1Database, scope: Scope, reference: string, newPath: string): Promise<{
  payload: Record<string, unknown>; label: string; detail: string; renamed?: T;
}> {
  const loaded = await loadWikiSnapshot(db, scope);
  if (loaded.status !== "ready") {
    return { payload: { error: WIKI_SNAPSHOT_ERRORS[loaded.status] }, label: "無法檢查 Wiki 連結", detail: reference };
  }
  const { snapshot } = loaded;
  const match = matchNoteReference(snapshot.notes, reference);
  if (match.status === "ambiguous") {
    return { payload: { error: "筆記名稱不唯一；請使用者選擇其中一條路徑。", matches: match.matches.map(({ id, path }) => ({ id, path })) },
      label: "需要指定筆記", detail: reference };
  }
  if (match.status === "not_found") {
    return { payload: { error: "指定工作區中找不到此筆記。" }, label: "沒有找到", detail: reference };
  }

  const note = snapshot.notes.find(({ id }) => id === match.note.id)!;
  const newTitle = noteTitle(newPath);
  const pathClash = snapshot.notes.some(({ id, path }) => id !== note.id && path === newPath);
  const titleClash = await db.prepare("SELECT id, path FROM notes WHERE owner_id = ? AND workspace_id = ? AND lower(title) = lower(?) AND id != ? LIMIT 5")
    .bind(scope.owner_id, scope.workspace_id, newTitle, note.id).all<{ id: string; path: string }>();
  const anchoredNote = await db.prepare("SELECT id FROM conversations WHERE owner_id = ? AND note_id = ? LIMIT 1")
    .bind(scope.owner_id, note.id).first();
  if (anchoredNote) {
    return { payload: { error: "錨定筆記不可由一般對話改名；請在編輯面板直接操作。" }, label: "錨定筆記受保護", detail: note.path };
  }
  if (pathClash || titleClash.results.length) {
    return { payload: { error: "新路徑或標題已有筆記；未覆寫或重新命名。", existing: titleClash.results }, label: "名稱衝突", detail: newPath };
  }
  const summary = ({ id, title, path, version }: WikiNote) => ({ id, title, path, version });
  if (newPath === note.path) {
    return { payload: { renamed: false, note: summary(note), message: "路徑未變更。" }, label: "路徑未變更", detail: note.path };
  }

  const impact = checkWikiNoteChange(snapshot, note, newPath, newTitle, note.body);
  if (impact.status === "affected") {
    return { payload: { error: WIKI_RENAME_LINK_ERROR, affectedLinks: impact.affectedLinks, hasMore: impact.hasMore },
      label: "Wiki 連結需手動處理", detail: note.path };
  }
  if (impact.status === "limit") {
    return { payload: { error: WIKI_SNAPSHOT_ERRORS.limit }, label: "無法檢查 Wiki 連結", detail: note.path };
  }
  const renamed = await writeWikiNoteChange<T>(db, snapshot, note, newPath, newTitle, note.body, true);
  if (!renamed) {
    return { payload: { error: "工作區筆記或錨定狀態已變更；未重新命名，請重新載入後再試。" }, label: "版本或錨定衝突", detail: note.path };
  }
  return { payload: { renamed: true, note: summary(renamed) }, label: "已重新命名", detail: renamed.path, renamed };
}
