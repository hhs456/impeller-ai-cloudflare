import { parseChatTimeline } from "./chat-timeline";
import type { ChatTimelineEntry } from "../src/lib/types";

export type ConversationExportRow = {
  role: "user";
  content: string;
  created_at: string | null;
  selected_reply_id: string | null;
  assistant_content: string | null;
  assistant_created_at: string | null;
  assistant_sources: string | null;
  assistant_tool_events_json: string | null;
  assistant_timeline_json: string | null;
};

type VisibleTool = { id?: string; order?: number; label: string; status: string; detail?: string };
type VisibleSource = { type: "note" | "web"; title: string; path?: string; url?: string };

function validCalendarDate(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function formatUtcTimestamp(value: string | null | undefined) {
  if (typeof value !== "string") return "時間不明";
  const sqlite = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(value);
  let timestamp: number;
  if (sqlite) {
    const [, yearText, monthText, dayText, hourText, minuteText, secondText, fraction = ""] = sqlite;
    const year = Number(yearText), month = Number(monthText), day = Number(dayText);
    const hour = Number(hourText), minute = Number(minuteText), second = Number(secondText);
    if (!validCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) return "時間不明";
    timestamp = Date.UTC(year, month - 1, day, hour, minute, second, Number(`0.${fraction}`) * 1000);
  } else {
    const iso = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/i.exec(value);
    if (!iso) return "時間不明";
    const [, yearText, monthText, dayText, hourText, minuteText, secondText, , offset] = iso;
    const year = Number(yearText), month = Number(monthText), day = Number(dayText);
    const hour = Number(hourText), minute = Number(minuteText), second = Number(secondText);
    if (!validCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) return "時間不明";
    if (offset !== "Z" && offset !== "z") {
      const offsetHour = Number(offset.slice(1, 3)), offsetMinute = Number(offset.slice(4, 6));
      if (offsetHour > 23 || offsetMinute > 59) return "時間不明";
    }
    timestamp = Date.parse(value);
  }
  if (!Number.isFinite(timestamp)) return "時間不明";
  return `${new Date(timestamp).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

function escapeMarkdownText(value: string) {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[\\`*_{}\[\]()#+\-.!>|]/g, "\\$&").replace(/</g, "&lt;");
}

function plainTextBody(value: string) {
  return value.split("\n").map(escapeMarkdownText).join("  \n");
}

function parseSources(value: string | null): VisibleSource[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item): VisibleSource[] => {
      if (!item || typeof item !== "object") return [];
      const source = item as Record<string, unknown>;
      if ((source.type !== "note" && source.type !== "web") || typeof source.title !== "string") return [];
      return [{ type: source.type, title: source.title,
        ...(typeof source.path === "string" ? { path: source.path } : {}),
        ...(typeof source.url === "string" ? { url: source.url } : {}) }];
    });
  } catch { return []; }
}

function parseTools(value: string | null): VisibleTool[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item): VisibleTool[] => {
      if (!item || typeof item !== "object") return [];
      const tool = item as Record<string, unknown>;
      if (typeof tool.label !== "string" || typeof tool.status !== "string") return [];
      return [{ label: tool.label, status: tool.status,
        ...(typeof tool.id === "string" ? { id: tool.id } : {}),
        ...(typeof tool.order === "number" && Number.isFinite(tool.order) ? { order: tool.order } : {}),
        ...(typeof tool.detail === "string" ? { detail: tool.detail } : {}) }];
    });
  } catch { return []; }
}

function parseTimeline(value: string | null): ChatTimelineEntry[] {
  if (!value) return [];
  try { return parseChatTimeline(JSON.parse(value), Number.MAX_SAFE_INTEGER); } catch { return []; }
}

function safeWebUrl(value: string | undefined) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}

function escapeRawHtml(value: string) {
  return value.replace(/(`+)[^`]*?\1|<!--([\s\S]*?)-->|<!DOCTYPE\s+[^>]*>|<\/?[A-Za-z][^>]*>/gi, (tag) => {
    if (tag.startsWith("`")) return tag;
    if (/^<https?:\/\/[^\s>]+>$/i.test(tag)) return tag;
    return tag.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  });
}

function isSafeMarkdownDestination(destination: string) {
  const value = destination.replace(/^<|>$/g, "").replace(/\\([\\`*_{}\[\]()#+\-.!>|])/g, "$1");
  if (/^(?:https?:|mailto:|tel:)/i.test(value)) return safeWebUrl(value) !== null || /^(?:mailto:|tel:)/i.test(value);
  return !/^[a-z][a-z\d+.-]*:/i.test(value) && !value.startsWith("\\\\");
}

function secureMarkdownLinks(value: string) {
  value = value.replace(/(!?\[[^\]\n]*\])\(([^)\n]*(?:\([^()\n]*\)[^()\n]*)*)\)/g,
    (whole, label: string, inside: string) => {
      const destination = /^(?:<[^>]*>|(?:\\.|[^\s])+)/.exec(inside)?.[0];
      return !destination || isSafeMarkdownDestination(destination) ? whole : `${label}(#unsafe-link-omitted${inside.slice(destination.length)})`;
    });
  const inline = value.replace(/(!?\[[^\]\n]*\])\(\s*(<[^>\n]*>|(?:\\.|[^)\s])+)\s*([^)]*)\)/g,
    (whole, label: string, destination: string, rest: string) => isSafeMarkdownDestination(destination)
      ? whole : `${label}(#unsafe-link-omitted${rest.trim() ? ` ${rest.trim()}` : ""})`);
  return inline.replace(/^(\s{0,3}\[[^\]\n]+\]:\s*)(<[^>\n]*>|\S+)(.*)$/gm,
    (whole, prefix: string, destination: string, suffix: string) => isSafeMarkdownDestination(destination)
      ? whole : `${prefix}#unsafe-link-omitted${suffix}`);
}

