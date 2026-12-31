import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { runSemanticBatch, type SemanticStatus } from "../lib/semantic-batch";
import { EmbeddingModelPicker } from "./EmbeddingModelPicker";
import { Button, Segmented } from "../ui/primitives";

type LocalStatus = { notes: number; noteTotal: number; pages: number; pageTotal: number; wiki: number };

function LocalCard({ id, onBusy }: { id: string; onBusy: (busy: boolean) => void }) {
  const path = `/api/workspaces/${id}/indexes`;
  const [status, setStatus] = useState<LocalStatus>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let active = true;
    void api<LocalStatus>(path).then(value => { if (active) setStatus(value); },
      e => { if (active) setError(e.message); }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [path]);

  async function rebuild() {
    onBusy(true);
    setBusy(true);
    setError("");
    try { setStatus(await api<LocalStatus>(path, { method: "POST" })); }
    catch (e) { setError(e instanceof Error ? e.message : "重建失敗"); }
    finally { setBusy(false); onBusy(false); }
  }
  return <section className="card">
    <header className="card-head"><div><span className="card-kicker">完全離線</span><h2>本機索引</h2></div></header>
    {status && <div className="card-desc">
      <p>筆記標籤　{status.notes} / {status.noteTotal}</p>
      <p>標籤頁　{status.pages} / {status.pageTotal}</p>
      <p>Wiki 連結　{status.wiki} / {status.noteTotal}</p>
    </div>}
    <p className="card-desc">文字搜尋使用 SQLite LIKE，支援中文及子字串。</p>
    {error && <p role="alert">{error}</p>}
    <Button loading={busy} disabled={busy} onClick={() => void rebuild()}>重建本機索引</Button>
  </section>;
}

const modelPath = "/api/settings/local-embedding";
type ModelFiles = {id:string; ready:boolean; size:number; bytes:number; path:string; busy:boolean; android:boolean};
type Workspace = { id: string; name: string };

export function IndexSettings({ workspaces, initialId, credentialReady }: {
  workspaces: Workspace[]; initialId: string; credentialReady: boolean;
}) {
  const [section, setSection] = useState("semantic");
  const [selected, setSelected] = useState(initialId);
  const workspace = workspaces.find(w => w.id === selected) ?? workspaces[0];
  if (!workspace) return <p>請先回首頁建立工作區，再管理索引。</p>;
  const tabs = [
    { value: "semantic", label: "語意搜尋" },
    { value: "local", label: "本機索引" },
    { value: "history", label: "筆記歷史" },
  ];
  return <>
    <div className="model-sections">
      <Segmented ariaLabel="索引分類" value={section} options={tabs} onChange={setSection} />
    </div>
    <WorkspaceIndexes section={section} key={workspace.id} workspace={workspace} workspaces={workspaces}
    select={setSelected} credentialReady={credentialReady} />
  </>;
}

