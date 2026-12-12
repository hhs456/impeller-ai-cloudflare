import { describe, expect, it } from "vitest";
import { APPLICATION_VERSION, buildCapabilityDescription, CAPABILITY_CATALOG, detectExplicitCapabilityIntents, needsCapabilityConsent, nextConsentPosition, TOOL_CATALOG, updateCapabilitySystemPrompt, validateToolArguments } from "./capabilities";

describe("Agent capability catalog", () => {
  it("limits created note content to available sources and forbids invented facts", () => {
    const description = TOOL_CATALOG.create_note!.function.description;
    expect(description).toContain("本輪已授權且實際取得的筆記／網頁來源");
    expect(description).toContain("不得補造事實");
    expect(description).toContain("相似內容候選須逐次確認");
    expect(description).toContain("預設不錨定");
  });

  it("supports an optional cursor for listing all workspaces", () => {
    const tool = TOOL_CATALOG.list_workspaces!.function;
    expect(tool.description).toContain("nextCursor，必須原樣傳入 cursor 續讀");
    expect(tool.parameters.properties).toHaveProperty("cursor");
    expect(tool.parameters.required).not.toContain("cursor");
  });

  it("describes transfer groups and the note-only copy behavior", () => {
    const description = TOOL_CATALOG.transfer_notes!.function.description;
    expect(description).toContain("移動錨定筆記時連同錨定對話一起移動");
    expect(description).toContain("複製只建立筆記正文副本，不複製對話");
    expect(description).toContain("連結影響");
  });

  it("describes every provider tool and maps it to a known capability", () => {
    for (const [name, tool] of Object.entries(TOOL_CATALOG)) {
      expect(tool.function.name).toBe(name);
      expect(CAPABILITY_CATALOG[tool.capability].label).toBeTruthy();
      expect(tool.function.parameters).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it("reports toggle, credential, and model support truthfully", () => {
    const supported = buildCapabilityDescription({ notesEnabled: false, webEnabled: true, supportsTools: true, hasAnchor: false, tavilyConfigured: false });
    expect(supported).toContain("本對話開關關閉");
    expect(supported).toContain("目前不可用（網路搜尋需先設定 Tavily 憑證）");
    expect(supported).toContain("不宣稱人格、情感或持久自我意識");
    expect(supported).toContain("search_notes");
    expect(supported).toContain("介面指引");
    expect(supported).toContain("get_ui_guide");
    const unsupported = buildCapabilityDescription({ notesEnabled: true, webEnabled: false, supportsTools: false, hasAnchor: true, tavilyConfigured: true });
    expect(unsupported).toContain("不能執行多步 Agent");
    expect(unsupported).toContain("無法查詢可信 UI 目錄或即時狀態");
    expect(unsupported).toContain("無法執行互動式多步工具或筆記修改提案");
  });

  it("includes trusted runtime metadata without identifying the developer", () => {
    const prompt = buildCapabilityDescription({ notesEnabled: true, webEnabled: false, supportsTools: true,
      hasAnchor: true, tavilyConfigured: false, applicationVersion: APPLICATION_VERSION,
      modelId: "provider/model-id", modelName: "Catalog Model Name", permittedWorkspaceCount: 2 });
    expect(prompt).toContain(`應用版本 ${APPLICATION_VERSION}`);
    expect(prompt).toContain('本輪模型 ID "provider/model-id"，模型目錄名稱 "Catalog Model Name"');
    expect(prompt).toContain("Worker 已驗證 2 個此對話允許的自有工作區");
    expect(prompt).toContain("已驗證登入者是本軟體開發者");
    expect(prompt).not.toContain("email");
    expect(prompt).not.toContain("owner ID");

    const unknown = buildCapabilityDescription({ notesEnabled: false, webEnabled: false, supportsTools: false,
      hasAnchor: false, tavilyConfigured: false, applicationVersion: null, modelId: null, modelName: null });
    expect(unknown).toContain("應用版本 未知");
    expect(unknown).toContain('本輪模型 ID "未知"，模型目錄名稱 "未知"');
    expect(unknown).toContain("tool calling 不支援");
  });

  it("instructs the Agent to ground created note content in current sources", () => {
    const prompt = buildCapabilityDescription({ notesEnabled: true, webEnabled: true, supportsTools: true,
      hasAnchor: false, tavilyConfigured: true });
    expect(prompt).toContain("建立筆記只使用使用者提供、本輪對話或本輪已授權且實際取得的筆記／網頁來源");
    expect(prompt).toContain("引用檢索來源時只使用本輪提供的 [N#]/[W#]");
    expect(prompt).toContain("相似內容或索引檢查不完整必須逐次確認");
    expect(prompt).toContain("工作區清單若有 nextCursor，原樣續讀至 hasMore 為 false");
    expect(prompt).toContain("明確表示清單不完整");
  });

  it("requests consent only for clear tool intent, not topic mentions", () => {
    expect(detectExplicitCapabilityIntents("請調閱 X 筆記全文，再搜尋網路查最新資訊").map((item) => item.capability))
      .toEqual(["notes", "web"]);
    expect(detectExplicitCapabilityIntents("幫我找一下工作區筆記")).toHaveLength(1);
    expect(detectExplicitCapabilityIntents("幫我建立筆記 Plan.md").map((item) => item.capability)).toEqual(["notes"]);
    expect(detectExplicitCapabilityIntents("把 Plan.md 筆記重新命名").map((item) => item.capability)).toEqual(["notes"]);
    expect(detectExplicitCapabilityIntents("將研究計畫筆記移動到產品規劃工作區")).toMatchObject([
      { capability: "notes", purpose: "依你的要求移轉或複製指定筆記" }
    ]);
    expect(detectExplicitCapabilityIntents("如何移動這篇筆記到產品規劃工作區")).toEqual([]);
    expect(detectExplicitCapabilityIntents("套用剛才的筆記修改提案").map((item) => item.capability)).toEqual(["notes"]);
    expect(detectExplicitCapabilityIntents("確認套用吧").map((item) => item.capability)).toEqual(["notes"]);
    expect(detectExplicitCapabilityIntents("我在想筆記整理和網路資訊的差異")).toEqual([]);
    expect(detectExplicitCapabilityIntents("這個主題最近有什麼變化？")).toEqual([]);
  });

  it("requires consent only while the toggle is off and this turn is neither approved nor denied", () => {
    const request = "請調閱 X 筆記全文";
    expect(needsCapabilityConsent("notes", request, { enabled: false, approved: false, denied: false })).toBe(true);
    expect(needsCapabilityConsent("notes", request, { enabled: true, approved: false, denied: false })).toBe(false);
    expect(needsCapabilityConsent("notes", request, { enabled: false, approved: true, denied: false })).toBe(false);
    expect(needsCapabilityConsent("notes", request, { enabled: false, approved: false, denied: true })).toBe(false);
    expect(needsCapabilityConsent("web", "我在研究天氣話題", { enabled: false, approved: false, denied: false })).toBe(false);
  });

  it("updates only the newly approved or denied capability in a resumed Agent prompt", () => {
    const messages = [{ role: "system", content: buildCapabilityDescription({ notesEnabled: false, webEnabled: false,
      supportsTools: true, hasAnchor: true, tavilyConfigured: true, applicationVersion: "0.1.0",
      modelId: "provider/model-id", modelName: "Catalog Name" }) }];
    updateCapabilitySystemPrompt(messages, new Set(["notes"]), new Set());
    expect(messages[0]!.content).toContain("筆記工具：在目前對話允許的工作區內搜尋或讀取私人 Markdown 筆記，或建立錨定筆記的可檢視修改提案。狀態：本輪已取得使用者的一次性授權，不會改變對話開關。");
    expect(messages[0]!.content).toContain("網路搜尋：使用 Tavily 搜尋公開網頁以查證即時或最新資訊。狀態：本對話開關關閉");
    expect(messages[0]!.content).toContain('本輪模型 ID "provider/model-id"，模型目錄名稱 "Catalog Name"');

    updateCapabilitySystemPrompt(messages, new Set(["notes"]), new Set(["web"]));
    expect(messages[0]!.content).toContain("本輪已拒絕，不可使用或再次請求");
    expect(messages[0]!.content).toContain("筆記工具：在目前對話允許的工作區內搜尋或讀取私人 Markdown 筆記，或建立錨定筆記的可檢視修改提案。狀態：本輪已取得使用者的一次性授權");
  });

  it("validates runtime arguments against the provider schemas", () => {
    expect(validateToolArguments("read_note", '{"note":"Plan.md","offset":6000}')).toEqual({ note: "Plan.md", offset: 6000 });
    expect(validateToolArguments("read_note", '{"note":"Plan.md","offset":-1}')).toBeNull();
    expect(validateToolArguments("search_web", '{"query":""}')).toBeNull();
    expect(validateToolArguments("get_ui_guide", '{"query":"設定 API Key"}')).toEqual({ query: "設定 API Key" });
    expect(validateToolArguments("get_ui_guide", '{"query":"設定 API Key","uiContext":{"apiKey":"secret"}}')).toBeNull();
    expect(validateToolArguments("update_conversation", '{"conversationId":"c1","notesEnabled":true,"sourceWorkspaceIds":["w1","w2"]}'))
      .toEqual({ conversationId: "c1", notesEnabled: true, sourceWorkspaceIds: ["w1", "w2"] });
    expect(validateToolArguments("update_conversation", '{"conversationId":"c1","notesEnabled":"true"}')).toBeNull();
    expect(validateToolArguments("update_conversation", '{"conversationId":"c1","sourceWorkspaceIds":["w1","w1"]}')).toBeNull();
    expect(validateToolArguments("update_ai_preferences", '{"temperature":1.5,"maxToolCalls":7}'))
      .toEqual({ temperature: 1.5, maxToolCalls: 7 });
    expect(validateToolArguments("update_ai_preferences", '{"temperature":2.1}')).toBeNull();
    expect(validateToolArguments("create_note", '{"workspaceId":"w1","path":"Plans/Research.md","anchorCurrentConversation":false}'))
      .toEqual({ workspaceId: "w1", path: "Plans/Research.md", anchorCurrentConversation: false });
    expect(validateToolArguments("rename_note", '{"workspaceId":"w1","note":"Plan.md","newPath":"Roadmap.md"}'))
      .toEqual({ workspaceId: "w1", note: "Plan.md", newPath: "Roadmap.md" });
    expect(validateToolArguments("apply_note_edit", '{"proposalId":"p1","noteId":"n1","expectedVersion":2}'))
      .toEqual({ proposalId: "p1", noteId: "n1", expectedVersion: 2 });
    expect(validateToolArguments("apply_note_edit", '{"proposalId":"p1","noteId":"n1","expectedVersion":2,"body":"overwrite"}')).toBeNull();
    expect(validateToolArguments("preview_import", '{"handoffId":"h1","fileHash":"' + 'a'.repeat(64) + '","fileName":"notes.zip","workspaceId":"w1"}'))
      .toMatchObject({ handoffId: "h1", workspaceId: "w1" });
    expect(validateToolArguments("import_notes", '{"handoffId":"h1","fileHash":"' + 'a'.repeat(64)
      + '","fileName":"notes.zip","workspaceId":"w1","conflictMode":"replace","expectedConflicts":["Plan.md@2"]}'))
      .toMatchObject({ conflictMode: "replace" });
    expect(validateToolArguments("import_notes", '{"handoffId":"h1","fileHash":"' + 'a'.repeat(64)
      + '","fileName":"notes.zip","workspaceId":"w1","conflictMode":"overwrite","expectedConflicts":[]}')).toBeNull();
    expect(validateToolArguments("transfer_notes", '{"sourceWorkspaceId":"s","targetWorkspaceId":"t","noteIds":["n1","n2"],'
      + '"notePaths":["A.md","B.md"],"expectedVersions":[1,1],"mode":"copy","expectedConflicts":[]}'))
      .toMatchObject({ expectedVersions: [1, 1] });
    expect(validateToolArguments("export_workspace", '{"workspaceId":"w1","format":"notes_zip"}')).toEqual({ workspaceId: "w1", format: "notes_zip" });
    expect(validateToolArguments("edit_user_message", '{"conversationId":"c1","messageId":"m1","content":"new text"}'))
      .toEqual({ conversationId: "c1", messageId: "m1", content: "new text" });
    expect(validateToolArguments("rollback_user_message", '{"conversationId":"c1","messageId":"m1"}'))
      .toEqual({ conversationId: "c1", messageId: "m1" });
    expect(validateToolArguments("search_notes", '{"query":"notes","extra":true}')).toBeNull();
    expect(validateToolArguments("unknown_tool", "{}")).toBeNull();
  });

  it("updates consent card numbering as new capabilities become known", () => {
    expect(nextConsentPosition(0, 2)).toEqual({ sequence: 1, total: 2 });
    expect(nextConsentPosition(1, 0)).toEqual({ sequence: 2, total: 2 });
    expect(nextConsentPosition(2, 3)).toEqual({ sequence: 3, total: 3 });
  });
});
