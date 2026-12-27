import { useEffect, useRef, useState } from "react";
import { restoreWork } from "../../lib/restore-work";
import { Channel, invoke } from "@tauri-apps/api/core";
import { Check, Download, FileText, Image, Layers, Paperclip, Pencil, Search, X, Trash2 } from "lucide-react";
import type { AppController } from "../../lib/useApp";
import { Dialog, Menu, MenuItem, MenuLabel } from "../../ui/overlay";
import { Button, IconButton } from "../../ui/primitives";
import { defaults } from "../FileLimits";
import "./attachments.css";

type Usage = { count: number; local: number; cloud?: { used:number; at:number; percent:number } };
type Selected = { workspace:string; id:string; name:string; kind:string };
type Row = { shared: boolean; external: boolean; state:string; created:string; id: string; name: string; selected: boolean; mime: string; size: number; references: number };
const notify = () => window.dispatchEvent(new Event("attachments-changed"));
const request = <T,>(queryData: Record<string, unknown>) => restoreWork.run(() => invoke<T>("workspace_files", { queryData }));
const size = (n: number) => n >= 1e9 ? (n / 1e9).toFixed(2) + " GB" : n >= 1e6 ? (n / 1e6).toFixed(2) + " MB" : Math.ceil(n / 1000) + " KB";

export function useFileUsage(workspace: string) {
  const [result, setResult] = useState<{ workspace: string; usage: Usage }>();
  useEffect(() => {
    if (import.meta.env.MODE !== "native" || !workspace) return;
    let revision = 0;
    const reload = () => {
      const current = ++revision;
      void request<Usage>({ workspace, kind: "file", action: "usage" })
        .then(usage => { if (revision === current) setResult({ workspace, usage }); })
        .catch(() => { if (revision === current) setResult(undefined); });
    };
    reload();
    window.addEventListener("attachments-changed", reload);
    return () => { revision++; window.removeEventListener("attachments-changed", reload); };
  }, [workspace]);
  return result?.workspace === workspace ? result.usage : undefined;
}

