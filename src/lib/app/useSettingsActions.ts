import { useCallback } from "react";
import { api } from "../api";
import type { Provider, SettingsPayload } from "../types";
import type { useAppState } from "./useAppState";

export function useSettingsActions(appState: Pick<ReturnType<typeof useAppState>,
    "refreshModelCatalog" | "toast" | "fail" | "setBootstrap" | "dialogs" | "settingsDraft" |
    "setSettingsBusy" | "setSettingsDraft" | "credentialKeys" | "setCredentialBusy" |
    "setCredentialKeys" | "setModelCatalog" | "setModelError">) {
  const { refreshModelCatalog, toast, fail, setBootstrap, dialogs, settingsDraft, setSettingsBusy,
    setSettingsDraft, credentialKeys, setCredentialBusy, setCredentialKeys, setModelCatalog,
    setModelError } = appState;

  const saveSettings = useCallback(async () => {
    if (!settingsDraft) return;
    setSettingsBusy(true);
    try {
      const result = await api<SettingsPayload>("/api/settings", { method: "PATCH", body: JSON.stringify(settingsDraft) });
      setBootstrap((current) => (current ? { ...current, settings: result } : current));
      setSettingsDraft(result.preferences);
      toast({ tone: "success", title: "AI 偏好已儲存", detail: "聊天生成設定立即生效。" });
    } catch (cause) { void fail(cause, "儲存設定失敗"); }
    finally { setSettingsBusy(false); }
  }, [fail, settingsDraft, toast]);

  const saveCredential = useCallback(async (provider: Provider) => {
    const key = credentialKeys[provider].trim();
    if (!key) { toast({ tone: "warning", title: "請先輸入要儲存的 Key" }); return; }
    const label = provider === "openrouter" ? "OpenRouter" : "Tavily";
    setCredentialBusy(provider);
    try {
      await api<{ ok: true }>(`/api/settings/credentials/${provider}`, { method: "POST", body: JSON.stringify({ key }) });
      setCredentialKeys((current) => ({ ...current, [provider]: "" }));
      await api<{ ok: true }>(`/api/settings/credentials/${provider}/test`, { method: "POST", body: "{}" });
      const result = await api<SettingsPayload>("/api/settings");
      setBootstrap((current) => (current ? { ...current, settings: result } : current));
      toast({ tone: "success", title: `${label} Key 已驗證並啟用` });
      if (provider === "openrouter") void refreshModelCatalog();
    } catch (cause) {
      setCredentialKeys((current) => ({ ...current, [provider]: "" }));
      toast({ tone: "error", title: `${label} Key 驗證失敗`, detail: `${cause instanceof Error ? cause.message : "未知錯誤"} 原本有效的 Key 未變更。` });
      try {
        const result = await api<SettingsPayload>("/api/settings");
        setBootstrap((current) => (current ? { ...current, settings: result } : current));
      } catch { /* keep current status when refresh fails */ }
    } finally { setCredentialBusy(""); }
  }, [credentialKeys, refreshModelCatalog, toast]);

  const deleteCredential = useCallback(async (provider: Provider) => {
    const label = provider === "openrouter" ? "OpenRouter" : "Tavily";
    const ok = await dialogs.confirm({
      title: `刪除 ${label} Key`, description: provider === "openrouter"
        ? "刪除後聊天與筆記提案將無法生成，直到你重新輸入有效的 Key。"
        : "刪除後所有對話的網路搜尋會一併停用。",
      confirmLabel: "刪除 Key", tone: "danger"
    });
    if (!ok) return;
    setCredentialBusy(provider);
    try {
      await api(`/api/settings/credentials/${provider}`, { method: "DELETE" });
      const result = await api<SettingsPayload>("/api/settings");
      setBootstrap((current) => (current ? { ...current, settings: result } : current));
      if (provider === "openrouter") { setModelCatalog([]); setModelError(""); }
      if (provider === "tavily") setSettingsDraft((current) => (current ? { ...current, webEnabled: false } : current));
      toast({ tone: "success", title: `${label} Key 已刪除` });
    } catch (cause) { void fail(cause, "刪除 Key 失敗"); }
    finally { setCredentialBusy(""); }
  }, [dialogs, fail, toast]);

  return { saveSettings, saveCredential, deleteCredential };
}
