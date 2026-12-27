import { useCallback } from "react";
import { ApiError, api } from "../api";
import { parseSourceIds } from "../utils";
import type { Bootstrap, Conversation, ManualMoveKind, ManualMovePreview, Note } from "../types";
import type { useAppState } from "./useAppState";
import type { useNoteCache } from "./useNoteCache";
import type { useNoteSaving } from "./useNoteSaving";
import type { useNavigation } from "./useNavigation";

export function useConversationActions(appState: Pick<ReturnType<typeof useAppState>,
    "loadBootstrap" | "toast" | "workspaceId" | "workspaceIdRef" | "fail" | "setNotes" | "noteIdRef" |
    "preferredMoveConversationId" | "conversations" | "setConversationId" | "notes" | "setChatError" |
    "setSelectedSources" | "selectedConversation" | "versionRef" | "setSaveState" | "setEditorMode" |
    "setConflictMessage" | "setBootstrap" | "dialogs" | "selectedWorkspace" | "setConversations" |
    "manualMoveRequest" | "setManualMove" | "manualMove" | "selectedSources" | "chatTransientMessages">,
  noteCache: Pick<ReturnType<typeof useNoteCache>,
    "loadCompleteNotes" | "mutateNotes">,
  noteSaving: Pick<ReturnType<typeof useNoteSaving>,
    "guardDraft">,
  navigation: Pick<ReturnType<typeof useNavigation>,
    "navigateWorkspace" | "abortActiveChat" | "selectNote">) {
  const { loadBootstrap, toast, workspaceId, workspaceIdRef, fail, setNotes, noteIdRef,
    preferredMoveConversationId, conversations, setConversationId, notes, setChatError,
    setSelectedSources, selectedConversation, versionRef, setSaveState, setEditorMode,
    setConflictMessage, setBootstrap, dialogs, selectedWorkspace, setConversations, manualMoveRequest,
    setManualMove, manualMove, selectedSources, chatTransientMessages } = appState;
  const { loadCompleteNotes, mutateNotes } = noteCache;
  const { guardDraft } = noteSaving;
  const { navigateWorkspace, abortActiveChat, selectNote } = navigation;

  const newConversation = useCallback(async () => {
    if (!workspaceId) return;
    try {
      const result = await api<{ conversation: Conversation }>("/api/conversations", { method: "POST", body: JSON.stringify({ workspaceId }) });
      setConversations((current) => [result.conversation, ...current]);
      setConversationId(result.conversation.id);
      setChatError("");
      setSelectedSources(parseSourceIds(result.conversation.source_workspace_ids));
      return result.conversation.id;
    } catch (cause) { void fail(cause, "建立對話失敗"); }
  }, [fail, toast, workspaceId]);

  const selectConversation = useCallback(async (next: string) => {
    const target = conversations.find((item) => item.id === next);
    if (target?.note_id) {
      const note = notes.find((item) => item.id === target.note_id);
      if (note) { await selectNote(note); return; }
    }
    setConversationId(next);
  }, [conversations, notes, selectNote]);

  const closeManualMove = useCallback(() => {
    manualMoveRequest.current++;
    setManualMove(null);
  }, []);

  const openManualMove = useCallback(async (kind: ManualMoveKind, itemId: string) => {
    if (!selectedWorkspace) return;
    manualMoveRequest.current++;
    setManualMove({ kind, itemId, sourceWorkspaceId: selectedWorkspace.id, targetWorkspaceId: "",
      preview: null, loading: false, busy: false, error: "" });
  }, [selectedWorkspace]);

  const previewManualMove = useCallback(async (targetWorkspaceId: string) => {
    const current = manualMove;
    if (!current) return;
    if (!targetWorkspaceId) {
      setManualMove((state) => state ? { ...state, targetWorkspaceId, preview: null, loading: false, error: "" } : state);
      return;
    }
    const requestId = ++manualMoveRequest.current;
    setManualMove((state) => state ? { ...state, targetWorkspaceId, preview: null, loading: true, error: "" } : state);
    try {
      const preview = await api<ManualMovePreview>("/api/workspace-moves/preview", {
        method: "POST", body: JSON.stringify({ kind: current.kind, itemId: current.itemId,
          sourceWorkspaceId: current.sourceWorkspaceId, targetWorkspaceId })
      });
      if (manualMoveRequest.current === requestId) setManualMove((state) => state
        ? { ...state, targetWorkspaceId, preview, loading: false, error: "" } : state);
    } catch (cause) {
      if (manualMoveRequest.current === requestId) setManualMove((state) => state
        ? { ...state, targetWorkspaceId, preview: null, loading: false,
          error: cause instanceof Error ? cause.message : "載入移動預覽失敗。" } : state);
    }
  }, [manualMove]);

  const executeManualMove = useCallback(async () => {
    const current = manualMove;
    if (!current?.preview || current.busy || current.loading) return;
    const preview = current.preview;
    const base = versionRef.current;
    const previewRequest = manualMoveRequest.current;
    const proceed = await guardDraft();
    if (!proceed?.() || current.sourceWorkspaceId !== workspaceIdRef.current || previewRequest !== manualMoveRequest.current) return;
    if (base !== versionRef.current) {
      await previewManualMove(current.targetWorkspaceId);
      if (proceed() && current.sourceWorkspaceId === workspaceIdRef.current && previewRequest === manualMoveRequest.current) {
        setManualMove((state) => state ? { ...state, error: "草稿已儲存，請檢閱更新後的影響再確認移動。" } : state);
      }
      return;
    }

    const requestId = ++manualMoveRequest.current;
    setManualMove((state) => state ? { ...state, busy: true, error: "" } : state);
    try {
      const affectedWorkspaces = current.kind === "note"
        ? [current.sourceWorkspaceId, current.targetWorkspaceId] : [];
      const sendMove = () => api<{ note: Note | null; conversation: Conversation | null }>("/api/workspace-moves", {
        method: "POST", body: JSON.stringify({ kind: current.kind, itemId: current.itemId,
          sourceWorkspaceId: current.sourceWorkspaceId, targetWorkspaceId: current.targetWorkspaceId,
          expectedVersion: preview.snapshot.version, snapshot: preview.snapshot })
      });
      const result = affectedWorkspaces.length ? await mutateNotes(affectedWorkspaces, sendMove, false) : await sendMove();
      if (result.conversation) {
        setConversations((items) => items.map((item) => item.id === result.conversation!.id ? result.conversation! : item));
      }
      if (result.note) {
        const moved = result.note;
        if (workspaceIdRef.current === current.sourceWorkspaceId && noteIdRef.current !== moved.id) {
          setNotes((items) => items.filter((item) => item.id !== moved.id));
        } else if (noteIdRef.current === moved.id && !proceed()) {
          setSaveState("conflict");
          setEditorMode("edit");
          setConflictMessage("遠端筆記已移至其他工作區。這份草稿仍保留，可另存副本或重新載入。");
        }
        setBootstrap((data) => data ? { ...data, workspaces: data.workspaces.map((workspace) => workspace.id === current.sourceWorkspaceId
          ? { ...workspace, note_count: Math.max(0, (workspace.note_count ?? 1) - 1) }
          : workspace.id === current.targetWorkspaceId ? { ...workspace, note_count: (workspace.note_count ?? 0) + 1 } : workspace) } : data);
      }
      let refreshedBootstrap: Bootstrap | undefined;
      try { refreshedBootstrap = await loadBootstrap(); }
      catch { toast({ tone: "warning", title: "資料已移動", detail: "工作區清單重新載入失敗，已保留本機移動結果。" }); }
      if (proceed()) {
        if (result.conversation) preferredMoveConversationId.current = result.conversation.id;
        await navigateWorkspace(current.targetWorkspaceId, "push", result.conversation?.id ?? null, refreshedBootstrap);
        setConversationId(result.conversation?.id ?? "");
      } else if (result.note && workspaceIdRef.current === current.sourceWorkspaceId) {
        await loadCompleteNotes(current.sourceWorkspaceId, true).catch(() => null);
      }
      setManualMove(null);
      const itemName = result.note?.path ?? result.conversation?.title ?? current.itemId;
      toast({ tone: "success", title: "已移至其他工作區", detail: `${itemName} → ${preview.targetWorkspace.name}` });
    } catch (cause) {
      if (current.kind === "note" && workspaceIdRef.current === current.sourceWorkspaceId) {
        await loadCompleteNotes(current.sourceWorkspaceId, true).catch(() => null);
      }
      if (manualMoveRequest.current === requestId) setManualMove((state) => state ? {
        ...state, busy: false, preview: cause instanceof ApiError && cause.status === 409 ? null : state.preview,
        error: cause instanceof Error ? cause.message : "移動失敗，請重新預覽。"
      } : state);
    }
  }, [guardDraft, loadBootstrap, loadCompleteNotes, manualMove, mutateNotes, navigateWorkspace, previewManualMove, toast]);

  const updateConversation = useCallback(async (patch: Record<string, unknown>) => {
    if (!selectedConversation) return;
    try {
      const result = await api<{ conversation: Conversation }>(`/api/conversations/${selectedConversation.id}`, {
        method: "PATCH", body: JSON.stringify({ sourceWorkspaceIds: selectedSources, ...patch })
      });
      setConversations((current) => current.map((conversation) => (conversation.id === result.conversation.id ? result.conversation : conversation)));
    } catch (cause) { void fail(cause, "更新對話設定失敗"); }
  }, [fail, selectedConversation, selectedSources]);

  const renameConversation = useCallback(async () => {
    if (!selectedConversation || selectedConversation.note_id) return;
    const title = await dialogs.prompt({ title: "重新命名對話", label: "對話名稱", initialValue: selectedConversation.title, maxLength: 100 });
    if (!title || title === selectedConversation.title) return;
    await updateConversation({ title });
  }, [dialogs, selectedConversation, updateConversation]);

  const editConversationSubtitle = useCallback(async () => {
    if (!selectedConversation?.note_id) return;
    const current = selectedConversation.subtitle ?? "";
    const subtitle = await dialogs.prompt({ title: "編輯筆記對話副標題", label: "副標題", initialValue: current, maxLength: 120 });
    if (subtitle === null || subtitle === undefined || subtitle === current) return;
    await updateConversation({ subtitle });
  }, [dialogs, selectedConversation, updateConversation]);

  const deleteConversation = useCallback(async () => {
    if (!selectedConversation) return;
    const ok = await dialogs.confirm({
      title: `刪除對話「${selectedConversation.title}」`,
      description: "對話與其訊息會永久移除，建議先匯出聊天記錄。",
      confirmLabel: "刪除對話", tone: "danger"
    });
    if (!ok) return;
    abortActiveChat(selectedConversation.id);
    chatTransientMessages.current.delete(selectedConversation.id);
    try {
      await api<{ ok: true }>(`/api/conversations/${selectedConversation.id}`, { method: "DELETE" });
      setConversations((current) => current.filter((conversation) => conversation.id !== selectedConversation.id));
      setConversationId("");
      toast({ tone: "success", title: "對話已刪除" });
    } catch (cause) { void fail(cause, "刪除對話失敗"); }
  }, [abortActiveChat, dialogs, fail, selectedConversation, toast]);

  return { newConversation, selectConversation, renameConversation, editConversationSubtitle,
    deleteConversation, updateConversation, openManualMove, previewManualMove, executeManualMove,
    closeManualMove };
}
