import { noteTagKey, parseNoteHashtagOccurrences, parseNoteMarkdown } from "./note-markdown";

export type NativeTagNote = { id: string; version: number; title: string; path: string; body: string };
export type NativeTagPage = { id: string; version: number; description_md: string };

export function buildNativeTagIndexPayload(notes: readonly NativeTagNote[], tagPages: readonly NativeTagPage[] = [],
  documentFor = (note: NativeTagNote): Pick<ReturnType<typeof parseNoteMarkdown>, "aliases" | "hashtagOccurrences"> => parseNoteMarkdown(note.body)) {
  return {
    notes: notes.map((note) => {
      const groups = new Map<string, { key: string; label: string; occurrences: number }>();
      const document = documentFor(note);
      for (const token of document.hashtagOccurrences) {
        const group = groups.get(token.key);
        if (group) group.occurrences++;
        else groups.set(token.key, { key: token.key, label: token.label, occurrences: 1 });
      }
      const names = new Map<string, { key: string; label: string }>();
      for (const label of [note.title, ...document.aliases]) {
        const key = noteTagKey(label);
        if (key && !names.has(key)) names.set(key, { key, label });
      }
      return { id: note.id, version: note.version, tags: [...groups.values()], names: [...names.values()] };
    }),
    tagPages: tagPages.map((page) => {
      const groups = new Map<string, { key: string; label: string; occurrences: number }>();
      for (const token of parseNoteHashtagOccurrences(page.description_md)) {
        const current = groups.get(token.key);
        if (current) current.occurrences++;
        else groups.set(token.key, { key: token.key, label: token.label, occurrences: 1 });
      }
      return { id: page.id, version: page.version, tags: [...groups.values()] };
    })
  };
}
