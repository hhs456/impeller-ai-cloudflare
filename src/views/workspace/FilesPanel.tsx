type IndexProgress = { id: string; done: number; total: number };

import { NoteIcon } from "./NoteIcon";
import {
  ArrowUp, ArrowDown, ListChecks, Tags, RefreshCw, FolderInput, ChevronRight, Download, FileText, Folder, FolderOpen, FolderPlus,
  MessagesSquare, MoreHorizontal, Pencil, Plus, Search, Trash2, Upload, X
} from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "../../ui/primitives";
import { Menu, MenuItem, MenuLabel, MenuSeparator } from "../../ui/overlay";
import { buildNoteTree, fileNameOf, relativeTime } from "../../lib/utils";
import type { NoteTree } from "../../lib/utils";
import type { AppController } from "../../lib/useApp";
import { AttachmentList, useFileUsage } from "./Attachments";
import { api, downloadFile } from "../../lib/api";
import { Dialog } from "../../ui/overlay";
import { Button } from "../../ui/primitives";
import { BatchMove } from "./BatchMove";
import { TagPanel } from "./TagPanel";

function SyncArrow({marker}: {marker?: AppController["noteMarkers"][string]}) {
  if (!marker) return null;
  const upload = marker.direction === "upload";
  const Icon = upload ? ArrowUp : ArrowDown;
  const label = upload ? "本機變更待上傳" : "下載後尚未開啟";
  return <span role="img" aria-label={label} title={label}
    style={{display:"inline-flex", flexShrink:0, color:upload ? "#d97706" : "#3985e6"}}>
    <Icon aria-hidden="true" size={16} strokeWidth={2.6}/>
  </span>;
}

