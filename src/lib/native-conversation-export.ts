import {
  contentDisposition,
  formatConversationMarkdown,
  makeConversationExportFilename,
  type ConversationExportRow
} from "../../worker/conversation-export";

type ExportMessage = Record<string, unknown> & {
  id?: string;
  role?: string;
  content?: string;
  conversation_id?: string;
  reply_to_message_id?: string | null;
  selected_reply_id?: string | null;
  is_control?: boolean | number;
  created_at?: string | null;
};

type ConversationExport = {
  conversations?: Array<Record<string, unknown> & {
    id?: string;
    title?: string;
    subtitle?: string | null;
    note_id?: string | null;
  }>;
  messages?: ExportMessage[];
  aiCalls?: unknown[];
};

const hiddenControlMessages = new Set([
  "筆記範圍授權已逾時；原問題未使用額外筆記脈絡。",
  "一次性筆記範圍授權已使用；若未收到回覆，請重新提出問題。",
  "已取消擴大筆記檢索；原問題未使用額外筆記脈絡。",
  "筆記範圍授權已送出，無法撤回此次請求。"
]);

function isControl(message: ExportMessage) {
  return message.is_control === true || message.is_control === 1 || hiddenControlMessages.has(String(message.content ?? ""));
}

function displayTitle(conversation: NonNullable<ConversationExport["conversations"]>[number], noteTitle?: string) {
  return conversation.note_id
    ? `${noteTitle || "筆記"} · ${conversation.subtitle || conversation.title || "筆記對話"}`
    : conversation.title || "新對話";
}

export function nativeConversationExportResponse(
  data: ConversationExport,
  format: "markdown" | "json",
  noteTitle?: string
) {
  const conversation = data.conversations?.[0];
  if (!conversation) return Response.json({ error: "找不到對話。" }, { status: 404 });
  const title = displayTitle(conversation, noteTitle);
  const extension = format === "markdown" ? "md" : "json";
  const names = makeConversationExportFilename(title, extension);
  const headers = {
    "content-disposition": contentDisposition(names.filename, names.filenameStar),
    "cache-control": "no-store"
  };

  if (format === "json") {
    return Response.json(data, { headers });
  }

  const messages = data.messages ?? [];
  const byId = new Map(messages.flatMap((message) => typeof message.id === "string" ? [[message.id, message] as const] : []));
  const rows: ConversationExportRow[] = messages.flatMap((user) => {
    if (user.role !== "user" || isControl(user) || typeof user.content !== "string") return [];
    const selected = typeof user.selected_reply_id === "string" ? byId.get(user.selected_reply_id) : undefined;
    const answer = selected && selected.role === "assistant" && !isControl(selected)
      && selected.conversation_id === user.conversation_id && selected.reply_to_message_id === user.id
      ? selected : undefined;
    return [{
      role: "user",
      content: user.content,
      created_at: typeof user.created_at === "string" ? user.created_at : null,
      selected_reply_id: answer?.id ?? null,
      assistant_content: typeof answer?.content === "string" ? answer.content : null,
      assistant_created_at: typeof answer?.created_at === "string" ? answer.created_at : null,
      assistant_sources: typeof answer?.sources === "string" ? answer.sources : null,
      assistant_tool_events_json: typeof answer?.tool_events_json === "string" ? answer.tool_events_json : null,
      assistant_timeline_json: typeof answer?.timeline_json === "string" ? answer.timeline_json : null
    }];
  });
  return new Response(formatConversationMarkdown(title, rows), {
    headers: { ...headers, "content-type": "text/markdown; charset=utf-8" }
  });
}
