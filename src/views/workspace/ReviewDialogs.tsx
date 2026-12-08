import { AlertTriangle, Bot, Check, Diff, FileArchive, Minus, Plus } from "lucide-react";
import { useState } from "react";
import { Badge, Button } from "../../ui/primitives";
import { Dialog } from "../../ui/overlay";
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
        <Button variant="primary" icon={<Check />} onClick={() => void app.applyNoteProposal()}>套用並建立新版本</Button>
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
  const fresh = app.importPreview.length - conflicts.length;

  return (
    <Dialog
      size="lg"
      eyebrow="匯入預覽"
      title={app.importName}
      description={`${app.importPreview.length} 個 Markdown 檔案準備匯入「${app.selectedWorkspace?.name ?? "工作區"}」。`}
      onClose={() => app.setImportPreview(null)}
      footer={<>
        <Button variant="ghost" onClick={() => app.setImportPreview(null)}>取消</Button>
        <Button variant="secondary" icon={<Bot size={14} strokeWidth={2} aria-hidden="true" />} loading={app.importBusy}
          onClick={() => void app.createAgentImportHandoff()}>交給 Agent 處理</Button>
        {conflicts.length > 0 && (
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
        {app.importSkipped > 0 && <Badge tone="warning">{app.importSkipped} 個非 Markdown 檔被略過</Badge>}
      </div>
      <p className="review-note">Worker 會將 Markdown 暫存最多 5 分鐘；Agent 只會看到檔名與衝突摘要，不會收到正文。短效交接最多 900 KB，超限請使用一般匯入。</p>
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
      <div className="import-files">
        <span className="link-head">檔案清單</span>
        <ul>
          {app.importPreview.slice(0, 60).map((item) => (
            <li key={item.path} className={item.conflict ? "is-conflict" : ""}>
              <b>{item.path}</b>
              <small>{item.conflict ? "衝突" : "新檔"}</small>
            </li>
          ))}
        </ul>
        {app.importPreview.length > 60 && <small>還有其他 {app.importPreview.length - 60} 個檔案。</small>}
      </div>
    </Dialog>
  );
}
