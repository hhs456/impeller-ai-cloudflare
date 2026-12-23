import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { AppController } from "../lib/useApp";
import { invalidateNoteSnapshots } from "../lib/note-cache";
import { useRestorePreparation } from "../lib/useRestorePreparation";
import { Dialog } from "../ui/overlay";
import { Button } from "../ui/primitives";

import { errors, loadSyncSettings, type SyncConfig } from "../lib/sync-settings";

export function ManualSync({ app, close }: { app: AppController; close: () => void }) {
  const [session] = useState(() => ({}));
  const { prepareRestore, frozen, blockedReason } = useRestorePreparation(app, session, false);
  const [config, setConfig] = useState<SyncConfig | null>();
  useEffect(() => {
    void loadSyncSettings().then(setConfig).catch(() => setMessage(errors.storage));
  }, []);
  const [message, setMessage] = useState(() => sessionStorage.getItem("impeller.sync.summary") ?? "");
  useEffect(() => { sessionStorage.removeItem("impeller.sync.summary"); }, []);
  const [busy, setBusy] = useState(false);

  const [review, setReview] = useState("");
  async function sync(upload: boolean, local: boolean | null = null) {
    const lease = await prepareRestore();
    if (!lease) { setMessage(blockedReason()); return; }
    setReview("");
    setBusy(true);
    setMessage("等待原生確認或伺服器回應…");
    try {
      const result = await invoke<string>("manual_sync", { upload, local });
      if (result === "cancelled") { setMessage("已取消。"); return; }
      if (result.startsWith("review:")) { setReview(result.slice(7)); setMessage("筆記有雙方修改。請選擇下列筆記要採用的版本。"); return; }
      await loadSyncSettings().then(setConfig).catch(() => setConfig(undefined));
      const [base, summary] = result.replace(/:unsaved$/, "").split("|");
      const [action, count] = base.split(":");
      const warning = result.endsWith(":unsaved") ? " 同步時間未儲存。" : "";
      const details = (summary ? " " + summary : "") + warning;
      if (action === "downloaded" && (Number(count) > 0 || summary)) {
        if (summary) {
          try { sessionStorage.setItem("impeller.sync.summary", "已下載 " + count + " 項變更。" + details); }
          catch { /* The database has already changed. Always reload. */ }
        }
        const scope = app.bootstrap?.identity.cacheScope;
        if (scope) await invalidateNoteSnapshots(scope, undefined, true).catch(() => {});
        window.location.reload();
        return;
      }
      setMessage((action === "uploaded" ? `已上傳一批，共 ${count} 項變更。可再次上傳剩餘批次。`
        : upload ? "沒有待送變更。" : "沒有新的雲端變更。") + details);
    } catch (cause) {
      setMessage(errors[String(cause)] ?? "同步未完成，請確認資料及連線後重試。");
    } finally {
      lease.release();
      setBusy(false);
    }
  }

  return <Dialog eyebrow="本機資料集" title="手動同步" onClose={() => { if (!busy && !frozen) close(); }}
    description="只在按下上傳或下載並確認後連線。伺服器可讀取內容。下載成功後會重新載入。"
    footer={<>
      <Button disabled={busy || frozen} onClick={close}>關閉</Button>
      <Button disabled={!config || busy || frozen} onClick={() => void sync(false)}>下載</Button>
      <Button disabled={!config || busy || frozen} onClick={() => void sync(true)}>上傳</Button>
    </>}>
    <div style={{ display: "grid", gap: 12 }}>
      {config && <p className="dialog-note">上次成功同步　{config.lastSync ? new Date(config.lastSync).toLocaleString() : "尚無紀錄"}</p>}
      <Button disabled={busy || frozen} onClick={() => {
        close();
        app.setSettingsTab("sync");
        app.setSettingsOpen(true);
      }}>{config ? "同步設定" : "前往設定同步伺服器與權杖"}</Button>
      <p role="status">{message}</p>
      {review && <div>
        <pre style={{ whiteSpace: "pre-wrap" }}>{review}</pre>
        <Button onClick={() => void sync(false, true)}>保留本機，稍後上傳</Button>
        <Button onClick={() => void sync(false, false)}>採用雲端</Button>
      </div>}
    </div>
  </Dialog>;
}
