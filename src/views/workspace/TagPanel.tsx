import { useEffect, useRef, useState } from "react";
import { FileText, Hash, Plus, RefreshCw, Search, X } from "lucide-react";
import { Badge, Button, IconButton } from "../../ui/primitives";
import type { TagIndexStatus, TagTarget, WorkspaceTag } from "../../lib/types";

export type TagPanelProps = {
  available: boolean;
  tags: WorkspaceTag[];
  targets: TagTarget[];
  indexStatus: TagIndexStatus;
  targetsStatus: TagIndexStatus;
  loading: boolean;
  targetsLoading: boolean;
  query: string;
  onQueryChange: (value: string) => void;
  selectedTagId: string | null;
  selectedTarget: TagTarget | null;
  onSelectTag: (tagId: string) => void | Promise<void>;
  onSelectTarget: (target: TagTarget) => void | Promise<void>;
  onCreate: (name: string) => void | Promise<void>;
  onRetryIndex: () => void;
};

export function TagPanel({ available, tags, targets, indexStatus, targetsStatus, loading, targetsLoading, query, onQueryChange, selectedTagId,
  selectedTarget, onSelectTag, onSelectTarget, onCreate, onRetryIndex }: TagPanelProps) {
  const [view, setView] = useState<"targets" | "manage">("manage");
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const initializedTargetView = useRef(false);

  useEffect(() => {
    if (available && !initializedTargetView.current) {
      initializedTargetView.current = true;
      setView("targets");
    }
  }, [available]);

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

  const filteredTags = tags.filter((tag) => `${tag.name} ${tag.aliases.join(" ")}`
    .toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const filteredTargets = targets.filter((target) => {
    const adminNames = (target.admin_tag_ids ?? []).flatMap((id) => {
      const adminTag = tags.find((tag) => tag.id === id);
      return adminTag ? [adminTag.name, ...adminTag.aliases] : [];
    });
    return [target.name, ...target.aliases, target.note?.title ?? "", target.note?.path ?? "", ...adminNames]
      .join(" ").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  });
  const showTargets = available && view === "targets";

  return <section className="panel tag-panel" aria-label="工作區標籤">
    <div className="panel-head">
      <div className="panel-title"><h2>{showTargets ? "標籤目標" : "管理標籤頁"}</h2>
        <Badge tone="neutral">{showTargets ? targetsStatus.status === "ready" ? targets.length : "…" : filteredTags.length}</Badge></div>
      {showTargets ? <Button size="sm" variant="ghost" onClick={() => setView("manage")}>管理標籤頁</Button>
        : <div className="tag-panel-head-actions">
          {available && <Button size="sm" variant="ghost" onClick={() => setView("targets")}>語意目標</Button>}
          <IconButton label="新增標籤頁" icon={<Plus />} size="sm" variant="secondary" onClick={() => { setAdding((value) => !value); setError(""); }} />
        </div>}
    </div>
    <div className="tag-list-status">
      {showTargets ? <IndexStatus status={targetsStatus} onRetry={onRetryIndex} readyText="標籤目標索引已完成" />
        : <IndexStatus status={indexStatus} onRetry={onRetryIndex} readyText="筆記與管理標籤索引已完成" />}
    </div>
    <label className="files-search tag-list-search">
      <Search size={15} aria-hidden="true" />
      <input value={query} onChange={(event) => onQueryChange(event.target.value)} placeholder={showTargets ? "搜尋目標名稱或別名" : "搜尋正名或別名"} aria-label="搜尋標籤" />
      {query && <IconButton label="清除搜尋" icon={<X />} size="sm" onClick={() => onQueryChange("")} />}
    </label>
    {!showTargets && adding && <form className="tag-create-form" onSubmit={(event) => { event.preventDefault(); void create(); }}>
      <label htmlFor="new-tag-name">新標籤正名</label>
      <div className="tag-create-row">
        <input id="new-tag-name" value={name} maxLength={160} autoFocus placeholder="研究" onChange={(event) => setName(event.target.value)} />
        <Button type="submit" size="sm" icon={<Plus />} disabled={!name.trim() || busy} loading={busy}>建立</Button>
      </div>
      <small>不含 #；若名稱已存在，會開啟既有標籤頁。</small>
      {error && <p className="tag-panel-error" role="alert">{error}</p>}
    </form>}
    <div className="tag-list-scroll" data-view-scroll="tags" role="listbox" aria-label={showTargets ? "標籤目標列表" : "管理標籤頁列表"}>
      {showTargets ? targetsStatus.status === "ready" ? filteredTargets.map((target) => <button key={`${target.kind}:${target.id}`} type="button" role="option"
        aria-selected={selectedTarget?.kind === target.kind && selectedTarget.id === target.id}
        className={`tag-list-item${selectedTarget?.kind === target.kind && selectedTarget.id === target.id ? " is-active" : ""}`}
        onClick={() => void onSelectTarget(target)}>
        <span className="tag-list-glyph">{target.kind === "note" ? <FileText size={15} aria-hidden="true" /> : <Hash size={15} aria-hidden="true" />}</span>
        <span className="tag-list-labels"><strong>{target.kind === "note" ? target.note?.title || target.name : `#${target.name}`}</strong>
          <small>{target.kind === "note" ? target.note?.path || "筆記目標" : target.aliases.length
            ? target.aliases.slice(0, 3).map((alias) => `#${alias}`).join(" · ") : "標籤目標"}</small>
        </span>
        <span className="tag-list-use-count">{target.use_count}</span>
      </button>) : null : filteredTags.map((tag) => <button key={tag.id} type="button" role="option" aria-selected={selectedTagId === tag.id}
        className={`tag-list-item${selectedTagId === tag.id ? " is-active" : ""}`} onClick={() => void onSelectTag(tag.id)}>
        <span className="tag-list-glyph"><Hash size={15} aria-hidden="true" /></span>
        <span className="tag-list-labels"><strong>{tag.name}</strong>
          {tag.aliases.length > 0 && <small>{tag.aliases.slice(0, 3).map((alias) => `#${alias}`).join(" · ")}{tag.aliases.length > 3 ? ` · +${tag.aliases.length - 3}` : ""}</small>}
        </span>
        <span className="tag-list-use-count">{tag.use_count == null ? "…" : tag.use_count}</span>
      </button>)}
      {showTargets && targetsStatus.status === "failed" && <div className="empty-state tag-list-empty" role="status">
        <Hash size={20} aria-hidden="true" /><strong>標籤目標載入失敗</strong><p>索引暫時不可用，稍後會自動重試。</p>
      </div>}
      {showTargets && !targetsLoading && targetsStatus.status === "ready" && filteredTargets.length === 0 && <div className="empty-state tag-list-empty">
        <Hash size={20} aria-hidden="true" /><strong>{query ? "沒有符合的標籤目標" : "尚無標籤目標"}</strong>
        <p>{query ? "請嘗試其他名稱或別名。" : "保存筆記中有效的 hashtag 目標會出現在此處。"}</p>
      </div>}
      {!showTargets && !loading && filteredTags.length === 0 && <div className="empty-state tag-list-empty">
        <Hash size={20} aria-hidden="true" /><strong>{query ? "沒有符合的標籤頁" : "尚無管理標籤頁"}</strong>
        <p>{query ? "請嘗試正名或別名。" : "管理標籤頁可建立別名、編輯說明及合併。"}</p>
      </div>}
      {((showTargets && targetsStatus.status === "pending") || (!showTargets && loading && filteredTags.length === 0))
        && <div className="loading-state">載入標籤…</div>}
    </div>
  </section>;
}

function IndexStatus({ status, onRetry, readyText }: { status: TagIndexStatus; onRetry: () => void; readyText: string }) {
  if (status.status === "ready") return <small className="tag-index-ready">{readyText}</small>;
  if (status.status === "failed") return <div className="tag-index-inline" role="status">
    <Badge tone="danger" dot>索引失敗</Badge><small>引用檢查未完成，安全操作暫停。</small>
    <Button size="sm" variant="secondary" icon={<RefreshCw size={13} />} onClick={onRetry}>重試</Button>
  </div>;
  return <div className="tag-index-inline" role="status">
    <Badge tone="warning" dot>整理中</Badge>
    <small>{status.indexed}/{status.total} 個筆記／標籤頁已索引，引用數尚未完整。</small>
  </div>;
}
