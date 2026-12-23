import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../ui/primitives";
import { errors, loadSyncSettings } from "../lib/sync-settings";

export function SyncSettings({ datasetId }: { datasetId: string }) {
  const [origin, setOrigin] = useState("");
  const [dataset, setDataset] = useState(datasetId);
  const [token, setToken] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    void loadSyncSettings().then(config => {
      setOrigin(config?.origin ?? localStorage.getItem("impeller.sync.origin") ?? "");
      setDataset(config?.dataset ?? datasetId);
      setBusy(false);
    }).catch(() => setMessage(errors.storage));
  }, [datasetId]);

  async function save() {
    setBusy(true);
    setMessage("");
    const server = origin.trim().replace(/\/+$/, "");
    try {
      await invoke("save_sync_settings", { origin: server, dataset: dataset.trim(), token: token.trim() });
      setOrigin(server);
      setDataset(dataset.trim());
      setToken("");
      setMessage("已儲存於此裝置，尚未連線驗證。請從頭像選單開啟手動同步。");
    } catch (cause) {
      setMessage(errors[String(cause)] ?? errors.storage);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card settings-stack" onChange={() => setMessage("")}>
      <header className="card-head"><h2>手動同步</h2></header>
      <p className="card-desc">首台使用本機資料集 ID 上傳。第二台須為空白，請填入首台的 ID 後下載。每台裝置各用自己的權杖。</p>
      <p className="card-desc">本機 ID　{datasetId}</p>
      <label>同步伺服器<input style={{ width: "100%" }} type="url" placeholder="https://…" value={origin} disabled={busy} onChange={e => { setOrigin(e.target.value); setToken(""); }} /></label>
      <label>資料集 ID<input style={{ width: "100%" }} value={dataset} disabled={busy} onChange={e => { setDataset(e.target.value); setToken(""); }} /></label>
      <label>裝置權杖<input style={{ width: "100%" }} type="password" autoComplete="off" placeholder="已儲存可留空" value={token} disabled={busy} onChange={e => setToken(e.target.value)} /></label>
      <p className="card-desc">權杖只存入系統憑證庫。相同伺服器與資料集已存有權杖時可留空。</p>
      <Button variant="primary" disabled={busy || !origin.trim() || !dataset.trim()} onClick={() => void save()}>儲存同步設定</Button>
      <span role="status">{message}</span>
    </section>
  );
}