function safeAssistantMarkdown(value: string) {
  let inFence: { marker: string; length: number } | null = null;
  const lines = value.split("\n").map((originalLine) => {
    const line = inFence ? originalLine : escapeRawHtml(originalLine);
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      const marker = fence[0]!;
      if (!inFence) inFence = { marker, length: fence.length };
      else if (inFence.marker === marker && fence.length >= inFence.length) inFence = null;
      return line;
    }
    if (inFence) return line;
    return line.replace(/(`+)[^`]*?\1|!?\[[^\]\n]*\]\(([^)\n]*(?:\([^()\n]*\)[^()\n]*)*)\)/g,
      (span) => span.startsWith("`") ? span : secureMarkdownLinks(span))
      .replace(/^(\s{0,3}\[[^\]\n]+\]:\s*)(<[^>\n]*>|\S+)(.*)$/,
        (whole, prefix: string, destination: string, suffix: string) => isSafeMarkdownDestination(destination)
          ? whole : `${prefix}#unsafe-link-omitted${suffix}`);
  });
  const unclosedFence = inFence as { marker: string; length: number } | null;
  if (unclosedFence) lines.push(unclosedFence.marker.repeat(unclosedFence.length));
  return lines.join("\n");
}

function toolSummaryLines(row: ConversationExportRow) {
  const tools = parseTools(row.assistant_tool_events_json);
  const timeline = parseTimeline(row.assistant_timeline_json);
  const ordered = timeline.length
    ? timeline.flatMap((entry) => {
      if (entry.type !== "tool") return [];
      const tool = tools.find((item) => item.id === entry.toolId);
      return [tool ?? { label: "工具狀態已無法恢復", status: "" }];
    })
    : tools.map((tool, index) => ({ tool, index }))
      .sort((left, right) => (left.tool.order ?? Number.POSITIVE_INFINITY) - (right.tool.order ?? Number.POSITIVE_INFINITY) || left.index - right.index)
      .map(({ tool }) => tool);
  return ordered.map((tool) => `- **${escapeMarkdownText(tool.label).replace(/\n/g, " ")}**${tool.status ? `：${escapeMarkdownText(tool.status).replace(/\n/g, " ")}` : ""}${tool.detail ? `\n  - ${escapeMarkdownText(tool.detail).replace(/\n/g, " ")}` : ""}`);
}

function sourceSummaryLines(value: string | null) {
  const counters = { note: 0, web: 0 };
  return parseSources(value).map((source) => {
    const prefix = source.type === "note" ? "N" : "W";
    counters[source.type]++;
    const title = escapeMarkdownText(source.title);
    if (source.type === "note") return `- [${prefix}${counters.note}] ${title}（${escapeMarkdownText(source.path ?? "筆記")}）`;
    const url = safeWebUrl(source.url);
    return `- [${prefix}${counters.web}] ${url ? `[${title}](<${url}>)` : title}${url ? `：<${url}>` : ""}`;
  });
}

export function formatConversationMarkdown(title: string, rows: ConversationExportRow[]) {
  const sections = rows.flatMap((row) => {
    const user = [`## 使用者`, `時間：${formatUtcTimestamp(row.created_at)}`, "", plainTextBody(row.content)];
    const assistantContent = row.assistant_content;
    const toolLines = toolSummaryLines(row);
    const sourceLines = sourceSummaryLines(row.assistant_sources);
    const assistant = assistantContent === null ? [] : [
      "## 助理", `時間：${formatUtcTimestamp(row.assistant_created_at)}`, "",
      assistantContent ? safeAssistantMarkdown(assistantContent) : "（空回覆）",
      ...((toolLines.length || sourceLines.length) ? [
        ...(toolLines.length ? ["", "### 工具摘要", ...toolLines] : []),
        ...(sourceLines.length ? ["", "### 引用來源", ...sourceLines] : [])
      ] : [])
    ];
    return [...user, ...(assistant.length ? ["", ...assistant] : []), "", "---", ""];
  });
  return `# ${escapeMarkdownText(title)}\n\n${sections.length ? sections.join("\n").trimEnd() : "尚無訊息"}\n`;
}

export function makeConversationExportFilename(title: string, extension: "md" | "json", exportedAt = new Date()) {
  const date = exportedAt.toISOString().slice(0, 10);
  const fallback = `conversation-${date}`;
  const clean = (value: string) => Array.from(value.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, "-")
    .replace(/[.\s]+$/u, "").trim()).slice(0, 100).join("");
  const cleanTitle = clean(title);
  const asciiCandidate = clean(title.replace(/[^\x20-\x7e]/g, "-")).replace(/[-_]{2,}/g, "-");
  const asciiTitle = /[A-Za-z0-9]/.test(asciiCandidate) ? asciiCandidate : "";
  return {
    filename: `${asciiTitle ? `${asciiTitle}-${date}` : fallback}.${extension}`,
    filenameStar: `${cleanTitle ? `${cleanTitle}-${date}` : fallback}.${extension}`
  };
}

export function contentDisposition(filename: string, filenameStar: string) {
  const encoded = encodeURIComponent(filenameStar).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${filename}"; filename*=UTF-8''${encoded}`;
}
