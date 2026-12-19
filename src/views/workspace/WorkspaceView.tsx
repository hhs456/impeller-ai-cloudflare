import { FileText, FolderTree, MessageSquare } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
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
  const [viewportRevision, setViewportRevision] = useState(0);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const restoredScrollKeys = useRef(new Set<string>());
  const restoredWorkspaceId = useRef(app.workspaceId);
  const previousChatConversation = useRef(app.conversationId);
  const previousView = useRef({ query: app.query, tagSearch: app.tagSearch, tagTab: app.tagTab, editorMode: app.editorMode });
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

  useEffect(() => {
    const onResize = () => setViewportRevision((current) => current + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useLayoutEffect(() => {
    if (previousChatConversation.current !== app.conversationId) {
      if (previousChatConversation.current) restoredScrollKeys.current.delete(`chat:${previousChatConversation.current}`);
      if (app.conversationId) restoredScrollKeys.current.delete(`chat:${app.conversationId}`);
      previousChatConversation.current = app.conversationId;
    }
    if (restoredWorkspaceId.current !== app.workspaceId) {
      restoredWorkspaceId.current = app.workspaceId;
      restoredScrollKeys.current.clear();
    }
    const previous = previousView.current;
    if (previous.query !== app.query && !app.query) restoredScrollKeys.current.delete("files");
    if (previous.tagSearch !== app.tagSearch && !app.tagSearch) restoredScrollKeys.current.delete("tags");
    if (previous.tagTab !== app.tagTab) {
      restoredScrollKeys.current.delete("files");
      restoredScrollKeys.current.delete("tags");
      if (note) {
        restoredScrollKeys.current.delete(`editor-source:${note.id}`);
        restoredScrollKeys.current.delete(`editor-preview:${note.id}`);
      }
    }
    if (previous.editorMode !== app.editorMode && note) {
      restoredScrollKeys.current.delete(`editor-source:${note.id}`);
      restoredScrollKeys.current.delete(`editor-preview:${note.id}`);
    }
    previousView.current = { query: app.query, tagSearch: app.tagSearch, tagTab: app.tagTab, editorMode: app.editorMode };
    const saved = app.workspaceViewState;
    const root = workspaceRef.current;
    if (!saved || saved.workspaceId !== app.workspaceId || !root) return;
    const targets = [
      ...(!app.query && app.noteSyncedAt > 0 ? [{ selector: '[data-view-scroll="files"]', key: "files" }] : []),
      ...(!app.tagSearch && app.tagIndexStatus.status !== "pending" ? [{ selector: '[data-view-scroll="tags"]', key: "tags" }] : []),
      ...(note ? [
        { selector: '[data-view-scroll="editor-source"]', key: `editor-source:${note.id}` },
        { selector: '[data-view-scroll="editor-preview"]', key: `editor-preview:${note.id}` }
      ] : []),
      ...(app.conversationId ? [{ selector: '[data-view-scroll="chat"]', key: `chat:${app.conversationId}` }] : [])
    ];
    for (const target of targets) {
      const position = saved.scroll[target.key];
      if (!position || restoredScrollKeys.current.has(target.key)) continue;
      const node = root.querySelector<HTMLElement>(target.selector);
      if (!node || !node.clientHeight) continue;
      if (target.key.startsWith("chat:") && app.messagesReadyConversationId !== app.conversationId) continue;
       if (position.bottom) node.scrollTop = Math.max(0, node.scrollHeight - node.clientHeight);
       else if (position.anchorId && target.key.startsWith("chat:")) {
         const anchor = [...node.querySelectorAll<HTMLElement>("[data-message-id]")]
           .find((message) => message.dataset.messageId === position.anchorId);
         if (anchor) node.scrollTop += anchor.getBoundingClientRect().top - node.getBoundingClientRect().top - (position.anchorOffset ?? 0);
         else node.scrollTop = Math.min(position.top, Math.max(0, node.scrollHeight - node.clientHeight));
       } else node.scrollTop = Math.min(position.top, Math.max(0, node.scrollHeight - node.clientHeight));
      restoredScrollKeys.current.add(target.key);
    }
  }, [app.conversationId, app.editorMode, app.messagesReadyConversationId, app.mobilePanel, app.noteSyncedAt, app.query,
    app.tagIndexStatus.status, app.tagSearch, app.tagTab, viewportRevision,
    app.workspaceId, app.workspaceViewState, note?.id]);

  useEffect(() => {
    const root = workspaceRef.current;
    if (!root || !app.workspaceId) return;
    const nodes: Array<{ node: HTMLElement; key: string }> = [];
    const add = (selector: string, key: string) => {
      const node = root.querySelector<HTMLElement>(selector);
      if (node) nodes.push({ node, key });
    };
    if (!app.query && app.noteSyncedAt > 0) add('[data-view-scroll="files"]', "files");
    if (!app.tagSearch && app.tagIndexStatus.status !== "pending") add('[data-view-scroll="tags"]', "tags");
    if (note) {
      add('[data-view-scroll="editor-source"]', `editor-source:${note.id}`);
      add('[data-view-scroll="editor-preview"]', `editor-preview:${note.id}`);
    }
    if (app.conversationId) add('[data-view-scroll="chat"]', `chat:${app.conversationId}`);
    const timers = new Map<HTMLElement, number>();
    const listeners = nodes.map(({ node, key }) => {
      const onScroll = () => {
        const prior = timers.get(node);
        if (prior) window.clearTimeout(prior);
        const position: { top: number; bottom?: boolean; anchorId?: string; anchorOffset?: number } = { top: Math.max(0, node.scrollTop) };
        if (key.startsWith("chat:")) {
          const bottom = node.scrollHeight - node.clientHeight - node.scrollTop <= 1;
          const viewportTop = node.getBoundingClientRect().top;
          const firstVisible = [...node.querySelectorAll<HTMLElement>("[data-message-id]")]
            .find((message) => message.getBoundingClientRect().bottom > viewportTop);
          Object.assign(position, { bottom,
            ...(firstVisible ? { anchorId: firstVisible.dataset.messageId,
              anchorOffset: firstVisible.getBoundingClientRect().top - viewportTop } : {}) });
        }
        app.stageWorkspaceView({ scroll: { [key]: position } });
        timers.set(node, window.setTimeout(() => {
          app.flushWorkspaceViewState();
          timers.delete(node);
        }, 160));
      };
      node.addEventListener("scroll", onScroll, { passive: true });
      return () => node.removeEventListener("scroll", onScroll);
    });
    const flushPending = () => app.flushWorkspaceViewState();
    window.addEventListener("pagehide", flushPending);
    return () => {
      for (const remove of listeners) remove();
      for (const timer of timers.values()) window.clearTimeout(timer);
      window.removeEventListener("pagehide", flushPending);
      app.flushWorkspaceViewState();
    };
  }, [app.conversationId, app.editorMode, app.flushWorkspaceViewState, app.mobilePanel, app.noteSyncedAt, app.query,
    app.tagIndexStatus.status, app.tagSearch,
    app.stageWorkspaceView, app.workspaceId, note?.id]);

  return (
    <div
      ref={workspaceRef}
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
