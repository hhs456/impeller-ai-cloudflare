import { describe, expect, it } from "vitest";
import { TOOL_CATALOG } from "./capabilities";
import { AGENT_OPERATION_CATALOG, AGENT_OPERATION_CATALOG_VERSION, buildAgentUIGuide, findAgentOperations, sanitizeAgentUIContext } from "./agent-operations";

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
  });

  it("keeps permanent deletion and credentials UI-only and proposals separate from writes", () => {
    const operation = (id: string) => AGENT_OPERATION_CATALOG.find((item) => item.id === id)!;
    for (const id of ["notes.delete", "workspaces.delete", "conversations.delete", "settings.credentials", "notes.edit-body"]) {
      expect(operation(id).mode, id).toBe("ui-guide");
      expect(operation(id).status, id).toBe("excluded");
    }
    expect(operation("notes.propose-edit").mode).toBe("agent");
    expect(operation("notes.apply-edit").mode).toBe("confirm");
    expect(operation("files.import").mode).toBe("agent");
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
    expect(guide).not.toContain("private body");
    expect(guide).not.toContain("secret");
    expect(guide).not.toContain("entire page");
  });
});
