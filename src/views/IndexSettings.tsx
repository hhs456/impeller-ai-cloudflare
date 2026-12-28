import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { runSemanticBatch, type SemanticStatus } from "../lib/semantic-batch";
import { EmbeddingModelPicker } from "./EmbeddingModelPicker";
import { Button } from "../ui/primitives";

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

type Workspace = { id: string; name: string };

export function IndexSettings({ workspaces, initialId, credentialReady }: {
  workspaces: Workspace[]; initialId: string; credentialReady: boolean;
}) {
  const [selected, setSelected] = useState(initialId);
  const workspace = workspaces.find(w => w.id === selected) ?? workspaces[0];
  if (!workspace) return <p>請先回首頁建立工作區，再管理索引。</p>;
  return <WorkspaceIndexes key={workspace.id} workspace={workspace} workspaces={workspaces}
    select={setSelected} credentialReady={credentialReady} />;
}

function WorkspaceIndexes({ workspace, workspaces, select, credentialReady }: {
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
  const [draftModel, setDraftModel] = useState("");
  const stop = useRef(false);
  useEffect(() => {
    let active = true;
    stop.current = false;
    void api<SemanticStatus>(path).then(value => { if (active) setStatus(value); },
      e => { if (active) setError(e.message); });
    return () => { active = false; stop.current = true; };
  }, [path]);

  async function update(batch: boolean, model?: string) {
    if (!status || busy) return;
    setBusy(true);
    setError("");
    try {
      if (batch) {
        stop.current = false;
        setPausing(false);
        setRunning(true);
        setFailed(false);
        await runSemanticBatch(status, () => api<SemanticStatus>(path + "/index", { method: "POST" }),
          setStatus, () => stop.current);
      } else {
        setStatus(await api<SemanticStatus>(path, { method: "PUT", body: JSON.stringify(model ? { model } : { enabled: !status.enabled }) }));
        if (model) { setFailed(false); setDraftModel(""); }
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
    <div className="settings-cols">
      <LocalCard id={id} onBusy={setRebuilding} />
      <HistoryCard key={id} id={id}/>
      <section className="card">
        <header className="card-head"><div><span className="card-kicker">選配 · 可能產生費用</span><h2>語意向量索引</h2></div></header>
        <p className="card-desc">語意搜尋開關及模型適用所有工作區，索引進度與建立操作只針對所選工作區。啟用後，聊天語意查詢會將查詢文字傳送至 OpenRouter。手動開始後，會逐篇傳送缺少向量的筆記片段。暫停或離開分頁時會完成當前請求。</p>
        {status && <>
          <EmbeddingModelPicker key={status.model} status={status} disabled={busy} onDraft={setDraftModel}
            apply={model => void update(false, model)} />
          <progress aria-label="向量索引進度" value={status.indexed} max={status.total || 1} style={{ width: "100%" }} />
          <p className="card-desc" aria-live="polite">已完成 {status.indexed} / {status.total}　待處理 {Math.max(0,status.total-status.indexed-Number(failed))}　本次失敗 {Number(failed)}</p>
        </>}
        {!credentialReady && <p className="card-desc">請先設定 OpenRouter 憑證。</p>}
        {error && <p role="alert">{error}</p>}
        <div className="key-row" style={{ flexWrap: "wrap" }}>
          <Button disabled={busy || !status} onClick={() => void update(false)}>{status?.enabled ? "關閉語意搜尋" : "啟用語意搜尋"}</Button>
          {running ? <Button disabled={pausing} onClick={() => { stop.current = true; setPausing(true); }}>{pausing ? "正在暫停…" : "暫停"}</Button>
            : <Button disabled={busy || (!!draftModel && draftModel !== status?.model) || !credentialReady || !status?.enabled || status.indexed >= status.total}
                onClick={() => void update(true)}>{failed ? "重試並接續" : status?.indexed && status.indexed < status.total ? "接續建立" : "開始建立"}</Button>}
        </div>
      </section>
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
