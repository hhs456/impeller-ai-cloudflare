import type { SimilarNoteSearch } from "../shared/agent-note-types";

export type AgentActionConfirmation = {
  actionId: string;
  label: string;
  target: string;
  impact: string;
};

export type AgentActionApprovalRow = {
  token: string;
  owner_id: string;
  conversation_id: string;
  message_id: string;
  request_id: string;
  session_key: string;
  tool_call_id: string;
  tool_name: string;
  action_id: string;
  label: string;
  arguments_hash: string;
  target: string;
  impact: string;
  status: "pending" | "approved" | "denied" | "consumed" | "expired";
  expires_at: number;
};

export type AgentActionApprovalBinding = {
  ownerId: string;
  conversationId: string;
  messageId: string;
  requestId: string;
  sessionKey: string;
  toolCallId: string;
  toolName: string;
  actionId: string;
  label: string;
  argumentsHash: string;
  target: string;
  impact: string;
};

type AgentImportFileTarget = { path: string; conflict: boolean; skip?: boolean; existingVersion?: number };

function displayValue(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return (text || "未指定").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ");
}

export function requiresAgentActionConfirmation(toolName: string) {
  return ["apply_note_edit", "update_ai_preferences", "import_notes", "transfer_notes",
    "edit_user_message", "rollback_user_message"].includes(toolName);
}

export function isReadOnlyAgentListTool(toolName: string) {
  return ["list_workspaces", "list_workspace_notes", "list_conversations"].includes(toolName);
}

export function isAgentWriteTool(toolName: string) {
  return ["create_workspace", "update_workspace", "create_conversation", "update_conversation", "update_ai_preferences",
    "create_note", "rename_note", "propose_note_edit", "apply_note_edit", "import_notes", "transfer_notes",
    "edit_user_message", "rollback_user_message", "select_answer_variant"].includes(toolName);
}

