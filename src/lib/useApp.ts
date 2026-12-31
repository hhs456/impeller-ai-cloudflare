import { useEffect, useState } from "react";
import { api } from "./api";
import { useAppState } from "./app/useAppState";
import { useWorkspaceEffects } from "./app/useWorkspaceEffects";
import { useNoteIndex } from "./app/useNoteIndex";
import { useChatHistory } from "./app/useChatHistory";
import { useNoteCache } from "./app/useNoteCache";
import { useNoteSaving } from "./app/useNoteSaving";
import { useNavigation } from "./app/useNavigation";
import { useWorkspaceActions } from "./app/useWorkspaceActions";
import { useTagActions } from "./app/useTagActions";
import { useNoteActions } from "./app/useNoteActions";
import { useConversationActions } from "./app/useConversationActions";
import { useChatStream } from "./app/useChatStream";
import { useImportExport } from "./app/useImportExport";
import { useWorkspaceRefresh } from "./app/useWorkspaceRefresh";
import { useNoteProposals } from "./app/useNoteProposals";
import { useWikiNavigation } from "./app/useWikiNavigation";
import { useSettingsActions } from "./app/useSettingsActions";
import { usePanelEffects } from "./app/usePanelEffects";
import { useAppView } from "./app/useAppView";
import type { DialogActions } from "./app/shared";
export type { SettingsTab } from "./app/shared";

