import { useState } from "react";
import { Hash, Plus, RefreshCw, Search, X } from "lucide-react";
import { Badge, Button, IconButton } from "../../ui/primitives";
import type { TagIndexStatus, WorkspaceTag } from "../../lib/types";

export type TagPanelProps = {
  tags: WorkspaceTag[];
  indexStatus: TagIndexStatus;
  loading: boolean;
  query: string;
  onQueryChange: (value: string) => void;
  selectedTagId: string | null;
  onSelectTag: (tagId: string) => void | Promise<void>;
  onCreate: (name: string) => void | Promise<void>;
  onRetryIndex: () => void;
};

export function TagPanel({ tags, indexStatus, loading, query, onQueryChange, selectedTagId,
  onSelectTag, onCreate, onRetryIndex }: TagPanelProps) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function create() {
    if (!name.trim() || busy) return;
    setBusy(true); setError("");
    try {
      await onCreate(name.trim());
      setName(""); setAdding(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "新增標籤頁失敗");
    } finally { setBusy(false); }
  }

  return <section className="panel tag-panel" aria-label="工作區標籤">
    <div className="panel-head">
      <div className="panel-title"><h2>標籤</h2><Badge tone="neutral">{tags.length}</Badge></div>
      <IconButton label="新增標籤頁" icon={<Plus />} size="sm" variant="secondary" onClick={() => { setAdding((value) => !value); setError(""); }} />
    </div>
    <div className="tag-list-status">
      <IndexStatus status={indexStatus} onRetry={onRetryIndex} />
    </div>
    <label className="files-search tag-list-search">
      <Search size={15} aria-hidden="true" />
      <input value={query} onChange={(event) => onQueryChange(event.target.value)} placeholder="搜尋正名或別名" aria-label="搜尋標籤" />
      {query && <IconButton label="清除搜尋" icon={<X />} size="sm" onClick={() => onQueryChange("")} />}
    </label>
    {adding && <form className="tag-create-form" onSubmit={(event) => { event.preventDefault(); void create(); }}>
      <label htmlFor="new-tag-name">新標籤正名</label>
      <div className="tag-create-row">
        <input id="new-tag-name" value={name} maxLength={160} autoFocus placeholder="研究" onChange={(event) => setName(event.target.value)} />
        <Button type="submit" size="sm" icon={<Plus />} disabled={!name.trim() || busy} loading={busy}>建立</Button>
      </div>
      <small>不含 #；若名稱已存在，會開啟既有標籤頁。</small>
      {error && <p className="tag-panel-error" role="alert">{error}</p>}
    </form>}
    <div className="tag-list-scroll" role="listbox" aria-label="標籤頁列表">
      {tags.map((tag) => <button key={tag.id} type="button" role="option" aria-selected={selectedTagId === tag.id}
        className={`tag-list-item${selectedTagId === tag.id ? " is-active" : ""}`} onClick={() => void onSelectTag(tag.id)}>
        <span className="tag-list-glyph"><Hash size={15} aria-hidden="true" /></span>
        <span className="tag-list-labels"><strong>{tag.name}</strong>
          {tag.aliases.length > 0 && <small>{tag.aliases.slice(0, 3).map((alias) => `#${alias}`).join(" · ")}{tag.aliases.length > 3 ? ` · +${tag.aliases.length - 3}` : ""}</small>}
        </span>
        <span className="tag-list-use-count">{tag.use_count == null ? "…" : tag.use_count}</span>
      </button>)}
      {!loading && tags.length === 0 && <div className="empty-state tag-list-empty">
        <Hash size={20} aria-hidden="true" />
        <strong>{query ? "沒有符合的標籤" : "尚無標籤頁"}</strong>
        <p>{query ? "請嘗試正名或別名。" : "筆記正文中的 hashtag 索引完成後，標籤頁會出現在此處。"}</p>
      </div>}
      {loading && tags.length === 0 && <div className="loading-state">載入標籤…</div>}
    </div>
  </section>;
}

function IndexStatus({ status, onRetry }: { status: TagIndexStatus; onRetry: () => void }) {
  if (status.status === "ready") return <small className="tag-index-ready">筆記與標籤頁索引已完成</small>;
  if (status.status === "failed") return <div className="tag-index-inline" role="status">
    <Badge tone="danger" dot>索引失敗</Badge><small>引用檢查未完成，安全操作暫停。</small>
    <Button size="sm" variant="secondary" icon={<RefreshCw size={13} />} onClick={onRetry}>重試</Button>
  </div>;
  return <div className="tag-index-inline" role="status">
    <Badge tone="warning" dot>整理中</Badge>
    <small>{status.indexed}/{status.total} 個筆記／標籤頁已索引，引用數尚未完整。</small>
  </div>;
}
