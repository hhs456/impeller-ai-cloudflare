export type NoteReference = { id: string; path: string; title: string };
export type NoteReadProgress = { nextOffset: number; totalLength: number; version: number };

export function matchNoteReference(notes: NoteReference[], reference: string) {
  const query = reference.trim().toLocaleLowerCase();
  const matches = notes.filter((note) => [note.id, note.path, note.title].some((value) => value.toLocaleLowerCase() === query));
  if (matches.length > 1) return { status: "ambiguous" as const, matches };
  if (!matches.length) return { status: "not_found" as const, matches: [] };
  return { status: "found" as const, note: matches[0]! };
}

export function sliceNoteChunk(body: string, offset = 0, maxLength = 6000) {
  const safeOffset = Math.max(0, Math.min(body.length, Math.trunc(offset)));
  const end = Math.min(body.length, safeOffset + Math.max(1, Math.min(8000, Math.trunc(maxLength))));
  return { text: body.slice(safeOffset, end), offset: safeOffset, nextOffset: end, totalLength: body.length, complete: end >= body.length };
}

export function isNextNoteOffset(progress: NoteReadProgress | undefined, offset: number) {
  return offset === (progress?.nextOffset ?? 0);
}

export function extractExplicitNoteReference(text: string) {
  const match = /(?:調閱|讀取|閱讀|查看|打開|開啟|檢視)\s*(?:一下)?\s*(?:筆記\s*)?(.{1,120}?)(?:\s*(?:筆記)?(?:全文|內容|原文))?(?:[，,。!！?？]|$)/u.exec(text);
  if (!match?.[1]) return "";
  return match[1].replace(/^(?:請|幫我|麻煩|筆記)\s*/u, "").replace(/\s*筆記$/u, "").trim();
}
