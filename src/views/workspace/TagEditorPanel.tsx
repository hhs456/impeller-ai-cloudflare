import { useMemo, useState } from "react";
import {
  AlertTriangle, Check, Columns2, Eye, Hash, Link2, Loader2, MoreHorizontal, PencilLine,
  Plus, RefreshCw, Save, Trash2, X
} from "lucide-react";
import { Badge, Button, EmptyState, IconButton, Segmented } from "../../ui/primitives";
import { MarkdownBody } from "../../ui/markdown";
import { Menu, MenuItem, MenuSeparator } from "../../ui/overlay";
import { countWords, wikiMarkdown } from "../../lib/utils";
import type { AppController } from "../../lib/useApp";
import { parseNoteMarkdown } from "../../../shared/note-markdown";

const MODES = [
  { value: "edit" as const, label: <PencilLine size={14} aria-hidden="true" />, title: "編輯 Markdown" },
  { value: "split" as const, label: <Columns2 size={14} aria-hidden="true" />, title: "編輯與預覽並排" },
  { value: "preview" as const, label: <Eye size={14} aria-hidden="true" />, title: "預覽標籤頁" }
];

export function TagEditorPanel({ app }: { app: AppController }) {
  const tag = app.selectedTag;
  const parsed = useMemo(() => parseNoteMarkdown(app.tagDraft), [app.tagDraft]);
  const relatedTags = parsed.tags;
  const [addingAlias, setAddingAlias] = useState(false);
  const [aliasValue, setAliasValue] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [nameValue, setNameValue] = useState("");
  const [mergeTarget, setMergeTarget] = useState("");
  const [busyAction, setBusyAction] = useState("");
  const [actionError, setActionError] = useState("");
  const canManage = app.tagIndexStatus.status === "ready" && !app.tagDirty && !app.tagSaving && !app.chatLoading;
  const status = app.tagEditConflict
    ? { tone: "danger" as const, icon: <AlertTriangle size={13} aria-hidden="true" />, label: "版本衝突" }
    : app.tagSaving
      ? { tone: "warning" as const, icon: <Loader2 size={13} className="spin" aria-hidden="true" />, label: "儲存中" }
      : app.tagDirty
        ? { tone: "warning" as const, icon: <PencilLine size={13} aria-hidden="true" />, label: "未儲存草稿" }
        : { tone: "success" as const, icon: <Check size={13} aria-hidden="true" />, label: import.meta.env.MODE === "native" ? "已儲存於本機" : "已同步" };

  async function perform(action: string, run: () => void | Promise<void>) {
    if (busyAction) return;
    setBusyAction(action); setActionError("");
    try { await run(); }
    catch (cause) { setActionError(cause instanceof Error ? cause.message : "標籤操作失敗"); }
    finally { setBusyAction(""); }
  }

  if (app.tagTargetsAvailable && app.selectedTagTarget) return <TagTargetEditor app={app} />;

  if (!tag) return <div className="panel editor-panel tag-editor-empty">
    <EmptyState icon={<Hash />} title="選取標籤頁" description="從左側標籤清單選取一個標籤，說明與使用關係會在中央顯示。" />
  </div>;

  const usageCount = tag.use_count == null ? "索引中" : `${tag.use_count} 篇筆記`;
  const targets = app.workspaceTags.filter((candidate) => candidate.id !== tag.id);
  const aliasActionsDisabled = !canManage || busyAction !== "";

  return <div className="panel editor-panel tag-editor-panel">
    <div className="editor-head">
      <div className="editor-identity">
        <div className="breadcrumbs">
          <span>{app.selectedWorkspace?.name ?? "工作區"}</span><i aria-hidden="true">/</i>
          <span>標籤</span><i aria-hidden="true">/</i>
          <strong title={tag.name}>#{tag.name}</strong>
        </div>
        <div className="tag-editor-aliases" aria-label="標籤正名與別名">
          <span className="tag-editor-primary">#{tag.name}<small>正名</small></span>
          {tag.aliases.map((alias) => <span className="tag-editor-alias" key={alias}>
            <span>#{alias}</span>
            <IconButton size="sm" label={`改寫筆記中的 #${alias}`} icon={<RefreshCw />} disabled={!canManage || busyAction !== ""}
              title="預覽後將筆記中的安全命中改寫為正名"
              onClick={() => void perform(`rewrite:${alias}`, () => app.rewriteWorkspaceTagAlias(tag.id, alias))} />
            <IconButton size="sm" label={`移除別名 #${alias}`} icon={<X />} disabled={aliasActionsDisabled}
              onClick={() => void perform(`remove:${alias}`, () => app.removeWorkspaceTagAlias(tag.id, alias))} />
          </span>)}
          {!addingAlias ? <Button size="sm" variant="ghost" icon={<Plus />} disabled={aliasActionsDisabled}
            onClick={() => { setAliasValue(""); setAddingAlias(true); }}>新增別名</Button>
            : <form className="tag-alias-add" onSubmit={(event) => {
              event.preventDefault();
              if (!aliasValue.trim()) return;
              void perform("add-alias", async () => {
                await app.addWorkspaceTagAlias(tag.id, aliasValue.trim());
                setAddingAlias(false); setAliasValue("");
              });
            }}>
              <input value={aliasValue} maxLength={160} aria-label="新標籤別名" autoFocus placeholder="別名" onChange={(event) => setAliasValue(event.target.value)} />
              <IconButton size="sm" label="儲存別名" icon={<Check />} disabled={!aliasValue.trim() || busyAction !== ""} type="submit" />
              <IconButton type="button" size="sm" label="取消新增別名" icon={<X />} disabled={busyAction !== ""} onClick={() => setAddingAlias(false)} />
            </form>}
        </div>
      </div>
      <div className="editor-tools">
        <Badge tone={status.tone} className="save-pill">{status.icon}{status.label}</Badge>
        <Segmented ariaLabel="標籤編輯器檢視模式" value={app.editorMode} options={MODES} onChange={app.setEditorMode} size="sm" />
        {app.tagDirty && <Button size="sm" variant="primary" icon={<Save />} disabled={app.tagSaving || app.tagEditConflict}
          onClick={() => void perform("save", () => app.saveWorkspaceTagDescription(tag.id, app.tagDraft))}>儲存說明</Button>}
        <Menu ariaLabel="標籤操作" icon={<MoreHorizontal size={16} aria-hidden="true" />} width={230}>
          {(close) => <>
            <MenuItem icon={<PencilLine size={15} aria-hidden="true" />} disabled={!canManage}
              onClick={() => { close(); setNameValue(tag.name); setRenaming(true); }}>重新命名</MenuItem>
            <MenuSeparator />
            <MenuItem tone="danger" icon={<Trash2 size={15} aria-hidden="true" />} disabled={!canManage}
              onClick={() => { close(); void perform("delete", () => app.deleteWorkspaceTag(tag.id)); }}>刪除零引用標籤</MenuItem>
          </>}
        </Menu>
      </div>
    </div>

    {renaming && <form className="tag-rename-form" onSubmit={(event) => {
      event.preventDefault();
      if (!nameValue.trim()) return;
      void perform("rename", async () => {
        await app.renameWorkspaceTag(tag.id, nameValue.trim());
        setRenaming(false);
      });
    }}>
      <label htmlFor="tag-new-primary">新正名</label>
      <input id="tag-new-primary" value={nameValue} maxLength={160} autoFocus onChange={(event) => setNameValue(event.target.value)} />
      <Button type="submit" size="sm" variant="secondary" disabled={!nameValue.trim() || busyAction !== ""}>預覽並重新命名</Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => setRenaming(false)}>取消</Button>
    </form>}

    {app.tagEditConflict && <div className="note-link-warning tag-version-conflict" role="alert">
      標籤說明在編輯期間已變更。先重新載入最新內容，再重新套用草稿。
      <Button size="sm" variant="secondary" disabled={app.tagSaving} onClick={() => void app.reloadWorkspaceTagDescription(tag.id)}>重新載入</Button>
    </div>}
    {actionError && <p className="tag-panel-error" role="alert">{actionError}</p>}

    <div className={`editor-body mode-${app.editorMode}`}>
      {app.editorMode !== "preview" && <textarea className="md-source" aria-label="標籤說明 Markdown 原始碼"
        value={app.tagDraft} spellCheck={false} onChange={(event) => app.setTagDraft(event.target.value)} />}
      {app.editorMode !== "edit" && <div className="md-render">
        <MarkdownBody source={wikiMarkdown(app.tagDraft, parsed)} onWikiLink={(target) => void app.openWikiTarget(target)} />
      </div>}
    </div>

    <div className="editor-links tag-editor-links">
      <details open>
        <summary><Link2 size={14} aria-hidden="true" /><b>使用筆記與標籤</b>
          <small>{usageCount} · {relatedTags.length} 個標籤</small></summary>
        <div className="links-body tag-relationships">
          <div className="link-group">
            <span className="link-head">使用筆記</span>
            {app.tagNotes.length ? <div className="link-items">
              {app.tagNotes.map((note) => <button key={note.id} type="button" className="link-row" onClick={() => void app.openTagNote(note.id)}>
                <b>{note.title}</b><small>{note.path} · {note.matched_labels} · {note.occurrences} 次</small>
              </button>)}
              {app.tagNotesHasMore && <Button size="sm" variant="ghost" disabled={app.tagNotesLoading} onClick={() => void app.loadMoreTagNotes()}>
                {app.tagNotesLoading ? "載入中…" : "載入更多筆記"}
              </Button>}
            </div> : <span className="link-none" role="status">{app.tagNotesLoading ? "載入使用筆記…" : tag.use_count === 0 ? "目前沒有筆記使用此標籤。" : "尚無可顯示的使用筆記。"}</span>}
          </div>
          <div className="link-group">
            <span className="link-head">本標籤的標籤</span>
            <div className="tag-row tag-row-scroll">
              {relatedTags.length ? relatedTags.map(({ key, label }) => <button key={key} type="button" className="tag-chip"
                 title={`開啟管理標籤頁 #${label}`} onClick={() => void app.openWorkspaceTagByName(label)}>
                #{label}
              </button>) : <span className="link-none">在說明正文加入 #標籤即可連結至其他標籤頁。</span>}
            </div>
          </div>
        </div>
      </details>
    </div>

    <div className="editor-foot">
      <span>{countWords(app.tagDraft)} 字</span><span>{tag.version > 0 ? `v${tag.version}` : "新標籤"}</span>
      {targets.length > 0 && <div className="tag-editor-merge">
        <select aria-label="合併目標標籤" value={mergeTarget} disabled={!canManage || busyAction !== ""}
          onChange={(event) => setMergeTarget(event.target.value)}>
          <option value="">合併至…</option>
          {targets.map((target) => <option key={target.id} value={target.id}>{target.name}</option>)}
        </select>
        <Button size="sm" variant="ghost" disabled={!mergeTarget || !canManage || busyAction !== ""}
          onClick={() => void perform("merge", () => app.mergeWorkspaceTag(tag.id, mergeTarget))}>合併</Button>
      </div>}
    </div>
  </div>;
}

