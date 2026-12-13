import { FileText, FolderTree, MessageSquare } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { ResizeHandle } from "../../ui/ResizeHandle";
import { AliasManager } from "./AliasManager";
import { ChatPanel } from "./ChatPanel";
import { EditorPanel } from "./EditorPanel";
import { FilesPanel } from "./FilesPanel";
import { TagEditorPanel } from "./TagEditorPanel";
import { ImportDialog, ManualMoveDialog, ProposalDialog } from "./ReviewDialogs";
import type { AppController } from "../../lib/useApp";
import type { MobilePanel } from "../../lib/types";

const TABS: Array<{ value: MobilePanel; label: string; icon: typeof FileText }> = [
  { value: "files", label: "檔案", icon: FolderTree },
  { value: "edit", label: "編輯", icon: FileText },
  { value: "chat", label: "對話", icon: MessageSquare }
];

export function WorkspaceView({ app }: { app: AppController }) {
  const [aliasNoteId, setAliasNoteId] = useState<string>();
  const manageButton = useRef<HTMLButtonElement>(null);
  const restoreAliasFocus = useRef(false);
  const note = app.selectedNote;
  const showAliases = Boolean(note && aliasNoteId === note.id);
  useLayoutEffect(() => {
    if (aliasNoteId && !showAliases) setAliasNoteId(undefined);
    if (!showAliases && restoreAliasFocus.current) {
      restoreAliasFocus.current = false;
      manageButton.current?.focus();
    }
  }, [aliasNoteId, showAliases]);
  const active = (panel: MobilePanel) => (app.mobilePanel === panel ? "mobile-active" : "");

  return (
    <div
      className="workspace"
      style={{ "--sidebar": `${app.sidebarWidth}px`, "--chatpane": `${app.chatWidth}px` } as CSSProperties}
    >
      <div className={`workspace-col workspace-col-start ${active("files")}`}>
        <FilesPanel app={app} />
      </div>
      <ResizeHandle
        side="start"
        width={app.sidebarWidth}
        onResize={app.resizeSidebar}
        onReset={() => app.resizeSidebar(268)}
        ariaLabel="調整筆記面板寬度（方向鍵調整，Enter 重設）"
      />
      <div className={`workspace-col workspace-col-mid ${active("edit")}`}>
        {app.tagTab === "tags" ? <TagEditorPanel app={app} /> : showAliases && note
          ? <AliasManager key={note.id} app={app} note={note} onBack={() => {
            restoreAliasFocus.current = true;
            setAliasNoteId(undefined);
          }} />
          : <EditorPanel app={app} aliasManageRef={manageButton} onManageAliases={() => setAliasNoteId(note?.id)} />}
      </div>
      <ResizeHandle
        side="end"
        width={app.chatWidth}
        onResize={app.resizeChat}
        onReset={() => app.resizeChat(396)}
        ariaLabel="調整對話面板寬度（方向鍵調整，Enter 重設）"
      />
      <div className={`workspace-col workspace-col-end ${active("chat")}`}>
        <ChatPanel app={app} />
      </div>

      <nav className="mobile-nav" aria-label="工作區面板">
        {TABS.map((tab) => (
          <button
            key={tab.value}
            type="button"
            className={app.mobilePanel === tab.value ? "is-active" : ""}
            aria-current={app.mobilePanel === tab.value ? "page" : undefined}
            onClick={() => app.setMobilePanel(tab.value)}
          >
            <tab.icon size={17} strokeWidth={1.9} aria-hidden="true" />
            <span>{tab.label}</span>
          </button>
        ))}
      </nav>

      <ProposalDialog app={app} />
      <ImportDialog app={app} />
      <ManualMoveDialog app={app} />
    </div>
  );
}