export function buildAgentActionConfirmation(
  toolName: string,
  args: Record<string, unknown>,
  noteSimilarity?: SimilarNoteSearch,
  workspaceName?: string,
  importFiles?: AgentImportFileTarget[],
  proposalPreview?: { base: string; body: string; version: number }
): AgentActionConfirmation | null {
  switch (toolName) {
    case "create_note":
      if (!noteSimilarity || noteSimilarity.status === "clear") return null;
      if (noteSimilarity.status === "similar" && noteSimilarity.hasMore) return null;
      {
        const anchor = args.anchorCurrentConversation === true ? "；並錨定目前對話" : "";
        const anchoringImpact = args.anchorCurrentConversation === true ? "建立後會將目前一般對話錨定至此筆記；" : "";
        const initialBody = typeof args.body === "string" ? args.body : `# ${String(args.path ?? "").replace(/\.md$/iu, "").split("/").at(-1)}\n\n`;
        return noteSimilarity.status === "similar" ? {
          actionId: "notes.create-similar", label: "確認後建立筆記",
          target: `工作區 ${displayValue(workspaceName ?? "指定工作區")}；新筆記 ${displayValue(args.path)}${anchor}；初始正文：\n${displayValue(initialBody)}\n可能相似項目：${noteSimilarity.candidates.map((note) => `${displayValue(note.title)}（${displayValue(note.path)}，相似度 ${note.score.toFixed(2)}，版本 V${note.version}）`).join("；")}${noteSimilarity.hasMore ? "；另有未列項目" : ""}`,
          impact: `${anchoringImpact}相似度僅是候選，不代表內容相同；核准後只新增指定路徑，不會覆寫或修改候選筆記。`
        } : {
          actionId: "notes.create-similarity-unavailable", label: "在檢查不完整時建立筆記",
          target: `工作區 ${displayValue(workspaceName ?? "指定工作區")}；新筆記 ${displayValue(args.path)}${anchor}；初始正文：\n${displayValue(initialBody)}\n相似內容檢查未完成（${noteSimilarity.reason === "unindexed-notes" ? `部分筆記尚未完成索引，共 ${noteSimilarity.pendingCount} 篇` : noteSimilarity.reason === "embedding-unavailable" ? "無法產生比對向量" : "向量搜尋無法使用"}）。`,
          impact: `${anchoringImpact}可能存在未被比對的相似筆記；只有核准此風險後才新增。寫入仍會拒絕同路徑／同標題且絕不覆寫。`
        };
      }
    case "apply_note_edit":
      if (!proposalPreview) return null;
      return {
        actionId: "notes.apply-edit", label: "套用筆記修改提案",
        target: `筆記 ${displayValue(args.noteTitle ?? args.noteId)}；提案 ${displayValue(args.proposalId)}；基礎版本 V${displayValue(proposalPreview.version)}；\n目前正文：\n${displayValue(proposalPreview.base)}\n\n套用後正文：\n${displayValue(proposalPreview.body)}`,
        impact: `將以以上完整正文取代 V${displayValue(proposalPreview.version)}；Worker 執行前會重新檢查筆記所有權與版本。`
      };
    case "update_ai_preferences":
      return {
        actionId: "preferences.update", label: "變更全域 AI 偏好",
        target: `變更後全域偏好設定：\n${JSON.stringify(args, null, 2)}`,
        impact: "變更會套用至全域偏好，可能影響後續多段對話；不會修改 API Key。"
      };
    case "import_notes":
      if (!Array.isArray(args.expectedConflicts)) return null;
      {
        const overwrite = args.conflictMode === "replace";
        const hasOverwrites = overwrite && args.expectedConflicts.length > 0;
        const files = importFiles?.map((file) => {
          const action = file.skip ? (file.existingVersion ? `略過 V${file.existingVersion}` : "略過") : file.conflict
            ? overwrite ? `覆寫 V${displayValue(file.existingVersion)}` : `略過 V${displayValue(file.existingVersion)}`
            : "新增";
          return `${displayValue(file.path)}（${action}）`;
        }).join("；") ?? "等待 Worker 驗證檔案清單";
        return {
          actionId: hasOverwrites ? "files.import-overwrite" : "files.import",
          label: hasOverwrites ? "匯入並覆寫衝突筆記" : "匯入 ZIP 筆記",
          target: `ZIP ${displayValue(args.fileName)}；檔案摘要 ${displayValue(args.fileHash)}；工作區 ${displayValue(workspaceName ?? "指定工作區")}；逐項處理：${files}`,
          impact: "單次核准只套用以上路徑與處理方式；執行前重新檢查檔案交接、工作區與衝突版本。"
        };
      }
    case "transfer_notes":
      return {
        actionId: "notes.transfer", label: "跨工作區移轉或複製筆記",
        target: `來源 ${displayValue(args.sourceWorkspaceId)} → 目標 ${displayValue(args.targetWorkspaceId)}；${args.mode === "move" ? "移轉" : "複製"}筆記／版本 ${displayValue(args.notePaths)} / ${displayValue(args.expectedVersions)}；目標衝突 ${displayValue(args.expectedConflicts)}`,
        impact: `${args.mode === "move" ? "移轉成功的筆記會從來源工作區移除" : "複製會保留來源筆記"}；目標衝突一律略過，Worker 會重新檢查連結、錨定與版本。`
      };
    case "edit_user_message":
      return {
        actionId: "messages.edit", label: "編輯對話訊息",
        target: `對話 ${displayValue(args.conversationId)}；訊息 ${displayValue(args.messageId)}；新內容：\n${displayValue(args.content)}`,
        impact: "會移除該訊息的舊回答版本與後續訊息，再以新內容重新產生回答。"
      };
    case "rollback_user_message":
      return {
        actionId: "messages.rollback", label: "回退對話訊息",
        target: `對話 ${displayValue(args.conversationId)}；保留訊息 ${displayValue(args.messageId)}`,
        impact: "會永久移除該訊息之後的回答版本及訊息；已發生的 AI 用量紀錄仍保留。"
      };
    default:
      return null;
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export async function hashAgentToolArguments(args: Record<string, unknown>) {
  const bytes = new TextEncoder().encode(canonicalJson(args));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function matchesAgentActionApproval(row: AgentActionApprovalRow | null, expected: AgentActionApprovalBinding) {
  return Boolean(row && row.owner_id === expected.ownerId && row.conversation_id === expected.conversationId
    && row.message_id === expected.messageId && row.request_id === expected.requestId
    && row.session_key === expected.sessionKey && row.tool_call_id === expected.toolCallId
    && row.tool_name === expected.toolName && row.action_id === expected.actionId && row.label === expected.label
    && row.arguments_hash === expected.argumentsHash && row.target === expected.target && row.impact === expected.impact);
}

export function isCurrentAgentActionApproval(row: AgentActionApprovalRow | null, expected: AgentActionApprovalBinding, now = Date.now()) {
  return Boolean(matchesAgentActionApproval(row, expected) && row?.status === "pending" && row.expires_at > now);
}

export function isApprovedAgentAction(row: AgentActionApprovalRow | null, expected: AgentActionApprovalBinding, now = Date.now()) {
  return Boolean(matchesAgentActionApproval(row, expected) && row?.status === "approved" && row.expires_at > now);
}

export function isExplicitAgentManagementIntent(toolName: string, userMessage: string) {
  const text = userMessage.toLocaleLowerCase();
  if (["edit_user_message", "rollback_user_message"].includes(toolName)) {
    const messageTarget = /(?:訊息|對話|回答|答案|提示|message|reply|answer|prompt)/iu.test(text);
    if (toolName === "edit_user_message") return messageTarget && /(?:編輯|修改|改寫|替換|edit|rewrite|replace)/iu.test(text);
    return messageTarget && /(?:回退|撤回|還原|rollback|revert)/iu.test(text);
  }
  if (toolName === "select_answer_variant") return /(?:選取|選擇|切換|使用|改成|select|switch|use)/iu.test(text)
    && /(?:回答|答案|版本|variant|answer|reply)/iu.test(text);
  const asksForInstructions = /(?:怎麼|如何|哪裡|要不要|該不該|可以嗎|能不能|how\s+to|where\s+(?:do|can)|should\s+i)/iu.test(text);
  if (["list_workspaces", "list_conversations"].includes(toolName)) {
    return /(?:列出|顯示|查看|有哪些|清單|目前.{0,8}有).{0,20}(?:工作區|對話)|(?:工作區|對話).{0,16}(?:清單|有哪些|列出)/u.test(userMessage)
      || /\b(?:list|show|which|what)\b.{0,30}\b(?:workspaces?|conversations?)\b/iu.test(userMessage);
  }
  if (toolName === "list_workspace_notes") return /(?:列出|顯示|查看|有哪些|清單).{0,24}(?:筆記|notes?)|(?:筆記|notes?).{0,24}(?:清單|有哪些|列出)/iu.test(userMessage)
    || /\b(?:list|show|which|what)\b.{0,30}\bnotes?\b/iu.test(userMessage);
  if (asksForInstructions) return false;
  const directAction = /(?:建立|新增|開新|開一個|建立新的|重新命名|改名|更新|修改|改寫|編輯|更改|調整|改成|改為|換成|調成|調為|調到|設成|設為|切換|啟用|停用|開啟|打開|關閉|關掉|變更|設定|保存|存成|寫成|填寫|create|rename|update|edit|change|set|enable|disable|turn\s+(?:on|off))/iu.test(text);
  if (!directAction) return false;
  if (toolName === "create_workspace") return /(?:工作區|workspace)/iu.test(text);
  if (toolName === "update_workspace") return /(?:工作區|workspace)/iu.test(text);
  if (toolName === "create_conversation") return /(?:對話|聊天|conversation|chat)/iu.test(text);
  if (toolName === "update_conversation") return /(?:對話|聊天|conversation|chat)/iu.test(text);
  if (toolName === "update_ai_preferences") return /(?:全域|預設|AI|模型|temperature|token|偏好|指示|global|default|model|settings?|instructions?)/iu.test(text);
  return false;
}

export function isExplicitAgentNoteIntent(toolName: string, userMessage: string) {
  const text = userMessage.toLocaleLowerCase();
  if (/(?:怎麼|怎樣|怎麼樣|如何|哪裡|要不要|該不該|可否|能否|是否|可以嗎|能不能|(?:可以|能)[^。！？?!\n]{0,40}(?:嗎|么|\?|？)|how\s+to|where\s+(?:do|can)|should\s+i)/iu.test(text)) return false;
  if (toolName === "create_note") return /(?:建立|新增|寫一篇|建一篇|create|write)/iu.test(text) && /(?:筆記|note)/iu.test(text);
  if (toolName === "rename_note") return /(?:(?:重新命名|改名|移動|搬移|rename|move).{0,30}(?:筆記|note)|(?:筆記|note).{0,30}(?:重新命名|改名|移動|搬移|rename|move))/iu.test(text);
  if (toolName === "apply_note_edit") return /(?:套用|批准|接受|採用|apply|accept).{0,30}(?:提案|修改|筆記|proposal)|(?:提案|修改|筆記|proposal).{0,30}(?:套用|批准|接受|採用|apply|accept)|(?:確認|就)?\s*(?:套用吧|apply\s+it)/iu.test(text);
  if (["import_notes", "preview_import"].includes(toolName)) return /(?:匯入|import)/iu.test(text) && /(?:ZIP|筆記|notes?)/iu.test(text);
  if (toolName === "export_workspace") return /(?:匯出|export)/iu.test(text) && /(?:筆記|工作區|聊天|notes?|workspace|chats?)/iu.test(text);
  if (toolName === "transfer_notes") return /(?:移轉|轉移|搬移|移動|複製|搬到|copy|move|transfer)/iu.test(text) && /(?:筆記|note)/iu.test(text);
  if (toolName === "propose_note_edit") return /(?:修改|編輯|更新|改寫|整理|edit|rewrite|update)/iu.test(text) && /(?:筆記|這篇|該篇|note)/iu.test(text);
  return false;
}

export function isExplicitNoteAnchorIntent(userMessage: string) {
  return /(?:錨定|固定|綁定|anchor).{0,20}(?:目前|這段|本|current)?\s*(?:對話|聊天|conversation)?|(?:對話|聊天|conversation).{0,20}(?:錨定|固定|綁定|anchor)/iu.test(userMessage);
}
