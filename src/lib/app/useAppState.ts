import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, isAccessFailure } from "../api";
import { mergeChatTransientMessage } from "../chat-messages";
import { applyTheme, readTheme } from "../theme";
import { EditorHistory } from "../editor-history";
import type { EditorHistoryEntry } from "../editor-history";
import type { EditorSelection } from "../editor-commands";
import type { Theme } from "../theme";
import type { AiCallUsage, AgentImportHandoff, Bootstrap, Conversation, ConversationPage, EditorMode, ImportItem,
    ImportTagItem, ManualMoveState, Message, MobilePanel, ModelInfo, Note, Preferences, Provider,
    SaveState, SearchHit, Source, TagIndexStatus, TagTarget, TagTargetNote, TagTargetResolution,
    WorkspaceTag, WorkspaceTagNote } from "../types";
import { useToast } from "../../ui/toast";
import { activateNoteCacheScope, invalidateNoteSnapshots } from "../note-cache";
import type { NoteCacheGeneration } from "../note-cache";
import { writeWorkspacePath } from "../workspace-route";
import { readWorkspaceViewState, writeWorkspaceViewState } from "../workspace-view-state";
import type { WorkspaceViewState } from "../workspace-view-state";
import { type SettingsTab, type DialogActions, type Backlink, type WikiImpact, type ActiveChatContext, type ChatTransientMessage } from "./shared";