function WorkspaceIndexes({ workspace, workspaces, select, credentialReady, section }: {
  section: string;
  workspace: Workspace; workspaces: Workspace[]; select: (id: string) => void; credentialReady: boolean;
}) {
  const [rebuilding, setRebuilding] = useState(false);
  const id = encodeURIComponent(workspace.id);
  const path = `/api/settings/semantic/${id}`;
  const [status, setStatus] = useState<SemanticStatus>();
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState("");
  const [connection,setConnection] = useState<{id:string; name:string}>();
  const [files,setFiles]=useState<ModelFiles>();
  const [importing,setImporting]=useState(false);
  const [downloading,setDownloading]=useState(false);
  const [charging,setCharging]=useState(false);
  const local = status?.model.startsWith("builtin/") ?? false;
  const ready = local ? files?.ready : credentialReady;
  useEffect(()=>{
    if(import.meta.env.MODE!=="native") return;
    let active=true;
    let timer:number|undefined;
    const load=()=>void api<ModelFiles>(modelPath).then(value=>{
      if(!active) return;
      setFiles(value);
      if(value.busy || downloading) timer=window.setTimeout(load,800);
    },()=>{if(active) setError("無法取得本機模型狀態。");});
    load();
    return ()=>{active=false;window.clearTimeout(timer);};
  },[downloading]);
  async function manage(action:"download"|"remove"|"pause"|"import"){
    if(action!=="pause"){setBusy(true);setImporting(action==="import");setDownloading(true);setError("");}
    try{setFiles(await api<ModelFiles>(modelPath,{method:"POST",body:action}));}
    catch(e){setError(e instanceof Error?e.message:"本機模型操作失敗。");}
    finally{if(action!=="pause"){setImporting(false);setDownloading(false);setBusy(false);}}
  }
  async function power(model:string) {
    if(!charging || model!==files?.id || !files.android) return;
    const result=await api<{charging:boolean}>(modelPath,{method:"POST",body:"charging"});
    if(!result.charging) throw new Error("裝置未充電，已暫停。接上電源後可接續建立。");
  }
  const [candidate,setCandidate] = useState<SemanticStatus>();
  const [draftModel, setDraftModel] = useState("");
  const stop = useRef(false);
  useEffect(() => {
    let active = true;
    stop.current = false;
    if (import.meta.env.MODE === "native") {
      void api<{id?:string; name?:string}>(path + "/connection").then(info => {
        if (active && info.id && info.name) setConnection({id:info.id,name:info.name});
      }, e => { if (active) setError(e.message); });
    }
    void api<SemanticStatus>(path).then(value => { if (active) setStatus(value); },
      e => { if (active) setError(e.message); });
    return () => { active = false; stop.current = true; };
  }, [path]);

  async function prepare() {
    if (busy || !status || !draftModel || draftModel === status.model) return;
    setBusy(true);
    setError("");
    setPausing(false);
    setRunning(true);
    stop.current = false;
    const request = (preview: boolean) => api<SemanticStatus>(path + "/prepare", {
      method: "POST", body: JSON.stringify({preview, model: draftModel, original: status.model})
    });
    try {
      const initial = await request(true);
      setCandidate(initial);
      await runSemanticBatch(initial, async () => {await power(draftModel);return request(false);}, setCandidate, () => stop.current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "預先建立失敗，原模型仍保留。");
    } finally {
      setRunning(false);
      setBusy(false);
    }
  }

  async function update(batch: boolean, model?: string) {
    const connectionModel = !!model && model === connection?.id;
    if (!status || busy) return;
    setBusy(true);
    setError("");
    try {
      if (batch) {
        stop.current = false;
        setPausing(false);
        setRunning(true);
        setFailed(false);
        await runSemanticBatch(status, async () => {await power(status.model);return api<SemanticStatus>(path + "/index", { method: "POST" });},
          setStatus, () => stop.current);
      } else {
        setStatus(await api<SemanticStatus>(path, { method: "PUT", body: JSON.stringify(connectionModel ? {connectionModel,model} : model ? { model } : { enabled: !status.enabled }) }));
        if (model || connectionModel) { setFailed(false); setDraftModel(""); setCandidate(undefined); }
      }
    } catch (e) {
      if (batch) setFailed(true);
      setError(e instanceof Error ? e.message : "語意搜尋操作失敗。");
    } finally {
      setRunning(false);
      setBusy(false);
    }
  }

  return <>
    <label className="field">工作區
      <select value={workspace.id} disabled={busy || rebuilding} onChange={event => select(event.target.value)}>
        {workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
      </select>
    </label>
    <div hidden={section !== "local"}><LocalCard id={id} onBusy={setRebuilding} /></div>
    <div hidden={section !== "history"}><HistoryCard key={id} id={id}/></div>
    {section !== "semantic" && busy && <p role="status">語意搜尋作業進行中，切回「語意搜尋」查看進度。</p>}
    <div hidden={section !== "semantic"}>
    <div className="settings-cols">
      {files && <section className="card">
        <header className="card-head"><div><span className="card-kicker">推薦 · 離線 · 不需帳號</span><h2>本機語意索引</h2></div></header>
        <p className="card-desc">multilingual-e5-small · 384 維 · INT8 · MIT。可下載或離線匯入，模型不隨筆記同步。雲端對話仍可能取得相關筆記片段。</p>
        <progress value={files.bytes} max={files.size} aria-label="模型下載進度" style={{width:"100%"}} />
        <p role="status">{importing?"匯入中":files.ready?"已安裝":files.busy?"下載中":"尚未完成"} · {(files.bytes/1e6).toFixed(1)} / {(files.size/1e6).toFixed(1)} MB</p>
        <details><summary>離線安裝與儲存位置</summary><p>從發布說明取得指定版本的 tokenizer.json 和 model.onnx，複製到本機。按「離線匯入」依序選取這兩個檔案，校驗通過後即可選用。</p><p style={{overflowWrap:"anywhere"}}>Hugging Face · intfloat/multilingual-e5-small · 614241f6<br/>{files.path}</p></details>
        <div className="key-row" style={{flexWrap:"wrap"}}>
          {importing ? null : files.busy ? <Button onClick={()=>void manage("pause")}>暫停下載</Button> : <>
            <Button disabled={busy} onClick={()=>void manage("download")}>{files.ready?"驗證或修復":files.bytes?"接續下載":"下載模型"}</Button>
            <Button disabled={busy} onClick={()=>void manage("import")}>離線匯入</Button>
            {files.ready && !local && <Button disabled={busy || rebuilding} onClick={()=>void update(false,files.id)}>選用本機 E5</Button>}
            {!!files.bytes && <Button disabled={busy} onClick={()=>void manage("remove")}>移除模型</Button>}
          </>}
        </div>
        {files.android && <label><input type="checkbox" disabled={busy} checked={charging} onChange={e=>setCharging(e.target.checked)}/>此頁本機批次只在充電時建立</label>}
        {local && <p className="card-desc">已選用本機 E5。啟用語意搜尋並建立索引後，在「搜尋與命令」輸入文字，按「本機語意搜尋」。</p>}
      </section>}
      <section className="card">
        <header className="card-head"><div><span className="card-kicker">選配 · 可能產生費用</span><h2>語意向量索引</h2></div></header>
        <p className="card-desc">語意搜尋開關及模型適用所有工作區，索引進度與建立操作只針對所選工作區。{local?"本機索引不傳送筆記至索引服務。":"啟用後，查詢文字與建立索引的筆記片段會送至工作區的索引服務。"}暫停或離開分頁時會完成當前請求。</p>
        {status && <>
          <EmbeddingModelPicker localModel={files?.ready ? files.id : undefined} connection={connection} key={status.model} status={status} disabled={busy} onDraft={model => {setDraftModel(model); setCandidate(undefined);}}
            apply={model => void update(false, model)} />
          {import.meta.env.MODE === "native" && draftModel && draftModel !== status.model && <>
            <p className="card-desc">{draftModel===files?.id?"在本機逐篇建立，不產生 API 費用。":"用工作區的索引連線傳送片段，可能產生費用。"}原模型保持選用，完成後按「套用模型」切換所有工作區。</p>
            <Button disabled={busy || rebuilding || !status.enabled || (draftModel===files?.id ? !files.ready : !credentialReady)}
              onClick={() => void prepare()}>預先建立所選模型索引</Button>
            {candidate && <p role="status">所選模型　{candidate.indexed} / {candidate.total} 篇</p>}
          </>}
          {!local && connection && connection.id !== status.model && <>
            <p className="card-desc">索引連線指定 {connection.name}。目前模型不相符，向量查詢與建立會停用。可在清單選擇連線模型預先建立，再套用。</p>
            <Button disabled={busy || rebuilding} onClick={() => void update(false, connection.id)}>套用自訂連線模型</Button>
          </>}
          <progress aria-label="向量索引進度" value={status.indexed} max={status.total || 1} style={{ width: "100%" }} />
          <p className="card-desc" aria-live="polite">已完成 {status.indexed} / {status.total}　待處理 {Math.max(0,status.total-status.indexed-Number(failed))}　本次失敗 {Number(failed)}</p>
        </>}
        {import.meta.env.MODE === "native" && status && <Inventory key={id} path={path} status={status}
          busy={busy || rebuilding} setBusy={setBusy} refresh={setStatus} />}
        {!ready && <p className="card-desc">{local?"請先下載或離線匯入本機模型。":"請先設定索引連線或選用本機 E5。"}</p>}
        {error && <p role="alert">{error}</p>}
        <div className="key-row" style={{ flexWrap: "wrap" }}>
          <Button disabled={busy || !status} onClick={() => void update(false)}>{status?.enabled ? "關閉語意搜尋" : "啟用語意搜尋"}</Button>
          {running ? <Button disabled={pausing} onClick={() => { stop.current = true; setPausing(true); }}>{pausing ? "正在暫停…" : "暫停"}</Button>
            : <Button disabled={busy || (!!draftModel && draftModel !== status?.model) || !ready || !status?.enabled || status.indexed >= status.total}
                onClick={() => void update(true)}>{failed ? "重試並接續" : status?.indexed && status.indexed < status.total ? "接續建立" : "開始建立"}</Button>}
        </div>
      </section>
    </div>
    </div>
  </>;
}

type HistoryPlan = {count:number; total:number; bytes:number; estimate:number; token:string};
function HistoryCard({id}:{id:string}) {
  const key = "history-retention-" + id;
  const [limit,setLimit] = useState(() => {
    if (typeof window === "undefined") return 30;
    const value=Number(window.localStorage.getItem(key) ?? 30);
    return [0,10,30,50,100].includes(value) ? value : 30;
  });
  const [busy,setBusy]=useState(false);
  const [plan,setPlan]=useState<HistoryPlan>();
  const [message,setMessage]=useState("");
  async function run(clean:boolean) {
    if (busy || (clean && !plan)) return;
    setBusy(true); setMessage("");
    try {
      const result=await api<HistoryPlan>("/api/workspaces/"+encodeURIComponent(id)+"/history",{
        method:"POST",body:JSON.stringify({limit,action:clean?"clean":"plan",token:clean?plan?.token:undefined})
      });
      setPlan(clean?undefined:result);
      if (clean) setMessage("已整理本機歷史，移除 "+result.count+" 個版本。");
    } catch (cause) {
      setPlan(undefined); setMessage(cause instanceof Error ? cause.message : "無法讀取歷史。");
    } finally {setBusy(false);}
  }
  return <section className="card">
    <header className="card-head"><div><span className="card-kicker">目前工作區 · 本機</span><h2>筆記歷史版本</h2></div></header>
    <label>每篇保留最近 <select disabled={busy} value={limit} onChange={e=>{
      setLimit(Number(e.target.value)); localStorage.setItem(key,e.target.value); setPlan(undefined); setMessage("");
    }}>{[10,30,50,100,0].map(n=><option key={n} value={n}>{n?n+" 版":"全部"}</option>)}</select></label>
    <p className="card-desc">額外保護最近 20 個重要版本、手動釘選、每月正文代表及待同步版本。僅在確認時整理，不會清理雲端。</p>
    <Button disabled={busy} onClick={()=>void run(false)}>統計容量並預覽</Button>
    {plan && <>
      <p>共 {plan.total} 版，正文及差異 {plan.bytes.toLocaleString()} bytes。預計移除 {plan.count} 版，約 {plan.estimate.toLocaleString()} bytes。重新編碼後的實際用量可能不同。</p>
      <Button disabled={busy || !plan.total} onClick={()=>void run(true)}>{plan.count?"確認永久移除舊版並整理":"重新編碼保留版本"}</Button>
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}

type InventoryRow = {
  active: boolean; source: string; provider: string; model: string; dimensions: number; chunker: number;
  stored: number; indexed: number; bytes: number;
};

function Inventory({path, status, busy, setBusy, refresh}: {
  path: string; status: SemanticStatus; busy: boolean;
  setBusy: (busy: boolean) => void; refresh: (value: SemanticStatus) => void;
}) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<InventoryRow[]>();
  const [error, setError] = useState("");
  const url = path + "/inventory";
  useEffect(() => {
    if (!open || busy) return;
    let active = true;
    void api<InventoryRow[]>(url).then(value => { if (active) setRows(value); },
      e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [url, status, open, busy]);

  async function clear(row: InventoryRow) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      setRows(await api<InventoryRow[]>(url, {method: "POST", body: JSON.stringify(row)}));
      refresh(await api<SemanticStatus>(path));
    } catch (e) {
      setError(e instanceof Error ? e.message : "無法清除索引。");
    } finally { setBusy(false); }
  }

  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>本機已儲存的向量</summary>
    <p className="card-desc">只搜尋目前模型的有效向量。切換模型會保留其他索引。容量只計向量資料，不含文字與資料庫額外空間。</p>
    {error && <p role="alert">{error}</p>}
    {rows?.length === 0 && <p>此工作區尚未儲存向量。</p>}
    {rows?.map(row => <div key={JSON.stringify([row.provider,row.model,row.dimensions,row.chunker])} style={{overflowWrap:"anywhere"}}>
      <strong>{row.active && "目前選用 · "}{row.model}</strong>
      <p className="card-desc">{row.source} · {row.dimensions} 維 · 切段 v{row.chunker} · {row.bytes.toLocaleString()} bytes</p>
      <p>有效 {row.indexed} / {status.total} 篇 · 過期或不相容 {row.stored-row.indexed} 篇 · 未建立 {Math.max(0,status.total-row.stored)} 篇</p>
      <Button disabled={busy} onClick={() => void clear(row)}>清除此組本機向量</Button>
    </div>)}
  </details>;
}
