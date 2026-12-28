import { AlertTriangle, ArrowRight, Bot, Check, Diff, FileArchive, FolderInput, Link2, Minus, Plus, RefreshCw } from "lucide-react";
import { useState } from "react";
import { Badge, Button } from "../../ui/primitives";
import { Dialog, Select } from "../../ui/overlay";
import { diffPreview, diffStats, importConflicts } from "../../lib/utils";
import { proposalApplicationState } from "../../lib/chat-state";
import type { AppController } from "../../lib/useApp";

export function ProposalDialog({ app }: { app: AppController }) {
  const [onlyChanged, setOnlyChanged] = useState(false);
  const proposal = app.proposal;
  if (!proposal) return null;

  const lines = diffPreview(proposal.base, proposal.body);
  const stats = diffStats(proposal.base, proposal.body);
  const shown = onlyChanged ? lines.filter((line) => line.kind !== "same") : lines;
  const target = app.notes.find((note) => note.id === (proposal.noteId ?? app.selectedNote?.id));
  const applicationState = proposalApplicationState(target, proposal);
  const superseded = applicationState !== "current";
  const applied = applicationState === "applied";

  return (
    <Dialog
      size="xl"
      eyebrow="AI 提案"
      title={superseded ? (applied ? "此提案已套用" : "此提案已被其他編輯取代") : "確認差異後才寫入筆記"}
      description={proposal.instruction}
      onClose={() => app.setProposal(null)}
      footer={superseded ? <>
        <Button variant="ghost" onClick={() => app.setProposal(null)}>關閉</Button>
      </> : <>
        <Button variant="ghost" onClick={() => app.setProposal(null)}>放棄提案</Button>
        <Button variant="primary" icon={<Check />} loading={app.saveState === "saving"}
          onClick={() => void app.applyNoteProposal()}>套用並建立新版本</Button>
      </>}
    >
      <div className="review-bar">
        <Badge tone="success"><Plus size={12} strokeWidth={2.4} aria-hidden="true" />+{stats.added}</Badge>
        <Badge tone="danger"><Minus size={12} strokeWidth={2.4} aria-hidden="true" />−{stats.removed}</Badge>
        {superseded
          ? <Badge tone={applied ? "success" : "warning"}>目前 V{target!.version}{applied ? "· 已套用" : "· 已被取代"}</Badge>
          : <Badge tone="neutral">V{proposal.version} → V{proposal.version + 1}</Badge>}
        <label className="review-toggle">
          <input type="checkbox" checked={onlyChanged} onChange={(event) => setOnlyChanged(event.target.checked)} />
          <span>只顯示變動</span>
        </label>
      </div>
      {!superseded && (app.conflictMessage || app.saveError) && (
        <p className="review-note is-warning" role="alert">{app.conflictMessage || app.saveError}</p>
      )}
      {superseded && (
        <p className={`review-note ${applied ? "is-success" : "is-warning"}`}>
          {applied
            ? "這份提案已寫入筆記並建立新版本，內容已合併到目前筆記。如需再次調整，請重新產生提案。"
            : "筆記在此提案產生後已被其他編輯更新，直接套用會覆蓋新內容。請重新產生提案以比對目前版本。"}
        </p>
      )}
      {proposal.sources && proposal.sources.length > 0 && (
        <details className="proposal-references">
          <summary>此提案參照 {proposal.sources.length} 個筆記／網頁來源</summary>
          <div>{proposal.sources.map((source, index) => (
            <p key={`${source.type}-${index}`}>
              <b>{source.type === "note" ? "筆記" : "網頁"}：{source.title}</b>
              <small>{source.path ?? source.url}</small>
            </p>
          ))}</div>
        </details>
      )}
      {proposal.retrievalUnavailable && <p className="review-note is-warning">語意檢索目前不可用；此提案僅使用錨定筆記及仍可取得的結構化 metadata。</p>}
      {proposal.webSearchPerformed && !proposal.sources?.some((source) => source.type === "web")
        && <p className="review-note is-warning">已執行網路搜尋，但沒有找到可供提案引用的網頁來源。</p>}
      <pre className="diff-view"><code>
        {shown.map((line, index) => (
          <span className={`diff-line diff-${line.kind}`} key={`${index}-${line.kind}`}>
            <i aria-hidden="true">{line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "}</i>
            {line.text || " "}
          </span>
        ))}
        {shown.length === 0 && <span className="diff-line diff-same"><i aria-hidden="true"> </i>提案與目前內容相同。</span>}
      </code></pre>
    </Dialog>
  );
}

export function ImportDialog({ app }: { app: AppController }) {
  if (!app.importPreview) return null;

  const conflicts = importConflicts(app.importPreview);
  const tagConflicts = app.tagImportPreview.filter((item) => item.conflict);
  const fresh = app.importPreview.filter((item) => !item.conflict && !item.unchanged).length;
  const freshTags = app.tagImportPreview.filter((item) => !item.conflict && !item.unchanged
    && app.tagImportChoices[item.id] !== "skip").length;
  const skippedTags = app.tagImportPreview.filter((item) => app.tagImportChoices[item.id] === "skip").length;
  const remainingBlockers = (note: NonNullable<AppController["importPreview"]>[number]) => (note.blockedByTags ?? []).filter((name) => {
    const tag = app.tagImportPreview.find((item) => item.name === name);
    if (!tag) return true;
    const choice = app.tagImportChoices[tag.id] ?? (tag.conflict ? "skip" : "apply");
    if (tag.conflict === "content") return choice !== "replace";
    if (!tag.conflict) return choice === "skip";
    return true;
  });

  return (
    <Dialog
      size="lg"
      eyebrow="匯入預覽"
      title={app.importName}
      description={`${app.importPreview.length} 個筆記檔與 ${app.tagImportPreview.length} 個標籤頁準備匯入「${app.selectedWorkspace?.name ?? "工作區"}」。`}
      onClose={app.closeImportPreview}
      footer={<>
        <Button variant="ghost" onClick={app.closeImportPreview}>取消</Button>
        <Button variant="secondary" icon={<Bot size={14} strokeWidth={2} aria-hidden="true" />} loading={app.importBusy} disabled={app.tagImportPreview.length > 0}
          onClick={() => void app.createAgentImportHandoff()}>交給 Agent 處理</Button>
        {(conflicts.length > 0 || tagConflicts.length > 0) && (
          <Button variant="secondary" loading={app.importBusy} onClick={() => void app.runImport("skip")}>略過衝突並匯入</Button>
        )}
        <Button variant={conflicts.length > 0 ? "danger" : "primary"} icon={<FileArchive />} loading={app.importBusy} onClick={() => void app.runImport(conflicts.length > 0 ? "replace" : "skip")}>
          {conflicts.length > 0 ? "取代同名筆記" : "確認匯入"}
        </Button>
      </>}
    >
      <div className="review-bar">
        <Badge tone="success"><Diff size={12} strokeWidth={2.1} aria-hidden="true" />{fresh} 個新頁面</Badge>
        {conflicts.length > 0 && <Badge tone="danger"><AlertTriangle size={12} strokeWidth={2.1} aria-hidden="true" />{conflicts.length} 個路徑衝突</Badge>}
        {freshTags > 0 && <Badge tone="success">{freshTags} 個新標籤頁</Badge>}
        {tagConflicts.length > 0 && <Badge tone="warning">{tagConflicts.length} 個標籤衝突需確認</Badge>}
        {skippedTags > 0 && <Badge tone="warning">{skippedTags} 個標籤頁將略過</Badge>}
        {app.importSkipped > 0 && <Badge tone="warning">{app.importSkipped} 個非 Markdown 檔被略過</Badge>}
      </div>
      <p className="review-note">Worker 會將 Markdown 暫存最多 5 分鐘；Agent 只會看到筆記檔名與衝突摘要，不會收到正文。短效交接最多 900 KB，超限請使用一般匯入。</p>
      {app.tagImportPreview.length > 0 && <p className="review-note is-warning">含標籤定義的 ZIP 僅能由此手動流程匯入；標籤頁不會交給 Agent。</p>}
      {app.importSkipped > 0 && (
        <p className="review-note is-warning">
          附件（圖片、PDF 等非 .md 檔案）不會隨 ZIP 匯入。筆記中的附件連結會保留，但在本工作區可能無法顯示。
        </p>
      )}
      {conflicts.length > 0 && (
        <div className="conflict-table">
          <span className="link-head">同名路徑</span>
          <ul>{conflicts.slice(0, 40).map((item) => <li key={item.path}>{item.path}</li>)}</ul>
          {conflicts.length > 40 && <small>還有其他 {conflicts.length - 40} 個衝突路徑。</small>}
        </div>
      )}
      {app.tagImportPreview.length > 0 && (
        <div className="import-files tag-import-review">
          <span className="link-head">標籤頁（標籤定義只會手動匯入）</span>
          <ul>{app.tagImportPreview.map((item) => {
            const choice = app.tagImportChoices[item.id] ?? (item.conflict ? "skip" : "apply");
            const blocked = (app.importPreview ?? []).filter((note) => remainingBlockers(note).includes(item.name)).length;
            return <li key={item.id} className={item.conflict ? "is-conflict" : ""}>
              <div><b>{item.name}</b><small>{item.path}</small>
                {item.aliases.length > 0 && <small>別名：{item.aliases.join("、")}</small>}
                {blocked > 0 && <small className="is-warning">若略過此頁，ZIP 內 {blocked} 篇筆記將略過以避免標籤錯配。</small>}
              </div>
              {item.unchanged ? <small>無變更</small> : item.conflict === "content" ? <button type="button" className="tag-import-choice"
                disabled={app.importBusy} aria-pressed={choice === "replace"}
                onClick={() => app.setTagImportChoices((current) => ({ ...current, [item.id]: choice === "replace" ? "skip" : "replace" }))}>
                {choice === "replace" ? "更新已確認" : "內容不同，預設略過 · 點擊確認更新"}
              </button> : item.conflict ? <small>{item.conflict === "name" ? `名稱衝突：${item.conflictingNames.join("、")}` : "UUID 已刪除或合併；禁止復活"} · 略過</small> : <button type="button" className="tag-import-choice"
                disabled={app.importBusy} aria-pressed={choice === "skip"}
                onClick={() => app.setTagImportChoices((current) => ({ ...current, [item.id]: choice === "skip" ? "apply" : "skip" }))}>
                {choice === "skip" ? "略過此頁 · 點擊匯入" : "預設匯入 · 點擊略過"}
              </button>}
            </li>;
          })}</ul>
        </div>
      )}
      <div className="import-files">
        <span className="link-head">檔案清單</span>
        <ul>
          {app.importPreview.slice(0, 60).map((item) => (
            <li key={item.path} className={item.conflict ? "is-conflict" : ""}>
              <b>{item.path}</b>
              <small>{remainingBlockers(item).length ? `標籤衝突略過：${remainingBlockers(item).join("、")}` : item.conflict ? "衝突" : item.unchanged ? "無變更" : "新檔"}</small>
            </li>
          ))}
        </ul>
        {app.importPreview.length > 60 && <small>還有其他 {app.importPreview.length - 60} 個檔案。</small>}
      </div>
    </Dialog>
  );
}

export function ManualMoveDialog({ app }: { app: AppController }) {
  const move = app.manualMove;
  if (!move) return null;
  const preview = move.preview;
  const workspaceOptions = (app.bootstrap?.workspaces ?? [])
    .filter((workspace) => workspace.id !== move.sourceWorkspaceId)
    .map((workspace) => ({ value: workspace.id, label: workspace.name, description: workspace.description }));
  const itemName = preview?.note?.path
    ?? app.notes.find((note) => note.id === move.itemId)?.path
    ?? app.workspaceConversations.find((conversation) => conversation.id === move.itemId)?.title
    ?? move.itemId;
  const canMove = Boolean(preview && !move.loading && !move.busy && !preview.blocked.length && !preview.snapshot.conflicts.length);

  return (
    <Dialog
      size="lg"
      eyebrow="手動移至其他工作區"
      title={move.kind === "note" ? "移動筆記" : "移動對話"}
      description={`${itemName} · ${preview?.sourceWorkspace.name ?? app.selectedWorkspace?.name ?? "來源工作區"} → ${preview?.targetWorkspace.name ?? "選擇目標工作區"}`}
      onClose={app.closeManualMove}
      footer={<>
        <Button variant="ghost" onClick={app.closeManualMove}>取消</Button>
        {move.targetWorkspaceId && <Button variant="secondary" icon={<RefreshCw />} loading={move.loading || move.busy}
          onClick={() => void app.previewManualMove(move.targetWorkspaceId)}>重新檢查</Button>}
        <Button variant="primary" icon={<FolderInput />} loading={move.busy} disabled={!canMove}
          onClick={() => void app.executeManualMove()}>確認並移動</Button>
      </>}
    >
      <div className="manual-move-target">
        <span className="link-head">目標工作區</span>
        <Select
          value={move.targetWorkspaceId}
          options={workspaceOptions}
          onChange={(workspaceId) => void app.previewManualMove(workspaceId)}
          ariaLabel="選擇移動目標工作區"
          placeholder="選擇工作區…"
          searchable
          panelWidth={360}
          emptyText="沒有其他工作區"
        />
      </div>
      {move.loading && <p className="review-note">正在檢查工作區、連結與待處理操作…</p>}
      {move.error && <p className="review-note is-warning" role="alert">{move.error}</p>}
      {preview && (
        <>
          <div className="review-bar">
            <Badge tone="neutral"><FolderInput size={12} aria-hidden="true" />{move.kind === "note" ? "筆記" : "對話"}</Badge>
            {preview.note && <Badge tone="info">筆記版本 V{preview.note.version}</Badge>}
            {preview.conversation?.note_id && <Badge tone="neutral">固定對話會一併移動</Badge>}
            {preview.snapshot.conflicts.length > 0 && <Badge tone="danger"><AlertTriangle size={12} aria-hidden="true" />路徑衝突</Badge>}
            {preview.blocked.length > 0 && <Badge tone="warning">待處理操作</Badge>}
          </div>
          {preview.note && <p className="review-note">筆記路徑將維持 <code>{preview.note.path}</code>。移動後需重新建立語意索引；固定對話與其訊息、用量及其他關聯資料會保留。</p>}
          {preview.conversation && <p className="review-note">對話「{preview.conversation.title}」的 ID、訊息歷史、模型、檢索設定與用量記錄都會保留。</p>}
          {preview.snapshot.conflicts.length > 0 && (
            <div className="conflict-table" role="alert">
              <span className="link-head">目標工作區已有相同路徑，整筆移動會被拒絕</span>
              <ul>{preview.snapshot.conflicts.map((path) => <li key={path}>{path}</li>)}</ul>
            </div>
          )}
          {preview.snapshot.links.length > 0 ? (
            <div className="manual-move-links">
              <span className="link-head"><Link2 size={13} aria-hidden="true" />可能失效的筆記連結</span>
              <ul>{preview.snapshot.links.map((link, index) => (
                <li key={`${link.direction}-${link.target}-${index}`}>
                  <b>{link.direction === "outgoing" ? "移動筆記的出向連結" : `${link.path} 的反向連結`}</b>
                  <small>[[{link.target}]]</small>
                </li>
              ))}</ul>
              <p>移動不會改寫其他工作區的筆記內容；移動後請在相應工作區調整這些連結。</p>
            </div>
          ) : preview.note ? <p className="review-note is-success">未發現因這次移動而從已解析變為失效的筆記連結。</p> : null}
          {preview.blocked.length > 0 && (
            <div className="manual-move-blockers" role="alert">
              <span className="link-head"><AlertTriangle size={13} aria-hidden="true" />目前不能移動</span>
              <ul>{preview.blocked.map((reason) => <li key={reason}>{reason}</li>)}</ul>
              <p>待處理請求完成或核准狀態解除後，按「重新檢查」再預覽。</p>
            </div>
          )}
          {!preview.blocked.length && !preview.snapshot.conflicts.length && (
            <p className="review-note"><ArrowRight size={13} aria-hidden="true" />確認前會再次檢查筆記版本、路徑衝突、連結影響與 Agent 待處理狀態。</p>
          )}
        </>
      )}
    </Dialog>
  );
}
