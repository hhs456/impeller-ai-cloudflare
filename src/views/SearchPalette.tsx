import {
  ArrowUp, BookText, Download, FileText, MessageSquarePlus, Moon,
  PencilLine, RefreshCw, Search, Settings, Sun
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api";
import { Kbd } from "../ui/primitives";
import { modKeyLabel } from "../lib/utils";
import type { AppController } from "../lib/useApp";
import { NOTE_CACHE_TTL_MS } from "../lib/note-cache";

type Row = { id: string; icon: ReactNode; label: string; detail?: string; run: () => void };

export function SearchPalette({ app }: { app: AppController }) {
  const [related,setRelated]=useState<{id:string;title:string;path:string}[]>([]);
  const [semanticMessage,setSemanticMessage]=useState("");
  const generation=useRef(0);
  useEffect(()=>{
    generation.current++;
    setRelated([]); setSemanticMessage("");
  },[app.workspaceId,app.paletteQuery,app.paletteOpen]);
  async function semantic(){
    const token=++generation.current;
    setSemanticMessage("本機搜尋中…");
    try {
      const matches=await api<{noteId:string;title:string;path:string}[]>("/api/settings/semantic/"+encodeURIComponent(app.workspaceId)+"/offline-search",{method:"POST",body:app.paletteQuery.trim()});
      if(generation.current!==token) return;
      setRelated(matches.map(m=>({id:m.noteId,title:m.title,path:m.path})));
      setSemanticMessage(matches.length ? "已加入本機語意結果" : "尚無有效向量，請先建立索引。");
      setCursor(0);
    } catch(e) {if(generation.current===token) setSemanticMessage(e instanceof Error?e.message:"本機語意搜尋無法使用。");}
  }
  const [cursor, setCursor] = useState(0);
  const [freshnessClock, setFreshnessClock] = useState(Date.now());
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => { setFreshnessClock(Date.now()); }, [app.noteSyncedAt]);

  useEffect(() => {
    if (!app.paletteOpen) return;
    const timer = window.setInterval(() => setFreshnessClock(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [app.paletteOpen]);

  useEffect(() => {
    if (app.paletteOpen) { setCursor(0); window.setTimeout(() => input.current?.focus(), 20); }
  }, [app.paletteOpen]);

  const rows = useMemo<Row[]>(() => {
    const actions: Row[] = [
      { id: "new-note", icon: <PencilLine size={15} strokeWidth={1.9} aria-hidden="true" />, label: "建立筆記", detail: "在此工作區新增 Markdown 頁", run: () => void app.createNote() },
      { id: "new-chat", icon: <MessageSquarePlus size={15} strokeWidth={1.9} aria-hidden="true" />, label: "新對話", detail: "以預設模型開始一段聊天", run: () => void app.newConversation() },
      { id: "sync", icon: <RefreshCw size={15} strokeWidth={1.9} aria-hidden="true" />, label: import.meta.env.MODE === "native" ? "重新載入本機資料" : "同步最新資料", detail: "重新載入筆記、對話與設定", run: () => void app.refreshWorkspace() },
      { id: "export", icon: <Download size={15} strokeWidth={1.9} aria-hidden="true" />, label: "匯出筆記 ZIP", detail: "下載此工作區全部 Markdown", run: () => void app.exportNotes() },
      { id: "settings", icon: <Settings size={15} strokeWidth={1.9} aria-hidden="true" />, label: "開啟設定", detail: import.meta.env.MODE === "native" ? "憑證、模型、生成偏好與同步" : "憑證、模型與生成偏好", run: () => { app.setCredentialKeys({ openrouter: "", tavily: "" }); app.setSettingsTab("providers"); app.setSettingsOpen(true); } },
      { id: "theme", icon: app.theme === "dark" ? <Sun size={15} strokeWidth={1.9} aria-hidden="true" /> : <Moon size={15} strokeWidth={1.9} aria-hidden="true" />, label: app.theme === "dark" ? "切換為淺色主題" : "切換為深色主題", run: app.toggleTheme }
    ];
    const hits: Row[] = [...related,...app.searchHits.filter(hit=>!related.some(m=>m.id===hit.id))].map((hit) => ({
      id: `note-${hit.id}`,
      icon: <FileText size={15} strokeWidth={1.9} aria-hidden="true" />,
      label: hit.title,
      detail: (related.some(m=>m.id===hit.id)?"語意 · ":"")+hit.path,
      run: () => {
        const note = app.notes.find((item) => item.id === hit.id);
        if (note) void app.selectNote(note);
        app.setMobilePanel("edit");
      }
    }));
    const term = app.paletteQuery.trim();
    const filteredActions = term
      ? actions.filter((action) => `${action.label} ${action.detail ?? ""}`.toLowerCase().includes(term.toLowerCase()))
      : actions;
    return term ? [...hits, ...filteredActions] : actions;
  }, [app,related]);

  useEffect(() => {
    list.current?.querySelector<HTMLElement>('[data-cursor="true"]')?.scrollIntoView({ block: "nearest" });
  }, [cursor, rows.length]);

  if (!app.paletteOpen) return null;

  const close = () => { app.setPaletteOpen(false); app.setPaletteQuery(""); };
  const activate = (row: Row) => { row.run(); close(); };

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); close(); return; }
    if (event.key === "ArrowDown") { event.preventDefault(); setCursor((current) => Math.min(rows.length - 1, current + 1)); return; }
    if (event.key === "ArrowUp") { event.preventDefault(); setCursor((current) => Math.max(0, current - 1)); return; }
    if (event.key === "Enter") {
      event.preventDefault();
      const row = rows[cursor];
      if (row) activate(row);
    }
  };

  const term = app.paletteQuery.trim();
  const hitCount = app.searchHits.length+related.length;
  const cacheExpired = app.noteSyncedAt > 0 && freshnessClock - app.noteSyncedAt >= NOTE_CACHE_TTL_MS;
  const lastSync = app.noteSyncedAt ? new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(app.noteSyncedAt) : "尚未載入";

  return createPortal(
    <div className="palette-scrim" onPointerDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="搜尋與命令" onKeyDown={onKeyDown}>
        <div className="palette-input">
          <Search size={16} strokeWidth={2} aria-hidden="true" />
          <input
            ref={input}
            value={app.paletteQuery}
            placeholder="搜尋筆記內容，或輸入命令…"
            aria-label="搜尋"
            onChange={(event) => app.setPaletteQuery(event.target.value)}
          />
          {app.searchBusy && <span className="palette-busy" aria-hidden="true" />}
          <Kbd>Esc</Kbd>
        </div>
        <div className="palette-list" ref={list}>
          <div className={`palette-sync-meta${app.noteSyncError ? " is-error" : ""}`} role="status" aria-live="polite">
            <span>{import.meta.env.MODE === "native" ? "本機筆記上次載入：" : "筆記上次同步："}{lastSync}{cacheExpired ? " · 快取已過期" : ""}</span>
            {app.noteSyncError && <span>重新載入失敗，顯示內容可能不是最新資料。</span>}
          </div>
          {term && import.meta.env.MODE==="native" && <div className="palette-group">
            <button type="button" disabled={semanticMessage==="本機搜尋中…"} onClick={()=>void semantic()} onKeyDown={e=>{if(e.key==="Enter")e.stopPropagation();}}>本機語意搜尋</button>
            <span role="status">{semanticMessage}</span>
          </div>}
          {term && <div className="palette-group"><b>符合「{term}」的筆記</b>{hitCount === 0 && !app.searchBusy && <span className="palette-empty">此工作區查無內容。</span>}</div>}
          {rows.map((row, index) => (
            <button
              key={row.id}
              type="button"
              data-cursor={index === cursor}
              className={`palette-row ${index === cursor ? "is-cursor" : ""}`}
              onMouseEnter={() => setCursor(index)}
              onClick={() => activate(row)}
            >
              <span className="palette-icon">{row.icon}</span>
              <span className="palette-copy">
                <b>{row.label}</b>
                {row.detail && <small>{row.detail}</small>}
              </span>
              {index === cursor && <ArrowUp size={13} strokeWidth={2.2} aria-hidden="true" className="palette-go" />}
            </button>
          ))}
          {rows.length === 0 && <span className="palette-empty">沒有可用的結果。</span>}
        </div>
        <div className="palette-foot">
          <span><Kbd>↑</Kbd><Kbd>↓</Kbd> 移動 · <Kbd>Enter</Kbd> 執行</span>
          <span><BookText size={12} strokeWidth={2} aria-hidden="true" /> 僅搜尋目前工作區 · {modKeyLabel}K 切換</span>
        </div>
      </div>
    </div>,
    document.body
  );
}
