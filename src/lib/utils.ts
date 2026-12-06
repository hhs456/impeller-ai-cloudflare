import type { DiffLine, ImportItem, Note, Source } from "./types";

export function wikiMarkdown(body: string) {
  return body.replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (_match, target: string, alias?: string) =>
    `[${alias ?? target}](wiki:${encodeURIComponent(target.trim())})`
  );
}

export function normalizeWikiTarget(value: string) {
  let decoded: string;
  try { decoded = decodeURIComponent(value); } catch { return null; }
  const target = decoded.split("#", 1)[0]?.trim().replaceAll("\\", "/") ?? "";
  const segments = target.split("/");
  if (!target || target.includes(":") || /[\u0000-\u001f\u007f]/.test(target)
    || segments.length > 12 || segments.some((segment) => !segment || segment === "." || segment === ".." || segment.startsWith(".") || segment.length > 180)) return null;
  const withoutExtension = target.replace(/\.md$/i, "");
  if (!withoutExtension) return null;
  return { target: withoutExtension, path: `${withoutExtension}.md`, title: withoutExtension.split("/").at(-1)! };
}

export function markdownTags(body: string) {
  return [...new Set([...body.matchAll(/(?:^|[\s([{])#([\p{L}\p{N}_-]+)/gu)].map((match) => match[1] ?? "").filter(Boolean))];
}

export function parseSources(input?: string | Source[]): Source[] {
  if (Array.isArray(input)) return input;
  try { return input ? (JSON.parse(input) as Source[]) : []; } catch { return []; }
}

export function formatMessageTime(value?: string) {
  if (!value) return "";
  const iso = /^\d{4}-\d{2}-\d{2}[ T]/.test(value) && !value.endsWith("Z")
    ? `${value.replace(" ", "T")}Z` : value;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-TW", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function parseSourceIds(value?: string) {
  try {
    const parsed = value ? (JSON.parse(value) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function diffPreview(before: string, after: string): DiffLine[] {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix++;
  return [
    ...oldLines.slice(0, prefix).map((text) => ({ kind: "same" as const, text })),
    ...oldLines.slice(prefix, oldLines.length - suffix).map((text) => ({ kind: "removed" as const, text })),
    ...newLines.slice(prefix, newLines.length - suffix).map((text) => ({ kind: "added" as const, text })),
    ...(suffix ? oldLines.slice(oldLines.length - suffix).map((text) => ({ kind: "same" as const, text })) : [])
  ];
}

export function diffStats(before: string, after: string) {
  const lines = diffPreview(before, after);
  return {
    added: lines.filter((line) => line.kind === "added").length,
    removed: lines.filter((line) => line.kind === "removed").length
  };
}

export type NoteTreeFolder = { kind: "folder"; name: string; path: string; notes: number; children: NoteTree[] };
export type NoteTreeLeaf = { kind: "note"; note: Note };
export type NoteTree = NoteTreeFolder | NoteTreeLeaf;

export function buildNoteTree(notes: Note[]): NoteTree[] {
  const root: NoteTreeFolder = { kind: "folder", name: "", path: "", notes: 0, children: [] };

  for (const note of notes) {
    const segments = note.path.split("/");
    let cursor = root;
    let trail = "";
    for (const segment of segments.slice(0, -1)) {
      trail = trail ? `${trail}/${segment}` : segment;
      let next = cursor.children.find((child): child is NoteTreeFolder => child.kind === "folder" && child.path === trail);
      if (!next) {
        next = { kind: "folder", name: segment, path: trail, notes: 0, children: [] };
        cursor.children.push(next);
      }
      cursor = next;
      cursor.notes += 1;
    }
    cursor.children.push({ kind: "note", note });
  }

  const sort = (folder: NoteTreeFolder) => {
    folder.children.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      if (a.kind === "folder" && b.kind === "folder") return a.name.localeCompare(b.name);
      if (a.kind === "note" && b.kind === "note") return a.note.path.localeCompare(b.note.path);
      return 0;
    });
    folder.children.forEach((child) => { if (child.kind === "folder") sort(child); });
  };
  sort(root);
  return root.children;
}

export function noteDepth(note: Note) {
  return note.path.split("/").length - 1;
}

export function folderOf(path: string) {
  const segments = path.split("/");
  return segments.length > 1 ? segments.slice(0, -1).join("/") : "";
}

export function fileNameOf(path: string) {
  return path.split("/").at(-1) ?? path;
}

export function titleFromPath(path: string) {
  return fileNameOf(path).replace(/\.md$/i, "") || "新筆記";
}

export function countWords(text: string) {
  const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
  const latin = text.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, " ")
    .split(/\s+/).filter((word) => /[a-z0-9]/i.test(word)).length;
  return cjk + latin;
}

export function formatCount(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(value);
}

export function formatPrice(value: string | null) {
  if (!value) return null;
  const rate = Number(value);
  if (!Number.isFinite(rate)) return value;
  if (rate === 0) return "免費";
  const perMillion = rate * 1_000_000;
  return `$${perMillion < 1 ? perMillion.toFixed(2) : perMillion.toFixed(perMillion < 10 ? 1 : 0)} / 1M`;
}

export function parseUtc(value?: string) {
  if (!value) return null;
  const normalized = value.includes("T") || value.includes("Z") ? value : `${value.replace(" ", "T")}Z`;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function relativeTime(value?: string) {
  const date = parseUtc(value);
  if (!date) return "";
  const seconds = Math.round((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return "剛剛";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分鐘前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小時前`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} 天前`;
  return date.toLocaleDateString("zh-TW", { year: "numeric", month: "short", day: "numeric" });
}

export function importConflicts(items: ImportItem[]) {
  return items.filter((item) => item.conflict);
}

export function initialsOf(email: string) {
  const local = email.split("@")[0] ?? email;
  return local.slice(0, 2).toUpperCase() || "U";
}

export function modelShortName(modelId: string) {
  const tail = modelId.split("/").at(-1) ?? modelId;
  return tail.replace(/[-_]/g, " ");
}

export const isMac = typeof navigator !== "undefined"
  ? /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)
  : false;

export const modKeyLabel = isMac ? "⌘" : "Ctrl";
