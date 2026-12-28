import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { Dialog } from "../../ui/overlay";
import { Button } from "../../ui/primitives";

type Entry = {
  id: string;
  pinned: boolean;
  important: string | null;
  action: "update" | "delete";
  recordedAt: string;
  version: number;
  title: string;
  path: string;
};

type Preview = { body: string; current: string; version: number; token: string };
type Plan = { token: string; count: number; bytes: number; estimate: number; monthly: string[] };

function compareLines(current: string, previous: string) {
  const a = current.split("\n"), b = previous.split("\n");
  let start = 0, end = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (end < Math.min(a.length,b.length)-start && a[a.length-1-end] === b[b.length-1-end]) end++;
  const removed = a.slice(start,a.length-end), added = b.slice(start,b.length-end);
  if (!removed.length && !added.length) return "正文相同";
  // Cap the comparison table for large notes on mobile.
  const width = added.length + 1;
  if ((removed.length + 1) * width > 500_000)
    return ["變更區段", ...removed.map(s => "− " + s), ...added.map(s => "+ " + s)].join("\n");
  const common = new Uint32Array((removed.length+1)*width);
  for (let i=removed.length-1;i>=0;i--) {
    for (let j=added.length-1;j>=0;j--) {
      const k=i*width+j;
      common[k]=removed[i]===added[j] ? common[k+width+1]!+1 : Math.max(common[k+width]!,common[k+1]!);
    }
  }
  const lines=["第 "+(start+1)+" 行起"];
  let i=0,j=0;
  while (i<removed.length || j<added.length) {
    const k=i*width+j;
    if (i<removed.length && removed[i]===added[j]) { lines.push("  "+removed[i++]); j++; }
    else if (j===added.length || (i<removed.length && common[k+width]!>=common[k+1]!)) lines.push("− "+removed[i++]);
    else lines.push("+ "+added[j++]);
  }
  return lines.join("\n");
}

