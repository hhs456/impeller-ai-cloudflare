import type { ApprovalCapability } from "./capabilities";

export type AgentApprovalRow = {
  token: string;
  owner_id: string;
  conversation_id: string;
  message_id: string;
  request_id: string;
  session_key: string;
  capability: ApprovalCapability;
  status: string;
  expires_at: number;
};

export function isCurrentAgentApproval(
  approval: AgentApprovalRow | null,
  expected: { ownerId: string; conversationId: string; messageId: string; requestId: string; sessionKey: string },
  now = Date.now()
) {
  return Boolean(approval && approval.status === "pending" && approval.expires_at > now
    && approval.owner_id === expected.ownerId && approval.conversation_id === expected.conversationId
    && approval.message_id === expected.messageId && approval.request_id === expected.requestId
    && approval.session_key === expected.sessionKey && ["notes", "web"].includes(approval.capability));
}