export function useAppState(dialogs: DialogActions) {
  const toast = useToast();
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [loading, setLoading] = useState(true);
  const [accessBlocked, setAccessBlocked] = useState(false);
  const [conflictMessage, setConflictMessage] = useState("");

  const [workspaceId, setWorkspaceIdState] = useState("");
  const [notes, setNotes] = useState<Note[]>([]);
  const [canonicalNotes, setCanonicalNotes] = useState<Note[] | null>(null);
  const [noteSyncedAt, setNoteSyncedAt] = useState(0);
  const [noteSyncError, setNoteSyncError] = useState("");
  const [workspaceTags, setWorkspaceTags] = useState<WorkspaceTag[]>([]);
  const [tagIndexStatus, setTagIndexStatus] = useState<TagIndexStatus>({ status: "pending", indexed: 0, total: 0 });
  const [tagTargetsEnabled, setTagTargetsEnabled] = useState(false);
  const [tagTargets, setTagTargets] = useState<TagTarget[]>([]);
  const [tagTargetsStatus, setTagTargetsStatus] = useState<TagIndexStatus>({ status: "pending", indexed: 0, total: 0 });
  const [tagTargetsLoading, setTagTargetsLoading] = useState(false);
  const [selectedTagTarget, setSelectedTagTarget] = useState<TagTarget | null>(null);
  const [tagTargetNotes, setTagTargetNotes] = useState<TagTargetNote[]>([]);
  const [tagTargetNotesStatus, setTagTargetNotesStatus] = useState<"pending" | "failed" | "ready">("pending");
  const [tagTargetNotesLoading, setTagTargetNotesLoading] = useState(false);
  const [tagTargetNotesHasMore, setTagTargetNotesHasMore] = useState(false);
  const [tagTargetNotesCursor, setTagTargetNotesCursor] = useState<string | null>(null);
  const [tagLoading, setTagLoading] = useState(false);
  const [tagSearch, setTagSearch] = useState("");
  const [tagRefresh, setTagRefresh] = useState(0);
  const [tagDetailRefresh, setTagDetailRefresh] = useState(0);
  const [tagTab, setTagTab] = useState<"notes" | "tags" | "files">("notes");
  const [selectedTagId, setSelectedTagId] = useState("");
  const [tagNotes, setTagNotes] = useState<WorkspaceTagNote[]>([]);
  const [tagNotesLoading, setTagNotesLoading] = useState(false);
  const [tagNotesHasMore, setTagNotesHasMore] = useState(false);
  const [tagNotesCursor, setTagNotesCursor] = useState<string | null>(null);
  const [tagFilterResult, setTagFilterResult] = useState<{
    key: string; status: "pending" | "failed" | "ready"; resolution?: TagTargetResolution; tagId?: string; ids: Set<string> | null;
  } | null>(null);
  const [tagDraft, setTagDraftState] = useState("");
  const [tagSavedDescription, setTagSavedDescription] = useState("");
  const [tagSaving, setTagSaving] = useState(false);
  const [tagEditConflict, setTagEditConflict] = useState(false);
  const [noteId, setNoteId] = useState("");
  const [draft, setDraftState] = useState("");
  const [savedBody, setSavedBody] = useState("");
  const [version, setVersion] = useState(0);
  const [saveState, setSaveStateState] = useState<SaveState>("saved");
  const [saveError, setSaveError] = useState("");
  const [indexStatusRefreshing, setIndexStatusRefreshing] = useState(false);
  const [wikiImpact, setWikiImpact] = useState<WikiImpact | null>(null);
  const [editorMode, setEditorMode] = useState<EditorMode>("preview");
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>("edit");
  const [workspaceViewState, setWorkspaceViewState] = useState<WorkspaceViewState | null>(null);
  const [query, setQuery] = useState("");

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationId, setConversationIdState] = useState("");
  const conversationIdRef = useRef(conversationId);
  const setConversationId = useCallback((next: string) => {
    conversationIdRef.current = next;
    setConversationIdState(next);
  }, []);
  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesReadyConversationId, setMessagesReadyConversationId] = useState("");
  const [exportingConversationIds, setExportingConversationIds] = useState<Set<string>>(() => new Set());
  const [chatNearBottom, setChatNearBottom] = useState(true);
  const [chatHasOverflow, setChatHasOverflow] = useState(false);
  const [conversationUsage, setConversationUsage] = useState<AiCallUsage[]>([]);
  const [conversationPage, setConversationPage] = useState<ConversationPage>({ hasOlder: false, olderCursor: null });
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [switchingVariant, setSwitchingVariant] = useState<string | null>(null);
  const [reasoningState, setReasoningState] = useState<Record<string, { status: "loading" | "loaded" | "error"; text?: string; error?: string }>>({});
  const [chatInput, setChatInput] = useState("");
  const [chatLoading, setChatLoading] = useState(false);
  const [chatRequestOwner, setChatRequestOwner] = useState<{ workspaceId: string; conversationId: string | null; noteId: string | null } | null>(null);
  const [chatError, setChatError] = useState("");
  const [preNotesEnabled, setPreNotesEnabled] = useState(true);
  const [preWebEnabled, setPreWebEnabled] = useState(false);

  const [importPreview, setImportPreview] = useState<ImportItem[] | null>(null);
  const [tagImportPreview, setTagImportPreview] = useState<ImportTagItem[]>([]);
  const [tagImportChoices, setTagImportChoices] = useState<Record<string, "apply" | "replace" | "skip">>({});
  const [importName, setImportName] = useState("");
  const [importSkipped, setImportSkipped] = useState(0);
  const [importBusy, setImportBusy] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [agentImportHandoff, setAgentImportHandoff] = useState<AgentImportHandoff | null>(null);
  const [manualMove, setManualMove] = useState<ManualMoveState | null>(null);

  const [backlinkResult, setBacklinkResult] = useState<{ key: string; backlinks?: Backlink[]; error?: string } | null>(null);
  const [proposal, setProposal] = useState<{ base: string; body: string; version: number; instruction: string; noteId?: string; sources?: Source[]; retrievalUnavailable?: boolean; webSearchPerformed?: boolean } | null>(null);
  const [proposalBusy, setProposalBusy] = useState(false);
  const [proposalWebEnabled, setProposalWebEnabledState] = useState(false);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("providers");
  const [settingsDraft, setSettingsDraft] = useState<Preferences | null>(null);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [modelCatalog, setModelCatalog] = useState<ModelInfo[]>([]);
  const [modelLoading, setModelLoading] = useState(false);
  const [modelError, setModelError] = useState("");
  const [credentialKeys, setCredentialKeys] = useState({ openrouter: "", tavily: "" });
  const [credentialBusy, setCredentialBusy] = useState<Provider | "">("");

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searchBusy, setSearchBusy] = useState(false);

  const [online, setOnline] = useState(() => navigator.onLine);
  const [theme, setTheme] = useState<Theme>(() => readTheme());

  const saveInFlight = useRef(new Set<string>());
  const saveStateRef = useRef<SaveState>("saved");
  const draftRevision = useRef(0);
  const impactRequest = useRef(0);
  const draftRef = useRef(draft);
  const savedBodyRef = useRef(savedBody);
  const versionRef = useRef(version);
  const selectedNoteRef = useRef<Note | undefined>(undefined);
  const proposalWebEnabledRef = useRef(false);
  const proposalWebNoteIdRef = useRef("");
  const noteIdRef = useRef(noteId);
  const workspaceIdRef = useRef(workspaceId);
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const canonicalNotesRef = useRef<Note[] | null>(null);
  const noteSyncedAtRef = useRef(0);
  const lateEmbeddingChecks = useRef(new Set<string>());
  const noteCacheInvalidatedRef = useRef(true);
  const invalidatedNoteWorkspacesRef = useRef(new Set<string>());
  const workspaceEntryRef = useRef(0);
  const navigationSequenceRef = useRef(0);
  const workspaceViewStateRef = useRef<WorkspaceViewState | null>(null);
  const pendingViewWriteRef = useRef(false);
  const pendingViewRestoreRef = useRef<{ workspaceId: string; entry: number; state: WorkspaceViewState } | null>(null);
  const restoredNoteAnchorRef = useRef<{ noteId: string; conversationId: string } | null>(null);
  const initialRouteResolvedRef = useRef(false);
  const historyIndexRef = useRef(0);
  const ignoreCorrectedPopstateRef = useRef(false);
  const noteRequestSequenceRef = useRef(new Map<string, number>());
  const noteReadsInFlightRef = useRef(new Map<string, { generation: NoteCacheGeneration | null; cacheScope: string; login: number; entry: number; sequence: number; force: boolean; promise: Promise<Note[] | null> }>());
  const loadCompleteNotesRef = useRef<(targetWorkspace: string, force?: boolean) => Promise<Note[] | null>>(async () => null);
  const loginGenerationRef = useRef(0);
  const activeCacheScopeRef = useRef("");
  const tagTargetsDisabledWorkspaceRef = useRef("");
  const tagChildRecheckRef = useRef("");
  const tagDraftRef = useRef("");
  const tagSavedDescriptionRef = useRef("");
  const tagDraftTagIdRef = useRef("");
  const tagEditVersionRef = useRef(0);
  const activeChatRequest = useRef<string | null>(null);
  const activeChatConversationId = useRef<string | null>(null);
  const chatAbort = useRef<AbortController | null>(null);
  const activeChatContext = useRef<ActiveChatContext | null>(null);
  const chatTransientMessages = useRef(new Map<string, ChatTransientMessage>());
  const conversationHistoryRequest = useRef(0);
  const exportingConversationIdsRef = useRef(new Set<string>());
  const preferredMoveConversationId = useRef<string | null>(null);
  const noteConversationRequestRef = useRef(0);
  const manualMoveRequest = useRef(0);
  const messagesEnd = useRef<HTMLDivElement>(null);
  const messagesViewport = useRef<HTMLDivElement>(null);
  const suppressAutoScroll = useRef(false);
  const chatNearBottomRef = useRef(true);
  const chatFollowPausedByUser = useRef(false);
  const chatScrollIntent = useRef(false);
  const previousChatScrollTop = useRef(0);
  const chatRestorePendingRef = useRef(false);
  const pendingPreviousAnswers = useRef(new Map<string, Message>());
  const draftHistory = useRef(new EditorHistory());

  const setSaveState = useCallback((next: SaveState | ((current: SaveState) => SaveState)) => {
    const value = typeof next === "function" ? next(saveStateRef.current) : next;
    saveStateRef.current = value;
    setSaveStateState(value);
  }, []);

  const selectedWorkspace = bootstrap?.workspaces.find((workspace) => workspace.id === workspaceId);
  const selectedNote = notes.find((note) => note.id === noteId);
  const selectedTag = workspaceTags.find((tag) => tag.id === selectedTagId);
  const selectedConversation = conversations.find((conversation) => conversation.id === conversationId);
  const tagNoteFingerprint = useMemo(() => notes.map(({ id, version }) => `${id}:${version}`).join("|"), [notes]);
  const dirty = Boolean(noteId && draft !== savedBody);
  const tagDirty = Boolean(selectedTagId && tagDraft !== tagSavedDescription);
  const openrouterReady = Boolean((bootstrap?.settings.credentials.openrouter.available || bootstrap?.settings.credentials.openrouter.configured));
  const hasPendingEmbeddings = notes.some((note) => note.embedding_status === "pending");

  const setProposalWebEnabled = useCallback((enabled: boolean) => {
    proposalWebEnabledRef.current = enabled;
    setProposalWebEnabledState(enabled);
  }, []);

  const writeChatTransientMessage = useCallback((context: ActiveChatContext, message: Message) => {
    if (activeChatContext.current !== context || loginGenerationRef.current !== context.loginGeneration
      || activeCacheScopeRef.current !== context.cacheScope || workspaceIdRef.current !== context.workspaceId) return;
    context.message = message;
    if (!context.conversationId) return;
    chatTransientMessages.current.set(context.conversationId, { message, previousSelectedReplyId: context.previousSelectedReplyId });
    if (workspaceIdRef.current === context.workspaceId && conversationIdRef.current === context.conversationId
      && loginGenerationRef.current === context.loginGeneration && activeCacheScopeRef.current === context.cacheScope) {
      setMessages((current) => mergeChatTransientMessage(current, message));
    }
  }, []);

  const mergeLoadedChatMessages = useCallback((conversationId: string, loaded: Message[]) => {
    const transient = chatTransientMessages.current.get(conversationId);
    if (!transient) return loaded;
    const parent = loaded.find((message) => message.id === transient.message.reply_to_message_id && message.role === "user");
    if (parent?.selected_reply_id && parent.selected_reply_id !== transient.previousSelectedReplyId
      && loaded.some((message) => message.id === parent.selected_reply_id && message.role === "assistant")) {
      chatTransientMessages.current.delete(conversationId);
      return loaded;
    }
    if (loaded.some((message) => message.id === transient.message.id && !message.id.startsWith("pending-"))) {
      chatTransientMessages.current.delete(conversationId);
      return loaded;
    }
    return mergeChatTransientMessage(loaded, transient.message);
  }, []);

  useEffect(() => { if (noteIdRef.current === selectedNote?.id) selectedNoteRef.current = selectedNote; }, [selectedNote]);
  useLayoutEffect(() => {
    setMessages([]);
    setMessagesReadyConversationId("");
    setConversationUsage([]);
    setConversationPage({ hasOlder: false, olderCursor: null });
    setReasoningState({});
    const saved = workspaceViewStateRef.current?.scroll[`chat:${conversationId}`];
    chatRestorePendingRef.current = Boolean(conversationId && saved);
    chatNearBottomRef.current = !saved || saved.bottom === true;
    chatFollowPausedByUser.current = Boolean(saved && !saved.bottom);
    setChatNearBottom(chatNearBottomRef.current);
    if (messagesViewport.current) messagesViewport.current.scrollTop = 0;
  }, [conversationId]);

  const commitDraft = useCallback((next: string) => {
    if (next === draftRef.current) return false;
    draftRef.current = next;
    draftRevision.current++;
    impactRequest.current++;
    setDraftState(next);
    setWikiImpact(null);
    setSaveError("");
    setSaveState((state) => state === "blocked" || state === "error" ? "saved" : state);
    return true;
  }, []);
  const setDraft = useCallback((next: string, options: { kind?: "input" | "command" | "replace"; selection?: EditorSelection } = {}) => {
    if (options.kind === "replace") draftHistory.current.reset(noteIdRef.current, next, options.selection);
    else draftHistory.current.record(noteIdRef.current, next, options.selection, options.kind === "command" ? "command" : "input");
    commitDraft(next);
  }, [commitDraft]);
  const setDraftSelection = useCallback((selection: EditorSelection) => {
    draftHistory.current.updateSelection(noteIdRef.current, selection);
  }, []);
  const beginDraftComposition = useCallback((selection?: EditorSelection) => {
    draftHistory.current.beginComposition(noteIdRef.current, draftRef.current, selection);
  }, []);
  const endDraftComposition = useCallback((next: string, selection?: EditorSelection) => {
    draftHistory.current.endComposition(noteIdRef.current, next, selection);
    commitDraft(next);
  }, [commitDraft]);
  const undoDraft = useCallback((): EditorHistoryEntry | null => {
    const entry = draftHistory.current.undo(noteIdRef.current);
    if (entry) commitDraft(entry.value);
    return entry;
  }, [commitDraft]);
  const redoDraft = useCallback((): EditorHistoryEntry | null => {
    const entry = draftHistory.current.redo(noteIdRef.current);
    if (entry) commitDraft(entry.value);
    return entry;
  }, [commitDraft]);
  const getDraft = useCallback(() => draftRef.current, []);

  const setTagDraft = useCallback((next: string) => {
    tagDraftRef.current = next;
    setTagDraftState(next);
    setTagEditConflict(false);
  }, []);

  const syncTagDraft = useCallback((tag?: WorkspaceTag) => {
    const next = tag?.description_md ?? "";
    tagDraftTagIdRef.current = tag?.id ?? "";
    tagDraftRef.current = next;
    tagSavedDescriptionRef.current = next;
    tagEditVersionRef.current = tag?.version ?? 0;
    setTagDraftState(next);
    setTagSavedDescription(next);
    setTagEditConflict(false);
  }, []);

  const setBaseline = useCallback((note: Note | undefined) => {
    savedBodyRef.current = note?.body ?? "";
    versionRef.current = note?.version ?? 0;
    setSavedBody(savedBodyRef.current);
    setVersion(versionRef.current);
  }, []);

  const loadNote = useCallback((note?: Note, newSession = false) => {
    draftRevision.current++;
    impactRequest.current++;
    noteIdRef.current = note?.id ?? "";
    selectedNoteRef.current = note;
    setNoteId(noteIdRef.current);
    setBaseline(note);
    draftHistory.current.reset(noteIdRef.current, savedBodyRef.current);
    setDraft(savedBodyRef.current);
    setSaveState("saved");
    if (newSession && note) setEditorMode("preview");
    setConflictMessage("");
    setSaveError("");
    setWikiImpact(null);
  }, [setBaseline, setDraft, setSaveState]);

  const setWorkspaceId = useCallback((next: string) => {
    if (workspaceIdRef.current === next) return;
    workspaceEntryRef.current++;
    workspaceIdRef.current = next;
    tagTargetsDisabledWorkspaceRef.current = "";
    loadNote();
    workspaceViewStateRef.current = null;
    pendingViewRestoreRef.current = null;
    restoredNoteAnchorRef.current = null;
    setWorkspaceViewState(null);
    setNotes([]);
    canonicalNotesRef.current = null;
    setCanonicalNotes(null);
    noteSyncedAtRef.current = 0;
    setNoteSyncedAt(0);
    setNoteSyncError("");
    noteCacheInvalidatedRef.current = invalidatedNoteWorkspacesRef.current.has(next);
    setWorkspaceTags([]);
    setTagIndexStatus({ status: "pending", indexed: 0, total: 0 });
    setTagTargetsEnabled(false);
    setTagTargets([]);
    setTagTargetsStatus({ status: "pending", indexed: 0, total: 0 });
    setSelectedTagTarget(null);
    setTagTargetNotes([]);
    setTagTargetNotesStatus("pending");
    setTagTargetNotesHasMore(false);
    setTagTargetNotesCursor(null);
    setTagFilterResult(null);
    setSelectedTagId("");
    setTagNotes([]);
    setTagSearch("");
    setTagTab("notes");
    syncTagDraft();
    setWorkspaceIdState(next);
  }, [loadNote, syncTagDraft]);

  const restoreWorkspaceView = useCallback((data: Bootstrap, id: string, forcedConversationId?: string | null) => {
    const state = readWorkspaceViewState(data.identity?.cacheScope ?? "", id);
    const entry = workspaceEntryRef.current;
    const requestedConversationId = forcedConversationId === undefined ? state.conversationId : forcedConversationId ?? "";
    const conversation = forcedConversationId !== undefined ? undefined
      : data.conversations.find((item) => item.id === requestedConversationId && item.workspace_id === id)
        ?? (requestedConversationId && state.noteId ? data.conversations.find((item) => item.workspace_id === id && item.note_id === state.noteId) : undefined);
    const restored = { ...state, conversationId: forcedConversationId !== undefined ? requestedConversationId : conversation?.id ?? "" };
    workspaceViewStateRef.current = restored;
    pendingViewRestoreRef.current = { workspaceId: id, entry, state: restored };
    setWorkspaceViewState(restored);
    setConversationId(restored.conversationId);
    setMobilePanel(restored.mobilePanel);
    setEditorMode(restored.editorMode);
    setTagTab(restored.tagTab);
    restoredNoteAnchorRef.current = restored.noteId && restored.conversationId
      ? { noteId: restored.noteId, conversationId: restored.conversationId } : null;
  }, []);

  const persistWorkspaceView = useCallback((patch: Partial<WorkspaceViewState>) => {
    const current = workspaceViewStateRef.current;
    if (!current || current.workspaceId !== workspaceIdRef.current) return;
    const next = { ...current, ...patch,
      scroll: patch.scroll ? { ...current.scroll, ...patch.scroll } : current.scroll };
    workspaceViewStateRef.current = next;
    setWorkspaceViewState(next);
    writeWorkspaceViewState(next);
  }, []);

  const stageWorkspaceView = useCallback((patch: Partial<WorkspaceViewState>) => {
    const current = workspaceViewStateRef.current;
    if (!current || current.workspaceId !== workspaceIdRef.current) return;
    workspaceViewStateRef.current = { ...current, ...patch,
      scroll: patch.scroll ? { ...current.scroll, ...patch.scroll } : current.scroll };
    pendingViewWriteRef.current = true;
  }, []);

  const flushWorkspaceViewState = useCallback(() => {
    if (!pendingViewWriteRef.current) return;
    const current = workspaceViewStateRef.current;
    pendingViewWriteRef.current = false;
    if (!current || current.workspaceId !== workspaceIdRef.current) return;
    setWorkspaceViewState(current);
    writeWorkspaceViewState(current);
  }, []);

  const hasDirtyDraft = useCallback(() => draftRef.current !== savedBodyRef.current, []);

  const discardActiveChat = useCallback((conversationId?: string) => {
    const context = activeChatContext.current;
    if (conversationId && context?.conversationId !== conversationId) return;
    if (!activeChatRequest.current) {
      if (conversationId) {
        chatTransientMessages.current.delete(conversationId);
        if (conversationIdRef.current === conversationId) conversationHistoryRequest.current++;
        if (context?.conversationId === conversationId) activeChatContext.current = null;
      }
      else {
        chatTransientMessages.current.clear();
        activeChatContext.current = null;
        conversationHistoryRequest.current++;
      }
      return;
    }
    if (conversationId) {
      if (context?.conversationId) chatTransientMessages.current.delete(context.conversationId);
      if (conversationIdRef.current === conversationId) conversationHistoryRequest.current++;
    } else {
      chatTransientMessages.current.clear();
      conversationHistoryRequest.current++;
    }
    activeChatRequest.current = null;
    activeChatConversationId.current = null;
    activeChatContext.current = null;
    chatAbort.current?.abort();
    chatAbort.current = null;
    setChatRequestOwner(null);
    setChatLoading(false);
  }, []);

  useEffect(() => {
    if (proposalWebNoteIdRef.current === noteId) return;
    proposalWebNoteIdRef.current = noteId;
    const noteConversation = conversations.find((conversation) => conversation.note_id === selectedNote?.id);
    setProposalWebEnabled(Boolean(noteConversation?.web_enabled));
  }, [conversations, noteId]); // eslint-disable-line react-hooks/exhaustive-deps

  const fail = useCallback((cause: unknown, fallback: string) => {
    const message = cause instanceof Error ? cause.message : fallback;
    if (isAccessFailure(message)) setAccessBlocked(true);
    else toast({ tone: "error", title: fallback, detail: message });
    return message;
  }, [toast]);

  const loadBootstrap = useCallback(async () => {
    const data = await api<Bootstrap>("/api/bootstrap");
    const nextCacheScope = data.identity?.cacheScope ?? "";
    if (activeCacheScopeRef.current && activeCacheScopeRef.current !== nextCacheScope) {
      discardActiveChat();
      flushWorkspaceViewState();
      loginGenerationRef.current++;
      workspaceEntryRef.current++;
      const previousScope = activeCacheScopeRef.current;
      activeCacheScopeRef.current = "";
      await invalidateNoteSnapshots(previousScope, undefined, true, true).catch(() => {});
      workspaceIdRef.current = "";
      setWorkspaceIdState("");
      loadNote();
      setConversationId("");
      setMessages([]);
      setQuery("");
      workspaceViewStateRef.current = null;
      pendingViewRestoreRef.current = null;
      restoredNoteAnchorRef.current = null;
      setWorkspaceViewState(null);
      initialRouteResolvedRef.current = true;
      historyIndexRef.current = writeWorkspacePath(null, "replace");
      setNotes([]);
      canonicalNotesRef.current = null;
      setCanonicalNotes(null);
      noteSyncedAtRef.current = 0;
      setNoteSyncedAt(0);
      noteCacheInvalidatedRef.current = false;
      invalidatedNoteWorkspacesRef.current.clear();
    }
    if (nextCacheScope) {
      activeCacheScopeRef.current = nextCacheScope;
      await activateNoteCacheScope(nextCacheScope).catch(() => {});
    }
    setBootstrap(data);
    setSettingsDraft((current) => (settingsOpen ? current ?? data.settings.preferences : data.settings.preferences));
    setConversations(data.conversations);
    return data;
  }, [discardActiveChat, flushWorkspaceViewState, settingsOpen]);

  const catalogGeneration = useRef(0);
  const refreshModelCatalog = useCallback(async () => {
    const generation = ++catalogGeneration.current;
    setModelLoading(true);
    setModelError("");
    try {
      const result = await api<{ models: ModelInfo[] }>("/api/settings/models", import.meta.env.MODE === "native" ? {
        method: "POST", body: JSON.stringify({ workspace: workspaceIdRef.current, conversation: conversationIdRef.current })
      } : undefined);
      if (generation !== catalogGeneration.current) return;
      setModelCatalog(result.models);
    } catch (cause) {
      if (generation !== catalogGeneration.current) return;
      setModelCatalog([]);
      setModelError(cause instanceof Error ? cause.message : "模型目錄載入失敗");
    } finally {
      if (generation === catalogGeneration.current) setModelLoading(false);
    }
  }, []);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const toggleTheme = useCallback(() => setTheme((current) => (current === "dark" ? "light" : "dark")), []);

  return { setOnline, loadBootstrap, initialRouteResolvedRef, setWorkspaceId, restoreWorkspaceView,
    historyIndexRef, refreshModelCatalog, setAccessBlocked, toast, setLoading, workspaceId,
    setWorkspaceTags, setTagIndexStatus, workspaceIdRef, setTagLoading, tagNoteFingerprint, tagRefresh,
    setTagTargets, setTagTargetsStatus, setTagTargetsLoading, tagTargetsDisabledWorkspaceRef,
    setTagTargetsEnabled, setTagTargetNotes, setTagTargetNotesStatus, setTagTargetNotesHasMore,
    setTagTargetNotesCursor, tagTargetsEnabled, tagTargetsStatus, selectedTagTarget,
    setSelectedTagTarget, setTagTab, workspaceTags, syncTagDraft, setSelectedTagId, selectedTagId,
    tagDraftTagIdRef, selectedTag, tagEditVersionRef, tagDraftRef, tagSavedDescriptionRef,
    setTagEditConflict, setTagNotes, setTagNotesHasMore, setTagNotesCursor, setTagNotesLoading, fail,
    tagIndexStatus, query, setTagFilterResult, tagChildRecheckRef, setTagRefresh,
    setTagTargetNotesLoading, tagDetailRefresh, setNotes, notesRef, canonicalNotesRef, setCanonicalNotes,
    activeCacheScopeRef, noteSyncedAtRef, noteIdRef, setIndexStatusRefreshing, loadCompleteNotesRef,
    hasPendingEmbeddings, lateEmbeddingChecks, selectedNote, restoredNoteAnchorRef, conversationIdRef,
    preferredMoveConversationId, workspaceEntryRef, loginGenerationRef, noteConversationRequestRef,
    conversations, setConversationId, noteId, notes, backlinkResult, setBacklinkResult,
    conversationHistoryRequest, setLoadingOlder, setChatError, conversationId, setMessages,
    setConversationUsage, setConversationPage, setMessagesReadyConversationId, setReasoningState,
    mergeLoadedChatMessages, messagesViewport, previousChatScrollTop,
    chatNearBottomRef, chatFollowPausedByUser, chatScrollIntent, setChatNearBottom, setChatHasOverflow,
    messages, suppressAutoScroll, chatRestorePendingRef, messagesReadyConversationId, messagesEnd,
    chatLoading, conversationPage, loadingOlder, reasoningState, selectedConversation, versionRef,
    hasDirtyDraft, saveInFlight, selectedNoteRef, setSaveState, setEditorMode, setConflictMessage,
    loadNote, setBootstrap, setNoteSyncedAt, noteCacheInvalidatedRef, setNoteSyncError,
    pendingViewRestoreRef, noteReadsInFlightRef, noteRequestSequenceRef, invalidatedNoteWorkspacesRef,
    bootstrap, discardActiveChat, setSaveError, setWikiImpact, impactRequest, draftRef, draftRevision,
    savedBodyRef, setDraftState, draftHistory, setBaseline, editorMode, saveStateRef, dialogs, tagDirty,
    tagSaving, saveState, setMobilePanel, flushWorkspaceViewState, navigationSequenceRef, setQuery,
    setSettingsOpen, setPaletteOpen, ignoreCorrectedPopstateRef, selectedWorkspace, setDraft,
    tagEditConflict, setTagSaving, setTagSearch, tagTargets, tagNotesHasMore, tagNotesCursor,
    tagNotesLoading, tagTargetNotesHasMore, tagTargetNotesCursor, tagTargetNotesLoading,
    setConversations, manualMoveRequest, setManualMove, manualMove,
    chatTransientMessages, chatInput, activeChatRequest, agentImportHandoff, setAgentImportHandoff,
    activeChatConversationId, activeChatContext, chatAbort, setChatInput, setChatLoading,
    setChatRequestOwner, preNotesEnabled, preWebEnabled, modelCatalog, pendingPreviousAnswers,
    writeChatTransientMessage, settingsOpen, mobilePanel, settingsTab, switchingVariant,
    setSwitchingVariant, setImportFile, setImportBusy, setImportName, setImportPreview,
    setTagImportPreview, setTagImportChoices, setImportSkipped, importFile, importPreview,
    tagImportPreview, importName, tagImportChoices, chatRequestOwner, exportingConversationIdsRef,
    setExportingConversationIds, proposalWebEnabledRef, setProposalBusy, setProposal, proposal,
    settingsDraft, setSettingsBusy, setSettingsDraft, credentialKeys, setCredentialBusy,
    setCredentialKeys, setModelCatalog, setModelError, paletteOpen, setSearchHits, paletteQuery,
    setSearchBusy, canonicalNotes, setTagDetailRefresh, tagFilterResult, tagTargetNotes,
    persistWorkspaceView, tagTab, loading, accessBlocked, theme, toggleTheme, online, conflictMessage,
    workspaceViewState, stageWorkspaceView, tagLoading, tagSearch, tagTargetsLoading,
    tagTargetNotesStatus, tagDraft, setTagDraft, tagNotes, draft, getDraft, setDraftSelection,
    beginDraftComposition, endDraftComposition, undoDraft, redoDraft, savedBody, version, saveError,
    dirty, indexStatusRefreshing, wikiImpact, chatError, chatNearBottom, chatHasOverflow,
    setPreNotesEnabled, setPreWebEnabled, importSkipped, importBusy, proposalBusy, proposalWebEnabled,
    setProposalWebEnabled, conversationUsage, setSettingsTab, settingsBusy, modelLoading, modelError,
    credentialBusy, setPaletteQuery, searchHits, searchBusy, noteSyncedAt, noteSyncError,
    exportingConversationIds, openrouterReady };
}
