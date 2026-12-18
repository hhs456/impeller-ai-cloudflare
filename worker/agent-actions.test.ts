import { describe, expect, it } from "vitest";
import {
  buildAgentActionConfirmation, hashAgentToolArguments, isAgentWriteTool, isApprovedAgentAction, isCurrentAgentActionApproval,
  isExplicitAgentManagementIntent, isExplicitAgentNoteIntent, isExplicitNoteAnchorIntent, isReadOnlyAgentListTool,
  matchesAgentActionApproval, requiresAgentActionConfirmation,
  type AgentActionApprovalBinding, type AgentActionApprovalRow
} from "./agent-actions";

const binding: AgentActionApprovalBinding = {
  ownerId: "owner-1", conversationId: "conversation-1", messageId: "message-1", requestId: "request-1",
  sessionKey: "session-1", toolCallId: "call-1", toolName: "apply_note_edit", actionId: "notes.apply-edit", label: "套用筆記修改提案",
  argumentsHash: "a".repeat(64), target: "筆記 A.md；提案 p1；基礎版本 4", impact: "套用已檢視的提案"
};

const approval: AgentActionApprovalRow = {
  token: "single-use-token", owner_id: "owner-1", conversation_id: "conversation-1", message_id: "message-1",
  request_id: "request-1", session_key: "session-1", tool_call_id: "call-1", tool_name: "apply_note_edit",
  action_id: "notes.apply-edit", label: "套用筆記修改提案", arguments_hash: "a".repeat(64), target: "筆記 A.md；提案 p1；基礎版本 4",
  impact: "套用已檢視的提案", status: "pending", expires_at: 6000
};

