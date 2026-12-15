import { normalizeWikiTarget, parseNoteMarkdown } from "../../shared/note-markdown";

type SourceRange = { start: number; end: number };
type MarkdownNode = {
  type: string;
  value?: string;
  lang?: string | null;
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: { hName?: string; hProperties?: Record<string, string> };
  children?: MarkdownNode[];
};

export type MarkdownSourceOffsets = {
  markdown: string;
  original: string;
  offsets: Int32Array;
};

export function toTextareaOffset(source: string, offset: number) {
  let normalized = offset;
  for (let index = 0; index < offset; index++) {
    if (source[index] === "\r" && source[index + 1] === "\n") normalized--;
  }
  return normalized;
}

export function toSourceOffset(source: string, textareaOffset: number) {
  let offset = 0;
  for (let sourceOffset = 0; sourceOffset < source.length;) {
    if (offset === textareaOffset) return sourceOffset;
    if (source[sourceOffset] === "\r" && source[sourceOffset + 1] === "\n") sourceOffset += 2;
    else sourceOffset++;
    offset++;
  }
  return source.length;
}

function wikiLabelRange(body: string, link: { start: number; end: number; label: string }): SourceRange | null {
  const raw = body.slice(link.start, link.end);
  const pipe = raw.indexOf("|", 2);
  let start = link.start + 2;
  let end = link.end - 2;
  if (pipe >= 0) start = link.start + pipe + 1;
  else {
    const anchor = raw.indexOf("#", 2);
    if (anchor >= 0) end = link.start + anchor;
    while (start < end && /\s/.test(body[start]!)) start++;
    while (end > start && /\s/.test(body[end - 1]!)) end--;
  }
  return body.slice(start, end) === link.label ? { start, end } : null;
}

