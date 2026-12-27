import {
  ArrowDown, ArrowUp, BookText, Brain, Braces, Check, ChevronLeft, ChevronRight, Copy, FileArchive, FileText, Globe, Layers, MessageSquarePlus,
  FolderInput, MoreHorizontal, PencilLine, Quote, RefreshCw, RotateCcw, Square, Trash2, X
} from "lucide-react";
import { Attachments } from "./Attachments";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Badge, Button, EmptyState, IconButton, Kbd } from "../../ui/primitives";
import { Menu, MenuItem, MenuLabel, MenuSeparator, Select } from "../../ui/overlay";
import { MarkdownBody } from "../../ui/markdown";
import { shouldLoadReasoning, sliceReasoningSegment, sortToolEvents } from "../../lib/chat-state";
import { formatCount, formatMessageTime, modelShortName, parseSources } from "../../lib/utils";
import type { AppController } from "../../lib/useApp";
import type { Message, Source } from "../../lib/types";

export function ChatPanel({ app }: { app: AppController }) {
  const conversation = app.selectedConversation;
  const exportTargetGenerating = Boolean(conversation && app.chatLoading && (!app.chatRequestOwner
    || app.chatRequestOwner.conversationId === conversation.id
    || (conversation.note_id && !app.chatRequestOwner.conversationId && app.chatRequestOwner.noteId === conversation.note_id)));
  const exportDisabled = Boolean(conversation && (app.messagesReadyConversationId !== conversation.id || exportTargetGenerating
    || app.switchingVariant || app.exportingConversationIds.has(conversation.id)));
  const requestOwnsChat = app.chatLoading && app.chatRequestOwner?.workspaceId === app.workspaceId
    && (app.chatRequestOwner.conversationId
      ? app.chatRequestOwner.conversationId === conversation?.id
      : Boolean(app.chatRequestOwner.noteId && app.chatRequestOwner.noteId === app.selectedNote?.id));
  const showEmpty = !conversation && !app.selectedNote;
  const conversationLabel = (item: (typeof app.workspaceConversations)[number]) => item.note_id
    ? `${app.notes.find((note) => note.id === item.note_id)?.title ?? "筆記"} · ${item.subtitle || item.title}`
    : item.title;
  const conversationOptions = app.workspaceConversations.map((item) => ({
    value: item.id,
    label: conversationLabel(item)
  }));
  const totalInput = app.conversationUsage.reduce((sum, call) => sum + (call.input_tokens ?? 0), 0);
  const totalOutput = app.conversationUsage.reduce((sum, call) => sum + (call.output_tokens ?? 0), 0);
  const totalCached = app.conversationUsage.reduce((sum, call) => sum + (call.cached_tokens ?? 0), 0);
  const totalCost = app.conversationUsage.reduce((sum, call) => sum + (call.cost_usd ?? 0), 0);
  const costKnown = app.conversationUsage.some((call) => call.cost_usd !== null);
  const costEstimated = app.conversationUsage.some((call) => call.cost_source === "estimated");
  const appRef = useRef(app);
  appRef.current = app;
  const openNote = useCallback((note: AppController["notes"][number]) => { void appRef.current.selectNote(note); }, []);
  const openProposal = useCallback((message: Message) => appRef.current.openMessageProposal(message), []);
  const resolveConsent = useCallback((message: Message, decision: "approved" | "denied") => {
    const consent = message.pending_consent;
    if (!consent) return;
    const parent = appRef.current.messages.find((item) => item.id === consent.targetMessageId && item.role === "user");
    if (!parent) return;
    void appRef.current.sendMessage({ retry: parent.content,
      ...(consent.targetMessageId !== consent.requestId ? { replyToMessageId: consent.targetMessageId } : {}),
      approval: { token: consent.token, decision, requestId: consent.requestId,
        targetMessageId: consent.targetMessageId, conversationId: consent.conversationId,
        ...(consent.agentFileHandoffId ? { agentFileHandoffId: consent.agentFileHandoffId } : {}) } });
  }, []);
  const resolveActionApproval = useCallback((message: Message, decision: "approved" | "denied") => {
    const approval = message.pending_action_approval;
    if (!approval) return;
    const parent = appRef.current.messages.find((item) => item.id === approval.targetMessageId && item.role === "user");
    if (!parent) return;
    void appRef.current.sendMessage({ retry: parent.content,
      ...(approval.targetMessageId !== approval.requestId ? { replyToMessageId: approval.targetMessageId } : {}),
      actionApproval: { token: approval.token, decision, requestId: approval.requestId,
        targetMessageId: approval.targetMessageId, conversationId: approval.conversationId } });
  }, []);
  const regenerate = useCallback((message: Message) => {
    const current = appRef.current;
    const parent = message.role === "user" ? message : current.messages.find((item) => item.id === message.reply_to_message_id && item.role === "user");
    if (parent) void current.sendMessage({ retry: parent.content, replyToMessageId: parent.id });
  }, []);
  const editMessage = useCallback((message: Message) => { void appRef.current.editMessage(message); }, []);
  const rollbackMessage = useCallback((message: Message) => { void appRef.current.rollbackMessage(message); }, []);
  const selectVariant = useCallback((message: Message, index: number) => { void appRef.current.selectAnswerVariant(message, index); }, []);
  const loadReasoning = useCallback((messageId: string, pendingRequestId?: string) => {
    void appRef.current.loadMessageReasoning(messageId, pendingRequestId);
  }, []);

  const modelOptions = [
    ...(conversation && !app.modelCatalog.some((model) => model.id === conversation.model)
      ? [{ value: conversation.model, label: modelShortName(conversation.model), description: `${conversation.model}（不在目前目錄）` }]
      : []),
    ...app.modelCatalog.map((model) => ({ value: model.id, label: model.name, description: model.id }))
  ];

  return (
    <div className="panel chat-panel">
      <div className="panel-head">
        <div className="panel-title">
          <h2>{conversation?.note_id ? conversationLabel(conversation) : "對話"}</h2>
          <Badge tone="neutral">{app.workspaceConversations.length}</Badge>
          {conversationOptions.length > 0 && (
            <div className="chat-conversation-select chat-conversation-select-mobile">
              <Select
                value={conversation?.id ?? ""}
                options={conversationOptions}
                onChange={(next) => void app.selectConversation(next)}
                ariaLabel="選擇對話"
                placeholder={app.selectedNote ? `傳送後建立「${app.selectedNote.title}」對話` : "選擇對話"}
                searchable
                size="sm"
                panelWidth={288}
              />
            </div>
          )}
        </div>
        <div className="head-tools">
          <IconButton label="新對話" icon={<MessageSquarePlus />} size="sm" variant="secondary" onClick={() => void app.newConversation()} />
          {conversation && (
            <Menu ariaLabel="對話操作" icon={<MoreHorizontal size={16} strokeWidth={2} aria-hidden="true" />} width={248}>
              {(close) => <>
                {conversation.note_id
                  ? <MenuItem icon={<PencilLine size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.editConversationSubtitle(); }}>編輯筆記對話副標題</MenuItem>
                  : <MenuItem icon={<PencilLine size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.renameConversation(); }}>重新命名對話</MenuItem>}
                <MenuItem icon={<FileText size={15} strokeWidth={1.9} aria-hidden="true" />} disabled={exportDisabled}
                  onClick={() => { close(); void app.exportConversation(conversation.id, "markdown"); }}>匯出 Markdown</MenuItem>
                <MenuItem icon={<Braces size={15} strokeWidth={1.9} aria-hidden="true" />} disabled={exportDisabled}
                  onClick={() => { close(); void app.exportConversation(conversation.id, "json"); }}>匯出 JSON（原始資料）</MenuItem>
                <MenuItem icon={<FolderInput size={15} strokeWidth={1.9} aria-hidden="true" />} disabled={app.chatLoading}
                  onClick={() => { close(); void app.openManualMove("conversation", conversation.id); }}>移至其他工作區</MenuItem>
                <MenuSeparator />
                <MenuItem tone="danger" icon={<Trash2 size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.deleteConversation(); }}>刪除對話</MenuItem>
              </>}
            </Menu>
          )}
        </div>
      </div>

      {showEmpty ? (
        <EmptyState
          icon={<MessageSquarePlus />}
          title={app.workspaceConversations.length ? "選擇一段對話" : "還沒有對話"}
          description={<>對話會記住自己使用的模型與檢索開關，不會被全域預設覆寫。</>}
          action={<>
            <Button variant="primary" icon={<MessageSquarePlus />} onClick={() => void app.newConversation()}>新對話</Button>
            {!app.openrouterReady && <small className="chat-warn">尚未設定 OpenRouter 憑證，請先到「設定」輸入並測試 Key。</small>}
            {app.workspaceConversations.length > 0 && (
              <Select
                value=""
                options={app.workspaceConversations.map((item) => ({ value: item.id, label: item.title }))}
                onChange={(next) => void app.selectConversation(next)}
                ariaLabel="選擇對話"
                placeholder="載入既有對話"
                size="sm"
                panelWidth={240}
              />
            )}
          </>}
          compact
        />
      ) : (
        <>
          <div className="chat-toolbar">
            {conversationOptions.length > 0 && (
              <div className="chat-conversation-select chat-conversation-select-desktop">
                <Select
                  value={conversation?.id ?? ""}
                  options={conversationOptions}
                  onChange={(next) => void app.selectConversation(next)}
                  ariaLabel="選擇對話"
                  placeholder={app.selectedNote ? `傳送後建立「${app.selectedNote.title}」對話` : "選擇對話"}
                  searchable
                  size="sm"
                  panelWidth={288}
                />
              </div>
            )}
            {!conversation && app.selectedNote && <div className="note-chat-anchor">目前筆記：<b>{app.selectedNote.title}</b><span>首次傳送時建立固定對話</span></div>}
            {conversation && (
            <Select
              value={conversation.model}
              options={modelOptions}
              onChange={(next) => void app.updateConversation({ model: next })}
              ariaLabel="選擇模型"
              placeholder="選擇模型"
              searchable
              size="sm"
              panelWidth={288}
              emptyText="模型目錄載入中…"
            />
            )}
            {conversation && app.modelCatalog.find((model) => model.id === conversation.model)?.supportsTools === false && (
              <small className="chat-tool-hint">此模型不支援工具呼叫；筆記修改仍可使用手動提案，網路搜尋改為提問前搜尋。</small>
            )}
          </div>

          <div className="chat-message-stage">
            <div className="message-list" data-view-scroll="chat" ref={app.messagesViewport}>
              {app.conversationPage.hasOlder && (
                <button type="button" className="load-older" onClick={() => void app.loadOlderMessages()} disabled={app.loadingOlder}>
                  {app.loadingOlder ? "正在載入較舊訊息…" : "載入較舊訊息"}
                </button>
              )}
              {app.messages.length === 0 && (
                <div className="chat-blank">
                  <span className="blank-mark"><Quote size={18} strokeWidth={1.8} aria-hidden="true" /></span>
                  <b>從一個問題開始</b>
                  <p>筆記檢索與網路搜尋各自獨立，開啟後才會納入這段的脈絡。</p>
                </div>
              )}
              {app.messages.map((message) => (
                <MessageRow
                  key={message.id}
                  message={message}
                  streaming={requestOwnsChat && message.role === "assistant" && message.id.startsWith("pending-")}
                  actionsDisabled={requestOwnsChat}
                  notes={app.notes}
                  onOpenNote={openNote}
                  onOpenProposal={openProposal}
                  onResolveConsent={resolveConsent}
                  onResolveActionApproval={resolveActionApproval}
                  onDownload={(item) => void app.downloadAgentExport(item)}
                  onRegenerate={regenerate}
                  onEdit={editMessage}
                  onRollback={rollbackMessage}
                  onSelectVariant={selectVariant}
                  variantLoading={app.switchingVariant === message.reply_to_message_id}
                  reasoningState={app.reasoningState[message.id]}
                  onLoadReasoning={loadReasoning}
                />
              ))}
              <div ref={app.messagesEnd} />
            </div>
            {!app.chatNearBottom && app.chatHasOverflow && <button type="button" className="chat-jump-bottom" onClick={app.jumpToChatBottom} aria-label="回到最新訊息">
              <ArrowDown size={15} aria-hidden="true" />回到最新訊息
            </button>}
          </div>

          {app.chatError && (
            <div className="chat-error" role="alert">
              <span>{app.chatError}</span>
              <div>
                <button type="button" onClick={() => app.setChatError("")}>關閉</button>
              </div>
            </div>
          )}

          <Composer app={app} />
        </>
      )}

      <div className="chat-foot">
        <span>{app.conversationId
          ? `${app.conversationUsage.length} 次呼叫 · ${totalInput.toLocaleString("zh-TW")} 輸入 / ${totalOutput.toLocaleString("zh-TW")} 輸出 / ${totalCached.toLocaleString("zh-TW")} 快取 tokens · ${costKnown ? `US$${totalCost.toFixed(6)}${costEstimated ? "（含估算）" : ""}` : "費用未提供"}`
          : "AI 檢索範圍由你決定"}</span>
        <button type="button" onClick={() => void app.refreshWorkspace()} title={import.meta.env.MODE === "native" ? "重新載入本機資料" : "同步最新資料"} aria-label={import.meta.env.MODE === "native" ? "重新載入本機資料" : "同步最新資料"}>
          <RefreshCw size={13} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function ChipToggle({
  icon, label, active, onClick, disabled, disabledReason, title
}: {
  icon: ReactNode;
  label: string;
  active: boolean;
  onClick: () => void;
  disabled?: boolean;
  disabledReason?: string;
  title?: string;
}) {
  return (
    <button
      type="button"
      className={`chip ${active ? "is-on" : ""}`}
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={label}
      aria-pressed={active}
      aria-describedby={disabledReason ? "web-toggle-disabled-reason" : undefined}
    >
      {icon}
      <span className="chip-label">{label}</span>
      {disabledReason && <span id="web-toggle-disabled-reason" className="sr-only">{disabledReason}</span>}
    </button>
  );
}

