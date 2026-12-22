import { useCallback, useEffect } from "react";
import { ApiError, api } from "../api";
import { completeNoteList, sameNoteCacheGeneration } from "../note-snapshot";
import type { Note } from "../types";
import { getNoteCacheGeneration, invalidateNoteSnapshots, NOTE_CACHE_TTL_MS, readFreshNoteSnapshot,
    subscribeNoteCache, writeNoteSnapshot } from "../note-cache";
import type { NoteCacheGeneration } from "../note-cache";
import type { useAppState } from "./useAppState";

export function useNoteCache(appState: Pick<ReturnType<typeof useAppState>,
    "setAccessBlocked" | "workspaceId" | "workspaceIdRef" | "fail" | "setNotes" | "canonicalNotesRef" |
    "setCanonicalNotes" | "activeCacheScopeRef" | "noteSyncedAtRef" | "noteIdRef" |
    "loadCompleteNotesRef" | "restoredNoteAnchorRef" | "workspaceEntryRef" | "loginGenerationRef" |
    "setConversationId" | "versionRef" | "hasDirtyDraft" | "saveInFlight" | "selectedNoteRef" |
    "setSaveState" | "setEditorMode" | "setConflictMessage" | "loadNote" | "setBootstrap" |
    "setNoteSyncedAt" | "noteCacheInvalidatedRef" | "setNoteSyncError" | "pendingViewRestoreRef" |
    "noteReadsInFlightRef" | "noteRequestSequenceRef" | "invalidatedNoteWorkspacesRef" | "bootstrap" |
    "discardActiveChat">) {
  const { setAccessBlocked, workspaceId, workspaceIdRef, fail, setNotes, canonicalNotesRef, setCanonicalNotes,
    activeCacheScopeRef, noteSyncedAtRef, noteIdRef, loadCompleteNotesRef, restoredNoteAnchorRef,
    workspaceEntryRef, loginGenerationRef, setConversationId, versionRef, hasDirtyDraft, saveInFlight,
    selectedNoteRef, setSaveState, setEditorMode, setConflictMessage, loadNote, setBootstrap,
    setNoteSyncedAt, noteCacheInvalidatedRef, setNoteSyncError, pendingViewRestoreRef,
    noteReadsInFlightRef, noteRequestSequenceRef, invalidatedNoteWorkspacesRef, bootstrap,
    discardActiveChat } = appState;

  const updateStoredNote = useCallback((note: Note) => {
    setNotes((current) => current.map((item) => item.id === note.id && item.version <= note.version ? note : item)
      .sort((a, b) => a.path.localeCompare(b.path)));
    if (canonicalNotesRef.current) {
      const exists = canonicalNotesRef.current.some((item) => item.id === note.id);
      const next = canonicalNotesRef.current.map((item) => item.id === note.id && item.version <= note.version ? note : item);
      canonicalNotesRef.current = (exists ? next : [...next, note]).sort((a, b) => a.path.localeCompare(b.path));
      setCanonicalNotes(canonicalNotesRef.current);
    }
  }, []);

  const removeStoredNote = useCallback((id: string) => {
    setNotes((current) => current.filter((item) => item.id !== id));
    if (canonicalNotesRef.current) {
      canonicalNotesRef.current = canonicalNotesRef.current.filter((item) => item.id !== id);
      setCanonicalNotes(canonicalNotesRef.current);
    }
  }, []);

  const reconcileNotes = useCallback((next: Note[], id: string, requestedVersion: number) => {
    if (id !== noteIdRef.current || requestedVersion !== versionRef.current) return;
    const remote = next.find((note) => note.id === id);
    if (remote && remote.version < requestedVersion) return;
    const editing = hasDirtyDraft();
    const saving = saveInFlight.current.has(id);
    const local = selectedNoteRef.current;
    const preserveMissing = Boolean(id && !remote && local && (editing || saving));
    setNotes((current) => {
      const existing = new Map(current.map((note) => [note.id, note]));
      return next.map((note) => {
        const known = existing.get(note.id);
        return known && known.version > note.version ? known : note;
      }).concat(preserveMissing && local ? [local] : []);
    });
    if (!id || saving) return;
    if (editing) {
      if (!remote || remote.version !== requestedVersion) {
        setSaveState("conflict");
        setEditorMode("edit");
        setConflictMessage(remote ? "遠端已有更新版本。這份草稿仍保留，可重新載入或另存副本。"
          : "遠端筆記已刪除或移動。這份草稿仍保留，可重新載入或另存副本。");
      }
    } else if (!remote || remote.version !== requestedVersion) loadNote(remote);
  }, [hasDirtyDraft, loadNote]);

  const setCanonicalSnapshot = useCallback((workspace: string, next: Note[], syncedAt: number) => {
    if (workspaceIdRef.current !== workspace) return;
    setBootstrap((current) => current ? { ...current, workspaces: current.workspaces.map((item) => item.id === workspace
      ? { ...item, note_count: next.length } : item) } : current);
    canonicalNotesRef.current = next;
    setCanonicalNotes(next);
    noteSyncedAtRef.current = syncedAt;
    setNoteSyncedAt(syncedAt);
    noteCacheInvalidatedRef.current = false;
    setNoteSyncError("");
    if (noteIdRef.current) reconcileNotes(next, noteIdRef.current, versionRef.current);
    else {
      setNotes(next);
      const pending = pendingViewRestoreRef.current;
      if (pending?.workspaceId === workspace && pending.entry === workspaceEntryRef.current) {
        pendingViewRestoreRef.current = null;
        const restoredNote = next.find((note) => note.id === pending.state.noteId);
        const target = restoredNote ?? next[0];
        if (target) loadNote(target, !restoredNote);
        setEditorMode(pending.state.editorMode);
        setConversationId(pending.state.conversationId);
        restoredNoteAnchorRef.current = target && pending.state.conversationId
          ? { noteId: target.id, conversationId: pending.state.conversationId } : null;
      } else if (next.length) loadNote(next[0], true);
    }
  }, [loadNote, reconcileNotes]);

  const loadCompleteNotes = useCallback((targetWorkspace: string, force = false): Promise<Note[] | null> => {
    if (!targetWorkspace) return Promise.resolve(null);
    const cacheScope = activeCacheScopeRef.current;
    const entry = workspaceEntryRef.current;
    const login = loginGenerationRef.current;
    if (workspaceIdRef.current !== targetWorkspace) return Promise.resolve(null);
    const existing = noteReadsInFlightRef.current.get(targetWorkspace);
    const currentSequence = noteRequestSequenceRef.current.get(targetWorkspace) ?? 0;
    if (existing && existing.cacheScope === cacheScope && existing.login === login && existing.entry === entry
      && existing.sequence === currentSequence && (!force || existing.force)) return existing.promise;
    let generation: NoteCacheGeneration | null = null;
    let sequence = currentSequence + 1;
    noteRequestSequenceRef.current.set(targetWorkspace, sequence);
    let promise!: Promise<Note[] | null>;
    promise = (async () => {
      try {
        if (cacheScope) {
          try { generation = await getNoteCacheGeneration(cacheScope, targetWorkspace); } catch { generation = null; }
          if (loginGenerationRef.current !== login || activeCacheScopeRef.current !== cacheScope
            || workspaceEntryRef.current !== entry || workspaceIdRef.current !== targetWorkspace) return null;
          if (!force && generation !== null && !invalidatedNoteWorkspacesRef.current.has(targetWorkspace)) {
            try {
              const snapshot = await readFreshNoteSnapshot(cacheScope, targetWorkspace);
              if (loginGenerationRef.current !== login || activeCacheScopeRef.current !== cacheScope
                || workspaceEntryRef.current !== entry || workspaceIdRef.current !== targetWorkspace
                || noteRequestSequenceRef.current.get(targetWorkspace) !== sequence) return null;
              const cached = snapshot && completeNoteList(snapshot.notes, targetWorkspace);
              if (snapshot && cached && sameNoteCacheGeneration(snapshot.generation, generation)
                && noteRequestSequenceRef.current.get(targetWorkspace) === sequence
                && !invalidatedNoteWorkspacesRef.current.has(targetWorkspace)) {
                setCanonicalSnapshot(targetWorkspace, cached, snapshot.syncedAt);
                setNoteSyncError("");
                return cached;
              }
              if (snapshot && !cached) {
                await invalidateNoteSnapshots(cacheScope, [targetWorkspace]).catch(() => {});
                generation = await getNoteCacheGeneration(cacheScope, targetWorkspace).catch(() => null);
              }
            } catch { /* IndexedDB failure falls back to the network. */ }
          }
        }
        if (loginGenerationRef.current !== login || activeCacheScopeRef.current !== cacheScope
          || workspaceEntryRef.current !== entry || workspaceIdRef.current !== targetWorkspace) return null;
        if (noteRequestSequenceRef.current.get(targetWorkspace) !== sequence) {
          sequence = (noteRequestSequenceRef.current.get(targetWorkspace) ?? 0) + 1;
          noteRequestSequenceRef.current.set(targetWorkspace, sequence);
          const inFlight = noteReadsInFlightRef.current.get(targetWorkspace);
          if (inFlight?.promise === promise) noteReadsInFlightRef.current.set(targetWorkspace, { ...inFlight, sequence });
          if (cacheScope) generation = await getNoteCacheGeneration(cacheScope, targetWorkspace).catch(() => null);
        }
        const response = await api<{ notes: Note[] }>(`/api/workspaces/${encodeURIComponent(targetWorkspace)}/notes`);
        const complete = completeNoteList(response.notes, targetWorkspace);
        if (!complete) throw new ApiError("完整筆記清單格式無效。");
        if (loginGenerationRef.current !== login || activeCacheScopeRef.current !== cacheScope) return null;
        const latestGeneration = cacheScope ? await getNoteCacheGeneration(cacheScope, targetWorkspace).catch(() => null) : null;
        const current = workspaceIdRef.current === targetWorkspace && workspaceEntryRef.current === entry
          && loginGenerationRef.current === login && noteRequestSequenceRef.current.get(targetWorkspace) === sequence;
        if (generation !== null && !sameNoteCacheGeneration(generation, latestGeneration)) return null;
        if (!current) return null;
        const syncedAt = Date.now();
        if (cacheScope && generation !== null) await writeNoteSnapshot(cacheScope, targetWorkspace, complete, syncedAt, generation).catch(() => false);
        const stillCurrent = workspaceIdRef.current === targetWorkspace && workspaceEntryRef.current === entry
          && loginGenerationRef.current === login && activeCacheScopeRef.current === cacheScope
          && noteRequestSequenceRef.current.get(targetWorkspace) === sequence;
        if (!stillCurrent) return null;
        invalidatedNoteWorkspacesRef.current.delete(targetWorkspace);
        setCanonicalSnapshot(targetWorkspace, complete, syncedAt);
        return complete;
      } catch (cause) {
        if (workspaceIdRef.current === targetWorkspace && workspaceEntryRef.current === entry
          && loginGenerationRef.current === login && noteRequestSequenceRef.current.get(targetWorkspace) === sequence) {
          setNoteSyncError(cause instanceof Error ? cause.message : "重新載入筆記失敗");
        }
        throw cause;
      } finally {
        if (noteReadsInFlightRef.current.get(targetWorkspace)?.promise === promise) noteReadsInFlightRef.current.delete(targetWorkspace);
      }
    })();
    noteReadsInFlightRef.current.set(targetWorkspace, { generation, cacheScope, login, entry, sequence, force, promise });
    return promise;
  }, [setCanonicalSnapshot]);
  loadCompleteNotesRef.current = loadCompleteNotes;

  const invalidateNotes = useCallback(async (workspaceIds?: string[], all = false) => {
    const cacheScope = activeCacheScopeRef.current;
    const affected = all ? [...new Set([...(bootstrap?.workspaces.map((item) => item.id) ?? []), workspaceIdRef.current].filter(Boolean))]
      : [...new Set(workspaceIds ?? [])];
    for (const id of affected) noteRequestSequenceRef.current.set(id, (noteRequestSequenceRef.current.get(id) ?? 0) + 1);
    for (const id of affected) invalidatedNoteWorkspacesRef.current.add(id);
    if (all || affected.includes(workspaceIdRef.current)) noteCacheInvalidatedRef.current = true;
    if (cacheScope) await invalidateNoteSnapshots(cacheScope, affected, all).catch(() => {});
  }, [bootstrap?.workspaces]);

  const mutateNotes = useCallback(async <T,>(workspaceIds: string[], action: () => Promise<T>, refreshAfter = true): Promise<T> => {
    await invalidateNotes(workspaceIds);
    try { return await action(); }
    finally {
      await invalidateNotes(workspaceIds);
      const activeWorkspace = workspaceIdRef.current;
      if (refreshAfter && activeWorkspace && workspaceIds.includes(activeWorkspace)) await loadCompleteNotes(activeWorkspace, true).catch(() => null);
    }
  }, [invalidateNotes, loadCompleteNotes]);

  const ensureNotesFresh = useCallback(async (targetWorkspace: string, force = false) => {
    const age = Date.now() - noteSyncedAtRef.current;
    if (!force && targetWorkspace === workspaceIdRef.current && canonicalNotesRef.current
      && !invalidatedNoteWorkspacesRef.current.has(targetWorkspace) && !noteCacheInvalidatedRef.current
      && age >= 0 && age < NOTE_CACHE_TTL_MS) return canonicalNotesRef.current;
    return loadCompleteNotes(targetWorkspace, force);
  }, [loadCompleteNotes]);

  useEffect(() => {
    if (!workspaceId) return;
    let active = true;
    void loadCompleteNotes(workspaceId).catch((cause: unknown) => {
      if (active && workspaceIdRef.current === workspaceId) void fail(cause, "載入筆記失敗");
    });
    return () => { active = false; };
  }, [fail, loadCompleteNotes, workspaceId]);

  useEffect(() => subscribeNoteCache(({ cacheScope, workspaceIds, loggedOut }) => {
    if (cacheScope !== activeCacheScopeRef.current) return;
    if (loggedOut) {
      discardActiveChat();
      loginGenerationRef.current++;
      for (const id of [...(bootstrap?.workspaces.map((item) => item.id) ?? []), workspaceIdRef.current]) {
        if (id) invalidatedNoteWorkspacesRef.current.add(id);
      }
      canonicalNotesRef.current = null;
      setCanonicalNotes(null);
      setNotes([]);
      setAccessBlocked(true);
      noteCacheInvalidatedRef.current = true;
      return;
    }
    const affected = workspaceIds ?? [...new Set([...(bootstrap?.workspaces.map((item) => item.id) ?? []), workspaceIdRef.current].filter(Boolean))];
    for (const id of affected) invalidatedNoteWorkspacesRef.current.add(id);
    for (const id of affected) noteRequestSequenceRef.current.set(id, (noteRequestSequenceRef.current.get(id) ?? 0) + 1);
    if (affected.includes(workspaceIdRef.current)) noteCacheInvalidatedRef.current = true;
  }), [bootstrap?.workspaces, discardActiveChat]);

  return { updateStoredNote, invalidateNotes, loadCompleteNotes, ensureNotesFresh, mutateNotes,
    removeStoredNote, reconcileNotes };
}
