import { useState } from "react";
import { api } from "../../lib/api";
import type { AppController } from "../../lib/useApp";
import { Dialog } from "../../ui/overlay";
import { Button } from "../../ui/primitives";

type Preview = { token: string; items: {id:string; from:string; to:string; links:number}[];
  moved:number; skipped:number; indexWarning?:boolean };

export function BatchMove({app}:{app:AppController}) {
  const [open,setOpen] = useState(false);
  const [folder,setFolder] = useState("");
  const [filter,setFilter] = useState("");
  const [selected,setSelected] = useState(new Set<string>());
  const [destination,setDestination] = useState("");
  const [root,setRoot] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [plan,setPlan] = useState<Preview>();
  if (!open) return <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>多選移動</Button>;
  const folders = [...new Set(app.notes.flatMap(n => {
    const parts = n.path.split("/");
    return parts.slice(0,-1).map((_,i) => parts.slice(0,i+1).join("/"));
  }))].sort();
  const chosen = app.notes.filter(n => folder ? n.path.startsWith(folder + "/") : selected.has(n.id));
  const close = () => {
    setOpen(false); setPlan(undefined); setSelected(new Set()); setFolder(""); setFilter("");
    setDestination(""); setRoot(false); setError("");
  };
  const submit = async () => {
    if (busy || app.hasPendingEdits()) return;
    setBusy(true); setError("");
    try {
      const request = () => api<Preview>("/api/batch-move",{method:"POST",body:JSON.stringify({
        workspaceId:app.workspaceId, folder:folder || undefined, destination:root ? "" : destination.trim(),
        items:chosen.map(({id,version}) => ({id,version})), action:plan ? "move":"preview", token:plan?.token
      })});
      const result = await (plan ? app.mutateSavedNotes(request) : request());
      if (!plan) { setPlan(result); return; }
      close();
      app.toast({tone:result.indexWarning?"warning":"success",title:"已移動 " + result.moved + " 篇，略過 " + result.skipped + " 篇",
        detail:result.indexWarning?"索引未能更新，請在設定重建索引。":undefined});
    } catch (cause) {
      setPlan(undefined);
      setError(cause instanceof Error ? cause.message : "移動失敗，請重新預覽。");
      if (!plan && cause instanceof Error && cause.message.includes("重新載入")) await app.reloadRemoteNote();
    } finally {setBusy(false);}
  };
  return <Dialog title="移動筆記" description={"已選取 " + chosen.length + " 篇"} onClose={()=>{if(!busy)close();}}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={close}>取消</Button>
      {plan && <Button variant="secondary" disabled={busy} onClick={()=>setPlan(undefined)}>返回</Button>}
      <Button variant="primary" disabled={busy || app.hasPendingEdits() || !chosen.length || (!root && !destination.trim())}
        onClick={()=>void submit()}>{plan?"確認移動":"預覽"}</Button>
    </>}>
    <div className="history-preview">
      {error && <p role="alert">{error}</p>}
      {app.hasPendingEdits() && <small>請先儲存草稿並等候儲存完成。</small>}
      {plan ? <>
        <strong>移動 {plan.moved} 篇，略過 {plan.skipped} 篇，更新 {plan.items.reduce((a,r)=>a+r.links,0)} 個連結</strong>
        {plan.items.map(row=><div key={row.id}>{row.from}{row.from!==row.to && " → "+row.to}
          {row.from===row.to && row.links===0 && <small>原地略過</small>}
          {row.links>0 && <small>更新 {row.links} 個連結</small>}</div>)}
      </> : <fieldset disabled={busy} className="move-form">
        <label>移動方式 <select value={folder} onChange={e=>setFolder(e.target.value)}>
          <option value="">多選筆記</option>
          {folders.map(f=><option key={f} value={f}>整個資料夾 · {f}</option>)}
        </select></label>
        {!folder && <>
          <input aria-label="篩選筆記路徑" placeholder="篩選筆記路徑" value={filter} onChange={e=>setFilter(e.target.value)}/>
          <section>{app.notes.filter(n=>n.path.toLowerCase().includes(filter.toLowerCase())).map(n=>
            <label key={n.id}><input type="checkbox" checked={selected.has(n.id)} onChange={()=>{
              const next = new Set(selected);
              if (!next.delete(n.id)) next.add(n.id);
              setSelected(next);
            }}/> {n.path}</label>)}</section>
        </>}
        <label>目的地 <input disabled={root} list="move-folders" placeholder="選擇或輸入目錄" value={destination}
          onChange={e=>setDestination(e.target.value)}/></label>
        <datalist id="move-folders">{folders.map(f=><option key={f} value={f}/>)}</datalist>
        <label><input type="checkbox" checked={root} onChange={e=>setRoot(e.target.checked)}/> 移到根目錄</label>
        <small>同名資料夾會合併。同名筆記會阻擋整批移動。</small>
      </fieldset>}
    </div>
  </Dialog>;
}
