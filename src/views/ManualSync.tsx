import { TransferProgress, summaryText, type Stats } from "./TransferProgress";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { AppController } from "../lib/useApp";
import { invalidateNoteSnapshots } from "../lib/note-cache";
import { useRestorePreparation } from "../lib/useRestorePreparation";
import { Dialog } from "../ui/overlay";
import { Button } from "../ui/primitives";

import { errors, loadSyncSettings, type SyncConfig } from "../lib/sync-settings";

import { SyncReview, type Choice, type Review } from "./SyncReview";

type Connection = { connectionId: string; primary: boolean; selected: boolean; name: string; dataset: string; endpoint: string };
type Result = Review | { kind: "blocked"; message: string } | { kind: "cancelled" }
  | { kind: "partial"; received: number; code: string }
  | { kind: "done"; received: number; action: "uploaded" | "downloaded" | "empty"; count: number; summary: string; unsaved: boolean; stats: Stats };

export function ManualSync({ app, close, upload }: { upload: boolean; app: AppController; close: () => void }) {
  const [session] = useState(() => ({}));
  const { prepareRestore, frozen, blockedReason } = useRestorePreparation(app, session, false);
  const [config, setConfig] = useState<SyncConfig | null>();
  useEffect(() => {
    void Promise.all([loadSyncSettings(), invoke<Connection[]>("sync_connections")]).then(([settings, sites]) => {
      setConfig(settings);
      const available = sites.filter(s => s.dataset === settings?.dataset);
      setSites(available);
      setSource(available.find(s => s.primary)?.connectionId);
    }).catch(() => setMessage(errors.storage));
  }, []);
  const [sites, setSites] = useState<Connection[]>([]);
  const [source, setSource] = useState<string>();
  const selected = sites.filter(s => s.selected);
  const primary = sites.find(s => s.primary);
  const site = upload ? selected[0] : sites.find(s => s.connectionId === source);
  const [saving, setSaving] = useState(false);
  async function selectUpload(site: Connection, selected: boolean) {
    setSaving(true);
    try {
      await invoke("select_sync_upload", { connectionId: site.connectionId, selected });
      setSites(current => current.map(s => s.connectionId === site.connectionId ? { ...s, selected } : s));
    } catch { setMessage(errors.storage); }
    finally { setSaving(false); }
  }
  const [message, setMessage] = useState(() => sessionStorage.getItem("impeller.sync.summary") ?? "");
  useEffect(() => { sessionStorage.removeItem("impeller.sync.summary"); }, []);
  const [failure, setFailure] = useState("");
  const [operation, setOperation] = useState("");
  const [busy, setBusy] = useState(false);

  const [review, setReview] = useState<Review>();
  async function reloadAfterSync(summary: string) {
    try { sessionStorage.setItem("impeller.sync.summary", summary); }
    catch { /* The database has already changed. Always reload. */ }
    const scope = app.bootstrap?.identity.cacheScope;
    if (scope) await invalidateNoteSnapshots(scope, undefined, true).catch(() => {});
    window.location.reload();
  }

  const [compactToken,setCompactToken]=useState("");
  async function checkpoint() {
    const operationId=crypto.randomUUID();
    setBusy(true); setOperation(operationId); setCompactToken(""); setMessage("等待原生確認…");
    try {
      const result=await invoke<{kind:string;bytes:number}>("manual_sync",{operationId,connectionId:primary?.connectionId,upload:true,checkpoint:true});
      setMessage(result.kind==="cancelled"?"已取消。":result.kind==="current"?"目前已是最新同步基準。":
        "已建立同步基準（"+result.bytes.toLocaleString()+" bytes）。舊裝置仍可從原進度同步。");
    } catch (e) {
      setMessage("未確認同步基準發布成功。"+(errors[String(e)] ?? "請檢查伺服器版本及連線後重試。"));
    } finally { setBusy(false); }
  }
  async function compact(token:string) {
    const operationId=crypto.randomUUID();
    setBusy(true); setOperation(operationId); setCompactToken(""); setMessage("等待原生確認…");
    try {
      const result=await invoke<{kind?:string;token:string;count:number;before:number;after:number;recovered?:boolean;retained?:number}>("manual_sync",{
        operationId, connectionId:primary?.connectionId, upload:true, compactToken:token
      });
      if (result.kind==="cancelled") { setMessage("已取消。"); return; }
      if (!result.count || result.after>=result.before) { setMessage("本批沒有可節省空間的同步包。"); return; }
      if (!token) setCompactToken(result.token);
      setMessage((token?"已整併 ":"可整併 ")+result.count+" 個同步包，約 "+result.before.toLocaleString()+" → "+result.after.toLocaleString()+" bytes。保留原同步紀錄。"+
        (result.recovered?"已從索引核對發布結果，舊物件回收狀態未知。":result.retained?"部分舊物件未能回收。":""));
    } catch (cause) { setMessage(errors[String(cause)] ?? "請核對 Worker 版本及遠端狀態後重新預覽。Worker 逾時可關閉雲端運算加速。"); }
    finally {setBusy(false);}
  }

  async function sync(choices?: Choice[]) {
    setCompactToken("");
    const lease = await prepareRestore();
    if (!lease) { setMessage(blockedReason()); return; }
    const operationId = crypto.randomUUID();
    setFailure("");
    setOperation(operationId);
    setBusy(true);
    setMessage("等待原生確認或伺服器回應…");
    try {
      const result = await invoke<Result>("manual_sync", { operationId, upload, ...(upload ? { connectionIds: selected.map(s => s.connectionId) } : { connectionId: site?.connectionId }), choices: choices ?? null, proof: review?.proof ?? null });
      if (result.kind === "cancelled") { setReview(undefined); setMessage("已取消。"); return; }
      if (result.kind === "review") {
        setReview(result);
        setMessage(choices ? "資料已變更，請重新比較。" : "");
        return;
      }
      setReview(undefined);
      if (result.kind === "blocked") { setMessage(result.message); return; }
      await loadSyncSettings().then(setConfig).catch(() => setConfig(undefined));
      if (result.kind === "partial") {
        await reloadAfterSync(`已套用 ${result.received} 項雲端變更，上傳流程未完成。` + (errors[result.code] ?? "請重試手動上傳。"));
        return;
      }
      const { action, count, summary } = result;
      const warning = result.unsaved ? " 同步時間未儲存。" : "";
      const details = (summary ? " " + summary : "") + warning + " " + summaryText(result.stats);
      if (result.received > 0 || (action === "downloaded" && summary)) {
        const sent = upload && action !== "downloaded" ? (count ? "已上傳 " + count + " 項變更。" : "沒有待上傳的變更。") : "";
        await reloadAfterSync("已下載 " + result.received + " 項變更。" + sent + details);
        return;
      }
      setMessage((action === "uploaded" ? `已上傳一批，共 ${count} 項變更。可再次上傳剩餘批次。`
        : upload ? "本次沒有可上傳的變更。" : "沒有新的雲端變更。") + details);
    } catch (cause) {
      setReview(undefined);
      setFailure(String(cause));
      setMessage(errors[String(cause)] ?? "同步未完成，請確認資料及連線後重試。");
    } finally {
      window.dispatchEvent(new Event("note-markers-changed"));
      window.dispatchEvent(new Event("attachments-changed"));
      lease.release();
      setBusy(false);
    }
  }

  if (review && !busy) return <SyncReview upload={upload} key={review.proof} review={review} busy={busy || frozen} close={close} message={[`來源　${site?.name}（${site?.dataset}）`, message].filter(Boolean).join("　")}
    apply={values => void sync(values)} />;
  return <Dialog eyebrow="本機資料集" title={upload ? "手動上傳" : "手動下載"} onClose={() => { if (!busy && !frozen) close(); }}
    description={(upload ? "先套用雲端資料，再上傳一批本機變更。若有衝突，確認差異後才會繼續。" : "下載並檢查衝突，套用後重新載入。") + "按開始並確認後才會連線。伺服器可讀取內容。"}
    footer={<>
      <Button disabled={busy || frozen} onClick={close}>關閉</Button>
      <Button variant="primary" disabled={!config || !site || saving || busy || frozen} onClick={() => void sync()}>{failure ? "重試" : "開始"}</Button>
    </>}>
    <div style={{ display: "grid", gap: 12 }}>
      {sites.map(s => <label key={s.connectionId} style={{ overflowWrap: "anywhere" }}>
        {upload
          ? <input type="checkbox" disabled={busy || frozen || saving} checked={s.selected}
              onChange={event => void selectUpload(s, event.target.checked)} />
          : <input type="radio" name="sync-source" disabled={busy || frozen}
              checked={s.connectionId === source} onChange={() => setSource(s.connectionId)} />}
        {upload ? "上傳至" : "下載自"}{s.primary ? "主站" : "備援"} {s.name}（{s.dataset}）
      </label>)}
      {config && <p className="dialog-note">上次成功同步　{config.lastSync ? new Date(config.lastSync).toLocaleString() : "尚無紀錄"}</p>}
      {upload && primary && config && !busy && <Button variant="secondary" disabled={frozen} onClick={()=>void checkpoint()}>建立雲端同步基準</Button>}
      {upload && primary && config && !busy && <Button variant="secondary" disabled={frozen} onClick={()=>void compact(compactToken)}>
        {compactToken?"確認整併並回收舊物件":"預覽雲端同步包整併"}</Button>}
      {failure === "capacity" && <div>
        <Button onClick={() => { close(); app.setTagTab("files"); app.setMobilePanel("files"); window.dispatchEvent(new Event("sort-files-by-size")); }}>管理檔案</Button>
        <Button onClick={() => { close(); app.setSettingsTab("files"); app.setSettingsOpen(true); }}>調整容量上限</Button>
      </div>}
      {config === null && <p>請先從頭像選單開啟同步設定。</p>}
      {busy ? <TransferProgress key={operation} id={operation} /> : <p role="status" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{message || "等待開始"}</p>}
    </div>
  </Dialog>;
}
