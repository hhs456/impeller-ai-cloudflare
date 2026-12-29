import { SyncSimulation } from "./SyncSimulation";
import { SyncHistory } from "./SyncReview";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../ui/primitives";
import { errors, siteLocation, loadCloudSites, type CloudSite } from "../lib/sync-settings";

export function SyncSettings({ datasetId }: { datasetId: string }) {
  const [folder,setFolder]=useState(false);
  const android=/Android/i.test(navigator.userAgent);
  const [origin, setOrigin] = useState("");
  const [dataset, setDataset] = useState(datasetId);
  const [acceleration, setAcceleration] = useState(false);
  const [vectors, setVectors] = useState(false);
  const [token, setToken] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);


  const [sites,setSites]=useState<CloudSite[]>([]);
  const [id,setId]=useState("");
  const [name,setName]=useState("");
  const current=sites.find(s=>s.connectionId===id);
  function edit(site?:CloudSite, list=sites){
    setFolder(site?.provider==="folder");
    setId(site?.connectionId ?? "");
    setName(site?.name ?? "");
    setOrigin(site?.endpoint ?? (list.length ? "" : localStorage.getItem("impeller.sync.origin") ?? ""));
    setDataset(site?.dataset ?? list[0]?.dataset ?? datasetId);
    setAcceleration(site?.config.acceleration ?? false);
    setVectors(site?.config.vectors ?? false);
    setToken("");
    setMessage("");
  }
  async function refresh(endpoint?:string){
    const list=await loadCloudSites();
    setSites(list);
    edit(list.find(s=>s.endpoint===endpoint) ?? list[0],list);
    window.dispatchEvent(new Event("note-markers-changed"));
  }
  useEffect(() => {
    void refresh().catch(()=>setMessage(errors.storage)).finally(()=>setBusy(false));
  }, [datasetId]);

  async function manage(action:string){
    setBusy(true);
    try{
      const result=await invoke<string>("manage_cloud",{action,connectionId:id});
      await refresh(origin);
      setMessage(result);
    }catch(e){
      if(String(e)==="keyCleanup")await refresh();
      setMessage(errors[String(e)] ?? "請確認兩站進度、未決傳輸及附件均已同步。");
    }finally{setBusy(false);}
  }

  async function save() {
    setBusy(true);
    setMessage("");
    const server = origin.trim().replace(/\/+$/, "");
    try {
      const endpoint=await invoke<string>("save_sync_settings", { folderPath:folder ? origin.trim() : null, connectionId:id || null, name:name.trim(), origin: server, dataset: dataset.trim(), token: token.trim(), vectors, acceleration });
      await refresh(endpoint);
      setMessage(folder ? "已儲存資料夾連線。請從頭像選單手動上傳或下載。" : "已儲存於此裝置，尚未連線驗證。請從頭像選單選擇手動上傳或手動下載。");
    } catch (cause) {
      setMessage(errors[String(cause)] ?? errors.storage);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card settings-stack" onChange={() => setMessage("")}>
      <header className="card-head"><h2>手動同步</h2></header>
      <p className="card-desc">首台使用本機資料集 ID 上傳。第二台須為空白，請填入首台的 ID 後下載。R2 每台裝置各用自己的權杖。</p>
      <p className="card-desc">本機 ID　{datasetId}</p>
      <label>同步連線<select disabled={busy} value={id} onChange={e=>edit(sites.find(s=>s.connectionId===e.target.value))}>
        {sites.map(s=><option key={s.connectionId} value={s.connectionId}>{s.primary?"主站":"備援"} · {s.provider==="folder"?"資料夾":"R2"} · {s.name}</option>)}
        <option value="">新增連線</option>
      </select></label>
      <label>後端<select disabled={busy || !!id} value={folder?"folder":"cloudflare"} onChange={e=>{
        setFolder(e.target.value==="folder"); setOrigin(""); setToken(""); setAcceleration(false);
      }}>
        <option value="cloudflare">Cloudflare R2</option>
        <option value="folder" disabled={android}>本機資料夾{android?"（Android 尚未開放）":""}</option>
      </select></label>
      {folder ? <p className="card-desc">請使用已存在、可信任的本機 NTFS 專用資料夾。儲存時會建立或開啟未加密的 Impeller.sync。請勿放在網路磁碟或雲端同步目錄。同碟副本不算異地備份。變更位置請新增連線。</p> :
      <p className="card-desc">每站使用獨立 Worker 來源。請勿將同一儲存位置以不同網域重複加入，共用帳號或儲存桶可能同時失效。改用其他帳號或位置請新增連線。</p>}
      <label>連線名稱<input disabled={busy} value={name} onChange={e=>setName(e.target.value)}/></label>
      {folder ? <label>資料夾完整路徑<input disabled={busy || !!id} placeholder="D:\Impeller" value={current ? siteLocation(current) : origin} onChange={e=>setOrigin(e.target.value)} /></label> :
      <label>同步伺服器<input style={{ width: "100%" }} type="url" placeholder="https://…" value={origin} disabled={busy || !!id} onChange={e => { setOrigin(e.target.value); setToken(""); setAcceleration(false); }} /></label>}
      <label>資料集 ID<input style={{ width: "100%" }} value={dataset} disabled={busy || sites.length>0} onChange={e => { setDataset(e.target.value); setToken(""); setAcceleration(false); }} /></label>
      {!folder && <><label>裝置權杖<input style={{ width: "100%" }} type="password" autoComplete="off" placeholder="已儲存可留空" value={token} disabled={busy} onChange={e => setToken(e.target.value)} /></label>
      <p className="card-desc">權杖只存入系統憑證庫。編輯現有連線時可留空，重新授權請填新權杖。</p>
      <label><input type="checkbox" checked={acceleration} disabled={busy} onChange={e => setAcceleration(e.target.checked)} /> 啟用雲端運算加速</label>
      <p className="card-desc">只套用於本裝置此連線。開啟會使用 Worker CPU，可能收費。關閉需新版 Worker，由裝置整併和解壓，可能增加耗電及流量。儲存後請重新預覽整併。</p></>}
      <label><input type="checkbox" checked={vectors} disabled={busy} onChange={e => setVectors(e.target.checked)} /> 同步語意向量</label>
      <p className="card-desc">手動同步時交換所有工作區目前模型的向量，減少重複建立索引的費用。可存取該站的人能讀取向量，關閉後仍會保留已上傳的快取。</p>
      <Button variant="primary" disabled={busy || !origin.trim() || !dataset.trim()} onClick={() => void save()}>儲存同步設定</Button>
      {current && <>
        <p className="card-desc">舊站已同步過的內容若缺少重播資料，請選取完整原站重建後，再上傳到新站。變更主站會連線核對進度。移除只清除此裝置的設定與憑證。</p>
        <Button disabled={busy} onClick={()=>void manage("initialize")}>重建重播資料</Button>
        <Button disabled={busy} onClick={()=>void manage(current.primary?"disable":"switch")}>{current.primary?"預覽停用主站":"預覽切換主站"}</Button>
        {current.primary && !current.config.lastSync && <Button disabled={busy} onClick={()=>void manage("forget")}>移除未同步主站</Button>}
        {!current.primary && <Button disabled={busy} onClick={()=>void manage("remove")}>移除備援</Button>}
      </>}
      <span role="status">{message}</span>
      <SyncHistory />
      {import.meta.env.DEV && <SyncSimulation />}
    </section>
  );
}
