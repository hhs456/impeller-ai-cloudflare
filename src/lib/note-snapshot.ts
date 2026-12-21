import type { NoteCacheGeneration } from "./note-cache";
import type { Note } from "./types";

export function completeNoteList(value: unknown, workspaceId: string): Note[] | null {
  if (!Array.isArray(value)) return null;
  const ids = new Set<string>();
  for (const note of value as Note[]) {
    if (!note || typeof note.id !== "string" || !note.id || ids.has(note.id)
      || note.workspace_id !== workspaceId || typeof note.path !== "string" || typeof note.title !== "string"
      || typeof note.body !== "string" || !Number.isSafeInteger(note.version) || note.version < 0
      || typeof note.embedding_status !== "string") return null;
    ids.add(note.id);
  }
  return value as Note[];
}

export function sameNoteCacheGeneration(left: NoteCacheGeneration | null, right: NoteCacheGeneration | null) {
  return Boolean(left && right && left.scope === right.scope && left.workspace === right.workspace);
}
