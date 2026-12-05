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
    const pieces = paragraph.length > maxChars
      ? paragraph.match(new RegExp(`[\\s\\S]{1,${maxChars}}`, "g")) ?? [paragraph]
      : [paragraph];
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
