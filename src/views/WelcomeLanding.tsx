import { Download, NotebookPen, Sparkles, Upload } from "lucide-react";
import type { ReactNode } from "react";
import { LogoMark } from "../ui/Logo";

const FEATURES = [
  { icon: NotebookPen, title: "Markdown 正本", body: "筆記以純 Markdown 儲存，路徑即資料夾，Wiki 連結與反向連結自動建立。" },
  { icon: Sparkles, title: "有脈絡的 AI 對話", body: "寫下、檢索、生成、再寫回：提案先給你看差異，確認後才進入筆記，迴路不斷往前。" },
  { icon: Download, title: "資料帶得走", body: "一鍵匯出筆記 ZIP 與聊天 JSON，不把你困在任何單一服務裡。" }
];

export function WelcomeLanding({ action, workspaceSection }: { action: ReactNode; workspaceSection?: ReactNode }) {
  return (
    <main className="welcome">
      <div className="welcome-glow" aria-hidden="true" />
      <section className="welcome-hero">
        <div className="welcome-copy">
          <span className="welcome-badge"><LogoMark size={18} /><span>Impeller Pages · 私人工作區</span></span>
          <h1>
            讓想法<br />
            <span className="welcome-line"><span className="welcome-em">持續轉動</span>。</span>
          </h1>
          <p>
            以 Markdown 保存專案知識，讓筆記與 AI 對話在同一個迴路裡推進。
            {import.meta.env.MODE === "native" ? "資料保存在本機，離線也能編輯與搜尋筆記。" : "內容私有、跨裝置同步，附件與語意搜尋留給你之後再決定。"}
          </p>
          {action}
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

      {workspaceSection}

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
        <span>{import.meta.env.MODE === "native" ? "本機工作區 · SQLite" : "Cloudflare Workers · D1 · OpenRouter"}</span>
        <span>Markdown first</span>
      </footer>
    </main>
  );
}
