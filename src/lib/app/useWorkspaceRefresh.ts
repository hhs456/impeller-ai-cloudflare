import { useCallback } from "react";
import { api } from "../api";
import { attachMessageUsage } from "../chat-messages";
import type { AiCallUsage, ConversationPage, Message } from "../types";
import type { useAppState } from "./useAppState";
import type { useNoteCache } from "./useNoteCache";

export function useWorkspaceRefresh(appState: Pick<ReturnType<typeof useAppState>,
    "loadBootstrap" | "refreshModelCatalog" | "toast" | "workspaceId" | "workspaceIdRef" | "fail" |
    "canonicalNotesRef" | "noteIdRef" | "conversationIdRef" | "conversationHistoryRequest" |
    "conversationId" | "setMessages" | "setConversationUsage" | "setConversationPage" |
    "setReasoningState" | "mergeLoadedChatMessages" | "versionRef" | "modelCatalog">,
  noteCache: Pick<ReturnType<typeof useNoteCache>,
    "loadCompleteNotes" | "reconcileNotes">) {
  const { loadBootstrap, refreshModelCatalog, toast, workspaceId, workspaceIdRef, fail, canonicalNotesRef,
    noteIdRef, conversationIdRef, conversationHistoryRequest, conversationId, setMessages,
    setConversationUsage, setConversationPage, setReasoningState, mergeLoadedChatMessages, versionRef,
    modelCatalog } = appState;
  const { loadCompleteNotes, reconcileNotes } = noteCache;

  const refreshWorkspace = useCallback(async () => {
    const requestedWorkspaceId = workspaceId;
    const requestedConversationId = conversationId;
    const historyRequest = ++conversationHistoryRequest.current;
    try {
      const data = await loadBootstrap();
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      if (requestedWorkspaceId) {
        const requestedNoteId = noteIdRef.current;
        const requestedVersion = versionRef.current;
        await loadCompleteNotes(requestedWorkspaceId, true);
        if (workspaceIdRef.current !== requestedWorkspaceId) return;
        if (noteIdRef.current === requestedNoteId && versionRef.current === requestedVersion) {
          reconcileNotes(canonicalNotesRef.current ?? [], requestedNoteId, requestedVersion);
        }
      }
      if (requestedConversationId && conversationIdRef.current === requestedConversationId
        && conversationHistoryRequest.current === historyRequest) {
        const result = await api<{ messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(`/api/conversations/${requestedConversationId}`);
        if (conversationIdRef.current !== requestedConversationId || conversationHistoryRequest.current !== historyRequest) return;
        setMessages(mergeLoadedChatMessages(requestedConversationId,
          attachMessageUsage(result.messages, result.usage ?? [])));
        setConversationUsage(result.usage ?? []);
        setConversationPage(result.page ?? { hasOlder: false, olderCursor: null });
        setReasoningState({});
      }
      if (workspaceIdRef.current !== requestedWorkspaceId || conversationIdRef.current !== requestedConversationId) return;
      if ((data.settings.credentials.openrouter.available || data.settings.credentials.openrouter.configured) && !modelCatalog.length) void refreshModelCatalog();
      toast({ tone: "success", title: import.meta.env.MODE === "native" ? "已重新載入本機資料" : "已同步最新資料" });
    } catch (cause) { void fail(cause, "重新載入資料失敗"); }
  }, [conversationId, fail, loadBootstrap, loadCompleteNotes, mergeLoadedChatMessages, modelCatalog.length, reconcileNotes, refreshModelCatalog, toast, workspaceId]);

  return { refreshWorkspace };
}
