export function normalizeNotePath(input: string): string | null {
  const path = input.trim().replaceAll("\\", "/");
  if (!path || path.startsWith("/") || path.includes(":") || path.includes("\0")) return null;
  const segments = path.split("/");
  if (segments.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) return null;
  if (segments.length > 12 || !segments.at(-1)?.toLowerCase().endsWith(".md")) return null;
  if (segments.some((part) => part.length > 180)) return null;
  return segments.join("/");
}

export function noteTitle(path: string): string {
  return path.split("/").at(-1)?.replace(/\.md$/i, "") ?? "Untitled";
}

export function extractWikiLinks(markdown: string): string[] {
  const links = new Set<string>();
  for (const match of markdown.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g)) {
    const target = match[1]?.trim();
    if (target) links.add(target.replace(/\.md$/i, ""));
  }
  return [...links];
}

export function findMentionedNotes<T extends { id: string; path: string; title: string }>(notes: T[], text: string, limit = 10): T[] {
  const query = text.toLocaleLowerCase();
  const wikiTargets = new Set(extractWikiLinks(text).map((target) => target.toLocaleLowerCase()));
  return notes.map((note) => {
    const names = [note.title, note.path, note.path.replace(/\.md$/i, "")].map((name) => name.trim().toLocaleLowerCase());
    const matches = names.filter((name) => name.length >= 2 && (query.includes(name) || wikiTargets.has(name)));
    return { note, matchLength: matches.reduce((length, name) => Math.max(length, name.length), 0) };
  }).filter((item) => item.matchLength > 0)
    .sort((a, b) => b.matchLength - a.matchLength || a.note.path.localeCompare(b.note.path))
    .slice(0, limit).map((item) => item.note);
}

export function prioritizeNoteSources<T extends { noteId: string }>(groups: T[][], limit: number): T[] {
  const unique = new Map<string, T>();
  for (const group of groups) {
    for (const source of group) {
      if (!unique.has(source.noteId)) unique.set(source.noteId, source);
    }
  }
  return [...unique.values()].slice(0, Math.max(0, limit));
}

export function resolveProposalWebEnabled(requested: unknown, conversationEnabled?: boolean | number) {
  return typeof requested === "boolean" ? requested : Boolean(conversationEnabled);
}

export function extractTags(markdown: string): string[] {
  const tags = new Set<string>();
  for (const match of markdown.matchAll(/(?:^|[\s([{])#([\p{L}\p{N}_-]+)/gu)) {
    const tag = match[1]?.trim();
    if (tag) tags.add(tag);
  }
  return [...tags];
}

export function splitIntoChunks(markdown: string, maxChars = 1200): string[] {
  const paragraphs = markdown.split(/\n\s*\n/);
  const chunks: string[] = [];
  let current = "";
  for (const paragraph of paragraphs) {
    const pieces: string[] = [];
    let piece = "";
    for (const character of paragraph) {
      if (piece && piece.length + character.length > maxChars) {
        pieces.push(piece);
        piece = "";
      }
      piece += character;
    }
    if (piece || !paragraph) pieces.push(piece);
    for (const piece of pieces) {
      if (current && current.length + piece.length + 2 > maxChars) {
        chunks.push(current);
        current = "";
      }
      current = current ? `${current}\n\n${piece}` : piece;
    }
  }
  if (current.trim()) chunks.push(current);
  return chunks;
}
