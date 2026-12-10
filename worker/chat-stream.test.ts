import { describe, expect, it } from "vitest";
import { createAssistantAnswerBuffer, replaySavedToolEvents } from "./chat-stream";

describe("assistant answer stream ordering", () => {
  it("holds every model round until the tool trace is emitted", () => {
    const events: Array<{ type: string; text?: string }> = [];
    const answer = createAssistantAnswerBuffer("", true, (text) => events.push({ type: "answer", text }));

    answer.append("I will check.");
    events.push({ type: "tool" });
    answer.append(" Here is the result.");
    expect(answer.value).toBe("I will check. Here is the result.");
    expect(events).toEqual([{ type: "tool" }]);

    answer.flush();
    answer.flush();
    expect(events).toEqual([
      { type: "tool" },
      { type: "answer", text: "I will check. Here is the result." }
    ]);
  });

  it("keeps immediate token streaming when tools are unavailable", () => {
    const chunks: string[] = [];
    const answer = createAssistantAnswerBuffer("", false, (text) => chunks.push(text));
    answer.append("first");
    answer.append(" second");
    answer.flush();
    expect(chunks).toEqual(["first", " second"]);
  });

  it("waits for a tool-capable model round to end even when it requests no tool", () => {
    const chunks: string[] = [];
    const answer = createAssistantAnswerBuffer("", true, (text) => chunks.push(text));
    answer.append("No tools needed.");
    expect(chunks).toEqual([]);
    answer.flush();
    expect(chunks).toEqual(["No tools needed."]);
  });

  it("replays continuation tool events before releasing its saved answer", () => {
    const order: string[] = [];
    const answer = createAssistantAnswerBuffer("saved answer", true, () => order.push("answer"));
    const replayed: Array<{ id: string; order: number; status: string }> = [];
    replaySavedToolEvents([
      { id: "call-2", order: 2, status: "等待操作確認" },
      { id: "call-1", order: 1, status: "等待本輪授權" }
    ], (event) => order.push(event.id));
    expect(order).toEqual(["call-1", "call-2"]);
    answer.flush();
    expect(order).toEqual(["call-1", "call-2", "answer"]);
    replaySavedToolEvents([
      { id: "call-2", order: 2, status: "已建立" },
      { id: "call-1", order: 1, status: "失敗" }
    ], (event) => replayed.push(event));
    expect(replayed.map(({ status }) => status)).toEqual(["失敗", "已建立"]);
  });
});
