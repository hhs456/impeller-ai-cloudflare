import { CloudOff } from "lucide-react";
import { Suspense, lazy } from "react";
import { ToastProvider } from "./ui/toast";
import { DialogHost } from "./ui/overlay";
import { useDialogs } from "./lib/useDialogs";
import { restoreDraftBlockers } from "./lib/restore-drafts";
import { useBackupRestore } from "./lib/useBackupRestore";
import { useApp } from "./lib/useApp";
import { AuthScreen, LoadingScreen } from "./views/Screens";
import { SearchPalette } from "./views/SearchPalette";
import { BackupPreview } from "./views/BackupPreview";
import { Topbar } from "./views/Topbar";
import { WelcomeView } from "./views/WelcomeView";
import { WorkspaceView } from "./views/workspace/WorkspaceView";
import type { AppController } from "./lib/useApp";

import { ProfileProvider } from "./views/Profile";
const SettingsView = lazy(() => import("./views/SettingsView").then((module) => ({ default: module.SettingsView })));

function SettingsFallback() {
  return (
    <div className="settings">
      <div className="settings-hero">
        <span className="skeleton" style={{ width: 132, height: 18 }} />
        <span className="skeleton" style={{ width: 260, height: 40, marginTop: 12 }} />
        <span className="skeleton" style={{ width: 420, height: 13, marginTop: 12 }} />
      </div>
      <div className="settings-body settings-stack">
        <span className="skeleton" style={{ height: 190 }} />
        <span className="skeleton" style={{ height: 190 }} />
      </div>
    </div>
  );
}

function OfflineBar({ app }: { app: AppController }) {
  if (app.online) return null;
  return (
    <div className="offline-bar" role="status">
      <CloudOff size={14} strokeWidth={2} aria-hidden="true" />
      <span>{import.meta.env.MODE === "native"
        ? "目前無網路連線。本機已儲存資料仍可讀寫；AI 與網路工具等需連線功能暫不可用。"
        : "目前無網路連線。這個工作區不提供離線讀取或編輯，恢復連線後請到右上角同步最新資料。"}</span>
    </div>
  );
}

function Shell() {
  const dialogs = useDialogs();
  const app = useApp(dialogs);
  const backup = useBackupRestore(dialogs.confirm, app, Boolean(dialogs.request));

  if (app.loading) return <LoadingScreen />;
  if (app.accessBlocked) return <AuthScreen />;

  const screen = app.settingsOpen
    ? <Suspense fallback={<SettingsFallback />}><SettingsView app={app} /></Suspense>
    : app.workspaceId
      ? <WorkspaceView app={app} />
      : <WelcomeView app={app} />;

  return (
    <div className="shell" inert={Boolean(backup.preview) || backup.frozen}>
      <ProfileProvider dataset={app.bootstrap?.identity.datasetId ?? ""}>
      <Topbar app={app} backup={backup} />
      {backup.preview && <BackupPreview restore={backup.restore} message={backup.restoreMessage}
        workPending={backup.workPending} frozen={backup.frozen} data={backup.preview} close={backup.closePreview}
        blockers={restoreDraftBlockers(app, app.bootstrap?.settings.preferences)} />}
      <OfflineBar app={app} />
      {screen}
      </ProfileProvider>
      <SearchPalette app={app} />
      <DialogHost request={dialogs.request} settle={dialogs.settle} />
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <Shell />
    </ToastProvider>
  );
}
