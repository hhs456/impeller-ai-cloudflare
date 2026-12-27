import { useEffect, useRef, useState } from "react";
import { restoreWork } from "../../lib/restore-work";
import { Channel, invoke } from "@tauri-apps/api/core";
import { Download, FileText, Image, Layers, Paperclip, Trash2 } from "lucide-react";
import type { AppController } from "../../lib/useApp";
import { Dialog } from "../../ui/overlay";
import { Button, IconButton } from "../../ui/primitives";
import { defaults } from "../FileLimits";
import "./attachments.css";

type Usage = { local: number; cloud?: { used:number; at:number; percent:number } };
type Selected = { workspace:string; id:string; name:string; kind:string };
type Row = { state:string; created:string; id: string; name: string; selected: boolean; mime: string; size: number; references: number };
const notify = () => window.dispatchEvent(new Event("attachments-changed"));
const request = <T,>(queryData: Record<string, unknown>) => restoreWork.run(() => invoke<T>("workspace_files", { queryData }));
const size = (n: number) => n >= 1e9 ? (n / 1e9).toFixed(2) + " GB" : n >= 1e6 ? (n / 1e6).toFixed(2) + " MB" : Math.ceil(n / 1000) + " KB";

export function AttachmentList({ app, picker = false, workspace = app.workspaceId, kind = "file" }: {
  app: AppController; picker?: boolean; workspace?: string; kind?: "file" | "note";
}) {
  const conversation = app.selectedConversation?.id;
  const [usage, setUsage] = useState<Usage>();
  const [saving, setSaving] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState(kind === "file" ? (picker ? "date" : "size") : "name");
  const [version, refresh] = useState(0);
  const [error, setError] = useState("");
  const [remove, setRemove] = useState<Row>();
  useEffect(() => {
    const reload = () => refresh(v => v + 1);
    const sortLargest = () => { setPage(0); setSearch(""); setSort("size"); };
    window.addEventListener("sort-files-by-size", sortLargest);
    window.addEventListener("attachments-changed", reload);
    return () => {
      window.removeEventListener("sort-files-by-size", sortLargest);
      window.removeEventListener("attachments-changed", reload);
    };
  }, []);
  useEffect(() => {
    let live = true;
    if (!picker) void request<Usage>({workspace, kind, action: "usage"}).then(v => { if (live) setUsage(v); }).catch(() => {});
    const timer = setTimeout(() => {
      void request<Row[]>({ workspace, conversation, kind, action: "list", offset: page * 50, search, sort })
        .then(data => { if (live) { setRows(data); setError(""); } })
        .catch(e => { if (live) { setError(String(e)); setRows([]); } });
    }, search ? 180 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [conversation, workspace, kind, page, search, sort, version]);
  async function act(row: Row, action: string) {
    try {
      if (action === "export") {
        setSaving(row.name);
        await restoreWork.run(() => invoke("export_file", { workspace, id: row.id }));
      }
      else await request({ workspace, conversation, kind, action, id: row.id });
      notify();
    } catch (cause) { setError(String(cause)); }
    finally { setSaving(""); setRemove(undefined); }
  }
  return <section className="attachment-list">
    <div className="attachment-row">
      <input type="search" placeholder={kind === "file" ? "搜尋檔案" : "搜尋筆記"} value={search}
        onChange={e => { setSearch(e.target.value); setPage(0); }} />
      {kind === "file" && <select aria-label="排序" value={sort} onChange={e => { setSort(e.target.value); setPage(0); }}>
        <option value="date">最新</option><option value="name">檔名</option><option value="size">最大</option>
      </select>}
    </div>
    {saving && <p role="status"><progress /> 正在另存 {saving}</p>}
    {error && <p role="alert">{error}</p>}
    {!error && !rows.length && <p>沒有符合的{kind === "file" ? "檔案" : "筆記"}</p>}
    {rows.slice(0, 50).map(row => <div className="attachment-row" key={row.id}>
      {row.mime.startsWith("image/") ? <Image size={16} /> : <FileText size={16} />}
      <label title={row.name}>
        <input type="checkbox" disabled={!conversation || row.id === app.selectedConversation?.note_id}
          checked={row.selected || row.id === app.selectedConversation?.note_id}
          onChange={() => void act(row, row.selected ? "remove" : "add")} />
        {row.name}{row.size > 0 && <small>　{size(row.size)}<br/>{row.created.slice(0, 10)} · {row.state === "missing" ? "待下載" : row.state === "local" ? "本機保存" : "可使用"}</small>}
      </label>
      {!picker && <>
        <IconButton label="另存副本" icon={<Download size={15}/>} onClick={() => void act(row, "export")} />
        <IconButton label="刪除檔案" icon={<Trash2 size={15}/>} onClick={() => setRemove(row)} />
      </>}
    </div>)}
    {(page > 0 || rows.length > 50) && <div className="attachment-row">
      <Button disabled={!page} onClick={() => setPage(page - 1)}>上一頁</Button>
      第 {page + 1} 頁
      <Button disabled={rows.length < 51} onClick={() => setPage(page + 1)}>下一頁</Button>
    </div>}
    {usage && <footer className="attachment-usage">
      本工作區檔案　{size(usage.local)}
      {usage.cloud && <><br/>雲端　{size(usage.cloud.used)} / {(usage.cloud.percent / 10).toFixed(1)} GB
        <progress max={usage.cloud.percent * 1e8} value={usage.cloud.used}/>
        <small>上次查詢 {new Date(usage.cloud.at).toLocaleString()}{usage.cloud.percent > 100 && " · 可能產生費用"}</small></>}
    </footer>}
    {remove && <Dialog title="刪除檔案" onClose={() => setRemove(undefined)}
      footer={<><Button onClick={() => setRemove(undefined)}>取消</Button>
        <Button variant="danger" onClick={() => void act(remove, "delete")}>刪除</Button></>}>
      刪除「{remove.name}」（{size(remove.size)}）將使 {remove.references} 個對話的引用失效，保留聊天文字。雲端副本將於下次手動上傳清除。
    </Dialog>}
  </section>;
}

export function Attachments({ app }: { app: AppController }) {
  const input = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState<Selected[]>([]);
  const cid = app.selectedConversation?.id;
  useEffect(() => {
    setSelected([]);
    if (!cid) return;
    let live = true;
    const reload = () => {
      void request<Selected[]>({workspace:app.workspaceId, conversation:cid, kind:"file", action:"selected"})
        .then(data => { if (live) setSelected(data); }).catch(() => { if (live) setSelected([]); });
    };
    reload();
    window.addEventListener("attachments-changed",reload);
    return () => { live=false; window.removeEventListener("attachments-changed",reload); };
  },[cid,app.workspaceId,app.selectedConversation?.source_workspace_ids]);
  const [open, setOpen] = useState(false);
  const [progress, setProgress] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [kind, setKind] = useState<"file" | "note">("file");
  const limits = app.bootstrap?.settings.preferences.fileLimits ?? defaults;
  const current = app.workspaceId;
  const active = workspace && app.selectedSources.includes(workspace) ? workspace : current;
  async function choose() {
    if (!/Android/i.test(navigator.userAgent)) { input.current?.click(); return; }
    const conversation = app.selectedConversation?.id ?? await app.newConversation();
    if (!conversation) return;
    setProgress("選取並讀取檔案…");
    const channel = new Channel<string>();
    channel.onmessage = setProgress;
    try {
      const { count, errors } = await invoke<{count:number; errors:string[]}>("pick_attachments", {
        workspace: current, conversation, progress: channel
      });
      if (count) app.toast({ tone: errors.length ? "warning" : "success", title: "已保存並引用 " + (count - errors.length) + " 個檔案", detail: errors.join("、") });
      notify();
    } catch (e) { app.toast({tone:"warning",title:String(e)}); }
    finally { setProgress(""); }
  }
  async function importFiles(files: File[]) {
    if (!files.length) return;
    if (files.length > limits.maxImportFiles) { app.toast({ tone: "warning", title: "每次最多 " + limits.maxImportFiles + " 個檔案" }); return; }
    const conversation = app.selectedConversation?.id ?? await app.newConversation();
    if (!conversation) return;
    const failures: string[] = [];
    for (const [i, file] of files.entries()) {
      setProgress("匯入 " + (i + 1) + "/" + files.length + " · " + file.name);
      try {
        const mb = /\.(png|jpe?g|webp)$/i.test(file.name) ? limits.maxImageSizeMb : limits.maxDocumentSizeMb;
        if (file.size > mb * 1e6) throw Error("超過 " + mb + " MB 限制");
        const info = JSON.stringify({ workspace: current, conversation, name: file.name, count: files.length });
        const data = await new Promise<Uint8Array>((resolve, reject) => {
          const reader = new FileReader();
          reader.onerror = () => reject(new Error("檔案讀取失敗"));
          reader.onprogress = e => setProgress("讀取 " + (i+1) + "/" + files.length + " · " + size(e.loaded) + " / " + size(file.size));
          reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
          reader.readAsArrayBuffer(file);
        });
        setProgress("驗證並保存 " + (i+1) + "/" + files.length + " · " + file.name);
        await invoke("import_file", data, {
          headers: { "x-file-info": btoa(String.fromCharCode(...new TextEncoder().encode(info))) }
        });
        notify();
      } catch (e) { failures.push(file.name + " · " + String(e)); }
    }
    setProgress("");
    app.toast({ tone: failures.length ? "warning" : "success", title: "已保存並引用 " + (files.length - failures.length) + " 個檔案", detail: failures.join("、") });
  }
  const run = (work: () => Promise<void>) => void restoreWork.run(work).catch(e => app.toast({tone:"warning", title:String(e)}));
  return <>
    <input hidden type="file" multiple ref={input} accept=".txt,.md,.csv,.json,.jpg,.jpeg,.png,.webp"
      onChange={e => { const files=Array.from(e.target.files ?? []); e.target.value = ""; run(() => importFiles(files)); }} />
    <IconButton label="匯入並引用檔案" icon={<Paperclip size={16}/>} disabled={!!progress || app.chatLoading}
      onClick={() => run(choose)} />
    {progress && <small role="status">{progress}</small>}
    <button type="button" className="chip" disabled={!app.selectedConversation} onClick={() => setOpen(true)}>
      <Layers size={13} />來源{selected.length > 0 && " (" + selected.length + ")"}
    </button>
    {open && <Dialog title="來源" onClose={() => setOpen(false)} footer={<Button onClick={() => setOpen(false)}>完成</Button>}>
      <p>勾選後立即套用至目前對話。取消勾選會保留原始資料。</p>
      <div className="attachment-scopes">
        {selected.map(row => <Button key={row.kind + row.id} size="sm" onClick={() => {
          void request({ ...row, conversation:cid, action:"remove" }).then(notify)
            .catch(e => app.toast({tone:"warning", title:String(e)}));
        }}>{row.name} ×</Button>)}
      </div>
      <p>工作區範圍 · 取消工作區會一併移除其中的引用</p>
      <div className="attachment-scopes">
        {app.bootstrap?.workspaces.map(w => <label key={w.id}>
          <input type="checkbox" disabled={current === w.id} checked={current === w.id || app.selectedSources.includes(w.id)}
            onChange={e => {
              const ids = e.target.checked ? [...app.selectedSources, w.id] : app.selectedSources.filter(id => id !== w.id);
              app.setSelectedSources(ids);
              void app.updateConversation({ sourceWorkspaceIds: ids }).then(notify);
              setWorkspace(e.target.checked ? w.id : current);
            }} />{w.name}
        </label>)}
      </div>
      <div className="attachment-row">
        <select aria-label="工作區" value={active} onChange={e => setWorkspace(e.target.value)}>
          {app.bootstrap?.workspaces.filter(w => current === w.id || app.selectedSources.includes(w.id)).map(w =>
            <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
        <Button disabled={kind === "note"} onClick={() => setKind("note")}>筆記</Button>
        <Button disabled={kind === "file"} onClick={() => setKind("file")}>檔案</Button>
      </div>
      <AttachmentList key={active + kind} app={app} picker workspace={active} kind={kind} />
    </Dialog>}
  </>;
}
