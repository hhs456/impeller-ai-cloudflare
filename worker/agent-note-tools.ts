import type { Env } from "./types";

export type NoteBacklinkSource = { id: string; path: string; title: string };
export type NoteBacklinkTarget = { id: string; owner_id: string; workspace_id: string; path: string; title: string };
export type SimilarNoteCandidate = { id: string; path: string; title: string; version: number; score: number };
export type SimilarNoteSearch =
  | { status: "clear" }
  | { status: "similar"; candidates: SimilarNoteCandidate[]; hasMore: boolean }
  | { status: "unavailable"; reason: "unindexed-notes"; pendingCount: number }
  | { status: "unavailable"; reason: "embedding-unavailable" | "search-unavailable" };

export const SIMILAR_NOTE_THRESHOLD = 0.9;

export async function findSimilarOwnedNotes(env: Env, ownerId: string, workspaceId: string, vector: number[]): Promise<SimilarNoteSearch> {
  try {
    const unindexed = await env.DB.prepare(`SELECT COUNT(*) AS count FROM notes
      WHERE owner_id = ? AND workspace_id = ? AND COALESCE(embedding_status, '') != 'ready'`)
      .bind(ownerId, workspaceId).first<{ count: number }>();
    if (!unindexed || !Number.isFinite(Number(unindexed.count)) || Number(unindexed.count) < 0) {
      return { status: "unavailable", reason: "search-unavailable" };
    }
    if (Number(unindexed.count) > 0) return { status: "unavailable", reason: "unindexed-notes", pendingCount: Number(unindexed.count) };

    const matches = await env.NOTE_INDEX.query(vector, {
      topK: 50,
      filter: { owner_id: ownerId, workspace_id: workspaceId },
      returnMetadata: "all"
    });
    const byNote = new Map<string, { version: number; score: number }>();
    for (const match of matches.matches) {
      if (!Number.isFinite(match.score) || match.score < SIMILAR_NOTE_THRESHOLD) continue;
      const metadata = match.metadata as Record<string, unknown> | undefined;
      const id = typeof metadata?.note_id === "string" ? metadata.note_id : "";
      const version = Number(metadata?.note_version);
      if (!id || metadata?.owner_id !== ownerId || metadata.workspace_id !== workspaceId || !Number.isInteger(version)) continue;
      const previous = byNote.get(id);
      if (!previous || match.score > previous.score) byNote.set(id, { version, score: match.score });
    }
    if (!byNote.size) return matches.matches.length >= 50
      ? { status: "unavailable", reason: "search-unavailable" }
      : { status: "clear" };

    const ids = [...byNote.keys()];
    const current = await env.DB.prepare(`SELECT id, path, title, version FROM notes WHERE owner_id = ? AND workspace_id = ?
      AND embedding_status = 'ready' AND id IN (${ids.map(() => "?").join(",")})`)
      .bind(ownerId, workspaceId, ...ids).all<{ id: string; path: string; title: string; version: number }>();
    const candidates = current.results.flatMap((note) => {
      const indexed = byNote.get(note.id);
      return indexed && indexed.version === note.version
        ? [{ ...note, score: indexed.score }]
        : [];
    }).sort((left, right) => right.score - left.score);
    if (!candidates.length && matches.matches.length >= 50) return { status: "unavailable", reason: "search-unavailable" };
    return candidates.length
      ? { status: "similar", candidates: candidates.slice(0, 5), hasMore: candidates.length > 5 || matches.matches.length >= 50 }
      : { status: "clear" };
  } catch {
    return { status: "unavailable", reason: "search-unavailable" };
  }
}

export async function findOwnedNoteBacklinks(env: Env, note: NoteBacklinkTarget) {
  const targets = [...new Set([note.title, note.path.replace(/\.md$/i, "")].map((value) => value.toLocaleLowerCase()))];
  return env.DB.prepare(`SELECT DISTINCT source.id, source.path, source.title FROM note_links links
    JOIN notes source ON source.id = links.source_note_id AND source.owner_id = links.owner_id AND source.workspace_id = links.workspace_id
    WHERE links.owner_id = ? AND links.workspace_id = ? AND lower(links.target_title) IN (${targets.map(() => "?").join(",")})
    ORDER BY source.path LIMIT 51`)
    .bind(note.owner_id, note.workspace_id, ...targets).all<NoteBacklinkSource>();
}
