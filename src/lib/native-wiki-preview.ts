import { findFrontmatter, readNoteAliasKeys } from "../../shared/note-markdown";
import { checkWikiNoteChange, WIKI_ALIAS_LINK_ERROR, WIKI_RENAME_LINK_ERROR, WIKI_SNAPSHOT_ERRORS } from "../../shared/wiki-impact";
import { normalizeNotePath, noteTitle } from "../../worker/domain";
import type { NativeWikiNote } from "./native-wiki";

type Note = NativeWikiNote & { workspace_id: string; version: number };

export async function handleNativeWikiChange(encodedId: string, payload: string, request: (path: string, init?: RequestInit) => Promise<Response>, save: boolean) {
  let input: { body: string; version: number; path?: string } | null;
  try { input = JSON.parse(payload); } catch { input = null; }
  if (typeof input?.body !== "string" || !Number.isInteger(input.version)
    || (input.path !== undefined && typeof input.path !== "string")) {
    return Response.json({ error: "筆記內容、版本號或路徑格式錯誤。" }, { status: 400 });
  }
  const response = await request(`/api/notes/${encodedId}`);
  if (!response.ok) return response;
  const note: Note = await response.json();
  const conflict = (error: string, code: string, details = {}) =>
    Response.json({ error, code, ...details }, { status: 409 });
  const stale = (current: Note) => conflict("筆記已在其他裝置更新，請先重新載入。", "note_version_conflict", { current });
  if (note.version !== input.version) return stale(note);
  const path = input.path && input.path !== note.path ? normalizeNotePath(input.path) : note.path;
  if (!path) return Response.json({ error: "筆記路徑不安全或不是 Markdown 檔案。" }, { status: 400 });
  const old = readNoteAliasKeys(note.body).keys;
  const candidate = readNoteAliasKeys(input.body);
  const added = new Set([...candidate.keys].filter(key => !old.has(key)));
  const removed = [...old].some(key => !candidate.keys.has(key));
  if (removed && candidate.metadataError) {
    return conflict("無法從提交的 YAML 讀取原有別名；請先在 Markdown 原始碼中修正檔首 YAML。", "invalid_alias_metadata");
  }
  const body = input.body;
  const finish = (members?: Note[]) => {
    if (!save) return Response.json({ ok: true });
    return request(`/api/notes/${encodedId}`, {
      method: "PUT",
      body: JSON.stringify({
        body, version: note.version, path, workspaceId: note.workspace_id,
        wikiMembership: members?.map(n => [n.id, n.version])
      })
    });
  };
  const unchangedNames = !added.size && !removed && path === note.path;
  if (unchangedNames) {
    if (!save) return finish();
    const source = (text: string) => {
      const header = findFrontmatter(text);
      return header.status === "closed" ? header.source : undefined;
    };
    if (source(note.body) === source(body)) return finish();
  }

  const snapshot = await request(`/api/workspaces/${encodeURIComponent(note.workspace_id)}/wiki-snapshot`);
  const limit = () => Response.json({ error: WIKI_SNAPSHOT_ERRORS.limit, code: "wiki_snapshot_limit" }, { status: 503 });
  if (!snapshot.ok) return snapshot.status === 503 ? limit() : snapshot;
  const { notes }: { notes: Note[] } = await snapshot.json();
  const current = notes.find(n => n.id === note.id);
  if (!current) return conflict(WIKI_SNAPSHOT_ERRORS.changed, "wiki_snapshot_changed");
  if (current.version !== note.version) return stale(current);
  if (unchangedNames) return finish(notes);
  if (path !== note.path && notes.some(n => n.id !== note.id && n.path === path)) {
    return conflict("此路徑已有筆記。", "note_path_conflict");
  }
  const encoder = new TextEncoder();
  const bodyBytes = notes.reduce((sum, n) => sum + encoder.encode(n.body).byteLength, 0);
  const title = path === note.path ? note.title : noteTitle(path);
  const impact = checkWikiNoteChange({ notes, bodyBytes }, current, path, title, input.body, added);
  if (impact.status === "limit") return limit();
  if (impact.status === "names") {
    return conflict("新增的別名與此工作區的筆記標題或別名重複。", "alias_name_conflict",
      { nameConflicts: impact.nameConflicts, hasMore: impact.hasMore });
  }
  if (impact.status === "affected") {
    return conflict(added.size || removed ? WIKI_ALIAS_LINK_ERROR : WIKI_RENAME_LINK_ERROR, "wiki_link_impact",
      { affectedLinks: impact.affectedLinks, hasMore: impact.hasMore });
  }
  return finish(notes);
}
