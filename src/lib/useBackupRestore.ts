import { useEffect, useRef, useState } from "react";
import { useToast, type ToastInput } from "../ui/toast";
import type { AppController } from "./useApp";
import { useRestorePreparation } from "./useRestorePreparation";
import { runRestore } from "./restore-backup";
import { restoreWork } from "./restore-work";
import type { useDialogs } from "./useDialogs";

type Confirm = ReturnType<typeof useDialogs>["confirm"];

function failureDetail(code: unknown) {
  switch (code) {
    case "exists": return "已有同名檔案，請使用其他檔名。";
    case "permission": return "無法寫入所選位置，請確認權限或改選其他位置。";
    case "space": return "儲存空間不足，請騰出空間後再試。";
    case "partial_file": return "所選位置可能留下不完整的檔案，請勿用它還原。";
    case "picker": return "無法開啟檔案選擇器，請稍後再試。";
    default: return "請確認儲存位置與可用空間，再重新備份。";
  }
}

export async function requestBackup(confirm: Confirm): Promise<ToastInput | null> {
  if (import.meta.env.MODE !== "native") return null;
  const accepted = await confirm({
    title: "備份全部資料",
    description: "包含所有工作區已儲存的筆記、對話與歷史紀錄，不含未儲存的草稿或系統保管的 API 金鑰。",
    note: "備份檔未加密，取得檔案的人都能讀取內容。請存到安全的位置，並在裝置外另存一份，以免解除安裝或遺失裝置時失去資料。",
    confirmLabel: "選擇儲存位置"
  });
  if (!accepted) return null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const saved = await invoke<boolean>("export_backup");
    if (saved === false) return null;
    if (saved !== true) throw new Error();
    return { tone: "success", title: "已寫入備份檔", detail: "請確認所選位置已保留檔案。" };
  } catch (error) {
    return { tone: "error", title: "備份失敗", detail: failureDetail(error) };
  }
}

type Summary = {
  id: string;
  canRestore?: boolean;
  createdAt: string;
  schema: number;
  bytes: number;
  workspaces: number;
  notes: number;
  conversations: number;
  messages: number;
  pending: number;
  legacyPending: number;
  sha256: string;
};

export async function requestPreview() {
  if (import.meta.env.MODE !== "native") return null;
  const { invoke } = await import("@tauri-apps/api/core");
  const summary = await invoke<Summary | null>("preview_backup");
  if (!summary) return null;
  const { id, canRestore, ...data } = summary;
  return {
    data,
    restore: canRestore === true ? () => invoke<unknown>("restore_backup", { id }) : undefined,
    discard: () => invoke<void>("discard_backup_preview", { id })
  };
}

function previewFailure(code: unknown) {
  switch (code) {
    case "permission": return "無法讀取所選檔案，請確認讀取權限。";
    case "space":
    case "picker": return failureDetail(code);
    case "invalid_backup": return "檔案可能損毀、版本不支援或超出限制（整檔 512 MiB、單行 64 MiB）。";
    default: return "請確認檔案可讀取，再重新選檔。";
  }
}

export function useBackupRestore(confirm: Confirm, app: AppController, dialogOpen: boolean) {
  const toast = useToast();
  const active = useRef(false);
  const [busy, setBusy] = useState(false);

  const [preview, setPreview] = useState<Awaited<ReturnType<typeof requestPreview>>>(null);
  const preparation = useRestorePreparation(app, preview, busy || dialogOpen);
  const [restoreMessage, setRestoreMessage] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => () => {
    // The native timeout also covers a lost IPC connection.
    void preview?.discard().catch(() => {});
  }, [preview]);

  async function run(action: "export" | "preview") {
    if (active.current || preview || restoreWork.frozen()) return;
    active.current = true;
    setBusy(true);
    try {
      if (action === "preview") {
        setRestoreMessage("");
        const selected = await requestPreview();
        if (mounted.current) setPreview(selected);
        else await selected?.discard();
      } else {
        const result = await requestBackup(confirm);
        if (result) toast(result);
      }
    } catch (error) {
      if (mounted.current) toast(action === "preview"
        ? { tone: "error", title: "無法預覽備份", detail: previewFailure(error) }
        : { tone: "error", title: "備份失敗", detail: failureDetail(error) });
    } finally {
      active.current = false;
      setBusy(false);
    }
  }

  async function restore() {
    if (!preview?.restore || restoreWork.frozen()) return;
    setRestoreMessage("");
    const result = await runRestore(preparation.prepareRestore, preview.restore);
    if (!mounted.current) return;
    if (result === "blocked") {
      setRestoreMessage("請先關閉預覽，處理草稿或等待工作結束後再試。");
      return;
    }
    if (result === "unknown" || result === "restart") {
      setRestoreMessage(result === "restart"
        ? "已還原。請完全退出並重新開啟 Impeller Pages。"
        : "無法確認還原結果，已暫停操作。請完全退出並重新開啟 Impeller Pages，核對本機資料。");
      return;
    }
    setPreview(null);
    if (result === "cancelled") return;
    const detail = result === "preview_expired" ? "預覽已逾時，請重新選檔。"
      : result === "database_busy" || result === "busy" ? "本機仍有工作進行中，請稍後重新選檔。"
      : "請確認可用空間與檔案權限，再重新選檔。";
    toast({ tone: "error", title: "未完成還原", detail });
  }

  return {
    restore: preview?.restore ? restore : undefined,
    restoreMessage,
    busy,
    ...preparation,
    exportBackup: () => run("export"),
    previewBackup: () => run("preview"),
    preview: preview?.data,
    closePreview: () => { if (!restoreWork.frozen()) setPreview(null); }
  };
}
