import { useCallback, useEffect } from "react";
import { preferencesChanged } from "../restore-drafts";
import { useNoteMarkers } from "./useNoteMarkers";
import type { Bootstrap, Note } from "../types";
import { historyWorkspaceIndex, parseWorkspacePath, writeWorkspacePath } from "../workspace-route";
import type { useAppState } from "./useAppState";
import type { useNoteCache } from "./useNoteCache";
import type { useNoteSaving } from "./useNoteSaving";

export function useNavigation(appState: Pick<ReturnType<typeof useAppState>,
    "notes" | "initialRouteResolvedRef" | "setWorkspaceId" | "restoreWorkspaceView" | "historyIndexRef" |
    "workspaceId" | "workspaceIdRef" | "setSelectedTagTarget" | "setTagTab" | "canonicalNotesRef" |
    "noteIdRef" | "restoredNoteAnchorRef" | "workspaceEntryRef" | "loginGenerationRef" | "conversations" |
    "setConversationId" | "selectedConversation" | "hasDirtyDraft" | "loadNote" | "bootstrap" |
    "discardActiveChat" | "tagDirty" | "saveState" | "setMobilePanel" | "flushWorkspaceViewState" |
    "settingsOpen" | "settingsBusy" | "settingsDraft" | "setSettingsDraft" | "dialogs" | "setCredentialKeys" |
    "navigationSequenceRef" | "setQuery" | "setSettingsOpen" | "setPaletteOpen" |
    "ignoreCorrectedPopstateRef" | "setEditorMode">,
  noteCache: Pick<ReturnType<typeof useNoteCache>,
    "ensureNotesFresh">,
  noteSaving: Pick<ReturnType<typeof useNoteSaving>,
    "guardDraft" | "guardTagDraft">) {
  const { initialRouteResolvedRef, setWorkspaceId, restoreWorkspaceView, historyIndexRef, workspaceId,
    workspaceIdRef, setSelectedTagTarget, setTagTab, canonicalNotesRef, noteIdRef, restoredNoteAnchorRef,
    workspaceEntryRef, loginGenerationRef, conversations, setConversationId, selectedConversation,
    hasDirtyDraft, loadNote, bootstrap, discardActiveChat, tagDirty, saveState, setMobilePanel,
    flushWorkspaceViewState, navigationSequenceRef, setQuery, setSettingsOpen, setPaletteOpen,
    ignoreCorrectedPopstateRef, setEditorMode } = appState;
  const { markers, markOpened } = useNoteMarkers(workspaceId, appState.notes);
  const { ensureNotesFresh } = noteCache;
  const { guardDraft, guardTagDraft } = noteSaving;

  const abortActiveChat = useCallback((conversationId?: string) => discardActiveChat(conversationId), [discardActiveChat]);

  const { settingsOpen, settingsBusy, settingsDraft, setSettingsDraft, dialogs, setCredentialKeys } = appState;
  const dirtyPreferences = Boolean(settingsOpen && settingsDraft && bootstrap?.settings.preferences &&
    preferencesChanged(settingsDraft, bootstrap.settings.preferences));
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (dirtyPreferences || settingsBusy || hasDirtyDraft() || tagDirty || saveState === "saving") { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirtyPreferences, settingsBusy, hasDirtyDraft, saveState, tagDirty]);

  const openCreatedNote = useCallback((note: Note) => {
    if (workspaceIdRef.current !== note.workspace_id) return;
    restoredNoteAnchorRef.current = null;
    setConversationId("");
    setSelectedTagTarget(null);
    loadNote(note, true);
    setTagTab("notes");
    setMobilePanel("edit");
    setEditorMode("edit");
    window.requestAnimationFrame?.(() => {
      if (noteIdRef.current !== note.id || document.querySelector(".dialog-scrim")) return;
      const editor = document.querySelector<HTMLTextAreaElement>("textarea.md-source");
      editor?.focus();
      editor?.setSelectionRange(editor.value.length, editor.value.length);
    });
  }, [loadNote, setConversationId]);

  const selectNote = useCallback(async (note: Note, draftAlreadyGuarded = false) => {
    if (note.id === noteIdRef.current) {
      restoredNoteAnchorRef.current = null;
      const entry = workspaceEntryRef.current;
      const login = loginGenerationRef.current;
      await ensureNotesFresh(note.workspace_id).catch(() => null);
      if (workspaceIdRef.current !== note.workspace_id || noteIdRef.current !== note.id
        || workspaceEntryRef.current !== entry || loginGenerationRef.current !== login) return false;
      const noteConversation = conversations.find((conversation) => conversation.note_id === note.id);
      if (selectedConversation?.note_id !== note.id) setConversationId(noteConversation?.id ?? "");
      setSelectedTagTarget(null);
      setTagTab("notes");
      setMobilePanel("edit");
      void markOpened(note);
      return true;
    }
    if (note.workspace_id !== workspaceIdRef.current) return false;
    const proceed = draftAlreadyGuarded ? () => true : await guardDraft();
    if (!proceed?.()) return false;
    await ensureNotesFresh(note.workspace_id).catch(() => null);
    if (!proceed() || workspaceIdRef.current !== note.workspace_id) return false;
    restoredNoteAnchorRef.current = null;
    note = canonicalNotesRef.current?.find((item) => item.id === note.id) ?? note;
    loadNote(note, true);
    setSelectedTagTarget(null);
    setTagTab("notes");
    const noteConversation = conversations.find((conversation) => conversation.note_id === note.id);
    setConversationId(noteConversation?.id ?? "");
    setMobilePanel("edit");
    void markOpened(note);
    return true;
  }, [markOpened, conversations, ensureNotesFresh, guardDraft, loadNote, selectedConversation]);

  const closeSettings = useCallback(async (sequence = navigationSequenceRef.current) => {
    if (!settingsOpen) return true;
    if (settingsBusy) return false;
    const saved = bootstrap?.settings.preferences;
    if (dirtyPreferences &&
        !await dialogs.confirm({ title: "捨棄未儲存的偏好？", description: "已儲存的連線與同步設定會保留。", confirmLabel: "捨棄偏好", tone: "danger" })) return false;
    if (sequence !== navigationSequenceRef.current) return false;
    setSettingsDraft(saved ?? null);
    setCredentialKeys({ openrouter: "", tavily: "" });
    setSettingsOpen(false);
    return true;
  }, [settingsOpen, settingsBusy, dirtyPreferences, bootstrap, dialogs.confirm, setSettingsDraft, setCredentialKeys, setSettingsOpen]);

  const navigateWorkspace = useCallback(async (next: string, historyMode: "push" | "replace" | "pop" = "push",
    forcedConversationId?: string | null, navigationBootstrap?: Bootstrap) => {
    flushWorkspaceViewState();
    const sequence = ++navigationSequenceRef.current;
    const targetBootstrap = navigationBootstrap ?? bootstrap;
    if (next && !targetBootstrap?.workspaces.some((workspace) => workspace.id === next)) return false;
    if (next === workspaceIdRef.current) return historyMode === "pop" ? closeSettings(sequence) : true;
    const proceed = await guardDraft();
    if (!proceed?.() || navigationSequenceRef.current !== sequence) return false;
    if (!await guardTagDraft() || !proceed() || navigationSequenceRef.current !== sequence) return false;
    if (!await closeSettings(sequence) || !proceed() || navigationSequenceRef.current !== sequence) return false;
    abortActiveChat();
    setWorkspaceId(next);
    setConversationId("");
    setQuery("");
    setPaletteOpen(false);
    if (next && targetBootstrap) restoreWorkspaceView(targetBootstrap, next, forcedConversationId);
    if (historyMode !== "pop") historyIndexRef.current = writeWorkspacePath(next || null, historyMode);
    return true;
  }, [closeSettings, abortActiveChat, bootstrap, flushWorkspaceViewState, guardDraft, guardTagDraft, restoreWorkspaceView, setWorkspaceId]);

  const switchWorkspace = useCallback(async (next: string) => {
    await navigateWorkspace(next);
  }, [navigateWorkspace]);

  useEffect(() => {
    if (!initialRouteResolvedRef.current) return;
    const onPopState = async (event: PopStateEvent) => {
      if (ignoreCorrectedPopstateRef.current) {
        const route = parseWorkspacePath(window.location.pathname);
        const correctedToCurrent = historyWorkspaceIndex(event.state) === historyIndexRef.current
          && route.valid && (route.workspaceId ?? "") === workspaceIdRef.current;
        ignoreCorrectedPopstateRef.current = false;
        if (correctedToCurrent) return;
      }
      const targetIndex = historyWorkspaceIndex(event.state);
      const route = parseWorkspacePath(window.location.pathname);
      const workspace = route.valid && route.workspaceId
        ? bootstrap?.workspaces.find((item) => item.id === route.workspaceId) : undefined;
      const invalid = !route.valid || Boolean(route.workspaceId && !workspace);
      const next = workspace?.id ?? "";
      const expectedSequence = navigationSequenceRef.current + 1;
      const accepted = await navigateWorkspace(next, "pop");
      if (accepted) {
        historyIndexRef.current = targetIndex ?? historyIndexRef.current;
        if (invalid) historyIndexRef.current = writeWorkspacePath(null, "replace");
      } else if (navigationSequenceRef.current === expectedSequence
        && targetIndex !== null && targetIndex !== historyIndexRef.current) {
        ignoreCorrectedPopstateRef.current = true;
        window.history.go(historyIndexRef.current - targetIndex);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [bootstrap?.workspaces, navigateWorkspace]);

  useEffect(() => {
    if (!initialRouteResolvedRef.current || !workspaceId || bootstrap?.workspaces.some((item) => item.id === workspaceId)) return;
    void navigateWorkspace("", "replace");
  }, [bootstrap?.workspaces, navigateWorkspace, workspaceId]);

  return { closeSettings, markers, navigateWorkspace, abortActiveChat, selectNote, openCreatedNote, switchWorkspace };
}
