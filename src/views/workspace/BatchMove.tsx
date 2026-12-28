import { useState } from "react";
import { api } from "../../lib/api";
import type { AppController } from "../../lib/useApp";
import { Dialog } from "../../ui/overlay";
import { Button } from "../../ui/primitives";

type Preview = { folders:[string,string][]; token: string; items: {id:string; from:string; to:string; links:number}[];
  moved:number; skipped:number; indexWarning?:boolean };

export function BatchMove({app,chosen,onClose,dirs,all,rename}:{dirs:{folders:string[];explicit:string[]};all:string[];rename:boolean;app:AppController;chosen:{id:string;path:string;version:number}[];onClose:(done:boolean)=>void}) {
  const [name,setName] = useState(dirs.folders[0]?.split("/").at(-1)??"");
  const [destination,setDestination] = useState("");
  const [root,setRoot] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [plan,setPlan] = useState<Preview>();
  const folders = [...new Set([...all,...app.notes.flatMap(n => {
    const parts = n.path.split("/");
    return parts.slice(0,-1).map((_,i) => parts.slice(0,i+1).join("/"));
  })])].sort();
  const close = () => onClose(false);
  const submit = async () => {
    if (busy || app.hasPendingEdits()) return;
    setBusy(true); setError("");
    try {
      const request = () => api<Preview>("/api/batch-move",{method:"POST",body:JSON.stringify({
        workspaceId:app.workspaceId, ...dirs, rename:rename?name.trim():undefined, destination:root ? "" : destination.trim(),
        items:chosen.map(({id,version}) => ({id,version})), action:plan ? "move":"preview", token:plan?.token
      })});
      const result = await (plan ? app.mutateSavedNotes(request) : request());
      if (!plan) { setPlan(result); return; }
      onClose(true);
      app.toast({tone:result.indexWarning?"warning":"success",title:rename?"已重新命名資料夾":"已移動 "+dirs.folders.length+" 個資料夾、" + result.moved + " 篇，略過 " + result.skipped + " 篇",
        detail:result.indexWarning?"索引未能更新，請在設定重建索引。":undefined});
    } catch (cause) {
      setPlan(undefined);
      setError(cause instanceof Error ? cause.message : "移動失敗，請重新預覽。");
      if (!plan && cause instanceof Error && cause.message.includes("重新載入")) await app.reloadRemoteNote();
    } finally {setBusy(false);}
  };
  return <Dialog title={rename?"重新命名資料夾":"移動"} description={"已選取 " + chosen.length + " 篇、"+dirs.folders.length+" 個資料夾"} onClose={()=>{if(!busy)close();}}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={close}>取消</Button>
      {plan && <Button variant="secondary" disabled={busy} onClick={()=>setPlan(undefined)}>返回</Button>}
      <Button variant="primary" disabled={busy || app.hasPendingEdits() || (rename?!name.trim():!root && !destination.trim())}
        onClick={()=>void submit()}>{plan?(rename?"確認改名":"確認移動"):"預覽"}</Button>
    </>}>
    <div className="history-preview">
      {error && <p role="alert">{error}</p>}
      {app.hasPendingEdits() && <small>請先儲存草稿並等候儲存完成。</small>}
      {plan ? <>
        <strong>移動 {plan.moved} 篇，略過 {plan.skipped} 篇，更新 {plan.items.reduce((a,r)=>a+r.links,0)} 個連結</strong>
        {plan.folders.map(([from,to])=><b key={from}>{from}/ → {to}/</b>)}
        {plan.items.map(row=><div key={row.id}>{row.from}{row.from!==row.to && " → "+row.to}
          {row.from===row.to && row.links===0 && <small>原地略過</small>}
          {row.links>0 && <small>更新 {row.links} 個連結</small>}</div>)}
      </> : <fieldset disabled={busy} className="move-form">
        <section>{dirs.folders.map(d=><b key={d}>{d}/</b>)}{chosen.map(n=><div key={n.id}>{n.path}</div>)}</section>
        {rename?<label>新名稱<input value={name} onChange={e=>setName(e.target.value)}/></label>:<>
        <label>目的地 <input disabled={root} list="move-folders" placeholder="選擇或輸入目錄" value={destination}
          onChange={e=>setDestination(e.target.value)}/></label>
        <datalist id="move-folders">{folders.map(f=><option key={f} value={f}/>)}</datalist>
        <label><input type="checkbox" checked={root} onChange={e=>setRoot(e.target.checked)}/> 移到根目錄</label>
        <small>整個資料夾保留目錄結構，單篇保留檔名。遇到同名項目會取消。</small></>}
      </fieldset>}
    </div>
  </Dialog>;
}
