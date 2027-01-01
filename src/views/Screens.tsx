import { LockKeyhole } from "lucide-react";
import { Button, Skeleton } from "../ui/primitives";
import { LogoMark } from "../ui/Logo";
import { restartAccessSession } from "../lib/api";

export function LoadingScreen() {
  return (
    <div className="loading-screen" role="status" aria-live="polite">
      <span className="sr-only">正在載入工作區</span>
      <header className="topbar is-skeleton">
        <span className="brand"><LogoMark size={28} /></span>
        <Skeleton width={168} height={30} />
        <span className="topbar-actions">
          <Skeleton width={132} height={30} />
          <Skeleton width={34} height={34} />
          <Skeleton width={34} height={34} />
        </span>
      </header>
      <div className="loading-grid">
        <div className="loading-col">
          {[68, 44, 60, 52, 64, 40].map((width, index) => <Skeleton key={index} width={`${width}%`} height={13} />)}
        </div>
        <div className="loading-col is-wide">
          <Skeleton width="34%" height={16} />
          <Skeleton width="92%" height={11} />
          <Skeleton width="88%" height={11} />
          <Skeleton width="90%" height={11} />
          <Skeleton width="62%" height={11} />
          <Skeleton width="86%" height={11} />
        </div>
        <div className="loading-col">
          <Skeleton width="54%" height={14} />
          <Skeleton width="80%" height={11} />
          <Skeleton width="72%" height={11} />
        </div>
      </div>
    </div>
  );
}

export function AuthScreen({ message }: { message?: string }) {
  return (
    <main className="center-screen">
      <div className="auth-card">
        <span className="auth-icon"><LockKeyhole size={22} strokeWidth={1.8} aria-hidden="true" /></span>
        <h1>無法確認 Cloudflare Access 工作階段</h1>
        <p>{message ?? "此瀏覽器可能需要重新驗證。按下方按鈕可手動前往 Access 登入；完成驗證後會返回目前頁面。"}</p>
        <Button variant="primary" size="lg" onClick={restartAccessSession}>重新登入 Cloudflare Access</Button>
        <small className="auth-foot">Impeller Pages · Private workspace · Single identity per mailbox</small>
      </div>
    </main>
  );
}
