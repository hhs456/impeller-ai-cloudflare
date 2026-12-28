import { useCallback, useRef } from "react";
import { ApiError, api } from "../api";
import { titleFromPath } from "../utils";
import type { Note } from "../types";
import type { useAppState } from "./useAppState";
import type { useNoteCache } from "./useNoteCache";
import type { useNoteSaving } from "./useNoteSaving";
import type { useNavigation } from "./useNavigation";

export function useWorkspaceActions(appState: Pick<ReturnType<typeof useAppState>,
    "loadBootstrap" | "toast" | "workspaceId" | "workspaceIdRef" | "setTagTab" | "fail" | "setNotes" |
    "canonicalNotesRef" | "notes" | "loadNote" | "invalidatedNoteWorkspacesRef" | "dialogs" |
    "setMobilePanel" | "selectedWorkspace">,
  noteCache: Pick<ReturnType<typeof useNoteCache>,
    "updateStoredNote" | "loadCompleteNotes" | "mutateNotes">,
  noteSaving: Pick<ReturnType<typeof useNoteSaving>,
    "guardDraft" | "guardTagDraft">,
  navigation: Pick<ReturnType<typeof useNavigation>,
    "navigateWorkspace" | "abortActiveChat" | "openCreatedNote">) {
  const { loadBootstrap, toast, workspaceId, workspaceIdRef, fail, setNotes, canonicalNotesRef,
    notes, invalidatedNoteWorkspacesRef, dialogs, selectedWorkspace } = appState;
  const { updateStoredNote, loadCompleteNotes, mutateNotes } = noteCache;
  const { guardDraft, guardTagDraft } = noteSaving;
  const { navigateWorkspace, abortActiveChat, openCreatedNote } = navigation;

  const createWorkspaceWithName = useCallback(async (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return false;
    const proceed = await guardDraft();
    if (!proceed?.()) return false;
    if (!await guardTagDraft() || !proceed()) return false;
    try {
      const result = await api<{ workspace: { id: string } }>("/api/workspaces", { method: "POST", body: JSON.stringify({ name: trimmed }) });
      const refreshedBootstrap = await loadBootstrap();
      if (proceed()) await navigateWorkspace(result.workspace.id, "push", undefined, refreshedBootstrap);
      toast({ tone: "success", title: "工作區已建立", detail: trimmed });
      return true;
    } catch (cause) {
      void fail(cause, "建立工作區失敗");
      return false;
    }
  }, [fail, guardDraft, guardTagDraft, loadBootstrap, navigateWorkspace, toast]);

  const createWorkspace = useCallback(async () => {
    const name = await dialogs.prompt({
      title: "建立工作區", description: "工作區用來分隔不同專案的筆記與對話。",
      label: "工作區名稱", placeholder: "例如：產品研究", maxLength: 80
    });
    if (!name) return;
    await createWorkspaceWithName(name);
  }, [createWorkspaceWithName, dialogs]);

  const updateWorkspace = useCallback(async (id: string, patch: { name?: string; description?: string }) => {
    try {
      await api<{ workspace: unknown }>(`/api/workspaces/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) });
      await loadBootstrap();
      toast({ tone: "success", title: "工作區已更新" });
    } catch (cause) { void fail(cause, "更新工作區失敗"); }
  }, [fail, loadBootstrap, toast]);

  const renameWorkspace = useCallback(async () => {
    if (!selectedWorkspace) return;
    const name = await dialogs.prompt({
      title: "重新命名工作區", label: "名稱", initialValue: selectedWorkspace.name, maxLength: 80
    });
    if (!name || name === selectedWorkspace.name) return;
    await updateWorkspace(selectedWorkspace.id, { name, description: selectedWorkspace.description });
  }, [dialogs, selectedWorkspace, updateWorkspace]);

  const editWorkspaceDescription = useCallback(async () => {
    if (!selectedWorkspace) return;
    const description = await dialogs.prompt({
      title: "工作區說明", label: "說明", initialValue: selectedWorkspace.description,
      placeholder: "這個工作區收集什麼樣的筆記？", multiline: true, maxLength: 500
    });
    if (description === null || description === selectedWorkspace.description) return;
    await updateWorkspace(selectedWorkspace.id, { name: selectedWorkspace.name, description });
  }, [dialogs, selectedWorkspace, updateWorkspace]);

  const deleteWorkspace = useCallback(async () => {
    const workspace = selectedWorkspace;
    if (!workspace) return;
    let proceed = await guardDraft();
    if (!proceed?.() || !await guardTagDraft() || !proceed()) return;
    try { await loadCompleteNotes(workspace.id, true); }
    catch (cause) { void fail(cause, "確認刪除工作區前重新載入筆記失敗"); return; }
    if (!proceed() || workspaceIdRef.current !== workspace.id) return;
    let currentNoteCount = canonicalNotesRef.current?.length ?? notes.length;
    while (true) {
      const ok = await dialogs.confirm({
        title: `刪除工作區「${workspace.name}」`,
        description: `這會一併移除 ${currentNoteCount} 個筆記與相關對話，且無法復原。建議先匯出備份。`,
        confirmLabel: "刪除工作區", tone: "danger"
      });
      if (!ok || workspace.id !== workspaceIdRef.current) return;
      proceed = await guardDraft();
      if (!proceed?.() || !await guardTagDraft() || !proceed()) return;
      if (invalidatedNoteWorkspacesRef.current.has(workspace.id)) {
        try { await loadCompleteNotes(workspace.id, true); }
        catch (cause) { void fail(cause, "確認刪除工作區前重新載入筆記失敗"); return; }
        if (workspaceIdRef.current !== workspace.id) return;
        proceed = await guardDraft();
        if (!proceed?.() || !await guardTagDraft() || !proceed()) return;
        const updatedCount = canonicalNotesRef.current?.length ?? 0;
        if (updatedCount !== currentNoteCount) { currentNoteCount = updatedCount; continue; }
      }
      break;
    }
    abortActiveChat();
    try {
      await mutateNotes([workspace.id], async () => {
        if (!proceed()) throw new ApiError("刪除已取消，因為目前草稿或選取狀態已變更。");
        const result = await api<{ ok: true }>(`/api/workspaces/${encodeURIComponent(workspace.id)}`, { method: "DELETE" });
        return result;
      });
      await loadBootstrap();
      await navigateWorkspace("", "replace");
      toast({ tone: "success", title: "工作區已刪除" });
    } catch (cause) { void fail(cause, "刪除工作區失敗"); }
  }, [abortActiveChat, dialogs, fail, guardDraft, guardTagDraft, loadBootstrap, loadCompleteNotes, mutateNotes, navigateWorkspace, notes.length, selectedWorkspace, toast]);

  const createOnce = useCallback(async (folder: string) => {
    if (!workspaceId) return;
    const path = await dialogs.prompt({
      title: folder ? "在指定路徑建立筆記" : "建立筆記", label: "筆記路徑", initialValue: folder + "新筆記.md",
      placeholder: "專案/想法.md", hint: "使用 / 建立資料夾，路徑需以 .md 結尾。", maxLength: 300
    });
    if (!path || workspaceId !== workspaceIdRef.current) return;
    const proceed = await guardDraft();
    if (!proceed?.()) return;
    if (!await guardTagDraft() || !proceed()) return;
    const title = titleFromPath(path);
    try {
      const result = await mutateNotes([workspaceId], () => api<{ note: Note }>("/api/notes", {
        method: "POST", body: JSON.stringify({ workspaceId, path, body: `# ${title}\n\n` })
      }));
      if (workspaceIdRef.current === workspaceId) {
        setNotes((current) => [...current.filter((item) => item.id !== result.note.id), result.note].sort((a, b) => a.path.localeCompare(b.path)));
        updateStoredNote(result.note);
      }
      if (proceed()) openCreatedNote(result.note);
      toast({ tone: "success", title: "筆記已建立", detail: result.note.path });
    } catch (cause) { void fail(cause, "建立筆記失敗"); }
  }, [dialogs, fail, guardDraft, guardTagDraft, openCreatedNote, mutateNotes, toast, updateStoredNote, workspaceId]);

  const creating = useRef(false);
  const createNote = useCallback(async (folder = "") => {
    if (creating.current) return;
    creating.current = true;
    try { await createOnce(folder); }
    finally { creating.current = false; }
  }, [createOnce]);

  return { createNote, createWorkspace, createWorkspaceWithName, renameWorkspace, editWorkspaceDescription,
    deleteWorkspace };
}
