import {
  ArrowUp, BookText, Check, Copy, Globe, Layers, MessageSquarePlus,
  MoreHorizontal, PencilLine, Quote, RefreshCw, Square, Trash2
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Badge, Button, EmptyState, IconButton, Kbd } from "../../ui/primitives";
import { Menu, MenuItem, MenuLabel, MenuSeparator, Select } from "../../ui/overlay";
import { MarkdownBody } from "../../ui/markdown";
import { modelShortName, parseSources } from "../../lib/utils";
import type { AppController } from "../../lib/useApp";
import type { Message, Source } from "../../lib/types";

export function ChatPanel({ app }: { app: AppController }) {
  const conversation = app.selectedConversation;
  const sourceWorkspaces = (app.bootstrap?.workspaces ?? []).filter((workspace) => workspace.id !== app.workspaceId);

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
          <h2>對話</h2>
          <Badge tone="neutral">{app.workspaceConversations.length}</Badge>
        </div>
        <div className="head-tools">
          <IconButton label="新對話" icon={<MessageSquarePlus />} size="sm" variant="secondary" onClick={() => void app.newConversation()} />
          {conversation && (
            <Menu ariaLabel="對話操作" icon={<MoreHorizontal size={16} strokeWidth={2} aria-hidden="true" />} width={200}>
              {(close) => <>
                <MenuItem icon={<PencilLine size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.renameConversation(); }}>重新命名對話</MenuItem>
                <MenuSeparator />
                <MenuItem tone="danger" icon={<Trash2 size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.deleteConversation(); }}>刪除對話</MenuItem>
              </>}
            </Menu>
          )}
        </div>
      </div>

      {!conversation ? (
        <EmptyState
          icon={<MessageSquarePlus />}
          title={app.workspaceConversations.length ? "選擇一段對話" : "還沒有對話"}
          description={<>對話會記住自己使用的模型與檢索開關，不會被全域預設覆寫。</>}
          action={<>
            <Button variant="primary" icon={<MessageSquarePlus />} onClick={() => void app.newConversation()}>新對話</Button>
            {!app.openrouterReady && <small className="chat-warn">尚未設定 OpenRouter 憑證，請先到 AI 設定輸入並測試 Key。</small>}
            {app.workspaceConversations.length > 0 && (
              <Select
                value=""
                options={app.workspaceConversations.map((item) => ({ value: item.id, label: item.title }))}
                onChange={(next) => app.setConversationId(next)}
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
            <div className="chip-row">
              <ChipToggle
                icon={<BookText size={13} strokeWidth={2} aria-hidden="true" />}
                label="筆記"
                active={Boolean(conversation.notes_enabled)}
                onClick={() => void app.updateConversation({ notesEnabled: !conversation.notes_enabled })}
              />
              <ChipToggle
                icon={<Globe size={13} strokeWidth={2} aria-hidden="true" />}
                label="網路"
                active={Boolean(conversation.web_enabled)}
                disabled={!app.bootstrap?.settings.credentials.tavily.configured && !conversation.web_enabled}
                title={!app.bootstrap?.settings.credentials.tavily.configured ? "需先在 AI 設定完成 Tavily 憑證" : undefined}
                onClick={() => void app.updateConversation({ webEnabled: !conversation.web_enabled })}
              />
              {Boolean(conversation.notes_enabled) && sourceWorkspaces.length > 0 && (
                <Menu
                  ariaLabel="額外來源工作區"
                  icon={<Layers size={13} strokeWidth={2} aria-hidden="true" />}
                  width={224}
                  triggerClassName="chip menu-chip"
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
          </div>

          <div className="message-list">
            {app.messages.length === 0 && (
              <div className="chat-blank">
                <span className="blank-mark"><Quote size={18} strokeWidth={1.8} aria-hidden="true" /></span>
                <b>從一個問題開始</b>
                <p>筆記檢索與網路搜尋各自獨立，開啟後才會納入這段的脈絡。</p>
              </div>
            )}
            {app.messages.map((message, index) => (
              <MessageRow
                key={message.id}
                message={message}
                streaming={app.chatLoading && index === app.messages.length - 1 && message.role === "assistant"}
                canRetry={message.role === "assistant" && !app.chatLoading && app.messages[index - 1]?.role === "user"}
                retryText={app.messages[index - 1]?.role === "user" ? app.messages[index - 1]!.content : undefined}
                notes={app.notes}
                onOpenNote={(note) => void app.selectNote(note)}
                onRetry={(text) => void app.sendMessage({ retry: text })}
              />
            ))}
            <div ref={app.messagesEnd} />
          </div>

          {app.chatError && (
            <div className="chat-error" role="alert">
              <span>{app.chatError}</span>
              <div>
                <button type="button" onClick={() => app.setChatError("")}>關閉</button>
                {!app.chatLoading && app.messages.some((message) => message.role === "user") && (
                  <button
                    type="button"
                    onClick={() => {
                      const lastUser = [...app.messages].reverse().find((message) => message.role === "user");
                      if (lastUser) void app.sendMessage({ retry: lastUser.content });
                    }}
                  >
                    重試上一則
                  </button>
                )}
              </div>
            </div>
          )}

          <Composer app={app} />
        </>
      )}

      <div className="chat-foot">
        <span>AI 檢索範圍由你決定</span>
        <button type="button" onClick={() => void app.refreshWorkspace()} title="同步最新資料" aria-label="同步最新資料">
          <RefreshCw size={13} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function ChipToggle({
  icon, label, active, onClick, disabled, title
}: {
  icon: ReactNode;
  label: string;
  active: boolean;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      className={`chip ${active ? "is-on" : ""}`}
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-pressed={active}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

function Composer({ app }: { app: AppController }) {
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const node = box.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(180, Math.max(44, node.scrollHeight))}px`;
  }, [app.chatInput]);

  const send = () => void app.sendMessage();

  return (
    <form
      className="composer"
      onSubmit={(event) => { event.preventDefault(); send(); }}
    >
      <textarea
        ref={box}
        value={app.chatInput}
        rows={1}
        placeholder="寫下你正在思考的事…"
        aria-label="訊息內容"
        onChange={(event) => app.setChatInput(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); send(); }
        }}
      />
      <div className="composer-bar">
        <span className="composer-hint"><Kbd>Enter</Kbd> 傳送 · <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> 換行</span>
        {app.chatLoading ? (
          <Button size="sm" variant="danger" icon={<Square size={12} strokeWidth={2.4} aria-hidden="true" />} onClick={() => void app.stopChat()}>停止</Button>
        ) : (
          <button type="submit" className="send-btn" disabled={!app.chatInput.trim()} aria-label="傳送訊息">
            <ArrowUp size={16} strokeWidth={2.4} aria-hidden="true" />
          </button>
        )}
      </div>
    </form>
  );
}

function MessageRow({
  message, streaming, canRetry, retryText, notes, onOpenNote, onRetry
}: {
  message: Message;
  streaming: boolean;
  canRetry: boolean;
  retryText?: string;
  notes: AppController["notes"];
  onOpenNote: (note: AppController["notes"][number]) => void;
  onRetry: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const sources = parseSources(message.sources);
  const mine = message.role === "user";

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch { /* clipboard may be blocked */ }
  };

  return (
    <article className={`msg ${mine ? "msg-user" : "msg-assistant"} ${streaming && !message.content ? "is-empty" : ""}`}>
      <div className="msg-meta">
        <span className="msg-role">{mine ? "你" : "Assistant"}</span>
        {!mine && message.content && (
          <button type="button" className="msg-copy" onClick={() => void copy()} aria-label="複製回覆">
            {copied ? <Check size={12} strokeWidth={2.4} aria-hidden="true" /> : <Copy size={12} strokeWidth={1.9} aria-hidden="true" />}
            <span>{copied ? "已複製" : "複製"}</span>
          </button>
        )}
      </div>
      <div className="msg-bubble">
        {mine
          ? <p className="msg-plain">{message.content}</p>
          : <>
            <MarkdownBody source={message.content || (streaming ? "" : "（空回覆）")} />
            {streaming && <span className="caret" aria-hidden="true" />}
          </>}
      </div>

      {sources.length > 0 && (
        <details className="cites">
          <summary>
            <Quote size={12} strokeWidth={2.1} aria-hidden="true" />
            <span>{sources.length} 個引用來源</span>
          </summary>
          <div className="cite-list">
            {sources.map((source, index) => <CiteRow key={`${source.type}-${index}`} source={source} index={index} notes={notes} onOpenNote={onOpenNote} />)}
          </div>
        </details>
      )}

      {canRetry && retryText && (
        <button type="button" className="msg-retry" onClick={() => onRetry(retryText)}>重新產生</button>
      )}
    </article>
  );
}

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
