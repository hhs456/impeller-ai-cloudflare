import { useCallback } from "react";
import { ApiError, api, deleteNoteRequest } from "../api";
import type { Note } from "../types";
import type { useAppState } from "./useAppState";
import type { useNoteCache } from "./useNoteCache";
import type { useNoteSaving } from "./useNoteSaving";

export function useNoteActions(appState: Pick<ReturnType<typeof useAppState>,
    "toast" | "workspaceId" | "workspaceIdRef" | "fail" | "setNotes" | "canonicalNotesRef" | "noteIdRef" |
    "selectedNote" | "notes" | "versionRef" | "hasDirtyDraft" | "saveInFlight" | "setSaveState" |
    "setEditorMode" | "setConflictMessage" | "loadNote" | "invalidatedNoteWorkspacesRef" | "draftRef" |
    "draftRevision" | "savedBodyRef" | "dialogs">,
  noteCache: Pick<ReturnType<typeof useNoteCache>,
    "updateStoredNote" | "loadCompleteNotes" | "mutateNotes" | "removeStoredNote">,
  noteSaving: Pick<ReturnType<typeof useNoteSaving>,
    "guardDraft" | "requireSaved" | "submitNote">) {
  const { toast, workspaceId, workspaceIdRef, fail, setNotes, canonicalNotesRef, noteIdRef, selectedNote,
    notes, versionRef, hasDirtyDraft, saveInFlight, setSaveState, setEditorMode, setConflictMessage,
    loadNote, invalidatedNoteWorkspacesRef, draftRef, draftRevision, savedBodyRef, dialogs } = appState;
  const { updateStoredNote, loadCompleteNotes, mutateNotes, removeStoredNote } = noteCache;
  const { guardDraft, requireSaved, submitNote } = noteSaving;

  const renameOrMoveNote = useCallback(async (move = false) => {
    if (!selectedNote) return;
    const parts = selectedNote.path.split("/");
    const name = parts.pop()!;
    const dir = parts.join("/");
    const value = await dialogs.prompt(move ? {
      title: "移動路徑", label: "目的資料夾", initialValue: dir || "/", hint: "使用 / 表示根目錄。檔名會維持不變。", maxLength: 300
    } : {
      title: "重新命名", label: "檔名", initialValue: name, hint: "保留 .md 副檔名。需要時會嘗試保留舊標題為別名。", maxLength: 300
    });
    if (!value?.trim()) return;
    if (!move && /[\\/]/.test(value)) {
      toast({tone:"warning",title:"檔名不能包含路徑，請使用「移動路徑」。"});
      return;
    }
    const path = move ? [value.trim().replace(/^\/+|\/+$/g,""),name].filter(Boolean).join("/")
      : [...parts,value.trim()].join("/");
    if (!path || path === selectedNote.path || noteIdRef.current !== selectedNote.id) return;
    if (!requireSaved()) return;
    const moved = await submitNote(selectedNote.id, { path, body: savedBodyRef.current, version: versionRef.current },
      (error) => { if (!error.affectedLinks?.length) void fail(error, "移動筆記失敗"); });
    if (moved) toast({ tone: "success", title: move ? "筆記已移動" : "筆記已重新命名", detail: path });
  }, [dialogs, fail, requireSaved, selectedNote, submitNote, toast]);

  const saveDraftAsCopy = useCallback(async () => {
    if (!selectedNote || !workspaceId) return;
    const path = await dialogs.prompt({
      title: "另存草稿副本", label: "副本路徑",
      initialValue: selectedNote.path.replace(/\.md$/i, "-draft.md"), maxLength: 300
    });
    if (!path || noteIdRef.current !== selectedNote.id || workspaceIdRef.current !== workspaceId) return;
    const body = draftRef.current;
    const revision = draftRevision.current;
    const baseVersion = versionRef.current;
    try {
      const result = await mutateNotes([workspaceId], () => api<{ note: Note }>("/api/notes", {
        method: "POST", body: JSON.stringify({ workspaceId, path, body })
      }));
      if (workspaceIdRef.current === workspaceId) {
        setNotes((current) => [...current.filter((item) => item.id !== result.note.id), result.note].sort((a, b) => a.path.localeCompare(b.path)));
        updateStoredNote(result.note);
        if (noteIdRef.current === selectedNote.id && draftRevision.current === revision && versionRef.current === baseVersion
          && !saveInFlight.current.has(selectedNote.id)) loadNote(result.note, true);
      }
      toast({ tone: "success", title: "草稿已另存副本", detail: result.note.path });
    } catch (cause) { void fail(cause, "另存副本失敗"); }
  }, [dialogs, fail, loadNote, mutateNotes, selectedNote, toast, updateStoredNote, workspaceId]);

  const reloadRemoteNote = useCallback(async () => {
    const id = noteIdRef.current;
    const workspace = workspaceIdRef.current;
    if (!id || !workspace) return;
    const proceed = await guardDraft();
    if (!proceed?.()) return;
    try {
      await loadCompleteNotes(workspace, true);
      if (!proceed()) return;
    } catch (cause) { void fail(cause, "重新載入筆記失敗"); }
  }, [fail, guardDraft, loadCompleteNotes]);

  const deleteNote = useCallback(async () => {
    const selected = selectedNote;
    if (!selected) return;
    const initialGuard = await guardDraft();
    if (!initialGuard?.() || noteIdRef.current !== selected.id) return;
    try { await loadCompleteNotes(selected.workspace_id, true); }
    catch (cause) { void fail(cause, "確認刪除筆記前重新載入失敗"); return; }
    if (workspaceIdRef.current !== selected.workspace_id || noteIdRef.current !== selected.id || !initialGuard()) return;
    let current = canonicalNotesRef.current?.find((note) => note.id === selected.id);
    if (!current) {
      setSaveState("conflict");
      if (hasDirtyDraft()) setEditorMode("edit");
      setConflictMessage("遠端筆記已刪除。這份草稿仍保留，可另存副本或重新載入。");
      return;
    }
    let deleteProceed: (() => boolean) | null = null;
    while (true) {
      const confirmed = await dialogs.confirm({
        title: `刪除「${current.title}」`,
        description: `路徑 ${current.path} 將一併從索引移除，此操作無法復原。`,
        confirmLabel: "刪除筆記", tone: "danger"
      });
      if (!confirmed || current.id !== noteIdRef.current) return;
      const proceed = await guardDraft();
      if (!proceed?.() || noteIdRef.current !== current.id) return;
      deleteProceed = proceed;
      if (invalidatedNoteWorkspacesRef.current.has(current.workspace_id)) {
        try { await loadCompleteNotes(current.workspace_id, true); }
        catch (cause) { void fail(cause, "確認刪除筆記前重新載入失敗"); return; }
        if (!proceed() || workspaceIdRef.current !== current.workspace_id || noteIdRef.current !== current.id) return;
      }
      const updated = canonicalNotesRef.current?.find((note) => note.id === current!.id);
      if (!updated) {
        setSaveState("conflict");
        if (hasDirtyDraft()) setEditorMode("edit");
        setConflictMessage("遠端筆記已刪除。這份草稿仍保留，可另存副本或重新載入。");
        return;
      }
      if (updated.version !== current.version || updated.path !== current.path || updated.title !== current.title) {
        current = updated;
        continue;
      }
      if (!proceed()) return;
      current = updated;
      break;
    }
    try {
      await mutateNotes([current.workspace_id], () => {
        if (!deleteProceed?.()) throw new ApiError("刪除已取消，因為目前草稿或選取狀態已變更。");
        return deleteNoteRequest(current.id);
      });
      removeStoredNote(current.id);
      if (workspaceIdRef.current === current.workspace_id) {
        if (noteIdRef.current === current.id && hasDirtyDraft()) {
          setSaveState("conflict");
          setEditorMode("edit");
          setConflictMessage("遠端筆記已刪除。這份草稿仍保留，可另存副本或重新載入。");
        } else if (noteIdRef.current === current.id || !noteIdRef.current) {
          loadNote(canonicalNotesRef.current?.[0] ?? notes.find((note) => note.id !== current.id), true);
        }
      }
      toast({ tone: "success", title: "筆記已刪除" });
    } catch (cause) { void fail(cause, "刪除筆記失敗"); }
  }, [dialogs, fail, guardDraft, loadCompleteNotes, loadNote, mutateNotes, notes, removeStoredNote, selectedNote, toast]);

  return { reloadRemoteNote, saveDraftAsCopy, renameOrMoveNote, deleteNote };
}
