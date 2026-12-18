import { ArrowRight, Download, FolderPlus, NotebookPen, Sparkles, Upload } from "lucide-react";
import { useState } from "react";
import type { FormEvent } from "react";
import { Button } from "../ui/primitives";
import { LogoMark } from "../ui/Logo";
import type { AppController } from "../lib/useApp";

const FEATURES = [
  { icon: NotebookPen, title: "Markdown 正本", body: "筆記以純 Markdown 存在 D1，路徑即資料夾，Wiki 連結與反向連結自動建立。" },
  { icon: Sparkles, title: "有脈絡的 AI 對話", body: "寫下、檢索、生成、再寫回：提案先給你看差異，確認後才進入筆記，迴路不斷往前。" },
  { icon: Download, title: "資料帶得走", body: "一鍵匯出筆記 ZIP 與聊天 JSON，不把你困在任何單一服務裡。" }
];

export function WelcomeView({ app }: { app: AppController }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    await app.createWorkspaceWithName(name);
    setBusy(false);
  };

  return (
    <main className="welcome">
      <div className="welcome-glow" aria-hidden="true" />
      <section className="welcome-hero">
        <div className="welcome-copy">
          <span className="welcome-badge"><LogoMark size={18} /><span>Impeller AI · 私人工作區</span></span>
          <h1>
            讓想法<br />
            <span className="welcome-line"><span className="welcome-em">持續轉動</span>。</span>
          </h1>
          <p>
            以 Markdown 保存專案知識，讓筆記與 AI 對話在同一個迴路裡推進。
            內容私有、跨裝置同步，附件與語意搜尋留給你之後再決定。
          </p>

          <form className="welcome-form" onSubmit={(event) => void submit(event)}>
            <input
              value={name}
              maxLength={80}
              placeholder={app.bootstrap?.workspaces.length ? "建立另一個工作區" : "為第一個工作區取個名字"}
              aria-label="工作區名稱"
              onChange={(event) => setName(event.target.value)}
            />
            <Button type="submit" variant="primary" size="lg" loading={busy} disabled={!name.trim()} trailing={<ArrowRight size={16} strokeWidth={2.2} aria-hidden="true" />}>
              {app.bootstrap?.workspaces.length ? "建立工作區" : "開始"}
            </Button>
          </form>
          <small className="welcome-hint">建立後即可新增筆記、匯入 Logseq 輸出的 Markdown ZIP。</small>
        </div>

        <div className="welcome-preview" aria-hidden="true">
          <div className="preview-window">
            <div className="preview-bar"><i /><i /><i /><span>產品研究 / 想法.md</span></div>
            <div className="preview-body">
              <div className="preview-doc">
                <b>為什麼要自己管筆記</b>
                <p>筆記是長期資產，不應被綁在任何一個 App 裡。</p>
                <ul>
                  <li><span />Markdown 純文字，可 diff、可匯出</li>
                  <li><span />[[Wiki 連結]] 自動形成反向連結</li>
                  <li><span />AI 只在你選擇的對話中引用</li>
                </ul>
              </div>
              <div className="preview-chat">
                <div className="bubble user">幫我把這頁整理成三段重點</div>
                <div className="bubble assistant">
                  <span className="cite">N1</span> 已依筆記內容摘要，未寫回檔案。
                  <div className="cite-row"><span>N1 · 想法.md</span><span>W2 · 外部參考</span></div>
                </div>
              </div>
            </div>
          </div>
          <div className="preview-chip"><Upload size={13} strokeWidth={2} aria-hidden="true" />ZIP 匯入</div>
        </div>
      </section>

      {!!app.bootstrap?.workspaces.length && <section className="home-workspaces" aria-labelledby="home-workspaces-title">
        <div className="home-workspaces-head">
          <div><span>你的工作區</span><h2 id="home-workspaces-title">選擇一個空間，繼續整理。</h2></div>
          <button type="button" className="home-create-workspace" onClick={() => void app.createWorkspace()}>
            <FolderPlus size={16} aria-hidden="true" />建立工作區
          </button>
        </div>
        <div className="home-workspace-grid">
          {app.bootstrap.workspaces.map((workspace) => <a key={workspace.id} className="home-workspace-card"
            href={`/w/${encodeURIComponent(workspace.id)}`} onClick={(event) => {
              if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              void app.switchWorkspace(workspace.id);
            }}>
            <span className="home-workspace-mark"><NotebookPen size={18} strokeWidth={1.8} aria-hidden="true" /></span>
            <strong>{workspace.name}</strong>
            {workspace.description && <span className="home-workspace-description">{workspace.description}</span>}
            <span className="home-workspace-count"><b>{workspace.note_count ?? 0}</b> 篇筆記 <ArrowRight size={15} aria-hidden="true" /></span>
          </a>)}
        </div>
      </section>}

      <section className="welcome-features">
        {FEATURES.map((feature) => (
          <article className="feature-card" key={feature.title}>
            <span className="feature-icon"><feature.icon size={17} strokeWidth={1.9} aria-hidden="true" /></span>
            <b>{feature.title}</b>
            <p>{feature.body}</p>
          </article>
        ))}
      </section>

      <footer className="welcome-footer">
        <span>Cloudflare Workers · D1 · OpenRouter</span>
        <span>Markdown first</span>
      </footer>
    </main>
  );
}
