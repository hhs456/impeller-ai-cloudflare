import { bindAppActions, runAppAction } from "./native-app-actions";
import { expect, it } from "vitest";
import { nativeTools as TOOL_CATALOG } from "./native-tools";
import { availability, lookupNative, nativeCatalog, nativeGuide } from "./native-guide";

it("解除連線僅能引導，無工具也能查閱", () => {
  expect(mode("settings.msix", { availableTools: [] })).toBe("僅能引導");
  expect(lookupNative("MSIX").some(op => op.id === "settings.msix")).toBe(true);
  expect(mode("settings.device-access")).toBe("僅能引導");
  expect(mode("settings.device-access", { availableTools: [] })).toBe("僅能引導");
  expect(lookupNative("清除全部本機授權").some(op => op.id === "settings.device-access")).toBe(true);
  expect(mode("settings.disconnect")).toBe("僅能引導");
  expect(mode("settings.disconnect", { availableTools: [] })).toBe("僅能引導");
  expect(lookupNative("解除連線").some(op => op.id === "settings.disconnect")).toBe(true);
});

const state = { availableTools: Object.keys(TOOL_CATALOG), conversation: { workspace_id: "demo", notes_enabled: 1 } };
const mode = (id: string, overrides = {}) => availability(nativeCatalog.find(op => op.id === id)!, { ...state, ...overrides });

it("你能做什麼：只依本輪工具、設定和錨定", () => {
  for (const id of ["notes.keyword", "notes.tag", "notes.outline", "notes.section", "history.list", "history.read", "settings.status"]) {
    expect(mode(id)).toBe("可直接執行");
    expect(mode(id, { conversation: {} })).toBe("需確認後執行");
    expect(mode(id, { denied: ["notes"] })).toBe("目前不可用");
    expect(mode(id, { availableTools: [] })).toBe("目前不可用");
  }
  for (const id of ["files.move", "files.folder"]) {
    expect(mode(id)).toBe("需確認後執行");
    expect(mode(id, { denied: ["notes"] })).toBe("目前不可用");
    expect(mode(id, { availableTools: [] })).toBe("目前不可用");
  }
  expect(mode("notes.search")).toBe("可直接執行");
  expect(mode("notes.search", { availableTools: [] })).toBe("目前不可用");
  expect(mode("web.search")).toBe("目前不可用");
  expect(mode("web.search", { tavilyConfigured: true })).toBe("需確認後執行");
  expect(mode("notes.propose-edit")).toBe("目前不可用");
  expect(mode("notes.propose-edit", { conversation: { note_id: "a", notes_enabled: 1 } })).toBe("需確認後執行");
  expect(mode("sync.maintenance")).toBe("僅能引導");
  expect(mode("sync.maintenance", { availableTools: [] })).toBe("僅能引導");
  expect(mode("files.import")).toBe("目前不可用");
});

it("怎麼做：離線查閱兩平台所有指南，保留共用工具覆蓋", () => {
  expect(new Set(nativeCatalog.map(op => op.id)).size).toBe(nativeCatalog.length);
  for (const op of nativeCatalog) {
    expect(lookupNative(op.id)).toContain(op);
    expect(op.desktop && op.android).toBeTruthy();
  }
  for (const tool of Object.keys(TOOL_CATALOG)) {
    expect(nativeCatalog.some(op => op.toolName === tool), tool).toBe(true);
  }
  const setup=lookupNative("同步設定").find(op=>op.id==="sync.setup");
  const manual=lookupNative("手動上傳").find(op=>op.id==="sync.manual");
  for(const platform of ["desktop","android"] as const){
    expect(setup?.[platform]).toContain("預覽切換主站");
    expect(setup?.[platform]).toContain("原主站失效時接管");
    expect(setup?.[platform]).toContain("再次手動上傳");
    expect(manual?.[platform]).toContain("未選主站不連線");
    expect(manual?.[platform]).toContain("單選該站下載");
    expect(manual?.[platform]).toContain("每站確認一次後連續分批上傳");
  }
  const maintenance=lookupNative("雲端運算加速").find(op=>op.id==="sync.maintenance");
  for(const steps of [maintenance?.desktop,maintenance?.android]){
    expect(steps).toContain("啟用雲端運算加速");
    expect(steps).toContain("新版 Worker");
  }
  expect(nativeGuide("如何備份", state).operations.some(op => op.id === "data.backup")).toBe(true);
});

it("幫我做：拒絕、授權與寫入確認分開", () => {
  expect(mode("notes.search", { denied: ["notes"] })).toBe("目前不可用");
  expect(mode("notes.search", { conversation: {}, approved: ["notes"] })).toBe("可直接執行");
  expect(mode("workspaces.create")).toBe("需確認後執行");
  for (const id of ["notes.rename", "notes.transfer"]) {
    expect(mode(id)).toBe("需確認後執行");
    expect(mode(id, { denied: ["notes"] })).toBe("目前不可用");
    expect(mode(id, { availableTools: [] })).toBe("目前不可用");
  }
  for (const id of ["sync.manual", "settings.vectors"]) {
    expect(mode(id)).toBe("需確認後執行");
    expect(mode(id, { availableTools: [] })).toBe("目前不可用");
  }
  for (const id of ["ui.theme", "settings.open"]) expect(mode(id)).toBe("可直接執行");
  expect(mode("settings.vectors", { denied: ["notes"] })).toBe("目前不可用");
  for (const id of ["notes.index-status", "notes.sync-markers", "settings.credentials"]) {
    expect(mode(id)).toBe("僅能引導");
  }
});

