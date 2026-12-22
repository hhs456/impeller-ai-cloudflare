import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { AppController } from "../lib/useApp";
import { invalidateNoteSnapshots } from "../lib/note-cache";
import { useRestorePreparation } from "../lib/useRestorePreparation";
import { Dialog } from "../ui/overlay";
import { Button } from "../ui/primitives";

const errors: Record<string, string> = {
  configuration: "請填入 HTTPS 伺服器來源、資料集 ID 及有效的裝置權杖。",
  scope: "資料集或伺服器不符。只有空白裝置可下載另一個資料集。",
  credential: "請輸入裝置權杖。",
  transport: "連線或驗證失敗。請確認網址、權杖及資料集設定。",
  pending: "尚未取得上傳確認。請再按上傳以對帳。",
  download: "雲端有新版本。請先下載再上傳。",
  conflict: "版本或相依資料衝突，已停止套用。兩端資料均保留。",
  restore_offline: "還原後的資料集保持離線，目前無法同步。",
  limit: "變更超過單次接收上限，已停止套用。",
  busy: "其他工作正在執行，請稍後再試。"
};

export function ManualSync({ app, close }: { app: AppController; close: () => void }) {
  const [session] = useState(() => ({}));
  const { prepareRestore, frozen } = useRestorePreparation(app, session, false);
  const [origin, setOrigin] = useState(() => localStorage.getItem("impeller.sync.origin") ?? "");
  const [dataset, setDataset] = useState(app.bootstrap?.identity.datasetId ?? "");
  const [token, setToken] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const [review, setReview] = useState("");
  async function sync(upload: boolean, local: boolean | null = null) {
    const lease = await prepareRestore();
    if (!lease) { setMessage("請先儲存草稿並等候其他工作完成。"); return; }
    setReview("");
    setBusy(true);
    setMessage("等待原生確認或伺服器回應…");
    const server = origin.trim().replace(/\/+$/, "");
    try {
      const result = await invoke<string>("manual_sync", { upload, local, dataset: dataset.trim(), origin: server, token: token.trim() });
      if (result === "cancelled") { setMessage("已取消。"); return; }
      if (result.startsWith("review:")) { setReview(result.slice(7)); setMessage("筆記有雙方修改。請選擇下列筆記要採用的版本。"); return; }
      setToken("");
      try { localStorage.setItem("impeller.sync.origin", server); } catch { /* optional */ }
      const [action, count] = result.split(":");
      const warning = result.endsWith(":unsaved") ? " 裝置權杖未儲存。" : "";
      if (action === "downloaded" && Number(count) > 0) {
        const scope = app.bootstrap?.identity.cacheScope;
        if (scope) await invalidateNoteSnapshots(scope, undefined, true).catch(() => {});
        window.location.reload();
        return;
      }
      setMessage((action === "uploaded" ? `已上傳一批，共 ${count} 項變更。可再次上傳剩餘批次。`
        : upload ? "沒有待送變更。" : "沒有新的雲端變更。") + warning);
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
      <Button disabled={busy || frozen} onClick={() => void sync(false)}>下載</Button>
      <Button disabled={busy || frozen} onClick={() => void sync(true)}>上傳</Button>
    </>}>
    <div style={{ display: "grid", gap: 12 }}>
      <label>同步伺服器<input style={{ width: "100%" }} type="url" placeholder="https://…" value={origin} disabled={busy} onChange={e => setOrigin(e.target.value)} /></label>
      <label>資料集 ID<input style={{ width: "100%" }} value={dataset} disabled={busy} onChange={e => setDataset(e.target.value)} /></label>
      <label>裝置權杖<input style={{ width: "100%" }} type="password" autoComplete="off" placeholder="已儲存可留空" value={token} disabled={busy} onChange={e => setToken(e.target.value)} /></label>
      <p className="dialog-note">新裝置須為空白，填入來源裝置的資料集 ID 後下載。權杖存入系統憑證庫。</p>
      <p role="status">{message}</p>
      {review && <div>
        <pre style={{ whiteSpace: "pre-wrap" }}>{review}</pre>
        <Button onClick={() => void sync(false, true)}>保留本機，稍後上傳</Button>
        <Button onClick={() => void sync(false, false)}>採用雲端</Button>
      </div>}
    </div>
  </Dialog>;
}
