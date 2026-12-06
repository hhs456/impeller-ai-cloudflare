import { describe, expect, it } from "vitest";
import { createFrameBatcher, loadAndSelectVariant, mergeEmbeddingStatuses, mergeOlderMessages, noteConversationPayload, noteProposalPayload, proposalApplicationState, shouldLoadReasoning } from "./chat-state";
import type { Message, MessageVariant } from "./types";

const message = (id: string): Message => ({ id, role: "user", content: id });

describe("chat state helpers", () => {
  it("prepends only unique messages from an older cursor page", () => {
    const merged = mergeOlderMessages([message("m3"), message("m4")], [message("m1"), message("m2"), message("m3"), message("m2")]);
    expect(merged.map((item) => item.id)).toEqual(["m1", "m2", "m3", "m4"]);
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

  it("fetches a summarized answer body before changing the selected variant", async () => {
    const calls: Array<{ path: string; method?: string }> = [];
    const full = { id: "answer/full", role: "assistant" as const, content: "full answer" };
    const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
      calls.push({ path, method: init?.method });
      return (calls.length === 1 ? { message: full } : {}) as T;
    };
    const variant: MessageVariant = { id: "answer/full", summary: "summary", length: 120, has_reasoning: true };
    await expect(loadAndSelectVariant(request, "conversation", "user-turn", variant)).resolves.toEqual(full);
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