it("手動同步只開視窗，拒絕或沒有介面時不觸發操作", () => {
  const opened: string[] = [];
  const release = bindAppActions({
    theme: "light", toggleTheme() {}, settings() {}, sync(mode) { opened.push(mode); },
  });
  try {
    expect(() => runAppAction("manual_sync", { mode: "upload" }, false)).toThrow();
    expect(opened).toEqual([]);
    for (const mode of ["upload", "download"]) {
      expect(runAppAction("manual_sync", { mode }, true)).toContain("尚未連線");
    }
    expect(opened).toEqual(["upload", "download"]);
  } finally { release(); }
  expect(() => runAppAction("manual_sync", { mode: "sync" }, true)).toThrow();
});

it("本機資料夾同步只有平台指引，無自動執行工具", () => {
  const op=nativeGuide("本機資料夾同步", {...state,availableTools:[]}).operations.find(o=>o.id==="sync.folder");
  expect(op?.mode).toBe("僅能引導");
  expect(op?.Windows).toContain("已隱藏本機資料夾同步");
  expect(op?.Windows).not.toContain("資料夾完整路徑");
  expect(op?.Android).toContain("尚未開放");
  expect(mode("sync.folder")).toBe("僅能引導");
});

it("個人雲端僅引導並說明平台限制", () => {
  for (const query of ["Google Drive 能做什麼", "OneDrive 怎麼同步", "幫我登入 Google 雲端硬碟"]) {
    const op = nativeGuide(query, state).operations.find(o => o.id === "sync.drive");
    expect(op?.mode).toBe("僅能引導");
    expect(op?.Windows).toContain("配對碼");
    expect(op?.Android).toContain("灰色選項目前不可用");
    expect(op?.Android).toContain("Google Play 服務");
    expect(op?.Android).toContain("選錯會停止");
    expect(op?.Windows).toContain("OneDrive 暫未開放");
    expect(op?.Android).toContain("批次同步向量");
    expect(op?.Windows).toContain("停止本站向量同步");
    expect(op?.Android).toContain("請勿傳送");
  }
});
it("初始化分塊清理僅提供雙平台操作指引", () => {
  for (const q of ["孤立分塊能做什麼", "怎麼清理未引用的初始化分塊", "幫我清理孤立分塊"]) {
    const op = nativeGuide(q, state).operations.find(o => o.id === "sync.cleanup");
    expect(op?.mode).toBe("僅能引導");
    expect(op?.Windows).toContain("進階修復");
    expect(op?.Android).toContain("再次於原生視窗確認");
  }
});

it("兩平台的 ChatGPT 帳號管理只能引導，筆記寫入依本輪工具與授權", () => {
  const op = nativeGuide("ChatGPT", state).operations.find(row => row.id === "settings.credentials");
  expect(op?.mode).toBe("僅能引導");
  for (const steps of [op?.Windows, op?.Android]) {
    expect(steps).toContain("AI 服務與帳號");
    expect(steps).toContain("新增連線");
    expect(steps).toContain("我的帳號");
    expect(steps).not.toContain("原有 API Key");
    expect(steps).toContain("選擇模型");
    expect(steps).toContain("每台裝置");
    expect(steps).toContain("重新登入");
    expect(steps).toContain("方案內搜尋未開放");
    expect(steps).toContain("請勿在對話提供密鑰");
  }
  expect(mode("files.move")).toBe("需確認後執行");
  expect(mode("files.move", { availableTools: [] })).toBe("目前不可用");
  expect(mode("files.move", { denied: ["notes"] })).toBe("目前不可用");
});

it("個人資料與關於頁只引導本人操作，無工具也有雙平台步驟", () => {
  for (const [query, id, text] of [
    ["幫我設定開發者本人身分", "ui.developer", "Secret Gist"],
    ["頭像能做什麼", "ui.profile", "個人資料"],
    ["幫我更換頭像", "ui.profile", "更換頭像"],
    ["怎麼在 Ko-fi 支持開發", "ui.about", "系統瀏覽器"],
    ["已連線", "ui.network", "供應商憑證"]
  ]) {
    const op = nativeGuide(query, { ...state, availableTools: [] }).operations.find(row => row.id === id);
    expect(op?.mode, query).toBe("僅能引導");
    expect(op?.Windows).toContain(text);
    expect(op?.Android).toContain(text);
  }
});

it("自訂連線與清除向量限使用者操作，建立索引另行核准", () => {
  for (const id of ["settings.inventory","settings.custom-ai","settings.local-embedding","settings.login-result"]) {
    expect(mode(id)).toBe("僅能引導");
    expect(mode(id,{availableTools:[]})).toBe("僅能引導");
  }
  expect(lookupNative("Ollama").some(op => op.id === "settings.custom-ai")).toBe(true);
  expect(mode("settings.vectors")).toBe("需確認後執行");
});
