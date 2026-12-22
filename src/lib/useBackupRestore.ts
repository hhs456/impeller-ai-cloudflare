import { useRef, useState } from "react";
import { useToast, type ToastInput } from "../ui/toast";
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

export function useBackupRestore(confirm: Confirm) {
  const toast = useToast();
  const active = useRef(false);
  const [busy, setBusy] = useState(false);

  async function exportBackup() {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    try {
      const result = await requestBackup(confirm);
      if (result) toast(result);
    } finally {
      active.current = false;
      setBusy(false);
    }
  }

  return { busy, exportBackup };
}
