import { buildNoteIndex, normalizeWikiTarget, parseNoteMarkdown } from "./note-markdown";
export const WIKI_SNAPSHOT_MAX_BYTES = 1024 * 1024;
export const MAX_AFFECTED_LINKS = 50;
export const WIKI_SNAPSHOT_ERRORS = {
  limit: "工作區筆記超出 Wiki 連結檢查上限（500 篇或正文合計 1 MiB）。",
  changed: "工作區筆記在 Wiki 連結檢查期間已變更，請重新載入後再試。",
  unavailable: "無法完整讀取工作區筆記以檢查 Wiki 連結，請稍後再試。"
};
export const WIKI_RENAME_LINK_ERROR = "改名會讓既有 Wiki 連結失效、產生歧義或指向其他筆記；請先處理受影響的連結。";
export const WIKI_ALIAS_LINK_ERROR = "這次筆記變更會讓既有 Wiki 連結失效、產生歧義或指向其他筆記；請保留舊別名，或先處理受影響的連結。";
type NoteVersion = { id: string; version: number };
type WikiNote = NoteVersion & { path: string; title: string; body: string };
export type LinkImpact = { id: string; path: string; title: string; target: string; status: "invalid" | "missing" | "ambiguous" | "redirected" };
type NameConflict = { alias: string; path: string; reason: "self_title" | "other_title" | "other_alias" };

export function checkWikiNoteChange(snapshot: { notes: WikiNote[]; bodyBytes: number }, note: WikiNote, path: string, title: string, body: string, addedAliases?: ReadonlySet<string>,
  byteLength = (value: string) => new TextEncoder().encode(value).byteLength) {
  const changedBody = body !== note.body;
  if (changedBody && (body.length > WIKI_SNAPSHOT_MAX_BYTES
    || snapshot.bodyBytes - byteLength(note.body) + byteLength(body) > WIKI_SNAPSHOT_MAX_BYTES)) {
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

export const WIKI_DELETE_LINK_ERROR = "刪除會讓既有 Wiki 連結改為指向其他筆記；請先處理受影響的連結。";

export function checkWikiNoteDeletion(snapshot: { notes: WikiNote[] }, note: WikiNote) {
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
