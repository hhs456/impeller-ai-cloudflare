import { describe, expect, it } from "vitest";
import { nativeConversationExportResponse } from "./native-conversation-export";

function exportData(): {
  conversations: Array<{ id: string; title: string; subtitle: string; note_id: string | null }>;
  messages: Array<Record<string, unknown>>;
  aiCalls: Array<Record<string, unknown>>;
} {
  return {
    conversations: [{ id: "chat-1", title: "對話", subtitle: "", note_id: null }],
    messages: [
      { id: "user-1", conversation_id: "chat-1", role: "user", content: "問題", created_at: "2026-01-01 00:00:00", selected_reply_id: "answer-1" },
      { id: "answer-1", conversation_id: "chat-1", role: "assistant", content: "可見回答", created_at: "2026-01-01 00:00:01", reply_to_message_id: "user-1", reasoning: "不得匯出" },
      { id: "answer-alt", conversation_id: "chat-1", role: "assistant", content: "未選版本", reply_to_message_id: "user-1" },
      { id: "control", conversation_id: "chat-1", role: "assistant", content: "已取消擴大筆記檢索；原問題未使用額外筆記脈絡。", is_control: 1 }
    ],
    aiCalls: [{ id: "usage-1", input_tokens: 10 }]
  };
}

describe("native conversation export", () => {
  it("exports visible turns only in Markdown and leaves raw JSON intact", async () => {
    const markdown = nativeConversationExportResponse(exportData(), "markdown");
    expect(markdown.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(markdown.headers.get("cache-control")).toBe("no-store");
    const body = await markdown.text();
    expect(body).toContain("問題");
    expect(body).toContain("可見回答");
    expect(body).not.toContain("不得匯出");
    expect(body).not.toContain("未選版本");
    expect(body).not.toContain("已取消擴大");

    const raw = nativeConversationExportResponse(exportData(), "json");
    expect(raw.headers.get("content-disposition")).toContain(".json");
    await expect(raw.json()).resolves.toEqual(exportData());
  });

  it("handles empty transcripts, invalid timestamps, and note display titles", async () => {
    const data = exportData();
    data.conversations[0]!.note_id = "note-1";
    data.conversations[0]!.subtitle = "章節";
    data.messages = [{ id: "user-1", conversation_id: "chat-1", role: "user", content: "內容", created_at: "2026-02-30 00:00:00" }];
    const response = nativeConversationExportResponse(data, "markdown", "父筆記");
    const body = await response.text();
    expect(body).toContain("# 父筆記 · 章節");
    expect(body).toContain("時間：時間不明");

    const empty = nativeConversationExportResponse({ conversations: [{ title: "空" }], messages: [] }, "markdown");
    await expect(empty.text()).resolves.toContain("尚無訊息");
  });
});