describe("Agent action confirmation binding", () => {
  it("creates deterministic confirmations only for registered write actions", () => {
    expect(buildAgentActionConfirmation("apply_note_edit", { noteTitle: "A.md", proposalId: "p1", expectedVersion: 4 },
      undefined, undefined, undefined, { base: "old", body: "new", version: 4 }))
      .toMatchObject({ actionId: "notes.apply-edit", label: "套用筆記修改提案", target: expect.stringContaining("基礎版本 V4") });
    expect(buildAgentActionConfirmation("unknown_tool", {})).toBeNull();
    expect(buildAgentActionConfirmation("rollback_user_message", { conversationId: "c1", messageId: "m1" })?.impact)
      .toContain("永久移除");
    const instructions = "private but non-secret instruction ".repeat(30);
    expect(buildAgentActionConfirmation("update_ai_preferences", { systemInstructions: instructions })?.target).toContain(instructions);
    expect(buildAgentActionConfirmation("edit_user_message", { conversationId: "c1", messageId: "m1", content: instructions })?.target)
      .toContain(instructions);
    const newImport = buildAgentActionConfirmation("import_notes", { conflictMode: "skip", fileName: "notes.zip", fileHash: "hash",
      workspaceId: "w1", expectedConflicts: [] }, undefined, "研究工作區", [{ path: "Folder/New.md", conflict: false }]);
    expect(newImport).toMatchObject({ actionId: "files.import", label: "匯入 ZIP 筆記" });
    expect(newImport?.target).toContain("Folder/New.md（新增）");
    expect(newImport?.target).toContain("工作區 研究工作區");
    expect(newImport?.impact).toContain("單次核准");
    expect(buildAgentActionConfirmation("import_notes", { conflictMode: "replace", fileName: "notes.zip", fileHash: "hash",
      workspaceId: "w1", expectedConflicts: [] }, undefined, "研究工作區", [{ path: "Folder/New.md", conflict: false }]))
      .toMatchObject({ actionId: "files.import", label: "匯入 ZIP 筆記" });
    const overwriteImport = buildAgentActionConfirmation("import_notes", { conflictMode: "replace", fileName: "notes.zip", fileHash: "hash",
      workspaceId: "w1", expectedConflicts: ["Plan.md@3"] }, undefined, "研究工作區", [
      { path: "New.md", conflict: false }, { path: "Plan.md", conflict: true, existingVersion: 3 }
    ]);
    expect(overwriteImport?.target).toContain("Plan.md（覆寫 V3）");
    expect(overwriteImport?.target).toContain("New.md（新增）");
    const candidateReview = { status: "similar" as const, candidates: [
      { id: "n1", path: "Docs/Plan.md", title: "Plan", version: 4, score: 0.934 }
    ], hasMore: false };
    const similar = buildAgentActionConfirmation("create_note", { path: "Docs/New-plan.md", workspaceId: "internal-id" }, candidateReview, "研究工作區");
    expect(similar).toMatchObject({ actionId: "notes.create-similar", label: "確認後建立筆記" });
    expect(similar?.target).toContain("工作區 研究工作區");
    expect(similar?.target).not.toContain("internal-id");
    expect(similar?.target).toContain("Plan（Docs/Plan.md，相似度 0.93，版本 V4）");
    expect(similar?.impact).toContain("不會覆寫或修改候選筆記");
    expect(buildAgentActionConfirmation("create_note", { path: "Docs/New-plan.md" }, { ...candidateReview, hasMore: true }, "研究工作區")).toBeNull();
    const unavailable = buildAgentActionConfirmation("create_note", { path: "Docs/New.md" }, {
      status: "unavailable", reason: "unindexed-notes", pendingCount: 3
    });
    expect(unavailable?.actionId).toBe("notes.create-similarity-unavailable");
    expect(unavailable?.target).toContain("部分筆記尚未完成索引，共 3 篇");
    expect(unavailable?.impact).toContain("核准此風險後才新增");
    expect(buildAgentActionConfirmation("create_note", { path: "Docs/New.md" }, { status: "clear" })).toBeNull();
    const longContent = "full note body ".repeat(80);
    const creation = buildAgentActionConfirmation("create_note", { path: "Docs/New.md", body: longContent, anchorCurrentConversation: true }, {
      status: "similar", candidates: [{ id: "n1", path: "Docs/Plan.md", title: "Plan", version: 1, score: 0.9 }], hasMore: false
    });
    expect(creation?.target).toContain(longContent);
    expect(creation?.target).toContain("並錨定目前對話");
    expect(creation?.impact).toContain("目前一般對話錨定至此筆記");
    const proposal = buildAgentActionConfirmation("apply_note_edit", { noteTitle: "Plan", proposalId: "p1", expectedVersion: 3 },
      undefined, undefined, undefined, { base: "old body", body: "new body", version: 3 });
    expect(proposal?.target).toContain("目前正文：\nold body\n\n套用後正文：\nnew body");
  });

  it("separates read-only list tools from writes and marks mandatory confirmations", () => {
    expect(isReadOnlyAgentListTool("list_workspace_notes")).toBe(true);
    expect(isReadOnlyAgentListTool("update_workspace")).toBe(false);
    expect(requiresAgentActionConfirmation("transfer_notes")).toBe(true);
    expect(requiresAgentActionConfirmation("create_note")).toBe(false);
    expect(isAgentWriteTool("update_conversation")).toBe(true);
    expect(isAgentWriteTool("search_notes")).toBe(false);
  });

  it("hashes exact arguments independent of JSON key order", async () => {
    const first = await hashAgentToolArguments({ noteId: "n1", expectedVersion: 4, body: "new body" });
    const reordered = await hashAgentToolArguments({ body: "new body", noteId: "n1", expectedVersion: 4 });
    const changed = await hashAgentToolArguments({ body: "different body", noteId: "n1", expectedVersion: 4 });
    expect(first).toMatch(/^[a-f0-9]{64}$/u);
    expect(reordered).toBe(first);
    expect(changed).not.toBe(first);
  });

  it("binds pending and approved confirmations to identity, request, tool, target, and content", () => {
    expect(matchesAgentActionApproval(approval, binding)).toBe(true);
    expect(isCurrentAgentActionApproval(approval, binding, 5000)).toBe(true);
    expect(isCurrentAgentActionApproval(approval, binding, 6000)).toBe(false);
    expect(isApprovedAgentAction(approval, binding, 5000)).toBe(false);
    expect(matchesAgentActionApproval({ ...approval, owner_id: "owner-2" }, binding)).toBe(false);
    expect(matchesAgentActionApproval({ ...approval, conversation_id: "conversation-2" }, binding)).toBe(false);
    expect(matchesAgentActionApproval({ ...approval, message_id: "message-2" }, binding)).toBe(false);
    expect(matchesAgentActionApproval({ ...approval, session_key: "session-2" }, binding)).toBe(false);
    expect(matchesAgentActionApproval({ ...approval, request_id: "request-2" }, binding)).toBe(false);
    expect(matchesAgentActionApproval({ ...approval, tool_call_id: "call-2" }, binding)).toBe(false);
    expect(matchesAgentActionApproval({ ...approval, tool_name: "other_tool" }, binding)).toBe(false);
    expect(matchesAgentActionApproval({ ...approval, label: "other label" }, binding)).toBe(false);
    expect(matchesAgentActionApproval({ ...approval, arguments_hash: "b".repeat(64) }, binding)).toBe(false);
    expect(matchesAgentActionApproval({ ...approval, target: "other target" }, binding)).toBe(false);
    expect(matchesAgentActionApproval({ ...approval, impact: "other impact" }, binding)).toBe(false);
    expect(matchesAgentActionApproval({ ...approval, action_id: "other action" }, binding)).toBe(false);
  });

  it("rejects denied, consumed, and expired approvals instead of permitting replay", () => {
    expect(isCurrentAgentActionApproval({ ...approval, status: "denied" }, binding, 5000)).toBe(false);
    expect(isCurrentAgentActionApproval({ ...approval, status: "consumed" }, binding, 5000)).toBe(false);
    expect(isApprovedAgentAction({ ...approval, status: "consumed" }, binding, 5000)).toBe(false);
    expect(isApprovedAgentAction({ ...approval, status: "approved" }, binding, 6000)).toBe(false);
    expect(isApprovedAgentAction({ ...approval, status: "approved" }, binding, 5000)).toBe(true);
  });

  it("requires explicit management commands and allows explicit list questions", () => {
    expect(isExplicitAgentManagementIntent("create_workspace", "幫我建立一個工作區叫研究" )).toBe(true);
    expect(isExplicitAgentManagementIntent("update_conversation", "把這個對話的筆記工具關掉")).toBe(true);
    expect(isExplicitAgentManagementIntent("update_ai_preferences", "如何變更預設模型？")).toBe(false);
    expect(isExplicitAgentManagementIntent("create_workspace", "如何建立工作區？")).toBe(false);
    expect(isExplicitAgentManagementIntent("list_workspaces", "我有哪些工作區？")).toBe(true);
    expect(isExplicitAgentManagementIntent("list_conversations", "列出這個工作區的對話")).toBe(true);
    expect(isExplicitAgentManagementIntent("edit_user_message", "把這則訊息改寫成：新的內容")).toBe(true);
    expect(isExplicitAgentManagementIntent("rollback_user_message", "回退這則訊息及後續內容")).toBe(true);
  });

  it("requires explicit note writes and separate explicit anchoring intent", () => {
    expect(isExplicitAgentNoteIntent("create_note", "幫我建立一篇筆記叫研究計畫")).toBe(true);
    expect(isExplicitAgentNoteIntent("rename_note", "把筆記 Plan.md 重新命名為 Roadmap.md")).toBe(true);
    expect(isExplicitAgentNoteIntent("apply_note_edit", "套用剛才的筆記修改提案")).toBe(true);
    expect(isExplicitAgentNoteIntent("apply_note_edit", "確認套用吧")).toBe(true);
    expect(isExplicitAgentNoteIntent("preview_import", "請先預覽剛才選取的 ZIP，再匯入")).toBe(true);
    expect(isExplicitAgentNoteIntent("transfer_notes", "把 Plan.md 筆記複製到研究工作區")).toBe(true);
    expect(isExplicitAgentNoteIntent("create_note", "如何建立一篇筆記？")).toBe(false);
    expect(isExplicitNoteAnchorIntent("建立筆記並錨定目前對話")).toBe(true);
    expect(isExplicitNoteAnchorIntent("建立筆記")).toBe(false);
    expect(isExplicitAgentNoteIntent("rename_note", "將研究計畫筆記移動到產品規劃資料夾")).toBe(true);
    expect(isExplicitAgentNoteIntent("transfer_notes", "如何移動這篇筆記？")).toBe(false);
    expect(isExplicitAgentNoteIntent("transfer_notes", "可以把筆記移動到研究工作區嗎？")).toBe(false);
    expect(isExplicitAgentNoteIntent("transfer_notes", "能不能移動這篇筆記？")).toBe(false);
  });

  it("recognizes direct transfer requests phrased as moving a note", () => {
    expect(isExplicitAgentNoteIntent("transfer_notes", "將「研究/計畫.md」這篇筆記移動到「產品規劃」工作區")).toBe(true);
  });
});