export function FilesPanel({ app }: { app: AppController }) {
  const [selection,setSelection] = useState<Set<string>>();
  const [action,setAction] = useState("");
  const [busy,setBusy] = useState(false);
  const [label,setLabel] = useState("");
  const [remove,setRemove] = useState(false);
  const [error,setError] = useState("");
  const [snapshot,setSnapshot] = useState<{id:string;version:number;path:string}[]>([]);
  const [progress,setProgress] = useState<IndexProgress>();
  const [indexMode,setIndexMode] = useState("local");
  const [folderList,setFolderList] = useState<string[]>([]);
  const [reload,setReload] = useState(0);
  const folderUrl = "/api/workspaces/"+encodeURIComponent(app.workspaceId)+"/folders";
  useEffect(()=>{
    if (import.meta.env.MODE!=="native" || !app.workspaceId || app.tagTab!=="notes") return;
    let active = true;
    void api<{folders:string[]}>(folderUrl).then(data=>{if(active)setFolderList(data.folders);})
      .catch(()=>{if(active)app.toast({tone:"warning",title:"無法讀取資料夾"});});
    return ()=>{active=false;};
  },[folderUrl,reload,app.tagTab,app.notes]);
  useEffect(()=>setFolderList([]),[folderUrl]);
  const [folderSnapshot,setFolderSnapshot] = useState<{folders:string[];explicit:string[]}>({folders:[],explicit:[]});
  const selectedDirs = [...(selection??[])].filter(id=>id.startsWith("folder:")).map(id=>id.slice(7));
  const roots = selectedDirs.filter(d=>!selectedDirs.some(p=>d.startsWith(p+"/")));
  const capture = (name:string)=>{
    setFolderSnapshot({folders:roots,explicit:folderList.filter(f=>roots.some(r=>f===r || f.startsWith(r+"/")))});
    setSnapshot(current.map(({id,path,version})=>({id,path,version})));
    setAction(name);
  };
  const current = app.notes.filter(n=>selection?.has(n.id));
  const chosen = action ? snapshot : current;
  const reset = () => { setAction(""); setError(""); setLabel(""); setRemove(false); setIndexMode("local"); };
  useEffect(()=>{setSelection(undefined); reset();},[app.workspaceId,app.tagTab]);
  const check = !selection ? undefined : (path:string,ids:string[],folder=false) => {
    if (folder) ids = [...ids,"folder:"+path,...folderList.filter(f=>f.startsWith(path+"/")).map(f=>"folder:"+f)];
    const nested = folder ? selectedDirs.filter(d=>d.startsWith(path+"/")) : [];
    const count = ids.filter(id=>selection.has(id)).length;
    return <input type="checkbox" aria-label={"選取 "+path} checked={count===ids.length}
      ref={el=>{if(el) el.indeterminate=count>0 && count<ids.length;}}
      onChange={()=>{
        const next = new Set(selection);
        for (const id of ids) {
          if (count===ids.length) next.delete(id);
          else next.add(id);
        }
        if (count===ids.length) {
          for (const dir of selectedDirs) if (path.startsWith(dir+"/")) next.delete("folder:"+dir);
          for (const dir of nested) next.delete("folder:"+dir);
        }
        setSelection(next);
      }}/>;
  };
  const createFolder = async () => {
    const dir = await app.dialogs.prompt({title:"新增路徑",label:"資料夾路徑",placeholder:"工作/專案",
      hint:import.meta.env.MODE==="native"?"使用 / 建立多層資料夾，可保留空目錄。":"下一步建立第一篇筆記。",maxLength:290});
    const path = dir?.trim().replace(/\/+$/,"");
    if (!path) return;
    if (import.meta.env.MODE!=="native") return app.createNote(path+"/");
    try {
      await api(folderUrl,{method:"POST",body:JSON.stringify({path})});
      setReload(n=>n+1);
      app.toast({tone:"success",title:"已新增資料夾",detail:path});
    } catch(cause){app.toast({tone:"warning",title:cause instanceof Error?cause.message:"新增失敗"});}

  };
  const execute = async () => {
    if (busy || (!chosen.length && !folderSnapshot.folders.length) || app.hasPendingEdits()) return;
    setBusy(true); setError("");
    let stopListening: (() => void) | undefined;
    try {
      if (action==="索引" && indexMode!=="local") {
        const progressId = crypto.randomUUID();
        if (import.meta.env.MODE === "native") {
          const { listen } = await import("@tauri-apps/api/event");
          stopListening = await listen<IndexProgress>("selection-index-progress", ({payload}) => {
            if (payload.id === progressId) setProgress(payload);
          });
        }
        const result=await app.mutateSavedNotes(()=>api<{changed:number}>("/api/settings/semantic/"+encodeURIComponent(app.workspaceId)+"/selection",{
          method:"POST",body:JSON.stringify({items:chosen,progressId,force:indexMode==="force"})
        }));
        app.toast({tone:"success",title:result.changed?"已處理 "+result.changed+" 篇向量索引":"所選筆記已有向量索引"});
      } else if (action==="匯出") {
        const query = new URLSearchParams(chosen.map(n=>["note",n.id]));
        app.toast({tone:"info",title:await downloadFile("/api/workspaces/"+encodeURIComponent(app.workspaceId)+"/export.zip?"+query,"notes.zip")});
      } else {
        const result = await app.mutateSavedNotes(()=>api<{changed:number;indexWarning:boolean}>("/api/batch-notes",{
          method:"POST",body:JSON.stringify({workspaceId:app.workspaceId,...(action==="刪除"?folderSnapshot:{}),
            items:chosen.map(({id,path,version})=>({id,path,version})),
            action:action==="刪除"?"delete":action==="索引"?"index":remove?"remove":"add",
            label:label.trim().replace(/^#/,"")})
        }));
        app.toast({tone:result.indexWarning?"warning":"success",title:action+"完成，處理 "+result.changed+" 篇"+(action==="刪除" && folderSnapshot.folders.length?"、"+folderSnapshot.folders.length+" 個資料夾":""),
          detail:result.indexWarning?"請至設定重建索引。":undefined});
      }
      setReload(n=>n+1); setSelection(new Set()); reset();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "操作失敗"); }
    finally {stopListening?.(); setProgress(undefined); setBusy(false);}
  };
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(app.workspaceViewState?.collapsedFolders ?? []));
  const usage = useFileUsage(app.workspaceId);
  const searching = Boolean(app.query.trim());
  const tree = buildNoteTree(app.visibleNotes,searching?[]:folderList);

  useEffect(() => {
    if (app.workspaceViewState?.workspaceId === app.workspaceId) {
      setCollapsed(new Set(app.workspaceViewState.collapsedFolders));
    }
  }, [app.workspaceId, app.workspaceViewState?.workspaceId]);

  const toggleFolder = (path: string) => setCollapsed((current) => {
    const next = new Set(current);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    app.persistWorkspaceView({ collapsedFolders: [...next] });
    return next;
  });

  return (
    <div className="panel files-panel">
      <div className="panel-head">
        <div className="files-section-tabs" role="tablist" aria-label="工作區內容">
          <button type="button" role="tab" aria-selected={app.tagTab === "notes"} className={app.tagTab === "notes" ? "is-active" : ""}
            onClick={() => app.setTagTab("notes")}>筆記 <Badge tone="neutral">{app.notes.length}</Badge></button>
          <button type="button" role="tab" aria-selected={app.tagTab === "tags"} className={app.tagTab === "tags" ? "is-active" : ""}
            onClick={() => app.setTagTab("tags")}>標籤 <Badge tone="neutral">{!app.tagTargetsAvailable ? app.workspaceTags.length
              : app.tagTargetsStatus.status === "ready" ? app.tagTargets.length : "…"}</Badge></button>
          {import.meta.env.MODE === "native" && <button type="button" role="tab" aria-selected={app.tagTab === "files"}
            className={app.tagTab === "files" ? "is-active" : ""} onClick={() => app.setTagTab("files")}>檔案 <Badge tone="neutral">{usage?.count ?? "…"}</Badge></button>}
        </div>
      </div>

      {app.tagTab === "files" && import.meta.env.MODE === "native" ? <AttachmentList usage={usage} key={app.workspaceId} app={app} /> : app.tagTab === "tags" ? (
        <TagPanel
          available={app.tagTargetsAvailable}
          tags={app.workspaceTags}
          targets={app.tagTargets}
          indexStatus={app.tagIndexStatus}
          targetsStatus={app.tagTargetsStatus}
          loading={app.tagLoading}
          targetsLoading={app.tagTargetsLoading}
          query={app.tagSearch}
          onQueryChange={app.setTagSearch}
          selectedTagId={app.selectedTagId || null}
          selectedTarget={app.selectedTagTarget}
          onSelectTag={app.selectWorkspaceTag}
          onSelectTarget={app.selectTagTarget}
          onCreate={app.createWorkspaceTag}
          onRetryIndex={app.refreshTagIndex}
        />
      ) : <>
      <div className="files-foot note-tools">
        {import.meta.env.MODE==="native" && <button className="foot-action" aria-pressed={!!selection}
          onClick={()=>setSelection(selection ? undefined : new Set())}><ListChecks size={15}/>管理</button>}
        <button className="foot-action" onClick={()=>void createFolder()}><FolderPlus size={15}/>新增路徑</button>
        <button className="foot-action" onClick={()=>void app.createNote(roots.length===1?roots[0]+"/":"")}><Plus size={15}/>新增筆記</button>
      </div>
      <div className="files-search">
        <Search size={14} strokeWidth={2} aria-hidden="true" />
        <input
          value={app.query}
          placeholder="篩選筆記或輸入 #標籤"
          aria-label="篩選筆記"
          onChange={(event) => app.setQuery(event.target.value)}
        />
        {app.query && (
          <button type="button" onClick={() => app.setQuery("")} aria-label="清除篩選">
            <X size={13} strokeWidth={2.2} aria-hidden="true" />
          </button>
        )}
      </div>
      {app.tagResolveMessage && <div className="note-link-warning" role="status">{app.tagResolveMessage}</div>}

      <div className="file-tree" data-view-scroll="files" role="tree" aria-label="筆記清單">
        {tree.length === 0 && (
          <div className="tree-empty">
            {searching ? <>
              <b>沒有符合的筆記</b>
              <p>「{app.query.trim()}」查無結果，可改用 ⌘K 做全文搜尋。</p>
            </> : <>
              <b>這個工作區還很安靜</b>
              <p>建立第一頁筆記，或匯入 Logseq 輸出的 Markdown ZIP。</p>
              <button type="button" className="tree-cta" onClick={() => void app.createNote()}>
                <Plus size={13} strokeWidth={2.4} aria-hidden="true" />新增筆記
              </button>
            </>}
          </div>
        )}
        {!searching && tree.map((node) => <TreeNode key={node.kind === "folder" ? node.path : node.note.id} node={node} check={check} app={app} collapsed={collapsed} onToggle={toggleFolder} depth={0} />)}
        {searching && app.visibleNotes.map((note) => (
          <div className="note-check" key={note.id}>{check?.(note.path,[note.id])}
          <button
            type="button"
            role="treeitem"
            aria-selected={note.id === app.noteId}
            className={`tree-note is-flat ${note.id === app.noteId ? "is-active" : ""}`}
            onClick={() => void app.selectNote(note)}
          >
            <NoteIcon status={note.embedding_status} />
            <span className="tree-copy">
              <b>{note.title}</b>
              <small>{note.path}</small>
            </span>
            <SyncArrow marker={app.noteMarkers?.[note.id]} />
            {app.noteTargetIds.has(note.id) && <Badge tone="neutral" className="tree-note-target-badge">標籤筆記</Badge>}
          </button></div>
        ))}
      </div>

      {selection ? <>
        <div className="note-count">已選 {chosen.length} 篇 · {roots.length} 個資料夾
          {roots.length===1 && current.every(n=>n.path.startsWith(roots[0]+"/")) &&
            <button onClick={()=>capture("重新命名")}><Pencil size={13}/>改名</button>}
          <button onClick={()=>setSelection(new Set())}>取消全選</button>
        </div>
        <div className="files-foot note-actions">
          {([["移動",FolderInput],["匯出",Download],["標籤",Tags],["索引",RefreshCw],["刪除",Trash2]] as const)
            .map(([name,Icon])=><button key={name} className="foot-action" disabled={busy || (!chosen.length && !(roots.length && (name==="移動" || name==="刪除")))}
              onClick={()=>capture(name)}><Icon size={16}/>{name}</button>)}
        </div>
        {action==="移動" || action==="重新命名" ? <BatchMove app={app} chosen={snapshot} dirs={folderSnapshot} all={folderList} rename={action==="重新命名"} onClose={done=>{
          if(done) {setReload(n=>n+1); setSelection(new Set());} reset();
        }}/> : action && <Dialog title={"批次"+action} description={"已選取 "+chosen.length+" 篇，包含篩選隱藏的筆記。"}
          onClose={()=>{if(!busy)reset();}} footer={<>
            <Button variant="ghost" disabled={busy} onClick={reset}>取消</Button>
            <Button variant={action==="刪除"?"danger":"primary"} disabled={busy || (!chosen.length && !folderSnapshot.folders.length) || app.hasPendingEdits() || (action==="標籤"&&!label.trim())}
              onClick={()=>void execute()}>確認{action}</Button>
          </>}>
          {busy && action==="索引" && <div role="status">
            <div>{indexMode==="local" ? "正在重建本機 Wiki 與標籤索引…"
              : progress ? "向量索引已處理 "+progress.done+" / "+progress.total+" 篇"
              : "正在準備向量索引，請留意系統確認視窗…"}</div>
            <progress aria-label="批次索引進度" style={{width:"100%"}}
              value={progress?.done} max={progress?.total ?? 1}/>
          </div>}
          <div className="history-preview">
            {action==="標籤" && <fieldset className="move-form" disabled={busy}>
              <select aria-label="標籤操作" value={remove?"remove":"add"} onChange={e=>setRemove(e.target.value==="remove")}>
                <option value="add">新增標籤</option><option value="remove">移除標籤</option>
              </select>
              <input aria-label="標籤名稱" placeholder="標籤名稱" value={label} onChange={e=>setLabel(e.target.value)}/>
            </fieldset>}
            {action==="刪除" && folderSnapshot.folders.map(f=><b key={f}>資料夾 · {f}/</b>)}
            {action==="刪除" && <strong>將刪除選取的資料夾及以下筆記，保留對話並解除關聯。此操作無法復原。</strong>}
            {action==="索引" && <fieldset className="move-form" disabled={busy}>
              <label>索引方式<select value={indexMode} onChange={e=>setIndexMode(e.target.value)}>
                <option value="local">重建本機 Wiki 與標籤索引</option>
                <option value="missing">補齊缺少或過期的向量</option>
                <option value="force">強制重建全部所選向量</option>
              </select></label>
              <small>{indexMode==="local"?"離線執行，不產生費用。":"會傳送筆記至指定索引服務，可能收費。強制重建會在整批成功後切換索引。中斷後，重選同一批未變更筆記、帳號及模型可接續。下一步由系統顯示模型、篇數和費用估算，再次確認後才會送出。"}</small>
            </fieldset>}
            {action==="匯出" && <p>以 ZIP 匯出 Markdown，保留原始路徑。</p>}
            {app.hasPendingEdits() && <p>請先儲存草稿並等候儲存完成。</p>}
            {error && <p role="alert">{error}</p>}
            {chosen.map(n=><div key={n.id}>{n.path}</div>)}
          </div>
        </Dialog>}
      </> : <div className="files-foot">
        <label className="foot-action">
          <Upload size={15} strokeWidth={1.9} aria-hidden="true" />
          <span>匯入 ZIP</span>
          <input type="file" accept=".zip,application/zip" onChange={(event) => void app.handleImport(event.target.files?.[0])} />
        </label>
        <button type="button" className="foot-action" onClick={() => void app.exportNotes()}>
          <Download size={15} strokeWidth={1.9} aria-hidden="true" />
          <span>匯出筆記</span>
        </button>
        <button type="button" className="foot-action" onClick={() => void app.exportChats()}>
          <MessagesSquare size={15} strokeWidth={1.9} aria-hidden="true" />
          <span>匯出聊天</span>
        </button>
      </div>}

      {app.selectedWorkspace && (
        <div className="workspace-card">
          <span className="workspace-glyph"><Folder size={15} strokeWidth={1.9} aria-hidden="true" /></span>
          <span className="workspace-copy">
            <b>{app.selectedWorkspace.name}</b>
            <small>
              {app.selectedWorkspace.description
                ? app.selectedWorkspace.description
                : `${app.notes.length} 個頁面 · 更新 ${relativeTime(app.notes.map((note) => note.updated_at).sort().at(-1)) || "近期"}`}
            </small>
          </span>
          <Menu
            ariaLabel="工作區操作"
            icon={<MoreHorizontal size={16} strokeWidth={2} aria-hidden="true" />}
            placement="up"
            width={216}
          >
            {(close) => <>
              <MenuLabel>工作區</MenuLabel>
              <MenuItem icon={<Pencil size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.renameWorkspace(); }}>重新命名</MenuItem>
              <MenuItem icon={<FileText size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.editWorkspaceDescription(); }}>編輯說明</MenuItem>
              <MenuSeparator />
              <MenuItem icon={<Download size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.exportNotes(); }}>匯出筆記 ZIP</MenuItem>
              <MenuItem icon={<FolderPlus size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.createWorkspace(); }}>建立其他工作區</MenuItem>
              <MenuSeparator />
              <MenuItem tone="danger" icon={<Trash2 size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.deleteWorkspace(); }}>刪除工作區</MenuItem>
            </>}
          </Menu>
        </div>
      )}
      </>}
    </div>
  );
}