export function NoteHistoryDialog({ noteId, path, onClose, blocked, version, mutateSavedNotes }: {
  blocked: boolean;
  version: number;
  mutateSavedNotes: <T,>(action: () => Promise<T>) => Promise<T>;
  noteId: string;
  path: string;
  onClose: () => void;
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [before, setBefore] = useState("");
  const [state, setState] = useState<"loading" | "more" | "done" | "error">("loading");
  const [retry, setRetry] = useState(0);

  const [preview, setPreview] = useState<(Preview & { row: Entry }) | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [restorePath, setRestorePath] = useState(false);
  const [limit, setLimit] = useState(30);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const request = <T,>(action: string, args: object = {}) => api<T>("/api/notes/" + encodeURIComponent(noteId) + "/history",
    { method: "POST", body: JSON.stringify({ action, ...args }) });
  const run = async (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try { await task(); }
    catch (cause) { setMessage(cause instanceof Error ? cause.message : "操作失敗，請重新預覽。"); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    let active = true;
    setState("loading");
    const query = before ? "?before=" + encodeURIComponent(before) : "";
    api<{ entries: Entry[]; hasMore: boolean }>(
      "/api/notes/" + encodeURIComponent(noteId) + "/history" + query
    ).then(page => {
      if (!active) return;
      setEntries(prev => before ? [...prev, ...page.entries] : page.entries);
      setState(page.hasMore ? "more" : "done");
    }).catch(() => { if (active) setState("error"); });
    return () => { active = false; };
  }, [noteId, before, retry]);

  return (
    <Dialog title="修改歷程" description={path} onClose={()=>{if(!busy)onClose();}}
      footer={<Button variant="ghost" disabled={busy} onClick={onClose}>關閉</Button>}>
      {message && <p role="alert">{message}</p>}
      {preview ? <section className="history-preview">
        <strong>版本 {preview.row.version} · {preview.row.path}</strong>
        <pre>{preview.body || "（空白正文）"}</pre>
        <details><summary>還原差異（− 目前，+ 歷史）</summary>
          <pre>{compareLines(preview.current,preview.body)}</pre>
        </details>
        {preview.row.path !== path && <label><input type="checkbox" checked={restorePath}
          onChange={e => setRestorePath(e.target.checked)} /> 同時還原路徑至 {preview.row.path}</label>}
        <small>{blocked || preview.version !== version ? "請先儲存草稿或重新載入筆記。" : "還原將建立新版本，並保留目前的內容。"}</small>
        <div>
          <Button variant="ghost" disabled={busy} onClick={() => setPreview(null)}>返回</Button>
          <Button variant="secondary" disabled={busy} onClick={() => void run(async () => {
            const row = { ...preview.row, pinned: !preview.row.pinned };
            await request("pin", { id: row.id, token: preview.token, pinned: row.pinned });
            setEntries(list => list.map(r => r.id === row.id ? row : r));
            setPreview({ ...preview, row });
            setPlan(null);
          })}>{preview.row.pinned ? "取消釘選" : "釘選版本"}</Button>
          <Button variant="primary" disabled={busy || blocked || version !== preview.version || (!restorePath && preview.body === preview.current)}
            onClick={() => void run(async () => {
              await mutateSavedNotes(() => request("restore", { id: preview.row.id, token: preview.token, version, restorePath }));
              onClose();

            })}>確認還原</Button>
        </div>
      </section> : <>
      {entries.length > 0 && <>
        <details><summary>本篇歷史容量與清理</summary>
          <label>保留最近 <select value={limit} disabled={busy} onChange={e => { setLimit(Number(e.target.value)); setPlan(null); }}>
            {[10,30,50,100,0].map(n => <option key={n} value={n}>{n ? n+" 版" : "全部"}</option>)}
          </select></label>
          <Button variant="secondary" disabled={busy} onClick={() => void run(async () => setPlan(await request<Plan>("plan",{limit})))}>預覽清理</Button>
          {plan && <><p>正文與差異共 {plan.bytes.toLocaleString()} bytes。將移除 {plan.count} 版，約 {plan.estimate.toLocaleString()} bytes。保護釘選、月度、重要及待同步版本。</p>
            <Button variant="secondary" disabled={busy || blocked || !plan.count} onClick={() => void run(async () => {
              await request("clean",{limit,token:plan.token});
              setPlan(null); setEntries([]); setBefore(""); setRetry(n => n+1);
            })}>確認永久移除本機舊版</Button></>}
        </details>
        <small>以下為每次變更前的版本，最近記錄的排在最前面。</small>
        <ol className="note-history">
          {entries.map(row => (
            <li key={row.id}>
              <div>
                <strong>{row.action === "delete" ? "刪除" : "修改"} · 版本 {row.version}</strong>
                <time dateTime={row.recordedAt}>{new Date(row.recordedAt).toLocaleString("zh-TW", { hour12: false })}</time>
              </div>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void run(async () => {
                setRestorePath(false);
                setPreview({ row, ...await request<Preview>("preview",{id:row.id}) });
              })}>{row.pinned ? "★ " : ""}{row.title} · 預覽</Button>
              <small>{[row.important,plan?.monthly.includes(row.id) && "月度代表"].filter(Boolean).join(" · ")}</small>
              <small>{row.path}</small>
            </li>
          ))}
        </ol>
      </>}
      {state === "loading" && <p role="status">正在讀取修改歷程…</p>}
      {state === "done" && !entries.length && <p>尚無修改紀錄。儲存變更後，就能在這裡查看。</p>}
      {state === "error" && <><p role="alert">無法讀取修改歷程。</p>
        <Button variant="secondary" onClick={() => setRetry(n => n + 1)}>重試</Button></>}
      {state === "more" && <Button variant="secondary" onClick={() => setBefore(entries[entries.length - 1]!.id)}>
        載入更早的紀錄
      </Button>}
      </>}
    </Dialog>
  );
}
