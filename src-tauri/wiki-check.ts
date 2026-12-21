import { readNoteAliasKeys } from "../shared/note-markdown";
import { checkWikiNoteDeletion, WIKI_DELETE_LINK_ERROR, checkWikiNoteChange, WIKI_ALIAS_LINK_ERROR, WIKI_RENAME_LINK_ERROR, WIKI_SNAPSHOT_ERRORS } from "../shared/wiki-impact";

type Note = Parameters<typeof checkWikiNoteChange>[1];

export function validate(payload: string, byteLength: (text: string) => number) {
  const { notes, candidate, deleting }: { notes: Note[]; candidate: Note; deleting: boolean } = JSON.parse(payload);
  const original = notes.find(n => n.id === candidate.id);
  if (!original) throw new Error("Incomplete Wiki snapshot");
  if (deleting) {
    const impact = checkWikiNoteDeletion({ notes }, original);
    if (impact.status === "clear") return "clear";
    const paths = [...new Set(impact.affectedLinks.map(link => link.path))];
    const more = paths.length > 10 || impact.hasMore ? "等" : "";
    return JSON.stringify({ code: "wiki_link_impact", affectedLinks: impact.affectedLinks, hasMore: impact.hasMore,
      error: `${WIKI_DELETE_LINK_ERROR} 受影響筆記：${paths.slice(0, 10).join("、")}${more}` });
  }
  const old = readNoteAliasKeys(original.body).keys;
  const next = readNoteAliasKeys(candidate.body);
  const added = new Set([...next.keys].filter(key => !old.has(key)));
  const removed = [...old].some(key => !next.keys.has(key));
  if (removed && next.metadataError) {
    return JSON.stringify({ code: "invalid_alias_metadata", error: "無法從提交的 YAML 讀取原有別名。" });
  }
  if (!added.size && !removed && original.path === candidate.path) return "clear";
  const bodyBytes = notes.reduce((sum, n) => sum + byteLength(n.body), 0);
  const impact = checkWikiNoteChange({ notes, bodyBytes }, original, candidate.path, candidate.title,
    candidate.body, added, byteLength);
  switch (impact.status) {
    case "clear": return "clear";
    case "limit": return JSON.stringify({ code: "wiki_snapshot_limit", error: WIKI_SNAPSHOT_ERRORS.limit });
    case "names": return JSON.stringify({ code: "alias_name_conflict", error: "新增的別名與此工作區的筆記標題或別名重複。",
      nameConflicts: impact.nameConflicts, hasMore: impact.hasMore });
    case "affected": return JSON.stringify({ code: "wiki_link_impact",
      error: added.size || removed ? WIKI_ALIAS_LINK_ERROR : WIKI_RENAME_LINK_ERROR,
      affectedLinks: impact.affectedLinks, hasMore: impact.hasMore });
  }
}
