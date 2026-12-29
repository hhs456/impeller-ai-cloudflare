import { bindAppActions } from "../lib/native-app-actions";
import { useLayoutEffect, useState } from "react";
import { ManualSync } from "./ManualSync";
import type { useBackupRestore } from "../lib/useBackupRestore";
import { ArrowUpFromLine, ArrowDownToLine, Archive, FileSearch, CloudOff, FolderPlus, LogIn, Moon, RefreshCw, Search, Settings, Sun } from "lucide-react";
import { Badge, IconButton, Kbd } from "../ui/primitives";
import { LogoMark } from "../ui/Logo";
import { Menu, MenuItem, MenuLabel, MenuSeparator, Select } from "../ui/overlay";
import { restartAccessSession } from "../lib/api";
import { initialsOf, modKeyLabel } from "../lib/utils";
import type { AppController } from "../lib/useApp";

export function Topbar({ app, backup }: { app: AppController; backup: ReturnType<typeof useBackupRestore> }) {
  const [syncMode, setSyncMode] = useState<"upload" | "download" | null>(() =>
    sessionStorage.getItem("impeller.sync.summary") ? (sessionStorage.getItem("impeller.sync.retry") ? "upload" : "download") : null);
  const isNative = import.meta.env.MODE === "native";
  useLayoutEffect(() => {
    if (!isNative) return;
    return bindAppActions({
      theme: app.theme, toggleTheme: app.toggleTheme,
      settings: tab => {
        if (syncMode) throw new Error("請先關閉手動同步視窗。");
        if (!app.settingsOpen) app.setCredentialKeys({ openrouter: "", tavily: "" });
        app.setSettingsTab(tab);
        app.setSettingsOpen(true);
      },
      sync: mode => {
        if (syncMode || app.settingsOpen) throw new Error("請先關閉目前的同步或設定視窗。");
        setSyncMode(mode);
      }
    });
  }, [app, isNative, syncMode]);
  const workspaces = app.bootstrap?.workspaces ?? [];
  const options = workspaces.map((workspace) => ({
    value: workspace.id,
    label: workspace.name,
    description: workspace.description || undefined,
    detail: <span className="select-count">{workspace.note_count ?? 0}</span>
  }));

  return (
    <header className="topbar">
      <a className="brand" href="/" aria-label="Impeller AI 首頁" onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void app.switchWorkspace("");
      }}>
        <LogoMark size={28} />
        <span className="brand-name">Impeller AI</span>
      </a>

      <div className="topbar-space">
        <Select
          value={app.workspaceId}
          options={options}
          onChange={(next) => void app.switchWorkspace(next)}
          ariaLabel="切換工作區"
          placeholder="選擇工作區"
          size="sm"
          panelWidth={280}
          emptyText="尚未建立工作區"
        />
        <IconButton label="建立工作區" icon={<FolderPlus />} size="sm" variant="secondary" onClick={() => void app.createWorkspace()} />
      </div>

      <div className="topbar-actions">
        <button
          type="button"
          className="search-trigger"
          onClick={() => app.setPaletteOpen(true)}
          disabled={!app.workspaceId}
          title={app.workspaceId ? "搜尋筆記與動作" : "先建立工作區"}
        >
          <Search size={15} strokeWidth={2} aria-hidden="true" />
          <span className="search-label">搜尋</span>
          <span className="kbd-set"><Kbd>{modKeyLabel}</Kbd><Kbd>K</Kbd></span>
        </button>

        <IconButton
          label={app.theme === "dark" ? "切換為淺色主題" : "切換為深色主題"}
          icon={app.theme === "dark" ? <Sun /> : <Moon />}
          variant="secondary"
          onClick={app.toggleTheme}
        />

        <IconButton
          label="設定"
          icon={<Settings />}
          variant="secondary"
          onClick={() => {
            app.setCredentialKeys({ openrouter: "", tavily: "" });
            app.setSettingsTab("providers");
            app.setSettingsOpen(true);
          }}
        />

        <Badge tone={app.online ? "success" : "warning"} dot className="conn-pill">
          {app.online ? "已連線" : <><CloudOff size={12} strokeWidth={2.2} aria-hidden="true" />離線</>}
        </Badge>

        <Menu
          ariaLabel="帳戶與工作區操作"
          icon={<span className="avatar">{initialsOf(app.bootstrap?.identity.email ?? "U")}</span>}
          width={236}
        >
          {(close) => <>
            <MenuLabel>{isNative ? "本機資料集" : "已登入"}</MenuLabel>
            <span className="menu-email">{app.bootstrap?.identity.email}</span>
            <MenuSeparator />
            {isNative && <>
              <MenuItem icon={<ArrowUpFromLine size={15} />} disabled={backup.busy}
                onClick={() => { close(); setSyncMode("upload"); }}>手動上傳</MenuItem>
              <MenuItem icon={<ArrowDownToLine size={15} />} disabled={backup.busy}
                onClick={() => { close(); setSyncMode("download"); }}>手動下載</MenuItem>
              <MenuItem icon={<Settings size={15} />} disabled={backup.busy}
                onClick={() => { close(); app.setSettingsTab("sync"); app.setSettingsOpen(true); }}>同步設定</MenuItem>
            </>}
            {isNative && <MenuItem
              icon={<Archive size={15} strokeWidth={1.9} aria-hidden="true" />}
              disabled={backup.busy}
              onClick={() => { close(); void backup.exportBackup(); }}
            >
              {backup.busy ? "備份處理中…" : "備份全部資料"}
            </MenuItem>}
            {isNative && <MenuItem
              icon={<FileSearch size={15} strokeWidth={1.9} aria-hidden="true" />}
              disabled={backup.busy}
              onClick={() => { close(); void backup.previewBackup(); }}
            >
              預覽備份檔
            </MenuItem>}
            {!isNative && <MenuItem
              icon={<LogIn size={15} strokeWidth={1.9} aria-hidden="true" />}
              onClick={() => { close(); restartAccessSession(); }}
            >
              重新登入 Cloudflare Access
            </MenuItem>}
            <MenuItem
              icon={<RefreshCw size={15} strokeWidth={1.9} aria-hidden="true" />}
              onClick={() => { close(); void app.refreshWorkspace(); }}
            >
              {isNative ? "重新載入本機資料" : "同步最新資料"}
            </MenuItem>
            <MenuItem
              icon={<Settings size={15} strokeWidth={1.9} aria-hidden="true" />}
              onClick={() => {
                close();
                app.setCredentialKeys({ openrouter: "", tavily: "" });
                app.setSettingsTab("providers");
                app.setSettingsOpen(true);
              }}
            >
              設定
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              icon={app.theme === "dark" ? <Sun size={15} strokeWidth={1.9} aria-hidden="true" /> : <Moon size={15} strokeWidth={1.9} aria-hidden="true" />}
              onClick={() => { close(); app.toggleTheme(); }}
            >
              {app.theme === "dark" ? "切換為淺色主題" : "切換為深色主題"}
            </MenuItem>
          </>}
        </Menu>
      </div>
      {syncMode && <ManualSync app={app} upload={syncMode === "upload"} close={() => setSyncMode(null)} />}
    </header>
  );
}
