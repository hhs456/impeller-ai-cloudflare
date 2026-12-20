import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { isMap, isScalar, isSeq, parseDocument, visit } from "yaml";

const markdownOptions = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };
const tagName = /^[\p{L}\p{N}_-]+$/u;
const nameKey = (value: string) => value.normalize("NFC").toLowerCase().normalize("NFC");
const voidHtmlTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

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
export type NoteTagOccurrence = Range & { label: string; key: string; safeToRewrite: boolean; counted: boolean };
export type NoteHashtagOccurrence = Range & { label: string; key: string; safeToRewrite: boolean; counted: true };
type NoteTag = Range & { label: string; key: string };
type WikiLink = Range & { target: string; label: string };
type TagCandidate = NoteTagOccurrence & { legacy: boolean; reported: boolean; hashtagCounted: boolean };
type PositionedNode = {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: PositionedNode[];
};

export function findFrontmatter(body: string) {
  const opening = /^\uFEFF?---[\t ]*(\r\n|\n|\r|$)/.exec(body);
  if (!opening) return { status: "missing" as const };
  const start = opening[0].length;
  const end = /^---[\t ]*(?:\r\n|\n|\r|$)/m.exec(body.slice(start));
  if (!end) return { status: "unclosed" as const };
  return { status: "closed" as const, start, source: body.slice(start, start + end.index),
    textStart: start + end.index + end[0].length, newline: opening[1]! };
}

function parseMetadata(source: string, keepSourceTokens = false) {
  try {
    const document = parseDocument(source, { schema: "core", keepSourceTokens });
    if (document.errors.length || document.warnings.length) return null;
    let reference = false;
    visit(document, { Alias: () => { reference = true; return visit.BREAK; } });
    return reference ? null : document;
  } catch {
    return null;
  }
}

export function validateNoteAlias(input: string) {
  const value = input.trim();
  const normalized = normalizeWikiTarget(value);
  if (normalized?.kind === "title") return { value, key: normalized.key, issue: null };
  return { value, key: null, issue: !value ? "empty" as const : normalized ? "path" as const : "invalid" as const };
}

function readMetadata(body: string) {
  const frontmatter = findFrontmatter(body);
  const aliases = new Map<string, string>();
  if (frontmatter.status !== "closed") {
    return { aliases, metadataError: false, unclosed: frontmatter.status === "unclosed", textStart: 0 };
  }
  const document = parseMetadata(frontmatter.source);
  const values = document?.get("aliases", true);
  if (isSeq(values)) {
    for (const item of values.items) {
      if (!isScalar(item) || typeof item.value !== "string") continue;
      const { key, value } = validateNoteAlias(item.value);
      if (key !== null && !aliases.has(key)) aliases.set(key, value);
    }
  }
  return { aliases, metadataError: !document, unclosed: false, textStart: frontmatter.textStart };
}

export function readNoteAliasKeys(body: string) {
  const { aliases, metadataError, unclosed } = readMetadata(body);
  return { keys: new Set(aliases.keys()), metadataError: metadataError || unclosed };
}

export type NoteAliasRow = { value: string; key: string | null;
  issue: "empty" | "invalid" | "path" | "duplicate" | null };
type AliasEditReason = "invalid-yaml" | "unsupported-aliases" | "unsafe-edit";
type NoteAliasDraft = { status: "missing" | "empty" | "ready"; rows: NoteAliasRow[]; reason?: never }
  | { status: "unsafe"; rows: NoteAliasRow[]; reason: AliasEditReason };
type AliasSplice = { start: number; end: number; prefix: string; suffix: string };

