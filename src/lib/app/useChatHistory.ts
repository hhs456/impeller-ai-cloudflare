import { useCallback, useEffect } from "react";
import { api } from "../api";
import { mergeOlderMessages, resolveChatFollowState } from "../chat-state";
import { attachMessageUsage } from "../chat-messages";
import { parseSourceIds } from "../utils";
import type { AiCallUsage, Conversation, ConversationPage, Message } from "../types";
import type { useAppState } from "./useAppState";

export function useChatHistory(appState: Pick<ReturnType<typeof useAppState>,
    "conversationIdRef" | "conversationHistoryRequest" | "setLoadingOlder" | "setChatError" |
    "conversationId" | "setMessages" | "setConversationUsage" | "setConversationPage" |
    "setMessagesReadyConversationId" | "setReasoningState" | "mergeLoadedChatMessages" |
    "setSelectedSources" | "messagesViewport" | "previousChatScrollTop" | "chatNearBottomRef" |
    "chatFollowPausedByUser" | "chatScrollIntent" | "setChatNearBottom" | "setChatHasOverflow" |
    "messages" | "suppressAutoScroll" | "chatRestorePendingRef" | "messagesReadyConversationId" |
    "messagesEnd" | "chatLoading" | "conversationPage" | "loadingOlder" | "reasoningState" |
    "selectedConversation">) {
  const { conversationIdRef, conversationHistoryRequest, setLoadingOlder, setChatError, conversationId,
    setMessages, setConversationUsage, setConversationPage, setMessagesReadyConversationId,
    setReasoningState, mergeLoadedChatMessages, setSelectedSources, messagesViewport,
    previousChatScrollTop, chatNearBottomRef, chatFollowPausedByUser, chatScrollIntent,
    setChatNearBottom, setChatHasOverflow, messages, suppressAutoScroll, chatRestorePendingRef,
    messagesReadyConversationId, messagesEnd, chatLoading, conversationPage, loadingOlder,
    reasoningState, selectedConversation } = appState;

  useEffect(() => {
    const historyRequest = ++conversationHistoryRequest.current;
    setLoadingOlder(false);
    setChatError("");
    if (!conversationId) {
      setMessages([]); setConversationUsage([]); setConversationPage({ hasOlder: false, olderCursor: null });
      setMessagesReadyConversationId("");
      setReasoningState({}); return;
    }
    const currentConversationId = conversationId;
    let active = true;
    void api<{ conversation: Conversation; messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(`/api/conversations/${conversationId}`)
      .then(({ conversation, messages: result, usage, page }) => {
        if (!active || conversationIdRef.current !== currentConversationId
          || conversationHistoryRequest.current !== historyRequest) return;
        const calls = (usage ?? []) as AiCallUsage[];
        const loadedMessages = mergeLoadedChatMessages(currentConversationId, attachMessageUsage(result, calls));
        setMessages(loadedMessages);
        setMessagesReadyConversationId(currentConversationId);
        setConversationUsage(calls);
        setConversationPage(page ?? { hasOlder: false, olderCursor: null });
        setReasoningState({});
        setSelectedSources(parseSourceIds(conversation.source_workspace_ids));
      })
      .catch((cause: unknown) => {
        if (active && conversationIdRef.current === currentConversationId
          && conversationHistoryRequest.current === historyRequest) setChatError(cause instanceof Error ? cause.message : "載入對話失敗");
      });
    return () => { active = false; };
  }, [conversationId, mergeLoadedChatMessages]);

  useEffect(() => {
    const viewport = messagesViewport.current;
    if (!viewport) return;
    let intentTimer = 0;
    previousChatScrollTop.current = viewport.scrollTop;
    const onScroll = () => {
      const top = viewport.scrollTop;
      const remaining = viewport.scrollHeight - viewport.clientHeight - top;
      const nextFollowState = resolveChatFollowState(chatNearBottomRef.current, chatFollowPausedByUser.current,
        chatScrollIntent.current, top, previousChatScrollTop.current, remaining);
      const nearBottom = nextFollowState.following;
      chatFollowPausedByUser.current = nextFollowState.pausedByUser;
      if (chatScrollIntent.current) {
        window.clearTimeout(intentTimer);
        intentTimer = 0;
        chatScrollIntent.current = false;
      }
      if (chatNearBottomRef.current !== nearBottom) {
        chatNearBottomRef.current = nearBottom;
        setChatNearBottom(nearBottom);
      }
      setChatHasOverflow((current) => current === (viewport.scrollHeight > viewport.clientHeight + 1)
        ? current : viewport.scrollHeight > viewport.clientHeight + 1);
      previousChatScrollTop.current = top;
    };
    const onScrollInput = () => {
      chatScrollIntent.current = true;
      window.clearTimeout(intentTimer);
      intentTimer = window.setTimeout(() => { chatScrollIntent.current = false; }, 120);
    };
    const onPointerDown = (event: PointerEvent) => { if (event.target === viewport) onScrollInput(); };
    const onPointerMove = (event: PointerEvent) => { if (event.buttons) onScrollInput(); };
    const onKeyDown = (event: KeyboardEvent) => {
      if (["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) onScrollInput();
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    viewport.addEventListener("wheel", onScrollInput, { passive: true });
    viewport.addEventListener("touchmove", onScrollInput, { passive: true });
    viewport.addEventListener("keydown", onKeyDown);
    viewport.addEventListener("pointerdown", onPointerDown);
    viewport.addEventListener("pointermove", onPointerMove);
    onScroll();
    return () => {
      viewport.removeEventListener("scroll", onScroll);
      viewport.removeEventListener("wheel", onScrollInput);
      viewport.removeEventListener("touchmove", onScrollInput);
      viewport.removeEventListener("keydown", onKeyDown);
      viewport.removeEventListener("pointerdown", onPointerDown);
      viewport.removeEventListener("pointermove", onPointerMove);
      window.clearTimeout(intentTimer);
    };
  }, [conversationId]);

  useEffect(() => {
    const viewport = messagesViewport.current;
    if (viewport) setChatHasOverflow(viewport.scrollHeight > viewport.clientHeight + 1);
  }, [messages]);

  useEffect(() => {
    if (suppressAutoScroll.current) { suppressAutoScroll.current = false; return; }
    if (chatRestorePendingRef.current) {
      if (messagesReadyConversationId !== conversationIdRef.current) return;
      chatRestorePendingRef.current = false;
      return;
    }
    if (!chatNearBottomRef.current) return;
    const viewport = messagesViewport.current;
    if (viewport) viewport.scrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    else messagesEnd.current?.scrollIntoView({ behavior: chatLoading ? "auto" : "smooth", block: "end" });
  }, [chatLoading, messages, messagesReadyConversationId]);

  const jumpToChatBottom = useCallback(() => {
    const viewport = messagesViewport.current;
    if (!viewport) return;
    viewport.scrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    previousChatScrollTop.current = viewport.scrollTop;
    chatScrollIntent.current = false;
    chatFollowPausedByUser.current = false;
    chatNearBottomRef.current = true;
    setChatNearBottom(true);
  }, []);

  const loadOlderMessages = useCallback(async () => {
    if (!conversationId || !conversationPage.hasOlder || !conversationPage.olderCursor || loadingOlder) return;
    const targetConversationId = conversationId;
    const viewport = messagesViewport.current;
    const previousHeight = viewport?.scrollHeight ?? 0;
    const previousTop = viewport?.scrollTop ?? 0;
    setLoadingOlder(true);
    try {
      const params = new URLSearchParams({ before: conversationPage.olderCursor });
      const result = await api<{ messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(
        `/api/conversations/${encodeURIComponent(targetConversationId)}?${params}`);
      if (conversationIdRef.current !== targetConversationId) return;
      const calls = result.usage ?? [];
      const older = attachMessageUsage(result.messages, calls);
      suppressAutoScroll.current = true;
      setMessages((current) => mergeOlderMessages(current, older));
      setConversationUsage(calls);
      setConversationPage(result.page ?? { hasOlder: false, olderCursor: null });
      requestAnimationFrame(() => {
        if (conversationIdRef.current !== targetConversationId || !messagesViewport.current) return;
        messagesViewport.current.scrollTop = previousTop + (messagesViewport.current.scrollHeight - previousHeight);
      });
    } catch (cause) {
      if (conversationIdRef.current === targetConversationId) setChatError(cause instanceof Error ? cause.message : "載入較舊訊息失敗");
    } finally {
      if (conversationIdRef.current === targetConversationId) setLoadingOlder(false);
    }
  }, [conversationId, conversationPage, loadingOlder]);

  const loadMessageReasoning = useCallback(async (messageId: string, pendingRequestId?: string) => {
    const current = reasoningState[messageId];
    if (!selectedConversation || current?.status === "loaded" || current?.status === "loading") return;
    const targetConversationId = selectedConversation.id;
    setReasoningState((state) => ({ ...state, [messageId]: { status: "loading" } }));
    try {
      const reasoningPath = pendingRequestId
        ? `/api/conversations/${encodeURIComponent(targetConversationId)}/pending/${encodeURIComponent(pendingRequestId)}/reasoning`
        : `/api/conversations/${encodeURIComponent(targetConversationId)}/messages/${encodeURIComponent(messageId)}/reasoning`;
      const result = await api<{ reasoning: string }>(reasoningPath);
      if (conversationIdRef.current === targetConversationId) setReasoningState((state) => ({ ...state, [messageId]: { status: "loaded", text: result.reasoning } }));
    } catch (cause) {
      if (conversationIdRef.current === targetConversationId) setReasoningState((state) => ({ ...state, [messageId]: {
        status: "error", error: cause instanceof Error ? cause.message : "載入推理內容失敗"
      } }));
    }
  }, [reasoningState, selectedConversation]);

  return { jumpToChatBottom, loadOlderMessages, loadMessageReasoning };
}
