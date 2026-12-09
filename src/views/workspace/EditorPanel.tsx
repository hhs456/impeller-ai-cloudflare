import {
  AlertTriangle, Check, Eye, Columns2, FileCode2, Globe, Link2, Loader2,
  FolderInput, MoreHorizontal, PencilLine, Save, Sparkles, Trash2, Wand2
} from "lucide-react";
import { Badge, Button, EmptyState, Segmented } from "../../ui/primitives";
import { Menu, MenuItem, MenuSeparator } from "../../ui/overlay";
import { MarkdownBody } from "../../ui/markdown";
import { countWords, fileNameOf, markdownTags, relativeTime, wikiMarkdown } from "../../lib/utils";
import type { AppController } from "../../lib/useApp";

const MODES = [
  { value: "edit" as const, label: <PencilLine size={14} strokeWidth={2} aria-hidden="true" />, title: "編輯原始碼" },
  { value: "split" as const, label: <Columns2 size={14} strokeWidth={2} aria-hidden="true" />, title: "編輯與預覽並排" },
  { value: "preview" as const, label: <Eye size={14} strokeWidth={2} aria-hidden="true" />, title: "預覽渲染結果" }
];

export function EditorPanel({ app }: { app: AppController }) {
  const note = app.selectedNote;
  const tags = note ? markdownTags(app.draft) : [];
  const words = countWords(app.draft);

  const status = app.saveState === "conflict"
    ? { tone: "danger" as const, icon: <AlertTriangle size={13} strokeWidth={2.1} aria-hidden="true" />, text: "版本衝突" }
    : app.saveState === "error"
      ? { tone: "danger" as const, icon: <AlertTriangle size={13} strokeWidth={2.1} aria-hidden="true" />, text: "未儲存" }
      : app.saveState === "saving"
        ? { tone: "warning" as const, icon: <Loader2 size={13} strokeWidth={2.1} className="spin" aria-hidden="true" />, text: "儲存中" }
        : app.dirty
          ? { tone: "warning" as const, icon: <PencilLine size={13} strokeWidth={2.1} aria-hidden="true" />, text: "未儲存草稿" }
          : { tone: "success" as const, icon: <Check size={13} strokeWidth={2.4} aria-hidden="true" />, text: "已同步" };

  return (
    <div className="panel editor-panel">
      <div className="editor-head">
        <div className="breadcrumbs">
          <span>{app.selectedWorkspace?.name ?? "工作區"}</span>
          <i aria-hidden="true">/</i>
          <strong>{note ? fileNameOf(note.path) : "未選擇筆記"}</strong>
          {note && <small title={note.path}>{note.path}</small>}
        </div>
        <div className="editor-tools">
          <Badge tone={status.tone} className="save-pill">{status.icon}{status.text}</Badge>
          <Segmented ariaLabel="編輯器檢視模式" value={app.editorMode} options={MODES} onChange={app.setEditorMode} size="sm" />
          {app.dirty && (
            <Button size="sm" variant="primary" icon={<Save />} onClick={() => void app.saveNote()}>儲存</Button>
          )}
          {note && (
            <Menu ariaLabel="筆記操作" icon={<MoreHorizontal size={16} strokeWidth={2} aria-hidden="true" />} width={210}>
              {(close) => <>
                <MenuItem icon={<PencilLine size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.renameOrMoveNote(); }}>重新命名／移動</MenuItem>
                <MenuItem icon={<FolderInput size={15} strokeWidth={1.9} aria-hidden="true" />} disabled={app.chatLoading || app.saveState === "conflict"}
                  onClick={() => { close(); void app.openManualMove("note", note.id); }}>移至其他工作區</MenuItem>
                <MenuItem icon={<Save size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.saveDraftAsCopy(); }}>另存草稿副本</MenuItem>
                <MenuSeparator />
                <MenuItem tone="danger" icon={<Trash2 size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.deleteNote(); }}>刪除筆記</MenuItem>
              </>}
            </Menu>
          )}
        </div>
      </div>

      {app.conflictMessage && (
        <div className="conflict-bar" role="alert">
          <AlertTriangle size={15} strokeWidth={2} aria-hidden="true" />
          <span>{app.conflictMessage}</span>
          <div>
            <button type="button" onClick={app.reloadRemoteNote}>重新載入遠端</button>
            <button type="button" onClick={() => void app.saveDraftAsCopy()}>另存副本</button>
          </div>
        </div>
      )}

      {!note ? (
        <EmptyState
          icon={<FileCode2 />}
          title="從一頁開始"
          description={<>在左側選擇筆記、建立新頁，或匯入 Markdown ZIP。<br />AI 提案與反向連結都會在同一個工作區裡運作。</>}
          action={<Button variant="primary" icon={<PencilLine />} onClick={() => void app.createNote()}>建立筆記</Button>}
        />
      ) : (
        <>
          <div className={`editor-body mode-${app.editorMode}`}>
            {app.editorMode !== "preview" && (
              <textarea
                className="md-source"
                aria-label="Markdown 原始碼"
                value={app.draft}
                spellCheck={false}
                onChange={(event) => app.setDraft(event.target.value)}
              />
            )}
            {app.editorMode !== "edit" && (
              <div className="md-render">
                <MarkdownBody source={wikiMarkdown(app.draft)} onWikiLink={(target) => void app.openWikiTarget(target)} />
              </div>
            )}
          </div>

          <div className="editor-links">
            <details open={app.backlinks.length > 0 || tags.length > 0}>
              <summary>
                <Link2 size={14} strokeWidth={2} aria-hidden="true" />
                <b>連結與標籤</b>
                <small>{app.backlinks.length} 個反向連結 · {tags.length} 個標籤</small>
              </summary>
              <div className="links-body">
                {app.backlinks.length > 0 ? (
                  <div className="link-group">
                    <span className="link-head">其他頁面引用這裡</span>
                    {app.backlinks.map((backlink) => (
                      <button
                        key={backlink.id}
                        type="button"
                        className="link-row"
                        onClick={() => {
                          const target = app.notes.find((item) => item.id === backlink.id);
                          if (target) void app.selectNote(target);
                        }}
                      >
                        <b>{backlink.title}</b>
                        <small>{backlink.path}</small>
                      </button>
                    ))}
                  </div>
                ) : <span className="link-none">還沒有其他頁面連結到這裡。</span>}
                {tags.length > 0 && (
                  <div className="link-group">
                    <span className="link-head">本頁標籤</span>
                    <div className="tag-row">
                      {tags.map((tag) => (
                        <button key={tag} type="button" className="tag-chip" onClick={() => app.setQuery(tag)}>#{tag}</button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </details>
          </div>

          <div className="editor-foot">
            <span className="foot-meta">
              <b>{words.toLocaleString("zh-TW")}</b> 字 · <b>{app.draft.length.toLocaleString("zh-TW")}</b> 字元 ·
              V{note.version} · 更新 {relativeTime(note.updated_at) || "剛剛"}
            </span>
            <span className="foot-meta">
              <Badge tone={note.embedding_status === "ready" ? "success" : note.embedding_status === "pending" ? "warning" : "danger"} dot>
                {note.embedding_status === "ready" ? "已索引" : note.embedding_status === "pending" ? "索引重建中" : "索引失敗"}
              </Badge>
            </span>
            <label className="proposal-web-toggle" title={!app.bootstrap?.settings.credentials.tavily.configured ? "需先設定 Tavily Key" : "只影響下一次手動提案，不會改動對話設定"}>
              <input type="checkbox" checked={app.proposalWebEnabled} disabled={!app.bootstrap?.settings.credentials.tavily.configured}
                onChange={(event) => app.setProposalWebEnabled(event.target.checked)} />
              <Globe size={12} aria-hidden="true" />提案搜尋網路
            </label>
            <Button
              size="sm"
              variant="accent"
              icon={app.proposalBusy ? undefined : <Wand2 />}
              loading={app.proposalBusy}
              disabled={app.dirty || app.saveState !== "saved" || !app.openrouterReady}
              title={!app.openrouterReady ? "請先在 AI 設定完成 OpenRouter 憑證" : app.dirty ? "請先儲存筆記" : undefined}
              onClick={() => void app.requestNoteProposal()}
            >
              {app.proposalBusy ? "提案產生中" : !app.openrouterReady ? "需設定 OpenRouter" : <><Sparkles size={13} strokeWidth={2.1} aria-hidden="true" />AI 修改提案</>}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