function TagTargetEditor({ app }: { app: AppController }) {
  const target = app.selectedTagTarget!;
  const note = target.kind === "note" ? app.notes.find((item) => item.id === (target.note?.id ?? target.id)) : undefined;
  const title = target.kind === "note" ? target.note?.title || target.name : `#${target.name}`;
  const adminTags = (target.admin_tag_ids ?? []).map((id) => app.workspaceTags.find((tag) => tag.id === id)).filter(Boolean);

  return <div className="panel editor-panel tag-editor-panel">
    <div className="editor-head">
      <div className="editor-identity">
        <div className="breadcrumbs"><span>{app.selectedWorkspace?.name ?? "工作區"}</span><i aria-hidden="true">/</i>
          <span>標籤目標</span><i aria-hidden="true">/</i><strong title={title}>{title}</strong></div>
        {target.kind === "note" && <div className="tag-editor-aliases">
          <span className="tag-editor-primary">筆記標籤目標<small>保存引用</small></span>
          {target.aliases.map((alias) => <span className="tag-editor-alias" key={alias}>#{alias}</span>)}
          {target.note?.path && <span className="tag-editor-alias">{target.note.path}</span>}
        </div>}
      </div>
      <div className="editor-tools"><Badge tone="neutral" className="save-pill">{target.use_count} 個保存引用</Badge>
        {note && <Button size="sm" variant="secondary" onClick={() => void app.openTagNote(note.id)}>開啟筆記</Button>}
      </div>
    </div>
    {adminTags.length > 0 && <div className="tag-list-status tag-target-admin-links">
      <span className="link-head">相關管理標籤頁</span>
      {adminTags.map((tag) => tag && <Button key={tag.id} size="sm" variant="ghost" onClick={() => app.selectWorkspaceTag(tag.id)}>#{tag.name}</Button>)}
    </div>}
    <div className="editor-links tag-editor-links">
      <details open>
        <summary><Link2 size={14} aria-hidden="true" /><b>作為標籤的使用筆記</b>
          <small>{target.use_count} 篇保存筆記</small></summary>
        <div className="links-body tag-relationships">
          <div className="link-group">
            <span className="link-head">引用這個目標</span>
            {app.selectedTagTargetNotes.length ? <div className="link-items">
              {app.selectedTagTargetNotes.map((source) => <button key={source.id} type="button" className="link-row" onClick={() => void app.openTagNote(source.id)}>
                <b>{source.title}</b><small>{source.path} · {source.matched_labels} · {source.occurrences} 次</small>
              </button>)}
              {app.tagTargetNotesHasMore && <Button size="sm" variant="ghost" disabled={app.tagTargetNotesLoading}
                onClick={() => void app.loadMoreTagTargetNotes()}>{app.tagTargetNotesLoading ? "載入中…" : "載入更多筆記"}</Button>}
            </div> : <span className="link-none" role="status">
              {app.tagTargetNotesStatus !== "ready" ? app.tagTargetNotesStatus === "failed" ? "使用筆記載入失敗，稍後重試。" : "正在載入使用筆記…"
                : target.use_count === 0 ? "目前沒有保存筆記引用這個目標。" : "索引中沒有可顯示的使用筆記。"}
            </span>}
          </div>
        </div>
      </details>
    </div>
    {target.kind === "note" && note && <div className="editor-foot"><span className="foot-meta">{note.path} · v{note.version}</span></div>}
  </div>;
}
