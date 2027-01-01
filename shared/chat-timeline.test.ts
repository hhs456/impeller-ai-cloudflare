import { describe, expect, it } from "vitest";
import { ChatTimelineBuilder, MAX_REASONING_LENGTH, parseChatTimeline } from "./chat-timeline";

describe("chat reasoning/tool timeline", () => {
  it("coalesces adjacent reasoning and keeps tool updates in one slot", () => {
    const timeline = new ChatTimelineBuilder();
    timeline.appendReasoning("thinking ");
    timeline.appendReasoning("more");
    timeline.addTool({ id: "call-1", order: 1, name: "search", label: "搜尋", status: "呼叫中" });
    timeline.addTool({ id: "call-1", order: 1, name: "search", label: "搜尋", status: "完成" });
    timeline.appendReasoning("after");
    expect(timeline.text).toBe("thinking moreafter");
    expect(timeline.timeline).toEqual([
      { type: "reasoning", start: 0, end: 13 },
      { type: "tool", toolId: "call-1" },
      { type: "reasoning", start: 13, end: 18 }
    ]);
  });

  it("trims ranges with the same UTF-16 suffix used for reasoning persistence", () => {
    const initialReasoning = "a".repeat(MAX_REASONING_LENGTH - 3);
    const timeline = new ChatTimelineBuilder(initialReasoning, [{ type: "reasoning", start: 0, end: initialReasoning.length }]);
    timeline.appendReasoning("😀z");
    expect(timeline.text).toBe(("a".repeat(MAX_REASONING_LENGTH - 3) + "😀z").slice(-MAX_REASONING_LENGTH));
    expect(timeline.text.length).toBe(MAX_REASONING_LENGTH);
    expect(timeline.timeline).toEqual([{ type: "reasoning", start: 0, end: MAX_REASONING_LENGTH }]);

    const clipped = new ChatTimelineBuilder("x".repeat(MAX_REASONING_LENGTH), [
      { type: "reasoning", start: 0, end: MAX_REASONING_LENGTH }
    ]);
    clipped.appendReasoning("tail");
    expect(clipped.timeline).toEqual([{ type: "reasoning", start: 0, end: MAX_REASONING_LENGTH }]);
  });

  it("drops malformed and out-of-range reasoning references", () => {
    expect(parseChatTimeline([
      { type: "reasoning", start: 0, end: 3 },
      { type: "reasoning", start: 2, end: 8 },
      { type: "tool", toolId: "call-1" },
      { type: "tool", toolId: "" }
    ], 4)).toEqual([
      { type: "reasoning", start: 0, end: 3 },
      { type: "tool", toolId: "call-1" }
    ]);
  });
});
