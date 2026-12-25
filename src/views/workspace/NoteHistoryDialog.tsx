import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { Dialog } from "../../ui/overlay";
import { Button } from "../../ui/primitives";

type Entry = {
  id: string;
  action: "update" | "delete";
  recordedAt: string;
  version: number;
  title: string;
  path: string;
};

export function NoteHistoryDialog({ noteId, path, onClose }: {
  noteId: string;
  path: string;
  onClose: () => void;
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [before, setBefore] = useState("");
  const [state, setState] = useState<"loading" | "more" | "done" | "error">("loading");
  const [retry, setRetry] = useState(0);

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
    <Dialog title="修改歷程" description={path} onClose={onClose}
      footer={<Button variant="ghost" onClick={onClose}>關閉</Button>}>
      {entries.length > 0 && <>
        <small>以下為每次變更前的版本，最近記錄的排在最前面。</small>
        <ol className="note-history">
          {entries.map(row => (
            <li key={row.id}>
              <div>
                <strong>{row.action === "delete" ? "刪除" : "修改"} · 版本 {row.version}</strong>
                <time dateTime={row.recordedAt}>{new Date(row.recordedAt).toLocaleString("zh-TW", { hour12: false })}</time>
              </div>
              <b>{row.title}</b>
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
    </Dialog>
  );
}
