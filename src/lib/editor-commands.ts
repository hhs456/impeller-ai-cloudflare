export type EditorSelection = { start: number; end: number; direction?: "forward" | "backward" | "none" };
export type EditorCommandResult = { value: string; selection: EditorSelection };
export type EditorCommand = "bold" | "italic" | "strike" | "heading" | "bulletList" | "numberedList"
  | "taskList" | "quote" | "inlineCode" | "codeBlock" | "link" | "indent" | "outdent";

type Line = { start: number; text: string; ending: string };

function markdownBodyStart(source: string) {
  const opening = /^\uFEFF?---[\t ]*(?:\r\n|\n|\r|$)/.exec(source);
  if (!opening) return 0;
  const closing = /^---[\t ]*(?:\r\n|\n|\r|$)/m.exec(source.slice(opening[0].length));
  return closing ? opening[0].length + closing.index + closing[0].length : null;
}

function lineStartAt(source: string, offset: number) {
  return source.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
}

function lineRegion(source: string, start: number, end: number) {
  const first = lineStartAt(source, start);
  const lastOffset = end > start && source[end - 1] === "\n" ? end - 1 : end;
  const last = lineStartAt(source, lastOffset);
  const newline = source.indexOf("\n", last);
  const contentEnd = newline < 0 ? source.length : newline > 0 && source[newline - 1] === "\r" ? newline - 1 : newline;
  return { start: first, end: newline < 0 ? source.length : newline + 1, lastStart: last, contentEnd };
}

function linesIn(source: string, start: number, end: number): Line[] {
  const lines: Line[] = [];
  let cursor = start;
  while (cursor < end) {
    const newline = /\r\n|\n|\r/.exec(source.slice(cursor, end));
    if (!newline) {
      lines.push({ start: cursor, text: source.slice(cursor, end), ending: "" });
      cursor = end;
      break;
    }
    const contentEnd = cursor + newline.index;
    lines.push({ start: cursor, text: source.slice(cursor, contentEnd), ending: newline[0] });
    cursor = contentEnd + newline[0].length;
  }
  if (!lines.length) lines.push({ start, text: "", ending: "" });
  return lines;
}

function linePrefix(text: string) {
  return /^[\t ]*/.exec(text)?.[0] ?? "";
}

function listPrefix(text: string) {
  return /^([\t ]*)(?:[-+*]|\d+[.)])(?:[\t ]+\[[ xX]\])?[\t ]+/.exec(text)?.[0] ?? "";
}

function transformLines(
  source: string,
  range: { start: number; end: number },
  selection: EditorSelection,
  transform: (line: string, index: number, lines: readonly Line[]) => { text: string; oldPrefix: number; newPrefix: number }
): EditorCommandResult {
  const lines = linesIn(source, range.start, range.end);
  const changes = lines.map((line, index) => ({ line, ...transform(line.text, index, lines) }));
  const replacement = changes.map(({ text, line }) => text + line.ending).join("");
  const value = source.slice(0, range.start) + replacement + source.slice(range.end);
  const mapPosition = (position: number) => {
    let shift = 0;
    for (const change of changes) {
      const contentStart = change.line.start + change.oldPrefix;
      if (position < change.line.start) break;
      if (position <= contentStart) return change.line.start + shift + change.newPrefix;
      shift += change.newPrefix - change.oldPrefix;
    }
    return position + shift;
  };
  return { value, selection: { ...selection, start: mapPosition(selection.start), end: mapPosition(selection.end) } };
}

function preserveDirection(selection: EditorSelection, start: number, end: number): EditorSelection {
  return { start, end, direction: selection.direction };
}

function wrapInline(source: string, selection: EditorSelection, prefix: string, suffix = prefix, placeholder = "文字") {
  const selected = source.slice(selection.start, selection.end);
  const content = selected || placeholder;
  const value = source.slice(0, selection.start) + prefix + content + suffix + source.slice(selection.end);
  return { value, selection: preserveDirection(selection, selection.start + prefix.length, selection.start + prefix.length + content.length) };
}

