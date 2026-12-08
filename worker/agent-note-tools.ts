import type { Env } from "./types";

export type NoteBacklinkSource = { id: string; path: string; title: string };
export type NoteBacklinkTarget = { id: string; owner_id: string; workspace_id: string; path: string; title: string };

export async function findOwnedNoteBacklinks(env: Env, note: NoteBacklinkTarget) {
  const targets = [...new Set([note.title, note.path.replace(/\.md$/i, "")].map((value) => value.toLocaleLowerCase()))];
  return env.DB.prepare(`SELECT DISTINCT source.id, source.path, source.title FROM note_links links
    JOIN notes source ON source.id = links.source_note_id AND source.owner_id = links.owner_id AND source.workspace_id = links.workspace_id
    WHERE links.owner_id = ? AND links.workspace_id = ? AND lower(links.target_title) IN (${targets.map(() => "?").join(",")})
    ORDER BY source.path LIMIT 51`)
    .bind(note.owner_id, note.workspace_id, ...targets).all<NoteBacklinkSource>();
}
