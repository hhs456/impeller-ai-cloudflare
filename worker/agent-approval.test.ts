import { describe, expect, it } from "vitest";
import { isCurrentAgentApproval, type AgentApprovalRow } from "./agent-approval";

const approval: AgentApprovalRow = {
  token: "unguessable-token", owner_id: "owner-1", conversation_id: "conversation-1", message_id: "message-1",
  request_id: "request-1", session_key: "session-1", capability: "notes", status: "pending", expires_at: 6000
};
const expected = { ownerId: "owner-1", conversationId: "conversation-1", messageId: "message-1", requestId: "request-1", sessionKey: "session-1" };

describe("single-use Agent approval binding", () => {
  it("accepts only the matching live pending owner, conversation, message, request, and session", () => {
    expect(isCurrentAgentApproval(approval, expected, 5000)).toBe(true);
    expect(isCurrentAgentApproval({ ...approval, owner_id: "owner-2" }, expected, 5000)).toBe(false);
    expect(isCurrentAgentApproval({ ...approval, conversation_id: "conversation-2" }, expected, 5000)).toBe(false);
    expect(isCurrentAgentApproval({ ...approval, message_id: "message-2" }, expected, 5000)).toBe(false);
    expect(isCurrentAgentApproval({ ...approval, request_id: "request-2" }, expected, 5000)).toBe(false);
    expect(isCurrentAgentApproval({ ...approval, session_key: "session-2" }, expected, 5000)).toBe(false);
  });

  it("rejects expired and already-used approvals", () => {
    expect(isCurrentAgentApproval(approval, expected, 6000)).toBe(false);
    expect(isCurrentAgentApproval({ ...approval, status: "approved" }, expected, 5000)).toBe(false);
    expect(isCurrentAgentApproval({ ...approval, status: "denied" }, expected, 5000)).toBe(false);
  });
});
