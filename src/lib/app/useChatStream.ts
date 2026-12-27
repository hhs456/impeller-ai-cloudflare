import { useCallback, useRef, useState } from "react";
import { ApiError, api, apiResponse, isAccessFailure, redirectToAccess } from "../api";
import { createFrameBatcher, loadAndSelectVariant, mergeInterruptedAssistant, mergeToolEvent,
    noteConversationPayload } from "../chat-state";
import { attachMessageUsage, isVariantCarrier, mergeConversationUsage, normalizeVariants,
    showCompletedVariant, showPendingVariant } from "../chat-messages";
import type { AiCallUsage, AgentActionApproval, BrowserDownloadAction, ChatTimelineEntry, Conversation,
    ConversationPage, Message, Source, ToolConsent, ToolEvent } from "../types";
import type { useAppState } from "./useAppState";
import type { useNoteCache } from "./useNoteCache";
import type { useNoteSaving } from "./useNoteSaving";
import { type ActiveChatContext } from "./shared";

export function useChatStream(appState: Pick<ReturnType<typeof useAppState>,
    "loadBootstrap" | "setAccessBlocked" | "toast" | "workspaceId" | "workspaceIdRef" | "fail" |
    "activeCacheScopeRef" | "noteIdRef" | "selectedNote" | "conversationIdRef" | "loginGenerationRef" |
    "conversations" | "setConversationId" | "conversationHistoryRequest" | "setChatError" |
    "setMessages" | "setConversationUsage" | "setConversationPage" | "setMessagesReadyConversationId" |
    "setReasoningState" | "mergeLoadedChatMessages" | "messages" | "chatLoading" |
    "selectedConversation" | "hasDirtyDraft" | "discardActiveChat" | "dialogs" | "selectedWorkspace" |
    "setConversations" | "chatTransientMessages" | "chatInput" | "activeChatRequest" |
    "agentImportHandoff" | "setAgentImportHandoff" | "activeChatConversationId" | "activeChatContext" |
    "chatAbort" | "setChatInput" | "setChatLoading" | "setChatRequestOwner" | "preNotesEnabled" |
    "preWebEnabled" | "modelCatalog" | "pendingPreviousAnswers" | "writeChatTransientMessage" |
    "settingsOpen" | "mobilePanel" | "settingsTab" | "switchingVariant" | "setSwitchingVariant">,
  noteCache: Pick<ReturnType<typeof useNoteCache>,
    "invalidateNotes" | "loadCompleteNotes">,
  noteSaving: Pick<ReturnType<typeof useNoteSaving>,
    "requireSaved">) {
  const { loadBootstrap, setAccessBlocked, toast, workspaceId, workspaceIdRef, fail, activeCacheScopeRef,
    noteIdRef, selectedNote, conversationIdRef, loginGenerationRef, conversations, setConversationId,
    conversationHistoryRequest, setChatError, setMessages, setConversationUsage, setConversationPage,
    setMessagesReadyConversationId, setReasoningState, mergeLoadedChatMessages, messages, chatLoading,
    selectedConversation, hasDirtyDraft, discardActiveChat, dialogs, selectedWorkspace, setConversations,
    chatTransientMessages, chatInput, activeChatRequest, agentImportHandoff, setAgentImportHandoff,
    activeChatConversationId, activeChatContext, chatAbort, setChatInput, setChatLoading,
    setChatRequestOwner, preNotesEnabled, preWebEnabled, modelCatalog, pendingPreviousAnswers,
    writeChatTransientMessage, settingsOpen, mobilePanel, settingsTab, switchingVariant,
    setSwitchingVariant } = appState;
  const { invalidateNotes, loadCompleteNotes } = noteCache;
  const { requireSaved } = noteSaving;

  const sourceLock = useRef(false);
  const [sourceBusy, setSourceBusy] = useState(false);

  async function withSourceConversation(work: (id: string) => Promise<void>) {
    if (sourceLock.current || activeChatRequest.current || !workspaceId) return;
    const generation = loginGenerationRef.current;
    const scope = activeCacheScopeRef.current;
    const startingId = conversationIdRef.current;
    const current = () => workspaceIdRef.current === workspaceId && loginGenerationRef.current === generation
      && activeCacheScopeRef.current === scope && noteIdRef.current === (selectedNote?.id ?? "")
      && conversationIdRef.current === startingId;
    if (!current()) return;
    sourceLock.current = true;
    setSourceBusy(true);
    try {
      let target = selectedConversation;
      if (!target) {
        if (selectedNote && !requireSaved()) return;
        const payload = selectedNote
          ? noteConversationPayload(workspaceId, selectedNote.id, preNotesEnabled, preWebEnabled)
          : { workspaceId };
        const result = await api<{ conversation: Conversation }>("/api/conversations", {
          method: "POST", body: JSON.stringify(payload)
        });
        if (!current()) return;
        target = result.conversation;
        setConversations(list => list.some(item => item.id === result.conversation.id)
          ? list : [result.conversation, ...list]);
        setConversationId(target.id);
        setChatError("");
      }
      await work(target.id);
    } finally {
      sourceLock.current = false;
      setSourceBusy(false);
    }
  }

  const sendMessage = useCallback(async (options?: { retry?: string; replyToMessageId?: string; approval?: {
    token: string; decision: "approved" | "denied"; requestId: string; targetMessageId: string; conversationId: string; agentFileHandoffId?: string;
  }; actionApproval?: {
    token: string; decision: "approved" | "denied"; requestId: string; targetMessageId: string; conversationId: string;
  } }) => {
    const content = (options?.retry ?? chatInput).trim();
    if (!content || activeChatRequest.current || sourceLock.current) return;
    const isApprovalResume = Boolean(options?.approval || options?.actionApproval);
    const hasPendingApproval = messages.some((message) => message.pending_consent || message.pending_action_approval);
    const handoffForRequest = hasPendingApproval && !isApprovalResume ? null : agentImportHandoff;
    if (hasPendingApproval && !isApprovalResume) setAgentImportHandoff(null);
    let targetConversation = options?.approval || options?.actionApproval
      ? conversations.find((conversation) => conversation.id === (options.approval?.conversationId ?? options.actionApproval?.conversationId)) ?? null
      : selectedConversation;
    if (!targetConversation && !selectedNote) return;
    if (targetConversation?.note_id && !requireSaved()) return;
    if (!targetConversation && selectedNote && !requireSaved()) return;
    if (handoffForRequest && targetConversation && targetConversation.workspace_id !== handoffForRequest.workspaceId) {
      setChatError("Agent 匯入 ZIP 綁定於其他工作區；請切換到該工作區的對話後重新傳送。");
      return;
    }
    const requestId = options?.approval?.requestId ?? options?.actionApproval?.requestId ?? handoffForRequest?.requestId ?? crypto.randomUUID();
    const requestWorkspaceId = targetConversation?.workspace_id ?? workspaceId;
    const requestNoteId = targetConversation?.note_id ?? (!targetConversation ? selectedNote?.id ?? null : null);
    const startingConversationId = conversationIdRef.current;
    const approvalMessageId = options?.approval?.targetMessageId ?? options?.actionApproval?.targetMessageId;
    const replyToMessageId = options?.replyToMessageId ?? (approvalMessageId !== requestId ? approvalMessageId : undefined);
    const anchor = replyToMessageId ?? requestId;
    const optimisticAssistantId = `pending-${requestId}-assistant`;
    const existingAssistant = messages.find((message) => message.id === optimisticAssistantId);
    const previousAnswer = isApprovalResume ? existingAssistant?.content ?? "" : "";
    const previousSelectedReplyId = messages.find((message) => message.id === anchor && message.role === "user")?.selected_reply_id ?? null;
    const nowIso = new Date().toISOString();
    const context: ActiveChatContext = {
      requestId, conversationId: targetConversation?.id ?? null, workspaceId: requestWorkspaceId, noteId: requestNoteId,
      loginGeneration: loginGenerationRef.current, cacheScope: activeCacheScopeRef.current,
      message: { ...(existingAssistant ?? {}), id: optimisticAssistantId, role: "assistant", content: previousAnswer,
        activity: isApprovalResume ? "正在恢復請求" : "正在準備請求", reply_to_message_id: anchor, created_at: nowIso,
        pending_request_id: requestId }, previousSelectedReplyId
    };
    activeChatRequest.current = requestId;
    activeChatConversationId.current = context.conversationId;
    activeChatContext.current = context;
    chatAbort.current = new AbortController();
    setChatInput(""); setChatLoading(true); setChatError("");
    setChatRequestOwner({ workspaceId: requestWorkspaceId, conversationId: context.conversationId, noteId: requestNoteId });
    if (!targetConversation && selectedNote) {
      try {
        const result = await api<{ conversation: Conversation }>("/api/conversations", {
          method: "POST", body: JSON.stringify(noteConversationPayload(requestWorkspaceId, selectedNote.id, preNotesEnabled, preWebEnabled))
        });
        if (activeChatContext.current !== context || activeChatRequest.current !== requestId) return;
        targetConversation = result.conversation;
        context.conversationId = result.conversation.id;
        activeChatConversationId.current = result.conversation.id;
        setChatRequestOwner({ workspaceId: requestWorkspaceId, conversationId: result.conversation.id, noteId: requestNoteId });
        if (workspaceIdRef.current === requestWorkspaceId && loginGenerationRef.current === context.loginGeneration
          && activeCacheScopeRef.current === context.cacheScope) {
          setConversations((current) => current.some((item) => item.id === result.conversation.id)
            ? current : [result.conversation, ...current]);
          if (noteIdRef.current === requestNoteId
            && (conversationIdRef.current === startingConversationId || conversationIdRef.current === result.conversation.id)) {
            setConversationId(result.conversation.id);
          }
        }
      } catch (cause) {
        if (activeChatContext.current === context && activeChatRequest.current === requestId) {
          if (workspaceIdRef.current === requestWorkspaceId && conversationIdRef.current === startingConversationId) {
            setChatError(cause instanceof Error ? cause.message : "建立筆記對話失敗");
          }
          discardActiveChat();
        }
        return;
      }
    }
    if (!targetConversation || activeChatContext.current !== context || activeChatRequest.current !== requestId) return;
    if (handoffForRequest && targetConversation.workspace_id !== handoffForRequest.workspaceId) {
      setChatError("Agent 匯入 ZIP 綁定於其他工作區；請切換到該工作區的對話後重新傳送。");
      discardActiveChat();
      return;
    }
    const mayWriteNotes = modelCatalog.find((model) => model.id === targetConversation.model)?.supportsTools !== false;
    const modelSupportsTools = modelCatalog.find((model) => model.id === targetConversation.model)?.supportsTools === true;
    const controller = chatAbort.current!;
    let streamBatch: ReturnType<typeof createFrameBatcher> | null = null;
    let streamedAnswer = previousAnswer;
    let streamedReasoning = existingAssistant?.reasoning ?? "";
    let streamedTools = existingAssistant?.tools ?? [];
    let streamedTimeline = existingAssistant?.timeline ?? [];
    if (conversationIdRef.current === targetConversation.id) setMessagesReadyConversationId(targetConversation.id);
    if (!isApprovalResume && conversationIdRef.current === targetConversation.id) setMessages((current) => current.map((message) => message.pending_consent || message.pending_action_approval
      ? { ...message, pending_consent: undefined, pending_action_approval: undefined, activity: "確認因新訊息已撤銷" }
      : message));
    if (isApprovalResume) {
      context.message = { ...context.message, content: previousAnswer, reasoning: streamedReasoning || undefined,
        tools: streamedTools, timeline: streamedTimeline, activity: "正在恢復請求", pending_consent: undefined,
        pending_action_approval: undefined };
    } else if (options?.replyToMessageId) {
      const previous = messages.find((message) => isVariantCarrier(message, anchor));
      if (previous) pendingPreviousAnswers.current.set(optimisticAssistantId, previous);
      const priorVariants = previous ? normalizeVariants(previous) : [];
      context.message = { ...context.message, ...(priorVariants.length ? { variants: priorVariants,
        variant_ids: priorVariants.map((item) => item.id), variant_index: priorVariants.length - 1 } : {}) };
      if (conversationIdRef.current === targetConversation.id) setMessages((current) => {
        const pending: Message = { id: optimisticAssistantId, role: "assistant", content: "", activity: "正在準備請求",
          reply_to_message_id: anchor, created_at: nowIso,
          ...(priorVariants.length ? { variants: priorVariants, variant_ids: priorVariants.map((item) => item.id),
            variant_index: priorVariants.length - 1 } : {}) };
        return showPendingVariant(current, anchor, pending);
      });
    } else if (!isApprovalResume && conversationIdRef.current === targetConversation.id) {
      setMessages((current) => [...current.filter((message) => message.id !== optimisticAssistantId),
        { id: requestId, role: "user", content, created_at: nowIso },
        { id: optimisticAssistantId, role: "assistant", content: "", activity: "正在準備請求", reply_to_message_id: anchor, created_at: nowIso }]);
    }
    writeChatTransientMessage(context, context.message);

    try {
      if (mayWriteNotes) await invalidateNotes(undefined, true);
      if (activeChatRequest.current !== requestId || activeChatContext.current !== context || controller.signal.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      const isMobileLayout = window.matchMedia("(max-width: 940px)").matches;
      const uiContext = {
        platform: /Android/i.test(navigator.userAgent) ? "android" : "other",
        layout: isMobileLayout ? "mobile" : "desktop",
        page: settingsOpen ? "settings" : workspaceId ? "workspace" : "welcome",
        ...(isMobileLayout ? { panel: mobilePanel } : {}),
        ...(settingsOpen && settingsTab !== "sync" ? { settingsTab } : {}),
        ...(selectedWorkspace ? { workspaceName: selectedWorkspace.name } : {}),
        ...(selectedNote ? { noteTitle: selectedNote.title, hasUnsavedChanges: hasDirtyDraft() } : {}),
        ...(targetConversation ? {
          conversationTitle: targetConversation.title,
          anchoredNote: Boolean(targetConversation.note_id),
          notesEnabled: Boolean(targetConversation.notes_enabled),
          webEnabled: Boolean(targetConversation.web_enabled)
        } : {})
      };
      const response = await apiResponse("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: targetConversation.id, content, requestId, modelSupportsTools,
          uiContext,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(options?.approval ? { approvalToken: options.approval.token, approvalDecision: options.approval.decision } : {}),
          ...(options?.actionApproval ? { actionApprovalToken: options.actionApproval.token,
            actionApprovalDecision: options.actionApproval.decision } : {}),
          ...((options?.approval?.agentFileHandoffId ?? handoffForRequest?.id)
            ? { agentFileHandoffId: options?.approval?.agentFileHandoffId ?? handoffForRequest!.id } : {}) }),
        signal: controller.signal
      });
      if (!response.ok || !response.body) {
        if (response.status === 401 || response.type === "opaqueredirect") redirectToAccess();
        const payload = await response.json().catch(() => ({})) as { error?: string };
        throw new ApiError(payload.error ?? "AI 回覆失敗", response.status);
      }
      if (!response.headers.get("content-type")?.includes("text/event-stream")) {
        redirectToAccess();
        throw new ApiError("Access 工作階段可能已過期，請重新驗證。");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let answer = previousAnswer;
      let resumeHasBody = false;
      let sawDone = false;
      let completedMessageId: string | null = null;
      let completed = false;
      let sources: Source[] = [];
      let proposalData: { base: string; body: string; version: number; instruction: string; sources?: Source[] } | null = null;
      let contextSummary: Message['context_summary'] = undefined;
      let callUsage: AiCallUsage[] = [];
      let pendingConsent: Omit<ToolConsent, "requestId" | "targetMessageId" | "conversationId"> | null = null;
      let pendingActionApproval: AgentActionApproval | null = null;
      let pendingDownloadAction: BrowserDownloadAction | null = null;
      let stateChanged = false;
      let stateChangedConversationId: string | null = null;
      let activity = "正在產生回答";
      const reasoningChunks: string[] = streamedReasoning ? [streamedReasoning] : [];
      let toolsBuf: ToolEvent[] = [...streamedTools];
      let timelineBuf: ChatTimelineEntry[] = [...streamedTimeline];
      streamedTools = toolsBuf;
      streamedTimeline = timelineBuf;
      let streamError = "";
      let eventName = "message";
      let renderDirty = false;
      streamBatch = createFrameBatcher(() => {
        if (!renderDirty) return;
        renderDirty = false;
        const reasoning = reasoningChunks.join("").slice(-20000);
        writeChatTransientMessage(context, { ...context.message, content: answer, sources, context_summary: contextSummary, activity,
          reasoning: reasoning || undefined, tools: toolsBuf.length ? [...toolsBuf] : undefined,
          timeline: timelineBuf.length ? [...timelineBuf] : undefined });
      });
      const scheduleFlush = () => { renderDirty = true; streamBatch?.schedule(); };
      const handleLine = (rawLine: string) => {
        const line = rawLine.replace(/\r$/, "");
        if (line.startsWith("event: ")) { eventName = line.slice(7).trim(); return; }
        if (!line.startsWith("data: ")) return;
        const data = line.slice(6);
        if (data === "[DONE]") { sawDone = true; eventName = "message"; return; }
        if (eventName === "complete") {
          try {
            const payload = JSON.parse(data) as { messageId?: string };
            if (payload.messageId) { completedMessageId = payload.messageId; completed = true; }
            else streamError = "AI 回覆未提供完成訊息識別碼。";
          } catch { streamError = "AI 回覆完成事件格式錯誤。"; }
          eventName = "message";
          return;
        }
        if (eventName === "sources") {
          try { sources = JSON.parse(data) as Source[]; scheduleFlush(); } catch { /* Ignore malformed source metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "usage") {
          try {
            callUsage.push(JSON.parse(data) as AiCallUsage);
            if (conversationIdRef.current === targetConversation.id && workspaceIdRef.current === context.workspaceId) {
              setConversationUsage((current) => mergeConversationUsage(current, callUsage));
            }
          } catch { /* Ignore malformed usage metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "proposal") {
          try { proposalData = JSON.parse(data) as typeof proposalData; } catch { proposalData = null; }
          eventName = "message"; return;
        }
        if (eventName === "context") {
          try { contextSummary = JSON.parse(data) as Message["context_summary"]; scheduleFlush(); } catch { /* Ignore malformed context metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "activity") {
          try {
            const payload = JSON.parse(data) as { status?: string };
            if (typeof payload.status === "string") { activity = payload.status.slice(0, 100); scheduleFlush(); }
          } catch { /* Ignore malformed activity metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "reasoning") {
          try {
            const text = (JSON.parse(data) as { text?: string }).text ?? "";
            if (text) { reasoningChunks.push(text); streamedReasoning = reasoningChunks.join("").slice(-20000); scheduleFlush(); }
          } catch { /* Ignore malformed reasoning metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "timeline") {
          try {
            const payload = JSON.parse(data) as ChatTimelineEntry[] | { entries?: ChatTimelineEntry[]; tools?: ToolEvent[] };
            const entries = Array.isArray(payload) ? payload : payload.entries;
            let changed = false;
            if (Array.isArray(entries) && JSON.stringify(entries) !== JSON.stringify(timelineBuf)) {
              timelineBuf = entries; streamedTimeline = entries; changed = true;
            }
            if (!Array.isArray(payload) && Array.isArray(payload.tools) && JSON.stringify(payload.tools) !== JSON.stringify(toolsBuf)) {
              toolsBuf = payload.tools; streamedTools = toolsBuf; changed = true;
            }
            if (changed) scheduleFlush();
          } catch { /* Ignore malformed timeline metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "tool") {
          try {
            const next = mergeToolEvent(toolsBuf, JSON.parse(data) as ToolEvent);
            if (next !== toolsBuf) { toolsBuf = next; streamedTools = next; scheduleFlush(); }
          } catch { /* Ignore malformed tool metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "consent") {
          try { pendingConsent = JSON.parse(data) as Omit<ToolConsent, "requestId" | "targetMessageId" | "conversationId">; }
          catch { pendingConsent = null; }
          eventName = "message"; return;
        }
        if (eventName === "action_approval") {
          try { pendingActionApproval = JSON.parse(data) as AgentActionApproval; } catch { pendingActionApproval = null; }
          eventName = "message"; return;
        }
        if (eventName === "state_changed") {
          stateChanged = true;
          try { stateChangedConversationId = (JSON.parse(data) as { conversationId?: string | null }).conversationId ?? null; }
          catch { stateChangedConversationId = null; }
          eventName = "message"; return;
        }
        if (eventName === "download") {
          try { pendingDownloadAction = JSON.parse(data) as BrowserDownloadAction; } catch { pendingDownloadAction = null; }
          eventName = "message"; return;
        }
        if (eventName === "error") {
          try { streamError = (JSON.parse(data) as { error?: string }).error?.slice(0, 300) ?? "AI 回覆串流失敗，請重試。"; }
          catch { streamError = "AI 回覆串流失敗，請重試。"; }
          eventName = "message"; return;
        }
        try {
          const chunk = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string } }> };
          const text = chunk.choices?.[0]?.delta?.content ?? "";
          if (text) {
            answer = isApprovalResume && !resumeHasBody ? text : answer + text;
            resumeHasBody = true;
            streamedAnswer = answer;
            scheduleFlush();
          }
        } catch { /* Ignore non-JSON provider events. */ }
        eventName = "message";
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer) handleLine(buffer);
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n");
        buffer = parts.pop() ?? "";
        for (const line of parts) handleLine(line);
        if (streamError) throw new ApiError(streamError);
      }
      if (streamError) throw new ApiError(streamError);
      if (!sawDone || (!completed && !pendingConsent && !pendingActionApproval)) {
        throw new ApiError("AI 回覆串流意外中斷，未收到完成或暫停訊號。");
      }

      streamBatch.flush();
      const consentToResolve = pendingConsent as Omit<ToolConsent, "requestId" | "targetMessageId" | "conversationId"> | null;
      const actionToResolve = pendingActionApproval as AgentActionApproval | null;
      if (consentToResolve) {
        writeChatTransientMessage(context, { ...context.message, content: answer, sources, activity: "等待本輪授權", pending_consent: {
            ...consentToResolve, requestId, targetMessageId: replyToMessageId ?? requestId, conversationId: targetConversation!.id
          }, tools: toolsBuf.length ? [...toolsBuf] : undefined, timeline: timelineBuf.length ? [...timelineBuf] : undefined,
            has_reasoning: reasoningChunks.length > 0, pending_request_id: requestId });
        if (conversationIdRef.current === targetConversation.id && workspaceIdRef.current === context.workspaceId) {
          setConversationUsage((current) => mergeConversationUsage(current, callUsage));
        }
        return;
      }
      if (actionToResolve) {
        writeChatTransientMessage(context, { ...context.message, content: answer, sources, activity: "等待操作確認", pending_action_approval: actionToResolve,
            tools: toolsBuf.length ? [...toolsBuf] : undefined, timeline: timelineBuf.length ? [...timelineBuf] : undefined,
            has_reasoning: reasoningChunks.length > 0, pending_request_id: requestId });
        if (conversationIdRef.current === targetConversation.id && workspaceIdRef.current === context.workspaceId) {
          setConversationUsage((current) => mergeConversationUsage(current, callUsage));
        }
        return;
      }
      const finalAnswer = answer || (proposalData ? "已建立筆記修改提案。請檢視差異並手動套用。" : "模型沒有產生文字回覆。");
      const finalReasoning = reasoningChunks.join("").slice(-20000);
      const assistantId = completedMessageId!;
      const priorVariants = context.message.variants ?? [];
      const entry: Message = { id: assistantId, role: "assistant", content: finalAnswer, sources,
        proposal_json: proposalData ? JSON.stringify(proposalData) : null, usage: callUsage, context_summary: contextSummary,
        download_action: pendingDownloadAction ?? undefined,
        activity: "完成", reasoning: finalReasoning || undefined, has_reasoning: Boolean(finalReasoning), tools: toolsBuf.length ? [...toolsBuf] : undefined,
        timeline: timelineBuf.length ? [...timelineBuf] : undefined,
        pending_request_id: undefined,
        reply_to_message_id: anchor, created_at: nowIso };
      context.message = entry;
      chatTransientMessages.current.set(targetConversation.id, { message: entry, previousSelectedReplyId: context.previousSelectedReplyId });
      if (workspaceIdRef.current === context.workspaceId && loginGenerationRef.current === context.loginGeneration
        && activeCacheScopeRef.current === context.cacheScope && conversationIdRef.current === targetConversation.id) {
        setMessages((current) => showCompletedVariant(current, anchor, optimisticAssistantId, entry, priorVariants));
        setConversationUsage((current) => mergeConversationUsage(current, callUsage));
      }
      pendingPreviousAnswers.current.delete(optimisticAssistantId);
      if (workspaceIdRef.current === context.workspaceId && loginGenerationRef.current === context.loginGeneration
        && activeCacheScopeRef.current === context.cacheScope) {
        setConversations((current) => current.map((conversation) => (
          conversation.id === targetConversation!.id && (conversation.title === "新對話" || conversation.title === "筆記對話")
            ? { ...conversation, title: content.slice(0, 32) } : conversation
        )));
      }
      if (handoffForRequest?.requestId === requestId && activeChatContext.current === context) setAgentImportHandoff(null);
      if (stateChanged && activeChatContext.current === context && workspaceIdRef.current === context.workspaceId
        && loginGenerationRef.current === context.loginGeneration && activeCacheScopeRef.current === context.cacheScope) {
        await loadBootstrap().catch(() => null);
        if (stateChangedConversationId === targetConversation.id && conversationIdRef.current === targetConversation.id) {
          const historyRequest = ++conversationHistoryRequest.current;
          const refreshedConversationMessages = await api<{ messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(
            `/api/conversations/${encodeURIComponent(targetConversation.id)}`).catch(() => null);
          if (refreshedConversationMessages && conversationIdRef.current === targetConversation.id
            && conversationHistoryRequest.current === historyRequest) {
            const refreshed = attachMessageUsage(refreshedConversationMessages.messages, refreshedConversationMessages.usage ?? []);
            setMessages(mergeLoadedChatMessages(targetConversation.id, refreshed));
            setConversationUsage(refreshedConversationMessages.usage ?? []);
            setConversationPage(refreshedConversationMessages.page ?? { hasOlder: false, olderCursor: null });
          }
        }
      }
    } catch (cause) {
      streamBatch?.cancel();
      const isActiveRequest = activeChatRequest.current === requestId && activeChatContext.current === context;
      const identityValid = workspaceIdRef.current === context.workspaceId && loginGenerationRef.current === context.loginGeneration
        && activeCacheScopeRef.current === context.cacheScope;
      const aborted = cause instanceof Error && cause.name === "AbortError";
      const interrupted = isActiveRequest && identityValid && (streamedAnswer || streamedTools.length || streamedTimeline.length) ? {
        ...context.message,
        id: optimisticAssistantId, role: "assistant" as const, content: streamedAnswer,
        activity: aborted ? "回答已停止" : "回答中斷", tools: streamedTools, timeline: streamedTimeline,
        reasoning: streamedReasoning || undefined,
        pending_request_id: undefined,
        reply_to_message_id: anchor, created_at: nowIso,
        pending_consent: undefined, pending_action_approval: undefined
      } satisfies Message : null;
      if (isActiveRequest && identityValid && targetConversation) {
        if (interrupted) {
          context.message = interrupted;
          chatTransientMessages.current.set(targetConversation.id, { message: interrupted,
            previousSelectedReplyId: context.previousSelectedReplyId });
        } else chatTransientMessages.current.delete(targetConversation.id);
      }
      let reconciled = false;
      if (isActiveRequest && identityValid && interrupted && conversationIdRef.current === targetConversation.id) {
        try {
          const snapshot = await api<{ messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(`/api/conversations/${targetConversation.id}`);
          if (activeChatRequest.current === requestId && activeChatContext.current === context
            && workspaceIdRef.current === context.workspaceId && conversationIdRef.current === targetConversation.id) {
            const refreshedMessages = attachMessageUsage(snapshot.messages, snapshot.usage ?? []);
            setMessages(mergeLoadedChatMessages(targetConversation.id, refreshedMessages));
            setConversationUsage(snapshot.usage ?? []);
            setConversationPage(snapshot.page ?? { hasOlder: false, olderCursor: null });
            reconciled = true;
          }
        } catch { /* Keep the optimistic fallback if the refresh also fails. */ }
      }
      if (isActiveRequest && identityValid && conversationIdRef.current === targetConversation.id && !reconciled) {
        setMessages((current) => {
          if (interrupted) return mergeInterruptedAssistant(current, interrupted, context.previousSelectedReplyId);
          const pending = current.find((message) => message.id === optimisticAssistantId);
          if (!pending) return current;
          const prior = pendingPreviousAnswers.current.get(optimisticAssistantId);
          if (prior) {
            return current.map((message) => message.id === optimisticAssistantId
              ? { ...prior, variants: pending.variants, variant_ids: pending.variant_ids, variant_index: pending.variant_index }
              : message);
          }
          return current.filter((message) => message.id !== optimisticAssistantId);
        });
      }
      if (isActiveRequest && cause instanceof TypeError && navigator.onLine) { redirectToAccess(); return; }
      const message = aborted ? "已停止產生回覆。原始訊息仍保留。" : cause instanceof Error ? cause.message : "AI 回覆失敗";
      if (isActiveRequest && identityValid && conversationIdRef.current === targetConversation.id) {
        if (isAccessFailure(message)) setAccessBlocked(true);
        else setChatError(message);
      }
    } finally {
      streamBatch?.cancel();
      pendingPreviousAnswers.current.delete(optimisticAssistantId);
      if (activeChatRequest.current === requestId) {
        activeChatRequest.current = null;
        activeChatConversationId.current = null;
        chatAbort.current = null;
        activeChatContext.current = context;
        setChatRequestOwner(null);
        setChatLoading(false);
      }
      if (mayWriteNotes && workspaceIdRef.current === context.workspaceId && loginGenerationRef.current === context.loginGeneration
        && activeCacheScopeRef.current === context.cacheScope) {
        await invalidateNotes(undefined, true);
        if (workspaceIdRef.current === context.workspaceId && loginGenerationRef.current === context.loginGeneration
          && activeCacheScopeRef.current === context.cacheScope) await loadCompleteNotes(context.workspaceId, true).catch(() => null);
      }
    }
  }, [agentImportHandoff, chatInput, conversations, discardActiveChat, fail, hasDirtyDraft, messages, mobilePanel, preNotesEnabled, preWebEnabled,
    invalidateNotes, loadBootstrap, loadCompleteNotes, mergeLoadedChatMessages, modelCatalog, requireSaved, selectedConversation, selectedNote, selectedWorkspace,
    settingsOpen, settingsTab, workspaceId, writeChatTransientMessage]);

  const stopChat = useCallback(() => chatAbort.current?.abort(), []);

  const rollbackMessage = useCallback(async (message: Message) => {
    if (chatLoading || !selectedConversation || message.role !== "user") return;
    const ok = await dialogs.confirm({
      title: "回退對話",
      description: "將保留這則使用者訊息，並永久刪除它的回答版本與後續所有訊息。已發生的 AI 用量紀錄會保留。",
      confirmLabel: "回退並刪除後續", tone: "danger"
    });
    if (!ok) return;
    try {
      await api(`/api/conversations/${selectedConversation.id}/messages/${message.id}/rollback`, { method: "POST", body: "{}" });
      setMessages((current) => current.slice(0, current.findIndex((item) => item.id === message.id) + 1)
        .map((item) => item.id === message.id ? { ...item, selected_reply_id: null, variant_ids: undefined, variant_index: undefined, variants: undefined } : item));
      setReasoningState({});
      toast({ tone: "success", title: "已回退至指定訊息" });
    } catch (cause) { setChatError(cause instanceof Error ? cause.message : "回退訊息失敗"); }
  }, [chatLoading, dialogs, selectedConversation, toast]);

  const editMessage = useCallback(async (message: Message) => {
    if (chatLoading || !selectedConversation || message.role !== "user") return;
    const content = await dialogs.prompt({ title: "編輯訊息", label: "訊息內容", initialValue: message.content,
      multiline: true, maxLength: 20000 });
    if (content === null || content.trim() === message.content.trim()) return;
    const ok = await dialogs.confirm({ title: "編輯並重新產生", description: "這會刪除此訊息的舊回答版本與後續所有訊息，並以新內容重新產生回答。已發生的 AI 用量紀錄會保留。",
      confirmLabel: "編輯並重新產生", tone: "danger" });
    if (!ok) return;
    try {
      const result = await api<{ content: string }>(`/api/conversations/${selectedConversation.id}/messages/${message.id}/edit`, {
        method: "PATCH", body: JSON.stringify({ content })
      });
      setMessages((current) => current.slice(0, current.findIndex((item) => item.id === message.id) + 1)
        .map((item) => item.id === message.id ? { ...item, content: result.content, selected_reply_id: null } : item));
      setReasoningState({});
      await sendMessage({ retry: result.content, replyToMessageId: message.id });
    } catch (cause) { setChatError(cause instanceof Error ? cause.message : "編輯訊息失敗"); }
  }, [chatLoading, dialogs, selectedConversation, sendMessage]);

  const selectAnswerVariant = useCallback(async (message: Message, index: number) => {
    if (chatLoading || !selectedConversation || !message.reply_to_message_id) return;
    const summary = message.variants?.[index];
    if (!summary || switchingVariant) return;
    const targetConversationId = selectedConversation.id;
    const parentId = message.reply_to_message_id;
    setSwitchingVariant(parentId);
    try {
      const fullVariant = await loadAndSelectVariant(api, targetConversationId, parentId, summary);
      if (conversationIdRef.current !== targetConversationId) return;
      setMessages((current) => current.map((item) => item.role === "assistant" && item.reply_to_message_id === parentId
        ? { ...fullVariant, variants: message.variants, variant_ids: message.variant_ids, variant_index: index,
          has_reasoning: summary.has_reasoning } : item));
    } catch (cause) { setChatError(cause instanceof Error ? cause.message : "切換回答版本失敗"); }
    finally { setSwitchingVariant((current) => current === parentId ? null : current); }
  }, [chatLoading, selectedConversation, switchingVariant]);

  return { sourceBusy, withSourceConversation, rollbackMessage, editMessage, selectAnswerVariant, sendMessage, stopChat };
}
