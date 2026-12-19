import { describe, expect, it } from "vitest";
import { contentDisposition, formatConversationMarkdown, makeConversationExportFilename, type ConversationExportRow } from "./conversation-export";

function row(overrides: Partial<ConversationExportRow> = {}): ConversationExportRow {
  return {
    role: "user", content: "問題", created_at: "2026-01-01 00:00:00", selected_reply_id: "answer-1",
    assistant_content: "回答", assistant_created_at: "2026-01-01 00:00:01", assistant_sources: null,
    assistant_tool_events_json: null, assistant_timeline_json: null, ...overrides
  };
}

describe("conversation Markdown export", () => {
  it("keeps messages isolated, safe, and faithful to visible content", () => {
    const markdown = formatConversationMarkdown("測試 *對話*", [
      row({ assistant_content: "# 標題\n\n```ts\nconst value = '<b>';\n```\n<script>alert(1)</script>\n[危險](javascript:alert(1))" }),
      row({ content: "第二行\n保留換行", created_at: "2026-02-30 00:00:00", assistant_content: null, selected_reply_id: null }),
      row({ assistant_content: "```js\nreturn 1;" })
    ]);
    expect(markdown).toContain("# 測試 \\*對話\\*");
    expect(markdown).toContain("const value = '<b>';");
    expect(markdown).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(markdown).toContain("[危險](#unsafe-link-omitted)");
    expect(markdown).toContain("```");
    expect(markdown).toContain("時間：時間不明");
    expect(markdown).toContain("第二行  \n保留換行");
    expect(markdown).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(markdown).toContain("return 1;\n```\n\n---");
    expect(markdown.match(/^## 使用者$/gm)).toHaveLength(3);
    expect(markdown).not.toContain("\n## 助理\n時間：時間不明");
  });

  it("formats SQLite times as UTC and converts explicit ISO offsets", () => {
    const markdown = formatConversationMarkdown("時區", [
      row({ created_at: "2026-03-04 05:06:07", assistant_created_at: "2026-03-04T07:36:07+02:30" }),
      row({ created_at: "2026-03-04T05:06:07-03:00", assistant_content: null }),
      row({ created_at: "2026-02-30T05:06:07Z", assistant_content: null })
    ]);
    expect(markdown).toContain("時間：2026-03-04 05:06:07 UTC");
    expect(markdown).toContain("時間：2026-03-04 08:06:07 UTC");
    expect(markdown).toContain("時間：2026-03-04 08:06:07 UTC");
    expect(markdown.match(/時間：時間不明/g)).toHaveLength(1);
  });

  it("uses timeline tool order and exports only visible source and tool fields", () => {
    const markdown = formatConversationMarkdown("摘要", [row({
      assistant_content: "正文",
      assistant_sources: JSON.stringify([
        { type: "note", title: "筆記", path: "notes/a.md", excerpt: "private excerpt" },
        { type: "web", title: "網站", url: "https://example.com/a", excerpt: "private excerpt" },
        { type: "web", title: "不安全來源", url: "javascript:alert(1)" }
      ]),
      assistant_tool_events_json: JSON.stringify([
        { id: "first", order: 1, label: "先呼叫", status: "完成", detail: "第一摘要", arguments: "private arguments", result: "private result" },
        { id: "second", order: 2, label: "後呼叫", status: "略過", detail: "第二摘要" },
        { label: "損壞項目", result: "ignored" }
      ]),
      assistant_timeline_json: JSON.stringify([
        { type: "reasoning", start: 0, end: 10 }, { type: "tool", toolId: "second" }, { type: "tool", toolId: "first" }
      ])
    })]);
    expect(markdown.indexOf("後呼叫")).toBeLessThan(markdown.indexOf("先呼叫"));
    expect(markdown).toContain("[N1]");
    expect(markdown).toContain("[W1]");
    expect(markdown).toContain("[W2] 不安全來源");
    expect(markdown).toContain("https://example.com/a");
    expect(markdown).not.toContain("private excerpt");
    expect(markdown).not.toContain("private arguments");
    expect(markdown).not.toContain("private result");
    expect(markdown).not.toContain("損壞項目");
    expect(markdown).not.toContain("reasoning");
  });

  it("handles empty transcripts and safe UTF-8 filenames", () => {
    expect(formatConversationMarkdown("空對話", [])).toContain("尚無訊息");
    const date = new Date("2026-12-20T00:00:00Z");
    const names = makeConversationExportFilename("筆記 / 對話?.", "md", date);
    expect(names.filename).toBe("conversation-2026-12-20.md");
    expect(names.filenameStar).toBe("筆記 - 對話--2026-12-20.md");
    const disposition = contentDisposition(names.filename, names.filenameStar);
    expect(disposition).toContain(`filename="${names.filename}"`);
    expect(disposition).toContain("filename*=UTF-8''");
  });
});
