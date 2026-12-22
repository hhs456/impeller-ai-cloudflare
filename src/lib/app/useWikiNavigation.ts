import { useCallback } from "react";
import { api } from "../api";
import { decodeWikiTarget, titleFromPath } from "../utils";
import { buildNoteIndex } from "../../../shared/note-markdown";
import type { Note } from "../types";
import type { useAppState } from "./useAppState";
import type { useNoteCache } from "./useNoteCache";
import type { useNoteSaving } from "./useNoteSaving";
import type { useNavigation } from "./useNavigation";

export function useWikiNavigation(appState: Pick<ReturnType<typeof useAppState>,
    "toast" | "workspaceId" | "workspaceIdRef" | "setTagTab" | "fail" | "setNotes" | "notes" |
    "selectedNoteRef" | "loadNote" | "dialogs" | "setMobilePanel">,
  noteCache: Pick<ReturnType<typeof useNoteCache>,
    "mutateNotes">,
  noteSaving: Pick<ReturnType<typeof useNoteSaving>,
    "guardDraft">,
  navigation: Pick<ReturnType<typeof useNavigation>,
    "abortActiveChat" | "selectNote">) {
  const { toast, workspaceId, workspaceIdRef, setTagTab, fail, setNotes, notes, selectedNoteRef, loadNote,
    dialogs, setMobilePanel } = appState;
  const { mutateNotes } = noteCache;
  const { guardDraft } = noteSaving;
  const { abortActiveChat, selectNote } = navigation;

  const openWikiTarget = useCallback(async (encodedTarget: string) => {
    if (!workspaceId || selectedNoteRef.current?.workspace_id !== workspaceId) return;
    const target = decodeWikiTarget(encodedTarget);
    const result = target === null ? { status: "invalid" as const }
      : buildNoteIndex(notes.filter((note) => note.workspace_id === workspaceId)).resolve(target);
    if (result.status === "invalid") { toast({ tone: "warning", title: "此 Wiki 連結的目標格式無效" }); return; }
    if (result.status === "resolved") { await selectNote(result.note); return; }
    if (result.status === "ambiguous") {
      const id = await dialogs.choose({
        title: `選擇「${target}」`, description: "多篇筆記符合此連結。這次選擇不會修改原始連結。", options: result.candidates
      });
      const selected = result.candidates.find((note) => note.id === id);
      if (selected && workspaceIdRef.current === workspaceId) await selectNote(selected);
      return;
    }
    const title = titleFromPath(result.path);
    const create = await dialogs.confirm({
      title: `建立「${title}」`, description: `這個 Wiki 連結指向尚未存在的頁面：${result.path}`, confirmLabel: "建立頁面"
    });
    if (!create || workspaceIdRef.current !== workspaceId) return;
    const proceed = await guardDraft();
    if (!proceed?.()) return;
    try {
      const created = await mutateNotes([workspaceId], () => api<{ note: Note }>("/api/notes", {
        method: "POST", body: JSON.stringify({ workspaceId, path: result.path, body: `# ${title}\n\n` })
      }));
      if (workspaceIdRef.current !== workspaceId) return;
      setNotes((current) => [...current, created.note].sort((a, b) => a.path.localeCompare(b.path)));
      if (proceed()) { loadNote(created.note, true); setTagTab("notes"); setMobilePanel("edit"); }
    } catch (cause) { void fail(cause, "建立頁面失敗"); }
  }, [abortActiveChat, dialogs, fail, guardDraft, loadNote, mutateNotes, notes, selectNote, toast, workspaceId]);

  return { openWikiTarget };
}
