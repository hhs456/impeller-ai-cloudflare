import { describe, expect, it } from "vitest";
import { getToolCapability, TOOL_CATALOG } from "./capabilities";
import { AGENT_OPERATION_CATALOG, AGENT_OPERATION_CATALOG_VERSION, buildAgentOperationDescription, buildAgentUIGuide, findAgentOperations, sanitizeAgentUIContext } from "./agent-operations";

describe("trusted Agent operation inventory", () => {
  it("has a version, unique IDs, and complete intent/target/scope/result/UI fields", () => {
    expect(AGENT_OPERATION_CATALOG_VERSION).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(new Set(AGENT_OPERATION_CATALOG.map((operation) => operation.id)).size).toBe(AGENT_OPERATION_CATALOG.length);
    for (const operation of AGENT_OPERATION_CATALOG) {
      expect(operation.intent, operation.id).toBeTruthy();
      expect(operation.target, operation.id).toBeTruthy();
      expect(operation.preconditions, operation.id).toBeTruthy();
      expect(operation.scope, operation.id).toBeTruthy();
      expect(operation.result, operation.id).toBeTruthy();
      expect(operation.desktop, operation.id).toBeTruthy();
      expect(operation.android, operation.id).toBeTruthy();
    }
  });

  it("marks only existing provider tools as currently available", () => {
    const available = AGENT_OPERATION_CATALOG.filter((operation) => operation.status === "available");
    expect(available.every((operation) => operation.toolName)).toBe(true);
    expect([...new Set(available.map((operation) => operation.toolName))].sort()).toEqual(Object.keys(TOOL_CATALOG).sort());
    expect(available.find((operation) => operation.toolName === "get_ui_guide")?.mode).toBe("ui-guide");
    for (const operation of available) {
      expect(TOOL_CATALOG[operation.toolName!], operation.id).toBeDefined();
      expect(getToolCapability(operation.toolName!), operation.id).toBe(TOOL_CATALOG[operation.toolName!]!.capability);
    }
    for (const name of Object.keys(TOOL_CATALOG)) {
      expect(available.some((operation) => operation.toolName === name), name).toBe(true);
    }
  });

  it("renders operation mode separately from implementation status", () => {
    const description = buildAgentOperationDescription();
    const workspaceListing = AGENT_OPERATION_CATALOG.find((operation) => operation.id === "workspaces.list")!;
    const noteTransfer = AGENT_OPERATION_CATALOG.find((operation) => operation.id === "notes.transfer")!;
    expect(description).toContain("模式表示 Agent 如何參與，實作狀態表示產品支援狀態");
    expect(description).toContain("筆記／建立筆記：模式 Agent 工具操作；實作狀態 已實作。工具 create_note。");
    expect(description).toContain("筆記／套用筆記提案：模式 Agent 工具操作，須逐次取得使用者確認；實作狀態 已實作。工具 apply_note_edit。");
    expect(description).toContain("筆記／直接編輯筆記正文：模式 僅提供 UI 指引，不代替使用者操作；實作狀態 Agent 排除。");
    expect(description).toContain("筆記／另存筆記副本：模式 Agent 工具操作；實作狀態 規劃中。");
    expect(description).toContain("AI 設定／管理 API 憑證：模式 僅提供 UI 指引，不代替使用者操作；實作狀態 Agent 排除。");
    expect(description).not.toContain("另存筆記副本：模式 Agent 可執行");
    expect(workspaceListing.preconditions).toContain("nextCursor 續讀");
    expect(workspaceListing.result).toContain("完整或明確標示部分清單");
    expect(noteTransfer.scope).toContain("複製只建立筆記正文副本");
    expect(noteTransfer.scope).toContain("移動錨定筆記時連同對話成組移動");
  });

  it("keeps permanent deletion and credentials UI-only and proposals separate from writes", () => {
    const operation = (id: string) => AGENT_OPERATION_CATALOG.find((item) => item.id === id)!;
    for (const id of ["notes.delete", "workspaces.delete", "conversations.delete", "settings.credentials", "notes.edit-body"]) {
      expect(operation(id).mode, id).toBe("ui-guide");
      expect(operation(id).status, id).toBe("excluded");
    }
    expect(operation("notes.propose-edit").mode).toBe("agent");
    expect(operation("notes.apply-edit").mode).toBe("confirm");
    expect(operation("files.import").mode).toBe("confirm");
    expect(operation("files.import-overwrite").mode).toBe("confirm");
  });

  it("finds relevant operations from compact Traditional Chinese queries", () => {
    expect(findAgentOperations("怎麼編輯訊息").map((item) => item.id)).toContain("messages.edit");
    expect(findAgentOperations("API Key 要去哪裡設定").map((item) => item.id)).toContain("settings.credentials");
    expect(findAgentOperations("筆記要怎麼匯入 ZIP", 2)).toHaveLength(2);
    expect(findAgentOperations("   ")).toEqual([]);
  });

  it("keeps live UI state allowlisted, minimal, and out of the returned guide when unsupported", () => {
    const context = sanitizeAgentUIContext({
      platform: "android", layout: "mobile", page: "settings", panel: "chat", settingsTab: "providers",
      workspaceName: "Personal", noteTitle: "Plan.md", conversationTitle: "Planning", anchoredNote: true,
      notesEnabled: false, webEnabled: true, hasUnsavedChanges: true,
      noteBody: "private body", apiKey: "secret", dom: "entire page"
    });
    expect(context).toEqual({ platform: "android", layout: "mobile", page: "settings", panel: "chat", settingsTab: "providers",
      workspaceName: "Personal", noteTitle: "Plan.md", conversationTitle: "Planning", anchoredNote: true,
      notesEnabled: false, webEnabled: true, hasUnsavedChanges: true });
    const guide = buildAgentUIGuide("筆記操作在哪裡", context);
    expect(guide).toContain('"catalogVersion":"1.0.0"');
    expect(guide).toContain('"platform":"android"');
    expect(guide).toContain("不代表身份、資源所有權、授權或動作已完成");
    expect(guide).not.toContain("private body");
    expect(guide).not.toContain("secret");
    expect(guide).not.toContain("entire page");
  });
});