export function useApp(dialogs: DialogActions) {
  const [guide, setGuide] = useState<string>();
  const appState = useAppState(dialogs);
  useWorkspaceEffects(appState);
  // Sync downloads and restores restart the UI. Repair all workspaces in
  // sequence without blocking bootstrap or the editor on a failed cache.
  const workspaces = appState.bootstrap?.workspaces;
  useEffect(() => {
    if (import.meta.env.MODE !== "native" || !workspaces) return;
    let cancelled = false;
    void (async () => {
      for (const { id } of workspaces) {
        if (cancelled) break;
        await api("/api/workspaces/" + encodeURIComponent(id) + "/indexes").catch(() => {});
      }
    })();
    return () => { cancelled = true; };
  }, [workspaces]);
  useEffect(() => {
    if (import.meta.env.MODE !== "native" || !appState.workspaceId) return;
    const timer = setTimeout(() => {
      void api("/api/workspaces/" + encodeURIComponent(appState.workspaceId) + "/indexes").catch(() => {});
    }, 350);
    return () => clearTimeout(timer);
  }, [appState.workspaceId, appState.notes]);
  const noteIndex = useNoteIndex(appState);
  const chatHistory = useChatHistory(appState);
  const noteCache = useNoteCache(appState);
  const noteSaving = useNoteSaving(appState, noteCache);
  const navigation = useNavigation(appState, noteCache, noteSaving);
  const workspaceActions = useWorkspaceActions(appState, noteCache, noteSaving, navigation);
  const tagActions = useTagActions(appState, noteCache, noteSaving, navigation);
  const noteActions = useNoteActions(appState, noteCache, noteSaving);
  const conversationActions = useConversationActions(appState, noteCache, noteSaving, navigation);
  const chatStream = useChatStream(appState, noteCache, noteSaving);
  const importExport = useImportExport(appState, noteCache, conversationActions);
  const workspaceRefresh = useWorkspaceRefresh(appState, noteCache);
  const noteProposals = useNoteProposals(appState, noteSaving, navigation);
  const wikiNavigation = useWikiNavigation(appState, noteCache, noteSaving, navigation);
  const settingsActions = useSettingsActions(appState);
  usePanelEffects(appState, noteCache, noteSaving);
  const appView = useAppView(appState);

  const { refreshModelCatalog, workspaceId, workspaceIdRef, tagTargetsDisabledWorkspaceRef, tagTargetsEnabled,
    tagTargetsStatus, selectedTagTarget, setTagTab, workspaceTags, selectedTagId, selectedTag,
    tagDraftRef, tagSavedDescriptionRef, fail, tagIndexStatus, query, setTagRefresh, selectedNote,
    conversations, setConversationId, noteId, notes, setChatError, conversationId,
    messagesViewport, messages, messagesReadyConversationId, messagesEnd, chatLoading, conversationPage,
    loadingOlder, reasoningState, selectedConversation, hasDirtyDraft, saveInFlight, setEditorMode,
    bootstrap, draftRevision, draftHistory, editorMode, tagDirty, tagSaving, saveState, setMobilePanel,
    flushWorkspaceViewState, setQuery, setSettingsOpen, setPaletteOpen, selectedWorkspace, setDraft,
    tagEditConflict, setTagSearch, tagTargets, tagNotesHasMore, tagNotesLoading, tagTargetNotesHasMore,
    tagTargetNotesLoading, manualMove, chatInput, agentImportHandoff, setChatInput,
    preNotesEnabled, preWebEnabled, modelCatalog, settingsOpen, mobilePanel, settingsTab,
    switchingVariant, setImportPreview, setTagImportChoices, importPreview, tagImportPreview, importName,
    tagImportChoices, chatRequestOwner, setProposal, proposal, settingsDraft, setSettingsDraft,
    credentialKeys, setCredentialKeys, paletteOpen, paletteQuery, setTagDetailRefresh,
    persistWorkspaceView, tagTab, loading, accessBlocked, theme, toggleTheme, online, conflictMessage,
    workspaceViewState, stageWorkspaceView, tagLoading, tagSearch, tagTargetsLoading,
    tagTargetNotesStatus, tagDraft, setTagDraft, tagNotes, draft, getDraft, setDraftSelection,
    beginDraftComposition, endDraftComposition, undoDraft, redoDraft, savedBody, version, saveError,
    dirty, indexStatusRefreshing, wikiImpact, chatError, chatNearBottom, chatHasOverflow,
    setPreNotesEnabled, setPreWebEnabled, importSkipped, importBusy, proposalBusy, proposalWebEnabled,
    setProposalWebEnabled, conversationUsage, setSettingsTab, settingsBusy, modelLoading, modelError,
    credentialBusy, setPaletteQuery, searchHits, searchBusy, noteSyncedAt, noteSyncError,
    exportingConversationIds, openrouterReady } = appState;
  const { refreshNoteIndexStatus, currentBacklinks } = noteIndex;
  const { jumpToChatBottom, loadOlderMessages, loadMessageReasoning } = chatHistory;
  const { saveNote, saveAndView, checkWikiImpact } = noteSaving;
  const { selectNote, switchWorkspace } = navigation;
  const { createNote, createWorkspace, createWorkspaceWithName, renameWorkspace, editWorkspaceDescription,
    deleteWorkspace } = workspaceActions;
  const { loadMoreTagTargetNotes, reloadWorkspaceTagDescription, createWorkspaceTag,
    saveWorkspaceTagDescription, renameWorkspaceTag, addWorkspaceTagAlias, removeWorkspaceTagAlias,
    mergeWorkspaceTag, deleteWorkspaceTag, rewriteWorkspaceTagAlias, selectTagTarget, selectWorkspaceTag,
    openTagByName, openLegacyTagByName, openTagNote, loadMoreTagNotes, addNoteTag } = tagActions;
  const { reloadRemoteNote, saveDraftAsCopy, renameOrMoveNote, deleteNote } = noteActions;
  const { newConversation, selectConversation, renameConversation, editConversationSubtitle,
    deleteConversation, updateConversation, openManualMove, previewManualMove, executeManualMove,
    closeManualMove } = conversationActions;
  const { rollbackMessage, editMessage, selectAnswerVariant, sendMessage, stopChat } = chatStream;
  const { handleImport, runImport, closeImportPreview, createAgentImportHandoff, clearAgentImportHandoff,
    exportNotes, exportChats, exportConversation, downloadAgentExport } = importExport;
  const { refreshWorkspace } = workspaceRefresh;
  const { requestNoteProposal, applyNoteProposal, openMessageProposal } = noteProposals;
  const { openWikiTarget } = wikiNavigation;
  const { saveSettings, saveCredential, deleteCredential } = settingsActions;
  const { visibleNotes, tagTargetsAvailable, noteTargetIds, selectedTagTargetNotes, tagResolveMessage,
    workspaceConversations, visibleModels, modelQuery, setModelQuery, sidebarWidth, chatWidth,
    resizeSidebar, resizeChat } = appView;

  return {
    guide, setGuide, dialogs, toast: appState.toast,
    mutateSavedNotes: <T,>(action: () => Promise<T>) => noteCache.mutateNotes([workspaceId], async () => {
      if (appState.workspaceIdRef.current !== workspaceId || appState.noteIdRef.current !== noteId
        || saveInFlight.current.size || hasDirtyDraft() || tagDraftRef.current !== tagSavedDescriptionRef.current)
        throw new Error("請先儲存草稿並確認目前工作區。");
      return action();
    }),
    loading, accessBlocked, bootstrap, setBootstrap: appState.setBootstrap, theme, toggleTheme, online, conflictMessage,
    workspaceId, closeSettings: navigation.closeSettings, switchWorkspace, selectedWorkspace, workspaceViewState, persistWorkspaceView, stageWorkspaceView, flushWorkspaceViewState,
    noteMarkers: navigation.markers, notes, visibleNotes, noteId, selectNote, createNote, selectedNote,
    workspaceTags, tagIndexStatus, tagLoading, tagSearch, setTagSearch, tagTab, setTagTab, selectedTag, selectedTagId,
    tagTargetsEnabled, tagTargetsAvailable, tagTargets, tagTargetsStatus, tagTargetsLoading, noteTargetIds, selectedTagTarget, selectedTagTargetNotes,
    tagTargetNotesStatus, tagTargetNotesLoading, tagTargetNotesHasMore, loadMoreTagTargetNotes, tagResolveMessage,
    tagDraft, setTagDraft, tagDirty, tagSaving, tagEditConflict, reloadWorkspaceTagDescription,
    tagNotes, tagNotesLoading, tagNotesHasMore, createWorkspaceTag, saveWorkspaceTagDescription,
    renameWorkspaceTag, addWorkspaceTagAlias, removeWorkspaceTagAlias, mergeWorkspaceTag, deleteWorkspaceTag,
    rewriteWorkspaceTagAlias,
    selectTagTarget, selectWorkspaceTag, openTagByName, openWorkspaceTagByName: openLegacyTagByName, openTagNote,
    loadMoreTagNotes, refreshTagIndex: () => {
      if (tagTargetsDisabledWorkspaceRef.current === workspaceIdRef.current) tagTargetsDisabledWorkspaceRef.current = "";
      setTagRefresh((value) => value + 1);
      setTagDetailRefresh((value) => value + 1);
    },
    draft, getDraft, setDraft, draftRevision: draftRevision.current, setDraftSelection, beginDraftComposition, endDraftComposition,
    undoDraft, redoDraft, canUndoDraft: draftHistory.current.canUndo, canRedoDraft: draftHistory.current.canRedo,
    hasPendingEdits: () => saveInFlight.current.size > 0 || hasDirtyDraft() || tagDraftRef.current !== tagSavedDescriptionRef.current,
    savedBody, version, saveState, saveError, dirty, saveNote, saveAndView, reloadRemoteNote, addNoteTag,
    indexStatusRefreshing, refreshNoteIndexStatus,
    wikiImpact, checkWikiImpact,
    saveDraftAsCopy, renameOrMoveNote, deleteNote, currentBacklinks,
    editorMode, setEditorMode, mobilePanel, setMobilePanel, query, setQuery,
    conversations, workspaceConversations, conversationId, setConversationId,
    selectedConversation, newConversation, selectConversation, renameConversation, editConversationSubtitle, deleteConversation, updateConversation,
    rollbackMessage, editMessage, selectAnswerVariant,
    messages, messagesReadyConversationId, chatInput, setChatInput, chatLoading, chatRequestOwner, chatError, setChatError,
    sourceBusy: chatStream.sourceBusy, withSourceConversation: chatStream.withSourceConversation,
    sendMessage, stopChat, messagesEnd, messagesViewport, chatNearBottom, jumpToChatBottom,
    chatHasOverflow,
    conversationPage, loadingOlder, loadOlderMessages, reasoningState, loadMessageReasoning, switchingVariant,
    preNotesEnabled, setPreNotesEnabled, preWebEnabled, setPreWebEnabled,
    importPreview, tagImportPreview, tagImportChoices, setTagImportChoices, importName, importSkipped, importBusy, handleImport, runImport, setImportPreview, closeImportPreview,
    createAgentImportHandoff, agentImportHandoff, clearAgentImportHandoff,
    manualMove, openManualMove, previewManualMove, executeManualMove, closeManualMove,
    proposal, setProposal, proposalBusy, requestNoteProposal, applyNoteProposal, openMessageProposal,
    proposalWebEnabled, setProposalWebEnabled, conversationUsage,
    openWikiTarget,
    settingsOpen, setSettingsOpen, settingsTab, setSettingsTab, settingsDraft, setSettingsDraft,
    settingsBusy, saveSettings, modelCatalog, visibleModels,
    modelQuery, setModelQuery, modelLoading, modelError, refreshModelCatalog,
    credentialKeys, setCredentialKeys, credentialBusy, saveCredential, deleteCredential,
    paletteOpen, setPaletteOpen, paletteQuery, setPaletteQuery, searchHits, searchBusy, noteSyncedAt, noteSyncError,
    exportNotes, exportChats, exportConversation, exportingConversationIds, downloadAgentExport, refreshWorkspace, createWorkspace, createWorkspaceWithName, renameWorkspace,
    editWorkspaceDescription, deleteWorkspace, fail,
    sidebarWidth, chatWidth, resizeSidebar, resizeChat,
    openrouterReady
  };
}

export type AppController = ReturnType<typeof useApp>;
