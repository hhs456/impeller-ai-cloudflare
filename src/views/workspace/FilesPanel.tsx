import {
  ChevronRight, Download, FileText, Folder, FolderOpen, FolderPlus,
  MessagesSquare, MoreHorizontal, Pencil, Plus, Search, Trash2, Upload, X
} from "lucide-react";
import { useEffect, useState } from "react";
import { Badge, IconButton } from "../../ui/primitives";
import { Menu, MenuItem, MenuLabel, MenuSeparator } from "../../ui/overlay";
import { buildNoteTree, fileNameOf, relativeTime } from "../../lib/utils";
import type { NoteTree } from "../../lib/utils";
import type { AppController } from "../../lib/useApp";
import { AttachmentList, useFileUsage } from "./Attachments";
import { BatchMove } from "./BatchMove";
import { TagPanel } from "./TagPanel";

export function FilesPanel({ app }: { app: AppController }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(app.workspaceViewState?.collapsedFolders ?? []));
  const usage = useFileUsage(app.workspaceId);
  const searching = Boolean(app.query.trim());
  const tree = buildNoteTree(app.visibleNotes);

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
        {import.meta.env.MODE === "native" && app.tagTab === "notes" && <BatchMove key={app.workspaceId} app={app}/>}
        {app.tagTab === "notes" && <IconButton label="建立筆記" icon={<Plus />} size="sm" variant="secondary" onClick={() => void app.createNote()} />}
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
        {app.visibleNotes.length === 0 && (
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
        {!searching && tree.map((node) => <TreeNode key={node.kind === "folder" ? node.path : node.note.id} node={node} app={app} collapsed={collapsed} onToggle={toggleFolder} depth={0} />)}
        {searching && app.visibleNotes.map((note) => (
          <button
            key={note.id}
            type="button"
            role="treeitem"
            aria-selected={note.id === app.noteId}
            className={`tree-note is-flat ${note.id === app.noteId ? "is-active" : ""}`}
            onClick={() => void app.selectNote(note)}
          >
            <FileText size={15} strokeWidth={1.8} aria-hidden="true" className="tree-icon" />
            <span className="tree-copy">
              <b>{note.title}</b>
              <small>{note.path}</small>
            </span>
            {app.noteTargetIds.has(note.id) && <Badge tone="neutral" className="tree-note-target-badge">標籤筆記</Badge>}
          </button>
        ))}
      </div>

      <div className="files-foot">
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
      </div>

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
  node, app, collapsed, onToggle, depth
}: {
  node: NoteTree;
  app: AppController;
  collapsed: Set<string>;
  onToggle: (path: string) => void;
  depth: number;
}) {
  if (node.kind === "note") {
    const active = node.note.id === app.noteId;
    return (
      <button
        type="button"
        role="treeitem"
        aria-selected={active}
        className={`tree-note ${active ? "is-active" : ""}`}
        style={{ paddingLeft: 10 + depth * 13 }}
        onClick={() => void app.selectNote(node.note)}
      >
        <FileText size={15} strokeWidth={1.8} aria-hidden="true" className="tree-icon" />
        <span className="tree-copy">
          <b>{node.note.title || fileNameOf(node.note.path)}</b>
          {depth === 0 && node.note.path.toLowerCase().endsWith(".md") && node.note.title
            ? <small>{relativeTime(node.note.updated_at) || fileNameOf(node.note.path)}</small>
            : null}
        </span>
        {app.noteTargetIds.has(node.note.id) && <Badge tone="neutral" className="tree-note-target-badge">標籤筆記</Badge>}
        {node.note.embedding_status === "pending" && import.meta.env.MODE !== "native" && <span className="tree-flag" title="索引重建中" />}
        {node.note.embedding_status === "failed" && <span className="tree-flag is-failed" title="索引建立失敗，儲存筆記可重新建立索引" />}
      </button>
    );
  }

  const open = !collapsed.has(node.path);
  return (
    <div role="group" aria-expanded={open}>
      <button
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
      </button>
      {open && node.children.map((child) => (
        <TreeNode
          key={child.kind === "folder" ? child.path : child.note.id}
          node={child}
          app={app}
          collapsed={collapsed}
          onToggle={onToggle}
          depth={depth + 1}
        />
      ))}
    </div>
  );
}
