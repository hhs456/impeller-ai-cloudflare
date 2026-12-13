import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { isScalar, isSeq, parseDocument, visit } from "yaml";

const markdownOptions = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };
const tagName = /^[\p{L}\p{N}_-]+$/u;
const nameKey = (value: string) => value.normalize("NFC").toLowerCase().normalize("NFC");

export function noteTagKey(value: string) {
  const name = value.normalize("NFC");
  return tagName.test(name) ? nameKey(name) : null;
}

export function normalizeWikiTarget(value: string) {
  const target = value.trim().replaceAll("\\", "/").normalize("NFC");
  if (!target || /[:#|\[\]\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(target)) return null;
  const explicit = target.includes("/") || /\.md$/i.test(target);
  const path = /\.md$/i.test(target) ? target : `${target}.md`;
  const parts = path.split("/");
  if (parts.length > 12 || parts.some((part) => !part || part.startsWith(".") || part.length > 180)) return null;
  return explicit ? { kind: "path" as const, key: nameKey(path), path }
    : { kind: "title" as const, key: nameKey(target), path };
}

type Range = { start: number; end: number };
type NoteTag = Range & { label: string; key: string };
type WikiLink = Range & { target: string; label: string };
type PositionedNode = {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: PositionedNode[];
};

function readMetadata(body: string) {
  const opening = /^\uFEFF?---[\t ]*(?:\r\n|\n|\r)/.exec(body);
  const aliases: string[] = [];
  if (!opening) return { aliases, metadataError: false, contentStart: 0, textStart: 0 };
  const closing = /^---[\t ]*(?:\r\n|\n|\r|$)/m;
  const rest = body.slice(opening[0].length);
  const end = closing.exec(rest);
  if (!end) return { aliases, metadataError: false, contentStart: 0, textStart: 0 };
  const textStart = opening[0].length + end.index + end[0].length;
  try {
    const document = parseDocument(rest.slice(0, end.index), { schema: "core" });
    let hasReference = false;
    visit(document, { Alias: () => { hasReference = true; return visit.BREAK; } });
    if (document.errors.length || document.warnings.length || hasReference) throw new Error("Unsupported metadata");
    const values = document.get("aliases", true);
    if (isSeq(values)) {
      const seen = new Set<string>();
      for (const item of values.items) {
        if (!isScalar(item) || typeof item.value !== "string") continue;
        const alias = item.value.trim();
        const normalized = normalizeWikiTarget(alias);
        if (normalized?.kind !== "title" || seen.has(normalized.key)) continue;
        seen.add(normalized.key);
        aliases.push(alias);
      }
    }
    return { aliases, metadataError: false, contentStart: textStart, textStart };
  } catch {
    return { aliases, metadataError: true, contentStart: 0, textStart };
  }
}

function escapedAt(source: string, offset: number) {
  let before = offset;
  while (source[before - 1] === "\\") before--;
  return (offset - before) % 2 !== 0;
}

export function parseNoteMarkdown(body: string) {
  const { aliases, metadataError, contentStart, textStart } = readMetadata(body);
  const source = body.slice(textStart);
  const candidates = [...source.matchAll(/\[\[([^\[\]|#\r\n]+)(?:#[^\[\]|\r\n]+)?(?:\|([^\[\]\r\n]+))?\]\]/g)]
    .filter(({ index }) => !escapedAt(source, index) && (source[index - 1] !== "!" || escapedAt(source, index - 1)));
  const tags: NoteTag[] = [], links: WikiLink[] = [];
  if (!candidates.length && !/#[\p{L}\p{N}_-]/u.test(source)) return { aliases, metadataError, contentStart, tags, links };
  // Keep wiki labels and targets opaque to GFM (e.g. pipes and bare URLs),
  // without hiding delimiters that can close surrounding code or HTML.
  let markdown = "";
  let cursor = 0;
  for (const match of candidates) {
    markdown += source.slice(cursor, match.index) + match[0].replace(/[^`<>"'\\]/g, "x");
    cursor = match.index + match[0].length;
  }
  const tree = fromMarkdown(markdown + source.slice(cursor), markdownOptions);
  const blocks: Range[] = [], excluded: Range[] = [], text: Range[] = [];
  const pending: PositionedNode[] = [tree];
  while (pending.length) {
    const node = pending.pop()!;
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") blocks.push({ start, end });
      if (["link", "linkReference", "image", "imageReference", "inlineCode", "html"].includes(node.type)) excluded.push({ start, end });
      if (node.type === "text") text.push({ start, end });
    }
    if (node.children) for (let index = node.children.length - 1; index >= 0; index--) pending.push(node.children[index]!);
  }

  let block = 0, exclusion = 0;
  for (const match of candidates) {
    const start = match.index, end = start + match[0].length;
    while (blocks[block] && blocks[block]!.end <= start) block++;
    while (excluded[exclusion] && excluded[exclusion]!.end <= start) exclusion++;
    if (!blocks[block] || blocks[block]!.start > start || blocks[block]!.end < end
      || (excluded[exclusion] && excluded[exclusion]!.start < end)) continue;
    const target = match[1]!.trim();
    links.push({ target, label: match[2] ?? target, start: start + textStart, end: end + textStart });
  }

  const seen = new Set<string>();
  let link = 0;
  for (const range of text) {
    for (const match of source.slice(range.start, range.end).matchAll(/(?:^|[\s([{])#([\p{L}\p{N}\p{M}_-]+)/gu)) {
      const label = match[1]!;
      const start = textStart + range.start + match.index + match[0].length - label.length - 1;
      const end = start + label.length + 1;
      const key = noteTagKey(label);
      while (links[link] && links[link]!.end <= start) link++;
      if (!key || seen.has(key) || escapedAt(body, start) || (links[link] && links[link]!.start < end)) continue;
      seen.add(key);
      tags.push({ label, key, start, end });
    }
  }
  return { aliases, metadataError, contentStart, tags, links };
}

export type WikiResolution<T> = { status: "invalid" } | { status: "missing"; path: string }
  | { status: "resolved"; note: T } | { status: "ambiguous"; candidates: T[] };

export function buildNoteIndex<T extends { id: string; path: string; title: string; body: string }>(
  notes: readonly T[], documentFor = (note: T) => parseNoteMarkdown(note.body)
) {
  const paths = new Map<string, Map<string, T>>();
  const titles = new Map<string, Map<string, T>>();
  const aliases = new Map<string, Map<string, T>>();
  const documents = new Map<string, ReturnType<typeof parseNoteMarkdown>>();
  const add = (map: typeof paths, key: string, note: T) => {
    let matches = map.get(key);
    if (!matches) map.set(key, matches = new Map());
    matches.set(note.id, note);
  };
  for (const note of notes) {
    const document = documentFor(note);
    documents.set(note.id, document);
    add(paths, nameKey(note.path.trim().replaceAll("\\", "/")), note);
    add(titles, nameKey(note.title.trim()), note);
    for (const alias of document.aliases) add(aliases, nameKey(alias), note);
  }
  return {
    documents,
    resolve(target: string): WikiResolution<T> {
      const normalized = normalizeWikiTarget(target);
      if (!normalized) return { status: "invalid" };
      const matches = normalized.kind === "path" ? paths.get(normalized.key)
        : titles.get(normalized.key) ?? aliases.get(normalized.key);
      if (!matches?.size) return { status: "missing", path: normalized.path };
      const candidates = [...matches.values()];
      if (candidates.length > 1) return { status: "ambiguous", candidates };
      return { status: "resolved", note: candidates[0]! };
    }
  };
}
