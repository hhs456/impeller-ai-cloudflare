import type { ChatTimelineEntry, ToolEvent } from "../src/lib/types";

export const MAX_REASONING_LENGTH = 20_000;

export function parseChatTimeline(value: unknown, reasoningLength: number): ChatTimelineEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: ChatTimelineEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry.type === "reasoning" && Number.isInteger(entry.start) && Number.isInteger(entry.end)
      && Number(entry.start) >= 0 && Number(entry.end) > Number(entry.start)
      && Number(entry.end) <= reasoningLength) {
      entries.push({ type: "reasoning", start: Number(entry.start), end: Number(entry.end) });
    } else if (entry.type === "tool" && typeof entry.toolId === "string" && entry.toolId.length > 0 && entry.toolId.length <= 100) {
      entries.push({ type: "tool", toolId: entry.toolId });
    }
  }
  return entries;
}

export class ChatTimelineBuilder {
  private entries: ChatTimelineEntry[];
  private reasoning: string;

  constructor(reasoning = "", timeline: unknown = []) {
    this.reasoning = reasoning.slice(-MAX_REASONING_LENGTH);
    this.entries = parseChatTimeline(timeline, this.reasoning.length);
  }

  get text() { return this.reasoning; }
  get timeline() { return this.entries; }

  appendReasoning(text: string) {
    if (!text) return false;
    const previousLength = this.reasoning.length;
    const appended = `${this.reasoning}${text}`;
    const dropped = Math.max(0, appended.length - MAX_REASONING_LENGTH);
    this.reasoning = appended.slice(dropped);
    this.entries = this.entries.flatMap((entry): ChatTimelineEntry[] => {
      if (entry.type !== "reasoning") return [entry];
      const start = Math.max(0, entry.start - dropped);
      const end = Math.min(this.reasoning.length, entry.end - dropped);
      return end > start ? [{ type: "reasoning", start, end }] : [];
    });
    const last = this.entries.at(-1);
    if (last?.type === "reasoning" && last.end === previousLength - dropped) {
      this.entries[this.entries.length - 1] = { type: "reasoning", start: last.start, end: this.reasoning.length };
    } else {
      this.entries.push({ type: "reasoning", start: Math.max(0, previousLength - dropped), end: this.reasoning.length });
    }
    return true;
  }

  addTool(event: ToolEvent) {
    if (!event.id || this.entries.some((entry) => entry.type === "tool" && entry.toolId === event.id)) return false;
    this.entries.push({ type: "tool", toolId: event.id });
    return true;
  }
}
