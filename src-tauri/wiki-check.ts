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

import { noteTagKey, buildNoteIndex, parseNoteMarkdown } from "../shared/note-markdown";
import { buildNativeTagIndexPayload, type NativeTagNote, type NativeTagPage } from "../shared/local-tags";

export function localIndexes(payload: string) {
  type Document = Pick<ReturnType<typeof parseNoteMarkdown>, "aliases" | "links" | "hashtagOccurrences">;
  const { notes, tagPages, cached }: {
    notes: NativeTagNote[]; tagPages: NativeTagPage[];
    cached: Record<string, Document>;
  } = JSON.parse(payload);
  const graph = buildNoteIndex(notes, note => {
    const { aliases, links, hashtagOccurrences } = Object.hasOwn(cached, note.id) ? cached[note.id]! : parseNoteMarkdown(note.body);
    return { aliases, links, hashtagOccurrences } as ReturnType<typeof parseNoteMarkdown>;
  });
  const wiki = notes.map(note => {
    const document = graph.documents.get(note.id)!;
    const targets = new Set<string>();
    for (const link of document.links) {
      const result = graph.resolve(link.target);
      if (result.status === "resolved") targets.add(result.note.id);
    }
    return { id: note.id, document, targets: [...targets] };
  });
  return JSON.stringify({ wiki, ...buildNativeTagIndexPayload(notes, tagPages, note => graph.documents.get(note.id)!) });
}

export function batchMove(payload: string, bytes: (s: string) => number) {
  const {notes, paths}: {notes: Note[]; paths: [string,string][]} = JSON.parse(payload);
  const moves = new Map(paths);
  const before = buildNoteIndex(notes);
  const next = notes.map(n => ({ ...n, path: moves.get(n.id) ?? n.path }));
  const projected = buildNoteIndex(next, n => before.documents.get(n.id)!);
  const counts = new Map<string, number>();
  for (const note of next) {
    for (const link of [...before.documents.get(note.id)!.links].reverse()) {
      const old = before.resolve(link.target);
      if (old.status !== "resolved") continue;
      const target = projected.resolve(link.target);
      if (target.status === "resolved" && target.note.id === old.note.id) continue;
      const path = moves.get(old.note.id);
      if (!path) return JSON.stringify({error: note.path + " 的連結無法安全移動：" + link.target});
      const label = note.body.slice(link.start, link.end).includes("|") ? link.label : old.note.title;
      note.body = note.body.slice(0,link.start) + "[[" + path + "|" + label + "]]" + note.body.slice(link.end);
      counts.set(note.id, (counts.get(note.id) ?? 0)+1);
    }
  }
  if (next.reduce((sum,n) => sum + bytes(n.body),0) > 1024*1024)
    return JSON.stringify({error:"更新連結後超過 Wiki 檢查容量。"});
  const after = buildNoteIndex(next);
  for (const n of next) {
    const original = before.documents.get(n.id)!, updated = after.documents.get(n.id)!;
    if (original.links.length !== updated.links.length || JSON.stringify(original.aliases)!==JSON.stringify(updated.aliases))
      return JSON.stringify({error:n.path + " 的連結或別名無法安全改寫。"});
    for (const [i,link] of original.links.entries()) {
      const old = before.resolve(link.target), now = after.resolve(updated.links[i]!.target);
      if (old.status === "resolved" && (now.status !== "resolved" || old.note.id !== now.note.id))
        return JSON.stringify({error:n.path + " 的連結目標會改變：" + link.target});
    }
  }
  return JSON.stringify({changes: next.filter(n=>moves.has(n.id)||counts.has(n.id))
    .map(n=>({id:n.id,path:n.path,body:n.body,version:n.version,links:counts.get(n.id)??0}))});
}

export function batchTag(payload: string) {
  const { body, label, remove } = JSON.parse(payload) as {body:string;label:string;remove:boolean};
  const key = noteTagKey(label);
  if (!key) return "null";
  const matches = parseNoteMarkdown(body).hashtagOccurrences.filter(t => t.key === key);
  if (remove !== !!matches.length) return JSON.stringify(body);
  let next = body;
  if (remove) {
    for (const t of matches.sort((a,b)=>b.start-a.start)) {
      if (!t.safeToRewrite || body.slice(t.start,t.end) !== "#" + t.label) return "null";
      next = next.slice(0,t.start) + next.slice(t.end);
    }
  } else {
    const eol = body.includes("\r\n") ? "\r\n" : "\n";
    next += (body ? eol.repeat(2) : "") + "#" + label + eol;
  }
  return parseNoteMarkdown(next).hashtagOccurrences.some(t=>t.key===key) === remove ? "null" : JSON.stringify(next);
}