function inspectAliasDraft(body: string): { draft: NoteAliasDraft; context?: {
  frontmatter: Extract<ReturnType<typeof findFrontmatter>, { status: "closed" }>;
  edit: AliasSplice;
  untouched: (string | null)[][];
} } {
  const frontmatter = findFrontmatter(body);
  const fail = (reason: AliasEditReason) => ({ draft: { status: "unsafe" as const, rows: [], reason } });
  if (frontmatter.status === "missing") return { draft: { status: "missing" as const, rows: [] } };
  if (frontmatter.status === "unclosed") return fail("invalid-yaml");
  const document = parseMetadata(frontmatter.source, true);
  if (!document) return fail("invalid-yaml");
  const map = document.contents;
  if (map !== null && (!isMap(map) || (map.tag && map.tag !== "tag:yaml.org,2002:map"))) {
    return fail("unsupported-aliases");
  }
  const pair = map?.items.find(({ key }) => isScalar(key) && key.value === "aliases");
  const values = pair?.value;
  const rows: NoteAliasRow[] = [];
  if (pair && ((isScalar(pair.key) && pair.key.anchor)
    || ((isSeq(values) || isScalar(values)) && (values.anchor || values.tag)))) {
    return fail("unsupported-aliases");
  }
  if (isSeq(values)) {
    const seen = new Set<string>();
    for (const item of values.items) {
      if (!isScalar(item) || typeof item.value !== "string" || item.anchor) return fail("unsupported-aliases");
      const { key, issue } = validateNoteAlias(item.value);
      rows.push({ value: item.value, key, issue: key !== null && seen.has(key) ? "duplicate" : issue });
      if (key !== null) seen.add(key);
    }
  } else if (values != null && !(isScalar(values) && values.value === null)) {
    return fail("unsupported-aliases");
  }

  const { source, newline } = frontmatter;
  // The splice always preserves the source outside the aliases value and its delimiter trivia.
  let edit: AliasSplice;
  const colon = pair?.srcToken?.sep?.find((token) => token.type === "map-value-ind");
  if (isSeq(values) && !values.flow) {
    const start = colon && colon.offset + 1;
    const last = values.items.at(-1);
    const valueEnd = isScalar(last) ? last.range?.[1] : undefined;
    if (start === undefined || valueEnd === undefined || !values.range || start > values.range[0]) return fail("unsafe-edit");
    // A block collection range may include trailing standalone comments. Stop at the last item line.
    const tail = /^(?:[\t ]*(?:#[^\r\n]*)?)(?:\r\n|\n|\r)/.exec(source.slice(valueEnd, values.range[2]));
    const end = /[\r\n]/.test(source[valueEnd - 1] ?? "") ? valueEnd : valueEnd + (tail?.[0].length ?? 0);
    edit = { start, end, prefix: " ", suffix: source.slice(start, values.range[0]).replace(/[\t ]*$/, "") };
  } else if ((isSeq(values) || isScalar(values)) && values.range && values.range[0] < values.range[1]) {
    edit = { start: values.range[0], end: values.range[1], prefix: "", suffix: "" };
  } else if (pair) {
    const start = colon ? colon.offset + 1 : isScalar(pair.key) ? pair.key.range?.[1] : undefined;
    if (start === undefined) return fail("unsafe-edit");
    const prefix = colon ? " " : ": ";
    const suffix = source[start] === "#" ? " " : "";
    edit = { start, end: start, prefix, suffix };
  } else if (map?.flow) {
    if (!map.range || source[map.range[0]] !== "{") return fail("unsafe-edit");
    const start = map.range[0] + 1;
    edit = { start, end: start, prefix: "aliases: ", suffix: map.items.length ? ", " : "" };
  } else {
    const start = map?.range?.[1] ?? source.length;
    const indent = map?.srcToken?.indent ?? 0;
    const prefix = (start && !/[\r\n]/.test(source[start - 1]!) ? newline : "") + " ".repeat(indent) + "aliases: ";
    edit = { start, end: start, prefix, suffix: newline };
  }

  const draft: NoteAliasDraft = { status: rows.length ? "ready" : pair ? "empty" : "missing", rows };
  // Verify untouched keys and values still parse from the same source, including block scalars.
  const untouched = map?.items.filter((item) => item !== pair).map(({ key, value }) => [key, value].map((node) => {
    if (!(isScalar(node) || isSeq(node) || isMap(node)) || !node.range) return null;
    return source.slice(node.range[0], node.range[1]);
  })) ?? [];
  return { draft, context: { frontmatter, edit, untouched } };
}

export function readNoteAliasDraft(body: string): NoteAliasDraft {
  return inspectAliasDraft(body).draft;
}

export function writeNoteAliasDraft(body: string, values: readonly string[]):
  { ok: true; body: string } | { ok: false; reason: AliasEditReason | "invalid-aliases" } {
  const current = inspectAliasDraft(body);
  if (current.draft.status === "unsafe") return { ok: false, reason: current.draft.reason };

  const remaining = new Map<string, number>();
  for (const { value } of current.draft.rows) remaining.set(value, (remaining.get(value) ?? 0) + 1);
  const rows = values.map((input) => {
    const alias = validateNoteAlias(input);
    const count = remaining.get(input) ?? 0;
    if (count) remaining.set(input, count - 1);
    return { ...alias, value: count ? input : alias.value, existing: count > 0 };
  });
  const seen = new Set(rows.flatMap(({ existing, key }) => existing && key !== null ? [key] : []));
  for (const { existing, key } of rows) {
    if (existing) continue;
    if (key === null || seen.has(key)) return { ok: false, reason: "invalid-aliases" };
    seen.add(key);
  }
  if (rows.length === current.draft.rows.length
    && rows.every(({ value }, index) => value === current.draft.rows[index]!.value)) return { ok: true, body };

  const serialized = `[${rows.map(({ value }) => JSON.stringify(value)).join(", ")}]`;
  let next: string;
  let originalText: string;
  if (current.context) {
    const { frontmatter: { start, textStart }, edit } = current.context;
    next = body.slice(0, start + edit.start) + edit.prefix + serialized + edit.suffix + body.slice(start + edit.end);
    originalText = body.slice(textStart);
  } else {
    const bom = body.startsWith("\uFEFF") ? "\uFEFF" : "";
    const newline = /\r\n|\n|\r/.exec(body)?.[0] ?? "\n";
    originalText = body.slice(bom.length);
    next = `${bom}---${newline}aliases: ${serialized}${newline}---${newline}${originalText}`;
  }
  const parsed = inspectAliasDraft(next);
  if (!parsed.context
    || rows.length !== parsed.draft.rows.length
    || rows.some(({ value }, index) => parsed.draft.rows[index]!.value !== value)
    || next.slice(parsed.context.frontmatter.textStart) !== originalText
    || JSON.stringify(parsed.context.untouched) !== JSON.stringify(current.context?.untouched ?? [])) {
    return { ok: false, reason: "unsafe-edit" };
  }
  return { ok: true, body: next };
}

function escapedAt(source: string, offset: number) {
  let before = offset;
  while (source[before - 1] === "\\") before--;
  return (offset - before) % 2 !== 0;
}

function parseNoteMarkdownDocument(body: string) {
  const { aliases: aliasMap, metadataError, textStart } = readMetadata(body);
  const aliases = Array.from(aliasMap.values());
  const contentStart = metadataError ? 0 : textStart;
  const source = body.slice(textStart);
  const candidates = [...source.matchAll(/\[\[([^\[\]|#\r\n]+)(?:#[^\[\]|\r\n]+)?(?:\|([^\[\]\r\n]+))?\]\]/g)]
    .filter(({ index }) => !escapedAt(source, index) && (source[index - 1] !== "!" || escapedAt(source, index - 1)));
  const links: WikiLink[] = [];
  if (!candidates.length && !/#[\p{L}\p{N}_-]/u.test(source)) {
    return { aliases, metadataError, contentStart, tags: [] as NoteTag[], tagOccurrences: [] as NoteTagOccurrence[],
      hashtagOccurrences: [] as NoteHashtagOccurrence[], hashtags: [] as NoteTag[], links };
  }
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
  const linkLabels: Range[] = [], autoLinks: Range[] = [], images: Range[] = [], htmlNodes: Range[] = [];
  const pending: PositionedNode[] = [tree];
  while (pending.length) {
    const node = pending.pop()!;
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") blocks.push({ start, end });
      if (["link", "linkReference", "image", "imageReference", "inlineCode", "html"].includes(node.type)) excluded.push({ start, end });
      if (node.type === "text") text.push({ start, end });
      if (node.type === "html") htmlNodes.push({ start, end });
      if (node.type === "link" || node.type === "linkReference") {
        (source[start] === "[" ? linkLabels : autoLinks).push({ start, end });
      }
      if (node.type === "image" || node.type === "imageReference") images.push({ start, end });
    }
    if (node.children) for (let index = node.children.length - 1; index >= 0; index--) pending.push(node.children[index]!);
  }

  const htmlRanges: Range[] = [];
  const htmlStack: Array<{ name: string; start: number }> = [];
  for (const range of htmlNodes.sort((a, b) => a.start - b.start)) {
    const token = source.slice(range.start, range.end);
    const match = /^<\s*(\/?)\s*([A-Za-z][\w:-]*)\b/u.exec(token);
    if (!match) { htmlRanges.push(range); continue; }
    const [, closing, rawName] = match;
    const name = rawName!.toLowerCase();
    if (closing) {
      let index = -1;
      for (let cursor = htmlStack.length - 1; cursor >= 0; cursor--) {
        if (htmlStack[cursor]!.name === name) { index = cursor; break; }
      }
      if (index >= 0) htmlRanges.push({ start: htmlStack.splice(index, 1)[0]!.start, end: range.end });
    } else if (!/\/\s*>$/u.test(token) && !voidHtmlTags.has(name)) {
      htmlStack.push({ name, start: range.start });
    } else htmlRanges.push(range);
  }
  for (const open of htmlStack) htmlRanges.push({ start: open.start, end: source.length });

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

  const tagCandidates: TagCandidate[] = [];
  const seenPositions = new Set<string>();
  const addTag = (label: string, start: number, safeToRewrite: boolean, legacy: boolean, reported = true, hashtagCounted = legacy) => {
    const key = noteTagKey(label), end = start + label.length + 1;
    const position = `${start}:${end}`;
    if (!key || escapedAt(body, start) || seenPositions.has(position)) return;
    seenPositions.add(position);
    tagCandidates.push({ label, key, start, end, safeToRewrite, counted: legacy, legacy, reported, hashtagCounted });
  };
  let link = 0;
  for (const range of text) {
    for (const match of source.slice(range.start, range.end).matchAll(/(?:^|[\s([{])#([\p{L}\p{N}\p{M}_-]+)/gu)) {
      const label = match[1]!;
      const start = textStart + range.start + match.index + match[0].length - label.length - 1;
      const end = start + label.length + 1;
      while (links[link] && links[link]!.end <= start) link++;
      if (links[link] && links[link]!.start < end) continue;
      const tokenStart = start - textStart;
      const tokenEnd = end - textStart;
      const isAutoLink = autoLinks.some(({ start: linkStart, end: linkEnd }) => linkStart < tokenEnd && tokenStart < linkEnd);
      const isLinkLabel = linkLabels.some(({ start: labelStart, end: labelEnd }) => labelStart <= tokenStart && tokenEnd <= labelEnd);
      const isHtml = htmlRanges.some(({ start: htmlStart, end: htmlEnd }) => htmlStart < tokenEnd && tokenStart < htmlEnd);
      addTag(label, start, !isLinkLabel && !isAutoLink && !isHtml, true, !isAutoLink,
        !isLinkLabel && !isAutoLink && !isHtml);
    }
  }

  // Image alt text is visible label content, but its Markdown delimiters and
  // surrounding destination make source replacement unsafe.
  for (const image of images) {
    const imageSource = source.slice(image.start, image.end);
    if (!imageSource.startsWith("![")) continue;
    let depth = 1, close = -1;
    for (let index = 2; index < imageSource.length; index++) {
      if (escapedAt(imageSource, index)) continue;
      if (imageSource[index] === "[") depth++;
      else if (imageSource[index] === "]" && --depth === 0) { close = index; break; }
    }
    if (close < 0) continue;
    const alt = imageSource.slice(2, close);
    for (const match of alt.matchAll(/(?:^|[\s([{])#([\p{L}\p{N}\p{M}_-]+)/gu)) {
      const label = match[1]!;
      const start = textStart + image.start + 2 + match.index + match[0].length - label.length - 1;
      addTag(label, start, false, false, false, false);
    }
  }

  tagCandidates.sort((a, b) => a.start - b.start);
  const seen = new Set<string>();
  const tags: NoteTag[] = [];
  for (const { label, key, start, end, legacy } of tagCandidates) {
    if (!legacy || seen.has(key)) continue;
    seen.add(key);
    tags.push({ label, key, start, end });
  }
  const tagOccurrences = tagCandidates.filter(({ reported }) => reported)
    .map(({ legacy, reported: _reported, ...occurrence }) => ({ ...occurrence, counted: legacy }));
  const hashtagOccurrences = tagCandidates.filter(({ hashtagCounted }) => hashtagCounted)
    .map(({ hashtagCounted: _hashtagCounted, legacy: _legacy, reported: _reported, ...occurrence }) => ({ ...occurrence, counted: true as const }));
  const hashtagKeys = new Set<string>();
  const hashtags = hashtagOccurrences.filter(({ key }) => {
    if (hashtagKeys.has(key)) return false;
    hashtagKeys.add(key);
    return true;
  }).map(({ key, label, start, end }) => ({ key, label, start, end }));
  return { aliases, metadataError, contentStart, tags, tagOccurrences, hashtagOccurrences, hashtags, links };
}

export function parseNoteTagOccurrences(body: string): NoteTagOccurrence[] {
  return parseNoteMarkdownDocument(body).tagOccurrences;
}

export function parseNoteHashtagOccurrences(body: string): NoteHashtagOccurrence[] {
  return parseNoteMarkdownDocument(body).hashtagOccurrences;
}

export function parseNoteMarkdown(body: string) {
  return parseNoteMarkdownDocument(body);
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
