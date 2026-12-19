import { describe, expect, it } from "vitest";
import { consumeSSEStream, createAssistantAnswerBuffer, replaySavedToolEvents } from "./chat-stream";

describe("assistant answer stream ordering", () => {
  it("streams each model delta immediately around tool events", () => {
    const events: Array<{ type: string; text?: string }> = [];
    const answer = createAssistantAnswerBuffer("", (text) => events.push({ type: "answer", text }));

    answer.append("I will check.");
    events.push({ type: "tool" });
    answer.append(" Here is the result.");
    expect(answer.value).toBe("I will check. Here is the result.");
    expect(events).toEqual([
      { type: "answer", text: "I will check." },
      { type: "tool" },
      { type: "answer", text: " Here is the result." }
    ]);
  });

  it("uses the first continuation delta to replace the displayed prefix", () => {
    const chunks: string[] = [];
    const answer = createAssistantAnswerBuffer("saved prefix", (text) => chunks.push(text), true);
    answer.append(" continued");
    answer.append(" answer");
    expect(answer.value).toBe("saved prefix continued answer");
    expect(chunks).toEqual(["saved prefix continued", " answer"]);
  });

  it("replays continuation tool events before releasing its saved answer", () => {
    const order: string[] = [];
    const answer = createAssistantAnswerBuffer("saved answer", () => order.push("answer"));
    const replayed: Array<{ id: string; order: number; status: string }> = [];
    replaySavedToolEvents([
      { id: "call-2", order: 2, status: "等待操作確認" },
      { id: "call-1", order: 1, status: "等待本輪授權" }
    ], (event) => order.push(event.id));
    expect(order).toEqual(["call-1", "call-2"]);
    answer.append(" continued");
    expect(order).toEqual(["call-1", "call-2", "answer"]);
    replaySavedToolEvents([
      { id: "call-2", order: 2, status: "已建立" },
      { id: "call-1", order: 1, status: "失敗" }
    ], (event) => replayed.push(event));
    expect(replayed.map(({ status }) => status)).toEqual(["失敗", "已建立"]);
  });
});

describe("upstream SSE framing", () => {
  it("decodes split UTF-8 and CRLF frames before recognizing the terminal signal", async () => {
    const source = 'data: {"text":"繁體中文"}\r\n\r\ndata: [DONE]\r\n\r\n';
    const bytes = new TextEncoder().encode(source);
    const chunks = Array.from({ length: bytes.length }, (_, index) => bytes.slice(index, index + 1));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        chunks.forEach((chunk) => controller.enqueue(chunk));
        controller.close();
      }
    });
    const data: string[] = [];
    await consumeSSEStream(stream.getReader(), (value) => data.push(value));
    expect(data).toEqual(['{"text":"繁體中文"}']);
  });

  it("treats EOF without the provider terminal signal as an interrupted stream", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));
        controller.close();
      }
    });
    const data: string[] = [];
    await expect(consumeSSEStream(stream.getReader(), (value) => data.push(value)))
      .rejects.toThrow("上游 SSE 串流未正常終止");
    expect(data).toEqual(['{"choices":[]}']);
  });
});
