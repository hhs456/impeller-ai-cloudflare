import type { Note, SearchHit } from "./types";

function asciiLower(value: string) {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}

function hasUnpairedSurrogate(value: string) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff || Number.isNaN(next)) return true;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function sqliteLike(value: string, term: string) {
  const pattern = `%${asciiLower(term)}%`;
  const expression = [...pattern].map((character) => character === "%" ? "[\\s\\S]*"
    : character === "_" ? "[\\s\\S]" : character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("");
  return new RegExp(`^${expression}$`).test(asciiLower(value));
}

export function searchCompleteNotes(notes: Note[], rawTerm: string): SearchHit[] | null {
  const term = rawTerm.trim().slice(0, 100);
  if (!term) return [];
  if (term.includes("\0") || hasUnpairedSurrogate(term)
    || notes.some((note) => [note.title, note.path, note.body].some((value) => value.includes("\0") || hasUnpairedSurrogate(value)))) return null;
  return notes.filter((note) => sqliteLike(note.title, term) || sqliteLike(note.path, term) || sqliteLike(note.body, term))
    .sort((a, b) => {
      const left = a.updated_at ?? "", right = b.updated_at ?? "";
      return (left === right ? 0 : left < right ? 1 : -1) || (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
    })
    .slice(0, 30)
    .map((note) => {
      const body = [...note.body];
      const matchedAt = asciiLower(note.body).indexOf(asciiLower(term));
      const start = matchedAt < 0 ? 0 : Math.max(0, [...note.body.slice(0, matchedAt)].length - 100);
      return { id: note.id, path: note.path, title: note.title, excerpt: body.slice(start, start + 240).join("") };
    });
}