export function wikiMarkdownWithSourceOffsets(
  body: string,
  parsed = parseNoteMarkdown(body)
): MarkdownSourceOffsets {
  const chunks: string[] = [];
  const offsets: number[] = [parsed.contentStart];
  let length = 0;
  const appendDirect = (start: number, end: number) => {
    const value = body.slice(start, end);
    chunks.push(value);
    offsets[length] = start;
    for (let index = 1; index <= value.length; index++) offsets[length + index] = start + index;
    length += value.length;
  };
  const appendGenerated = (value: string) => {
    chunks.push(value);
    for (let index = 0; index < value.length; index++) offsets[length + index + 1] = -1;
    length += value.length;
  };
  const appendLabel = (label: string, sourceStart: number) => {
    offsets[length] = sourceStart;
    for (let index = 0; index < label.length; index++) {
      const character = label[index]!;
      if (/[\\`*_{}\[\]()<>#!~|&]/.test(character)) {
        chunks.push("\\");
        offsets[length + 1] = sourceStart + index;
        length++;
      }
      chunks.push(character);
      offsets[length + 1] = sourceStart + index + 1;
      length++;
    }
  };

  let cursor = parsed.contentStart;
  for (const link of parsed.links) {
    const normalized = normalizeWikiTarget(link.target);
    const labelRange = wikiLabelRange(body, link);
    if (!normalized || !labelRange) continue;
    appendDirect(cursor, link.start);
    const encoded = encodeURIComponent(link.target).replace(/[()]/g, (character) => character === "(" ? "%28" : "%29");
    appendGenerated("[");
    appendLabel(link.label, labelRange.start);
    appendGenerated(`](wiki:${encoded})`);
    cursor = link.end;
  }
  appendDirect(cursor, body.length);
  return { markdown: chunks.join(""), original: body, offsets: Int32Array.from(offsets) };
}

function isEscapable(character: string | undefined) {
  const code = character?.charCodeAt(0) ?? 0;
  return (code >= 33 && code <= 47) || (code >= 58 && code <= 64)
    || (code >= 91 && code <= 96) || (code >= 123 && code <= 126);
}

function entityEnd(raw: string, start: number) {
  const end = raw.indexOf(";", start + 1);
  if (end < 0 || end - start > 40) return -1;
  return /^&(?:#[xX][\da-fA-F]+|#\d+|[A-Za-z][A-Za-z\d]+);$/.test(raw.slice(start, end + 1)) ? end + 1 : -1;
}

function decodedEntity(raw: string) {
  const value = raw.slice(1, -1);
  if (value.startsWith("#")) {
    const hexadecimal = value[1]?.toLowerCase() === "x";
    const code = Number.parseInt(value.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\uFFFD";
    return String.fromCodePoint(code);
  }
  const common: Record<string, string> = {
    amp: "&", AMP: "&", lt: "<", LT: "<", gt: ">", GT: ">", quot: "\"", QUOT: "\"", apos: "'",
    nbsp: "\u00a0", copy: "\u00a9", COPY: "\u00a9", reg: "\u00ae", REG: "\u00ae", trade: "\u2122",
    hellip: "\u2026", mdash: "\u2014", ndash: "\u2013", laquo: "\u00ab", raquo: "\u00bb",
    ldquo: "\u201c", rdquo: "\u201d", lsquo: "\u2018", rsquo: "\u2019", bull: "\u2022", euro: "\u20ac"
  };
  return common[value] ?? null;
}

function textBoundaries(raw: string, value: string): number[] | null {
  const result = [0];
  let rawOffset = 0;
  let valueOffset = 0;
  while (rawOffset < raw.length) {
    if (raw[rawOffset] === "\\" && isEscapable(raw[rawOffset + 1])) {
      rawOffset += 2;
      valueOffset++;
      result.push(rawOffset);
      continue;
    }
    if (raw[rawOffset] === "&") {
      const end = entityEnd(raw, rawOffset);
      if (end > 0) {
        const decoded = decodedEntity(raw.slice(rawOffset, end));
        if (!decoded || value.slice(valueOffset, valueOffset + decoded.length) !== decoded) return null;
        for (let index = 1; index <= decoded.length; index++) result.push(index === decoded.length ? end : rawOffset);
        valueOffset += decoded.length;
        rawOffset = end;
        continue;
      }
    }
    if (raw[rawOffset] !== value[valueOffset]) return null;
    rawOffset++;
    valueOffset++;
    result.push(rawOffset);
  }
  return valueOffset === value.length && result.length === value.length + 1 ? result : null;
}

function inlineCodeBoundaries(raw: string, value: string) {
  const opening = /^`+/.exec(raw)?.[0].length ?? 0;
  const closing = /`+$/.exec(raw)?.[0].length ?? 0;
  if (!opening || opening !== closing || raw.length < opening + closing) return null;
  let start = opening;
  let end = raw.length - closing;
  const content = raw.slice(start, end);
  if (content.startsWith(" ") && content.endsWith(" ") && /[^ ]/.test(content)) { start++; end--; }
  const result = [start];
  let rawOffset = start;
  let valueOffset = 0;
  while (rawOffset < end && valueOffset < value.length) {
    if (raw[rawOffset] === "\r" || raw[rawOffset] === "\n") {
      if (raw[rawOffset] === "\r" && raw[rawOffset + 1] === "\n") rawOffset += 2;
      else rawOffset++;
      if (value[valueOffset] !== " ") return null;
    } else {
      if (raw[rawOffset] !== value[valueOffset]) return null;
      rawOffset++;
    }
    valueOffset++;
    result.push(rawOffset);
  }
  return rawOffset === end && valueOffset === value.length ? result : null;
}

function blockCodeBoundaries(raw: string, value: string) {
  const opening = /^ {0,3}(`{3,}|~{3,})[^\r\n]*(\r\n|\n|\r)/.exec(raw);
  if (!opening) return null;
  let closeStart = Math.max(raw.lastIndexOf("\n"), raw.lastIndexOf("\r")) + 1;
  if (closeStart === raw.length) {
    closeStart = Math.max(raw.lastIndexOf("\n", closeStart - 2), raw.lastIndexOf("\r", closeStart - 2)) + 1;
  }
  const closingLine = raw.slice(closeStart).replace(/[\r\n]+$/, "");
  const fence = opening[1]!;
  const fenceCharacter = fence[0] === String.fromCharCode(96) ? String.fromCharCode(96) : "~";
  if (!new RegExp("^ {0,3}" + fenceCharacter + "{" + fence.length + ",}[\\t ]*$").test(closingLine)) return null;
  const contentStart = opening[0].length;
  let contentEnd = closeStart;
  let content = raw.slice(contentStart, contentEnd);
  let normalized = content.replace(/\r\n|\r/g, "\n");
  if (normalized !== value && normalized.endsWith("\n") && normalized.slice(0, -1) === value) {
    contentEnd -= content.endsWith("\r\n") ? 2 : 1;
    content = raw.slice(contentStart, contentEnd);
    normalized = content.replace(/\r\n|\r/g, "\n");
  }
  if (normalized !== value) return null;
  const result = [contentStart];
  let rawOffset = contentStart;
  for (let valueOffset = 0; valueOffset < value.length; valueOffset++) {
    if (raw[rawOffset] === "\r" && raw[rawOffset + 1] === "\n") rawOffset += 2;
    else rawOffset++;
    result.push(rawOffset);
  }
  return rawOffset === contentEnd ? result : null;
}

function nodeRange(node: MarkdownNode): SourceRange | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined || end < start ? null : { start, end };
}

function sourceRangeForGenerated(source: MarkdownSourceOffsets, range: SourceRange): SourceRange | null {
  let start: number | null = null;
  let end: number | null = null;
  for (let index = range.start; index < range.end; index++) {
    const value = source.offsets[index];
    if (value !== undefined && value >= 0) { start = value; break; }
  }
  for (let index = range.end; index > range.start; index--) {
    const value = source.offsets[index];
    if (value !== undefined && value >= 0) { end = value; break; }
  }
  return start === null || end === null || end < start ? null : { start, end };
}

export function mapMarkdownNodeOffsets(
  source: MarkdownSourceOffsets,
  node: MarkdownNode,
  blockRange?: SourceRange | null
) {
  const range = nodeRange(node);
  if (!range || !node.value) return { offsets: null, block: blockRange ?? null };
  const raw = source.markdown.slice(range.start, range.end);
  const boundaries = node.type === "text" ? textBoundaries(raw, node.value)
    : node.type === "inlineCode" ? inlineCodeBoundaries(raw, node.value)
      : node.type === "code" ? blockCodeBoundaries(raw, node.value) : null;
  const mapped = boundaries?.map((offset) => {
    const value = source.offsets[range.start + offset];
    return value !== undefined && value >= 0 ? value : null;
  });
  return {
    offsets: mapped && mapped.every((offset): offset is number => offset !== null) ? mapped : null,
    block: blockRange ?? sourceRangeForGenerated(source, range)
  };
}

function sourceProperties(source: MarkdownSourceOffsets, node: MarkdownNode, block?: SourceRange | null) {
  const mapped = mapMarkdownNodeOffsets(source, node, block);
  const properties: Record<string, string> = { className: "md-source-leaf" };
  const offsets = mapped.offsets;
  if (offsets?.length) {
    const linear = offsets.every((offset, index) => offset === offsets[0]! + index);
    if (linear) properties["data-source-start"] = String(offsets[0]);
    else properties["data-source-offsets"] = JSON.stringify(offsets);
  }
  if (mapped.block) {
    properties["data-source-block-start"] = String(mapped.block.start);
    properties["data-source-block-end"] = String(mapped.block.end);
  }
  return properties;
}

const blockTypes = new Set(["blockquote", "heading", "listItem", "paragraph", "tableCell"]);

export function markdownSourceMarkerPlugin(source: MarkdownSourceOffsets) {
  return () => (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode, inheritedBlock: SourceRange | null = null) => {
      const ownRange = nodeRange(node);
      const currentBlock = blockTypes.has(node.type) && ownRange
        ? sourceRangeForGenerated(source, ownRange) : inheritedBlock;
      if (node.type === "inlineCode" || node.type === "code") {
        node.data = { ...node.data, hProperties: { ...node.data?.hProperties, ...sourceProperties(source, node, currentBlock) } };
      }
      if (!node.children) return;
      for (let index = 0; index < node.children.length; index++) {
      const child = node.children[index]!;
        if (child.type === "text") {
          node.children[index] = {
            type: "sourceText",
            position: child.position,
            data: { hName: "span", hProperties: sourceProperties(source, child, currentBlock) },
            children: [child]
          };
        } else {
          visit(child, currentBlock);
          if (child.type === "code" && child.lang) {
            child.data = { ...child.data, hProperties: {
              ...child.data?.hProperties,
              className: `language-${child.lang} md-source-leaf`
            } };
          }
        }
      }
    };
    visit(tree);
  };
}
