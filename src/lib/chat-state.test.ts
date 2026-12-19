import { describe, expect, it } from "vitest";
import { createFrameBatcher, loadAndSelectVariant, mergeEmbeddingStatuses, mergeInterruptedAssistant, mergeOlderMessages, mergeToolEvent,
  noteConversationPayload, noteProposalPayload, proposalApplicationState, resolveChatFollowState, shouldLoadReasoning, sliceReasoningSegment,
  sortToolEvents } from "./chat-state";
import type { Message, MessageVariant } from "./types";

const message = (id: string): Message => ({ id, role: "user", content: id });

describe("chat state helpers", () => {
  it("prepends only unique messages from an older cursor page", () => {
    const merged = mergeOlderMessages([message("m3"), message("m4")], [message("m1"), message("m2"), message("m3"), message("m2")]);
    expect(merged.map((item) => item.id)).toEqual(["m1", "m2", "m3", "m4"]);
  });

  it("pauses chat following on any manual upward scroll and resumes only at the actual bottom", () => {
    expect(resolveChatFollowState(true, false, true, 90, 100, 10)).toEqual({ following: false, pausedByUser: true });
    expect(resolveChatFollowState(false, true, true, 110, 90, 10)).toEqual({ following: false, pausedByUser: true });
    expect(resolveChatFollowState(false, true, true, 119, 110, 1)).toEqual({ following: true, pausedByUser: false });
    expect(resolveChatFollowState(false, false, false, 64, 64, 36)).toEqual({ following: true, pausedByUser: false });
  });

  it("syncs index status only for the same note version", () => {
    const current = [
      { id: "note-1", version: 2, embedding_status: "pending" },
      { id: "note-2", version: 4, embedding_status: "pending" }
    ];
    const next = mergeEmbeddingStatuses(current, [
      { id: "note-1", version: 2, embedding_status: "ready" },
      { id: "note-2", version: 3, embedding_status: "ready" }
    ]);
    expect(next.map((note) => note.embedding_status)).toEqual(["ready", "pending"]);
    expect(mergeEmbeddingStatuses(next, [{ id: "note-1", version: 2, embedding_status: "ready" }])).toBe(next);
  });

  it("passes pre-send note and network toggles when creating the first note conversation", () => {
    expect(noteConversationPayload("workspace", "note", false, true)).toEqual({
      workspaceId: "workspace", noteId: "note", notesEnabled: false, webEnabled: true
    });
  });

  it("includes the current proposal web toggle in the request body", () => {
    expect(noteProposalPayload("search and update", "conversation-1", 3, true)).toEqual({
      instruction: "search and update", conversationId: "conversation-1", version: 3, webEnabled: true
    });
  });

  it("loads reasoning only on first open, with retries allowed after failure", () => {
    expect(shouldLoadReasoning(false, true, undefined)).toBe(false);
    expect(shouldLoadReasoning(true, false, undefined)).toBe(false);
    expect(shouldLoadReasoning(true, true, undefined, "loading")).toBe(false);
    expect(shouldLoadReasoning(true, true, undefined, "loaded")).toBe(false);
    expect(shouldLoadReasoning(true, true, undefined, "error")).toBe(true);
  });

  it("slices each persisted reasoning range using JavaScript UTF-16 offsets", () => {
    const reasoning = "思考😀片段";
    const start = reasoning.indexOf("😀");
    expect(sliceReasoningSegment(reasoning, start, start + "😀".length)).toBe("😀");
  });

  it("updates an existing tool invocation and displays events by stable order", () => {
    const first = { id: "call-2", order: 2, name: "read_note", label: "讀取筆記", status: "呼叫中" };
    const second = { id: "call-1", order: 1, name: "search_notes", label: "搜尋筆記", status: "完成" };
    const updated = mergeToolEvent([first, second], { ...first, status: "失敗", detail: "讀取失敗" });
    expect(updated).toHaveLength(2);
    expect(updated[0]?.status).toBe("失敗");
    expect(sortToolEvents(updated).map((item) => item.id)).toEqual(["call-1", "call-2"]);
    expect(mergeToolEvent(updated, { ...first, status: "失敗", detail: "讀取失敗" })).toBe(updated);
  });

  it("restores an interrupted tool trace into refreshed history without marking it complete", () => {
    const anchor = message("user-1");
    const interrupted: Message = { id: "pending-r-assistant", role: "assistant", content: "partial",
      activity: "回答已停止", reply_to_message_id: anchor.id, tools: [
        { id: "call-2", order: 2, name: "read_note", label: "讀取筆記", status: "呼叫中" },
        { id: "call-1", order: 1, name: "search_notes", label: "搜尋筆記", status: "完成" }
      ] };
    const refreshed = [anchor, message("later-user")];
    const restored = mergeInterruptedAssistant(refreshed, interrupted);
    expect(restored.map((item) => item.id)).toEqual([anchor.id, interrupted.id, "later-user"]);
    expect(restored[1]?.activity).toBe("回答已停止");
    expect(restored[1]?.tools?.map((item) => item.id)).toEqual(["call-1", "call-2"]);
    const textOnly = mergeInterruptedAssistant(refreshed, { ...interrupted, tools: undefined });
    expect(textOnly.map((item) => item.id)).toEqual([anchor.id, interrupted.id, "later-user"]);
  });

  it("prefers the committed answer when the interrupted request completed on the server", () => {
    const anchor: Message = { ...message("user-1"), selected_reply_id: "answer-1" };
    const committed: Message = { id: "answer-1", role: "assistant", content: "complete", reply_to_message_id: anchor.id };
    const interrupted: Message = { id: "pending-r-assistant", role: "assistant", content: "partial",
      activity: "回答中斷", reply_to_message_id: anchor.id };
    const history = [anchor, committed, interrupted];
    expect(mergeInterruptedAssistant(history, interrupted, null)).toEqual([anchor, committed]);
  });

  it("keeps an interrupted reasoning-only timeline without inventing tools", () => {
    const anchor = message("user-1");
    const interrupted: Message = { id: "pending-r-assistant", role: "assistant", content: "partial",
      activity: "回答已停止", reply_to_message_id: anchor.id, timeline: [{ type: "reasoning", start: 0, end: 7 }] };
    const restored = mergeInterruptedAssistant([anchor], interrupted);
    expect(restored[1]?.timeline).toEqual([{ type: "reasoning", start: 0, end: 7 }]);
    expect(restored[1]?.tools).toEqual([]);
  });

  it("fetches a summarized answer body before changing the selected variant", async () => {
    const calls: Array<{ path: string; method?: string }> = [];
    const full = { id: "answer/full", role: "assistant" as const, content: "full answer",
      tool_events_json: JSON.stringify([{ id: "call-1", order: 1, name: "search_notes", label: "搜尋筆記", status: "完成" }]),
      timeline: [{ type: "reasoning" as const, start: 0, end: 4 }, { type: "tool" as const, toolId: "call-1" }] };
    const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
      calls.push({ path, method: init?.method });
      return (calls.length === 1 ? { message: full } : {}) as T;
    };
    const variant: MessageVariant = { id: "answer/full", summary: "summary", length: 120, has_reasoning: true };
    await expect(loadAndSelectVariant(request, "conversation", "user-turn", variant)).resolves.toEqual({ ...full,
      tools: [{ id: "call-1", order: 1, name: "search_notes", label: "搜尋筆記", status: "完成" }] });
    expect(calls).toEqual([
      { path: "/api/conversations/conversation/messages/answer%2Ffull", method: undefined },
      { path: "/api/conversations/conversation/messages/user-turn/variant", method: "PATCH" }
    ]);
  });

  it("coalesces changed stream state into one animation frame and flushes the final change", () => {
    let callback: FrameRequestCallback | undefined;
    let flushes = 0;
    const batcher = createFrameBatcher(() => { flushes++; }, (next) => { callback = next; return 7; }, () => {});
    batcher.schedule();
    batcher.schedule();
    expect(flushes).toBe(0);
    callback?.(0);
    expect(flushes).toBe(1);
    batcher.schedule();
    batcher.flush();
    expect(flushes).toBe(2);
  });

  it("distinguishes an applied proposal from one superseded by different content", () => {
    const proposal = { version: 2, body: "updated body" };
    expect(proposalApplicationState({ version: 2, body: "updated body" }, proposal)).toBe("current");
    expect(proposalApplicationState({ version: 3, body: "updated body" }, proposal)).toBe("applied");
    expect(proposalApplicationState({ version: 3, body: "other edit" }, proposal)).toBe("superseded");
  });
});
