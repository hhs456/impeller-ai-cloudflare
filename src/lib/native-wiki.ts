import { buildNoteIndex } from "../../shared/note-markdown";

export type NativeWikiNote = { id: string; path: string; title: string; body: string };

const MAX_NOTES = 500;
const MAX_BODY_BYTES = 1024 * 1024;

export function nativeWikiBacklinks(notes: readonly NativeWikiNote[], noteId: string) {
  if (notes.length > MAX_NOTES
    || notes.reduce((total, note) => total + new TextEncoder().encode(note.body).byteLength, 0) > MAX_BODY_BYTES) {
    return { status: "limit" } as const;
  }
  if (!notes.some(({ id }) => id === noteId)) return { status: "changed" } as const;

  const index = buildNoteIndex(notes);
  const backlinks = notes.filter(({ id }) => index.documents.get(id)!.links.some(({ target }) => {
    const resolved = index.resolve(target);
    return resolved.status === "resolved" && resolved.note.id === noteId;
  })).map(({ id, path, title }) => ({ id, path, title }));
  return { status: "ready", backlinks } as const;
}
