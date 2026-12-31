import { SyncSimulation } from "./SyncSimulation";
import { SyncHistory } from "./SyncReview";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../ui/primitives";
import { errors, loadCloudSites, type CloudSite } from "../lib/sync-settings";

export function SyncSettings({ datasetId }: { datasetId: string }) {
  const [drive,setDrive]=useState("");
  const [options,setOptions]=useState<string[]>([]);
  const [create,setCreate]=useState(false);
  const [code,setCode]=useState("");
  useEffect(()=>{void invoke<string[]>("drive_options").then(setOptions).catch(()=>setOptions([]));},[]);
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
  const visible=sites.filter(s=>s.provider!=="folder");
  const current=visible.find(s=>s.connectionId===id);
  function edit(site?:CloudSite, list=sites){
    setDrive(site?.provider==="google" || site?.provider==="onedrive" ? site.provider : "");
    setCreate(false); setCode("");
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
    const shown=list.filter(s=>s.provider!=="folder");
    edit(shown.find(s=>s.endpoint===endpoint) ?? shown[0],list);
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
      if(drive){
        const [endpoint,marker]=await invoke<[string,string]>("connect_drive",{service:drive,connectionId:id||null,name:name.trim(),dataset:dataset.trim(),create,code:code.trim(),vectors});
        await refresh(endpoint);
        setMessage("已核對並儲存連線，請從頭像選單手動同步。"+(marker?" Google 配對碼（請自行保存） "+marker:""));
        return;
      }
      const endpoint=await invoke<string>("save_sync_settings", { folderPath:null, connectionId:id || null, name:name.trim(), origin: server, dataset: dataset.trim(), token: token.trim(), vectors, acceleration });
      await refresh(endpoint);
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
      <p className="card-desc">首台使用本機資料集 ID 上傳。第二台須為空白，請填入首台的 ID 後下載。R2 每台裝置各用自己的權杖。</p>
      {current && <p className="card-desc">目前同步站 · {current.name} · 本機待上傳 {current.pending} 筆。遠端狀態尚未查驗。</p>}
      <p className="card-desc">本機 ID　{datasetId}</p>
      <label>同步連線<select disabled={busy} value={id} onChange={e=>edit(visible.find(s=>s.connectionId===e.target.value))}>
        {visible.map(s=><option key={s.connectionId} value={s.connectionId}>{s.primary?"主站":"備援"} · {s.provider==="google"?"Google Drive":s.provider==="onedrive"?"OneDrive":"R2"} · {s.name}</option>)}
        <option value="">新增連線</option>
      </select></label>
      <label>後端<select disabled={busy || !!id} value={drive || "cloudflare"} onChange={e=>{
        setDrive(["google","onedrive"].includes(e.target.value)?e.target.value:"");
        setCreate(false); setCode("");
        setOrigin(""); setToken(""); setAcceleration(false);
      }}>
        <option value="cloudflare">Cloudflare R2</option>
        <option value="google" disabled={!options.includes("google")}>Google Drive（測試）{options.includes("google")?"":android?"（Android 尚未開放）":"（未設定登入）"}</option>
      </select></label>
      {drive ? <>
        <p className="card-desc">{android && drive==="google" ? "請使用 Google Play 服務選擇帳號。手動同步或管理連線時，請再次選擇同一帳號。" : "請在系統瀏覽器登入自己的個人帳號。"}儲存或重新登入會讀取版本鏈。內容未加密，使用個人雲端配額，單一物件最多 5 MiB。移除本機連線後，仍可到供應商帳戶撤銷授權。</p>
        {!id && <label><input type="checkbox" checked={create} onChange={e=>{setCreate(e.target.checked);setCode("");}}/> 僅首台裝置可勾選，找不到資料集時建立。多台同時建立可能造成分叉。</label>}
        {drive==="google" && !id && !create && <label>Google 配對碼（選填，核對首台顯示的代碼）<input maxLength={200} value={code} onChange={e=>setCode(e.target.value)}/></label>}
      </> :
      <p className="card-desc">此處僅接受 Cloudflare R2 同步設定，請勿填入 Microsoft 或 Google 帳號密碼或權杖。每站使用獨立 Worker 來源。請勿將同一儲存位置以不同網域重複加入，共用帳號或儲存桶可能同時失效。改用其他帳號或位置請新增連線。</p>}
      <label>連線名稱<input disabled={busy} value={name} onChange={e=>setName(e.target.value)}/></label>
      {drive ? null :
      <label>同步伺服器<input style={{ width: "100%" }} type="url" placeholder="https://…" value={origin} disabled={busy || !!id} onChange={e => { setOrigin(e.target.value); setToken(""); setAcceleration(false); }} /></label>}
      <label>資料集 ID<input style={{ width: "100%" }} value={dataset} disabled={busy || sites.length>0} onChange={e => { setDataset(e.target.value); setToken(""); setAcceleration(false); }} /></label>
      {!drive && <><label>裝置權杖<input style={{ width: "100%" }} type="password" autoComplete="off" placeholder="已儲存可留空" value={token} disabled={busy} onChange={e => setToken(e.target.value)} /></label>
      <p className="card-desc">權杖只存入系統憑證庫。編輯現有連線時可留空，重新授權請填新權杖。</p>
      <label><input type="checkbox" checked={acceleration} disabled={busy} onChange={e => setAcceleration(e.target.checked)} /> 啟用雲端運算加速</label>
      <p className="card-desc">只套用於本裝置此連線。開啟會使用 Worker CPU，可能收費。關閉需新版 Worker，由裝置整併和解壓，可能增加耗電及流量。儲存後請重新預覽整併。</p></>}
      <label><input type="checkbox" checked={vectors} disabled={busy} onChange={e => setVectors(e.target.checked)} /> 同步語意向量</label>
      <p className="card-desc">Google Drive 上傳會先處理一般資料，待傳項目清空後再比對清單，分批上傳缺少的向量。舊版無法讀取新向量包，請先更新其他裝置。手動同步時交換所有工作區目前模型的向量，減少重複建立索引的費用。可存取該站的人能讀取向量，關閉後仍會保留已上傳的快取。</p>
      <Button variant="primary" disabled={busy || (drive ? !options.includes(drive) : !origin.trim()) || !dataset.trim()} onClick={() => void save()}>{drive?"登入並儲存連線":"儲存同步設定"}</Button>
      {current && <>
        <p className="card-desc">選取空白新站並手動上傳，系統會從本機準備資料。中斷後再次手動上傳即可繼續。變更主站會連線核對進度。移除只清除此裝置的設定與憑證。</p>
        {!current.primary && <Button disabled={busy} onClick={()=>void manage("takeover")}>原主站失效時接管</Button>}
        <details><summary>進階修復</summary><Button disabled={busy} onClick={()=>void manage("initialize")}>核對舊站歷史</Button>
          <Button disabled={busy} onClick={()=>void manage("restartBootstrap")}>重新準備未完成的初始化</Button>
          {(current.provider==="cloudflare" || current.provider==="google") && <>
            <Button disabled={busy} onClick={()=>void manage("cleanupBootstrap")}>預覽清理未引用的初始化分塊</Button>
            <p className="card-desc">僅檢查本版起在此裝置重新準備時放棄的分塊。新快照發布後可預覽數量與大小，需另行確認才會永久刪除。查驗可能增加流量費用。</p>
          </>}
        </details>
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
