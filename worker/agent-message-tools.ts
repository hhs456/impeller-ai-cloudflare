import { hashAgentToolArguments, type AgentActionConfirmation } from "./agent-actions";
import type { Env } from "./types";

export type AgentMessageActionSnapshot = {
  messageId: string;
  oldContent: string;
  createdAt: string;
  confirmation: AgentActionConfirmation;
  descendantCount: number;
};

export async function resolveAgentMessageAction(
  env: Env, ownerId: string, conversationId: string, currentMessageId: string, requestId: string,
  toolName: string, args: Record<string, unknown>, base: AgentActionConfirmation, now = Date.now()
): Promise<AgentMessageActionSnapshot | null> {
  if (args.conversationId !== conversationId) return null;
  const messageId = typeof args.messageId === "string" ? args.messageId : "";
  const target = await env.DB.prepare(`SELECT rowid, id, content, created_at FROM messages
    WHERE id = ? AND owner_id = ? AND conversation_id = ? AND role = 'user' AND is_control = 0`)
    .bind(messageId, ownerId, conversationId).first<{ rowid: number; id: string; content: string; created_at: string }>();
  const current = await env.DB.prepare(`SELECT rowid FROM messages WHERE id = ? AND owner_id = ? AND conversation_id = ?
    AND role = 'user' AND is_control = 0`).bind(currentMessageId, ownerId, conversationId).first<{ rowid: number }>();
  if (!target || !current || target.rowid > current.rowid) return null;
  const activeOtherRequest = await env.DB.prepare(`SELECT request_id FROM chat_request_claims WHERE owner_id = ? AND conversation_id = ?
    AND request_id != ? AND state = 'processing' AND lease_until > ? LIMIT 1`)
    .bind(ownerId, conversationId, requestId, now).first();
  if (activeOtherRequest) return null;
  const after = `(created_at > ? OR (created_at = ? AND id > ?))`;
  const count = await env.DB.prepare(`SELECT COUNT(*) AS count, MIN(created_at) AS range_start, MAX(created_at) AS range_end,
      SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END) AS user_count,
      SUM(CASE WHEN role = 'assistant' THEN 1 ELSE 0 END) AS assistant_count
    FROM messages WHERE owner_id = ? AND conversation_id = ?
    AND id != ? AND (reply_to_message_id = ? OR ${after})`)
    .bind(ownerId, conversationId, currentMessageId, messageId, target.created_at, target.created_at, target.id)
    .first<{ count: number; range_start: string | null; range_end: string | null; user_count: number | null; assistant_count: number | null }>();
  const descendantCount = Number(count?.count) || 0;
  const affectedRange = descendantCount
    ? `${count?.range_start ?? "未知"} 至 ${count?.range_end ?? "未知"}（created_at、id 順序；含直接回覆）`
    : "沒有後續訊息";
  const affectedMessages = descendantCount
    ? `${descendantCount} 則訊息（使用者 ${Number(count?.user_count) || 0}、助理 ${Number(count?.assistant_count) || 0}）；範圍 ${affectedRange}`
    : affectedRange;
  const currentHash = await hashAgentToolArguments({ content: target.content });
  const newContent = toolName === "edit_user_message" ? String(args.content ?? "") : null;
  const isEdit = toolName === "edit_user_message";
  return {
    messageId, oldContent: target.content, createdAt: target.created_at, descendantCount,
    confirmation: {
      ...base,
      target: `${base.target}\n目前完整內容：\n${target.content.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ")}\n\n目前內容 SHA-256：${currentHash}`,
      impact: isEdit
        ? `會移除該訊息的回答版本及 ${affectedMessages}，再更新正文；本次指令會保留。${newContent === target.content ? "新內容與舊內容相同。" : ""}`
        : `會移除該訊息的回答版本及 ${affectedMessages}；保留原使用者訊息與本次指令。`
    }
  };
}

