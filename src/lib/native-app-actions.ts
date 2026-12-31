import type { SettingsTab } from "./app/shared";

type AppActions = {
  theme: "dark" | "light";
  toggleTheme: () => void;
  settings: (tab: SettingsTab) => void;
  sync: (mode: "upload" | "download") => void;
};

let current: AppActions | undefined;

export function bindAppActions(actions: AppActions) {
  current = actions;
  return () => { if (current === actions) current = undefined; };
}

const tabs: Record<SettingsTab, string> = {
  providers: "供應商憑證", models: "模型與預設", generation: "模型與預設 → 生成偏好",
  files: "檔案與引用", indexes: "索引管理", sync: "同步"
};

export function runAppAction(name: string, args: Record<string, unknown>, approved: boolean) {
  const app = current;
  if (!app) throw new Error("目前無可用的應用程式介面。");
  if (!args || Array.isArray(args) || Object.keys(args).length !== 1) throw new Error("操作參數無效。");
  if (name === "set_theme" && (args.theme === "light" || args.theme === "dark" || args.theme === "toggle")) {
    const target = args.theme === "toggle" ? (app.theme === "dark" ? "light" : "dark") : args.theme;
    if (target !== app.theme) app.toggleTheme();
    return target === "dark" ? "已設定深色主題。" : "已設定淺色主題。";
  }
  if (name === "open_settings" && typeof args.tab === "string" && Object.hasOwn(tabs, args.tab)) {
    const tab = args.tab as SettingsTab;
    app.settings(tab);
    return "已開啟設定 → " + tabs[tab] + "，未變更設定。" + (tab === "sync" ? "裝置網路狀態不代表同步成功，尚未觸發同步。" : "");
  }
  if (name === "manual_sync" && approved && ["sync", "download", "upload"].includes(String(args.mode)) && typeof args.mode === "string") {
    const download = args.mode === "download";
    app.sync(download ? "download" : "upload");
    return "已開啟手動" + (download ? "下載" : "上傳（勾選主站時先比對下載）") + "。尚未連線，請按「開始」並確認。";
  }
  throw new Error("未核准或操作參數無效。");
}
