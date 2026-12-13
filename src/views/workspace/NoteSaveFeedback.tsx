import { AlertTriangle } from "lucide-react";
import type { AppController } from "../../lib/useApp";

const linkReasons = { invalid: "連結無效", missing: "找不到目標", ambiguous: "對應多篇筆記", redirected: "改指其他筆記" };
const nameReasons = { self_title: "與本篇標題相同", other_title: "與其他筆記標題相同", other_alias: "與其他筆記別名相同" };

export function NoteSaveFeedback({ app }: { app: AppController }) {
  const impact = app.wikiImpact;
  const problem = impact?.status === "blocked" ? impact.error : null;
  const links = problem?.affectedLinks ?? [];
  const names = problem?.nameConflicts ?? [];

  return <>
    {app.conflictMessage && (
      <div className="conflict-bar" role="alert">
        <AlertTriangle size={15} strokeWidth={2} aria-hidden="true" />
        <span>{app.conflictMessage}</span>
        <div>
          <button type="button" onClick={() => void app.reloadRemoteNote()}>重新載入遠端</button>
          <button type="button" onClick={() => void app.saveDraftAsCopy()}>另存副本</button>
        </div>
      </div>
    )}
    {impact?.status === "checking" && <p className="note-link-warning alias-hint" role="status">正在檢查名稱與連結影響…</p>}
    {impact?.status === "clear" && <p className="note-link-warning alias-hint" role="status">目前未發現名稱衝突或受影響的連結。</p>}
    {problem && !app.conflictMessage && (
      <div className="note-link-warning alias-impact" role="alert">
        <strong>{problem.message}</strong>
        {names.length > 0 && <ul aria-label="名稱衝突">
          {names.map(({ alias, path, reason }) => (
            <li key={JSON.stringify([alias, path, reason])}><code>{alias}</code>：{nameReasons[reason]}（<code>{path}</code>）</li>
          ))}
        </ul>}
        {links.length > 0 && <ul aria-label="受影響的連結">
          {links.map(({ id, path, target, status }) => (
            <li key={JSON.stringify([id, target])}><code>{path}</code>：<code>[[{target}]]</code>（{status ? linkReasons[status] : "解析結果會改變"}）</li>
          ))}
        </ul>}
        {problem.hasMore && <p>另有其他項目未列出。</p>}
        {names.length > 0 && <p>請換一個不與上述筆記標題或別名重複的名稱，再重新檢查。</p>}
        {links.length > 0 && <p>請保留舊別名，或在另一個分頁將受影響的連結改為明確路徑後再試。本頁草稿會保留。</p>}
      </div>
    )}
    {app.saveError && !problem && !app.conflictMessage && <p className="note-link-warning alias-error" role="alert">{app.saveError}</p>}
  </>;
}