export function AttachmentList({ app, usage }: { app: AppController; usage?: Usage }) {
  const workspace = app.workspaceId;
  const kind = "file";
  const conversation = app.selectedConversation?.id;
  const [saving, setSaving] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("size");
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
    const timer = setTimeout(() => {
      void request<Row[]>({ workspace, conversation, kind, action: "list", offset: page * 50, search, sort })
        .then(data => { if (live) { if (!data.length && page) setPage(page - 1); setRows(data); setError(""); } })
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
      else if (action === "rename") {
        const split = row.name.lastIndexOf(".");
        const ext = row.name.slice(split);
        const stem = await app.dialogs.prompt({
          title: "重新命名檔案", label: "檔名（保留 " + ext + "）",
          initialValue: row.name.slice(0, split), maxLength: 255 - ext.length
        });
        if (!stem?.trim() || stem.trim() + ext === row.name) return;
        await request({ workspace, kind, action, id: row.id, name: stem.trim() + ext });
      }
      else if (action === "share") {
        await request({ workspace, kind, action, id: row.id, enabled: !row.shared });
        app.toast({ tone: "success", title: row.shared ? "已關閉共享並移除跨區引用" : "已開啟全域共享" });
      } else await request({ workspace, conversation, kind, action, id: row.id });
      notify();
    } catch (cause) { setError(String(cause)); }
    finally { setSaving(""); setRemove(undefined); }
  }
  return <section className="attachment-list">
    <div className="files-search">
      <Search size={14} aria-hidden="true" />
      <input aria-label="篩選檔案" placeholder="篩選檔案" value={search}
        onChange={e => { setSearch(e.target.value); setPage(0); }} />
      {search && <button type="button" aria-label="清除篩選" onClick={() => { setSearch(""); setPage(0); }}><X size={13} /></button>}
      <select aria-label="排序" value={sort} onChange={e => { setSort(e.target.value); setPage(0); }}>
        <option value="date">最新</option><option value="name">檔名</option><option value="size">最大</option>
      </select>
    </div>
    <div className="file-tree" aria-label="檔案清單">
    {saving && <p role="status"><progress /> 正在另存 {saving}</p>}
    {error && <p role="alert">{error}</p>}
    {!error && !rows.length && <div className="tree-empty">
      <b>{search ? "沒有符合的檔案" : "尚無檔案"}</b>
      <p>{search ? "請試試其他關鍵字。" : "從對話輸入框的附件按鈕匯入檔案。"}</p>
    </div>}
    {rows.slice(0, 50).map(row => <div className="tree-note" key={row.id}>
      {row.mime.startsWith("image/") ? <Image className="tree-icon" size={16} /> : <FileText className="tree-icon" size={16} />}
      <div className="tree-copy" title={row.name}>
        <b>{row.name}</b>
        <small>{size(row.size)} · {row.created.slice(0, 10)} · {row.state === "missing" ? "待下載" : row.state === "local" ? "本機保存" : "可使用"}</small>
        <small>{row.references} 個對話引用</small>
        <label><input type="checkbox" checked={row.shared} onChange={() => void act(row, "share")} />全域共享</label>
      </div>
      <IconButton label="重新命名檔案" icon={<Pencil size={15}/>} onClick={() => void act(row, "rename")} />
      <IconButton label="另存副本" icon={<Download size={15}/>} onClick={() => void act(row, "export")} />
      <IconButton label="刪除檔案" icon={<Trash2 size={15}/>} onClick={() => setRemove(row)} />
    </div>)}
    {(page > 0 || rows.length > 50) && <div className="attachment-row">
      <Button disabled={!page} onClick={() => setPage(page - 1)}>上一頁</Button>
      第 {page + 1} 頁
      <Button disabled={rows.length < 51} onClick={() => setPage(page + 1)}>下一頁</Button>
    </div>}
    </div>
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
  const isAndroid = /Android/i.test(navigator.userAgent);
  useEffect(() => {
    setSelected([]);
    if (!cid) return;
    let live = true;
    let revision = 0;
    const reload = () => {
      const current = ++revision;
      void request<Selected[]>({workspace:app.workspaceId, conversation:cid, kind:"file", action:"selected"})
        .then(data => { if (live && revision === current) setSelected(data); }).catch(() => { if (live && revision === current) setSelected([]); });
    };
    reload();
    window.addEventListener("attachments-changed",reload);
    return () => { live=false; window.removeEventListener("attachments-changed",reload); };
  },[cid, app.workspaceId]);
  const [progress, setProgress] = useState("");
  const limits = app.bootstrap?.settings.preferences.fileLimits ?? defaults;
  const current = app.workspaceId;
  async function choose() {
    if (!isAndroid) { input.current?.click(); return; }
    await app.withSourceConversation(pickAndroid);
  }
  async function pickAndroid(conversation: string) {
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
    await app.withSourceConversation(conversation => importInto(files, conversation));
  }
  async function importInto(files: File[], conversation: string) {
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
    <button type="button" className="chip" aria-label="匯入並引用檔案" title="匯入並引用檔案" disabled={app.sourceBusy || app.chatLoading}
      onClick={() => run(choose)}><Paperclip size={13}/><span className="chip-label">附件</span></button>
    {progress && <small role="status">{progress}</small>}
    <Menu key={JSON.stringify([current, cid ? app.selectedConversation?.note_id ?? cid : app.selectedNote?.id])}
      ariaLabel={selected.length ? "來源 (" + selected.length + ")" : "來源"} title="來源" icon={<Layers size={13} />}
      label={selected.length ? "來源 (" + selected.length + ")" : "來源"}
      align="start" placement="up" width={300} viewportBounded panelClassName="source-menu"
      triggerClassName={selected.length ? "chip is-on" : "chip"}>
      {() => <SourcePicker workspace={current} conversation={cid} anchor={cid ? app.selectedConversation?.note_id : app.selectedNote?.id}
        busy={app.sourceBusy || app.chatLoading} withConversation={app.withSourceConversation} />}
    </Menu>
  </>;
}

type PickerProps = { busy: boolean; withConversation: AppController["withSourceConversation"]; workspace: string; conversation?: string; anchor?: string | null };

function SourcePicker(props: PickerProps) {
  const [search, setSearch] = useState("");
  return <>
    <input type="search" placeholder="搜尋來源…" aria-label="搜尋來源" value={search}
      onChange={event => setSearch(event.target.value)} />
    <SourceGroup {...props} key={"note" + search} kind="note" search={search} />
    <SourceGroup {...props} key={"file" + search} kind="file" search={search} />
  </>;
}

function SourceGroup({ busy, withConversation, workspace, conversation, anchor, kind, search }: PickerProps & {
  kind: "file" | "note"; search: string;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [page, setPage] = useState(0);
  const [version, refresh] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      void request<Row[]>({ workspace, conversation, kind, action: "picker", search, sort: "name", offset: page * 50 })
        .then(data => { if (live) { setRows(data); setError(""); } })
        .catch(e => { if (live) { setError(String(e)); setRows([]); } });
    }, search ? 150 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [workspace, conversation, kind, search, page, version]);
  async function toggle(row: Row) {
    try {
      await withConversation(async id => {
        await request({ workspace, conversation: id, kind, id: row.id, action: row.selected ? "remove" : "add" });
        setRows(list => list.map(item => item.id === row.id ? { ...item, selected: !row.selected } : item));
        refresh(v => v + 1);
        setError("");
        notify();
      });
    } catch (e) { setError(String(e)); }
  }
  return <section>
    <MenuLabel>{kind === "file" ? "檔案" : "筆記"}</MenuLabel>
    {error && <button type="button" className="menu-item" onClick={() => refresh(v => v + 1)}>{error} · 重試</button>}
    {!error && !rows.length && <small>無符合項目</small>}
    <div className="source-results">
      {rows.slice(0, 50).map(row => {
        const fixed = kind === "note" && row.id === anchor;
        const checked = fixed || row.selected;
        return <button key={row.id} type="button" role="menuitemcheckbox" aria-checked={checked}
          className="menu-item" disabled={busy || fixed} onClick={() => void toggle(row)}>
          <Check size={14} aria-hidden style={{ visibility: checked ? "visible" : "hidden" }} />
          <span>{row.name}</span>{row.external && <small>共享</small>}
        </button>;
      })}
    </div>
    {(page > 0 || rows.length > 50) && <div className="source-pages">
      <MenuItem disabled={!page} onClick={() => setPage(page - 1)}>上一頁</MenuItem>
      <MenuItem disabled={rows.length <= 50} onClick={() => setPage(page + 1)}>下一頁</MenuItem>
    </div>}
  </section>;
}
