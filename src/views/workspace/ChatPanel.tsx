import {
  ArrowUp, BookText, Brain, Check, ChevronLeft, ChevronRight, Copy, Globe, Layers, MessageSquarePlus,
  MoreHorizontal, PencilLine, Quote, RefreshCw, RotateCcw, Square, Trash2
} from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Badge, Button, EmptyState, IconButton, Kbd } from "../../ui/primitives";
import { Menu, MenuItem, MenuLabel, MenuSeparator, Select } from "../../ui/overlay";
import { MarkdownBody } from "../../ui/markdown";
import { formatCount, formatMessageTime, modelShortName, parseSources } from "../../lib/utils";
import type { AppController } from "../../lib/useApp";
import type { Message, Source } from "../../lib/types";

export function ChatPanel({ app }: { app: AppController }) {
  const conversation = app.selectedConversation;
  const showEmpty = !conversation && !app.selectedNote;
  const conversationOptions = app.workspaceConversations.map((item) => ({
    value: item.id,
    label: `${item.note_id ? `${app.notes.find((note) => note.id === item.note_id)?.title ?? "筆記"} · ` : ""}${item.title}`
  }));
  const totalInput = app.conversationUsage.reduce((sum, call) => sum + (call.input_tokens ?? 0), 0);
  const totalOutput = app.conversationUsage.reduce((sum, call) => sum + (call.output_tokens ?? 0), 0);
  const totalCached = app.conversationUsage.reduce((sum, call) => sum + (call.cached_tokens ?? 0), 0);
  const totalCost = app.conversationUsage.reduce((sum, call) => sum + (call.cost_usd ?? 0), 0);
  const costKnown = app.conversationUsage.some((call) => call.cost_usd !== null);
  const costEstimated = app.conversationUsage.some((call) => call.cost_source === "estimated");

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

      {showEmpty ? (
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

          <div className="message-list">
            {app.messages.length === 0 && (
              <div className="chat-blank">
                <span className="blank-mark"><Quote size={18} strokeWidth={1.8} aria-hidden="true" /></span>
                <b>從一個問題開始</b>
                <p>筆記檢索與網路搜尋各自獨立，開啟後才會納入這段的脈絡。</p>
              </div>
            )}
            {app.messages.map((message) => (
              <Fragment key={message.id}>
                <MessageRow
                  message={message}
                  streaming={app.chatLoading && message.role === "assistant" && message.id.startsWith("pending-")}
                  actionsDisabled={app.chatLoading}
                  notes={app.notes}
                  onOpenNote={(note) => void app.selectNote(note)}
                  onOpenProposal={() => app.openMessageProposal(message)}
                  onRegenerate={() => {
                    const parent = message.role === "user" ? message : app.messages.find((item) => item.id === message.reply_to_message_id && item.role === "user");
                    if (parent) void app.sendMessage({ retry: parent.content, replyToMessageId: parent.id });
                  }}
                  onEdit={() => void app.editMessage(message)}
                  onRollback={() => void app.rollbackMessage(message)}
                  onSelectVariant={(index) => void app.selectAnswerVariant(message, index)}
                />
                {app.pendingConsent && message.id === app.pendingConsent.requestId && (
                  <ConsentCard app={app} />
                )}
              </Fragment>
            ))}
            <div ref={app.messagesEnd} />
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

function ConsentCard({ app }: { app: AppController }) {
  const consent = app.pendingConsent;
  if (!consent) return null;
  return (
    <section className="context-consent is-inline" aria-label="一次性筆記脈絡授權">
      <div className="context-consent-copy">
        <b>擴大這一則訊息的筆記檢索範圍</b>
        <p>{consent.reason}{consent.anchorTitle ? `；將包含錨定筆記「${consent.anchorTitle}」全文` : ""}。只對這則訊息生效，授權使用一次，5 分鐘後失效。</p>
      </div>
      <label>圖譜層數
        <select value={consent.layers} onChange={(event) => app.setPendingConsent((current) => current ? { ...current, layers: Number(event.target.value) } : current)}>
          {[consent.anchorTitle ? 1 : 0, 2].filter((value, index, values) => value <= consent.maxLayers && values.indexOf(value) === index)
            .map((value) => <option key={value} value={value}>{value} 層</option>)}
        </select>
      </label>
      <label>筆記摘錄篇數
        <select value={consent.noteLimit} onChange={(event) => app.setPendingConsent((current) => current ? { ...current, noteLimit: Number(event.target.value) } : current)}>
          {[5, 8, 10].filter((value) => value <= consent.maxNoteLimit).map((value) => <option key={value} value={value}>{value} 篇</option>)}
        </select>
      </label>
      <label className="context-cost-limit">費用上限（USD，可留空）
        <input type="number" min="0" step="0.000001" value={consent.costLimit}
          onChange={(event) => app.setPendingConsent((current) => current ? { ...current, costLimit: event.target.value } : current)} />
      </label>
      <div className="context-estimate">
        <span>預估約 {formatCount(consent.inputTokens)} 輸入 + {formatCount(consent.outputTokens)} 輸出 tokens</span>
        <b>{consent.estimatedCostUsd === null ? "模型未提供價格" : `約 US$${consent.estimatedCostUsd.toFixed(6)}`}</b>
        {consent.inputPricePerMillion !== null && <span>模型目錄單價：輸入 US${consent.inputPricePerMillion.toFixed(4)} / 百萬 tokens，輸出 US${consent.outputPricePerMillion?.toFixed(4) ?? "未提供"} / 百萬 tokens</span>}
        <small>估算值，實際用量與供應商帳單可能不同</small>
      </div>
      {consent.error && <p className="context-consent-error" role="alert">{consent.error}</p>}
      <div className="context-consent-actions">
        <Button size="sm" variant="ghost" onClick={() => void app.cancelContextConsent()}>這次不擴大</Button>
        <Button size="sm" variant="primary" loading={app.chatLoading} onClick={() => void app.sendMessage({ retry: consent.content, consent: true })}>授權一次並繼續</Button>
      </div>
    </section>
  );
}

function Composer({ app }: { app: AppController }) {
  const box = useRef<HTMLTextAreaElement>(null);
  const conversation = app.selectedConversation;
  const sourceWorkspaces = (app.bootstrap?.workspaces ?? []).filter((workspace) => workspace.id !== app.workspaceId);
  const tavilyReady = Boolean(app.bootstrap?.settings.credentials.tavily.configured);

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
        <div className="composer-chips">
          {(conversation || app.selectedNote) && (
            <ChipToggle
              icon={<BookText size={13} strokeWidth={2} aria-hidden="true" />}
              label="筆記"
              active={conversation ? Boolean(conversation.notes_enabled) : app.preNotesEnabled}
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
              disabled={!tavilyReady && !(conversation ? conversation.web_enabled : app.preWebEnabled)}
              title={!tavilyReady ? "需先在 AI 設定完成 Tavily 憑證" : undefined}
              onClick={() => conversation
                ? void app.updateConversation({ webEnabled: !conversation.web_enabled })
                : app.setPreWebEnabled((value) => !value)}
            />
          )}
          {conversation && Boolean(conversation.notes_enabled) && !conversation.note_id && sourceWorkspaces.length > 0 && (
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
        <div className="composer-actions">
          <span className="composer-hint"><Kbd>Enter</Kbd> 傳送 · <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> 換行</span>
          {app.chatLoading ? (
            <Button size="sm" variant="danger" icon={<Square size={12} strokeWidth={2.4} aria-hidden="true" />} onClick={() => void app.stopChat()}>停止</Button>
          ) : (
            <button type="submit" className="send-btn" disabled={!app.chatInput.trim()} aria-label="傳送訊息">
              <ArrowUp size={16} strokeWidth={2.4} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </form>
  );
}

function MessageRow({
  message, streaming, actionsDisabled, notes, onOpenNote, onOpenProposal, onRegenerate,
  onEdit, onRollback, onSelectVariant
}: {
  message: Message;
  streaming: boolean;
  actionsDisabled: boolean;
  notes: AppController["notes"];
  onOpenNote: (note: AppController["notes"][number]) => void;
  onOpenProposal: () => void;
  onRegenerate: () => void;
  onEdit: () => void;
  onRollback: () => void;
  onSelectVariant: (index: number) => void;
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
        {message.created_at && <time className="msg-time" dateTime={message.created_at}>{formatMessageTime(message.created_at)}</time>}
        {streaming && message.activity && <span className="msg-activity" role="status">{message.activity}</span>}
      </div>

      {hasProposal && (
        <button type="button" className="proposal-card" onClick={onOpenProposal}>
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

      {!mine && (message.reasoning || message.tools?.length) ? (
        <details className="msg-process">
          <summary>
            <Brain size={12} strokeWidth={2} aria-hidden="true" />
            <span>思考與工具</span>
            {message.tools?.length ? <em>{message.tools.length} 個工具</em> : null}
          </summary>
          {message.tools?.length ? (
            <ul className="msg-tools">
              {message.tools.map((tool, i) => (
                <li key={`${tool.name}-${i}`}>
                  <b>{tool.label}</b>
                  <span>{tool.status}</span>
                  {tool.detail ? <small>{tool.detail}</small> : null}
                </li>
              ))}
            </ul>
          ) : null}
          {message.reasoning ? <div className="msg-reasoning"><MarkdownBody source={message.reasoning} /></div> : null}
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
            <button type="button" className="msg-copy" aria-label="上一個回答版本" disabled={actionsDisabled || (message.variant_index ?? 0) <= 0}
              onClick={() => onSelectVariant((message.variant_index ?? 0) - 1)}><ChevronLeft size={13} strokeWidth={2.2} aria-hidden="true" /></button>
            <span>{(message.variant_index ?? 0) + 1} / {message.variant_ids!.length}</span>
            <button type="button" className="msg-copy" aria-label="下一個回答版本" disabled={actionsDisabled || (message.variant_index ?? 0) >= message.variant_ids!.length - 1}
              onClick={() => onSelectVariant((message.variant_index ?? 0) + 1)}><ChevronRight size={13} strokeWidth={2.2} aria-hidden="true" /></button>
          </span>
        )}
        {message.content && (
          <button type="button" className="msg-copy" onClick={() => void copy()} aria-label={mine ? "複製訊息" : "複製回覆"}>
            {copied ? <Check size={12} strokeWidth={2.4} aria-hidden="true" /> : <Copy size={12} strokeWidth={1.9} aria-hidden="true" />}
            <span>{copied ? "已複製" : "複製"}</span>
          </button>
        )}
        {!streaming && !actionsDisabled && (
          <button type="button" className="msg-copy" onClick={onRegenerate} aria-label="重新產生">
            <RefreshCw size={12} strokeWidth={1.9} aria-hidden="true" /><span>重新產生</span>
          </button>
        )}
        {mine && !streaming && !actionsDisabled && (
          <>
            <button type="button" className="msg-copy" onClick={onEdit} aria-label="編輯訊息">
              <PencilLine size={12} strokeWidth={1.9} aria-hidden="true" /><span>編輯</span>
            </button>
            <button type="button" className="msg-copy is-danger" onClick={onRollback} aria-label="回退到這裡">
              <RotateCcw size={12} strokeWidth={1.9} aria-hidden="true" /><span>回退</span>
            </button>
          </>
        )}
      </div>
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
