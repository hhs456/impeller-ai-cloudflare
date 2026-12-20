import { normalizeNotePath } from "../worker/domain";
import { isMap, isScalar, isSeq, parseDocument, visit } from "yaml";
import { noteTagKey } from "./note-markdown";

export const TAG_DESCRIPTION_MAX_BYTES = 128 * 1024;

export function validateTagName(input: unknown, maxCodePoints = Number.POSITIVE_INFINITY) {
  if (typeof input !== "string") return null;
  const label = input.trim();
  const key = label.startsWith("#") ? null : noteTagKey(label);
  if (!key || [...label].length > maxCodePoints) return null;
  return { key, label };
}

export function parseTagPageMarkdown(markdown: string, expectedId?: string): {
  id: string; name: string; aliases: string[]; description: string;
} | null {
  const opening = /^---[\t ]*(\r\n|\n|\r)/.exec(markdown);
  if (!opening) return null;
  const end = /^---[\t ]*(?:\r\n|\n|\r|$)/m.exec(markdown.slice(opening[0].length));
  if (!end) return null;
  const source = markdown.slice(opening[0].length, opening[0].length + end.index);
  const document = parseDocument(source, { schema: "core" });
  if (document.errors.length || document.warnings.length) return null;
  let hasAlias = false;
  visit(document, { Alias: () => { hasAlias = true; return visit.BREAK; } });
  if (hasAlias || !isMap(document.contents) || document.contents.anchor || document.contents.tag) return null;
  const allowed = new Set(["kind", "schema", "id", "name", "tag_aliases"]);
  const values = new Map<string, unknown>();
  for (const pair of document.contents.items) {
    if (!isScalar(pair.key) || pair.key.anchor || pair.key.tag || typeof pair.key.value !== "string"
      || !allowed.has(pair.key.value) || values.has(pair.key.value)) return null;
    const key = pair.key.value;
    const value = pair.value;
    if (key === "tag_aliases") {
      if (!isSeq(value) || value.anchor || value.tag) return null;
      const aliases: string[] = [];
      for (const item of value.items) {
        if (!isScalar(item) || typeof item.value !== "string" || item.anchor || item.tag) return null;
        aliases.push(item.value);
      }
      values.set(key, aliases);
    } else {
      if (!isScalar(value) || value.anchor || value.tag) return null;
      values.set(key, value.value);
    }
  }
  if (values.get("kind") !== "impeller-tag" || values.get("schema") !== 1
    || typeof values.get("id") !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(values.get("id") as string)
    || (expectedId && values.get("id") !== expectedId)) return null;
  const name = validateTagName(values.get("name"));
  const aliases = values.get("tag_aliases");
  if (!name || name.label !== values.get("name") || !Array.isArray(aliases) || aliases.length > 64) return null;
  const seen = new Set([name.key]);
  for (const alias of aliases) {
    const valid = validateTagName(alias);
    if (!valid || valid.label !== alias || seen.has(valid.key)) return null;
    seen.add(valid.key);
  }
  const description = markdown.slice(opening[0].length + end.index + end[0].length);
  if (new TextEncoder().encode(description).byteLength > TAG_DESCRIPTION_MAX_BYTES) return null;
  return { id: values.get("id") as string, name: name.label, aliases, description };
}

export function classifyImportArchivePath(originalName: string): { kind: "markdown"; path: string } | { kind: "unsupported" } | { kind: "unsafe" } {
  const archivePath = originalName.replaceAll("\\", "/");
  const segments = archivePath.split("/");
  if (archivePath.startsWith("/") || archivePath.includes(":") || archivePath.includes("\0")
    || segments.some((part) => !part || part === "." || part === "..") || segments.length > 12) return { kind: "unsafe" };
  if (!archivePath.toLowerCase().endsWith(".md")) return { kind: "unsupported" };
  const path = normalizeNotePath(archivePath);
  return path ? { kind: "markdown", path } : { kind: "unsafe" };
}

export function inspectZipCentralDirectory(buffer: ArrayBuffer): "duplicate" | "unsupported" | null {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const earliest = Math.max(0, bytes.length - 22 - 0xffff);
  let end = -1;
  for (let offset = bytes.length - 22; offset >= earliest; offset--) {
    if (view.getUint32(offset, true) === 0x06054b50
      && offset + 22 + view.getUint16(offset + 20, true) === bytes.length) { end = offset; break; }
  }
  if (end < 0) return null;
  const disk = view.getUint16(end + 4, true);
  const centralDisk = view.getUint16(end + 6, true);
  const diskEntries = view.getUint16(end + 8, true);
  const entryCount = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  if (disk || centralDisk || diskEntries !== entryCount) return "unsupported";
  if (entryCount === 0xffff || offset === 0xffffffff) return "unsupported";
  const names = new Set<string>();
  for (let index = 0; index < entryCount; index++) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) return null;
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > end) return null;
    const name = Array.from(bytes.subarray(nameStart, nameEnd), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (names.has(name)) return "duplicate";
    names.add(name);
    offset = nameEnd + extraLength + commentLength;
  }
  return null;
}