export async function executeAgentMessageAction(
  env: Env, ownerId: string, conversationId: string, currentMessageId: string, requestId: string,
  toolName: string, args: Record<string, unknown>, expectedConfirmation: AgentActionConfirmation
) {
  const base: AgentActionConfirmation = toolName === "edit_user_message"
    ? { actionId: "messages.edit", label: "編輯對話訊息",
      target: `對話 ${String(args.conversationId)}；訊息 ${String(args.messageId)}；新內容：\n${String(args.content ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ")}`,
      impact: "" }
    : { actionId: "messages.rollback", label: "回退對話訊息",
      target: `對話 ${String(args.conversationId)}；保留訊息 ${String(args.messageId)}`,
      impact: "" };
  const snapshot = await resolveAgentMessageAction(env, ownerId, conversationId, currentMessageId, requestId, toolName, args, base);
  if (!snapshot || snapshot.confirmation.target !== expectedConfirmation.target || snapshot.confirmation.impact !== expectedConfirmation.impact) return null;

  const messageId = snapshot.messageId;
  const after = `(created_at > ? OR (created_at = ? AND id > ?))`;
  const suffix = `SELECT id FROM messages WHERE owner_id = ? AND conversation_id = ? AND ${after} AND id != ?`;
  const guard = `EXISTS (SELECT 1 FROM messages target WHERE target.id = ? AND target.owner_id = ? AND target.conversation_id = ?
    AND target.role = 'user' AND target.content = ?) AND NOT EXISTS (
      SELECT 1 FROM chat_request_claims c WHERE c.owner_id = ? AND c.conversation_id = ? AND c.request_id != ?
        AND c.state = 'processing' AND c.lease_until > ?
    )`;
  const guardValues = [messageId, ownerId, conversationId, snapshot.oldContent, ownerId, conversationId, requestId, Date.now()];
  const suffixValues = () => [ownerId, conversationId, snapshot.createdAt, snapshot.createdAt, messageId, currentMessageId];
  const statements = [
    env.DB.prepare(`UPDATE messages SET selected_reply_id = selected_reply_id WHERE id = ? AND owner_id = ? AND conversation_id = ?
      AND role = 'user' AND ${guard}`).bind(messageId, ownerId, conversationId, ...guardValues),
    env.DB.prepare(`DELETE FROM context_consents WHERE owner_id = ? AND conversation_id = ? AND message_id != ? AND (
      message_id = ? OR assistant_message_id = ? OR message_id IN (${suffix}) OR assistant_message_id IN (${suffix})
    ) AND ${guard}`).bind(ownerId, conversationId, currentMessageId, messageId, messageId,
      ...suffixValues(), ...suffixValues(), ...guardValues),
    env.DB.prepare(`DELETE FROM agent_tool_approvals WHERE owner_id = ? AND conversation_id = ? AND message_id != ?
      AND (message_id = ? OR message_id IN (${suffix})) AND ${guard}`)
      .bind(ownerId, conversationId, currentMessageId, messageId, ...suffixValues(), ...guardValues),
    env.DB.prepare(`DELETE FROM agent_action_approvals WHERE owner_id = ? AND conversation_id = ? AND message_id != ?
      AND (message_id = ? OR message_id IN (${suffix})) AND ${guard}`)
      .bind(ownerId, conversationId, currentMessageId, messageId, ...suffixValues(), ...guardValues),
    env.DB.prepare(`DELETE FROM agent_tool_runs WHERE owner_id = ? AND conversation_id = ? AND message_id != ?
      AND (message_id = ? OR message_id IN (${suffix})) AND ${guard}`)
      .bind(ownerId, conversationId, currentMessageId, messageId, ...suffixValues(), ...guardValues),
    env.DB.prepare(`DELETE FROM chat_request_claims WHERE owner_id = ? AND conversation_id = ? AND request_id != ?
      AND (message_id = ? OR request_id = ? OR message_id IN (${suffix}) OR request_id IN (${suffix})) AND ${guard}`)
      .bind(ownerId, conversationId, requestId, messageId, messageId,
        ...suffixValues(), ...suffixValues(), ...guardValues),
    env.DB.prepare(`UPDATE agent_file_handoffs SET status = 'expired', payload_json = '', summary_json = ''
      WHERE owner_id = ? AND conversation_id = ? AND request_id != ? AND request_id IN (${suffix}) AND ${guard}`)
      .bind(ownerId, conversationId, requestId, ...suffixValues(), ...guardValues),
    env.DB.prepare(`DELETE FROM messages WHERE owner_id = ? AND conversation_id = ? AND id != ?
      AND (reply_to_message_id = ? OR ${after}) AND ${guard}`)
      .bind(ownerId, conversationId, currentMessageId, messageId,
        snapshot.createdAt, snapshot.createdAt, messageId, ...guardValues),
    toolName === "edit_user_message"
      ? env.DB.prepare(`UPDATE messages SET content = ?, selected_reply_id = NULL WHERE id = ? AND owner_id = ? AND conversation_id = ? AND ${guard}`)
        .bind(String(args.content), messageId, ownerId, conversationId, ...guardValues)
      : env.DB.prepare(`UPDATE messages SET selected_reply_id = NULL WHERE id = ? AND owner_id = ? AND conversation_id = ? AND ${guard}`)
        .bind(messageId, ownerId, conversationId, ...guardValues),
    env.DB.prepare(`UPDATE conversations SET updated_at = datetime('now') WHERE id = ? AND owner_id = ? AND ${guard}`)
      .bind(conversationId, ownerId, ...guardValues)
  ];
  const results = await env.DB.batch(statements);
  if (!results[0]?.meta.changes) return null;
  return { removedMessages: Number(results[7]?.meta.changes) || 0, updatedContent: toolName === "edit_user_message" };
}