function inlineCode(source: string, selection: EditorSelection) {
  const selected = source.slice(selection.start, selection.end);
  const content = selected || "程式碼";
  const longest = Math.max(0, ...Array.from(content.matchAll(/`+/g), (match) => match[0].length));
  const fence = "`".repeat(Math.max(1, longest + 1));
  const pad = Boolean(selected && ((selected.startsWith(" ") || selected.startsWith("`"))
    || (selected.endsWith(" ") || selected.endsWith("`")))) ? " " : "";
  const prefix = fence + pad;
  const suffix = pad + fence;
  return wrapInline(source, selection, prefix, suffix, content);
}

function headingLine(text: string, level: number) {
  const indent = linePrefix(text);
  const current = /^(#{1,6})(?:[\t ]+|$)/.exec(text.slice(indent.length));
  const prefix = current ? indent.length + current[0].length : indent.length;
  if (current?.[1]?.length === level) return { text: indent + text.slice(prefix), oldPrefix: prefix, newPrefix: indent.length };
  const nextPrefix = indent + "#".repeat(level) + " ";
  return { text: nextPrefix + text.slice(prefix), oldPrefix: prefix, newPrefix: nextPrefix.length };
}

function listLine(text: string, kind: "bulletList" | "numberedList" | "taskList", number: number) {
  const indent = linePrefix(text);
  const old = listPrefix(text);
  const existing = text.slice(indent.length, old.length || undefined);
  const isBullet = /^[-+*][\t ]/.test(existing);
  const isNumbered = /^\d+[.)][\t ]/.test(existing);
  const isTask = /^[-+*][\t ]+\[[ xX]\]/.test(existing);
  const remove = kind === "bulletList" ? isBullet && !isTask
    : kind === "numberedList" ? isNumbered
      : isTask;
  if (remove) return { text: indent + text.slice(old.length), oldPrefix: old.length, newPrefix: indent.length };
  const marker = kind === "bulletList" ? "- " : kind === "numberedList" ? `${number + 1}. ` : "- [ ] ";
  const prefix = indent + marker;
  return { text: prefix + text.slice(old.length), oldPrefix: old.length, newPrefix: prefix.length };
}

function quoteLine(text: string) {
  const indent = linePrefix(text);
  const old = /^>[\t ]?/.exec(text.slice(indent.length))?.[0] ?? "";
  if (old) return { text: indent + text.slice(indent.length + old.length), oldPrefix: indent.length + old.length, newPrefix: indent.length };
  const prefix = `${indent}> `;
  return { text: prefix + text.slice(indent.length), oldPrefix: indent.length, newPrefix: prefix.length };
}

function codeBlock(source: string, selection: EditorSelection, range: { start: number; end: number }) {
  const selectedRegion = source.slice(range.start, range.end);
  const ending = /(?:\r\n|\n|\r)$/.exec(selectedRegion)?.[0] ?? "";
  const content = ending ? selectedRegion.slice(0, -ending.length) : selectedRegion;
  const placeholder = !content ? "程式碼" : content;
  const longest = Math.max(0, ...Array.from(placeholder.matchAll(/`+/g), (match) => match[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  const newline = /\r\n|\n|\r/.exec(source)?.[0] ?? "\n";
  const opening = `${fence}${newline}`;
  const replacement = `${opening}${placeholder}${newline}${fence}${ending}`;
  const value = source.slice(0, range.start) + replacement + source.slice(range.end);
  const start = range.start + opening.length;
  return { value, selection: preserveDirection(selection, start, start + placeholder.length) };
}

function insideCodeFence(source: string, start: number, end: number) {
  let fence: { character: string; length: number } | null = null;
  let cursor = 0;
  const limit = lineRegion(source, start, end).end;
  while (cursor < limit) {
    const newline = source.indexOf("\n", cursor);
    const lineEnd = newline < 0 || newline >= limit ? limit : newline;
    const line = source.slice(cursor, lineEnd).replace(/\r$/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = { character: marker[0]!, length: marker.length };
      else if (marker[0] === fence.character && marker.length >= fence.length && /^ {0,3}(?:`{3,}|~{3,})[\t ]*$/.test(line)) fence = null;
    }
    if (newline < 0 || newline >= limit) break;
    cursor = newline + 1;
  }
  return fence !== null;
}

export function canIndentMarkdown(source: string, start: number, end: number) {
  const bodyStart = markdownBodyStart(source);
  if (bodyStart === null || start < bodyStart) return false;
  if (insideCodeFence(source, start, end)) return true;
  const range = lineRegion(source, start, end);
  const lines = linesIn(source, range.start, range.end).map(({ text }) => text).filter((line) => line.trim());
  return lines.length > 0 && lines.every((line) => /^\s*(?:[-+*]|\d+[.)])(?:\s+\[[ xX]\])?\s+/.test(line));
}

export function applyEditorCommand(
  source: string,
  selection: EditorSelection,
  command: EditorCommand,
  headingLevel = 2
): EditorCommandResult {
  const start = Math.max(0, Math.min(source.length, Math.min(selection.start, selection.end)));
  const end = Math.max(start, Math.min(source.length, Math.max(selection.start, selection.end)));
  const normalized = preserveDirection(selection, start, end);
  const bodyStart = markdownBodyStart(source);
  if (bodyStart === null || start < bodyStart) return { value: source, selection: normalized };

  if (command === "bold") return wrapInline(source, normalized, "**", "**", "粗體文字");
  if (command === "italic") return wrapInline(source, normalized, "*", "*", "斜體文字");
  if (command === "strike") return wrapInline(source, normalized, "~~", "~~", "刪除文字");
  if (command === "inlineCode") return inlineCode(source, normalized);
  if (command === "link") {
    const selected = source.slice(start, end);
    const label = selected || "連結文字";
    const destination = "https://";
    const prefix = `[${label}](`;
    const suffix = ")";
    const value = source.slice(0, start) + prefix + destination + suffix + source.slice(end);
    return { value, selection: preserveDirection(normalized,
      selected ? start + prefix.length : start + 1,
      selected ? start + prefix.length + destination.length : start + 1 + label.length) };
  }

  const range = lineRegion(source, start, end);
  if (command === "codeBlock") return codeBlock(source, normalized, range);
  if (command === "indent" || command === "outdent") {
    if (!canIndentMarkdown(source, start, end)) return { value: source, selection: normalized };
    return transformLines(source, range, normalized, (line) => {
      if (command === "indent") return { text: `  ${line}`, oldPrefix: 0, newPrefix: 2 };
      const indentation = /^(?: {1,2}|\t)/.exec(line)?.[0] ?? "";
      return { text: line.slice(indentation.length), oldPrefix: indentation.length, newPrefix: 0 };
    });
  }
  if (command === "heading") return transformLines(source, range, normalized, (line) => headingLine(line, Math.min(6, Math.max(1, headingLevel))));
  if (command === "bulletList" || command === "numberedList" || command === "taskList") {
    const lines = linesIn(source, range.start, range.end);
    const nonBlank = lines.filter(({ text }) => text.trim());
    const isAlready = nonBlank.length > 0 && nonBlank.every(({ text }) => {
      const old = listPrefix(text);
      const marker = text.slice(linePrefix(text).length, old.length || undefined);
      return command === "bulletList" ? /^[-+*][\t ]/.test(marker) && !/\[[ xX]\]/.test(marker)
        : command === "numberedList" ? /^\d+[.)][\t ]/.test(marker)
          : /^[-+*][\t ]+\[[ xX]\]/.test(marker);
    });
    return transformLines(source, range, normalized, (line, index) => {
      if (isAlready) {
        const indent = linePrefix(line);
        const old = listPrefix(line);
        return { text: indent + line.slice(old.length), oldPrefix: old.length, newPrefix: indent.length };
      }
      return listLine(line, command, index);
    });
  }
  if (command === "quote") {
    const lines = linesIn(source, range.start, range.end).filter(({ text }) => text.trim());
    const isAlready = lines.length > 0 && lines.every(({ text }) => /^\s*>/.test(text));
    return transformLines(source, range, normalized, (line) => {
      if (!isAlready) return quoteLine(line);
      const indent = linePrefix(line);
      const marker = /^>[\t ]?/.exec(line.slice(indent.length))?.[0] ?? "";
      return { text: indent + line.slice(indent.length + marker.length), oldPrefix: indent.length + marker.length, newPrefix: indent.length };
    });
  }
  return { value: source, selection: normalized };
}