function Composer({ app }: { app: AppController }) {
  const box = useRef<HTMLTextAreaElement>(null);
  const isAndroid = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
  const [mobileInput, setMobileInput] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 940px)").matches);
  const conversation = app.selectedConversation;
  const requestOwnsChat = app.chatLoading && app.chatRequestOwner?.workspaceId === app.workspaceId
    && (app.chatRequestOwner.conversationId
      ? app.chatRequestOwner.conversationId === conversation?.id
      : Boolean(app.chatRequestOwner.noteId && app.chatRequestOwner.noteId === app.selectedNote?.id));
  const sourceWorkspaces = (app.bootstrap?.workspaces ?? []).filter((workspace) => workspace.id !== app.workspaceId);
  const tavilyReady = Boolean(app.bootstrap?.settings.credentials.tavily.configured);
  const webDisabled = !tavilyReady && !(conversation ? conversation.web_enabled : app.preWebEnabled);

  useEffect(() => {
    const node = box.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(180, Math.max(44, node.scrollHeight))}px`;
  }, [app.chatInput]);

  useEffect(() => {
    const media = window.matchMedia("(max-width: 940px)");
    const update = () => setMobileInput(media.matches);
    update(); media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const send = () => void app.sendMessage();

  return (
    <form
      className="composer"
      onSubmit={(event) => { event.preventDefault(); send(); }}
    >
      {app.agentImportHandoff && (
        <div className="agent-file-handoff">
          <FileArchive size={14} aria-hidden="true" />
          <span>{app.agentImportHandoff.fileName} · {app.agentImportHandoff.summary.fileCount} 個 Markdown · {app.agentImportHandoff.summary.conflicts} 個衝突</span>
          <button type="button" aria-label="移除 Agent 匯入 ZIP" onClick={app.clearAgentImportHandoff}><X size={14} aria-hidden="true" /></button>
        </div>
      )}
      <textarea
        ref={box}
        value={app.chatInput}
        rows={1}
        placeholder="寫下你正在思考的事…"
        aria-label="訊息內容"
        onChange={(event) => app.setChatInput(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !isAndroid && !mobileInput && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
        }}
      />
      <div className="composer-bar">
        <div className="composer-chips">
          {(conversation || app.selectedNote) && (
            <ChipToggle
              icon={<BookText size={13} strokeWidth={2} aria-hidden="true" />}
              label="筆記"
              active={conversation ? Boolean(conversation.notes_enabled) : app.preNotesEnabled}
              title={conversation?.notes_enabled ? "本對話允許筆記工具；點擊停用" : app.preNotesEnabled ? "新對話預設啟用筆記工具；點擊停用" : "筆記工具關閉；明確要求時需逐次同意"}
              onClick={() => conversation
                ? void app.updateConversation({ notesEnabled: !conversation.notes_enabled })
                : app.setPreNotesEnabled((value) => !value)}
            />
          )}
          {(conversation || app.selectedNote) && (
            <ChipToggle
              icon={<Globe size={13} strokeWidth={2} aria-hidden="true" />}
              label="網路"
              active={conversation ? Boolean(conversation.web_enabled) : app.preWebEnabled}
              disabled={webDisabled}
              disabledReason={webDisabled ? "需先在「設定」完成 Tavily 憑證" : undefined}
              title={!tavilyReady ? "需先在「設定」完成 Tavily 憑證" : conversation?.web_enabled ? "本對話允許公開網路搜尋；點擊停用" : app.preWebEnabled ? "新對話預設啟用網路搜尋；點擊停用" : "網路搜尋關閉；明確要求時需逐次同意"}
              onClick={() => conversation
                ? void app.updateConversation({ webEnabled: !conversation.web_enabled })
                : app.setPreWebEnabled((value) => !value)}
            />
          )}
          {import.meta.env.MODE === "native" ? <Attachments app={app} /> : conversation && Boolean(conversation.notes_enabled) && !conversation.note_id && sourceWorkspaces.length > 0 && (
            <Menu
              ariaLabel="參照其他工作區"
              icon={<Layers size={13} strokeWidth={2} aria-hidden="true" />}
              label="來源"
              title="選擇要參照的其他工作區"
              align="start"
              placement="up"
              width={224}
              triggerClassName="chip menu-chip"
              viewportBounded
            >
              {(close) => <>
                <MenuLabel>參照其他工作區（{app.selectedSources.length}）</MenuLabel>
                {sourceWorkspaces.map((workspace) => {
                  const checked = app.selectedSources.includes(workspace.id);
                  return (
                    <MenuItem
                      key={workspace.id}
                      icon={checked ? <Check size={15} strokeWidth={2.4} aria-hidden="true" /> : undefined}
                      onClick={() => {
                        app.setSelectedSources((current) => (
                          checked ? current.filter((id) => id !== workspace.id) : [...current, workspace.id]
                        ));
                        close();
                        void app.updateConversation({});
                      }}
                    >
                      {workspace.name}
                    </MenuItem>
                  );
                })}
                <MenuSeparator />
                <MenuItem onClick={() => { close(); void app.updateConversation({}); }}>套用來源</MenuItem>
              </>}
            </Menu>
          )}
        </div>
        <div className="composer-actions">
          <span className="composer-hint">{mobileInput || isAndroid
            ? <><Kbd>Enter</Kbd> 換行 · 按箭頭送出</>
            : <><Kbd>Enter</Kbd> 傳送 · <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> 換行</>}</span>
          {requestOwnsChat ? (
            <Button size="sm" variant="danger" className="composer-stop" aria-label="停止生成"
              icon={<Square size={12} strokeWidth={2.4} aria-hidden="true" />} onClick={() => void app.stopChat()}>停止</Button>
          ) : app.chatLoading ? (
            <span className="composer-status" role="status">另一則對話正在產生回答</span>
          ) : (
            <button type="submit" className="send-btn" disabled={!app.chatInput.trim() || app.chatLoading} aria-label="傳送訊息">
              <ArrowUp size={16} strokeWidth={2.4} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </form>
  );
}

const MessageRow = memo(function MessageRow({
  message, streaming, actionsDisabled, notes, onOpenNote, onOpenProposal, onResolveConsent, onResolveActionApproval, onDownload, onRegenerate,
  onEdit, onRollback, onSelectVariant, variantLoading, reasoningState, onLoadReasoning
}: {
  message: Message;
  streaming: boolean;
  actionsDisabled: boolean;
  notes: AppController["notes"];
  onOpenNote: (note: AppController["notes"][number]) => void;
  onOpenProposal: (message: Message) => void;
  onResolveConsent: (message: Message, decision: "approved" | "denied") => void;
  onResolveActionApproval: (message: Message, decision: "approved" | "denied") => void;
  onDownload: (message: Message) => void;
  onRegenerate: (message: Message) => void;
  onEdit: (message: Message) => void;
  onRollback: (message: Message) => void;
  onSelectVariant: (message: Message, index: number) => void;
  variantLoading: boolean;
  reasoningState?: AppController["reasoningState"][string];
  onLoadReasoning: (messageId: string, pendingRequestId?: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const sources = parseSources(message.sources);
  const mine = message.role === "user";
  let hasProposal = false;
  try { hasProposal = Boolean(message.proposal_json && JSON.parse(message.proposal_json)?.body); } catch { /* malformed historical proposal */ }
  const inputTokens = message.usage?.reduce((sum, item) => sum + (item.input_tokens ?? 0), 0) ?? 0;
  const outputTokens = message.usage?.reduce((sum, item) => sum + (item.output_tokens ?? 0), 0) ?? 0;
  const cachedTokens = message.usage?.reduce((sum, item) => sum + (item.cached_tokens ?? 0), 0) ?? 0;
  const cost = message.usage?.reduce((sum, item) => sum + (item.cost_usd ?? 0), 0) ?? 0;
  const variantIndex = message.variant_index ?? -1;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch { /* clipboard may be blocked */ }
  };

  return (
    <article className={`msg ${mine ? "msg-user" : "msg-assistant"} ${streaming && !message.content ? "is-empty" : ""}`} data-message-id={message.id}>
      <div className="msg-meta">
        <span className="msg-role">{mine ? "你" : "Assistant"}</span>
        {message.created_at && <time className="msg-time" dateTime={message.created_at}>{formatMessageTime(message.created_at)}</time>}
        {message.activity && message.activity !== "完成" && <span className="msg-activity" role="status">{message.activity}</span>}
      </div>

      {!mine && message.timeline?.length ? (
        <section className="msg-timeline" aria-label="思考與工具時間線">
          {message.timeline.map((entry, index) => {
            if (entry.type === "tool") {
              const tool = message.tools?.find((item) => item.id === entry.toolId);
              return <div className="timeline-tool" key={`tool-${entry.toolId}`} aria-live="polite">
                <span className="timeline-marker"><Layers size={12} strokeWidth={2} aria-hidden="true" /></span>
                {tool ? <>
                  <b>{tool.label}</b>
                  <span>{tool.status}</span>
                  {tool.detail ? <small>{tool.detail}</small> : null}
                </> : <span>工具狀態已無法恢復</span>}
              </div>;
            }
            const segmentNumber = message.timeline!.slice(0, index + 1).filter((item) => item.type === "reasoning").length;
            const reasoningText = message.reasoning ?? reasoningState?.text;
            return <details className="timeline-reasoning" key={`reasoning-${index}`} aria-busy={reasoningState?.status === "loading"}
              onToggle={(event) => {
                if (shouldLoadReasoning(event.currentTarget.open, true, message.reasoning, reasoningState?.status)) {
                  onLoadReasoning(message.id, message.pending_request_id);
                }
              }}>
              <summary><Brain size={12} strokeWidth={2} aria-hidden="true" /><span>思考片段 {segmentNumber}</span></summary>
              {reasoningState?.status === "loading" ? <p className="reasoning-state">正在載入思考內容…</p> : null}
              {reasoningState?.status === "error" ? <div className="reasoning-state is-error" role="alert">
                <span>{reasoningState.error ?? "載入思考內容失敗"}</span>
                <button type="button" onClick={() => onLoadReasoning(message.id, message.pending_request_id)}>重試</button>
              </div> : null}
              {reasoningText ? <div className="msg-reasoning"><MarkdownBody source={sliceReasoningSegment(reasoningText, entry.start, entry.end)} /></div> : null}
            </details>;
          })}
        </section>
      ) : null}

      {!mine && !message.timeline?.length && message.tools?.length ? (
        <section className="msg-tool-activity" aria-label="工具活動">
          <span className="msg-tool-heading">工具活動 · {message.tools.length}</span>
          <ul className="msg-tools" aria-live="polite">
            {sortToolEvents(message.tools).map((tool, i) => (
              <li key={tool.id ?? `${tool.name}-${i}`}>
                {tool.order ? <span className="tool-order">{tool.order}</span> : null}
                <b>{tool.label}</b>
                <span>{tool.status}</span>
                {tool.detail ? <small>{tool.detail}</small> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {hasProposal && (
        <button type="button" className="proposal-card" onClick={() => onOpenProposal(message)}>
          <span className="proposal-card-mark"><PencilLine size={15} aria-hidden="true" /></span>
          <span><b>筆記修改提案</b><small>開啟差異檢視；確認前不會寫入筆記</small></span>
          <span className="proposal-card-action">檢視</span>
        </button>
      )}
      <div className="msg-bubble">
        {mine
          ? <p className="msg-plain">{message.content}</p>
          : <>
            <MarkdownBody source={message.content || (streaming ? "" : "（空回覆）")} />
            {streaming && <span className="caret" aria-hidden="true" />}
          </>}
      </div>

      {!mine && message.pending_consent && (
        <section className="tool-consent-card" aria-label="Agent 工具授權">
          <div className="tool-consent-heading">
            <span>{message.pending_consent.sequence} / {message.pending_consent.total}</span>
            <b>本輪使用授權：{message.pending_consent.label}</b>
          </div>
          <p>{message.pending_consent.purpose}</p>
          {message.pending_consent.target && <code>{message.pending_consent.target}</code>}
          <small>只授權這一則訊息，5 分鐘內有效；不會更改對話開關。拒絕後本輪不會使用此能力。</small>
          <div className="tool-consent-actions">
            <button type="button" onClick={() => onResolveConsent(message, "denied")}>本輪拒絕</button>
            <button type="button" className="is-approve" onClick={() => onResolveConsent(message, "approved")}>允許本輪使用</button>
          </div>
        </section>
      )}
      {!mine && message.pending_action_approval && (
        <section className="tool-consent-card" aria-label="Agent 單次操作確認">
          <div className="tool-consent-heading">
            <span>單次操作</span>
            <b>確認執行：{message.pending_action_approval.label}</b>
          </div>
          <details className="tool-action-details">
            <summary>檢視完整變更與影響</summary>
            <pre className="tool-action-target">{message.pending_action_approval.target}</pre>
            <p>{message.pending_action_approval.impact}</p>
          </details>
          <small>確認僅綁定以上目標與內容，5 分鐘內有效且只能使用一次。批准後 Worker 仍會重新驗證權限與版本；拒絕不執行。</small>
          <div className="tool-consent-actions">
            <button type="button" disabled={actionsDisabled} onClick={() => onResolveActionApproval(message, "denied")}>拒絕操作</button>
            <button type="button" className="is-approve" disabled={actionsDisabled}
              onClick={() => onResolveActionApproval(message, "approved")}>確認並執行</button>
          </div>
        </section>
      )}
      {!mine && message.download_action && (
        <section className="tool-consent-card download-action-card" aria-label="瀏覽器下載動作">
          <b>匯出檔案已準備好</b>
          <p>檔案內容不會傳給 Agent。點擊按鈕後由瀏覽器直接從你的工作區下載。</p>
          <Button size="sm" icon={<FileArchive size={14} aria-hidden="true" />} onClick={() => onDownload(message)}>
            下載 {message.download_action.fileName}
          </Button>
        </section>
      )}

      {!mine && !message.timeline?.length && (message.has_reasoning || message.reasoning) ? (
        <details className="msg-process" aria-busy={reasoningState?.status === "loading"}
          onToggle={(event) => { if (shouldLoadReasoning(event.currentTarget.open, Boolean(message.has_reasoning), message.reasoning, reasoningState?.status)) onLoadReasoning(message.id, message.pending_request_id); }}>
          <summary>
            <Brain size={12} strokeWidth={2} aria-hidden="true" />
            <span>思考內容</span>
          </summary>
          {reasoningState?.status === "loading" ? <p className="reasoning-state">正在載入思考內容…</p> : null}
          {reasoningState?.status === "error" ? <div className="reasoning-state is-error" role="alert">
            <span>{reasoningState.error ?? "載入思考內容失敗"}</span>
            <button type="button" onClick={() => onLoadReasoning(message.id, message.pending_request_id)}>重試</button>
          </div> : null}
          {(message.reasoning ?? reasoningState?.text) ? <div className="msg-reasoning"><MarkdownBody source={message.reasoning ?? reasoningState!.text!} /></div> : null}
        </details>
      ) : null}

      {sources.length > 0 && (
        <details className="cites">
          <summary>
            <Quote size={12} strokeWidth={2.1} aria-hidden="true" />
            <span>{sources.length} 個引用來源</span>
          </summary>
          <div className="cite-list">
            {sources.map((source, index) => <CiteRow key={`${source.type}-${index}`} source={source}
              index={sources.slice(0, index + 1).filter((item) => item.type === source.type).length - 1} notes={notes} onOpenNote={onOpenNote} />)}
          </div>
        </details>
      )}

      {message.context_summary && (
        <div className="context-summary">
          {message.context_summary.graphLayers > 0 && <span>圖譜 {message.context_summary.graphLayers} 層 · {message.context_summary.graphNodes} 節點</span>}
          <span>{message.context_summary.excerptCount} 篇正文摘錄</span>
          {message.context_summary.omitted > 0 && <span>省略 {message.context_summary.omitted} 項</span>}
          {message.context_summary.retrievalUnavailable && <span>語意檢索不可用，僅使用可用 metadata</span>}
        </div>
      )}

      {!mine && !streaming && message.usage?.length ? (
        <div className="message-usage" title={message.usage.map((item) => `${item.call_type}: ${item.usage_status} / cost ${item.cost_source}`).join("; ")}>
          {formatCount(inputTokens)} in · {formatCount(outputTokens)} out · {formatCount(cachedTokens)} cached tokens · {
            message.usage.every((item) => item.cost_usd === null) ? "費用未提供" : `US$${cost.toFixed(6)}`
          } · {message.usage.some((item) => item.usage_status !== "actual" || item.cost_source !== "actual") ? "估算" : "實際用量"}
        </div>
      ) : null}

      <div className="msg-foot">
        {!mine && !streaming && (message.variant_ids?.length ?? 0) > 1 && (
          <span className="msg-variants">
            <button type="button" className="msg-copy" aria-label="上一個回答版本" disabled={actionsDisabled || variantLoading || variantIndex <= 0}
              onClick={() => onSelectVariant(message, variantIndex - 1)}><ChevronLeft size={13} strokeWidth={2.2} aria-hidden="true" /></button>
            <span>{variantIndex < 0 ? "未選擇" : variantIndex + 1} / {message.variant_ids!.length}</span>
            <button type="button" className="msg-copy" aria-label="下一個回答版本" disabled={actionsDisabled || variantLoading || variantIndex >= message.variant_ids!.length - 1}
              onClick={() => onSelectVariant(message, variantIndex + 1)}><ChevronRight size={13} strokeWidth={2.2} aria-hidden="true" /></button>
          </span>
        )}
        {message.content && (
          <button type="button" className="msg-copy" onClick={() => void copy()} aria-label={mine ? "複製訊息" : "複製回覆"}>
            {copied ? <Check size={12} strokeWidth={2.4} aria-hidden="true" /> : <Copy size={12} strokeWidth={1.9} aria-hidden="true" />}
            <span>{copied ? "已複製" : "複製"}</span>
          </button>
        )}
        {!streaming && !actionsDisabled && (
          <button type="button" className="msg-copy" onClick={() => onRegenerate(message)} aria-label="重新產生">
            <RefreshCw size={12} strokeWidth={1.9} aria-hidden="true" /><span>重新產生</span>
          </button>
        )}
        {mine && !streaming && !actionsDisabled && (
          <>
            <button type="button" className="msg-copy" onClick={() => onEdit(message)} aria-label="編輯訊息">
              <PencilLine size={12} strokeWidth={1.9} aria-hidden="true" /><span>編輯</span>
            </button>
            <button type="button" className="msg-copy is-danger" onClick={() => onRollback(message)} aria-label="回退到這裡">
              <RotateCcw size={12} strokeWidth={1.9} aria-hidden="true" /><span>回退</span>
            </button>
          </>
        )}
      </div>
    </article>
  );
});

function CiteRow({
  source, index, notes, onOpenNote
}: {
  source: Source;
  index: number;
  notes: AppController["notes"];
  onOpenNote: (note: AppController["notes"][number]) => void;
}) {
  const label = `${source.type === "note" ? "N" : "W"}${index + 1}`;
  if (source.type === "note") {
    const note = source.noteId ? notes.find((item) => item.id === source.noteId) : undefined;
    return (
      <button type="button" className="cite" onClick={() => { if (note) onOpenNote(note); }} disabled={!note}>
        <span className="cite-tag cite-note">{label}</span>
        <span className="cite-copy">
          <b>{source.title}</b>
          <small>{source.path ?? "筆記"}</small>
          {source.excerpt && <p>{source.excerpt.slice(0, 180)}</p>}
        </span>
      </button>
    );
  }
  return (
    <a className="cite" href={source.url} target="_blank" rel="noreferrer">
      <span className="cite-tag cite-web">{label}</span>
      <span className="cite-copy">
        <b>{source.title}</b>
        <small>{source.url}</small>
        {source.excerpt && <p>{source.excerpt.slice(0, 180)}</p>}
      </span>
    </a>
  );
}
