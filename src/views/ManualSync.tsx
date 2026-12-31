import { TransferProgress, summaryText, type Stats } from "./TransferProgress";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { AppController } from "../lib/useApp";
import { invalidateNoteSnapshots } from "../lib/note-cache";
import { useRestorePreparation } from "../lib/useRestorePreparation";
import { Dialog } from "../ui/overlay";
import "./ai-services.css";
import { Badge, Button } from "../ui/primitives";

import { errors, siteLocation, loadCloudSites, type CloudSite as Connection } from "../lib/sync-settings";

import { SyncReview, type Choice, type Review } from "./SyncReview";

type Result = Review | { kind: "blocked"; message: string } | { kind: "cancelled" }
  | { kind: "partial"; received: number; sent:number; code: string }
  | { kind: "done"; received: number; action: "uploaded" | "downloaded" | "empty"; count: number; summary: string; unsaved: boolean; stats: Stats; incomplete?: boolean };
type Batch = { kind:"batch"; results:{id:string; result:Result | {kind:"failed";code:string} | {kind:"skipped"}}[] };

export function ManualSync({ app, close, upload }: { upload: boolean; app: AppController; close: () => void }) {
  const [session] = useState(() => ({}));
  const { prepareRestore, frozen, blockedReason } = useRestorePreparation(app, session, false);
  const [retry,setRetry]=useState<string[]>(()=>{
    try{return JSON.parse(sessionStorage.getItem("impeller.sync.retry") ?? "[]");}catch{return [];}
  });
  const [maintenance,setMaintenance]=useState("");
  useEffect(() => {
    sessionStorage.removeItem("impeller.sync.retry");
    void loadCloudSites().then(list=>{
      setSites(list);
      const main=list.find(s=>s.primary)?.connectionId;
      setSource(main);
      setMaintenance(main ?? list[0]?.connectionId ?? "");
    }).catch(()=>setMessage(errors.storage));
  }, []);
  const [sites, setSites] = useState<Connection[]>([]);
  const [source, setSource] = useState<string>();
  const selected = sites.filter(s => s.selected);
  const target = sites.find(s => s.connectionId===maintenance);
  const site = upload ? selected[0] : sites.find(s => s.connectionId === source);
  const [saving, setSaving] = useState(false);
  async function selectUpload(site: Connection, selected: boolean) {
    setSaving(true);
    setCompactToken("");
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

  const [reviewIds,setReviewIds]=useState<string[]>();
  const [review, setReview] = useState<Review>();
  async function reloadAfterSync(summary: string) {
    try { sessionStorage.setItem("impeller.sync.summary", summary); }
    catch { /* The database has already changed. Always reload. */ }
    const scope = app.bootstrap?.identity.cacheScope;
    if (scope) await invalidateNoteSnapshots(scope, undefined, true).catch(() => {});
    window.location.reload();
  }

  const personal=target?.provider==="google" || target?.provider==="onedrive";
  const [compactToken,setCompactToken]=useState("");
  async function checkpoint() {
    const operationId=crypto.randomUUID();
    setBusy(true); setOperation(operationId); setCompactToken(""); setMessage("等待原生確認…");
    try {
      const result=await invoke<{kind:string;bytes:number}>("manual_sync",{operationId,connectionId:target?.connectionId,upload:true,checkpoint:true});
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
        operationId, connectionId:target?.connectionId, upload:true, compactToken:token
      });
      if (result.kind==="cancelled") { setMessage("已取消。"); return; }
      if (!result.count || result.after>=result.before) { setMessage("本批沒有可節省空間的同步包。"); return; }
      if (!token) setCompactToken(result.token);
      setMessage((token?(personal?"已新增壓縮副本，未回收原件 ":"已整併 "):"可整併 ")+result.count+" 個同步包，約 "+result.before.toLocaleString()+" → "+result.after.toLocaleString()+" bytes。保留原同步紀錄。"+
        (result.recovered?"已從索引核對發布結果，舊物件回收狀態未知。":result.retained?"部分舊物件未能回收。":""));
    } catch (cause) { setMessage(errors[String(cause)] ?? "請核對 Worker 版本及遠端狀態後重新預覽。Worker 逾時可關閉雲端運算加速。"); }
    finally {setBusy(false);}
  }

  async function sync(choices?: Choice[], only?:string[]) {
    const ids=selected.filter(s=>!only || only.includes(s.connectionId)).map(s=>s.connectionId);
    setCompactToken("");
    const lease = await prepareRestore();
    if (!lease) { setMessage(blockedReason()); return; }
    const operationId = crypto.randomUUID();
    setFailure("");
    setOperation(operationId);
    setBusy(true);
    setMessage("等待原生確認或伺服器回應…");
    try {
      const result = await invoke<Result|Batch>("manual_sync", { operationId, upload, ...(upload ? { connectionIds: ids } : { connectionId: site?.connectionId }), choices: choices ?? null, proof: review?.proof ?? null });
      if(result.kind==="batch"){
        setReview(undefined);
        const failed:string[]=[];
        let reload=false;
        const lines=result.results.map(({id,result:r})=>{
          const entry=sites.find(s=>s.connectionId===id);
          const label=entry ? entry.name+"（"+siteLocation(entry)+"）" : id;
          if("received" in r && r.received>0)reload=true;
          if(r.kind!=="done" || r.incomplete || r.action==="downloaded")failed.push(id);
          const text=r.kind==="done" ? ("已下載 "+r.received+" 項，已上傳 "+r.count+" 項。"+r.summary+(r.unsaved?" 時間未儲存。":""))
            : r.kind==="partial" ? "已套用 "+r.received+" 項，已確認上傳 "+r.sent+" 項。"+(errors[r.code] ?? "上傳未完成")
            : r.kind==="failed" ? (errors[r.code] ?? "未完成，請核對資料及連線。")
            : r.kind==="blocked" ? r.message : r.kind==="cancelled"?"已取消":"已略過";
          return label+"　"+text;
        }).join("\n");
        setRetry(failed);
        const summary=lines;
        if(reload){
          try{sessionStorage.setItem("impeller.sync.retry",JSON.stringify(failed));}catch{/* reload still required */}
          await reloadAfterSync(summary);
        }else{
          setMessage(summary);
          await loadCloudSites().then(setSites).catch(()=>{});
        }
        return;
      }
      if (result.kind === "cancelled") { setReview(undefined); setMessage("已取消。"); return; }
      if (result.kind === "review") {
        setReviewIds(ids);
        setReview(result);
        setMessage(choices ? "資料已變更，請重新比較。" : "");
        return;
      }
      setReview(undefined);
      if (result.kind === "blocked") { setMessage(result.message); return; }
      await loadCloudSites().then(setSites).catch(()=>{});
      if (result.kind === "partial") {
        const text="已套用 "+result.received+" 項雲端變更，已確認上傳 "+result.sent+" 項。"+(errors[result.code] ?? "請重試手動上傳。");
        if(result.received>0)await reloadAfterSync(text);
        else {setMessage(text);setRetry(ids);}
        return;
      }
      if(upload && !result.incomplete && result.action!=="downloaded")setRetry(current=>current.filter(id=>!ids.includes(id)));
      const { action, count, summary } = result;
      const warning = result.unsaved ? " 同步時間未儲存。" : "";
      const details = (summary ? " " + summary : "") + warning + " " + summaryText(result.stats);
      if (result.received > 0 || (action === "downloaded" && summary)) {
        const sent = upload && action !== "downloaded" ? (count ? "已上傳 " + count + " 項變更。" : "沒有待上傳的變更。") : "";
        await reloadAfterSync("已下載 " + result.received + " 項變更。" + sent + details);
        return;
      }
      setMessage((action === "uploaded" ? `已上傳 ${count} 項變更。`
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

  if (review && !busy) return <SyncReview upload={upload} key={review.proof} review={review} busy={busy || frozen} close={close} message={[`來源　${site?.name} · ${site ? siteLocation(site) : ""}（${site?.dataset}）`, message].filter(Boolean).join("　")}
    apply={values => void sync(values,reviewIds)} />;
  return <Dialog eyebrow={upload ? "選擇目的地 · 可複選" : "選擇來源 · 單選"} title={upload ? "手動上傳" : "手動下載"} onClose={() => { if (!busy && !frozen) close(); }}
    description={(upload ? "逐站確認上傳。勾選主站會先比對下載，衝突時暫停後續站。備援有更新請單選下載。" : "下載並檢查衝突，套用後重新載入。") + "按開始並確認後才會連線。可存取該站的人能讀取內容。"}
    footer={<>
      <Button disabled={busy || frozen} onClick={close}>關閉</Button>
      {upload && selected.some(s=>retry.includes(s.connectionId)) && <Button disabled={saving||busy||frozen} onClick={()=>void sync(undefined,retry)}>只重試未完成站</Button>}
      <Button variant="primary" disabled={!site || saving || busy || frozen} onClick={() => void sync()}>{failure ? "重試" : "開始"}</Button>
    </>}>
    <div className="manual-transfer">
      {sites.length > 0 && <div className="card-head">
        <strong>{upload ? "上傳目的地" : "下載來源"}</strong>
        <span className="card-desc">{upload ? "已選 " + selected.length + " / " + sites.length : "限選一站"}</span>
      </div>}
      {sites.map(s => <label key={s.connectionId} className="transfer-site">
        {upload
          ? <input type="checkbox" disabled={busy || frozen || saving} checked={s.selected}
              onChange={event => void selectUpload(s, event.target.checked)} />
          : <input type="radio" name="sync-source" disabled={busy || frozen}
              checked={s.connectionId === source} onChange={() => setSource(s.connectionId)} />}
        <span className="transfer-info">
          <span className="transfer-name"><strong>{s.name}</strong>
            <Badge tone={s.primary ? "success" : "neutral"}>{s.primary ? "主站" : "備援"}</Badge>
            {upload && <span className="pending-count">待傳 {s.pending} 項</span>}
          </span>
          <span>{s.provider === "google" ? "Google Drive" : !s.provider || s.provider === "r2" ? "Cloudflare R2" : s.provider} · {s.dataset}</span>
          <span>{siteLocation(s)}</span>
          <span>上次成功　{s.config.lastSync ? new Date(s.config.lastSync).toLocaleString() : "尚無紀錄"}</span>
        </span>
      </label>)}
      {upload && !busy && sites.length > 0 && <p className="card-desc">每站確認一次後分批上傳。取消時會保留已確認的批次。</p>}
      {upload && sites.length > 0 && !busy && <details className="transfer-maintenance" open={compactToken ? true : undefined}>
        <summary>同步維護</summary>
        <div className="manual-transfer">
      {upload && sites.length>0 && !busy && <label>維護站（與上傳選擇分開）<select value={maintenance} onChange={e=>{setMaintenance(e.target.value);setCompactToken("");setMessage("");}}>
        {sites.map(s=><option key={s.connectionId} value={s.connectionId}>{s.name}</option>)}
      </select></label>}
      {upload && target && !busy && <Button variant="secondary" disabled={frozen} onClick={()=>void checkpoint()}>{target.provider==="folder"?"建立資料夾同步基準":"建立雲端同步基準"}</Button>}
      {upload && target && !busy && <Button variant="secondary" disabled={frozen} onClick={()=>void compact(compactToken)}>
        {compactToken?(personal?"確認新增壓縮副本，保留原件":"確認整併並回收舊物件"):target.provider==="folder"?"預覽資料夾同步包整併":"預覽雲端同步包整併"}</Button>}
        </div>
      </details>}
      {failure === "capacity" && <div>
        <Button onClick={() => { close(); app.setTagTab("files"); app.setMobilePanel("files"); window.dispatchEvent(new Event("sort-files-by-size")); }}>管理檔案</Button>
        <Button onClick={() => { close(); app.setSettingsTab("files"); app.setSettingsOpen(true); }}>調整容量上限</Button>
      </div>}
      {sites.length===0 && <p>請先從頭像選單開啟同步設定。</p>}
      {busy ? <TransferProgress sites={sites} key={operation} id={operation} /> : message && <p role="status" className="transfer-result">{message}</p>}
    </div>
  </Dialog>;
}
