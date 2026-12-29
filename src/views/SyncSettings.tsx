import { SyncSimulation } from "./SyncSimulation";
import { SyncHistory } from "./SyncReview";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../ui/primitives";
import { errors, loadSyncSettings } from "../lib/sync-settings";

export function SyncSettings({ datasetId }: { datasetId: string }) {
  const [origin, setOrigin] = useState("");
  const [dataset, setDataset] = useState(datasetId);
  const [acceleration, setAcceleration] = useState(false);
  const [vectors, setVectors] = useState(false);
  const [token, setToken] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    void loadSyncSettings().then(config => {
      setOrigin(config?.origin ?? localStorage.getItem("impeller.sync.origin") ?? "");
      setDataset(config?.dataset ?? datasetId);
      setAcceleration(config?.acceleration ?? false);
      setVectors(config?.vectors ?? false);
      setBusy(false);
    }).catch(() => setMessage(errors.storage));
  }, [datasetId]);

  async function save() {
    setBusy(true);
    setMessage("");
    const server = origin.trim().replace(/\/+$/, "");
    try {
      await invoke("save_sync_settings", { origin: server, dataset: dataset.trim(), token: token.trim(), vectors, acceleration });
      window.dispatchEvent(new Event("note-markers-changed"));
      setOrigin(server);
      setDataset(dataset.trim());
      setToken("");
      setMessage("已儲存於此裝置，尚未連線驗證。請從頭像選單選擇手動上傳或手動下載。");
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
      <label>同步伺服器<input style={{ width: "100%" }} type="url" placeholder="https://…" value={origin} disabled={busy} onChange={e => { setOrigin(e.target.value); setToken(""); setAcceleration(false); }} /></label>
      <label>資料集 ID<input style={{ width: "100%" }} value={dataset} disabled={busy} onChange={e => { setDataset(e.target.value); setToken(""); setAcceleration(false); }} /></label>
      <label>裝置權杖<input style={{ width: "100%" }} type="password" autoComplete="off" placeholder="已儲存可留空" value={token} disabled={busy} onChange={e => setToken(e.target.value)} /></label>
      <p className="card-desc">權杖只存入系統憑證庫。相同伺服器與資料集已存有權杖時可留空。</p>
      <label><input type="checkbox" checked={acceleration} disabled={busy} onChange={e => setAcceleration(e.target.checked)} /> 啟用雲端運算加速</label>
      <p className="card-desc">只套用於本裝置此連線。開啟會使用 Worker CPU，可能收費。關閉需新版 Worker，由裝置整併和解壓，可能增加耗電及流量。儲存後請重新預覽整併。</p>
      <label><input type="checkbox" checked={vectors} disabled={busy} onChange={e => setVectors(e.target.checked)} /> 同步語意向量</label>
      <p className="card-desc">手動同步時交換所有工作區目前模型的向量，減少重複建立索引的費用。服務端可讀取向量，關閉後仍會保留已上傳的快取。</p>
      <Button variant="primary" disabled={busy || !origin.trim() || !dataset.trim()} onClick={() => void save()}>儲存同步設定</Button>
      <span role="status">{message}</span>
      <SyncHistory />
      {import.meta.env.DEV && <SyncSimulation />}
    </section>
  );
}
