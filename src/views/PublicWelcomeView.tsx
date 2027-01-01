import { ArrowRight } from "lucide-react";
import { LogoMark } from "../ui/Logo";
import { WelcomeLanding } from "./WelcomeLanding";

const PRIVATE_APP_URL = "https://impeller-ai.tinkerpump.workers.dev/";

export function PublicWelcomeView() {
  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Impeller Pages 首頁">
          <LogoMark size={28} />
          <span className="brand-name">Impeller Pages</span>
        </a>
        <div className="topbar-actions">
          <a className="btn btn-secondary btn-sm" href={PRIVATE_APP_URL}>登入私人工作區</a>
        </div>
      </header>

      <WelcomeLanding
        action={
          <>
            <a className="btn btn-primary btn-lg welcome-public-login" href={PRIVATE_APP_URL}>
              <span className="btn-label">進入私人工作區</span>
              <span className="btn-trailing"><ArrowRight size={16} strokeWidth={2.2} aria-hidden="true" /></span>
            </a>
            <small className="welcome-hint">登入後即可新增筆記、匯入 Logseq 輸出的 Markdown ZIP。</small>
          </>
        }
      />
    </div>
  );
}
