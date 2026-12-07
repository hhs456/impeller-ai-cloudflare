import { describe, expect, it } from "vitest";
import { buildCapabilityDescription, CAPABILITY_CATALOG, detectExplicitCapabilityIntents, needsCapabilityConsent, nextConsentPosition, TOOL_CATALOG, updateCapabilitySystemPrompt, validateToolArguments } from "./capabilities";

describe("Agent capability catalog", () => {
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
    const unsupported = buildCapabilityDescription({ notesEnabled: true, webEnabled: false, supportsTools: false, hasAnchor: true, tavilyConfigured: true });
    expect(unsupported).toContain("不能執行多步 Agent");
    expect(unsupported).toContain("無法執行互動式多步工具或筆記修改提案");
  });

  it("requests consent only for clear tool intent, not topic mentions", () => {
    expect(detectExplicitCapabilityIntents("請調閱 X 筆記全文，再搜尋網路查最新資訊").map((item) => item.capability))
      .toEqual(["notes", "web"]);
    expect(detectExplicitCapabilityIntents("幫我找一下工作區筆記")).toHaveLength(1);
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
      supportsTools: true, hasAnchor: true, tavilyConfigured: true }) }];
    updateCapabilitySystemPrompt(messages, new Set(["notes"]), new Set());
    expect(messages[0]!.content).toContain("筆記工具：在目前對話允許的工作區內搜尋或讀取私人 Markdown 筆記，或建立錨定筆記的可檢視修改提案。狀態：本輪已取得使用者的一次性授權，不會改變對話開關。");
    expect(messages[0]!.content).toContain("網路搜尋：使用 Tavily 搜尋公開網頁以查證即時或最新資訊。狀態：本對話開關關閉");
  });

  it("validates runtime arguments against the provider schemas", () => {
    expect(validateToolArguments("read_note", '{"note":"Plan.md","offset":6000}')).toEqual({ note: "Plan.md", offset: 6000 });
    expect(validateToolArguments("read_note", '{"note":"Plan.md","offset":-1}')).toBeNull();
    expect(validateToolArguments("search_web", '{"query":""}')).toBeNull();
    expect(validateToolArguments("search_notes", '{"query":"notes","extra":true}')).toBeNull();
    expect(validateToolArguments("unknown_tool", "{}")).toBeNull();
  });

  it("updates consent card numbering as new capabilities become known", () => {
    expect(nextConsentPosition(0, 2)).toEqual({ sequence: 1, total: 2 });
    expect(nextConsentPosition(1, 0)).toEqual({ sequence: 2, total: 2 });
    expect(nextConsentPosition(2, 3)).toEqual({ sequence: 3, total: 3 });
  });
});