function TreeNode({
  node, app, check, collapsed, onToggle, depth
}: {
  node: NoteTree;
  check?: (path:string,ids:string[],folder?:boolean)=>React.ReactNode;
  app: AppController;
  collapsed: Set<string>;
  onToggle: (path: string) => void;
  depth: number;
}) {
  if (node.kind === "note") {
    const active = node.note.id === app.noteId;
    return (
      <div className="note-check">{check?.(node.note.path,[node.note.id])}<button
        type="button"
        role="treeitem"
        aria-selected={active}
        className={`tree-note ${active ? "is-active" : ""}`}
        style={{ paddingLeft: 10 + depth * 13 }}
        onClick={() => void app.selectNote(node.note)}
      >
        <NoteIcon status={node.note.embedding_status} />
        <span className="tree-copy">
          <b>{node.note.title || fileNameOf(node.note.path)}</b>
          {depth === 0 && node.note.path.toLowerCase().endsWith(".md") && node.note.title
            ? <small>{relativeTime(node.note.updated_at) || fileNameOf(node.note.path)}</small>
            : null}
        </span>
        <SyncArrow marker={app.noteMarkers?.[node.note.id]} />
        {app.noteTargetIds.has(node.note.id) && <Badge tone="neutral" className="tree-note-target-badge">標籤筆記</Badge>}
        {node.note.embedding_status === "pending" && import.meta.env.MODE !== "native" && <span className="tree-flag" title="索引重建中" />}
        {import.meta.env.MODE !== "native" && node.note.embedding_status === "failed" && <span className="tree-flag is-failed" title="索引建立失敗，儲存筆記可重新建立索引" />}
      </button></div>
    );
  }

  const open = !collapsed.has(node.path);
  return (
    <div role="group" aria-expanded={open}>
      <div className="note-check">{check?.(node.path,app.notes.filter(n=>n.path.startsWith(node.path+"/")).map(n=>n.id),true)}<button
        type="button"
        className="tree-folder"
        style={{ paddingLeft: 8 + depth * 13 }}
        onClick={() => onToggle(node.path)}
        aria-expanded={open}
      >
        <ChevronRight size={13} strokeWidth={2.4} aria-hidden="true" className={`tree-chevron ${open ? "open" : ""}`} />
        {open ? <FolderOpen size={15} strokeWidth={1.9} aria-hidden="true" className="tree-icon" /> : <Folder size={15} strokeWidth={1.9} aria-hidden="true" className="tree-icon" />}
        <span className="tree-copy"><b>{node.name}</b></span>
        <small className="tree-count">{node.notes}</small>
      </button></div>
      {open && node.children.map((child) => (
        <TreeNode
          key={child.kind === "folder" ? child.path : child.note.id}
          node={child} check={check}
          app={app}
          collapsed={collapsed}
          onToggle={onToggle}
          depth={depth + 1}
        />
      ))}
    </div>
  );
}
