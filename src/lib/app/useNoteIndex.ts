import { useCallback, useEffect, useMemo, useRef } from "react";
import { api } from "../api";
import { mergeEmbeddingStatuses } from "../chat-state";
import type { Conversation } from "../types";
import { getNoteCacheGeneration, writeNoteSnapshot } from "../note-cache";
import type { useAppState } from "./useAppState";
import { type Backlink, INDEX_RETRY_MS } from "./shared";

export function useNoteIndex(appState: Pick<ReturnType<typeof useAppState>,
    "settingsOpen" | "dialogs" | "setSettingsTab" | "setSettingsOpen" | "openrouterReady" | "versionRef" | "hasDirtyDraft" |
    "workspaceId" | "workspaceIdRef" | "tagRefresh" | "fail" | "setNotes" | "notesRef" |
    "canonicalNotesRef" | "setCanonicalNotes" | "activeCacheScopeRef" | "noteSyncedAtRef" | "noteIdRef" |
    "setIndexStatusRefreshing" | "loadCompleteNotesRef" | "hasPendingEmbeddings" | "lateEmbeddingChecks" |
    "selectedNote" | "restoredNoteAnchorRef" | "conversationIdRef" | "preferredMoveConversationId" |
    "workspaceEntryRef" | "loginGenerationRef" | "noteConversationRequestRef" | "conversations" |
    "setConversationId" | "noteId" | "notes" | "backlinkResult" | "setBacklinkResult">) {
  const { workspaceId, workspaceIdRef, tagRefresh, fail, setNotes, notesRef, canonicalNotesRef,
    setCanonicalNotes, activeCacheScopeRef, noteSyncedAtRef, noteIdRef, setIndexStatusRefreshing,
    loadCompleteNotesRef, hasPendingEmbeddings, lateEmbeddingChecks, selectedNote, restoredNoteAnchorRef,
    conversationIdRef, preferredMoveConversationId, workspaceEntryRef, loginGenerationRef,
    noteConversationRequestRef, conversations, setConversationId, noteId, notes, backlinkResult,
    setBacklinkResult } = appState;

  const wasInSettings = useRef(false);
  useEffect(() => {
    if (import.meta.env.MODE !== "native") return;
    if (wasInSettings.current && !appState.settingsOpen && workspaceId) {
      void loadCompleteNotesRef.current(workspaceId, true).catch(() => null);
    }
    wasInSettings.current = appState.settingsOpen;
  }, [appState.settingsOpen, workspaceId, loadCompleteNotesRef]);

  const applyIndexStatuses = useCallback(async (targetWorkspaceId: string, statuses: Array<{ id: string; version: number; embedding_status: string }>) => {
    if (!statuses.length || workspaceIdRef.current !== targetWorkspaceId) return;
    setNotes((current) => mergeEmbeddingStatuses(current, statuses));
    notesRef.current = mergeEmbeddingStatuses(notesRef.current, statuses);
    if (canonicalNotesRef.current) {
      const next = mergeEmbeddingStatuses(canonicalNotesRef.current, statuses);
      canonicalNotesRef.current = next;
      setCanonicalNotes(next);
      const scope = activeCacheScopeRef.current;
      if (scope && noteSyncedAtRef.current) {
        const generation = await getNoteCacheGeneration(scope, targetWorkspaceId).catch(() => null);
        if (generation !== null) await writeNoteSnapshot(scope, targetWorkspaceId, next, noteSyncedAtRef.current, generation).catch(() => false);
      }
    }
  }, []);

  const refreshNoteIndexStatus = useCallback(async (save?: () => Promise<boolean>) => {
    const targetWorkspaceId = workspaceIdRef.current;
    const targetNoteId = noteIdRef.current;
    const currentNote = (canonicalNotesRef.current ?? notesRef.current)
      .find((note) => note.id === targetNoteId && note.workspace_id === targetWorkspaceId);
    if (!targetWorkspaceId || !currentNote) return;

    setIndexStatusRefreshing(true);
    try {
      if (save && import.meta.env.MODE === "native") {
        const path = "/api/settings/semantic/" + encodeURIComponent(targetWorkspaceId);
        const config = await api<{ enabled: boolean; model: string }>(path);
        const current = () => targetWorkspaceId === workspaceIdRef.current && targetNoteId === noteIdRef.current;
        if (!current()) return;
        const local = config.model.startsWith("builtin/");
        if (!config.enabled || (!local && !appState.openrouterReady)) {
          appState.setSettingsTab(local || appState.openrouterReady ? "indexes" : "providers");
          appState.setSettingsOpen(true);
          return;
        }
        if (!await appState.dialogs.confirm({ title: "建立這篇筆記的語意索引",
          description: local ? "先儲存筆記，再用本機 E5 建立索引，無須傳送至雲端。" : "將先儲存「" + currentNote.path + "」，再將缺少向量的片段傳送至工作區的索引服務（" + config.model + "），可能產生費用。已有向量會重用。",
          confirmLabel: "建立索引" }) || !current()) return;
        if (!await save() || !current() || appState.hasDirtyDraft()) return;
        await api(path + "/index", { method: "POST", body: JSON.stringify({ noteId: targetNoteId, version: appState.versionRef.current }) });
        if (!current()) return;
      }
      const query = new URLSearchParams({ ids: currentNote.id });
      const result = await api<{ notes: Array<{ id: string; version: number; embedding_status: string }> }>(
        `/api/workspaces/${encodeURIComponent(targetWorkspaceId)}/notes/index-status?${query}`);
      if (workspaceIdRef.current !== targetWorkspaceId) return;
      const status = result.notes.find((note) => note.id === currentNote.id);
      if (!status || status.version !== currentNote.version) {
        await loadCompleteNotesRef.current(targetWorkspaceId, true);
        return;
      }
      await applyIndexStatuses(targetWorkspaceId, [status]);
    } catch (cause) {
      fail(cause, save ? "語意索引失敗" : "更新索引狀態失敗");
    } finally {
      setIndexStatusRefreshing(false);
    }
  }, [applyIndexStatuses, fail, appState]);

  useEffect(() => {
    if (import.meta.env.MODE === "native" || !workspaceId || !hasPendingEmbeddings || document.visibilityState !== "visible") return;
    const targetWorkspaceId = workspaceId;
    let active = true;
    let timer = 0;
    let attempt = 0;
    const poll = async () => {
      let retry = false;
      let recheckLateFailure = false;
      try {
        const pendingNotes = (canonicalNotesRef.current ?? notesRef.current)
          .filter((note) => note.workspace_id === targetWorkspaceId && note.embedding_status === "pending");
        let needsFullSync = false;
        for (let offset = 0; offset < pendingNotes.length; offset += 50) {
          if (!active || workspaceIdRef.current !== targetWorkspaceId || document.visibilityState !== "visible") return;
          const batch = pendingNotes.slice(offset, offset + 50);
          const ids = batch.map((note) => note.id);
          const query = new URLSearchParams({ ids: ids.join(",") });
          const result = await api<{ notes: Array<{ id: string; version: number; embedding_status: string }> }>(
            `/api/workspaces/${encodeURIComponent(targetWorkspaceId)}/notes/index-status?${query}`);
          if (!active || workspaceIdRef.current !== targetWorkspaceId || document.visibilityState !== "visible") return;
          const byId = new Map(result.notes.map((note) => [note.id, note]));
          const matched: Array<{ id: string; version: number; embedding_status: string }> = [];
          for (const note of batch) {
            const status = byId.get(note.id);
            if (!status || status.version !== note.version) { needsFullSync = true; continue; }
            const statusKey = `${targetWorkspaceId}:${note.id}:${note.version}`;
            if (status.embedding_status === "failed" && !lateEmbeddingChecks.current.has(statusKey)) {
              lateEmbeddingChecks.current.add(statusKey);
              recheckLateFailure = true;
              continue;
            }
            lateEmbeddingChecks.current.delete(statusKey);
            matched.push(status);
          }
          if (matched.length) await applyIndexStatuses(targetWorkspaceId, matched);
        }
        if (needsFullSync) await loadCompleteNotesRef.current(targetWorkspaceId, true);
        retry = (canonicalNotesRef.current ?? notesRef.current).some((note) => note.workspace_id === targetWorkspaceId && note.embedding_status === "pending");
        attempt = retry ? attempt + 1 : 0;
      } catch {
        retry = true;
        attempt++;
      }
      if (active && retry && document.visibilityState === "visible") {
        const delay = recheckLateFailure ? INDEX_RETRY_MS[INDEX_RETRY_MS.length - 1]!
          : INDEX_RETRY_MS[Math.min(attempt - 1, INDEX_RETRY_MS.length - 1)]!;
        timer = window.setTimeout(() => { if (document.visibilityState === "visible") void poll(); }, delay);
      }
    };
    void poll();
    return () => { active = false; window.clearTimeout(timer); };
  }, [applyIndexStatuses, tagRefresh, workspaceId, hasPendingEmbeddings]);

  useEffect(() => {
    if (!selectedNote) return;
    const currentNoteId = selectedNote.id;
    const restoredSelection = restoredNoteAnchorRef.current;
    if (restoredSelection?.noteId === currentNoteId && restoredSelection.conversationId
      && restoredSelection.conversationId === conversationIdRef.current) {
      if (preferredMoveConversationId.current === conversationIdRef.current) preferredMoveConversationId.current = null;
      return;
    }
    const entry = workspaceEntryRef.current;
    const login = loginGenerationRef.current;
    const startingConversationId = conversationIdRef.current;
    const request = ++noteConversationRequestRef.current;
    let active = true;
    const stillTargetingNote = () => {
      if (!active || request !== noteConversationRequestRef.current || noteIdRef.current !== currentNoteId
        || workspaceEntryRef.current !== entry || loginGenerationRef.current !== login
        || conversationIdRef.current !== startingConversationId) return false;
      if (preferredMoveConversationId.current && conversationIdRef.current === preferredMoveConversationId.current) {
        preferredMoveConversationId.current = null;
        return false;
      }
      const restored = restoredNoteAnchorRef.current;
      if (restored?.noteId === currentNoteId && restored.conversationId
        && restored.conversationId === conversationIdRef.current) return false;
      const current = conversations.find((item) => item.id === conversationIdRef.current);
      return !current || current.note_id === currentNoteId;
    };
    void api<{ conversation: Conversation | null }>(`/api/notes/${currentNoteId}/conversation`)
      .then(({ conversation }) => { if (stillTargetingNote()) setConversationId(conversation?.id ?? ""); })
      .catch(() => { if (stillTargetingNote()) setConversationId(""); });
    return () => { active = false; };
  }, [conversations, noteId]); // eslint-disable-line react-hooks/exhaustive-deps

  const backlinkKey = useMemo(() => JSON.stringify([workspaceId, noteId, notes.map(({ id, version }) => [id, version])]), [workspaceId, noteId, notes]);
  const backlinkId = selectedNote?.workspace_id === workspaceId ? selectedNote.id : undefined;
  const currentBacklinks = backlinkResult?.key === backlinkKey ? backlinkResult : null;
  useEffect(() => {
    if (!backlinkId) return;
    let active = true;
    const isCurrent = () => active && noteIdRef.current === backlinkId;
    void api<{ backlinks: Backlink[] }>(`/api/notes/${backlinkId}/backlinks`)
      .then(({ backlinks }) => { if (isCurrent()) setBacklinkResult({ key: backlinkKey, backlinks }); })
      .catch((cause) => { if (isCurrent()) setBacklinkResult({ key: backlinkKey, error: cause instanceof Error ? cause.message : "載入失敗" }); });
    return () => { active = false; };
  }, [backlinkId, backlinkKey]);

  return { refreshNoteIndexStatus, currentBacklinks };
}
