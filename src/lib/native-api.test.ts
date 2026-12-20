import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage: (message: string) => void = () => {};
  },
  invoke: invokeMock
}));

import { apiResponse } from "./api";
import "./native-api";

describe("native chat stream transport", () => {
  beforeEach(() => invokeMock.mockReset());

  it("adapts native channel events to the existing SSE response contract", async () => {
    invokeMock.mockImplementation(async (command: string, args?: { onEvent?: { onmessage: (value: string) => void } }) => {
      if (command !== "native_chat_stream" || !args?.onEvent) return;
      args.onEvent.onmessage("data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\n");
      args.onEvent.onmessage("event: complete\ndata: {\"messageId\":\"answer-1\"}\n\n");
      args.onEvent.onmessage("data: [DONE]\n\n");
    });

    const response = await apiResponse("/api/chat", {
      method: "POST",
      body: JSON.stringify({ requestId: "request-1" })
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(await response.text()).toContain("answer-1");
    expect(invokeMock.mock.calls.map(([command]) => command)).toContain("native_chat_stream");
    expect(invokeMock).toHaveBeenCalledOnce();
  });

  it("cancels the native request when the caller aborts", async () => {
    let finish!: () => void;
    invokeMock.mockImplementation((command: string) => {
      if (command === "native_chat_stream") return new Promise<void>((resolve) => { finish = resolve; });
      return Promise.resolve();
    });
    const controller = new AbortController();
    const response = await apiResponse("/api/chat", {
      method: "POST",
      signal: controller.signal,
      body: JSON.stringify({ requestId: "request-cancel" })
    });

    controller.abort();
    expect(invokeMock).toHaveBeenCalledWith("cancel_native_chat", { requestId: "request-cancel" });
    finish();
    await response.body?.cancel();
  });

  it("keeps native tool RPC events out of the renderer SSE stream", async () => {
    invokeMock.mockImplementation(async (command: string, args?: { onEvent?: { onmessage: (value: string) => void } }) => {
      if (command !== "native_chat_stream" || !args?.onEvent) return;
      args.onEvent.onmessage(`event: native_tool_call\ndata: ${JSON.stringify({
        requestId: "request-tool",
        toolCallId: "tool-1",
        conversationId: "conversation-1",
        targetMessageId: "request-tool",
        userContent: "how to create a note",
        conversation: {},
        toolCall: { id: "tool-1", name: "get_ui_guide", arguments: JSON.stringify({ query: "how to create a note" }) }
      })}\n\n`);
      args.onEvent.onmessage("data: [DONE]\n\n");
    });

    const response = await apiResponse("/api/chat", {
      method: "POST",
      body: JSON.stringify({ requestId: "request-tool" })
    });
    const body = await response.text();
    await Promise.resolve();
    await Promise.resolve();
    expect(body).not.toContain("native_tool_call");
    expect(invokeMock.mock.calls.map(([command]) => command)).toContain("native_tool_result");
  });
});
