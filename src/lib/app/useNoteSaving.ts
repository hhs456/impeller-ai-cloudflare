import { useCallback } from "react";
import { ApiError, api, saveNoteRequest } from "../api";
import { readNoteAliasDraft, readNoteAliasKeys, validateNoteAlias, writeNoteAliasDraft } from "../../../shared/note-markdown";
import type { useAppState } from "./useAppState";
import type { useNoteCache } from "./useNoteCache";
import { type NoteCandidate } from "./shared";

export function useNoteSaving(appState: Pick<ReturnType<typeof useAppState>,
    "toast" | "workspaceIdRef" | "selectedTagId" | "tagDraftRef" | "noteIdRef" | "workspaceEntryRef" |
    "loginGenerationRef" | "versionRef" | "hasDirtyDraft" | "saveInFlight" | "selectedNoteRef" |
    "setSaveState" | "setEditorMode" | "setConflictMessage" | "setSaveError" | "setWikiImpact" |
    "impactRequest" | "draftRef" | "draftRevision" | "savedBodyRef" | "setDraftState" | "draftHistory" |
    "setBaseline" | "editorMode" | "saveStateRef" | "dialogs" | "tagDirty" | "tagSaving">,
  noteCache: Pick<ReturnType<typeof useNoteCache>,
    "updateStoredNote" | "invalidateNotes" | "loadCompleteNotes">) {
  const { toast, workspaceIdRef, selectedTagId, tagDraftRef, noteIdRef, workspaceEntryRef, loginGenerationRef,
    versionRef, hasDirtyDraft, saveInFlight, selectedNoteRef, setSaveState, setEditorMode,
    setConflictMessage, setSaveError, setWikiImpact, impactRequest, draftRef, draftRevision,
    savedBodyRef, setDraftState, draftHistory, setBaseline, editorMode, saveStateRef, dialogs, tagDirty,
    tagSaving } = appState;
  const { updateStoredNote, invalidateNotes, loadCompleteNotes } = noteCache;

  const writeError = useCallback((cause: unknown) => {
    const error = cause instanceof ApiError ? cause : new ApiError(cause instanceof Error ? cause.message : "儲存失敗");
    if (error.code === "note_version_conflict" || (error.status === 409 && error.current && !error.code) || error.status === 404) {
      if (error.current) updateStoredNote(error.current);
      setSaveState("conflict");
      if (hasDirtyDraft()) setEditorMode("edit");
      setConflictMessage(error.message);
    } else {
      const blocked = error.status === 409 || error.status === 503;
      setSaveState(blocked ? "blocked" : "error");
      setSaveError(error.message);
      if (blocked) setWikiImpact({ status: "blocked", error });
    }
    return error;
  }, [hasDirtyDraft, updateStoredNote]);

  const checkWikiImpact = useCallback(async () => {
    const id = noteIdRef.current;
    if (!id || saveInFlight.current.has(id)) return;
    const request = ++impactRequest.current;
    const candidate: NoteCandidate = { body: draftRef.current, version: versionRef.current };
    setWikiImpact({ status: "checking" });
    try {
      await api(`/api/notes/${id}/wiki-impact`, { method: "POST", body: JSON.stringify(candidate) });
      if (impactRequest.current === request) setWikiImpact({ status: "clear" });
    } catch (cause) {
      if (impactRequest.current === request) setWikiImpact({ status: "blocked", error: writeError(cause) });
    }
  }, [writeError]);

  const submitNote = useCallback(async (id: string, candidate: NoteCandidate, onError?: (error: ApiError) => void) => {
    if (id !== noteIdRef.current || saveInFlight.current.has(id)) return false;
    const workspace = workspaceIdRef.current;
    const revision = draftRevision.current;
    const submittedDraft = draftRef.current;
    const stillOpen = () => id === noteIdRef.current && workspace === workspaceIdRef.current;
    const unchanged = () => stillOpen() && revision === draftRevision.current && candidate.version === versionRef.current;
    const oldKeys = readNoteAliasKeys(savedBodyRef.current).keys;
    const newKeys = readNoteAliasKeys(candidate.body).keys;
    const preflight = oldKeys.size !== newKeys.size || [...oldKeys].some((key) => !newKeys.has(key));
    const payload = JSON.stringify(candidate);
    saveInFlight.current.add(id);
    impactRequest.current++;
    setSaveState("saving");
    setSaveError("");
    setWikiImpact(preflight ? { status: "checking" } : null);
    let writing = false;
    try {
      if (preflight) {
        await api(`/api/notes/${id}/wiki-impact`, { method: "POST", body: payload });
        if (!unchanged()) {
          if (stillOpen()) setSaveState("saved");
          return false;
        }
      }
      await invalidateNotes([workspace]);
      writing = true;
      const current = selectedNoteRef.current?.id === id ? selectedNoteRef.current : null;
      const { note } = await saveNoteRequest(id, candidate, current?.path ?? "").catch((error) => {
        if (!current || !candidate.path || !unchanged() || !(error instanceof ApiError)
          || error.code !== "wiki_link_impact") throw error;
        const key = validateNoteAlias(current.title).key;
        if (!key || !error.affectedLinks?.some(link =>
          link.status === "missing" && validateNoteAlias(link.target).key === key)) throw error;
        const aliases = readNoteAliasDraft(candidate.body);
        if (aliases.status === "unsafe" || newKeys.has(key)) throw error;
        const updated = writeNoteAliasDraft(candidate.body, [...aliases.rows.map(row => row.value), current.title]);
        if (!updated.ok) throw error;
        // Retry once with the same version. The write still validates all links atomically.
        return saveNoteRequest(id, { ...candidate, body: updated.body }, current.path);
      });
      if (workspaceIdRef.current === workspace) updateStoredNote(note);
      if (stillOpen()) {
        if (revision !== draftRevision.current && note.body !== submittedDraft) {
          // A replacement (e.g. a proposal) is not the base of edits made while it was in flight.
          setSaveState("conflict");
          setEditorMode("edit");
          setConflictMessage("已建立新版本，但儲存期間又編輯了舊草稿。這份草稿仍保留，可重新載入或另存副本。");
          setWikiImpact(null);
          return true;
        }
        if (revision === draftRevision.current) {
          draftRef.current = note.body;
          setDraftState(note.body);
          draftHistory.current.syncCurrent(id, note.body);
        }
        selectedNoteRef.current = note;
        setBaseline(note);
        setSaveState("saved");
        setConflictMessage("");
        setWikiImpact(null);
      }
      return true;
    } catch (cause) {
      if (stillOpen()) {
        if (writing || unchanged()) {
          const error = writeError(cause);
          onError?.(error);
        }
        else setSaveState("saved");
        if (preflight && (unchanged() || writing)) {
          const error = cause instanceof ApiError ? cause : new ApiError("Wiki 連結檢查失敗。");
          setWikiImpact({ status: "blocked", error });
        }
      }
      return false;
    } finally {
      saveInFlight.current.delete(id);
      if (writing) {
        await invalidateNotes([workspace]);
        if (workspaceIdRef.current === workspace) await loadCompleteNotes(workspace, true).catch(() => null);
      }
    }
  }, [invalidateNotes, loadCompleteNotes, setBaseline, updateStoredNote, writeError]);

  const saveNote = useCallback(async () => {
    const id = noteIdRef.current;
    if (!id || !hasDirtyDraft()) return !saveInFlight.current.has(id);
    const workspace = workspaceIdRef.current;
    const entry = workspaceEntryRef.current;
    const login = loginGenerationRef.current;
    const returnToEditor = () => {
      if (editorMode === "preview" && noteIdRef.current === id && workspaceIdRef.current === workspace
        && workspaceEntryRef.current === entry && loginGenerationRef.current === login) setEditorMode("edit");
    };
    if (saveStateRef.current === "conflict") { returnToEditor(); return false; }
    const saved = await submitNote(id, { body: draftRef.current, version: versionRef.current },
      (error) => toast({ tone: "error", title: "儲存筆記失敗", detail: error.message }));
    if (!saved) returnToEditor();
    return saved;
  }, [editorMode, hasDirtyDraft, submitNote, toast]);

  const saveAndView = useCallback(async () => {
    const id = noteIdRef.current;
    const workspace = workspaceIdRef.current;
    const entry = workspaceEntryRef.current;
    const login = loginGenerationRef.current;
    const revision = draftRevision.current;
    const version = versionRef.current;
    const sameSession = () => noteIdRef.current === id && workspaceIdRef.current === workspace
      && workspaceEntryRef.current === entry && loginGenerationRef.current === login;
    const returnToEditor = () => {
      if (editorMode === "preview" && sameSession()) setEditorMode("edit");
    };
    if (!id) return false;
    if (saveInFlight.current.has(id) || saveStateRef.current === "conflict") {
      if (hasDirtyDraft()) returnToEditor();
      return false;
    }
    if (!hasDirtyDraft()) {
      if (saveStateRef.current !== "saved") return false;
      setEditorMode("preview");
      return true;
    }

    const saved = await saveNote();
    if (!saved || !sameSession() || draftRevision.current !== revision || versionRef.current === version
      || saveInFlight.current.has(id) || hasDirtyDraft() || saveStateRef.current !== "saved") {
      returnToEditor();
      return false;
    }
    setEditorMode("preview");
    return true;
  }, [editorMode, hasDirtyDraft, saveNote]);

  const requireSaved = useCallback(() => {
    if (!hasDirtyDraft() && !saveInFlight.current.has(noteIdRef.current)) return true;
    toast({ tone: "warning", title: "請先儲存目前筆記", detail: "這項操作需要已儲存的版本，不會自動寫入草稿。" });
    return false;
  }, [hasDirtyDraft, toast]);

  const guardDraft = useCallback(async (): Promise<(() => boolean) | null> => {
    const id = noteIdRef.current;
    const workspace = workspaceIdRef.current;
    const entry = workspaceEntryRef.current;
    const login = loginGenerationRef.current;
    const revision = draftRevision.current;
    const stillHere = () => noteIdRef.current === id && workspaceIdRef.current === workspace
      && workspaceEntryRef.current === entry && loginGenerationRef.current === login;
    if (saveInFlight.current.has(id)) {
      toast({ tone: "warning", title: "請等候目前的儲存完成" });
      return null;
    }
    if (hasDirtyDraft()) {
      const action = await dialogs.choose({
        eyebrow: "筆記草稿", title: "筆記尚未儲存", description: "接下來的操作會離開或換掉目前草稿。",
        options: [{ id: "save", path: "儲存後繼續" }, { id: "discard", path: "捨棄" }]
      });
      if (!stillHere() || revision !== draftRevision.current || !action || saveInFlight.current.has(id)) return null;
      if (action === "save" && (!(await saveNote()) || !stillHere() || draftRevision.current !== revision || hasDirtyDraft())) return null;
    }
    const version = versionRef.current;
    return () => stillHere() && draftRevision.current === revision && versionRef.current === version && !saveInFlight.current.has(id);
  }, [dialogs, hasDirtyDraft, saveNote, toast]);

  const guardTagDraft = useCallback(async () => {
    if (!tagDirty) return true;
    const tagId = selectedTagId;
    const body = tagDraftRef.current;
    const confirmed = await dialogs.confirm({ title: "標籤說明尚未儲存", description: "捨棄目前標籤正文草稿？", confirmLabel: "捨棄草稿", tone: "danger" });
    return confirmed && selectedTagId === tagId && tagDraftRef.current === body && !tagSaving;
  }, [dialogs, selectedTagId, tagDirty, tagSaving]);

  return { guardDraft, guardTagDraft, requireSaved, submitNote, saveNote, saveAndView, checkWikiImpact };
}
