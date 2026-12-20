import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, apiResponse, deleteNoteRequest, downloadFile, isAccessFailure, redirectToAccess, saveNoteRequest } from "./api";
import { createFrameBatcher, loadAndSelectVariant, mergeEmbeddingStatuses, mergeInterruptedAssistant, mergeOlderMessages, mergeToolEvent,
  noteConversationPayload, noteProposalPayload, resolveChatFollowState } from "./chat-state";
import { applyTheme, readStoredNumber, readTheme, writeStoredNumber } from "./theme";
import { searchCompleteNotes } from "./note-search";
import { EditorHistory } from "./editor-history";
import type { EditorHistoryEntry } from "./editor-history";
import type { EditorSelection } from "./editor-commands";
import type { Theme } from "./theme";
import { decodeWikiTarget, filterNotes, parseSourceIds, titleFromPath } from "./utils";
import { buildNoteIndex, noteTagKey, parseNoteMarkdown, readNoteAliasKeys } from "../../shared/note-markdown";
import type {
  AiCallUsage, AgentActionApproval, AgentImportHandoff, Bootstrap, BrowserDownloadAction, ChatTimelineEntry, Conversation, ConversationPage, EditorMode, ImportItem, ImportTagItem, ManualMoveKind, ManualMovePreview, ManualMoveState, Message, MessageVariant, MobilePanel, ModelInfo,
  Note, Preferences, Provider, SaveState, SearchHit, SettingsPayload, Source, TagIndexStatus, TagRenamePreview,
  TagTarget, TagTargetNote, TagTargetNotesPage, TagTargetResolution, TagTargetsPage, ToolConsent, ToolEvent, WorkspaceTag, WorkspaceTagNote
} from "./types";
import { useToast } from "../ui/toast";
import type { useDialogs } from "./useDialogs";
import { activateNoteCacheScope, getNoteCacheGeneration, invalidateNoteSnapshots, NOTE_CACHE_TTL_MS, readFreshNoteSnapshot, subscribeNoteCache, writeNoteSnapshot } from "./note-cache";
import type { NoteCacheGeneration } from "./note-cache";
import { historyWorkspaceIndex, parseWorkspacePath, writeWorkspacePath } from "./workspace-route";
import { readWorkspaceViewState, writeWorkspaceViewState } from "./workspace-view-state";
import type { WorkspaceViewState } from "./workspace-view-state";

export type SettingsTab = "providers" | "models" | "generation";

type DialogActions = Pick<ReturnType<typeof useDialogs>, "prompt" | "confirm" | "choose">;
type Backlink = Pick<Note, "id" | "path" | "title">;
type WikiImpact = { status: "checking" | "clear" } | { status: "blocked"; error: ApiError };
type NoteCandidate = { body: string; version: number; path?: string };

const SIDEBAR_KEY = "impeller.sidebarWidth";
const CHAT_KEY = "impeller.chatWidth";
const INDEX_RETRY_MS = [2_000, 4_000, 8_000, 16_000, 30_000, 60_000];

function completeNoteList(value: unknown, workspaceId: string): Note[] | null {
  if (!Array.isArray(value)) return null;
  const ids = new Set<string>();
  for (const note of value as Note[]) {
    if (!note || typeof note.id !== "string" || !note.id || ids.has(note.id)
      || note.workspace_id !== workspaceId || typeof note.path !== "string" || typeof note.title !== "string"
      || typeof note.body !== "string" || !Number.isSafeInteger(note.version) || note.version < 0
      || typeof note.embedding_status !== "string") return null;
    ids.add(note.id);
  }
  return value as Note[];
}

function sameNoteCacheGeneration(left: NoteCacheGeneration | null, right: NoteCacheGeneration | null) {
  return Boolean(left && right && left.scope === right.scope && left.workspace === right.workspace);
}

function isVariantCarrier(message: Message, anchor: string) {
  return message.role === "assistant" && !message.is_control && !message.id.startsWith("pending-")
    && message.reply_to_message_id === anchor;
}

function summarizeVariant(message: Message): MessageVariant {
  return { id: message.id, created_at: message.created_at, summary: message.content.slice(0, 180),
    length: message.content.length, has_reasoning: Boolean(message.has_reasoning || message.reasoning),
    has_timeline: Boolean(message.timeline?.length) };
}

function normalizeVariants(carrier: Message): MessageVariant[] {
  if (carrier.variants?.length) return carrier.variants;
  return [summarizeVariant(carrier)];
}

function attachMessageUsage(messages: Message[], calls: AiCallUsage[]) {
  const callsByMessage = new Map<string, AiCallUsage[]>();
  for (const call of calls) if (call.message_id) {
    callsByMessage.set(call.message_id, [...(callsByMessage.get(call.message_id) ?? []), call]);
  }
  const attach = (message: Message): Message => {
    let context_summary = message.context_summary;
    if (!context_summary && typeof message.context_json === "string") {
      try { context_summary = JSON.parse(message.context_json) as Message["context_summary"]; } catch { /* malformed metadata */ }
    }
    let tools = message.tools;
    if (!tools?.length && typeof message.tool_events_json === "string") {
      try { tools = JSON.parse(message.tool_events_json) as ToolEvent[]; } catch { /* malformed metadata */ }
    }
    return { ...message, context_summary, tools, usage: callsByMessage.get(message.id) ?? [] };
  };
  return messages.map(attach);
}

function mergeChatTransientMessage(messages: Message[], transient: Message) {
  const existingIndex = messages.findIndex((message) => message.id === transient.id);
  if (existingIndex >= 0) return messages.map((message, index) => index === existingIndex ? transient : message);
  const anchorIndex = messages.findIndex((message) => message.id === transient.reply_to_message_id);
  const next = messages.slice();
  next.splice(anchorIndex >= 0 ? anchorIndex + 1 : next.length, 0, transient);
  return next;
}

type ActiveChatContext = {
  requestId: string;
  conversationId: string | null;
  workspaceId: string;
  noteId: string | null;
  loginGeneration: number;
  cacheScope: string;
  message: Message;
  previousSelectedReplyId: string | null;
};

type ChatTransientMessage = { message: Message; previousSelectedReplyId: string | null };

export function useApp(dialogs: DialogActions) {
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
  const [tagTab, setTagTab] = useState<"notes" | "tags">("notes");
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
  const [selectedSources, setSelectedSources] = useState<string[]>([]);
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
  const openrouterReady = Boolean(bootstrap?.settings.credentials.openrouter.configured);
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

  const refreshModelCatalog = useCallback(async () => {
    setModelLoading(true);
    setModelError("");
    try {
      const result = await api<{ models: ModelInfo[] }>("/api/settings/models");
      setModelCatalog(result.models);
    } catch (cause) {
      setModelError(cause instanceof Error ? cause.message : "模型目錄載入失敗");
    } finally {
      setModelLoading(false);
    }
  }, []);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const toggleTheme = useCallback(() => setTheme((current) => (current === "dark" ? "light" : "dark")), []);

  useEffect(() => {
    const updateOnline = () => setOnline(navigator.onLine);
    window.addEventListener("online", updateOnline);
    window.addEventListener("offline", updateOnline);
    void loadBootstrap()
      .then((data) => {
        if (!initialRouteResolvedRef.current) {
          const route = parseWorkspacePath(window.location.pathname);
          const workspace = route.valid && route.workspaceId
            ? data.workspaces.find((item) => item.id === route.workspaceId) : undefined;
          if (workspace) {
            setWorkspaceId(workspace.id);
            restoreWorkspaceView(data, workspace.id);
            historyIndexRef.current = historyWorkspaceIndex(window.history.state) ?? 0;
            writeWorkspacePath(workspace.id, "replace");
          } else {
            setWorkspaceId("");
            historyIndexRef.current = writeWorkspacePath(null, "replace");
          }
          initialRouteResolvedRef.current = true;
        }
        if (data.settings.credentials.openrouter.configured) void refreshModelCatalog();
      })
      .catch((cause: unknown) => {
        const message = cause instanceof Error ? cause.message : "載入工作區失敗";
        if (isAccessFailure(message) || (cause instanceof ApiError && cause.status === undefined)) setAccessBlocked(true);
        else toast({ tone: "error", title: "載入工作區失敗", detail: message });
      })
      .finally(() => setLoading(false));
    return () => {
      window.removeEventListener("online", updateOnline);
      window.removeEventListener("offline", updateOnline);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!workspaceId) {
      setWorkspaceTags([]);
      setTagIndexStatus({ status: "ready", indexed: 0, total: 0 });
      return;
    }
    if (document.visibilityState !== "visible") return;
    const requestedWorkspaceId = workspaceId;
    let active = true;
    let timer = 0;
    let attempt = 0;
    let firstLoad = true;
    const load = async () => {
      try {
        const result = await api<{ tags: WorkspaceTag[]; index: TagIndexStatus }>(
          `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags`);
        if (!active || workspaceIdRef.current !== requestedWorkspaceId) return;
        setWorkspaceTags(result.tags);
        setTagIndexStatus(result.index);
        if (firstLoad) { firstLoad = false; setTagLoading(false); }
        if (result.index.status !== "ready" && document.visibilityState === "visible") {
          timer = window.setTimeout(() => { if (document.visibilityState === "visible") void load(); }, INDEX_RETRY_MS[Math.min(attempt++, INDEX_RETRY_MS.length - 1)]!);
        }
      } catch {
        if (active && workspaceIdRef.current === requestedWorkspaceId) {
          setTagIndexStatus((current) => ({ ...current, status: "failed" }));
          setTagLoading(false);
          if (document.visibilityState === "visible") {
            timer = window.setTimeout(() => { if (document.visibilityState === "visible") void load(); }, INDEX_RETRY_MS[Math.min(attempt++, INDEX_RETRY_MS.length - 1)]!);
          }
        }
      }
    };
    setTagLoading(true);
    void load();
    return () => { active = false; window.clearTimeout(timer); };
  }, [tagNoteFingerprint, tagRefresh, workspaceId]);

  useEffect(() => {
    if (!workspaceId) {
      setTagTargets([]);
      setTagTargetsStatus({ status: "ready", indexed: 0, total: 0 });
      setTagTargetsLoading(false);
      return;
    }
    if (document.visibilityState !== "visible") return;
    if (tagTargetsDisabledWorkspaceRef.current === workspaceId) {
      setTagTargetsLoading(false);
      return;
    }
    const requestedWorkspaceId = workspaceId;
    let active = true;
    let timer = 0;
    let attempt = 0;
    const load = async () => {
      setTagTargetsLoading(true);
      const collected: TagTarget[] = [];
      let progress = { indexed: 0, total: 0 };
      let cursor = "";
      try {
        do {
          const params = new URLSearchParams({ limit: "100" });
          if (cursor) params.set("cursor", cursor);
          const result = await api<TagTargetsPage>(
            `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tag-targets?${params}`);
          if (!active || workspaceIdRef.current !== requestedWorkspaceId) return;
          if (tagTargetsDisabledWorkspaceRef.current === requestedWorkspaceId) return;
          setTagTargetsEnabled(result.enabled);
          progress = { indexed: result.indexed, total: result.total };
          if (!result.enabled) {
            setTagTargetsStatus({ status: result.status, ...progress });
            tagTargetsDisabledWorkspaceRef.current = requestedWorkspaceId;
            setTagTargets([]);
            setTagTargetNotes([]);
            setTagTargetNotesStatus("pending");
            setTagTargetNotesHasMore(false);
            setTagTargetNotesCursor(null);
            setTagTargetsLoading(false);
            return;
          }
          if (result.status !== "ready") {
            setTagTargetsStatus({ status: result.status, ...progress });
            setTagTargets([]);
            setTagTargetsLoading(false);
            if (document.visibilityState === "visible") timer = window.setTimeout(() => { if (document.visibilityState === "visible") void load(); }, INDEX_RETRY_MS[Math.min(attempt++, INDEX_RETRY_MS.length - 1)]!);
            return;
          }
          collected.push(...result.targets);
          cursor = result.next_cursor ?? "";
        } while (cursor);
        if (!active || workspaceIdRef.current !== requestedWorkspaceId) return;
        setTagTargetsStatus({ status: "ready", ...progress });
        const unique = collected.filter((target, index) => collected.findIndex((item) => item.kind === target.kind && item.id === target.id) === index);
        const noteTargets = unique.filter((target) => target.kind === "note");
        const mergedTagIds = new Set<string>();
        const mergedNotes = noteTargets.map((noteTarget) => {
          const relatedTags = unique.filter((target) => target.kind === "tag" && (
            (noteTarget.admin_tag_ids ?? []).includes(target.id)
            || (target.admin_tag_ids ?? []).some((id) => (noteTarget.admin_tag_ids ?? []).includes(id))));
          relatedTags.forEach((target) => mergedTagIds.add(target.id));
          return { ...noteTarget, admin_tag_ids: [...new Set([...(noteTarget.admin_tag_ids ?? []), ...relatedTags.flatMap((target) => target.admin_tag_ids ?? [])])] };
        });
        const remainingTags = unique.filter((target) => target.kind === "tag" && !mergedTagIds.has(target.id));
        setTagTargets([...mergedNotes, ...remainingTags]);
      } catch {
        if (active && workspaceIdRef.current === requestedWorkspaceId) {
          setTagTargets([]);
          setTagTargetsStatus((current) => ({ ...current, status: "failed" }));
          if (document.visibilityState === "visible") timer = window.setTimeout(() => { if (document.visibilityState === "visible") void load(); }, INDEX_RETRY_MS[Math.min(attempt++, INDEX_RETRY_MS.length - 1)]!);
        }
      } finally {
        if (active && workspaceIdRef.current === requestedWorkspaceId) setTagTargetsLoading(false);
      }
    };
    void load();
    return () => { active = false; window.clearTimeout(timer); };
  }, [tagNoteFingerprint, tagRefresh, workspaceId]);

  useEffect(() => {
    if ((tagTargetsEnabled && tagTargetsStatus.status === "ready") || !selectedTagTarget) return;
    const target = selectedTagTarget;
    setSelectedTagTarget(null);
    if (target.kind === "note") {
      setTagTab("notes");
      return;
    }
    const adminTag = workspaceTags.find((tag) => tag.id === target.id
      || (target.admin_tag_ids ?? []).includes(tag.id));
    if (adminTag) {
      syncTagDraft(adminTag);
      setSelectedTagId(adminTag.id);
    } else {
      setSelectedTagId("");
    }
    setTagTab("tags");
  }, [selectedTagTarget, syncTagDraft, tagTargetsEnabled, tagTargetsStatus.status, workspaceTags]);

  useEffect(() => {
    if (!selectedTagId) {
      if (tagDraftTagIdRef.current) syncTagDraft();
      return;
    }
    if (!selectedTag || selectedTag.id !== selectedTagId) return;
    if (tagDraftTagIdRef.current !== selectedTag.id
      || tagEditVersionRef.current !== selectedTag.version && tagDraftRef.current === tagSavedDescriptionRef.current) {
      syncTagDraft(selectedTag);
    } else if (tagEditVersionRef.current !== selectedTag.version) {
      setTagEditConflict(true);
    }
  }, [selectedTag?.description_md, selectedTag?.id, selectedTag?.version, selectedTagId, syncTagDraft]);

  useEffect(() => {
    if (!workspaceId || !selectedTagId) {
      setTagNotes([]);
      setTagNotesHasMore(false);
      setTagNotesCursor(null);
      return;
    }
    const requestedWorkspaceId = workspaceId;
    const requestedTagId = selectedTagId;
    let active = true;
    setTagNotesLoading(true);
    void api<{ notes: WorkspaceTagNote[]; hasMore: boolean; nextCursor: string | null }>(
      `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(requestedTagId)}/notes`)
      .then((result) => {
        if (!active || workspaceIdRef.current !== requestedWorkspaceId || selectedTagId !== requestedTagId) return;
        setTagNotes(result.notes);
        setTagNotesHasMore(result.hasMore);
        setTagNotesCursor(result.nextCursor);
      })
      .catch((cause) => { if (active) void fail(cause, "載入標籤使用筆記失敗"); })
      .finally(() => { if (active) setTagNotesLoading(false); });
    return () => { active = false; };
  }, [fail, selectedTagId, tagIndexStatus.status, tagRefresh, workspaceId]);

  useEffect(() => {
    const raw = /^#([^\s#]+)$/.exec(query.trim())?.[1];
    const key = raw ? noteTagKey(raw) : null;
    if (!key || !workspaceId || document.visibilityState !== "visible") { setTagFilterResult(null); return; }
    const requestedWorkspaceId = workspaceId;
    let active = true;
    if (!tagTargetsEnabled || tagTargetsStatus.status !== "ready"
      || tagTargetsDisabledWorkspaceRef.current === requestedWorkspaceId) {
      const match = tagIndexStatus.status === "ready" ? workspaceTags.find((tag) =>
        [tag.name, ...tag.aliases].some((name) => noteTagKey(name) === key)) : undefined;
      if (!match) { setTagFilterResult(null); return () => { active = false; }; }
      const requestedTagId = match.id;
      setTagFilterResult({ key, tagId: requestedTagId, status: "pending", ids: null });
      const loadLegacyReferences = async () => {
        const ids = new Set<string>();
        let cursor = "";
        try {
          do {
            const params = new URLSearchParams({ limit: "100" });
            if (cursor) params.set("cursor", cursor);
            const result = await api<{ notes: WorkspaceTagNote[]; hasMore: boolean; nextCursor: string | null }>(
              `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(requestedTagId)}/notes?${params}`);
            if (!active || workspaceIdRef.current !== requestedWorkspaceId) return;
            result.notes.forEach((note) => ids.add(note.id));
            cursor = result.nextCursor ?? "";
            if (!result.hasMore) break;
          } while (cursor);
          if (active && workspaceIdRef.current === requestedWorkspaceId) setTagFilterResult({ key, tagId: requestedTagId, status: "ready", ids });
        } catch {
          if (active && workspaceIdRef.current === requestedWorkspaceId) setTagFilterResult({ key, tagId: requestedTagId, status: "failed", ids: null });
        }
      };
      void loadLegacyReferences();
      return () => { active = false; };
    }
    setTagFilterResult({ key, status: "pending", ids: null });
    const resolve = async () => {
      try {
        const params = new URLSearchParams({ key });
        const result = await api<TagTargetResolution>(
          `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tag-targets/resolve?${params}`);
        if (!active || workspaceIdRef.current !== requestedWorkspaceId) return;
        if (!result.enabled) {
          tagTargetsDisabledWorkspaceRef.current = requestedWorkspaceId;
          setTagTargetsEnabled(false);
          setTagTargets([]);
          setTagTargetNotes([]);
          setTagTargetNotesStatus("pending");
          setTagTargetNotesHasMore(false);
          setTagTargetNotesCursor(null);
          setTagFilterResult(null);
          return;
        }
        if (result.status !== "ready") {
          setTagFilterResult({ key, status: result.status, resolution: result, ids: null });
          const recheckKey = `${requestedWorkspaceId}:${key}:${result.status}`;
          if (tagChildRecheckRef.current !== recheckKey) { tagChildRecheckRef.current = recheckKey; setTagRefresh((value) => value + 1); }
          return;
        }
        const sourceTarget = result.resolution === "note" && result.note
          ? { kind: "note" as const, id: result.note.id }
          : (result.resolution === "tag" || result.resolution === "ambiguous") && result.tag
            ? { kind: "tag" as const, id: result.tag.id } : null;
        if (sourceTarget) {
          const ids = new Set<string>();
          let cursor = "";
          do {
            const page = new URLSearchParams({ limit: "100" });
            if (cursor) page.set("cursor", cursor);
            const references = await api<TagTargetNotesPage>(
              `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tag-targets/${sourceTarget.kind}/${encodeURIComponent(sourceTarget.id)}/notes?${page}`);
            if (!active || workspaceIdRef.current !== requestedWorkspaceId) return;
            if (!references.enabled) {
              tagTargetsDisabledWorkspaceRef.current = requestedWorkspaceId;
              setTagTargetsEnabled(false);
              setTagTargets([]);
              setTagTargetNotes([]);
              setTagTargetNotesStatus("pending");
              setTagTargetNotesHasMore(false);
              setTagTargetNotesCursor(null);
              setTagFilterResult(null);
              return;
            }
            if (references.status !== "ready") {
              setTagFilterResult({ key, status: references.status, resolution: result, ids: null });
              const recheckKey = `${requestedWorkspaceId}:${key}:${references.status}`;
              if (tagChildRecheckRef.current !== recheckKey) { tagChildRecheckRef.current = recheckKey; setTagRefresh((value) => value + 1); }
              return;
            }
            for (const note of references.notes) ids.add(note.id);
            cursor = references.next_cursor ?? "";
          } while (cursor);
          if (active && workspaceIdRef.current === requestedWorkspaceId) setTagFilterResult({ key, status: "ready", resolution: result, ids });
          return;
        }
        if (active && workspaceIdRef.current === requestedWorkspaceId) {
          setTagFilterResult({ key, status: "ready", resolution: result, ids: new Set<string>() });
        }
      } catch {
        if (active && workspaceIdRef.current === requestedWorkspaceId) {
          setTagFilterResult({ key, status: "failed", ids: null });
          const recheckKey = `${requestedWorkspaceId}:${key}:failed`;
          if (tagChildRecheckRef.current !== recheckKey) { tagChildRecheckRef.current = recheckKey; setTagRefresh((value) => value + 1); }
        }
      }
    };
    void resolve();
    return () => { active = false; };
  }, [query, tagIndexStatus.status, tagRefresh, tagTargetsEnabled, tagTargetsStatus.status, workspaceId, workspaceTags]);

  useEffect(() => {
    const target = selectedTagTarget;
    if (!workspaceId || document.visibilityState !== "visible" || !tagTargetsEnabled || tagTargetsStatus.status !== "ready"
      || tagTargetsDisabledWorkspaceRef.current === workspaceId || !target) {
      setTagTargetNotes([]);
      setTagTargetNotesHasMore(false);
      setTagTargetNotesCursor(null);
      setTagTargetNotesStatus("pending");
      setTagTargetNotesLoading(false);
      return;
    }
    const requestedWorkspaceId = workspaceId;
    const requestedTargetKind = target.kind;
    const requestedTargetId = target.id;
    let active = true;
    const load = async () => {
      setTagTargetNotesLoading(true);
      setTagTargetNotes([]);
      setTagTargetNotesStatus("pending");
      setTagTargetNotesHasMore(false);
      setTagTargetNotesCursor(null);
      try {
        const params = new URLSearchParams({ limit: "100" });
        const result = await api<TagTargetNotesPage>(
          `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tag-targets/${requestedTargetKind}/${encodeURIComponent(requestedTargetId)}/notes?${params}`);
        if (!active || workspaceIdRef.current !== requestedWorkspaceId
          || selectedTagTarget?.kind !== requestedTargetKind || selectedTagTarget.id !== requestedTargetId) return;
        if (!result.enabled) {
          tagTargetsDisabledWorkspaceRef.current = requestedWorkspaceId;
          setTagTargetsEnabled(false);
          setTagTargets([]);
          setTagTargetNotes([]);
          setTagTargetNotesStatus("pending");
          setTagTargetNotesHasMore(false);
          setTagTargetNotesCursor(null);
          return;
        }
        setTagTargetNotesStatus(result.status);
        if (result.status !== "ready") {
          setTagTargetNotes([]);
          setTagTargetNotesHasMore(false);
          setTagTargetNotesCursor(null);
          const recheckKey = `usage:${requestedWorkspaceId}:${requestedTargetKind}:${requestedTargetId}:${result.status}`;
          if (tagChildRecheckRef.current !== recheckKey) { tagChildRecheckRef.current = recheckKey; setTagRefresh((value) => value + 1); }
          return;
        }
        setTagTargetNotes(result.notes);
        setTagTargetNotesHasMore(Boolean(result.next_cursor));
        setTagTargetNotesCursor(result.next_cursor);
      } catch {
        if (active && workspaceIdRef.current === requestedWorkspaceId) {
          setTagTargetNotes([]);
          setTagTargetNotesStatus("failed");
          setTagTargetNotesHasMore(false);
          setTagTargetNotesCursor(null);
          const recheckKey = `usage:${requestedWorkspaceId}:${requestedTargetKind}:${requestedTargetId}:failed`;
          if (tagChildRecheckRef.current !== recheckKey) { tagChildRecheckRef.current = recheckKey; setTagRefresh((value) => value + 1); }
        }
      } finally {
        if (active && workspaceIdRef.current === requestedWorkspaceId) setTagTargetNotesLoading(false);
      }
    };
    void load();
    return () => { active = false; };
  }, [selectedTagTarget, tagDetailRefresh, tagTargetsEnabled, tagTargetsStatus.status, workspaceId]);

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

  const refreshNoteIndexStatus = useCallback(async () => {
    const targetWorkspaceId = workspaceIdRef.current;
    const targetNoteId = noteIdRef.current;
    const currentNote = (canonicalNotesRef.current ?? notesRef.current)
      .find((note) => note.id === targetNoteId && note.workspace_id === targetWorkspaceId);
    if (!targetWorkspaceId || !currentNote) return;

    setIndexStatusRefreshing(true);
    try {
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
      fail(cause, "更新索引狀態失敗");
    } finally {
      setIndexStatusRefreshing(false);
    }
  }, [applyIndexStatuses, fail]);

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

  useEffect(() => {
    const historyRequest = ++conversationHistoryRequest.current;
    setLoadingOlder(false);
    setChatError("");
    if (!conversationId) {
      setMessages([]); setConversationUsage([]); setConversationPage({ hasOlder: false, olderCursor: null });
      setMessagesReadyConversationId("");
      setReasoningState({}); return;
    }
    const currentConversationId = conversationId;
    let active = true;
    void api<{ conversation: Conversation; messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(`/api/conversations/${conversationId}`)
      .then(({ conversation, messages: result, usage, page }) => {
        if (!active || conversationIdRef.current !== currentConversationId
          || conversationHistoryRequest.current !== historyRequest) return;
        const calls = (usage ?? []) as AiCallUsage[];
        const loadedMessages = mergeLoadedChatMessages(currentConversationId, attachMessageUsage(result, calls));
        setMessages(loadedMessages);
        setMessagesReadyConversationId(currentConversationId);
        setConversationUsage(calls);
        setConversationPage(page ?? { hasOlder: false, olderCursor: null });
        setReasoningState({});
        setSelectedSources(parseSourceIds(conversation.source_workspace_ids));
      })
      .catch((cause: unknown) => {
        if (active && conversationIdRef.current === currentConversationId
          && conversationHistoryRequest.current === historyRequest) setChatError(cause instanceof Error ? cause.message : "載入對話失敗");
      });
    return () => { active = false; };
  }, [conversationId, mergeLoadedChatMessages]);

  useEffect(() => {
    const viewport = messagesViewport.current;
    if (!viewport) return;
    let intentTimer = 0;
    previousChatScrollTop.current = viewport.scrollTop;
    const onScroll = () => {
      const top = viewport.scrollTop;
      const remaining = viewport.scrollHeight - viewport.clientHeight - top;
      const nextFollowState = resolveChatFollowState(chatNearBottomRef.current, chatFollowPausedByUser.current,
        chatScrollIntent.current, top, previousChatScrollTop.current, remaining);
      const nearBottom = nextFollowState.following;
      chatFollowPausedByUser.current = nextFollowState.pausedByUser;
      if (chatScrollIntent.current) {
        window.clearTimeout(intentTimer);
        intentTimer = 0;
        chatScrollIntent.current = false;
      }
      if (chatNearBottomRef.current !== nearBottom) {
        chatNearBottomRef.current = nearBottom;
        setChatNearBottom(nearBottom);
      }
      setChatHasOverflow((current) => current === (viewport.scrollHeight > viewport.clientHeight + 1)
        ? current : viewport.scrollHeight > viewport.clientHeight + 1);
      previousChatScrollTop.current = top;
    };
    const onScrollInput = () => {
      chatScrollIntent.current = true;
      window.clearTimeout(intentTimer);
      intentTimer = window.setTimeout(() => { chatScrollIntent.current = false; }, 120);
    };
    const onPointerDown = (event: PointerEvent) => { if (event.target === viewport) onScrollInput(); };
    const onPointerMove = (event: PointerEvent) => { if (event.buttons) onScrollInput(); };
    const onKeyDown = (event: KeyboardEvent) => {
      if (["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) onScrollInput();
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    viewport.addEventListener("wheel", onScrollInput, { passive: true });
    viewport.addEventListener("touchmove", onScrollInput, { passive: true });
    viewport.addEventListener("keydown", onKeyDown);
    viewport.addEventListener("pointerdown", onPointerDown);
    viewport.addEventListener("pointermove", onPointerMove);
    onScroll();
    return () => {
      viewport.removeEventListener("scroll", onScroll);
      viewport.removeEventListener("wheel", onScrollInput);
      viewport.removeEventListener("touchmove", onScrollInput);
      viewport.removeEventListener("keydown", onKeyDown);
      viewport.removeEventListener("pointerdown", onPointerDown);
      viewport.removeEventListener("pointermove", onPointerMove);
      window.clearTimeout(intentTimer);
    };
  }, [conversationId]);

  useEffect(() => {
    const viewport = messagesViewport.current;
    if (viewport) setChatHasOverflow(viewport.scrollHeight > viewport.clientHeight + 1);
  }, [messages]);

  useEffect(() => {
    if (suppressAutoScroll.current) { suppressAutoScroll.current = false; return; }
    if (chatRestorePendingRef.current) {
      if (messagesReadyConversationId !== conversationIdRef.current) return;
      chatRestorePendingRef.current = false;
      return;
    }
    if (!chatNearBottomRef.current) return;
    const viewport = messagesViewport.current;
    if (viewport) viewport.scrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    else messagesEnd.current?.scrollIntoView({ behavior: chatLoading ? "auto" : "smooth", block: "end" });
  }, [chatLoading, messages, messagesReadyConversationId]);

  const jumpToChatBottom = useCallback(() => {
    const viewport = messagesViewport.current;
    if (!viewport) return;
    viewport.scrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    previousChatScrollTop.current = viewport.scrollTop;
    chatScrollIntent.current = false;
    chatFollowPausedByUser.current = false;
    chatNearBottomRef.current = true;
    setChatNearBottom(true);
  }, []);

  const loadOlderMessages = useCallback(async () => {
    if (!conversationId || !conversationPage.hasOlder || !conversationPage.olderCursor || loadingOlder) return;
    const targetConversationId = conversationId;
    const viewport = messagesViewport.current;
    const previousHeight = viewport?.scrollHeight ?? 0;
    const previousTop = viewport?.scrollTop ?? 0;
    setLoadingOlder(true);
    try {
      const params = new URLSearchParams({ before: conversationPage.olderCursor });
      const result = await api<{ messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(
        `/api/conversations/${encodeURIComponent(targetConversationId)}?${params}`);
      if (conversationIdRef.current !== targetConversationId) return;
      const calls = result.usage ?? [];
      const older = attachMessageUsage(result.messages, calls);
      suppressAutoScroll.current = true;
      setMessages((current) => mergeOlderMessages(current, older));
      setConversationUsage(calls);
      setConversationPage(result.page ?? { hasOlder: false, olderCursor: null });
      requestAnimationFrame(() => {
        if (conversationIdRef.current !== targetConversationId || !messagesViewport.current) return;
        messagesViewport.current.scrollTop = previousTop + (messagesViewport.current.scrollHeight - previousHeight);
      });
    } catch (cause) {
      if (conversationIdRef.current === targetConversationId) setChatError(cause instanceof Error ? cause.message : "載入較舊訊息失敗");
    } finally {
      if (conversationIdRef.current === targetConversationId) setLoadingOlder(false);
    }
  }, [conversationId, conversationPage, loadingOlder]);

  const loadMessageReasoning = useCallback(async (messageId: string, pendingRequestId?: string) => {
    const current = reasoningState[messageId];
    if (!selectedConversation || current?.status === "loaded" || current?.status === "loading") return;
    const targetConversationId = selectedConversation.id;
    setReasoningState((state) => ({ ...state, [messageId]: { status: "loading" } }));
    try {
      const reasoningPath = pendingRequestId
        ? `/api/conversations/${encodeURIComponent(targetConversationId)}/pending/${encodeURIComponent(pendingRequestId)}/reasoning`
        : `/api/conversations/${encodeURIComponent(targetConversationId)}/messages/${encodeURIComponent(messageId)}/reasoning`;
      const result = await api<{ reasoning: string }>(reasoningPath);
      if (conversationIdRef.current === targetConversationId) setReasoningState((state) => ({ ...state, [messageId]: { status: "loaded", text: result.reasoning } }));
    } catch (cause) {
      if (conversationIdRef.current === targetConversationId) setReasoningState((state) => ({ ...state, [messageId]: {
        status: "error", error: cause instanceof Error ? cause.message : "載入推理內容失敗"
      } }));
    }
  }, [reasoningState, selectedConversation]);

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
      const { note } = await saveNoteRequest(id, candidate, selectedNoteRef.current?.id === id ? selectedNoteRef.current.path : "");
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

  const abortActiveChat = useCallback((conversationId?: string) => discardActiveChat(conversationId), [discardActiveChat]);

  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (hasDirtyDraft() || tagDirty || saveState === "saving") { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [hasDirtyDraft, saveState, tagDirty]);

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
    return true;
  }, [conversations, ensureNotesFresh, guardDraft, loadNote, selectedConversation]);

  const navigateWorkspace = useCallback(async (next: string, historyMode: "push" | "replace" | "pop" = "push",
    forcedConversationId?: string | null, navigationBootstrap?: Bootstrap) => {
    flushWorkspaceViewState();
    const sequence = ++navigationSequenceRef.current;
    const targetBootstrap = navigationBootstrap ?? bootstrap;
    if (next && !targetBootstrap?.workspaces.some((workspace) => workspace.id === next)) return false;
    if (next === workspaceIdRef.current) return true;
    const proceed = await guardDraft();
    if (!proceed?.() || navigationSequenceRef.current !== sequence) return false;
    if (!await guardTagDraft() || !proceed() || navigationSequenceRef.current !== sequence) return false;
    abortActiveChat();
    setWorkspaceId(next);
    setConversationId("");
    setQuery("");
    setSettingsOpen(false);
    setPaletteOpen(false);
    if (next && targetBootstrap) restoreWorkspaceView(targetBootstrap, next, forcedConversationId);
    if (historyMode !== "pop") historyIndexRef.current = writeWorkspacePath(next || null, historyMode);
    return true;
  }, [abortActiveChat, bootstrap, flushWorkspaceViewState, guardDraft, guardTagDraft, restoreWorkspaceView, setWorkspaceId]);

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

  const createNote = useCallback(async () => {
    if (!workspaceId) return;
    const path = await dialogs.prompt({
      title: "建立筆記", label: "筆記路徑", initialValue: "新筆記.md",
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
      if (proceed()) { loadNote(result.note, true); setTagTab("notes"); setMobilePanel("edit"); }
      toast({ tone: "success", title: "筆記已建立", detail: result.note.path });
    } catch (cause) { void fail(cause, "建立筆記失敗"); }
  }, [dialogs, fail, guardDraft, guardTagDraft, loadNote, mutateNotes, toast, updateStoredNote, workspaceId]);

  const addNoteTag = useCallback(async () => {
    if (!noteId) return;
    const value = await dialogs.prompt({
      title: "新增標籤", label: "標籤名稱", placeholder: "研究", hint: "可使用字母、數字、底線和連字號。"
    });
    if (!value || noteIdRef.current !== noteId) return;
    const label = value.replace(/^#/, "");
    const key = noteTagKey(label);
    if (!key) { toast({ tone: "warning", title: "標籤格式無效" }); return; }
    const body = draftRef.current;
    if (parseNoteMarkdown(body).tags.some((tag) => tag.key === key)) {
      toast({ tone: "warning", title: "這篇筆記已有此標籤" }); return;
    }
    const eol = body.includes("\r\n") ? "\r\n" : "\n";
    const next = `${body}${body ? eol.repeat(/(?:\r?\n){2}$/.test(body) ? 0 : /\n$/.test(body) ? 1 : 2) : ""}#${label}${eol}`;
    if (!parseNoteMarkdown(next).tags.some((tag) => tag.key === key)) {
      toast({ tone: "warning", title: "無法在正文末尾新增標籤", detail: "請先關閉尚未結束的 Markdown 區塊。" }); return;
    }
    setDraft(next);
  }, [dialogs, noteId, setDraft, toast]);

  const createWorkspaceTag = useCallback(async (name: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    if (!requestedWorkspaceId || workspaceIdRef.current !== requestedWorkspaceId) return;
    const noteProceed = await guardDraft();
    if (!noteProceed?.() || !await guardTagDraft() || !noteProceed()) return;
    try {
      const result = await api<{ tag: WorkspaceTag; existing: boolean }>(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags`, {
        method: "POST", body: JSON.stringify({ name })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId || !result.tag) return;
      if (!noteProceed() || !await guardTagDraft() || !noteProceed()) { setTagRefresh((value) => value + 1); return; }
      syncTagDraft(result.tag);
      setTagTab("tags"); setSelectedTagId(result.tag.id); setTagRefresh((value) => value + 1);
      toast({ tone: result.existing ? "info" : "success", title: result.existing ? "名稱已存在" : "標籤頁已建立",
        detail: result.existing ? `已開啟「${result.tag.name}」的既有標籤頁。` : `「${result.tag.name}」目前有 0 篇使用筆記。` });
    } catch (cause) { void fail(cause, "新增標籤頁失敗"); throw cause; }
  }, [fail, guardDraft, guardTagDraft, syncTagDraft, toast]);

  const saveWorkspaceTagDescription = useCallback(async (tagId: string, description: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const tag = workspaceTags.find((item) => item.id === tagId);
    if (!tag) return;
    if (tagEditConflict || tagDraftTagIdRef.current === tagId && tagEditVersionRef.current !== tag.version) {
      setTagEditConflict(true);
      throw new ApiError("標籤頁在編輯期間已更新，請重新載入內容後再儲存。", 409);
    }
    const version = tagDraftTagIdRef.current === tagId ? tagEditVersionRef.current : tag.version;
    setTagSaving(true);
    try {
      await api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}`, {
        method: "PATCH", body: JSON.stringify({ version, description })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId || document.visibilityState !== "visible") return;
      syncTagDraft({ ...tag, description_md: description, version: version + 1 });
      setTagRefresh((value) => value + 1);
      toast({ tone: "success", title: "標籤說明已儲存" });
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) setTagEditConflict(true);
      void fail(cause, "儲存標籤說明失敗"); throw cause;
    } finally { setTagSaving(false); }
  }, [fail, syncTagDraft, tagEditConflict, toast, workspaceTags]);

  const reloadWorkspaceTagDescription = useCallback(async (tagId: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    try {
      const result = await api<{ tag: WorkspaceTag }>(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}`);
      if (workspaceIdRef.current !== requestedWorkspaceId || selectedTagId !== tagId) return;
      syncTagDraft(result.tag);
      setTagRefresh((value) => value + 1);
    } catch (cause) { void fail(cause, "重新載入標籤說明失敗"); }
  }, [fail, selectedTagId, syncTagDraft]);

  const renameWorkspaceTag = useCallback(async (tagId: string, name: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const tag = workspaceTags.find((item) => item.id === tagId);
    if (!tag || !name.trim() || workspaceIdRef.current !== requestedWorkspaceId) return;
    if (tagDirty) { toast({ tone: "warning", title: "請先儲存標籤說明" }); return; }
    name = name.trim();
    try {
      const preview = await api<TagRenamePreview>(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tag.id)}/rename-preview`, {
        method: "POST", body: JSON.stringify({ name })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      const examples = preview.references.slice(0, 8).map((row) => `${row.path}（${row.matched_labels}，${row.occurrences} 次）`).join("\n");
      const confirmed = await dialogs.confirm({ title: `將「${tag.name}」改為「${preview.name.label}」？`,
        description: `會將 ${preview.useCount} 篇筆記映射至相同標籤頁，合計 ${preview.totalOccurrences} 次命中。正文與向量不變；舊名保留為別名。${examples ? `\n\n${examples}${preview.references.length > 8 ? `\n另有 ${preview.references.length - 8} 篇。` : ""}` : "\n目前沒有引用筆記。"}`,
        confirmLabel: "確認改名" });
      if (!confirmed || workspaceIdRef.current !== requestedWorkspaceId) return;
      await api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tag.id)}/rename`, {
        method: "POST", body: JSON.stringify({ version: tag.version, name: preview.name.label,
          expectedReferences: preview.references.map(({ id, version }) => ({ id, version })) })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      setTagRefresh((value) => value + 1);
      toast({ tone: "success", title: "標籤已重新命名", detail: `#${tag.name} 仍可作為別名使用。` });
    } catch (cause) { void fail(cause, "標籤改名失敗"); throw cause; }
  }, [dialogs, fail, tagDirty, toast, workspaceTags]);

  const addWorkspaceTagAlias = useCallback(async (tagId: string, name: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const tag = workspaceTags.find((item) => item.id === tagId);
    if (!tag || !name.trim() || workspaceIdRef.current !== requestedWorkspaceId) return;
    if (tagDirty) { toast({ tone: "warning", title: "請先儲存標籤說明" }); return; }
    try {
      await api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/aliases`, {
        method: "POST", body: JSON.stringify({ version: tag.version, name: name.trim() })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      setTagRefresh((value) => value + 1);
      toast({ tone: "success", title: "標籤別名已儲存" });
    } catch (cause) { void fail(cause, "新增標籤別名失敗"); throw cause; }
  }, [fail, tagDirty, toast, workspaceTags]);

  const removeWorkspaceTagAlias = useCallback(async (tagId: string, name: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const tag = workspaceTags.find((item) => item.id === tagId);
    if (!tag) return;
    if (tagDirty) { toast({ tone: "warning", title: "請先儲存標籤說明" }); return; }
    try {
      const preview = await api<{ references: WorkspaceTagNote[]; tagPageReferences: Array<{ id: string; name: string; occurrences: number }> }>(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/alias-remove-preview`, {
        method: "POST", body: JSON.stringify({ name })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      if (preview.references.length || preview.tagPageReferences.length) {
        const affected = preview.references.slice(0, 6).map((row) => row.path).join("、");
        const taggedBy = preview.tagPageReferences.slice(0, 4).map((row) => `#${row.name}`).join("、");
        toast({ tone: "warning", title: `#${name} 仍有引用`,
          detail: `${preview.references.length} 篇筆記${affected ? `（${affected}${preview.references.length > 6 ? " 等" : ""}）` : ""}；${preview.tagPageReferences.length} 個標籤頁${taggedBy ? `（${taggedBy}${preview.tagPageReferences.length > 4 ? " 等" : ""}）` : ""}。請先移除正文關係或保留別名。` });
        return;
      }
      if (!await dialogs.confirm({ title: `移除別名 #${name}？`, description: "此名稱目前沒有任何筆記引用。移除後不會再映射至此標籤頁。", confirmLabel: "移除別名", tone: "danger" })
        || workspaceIdRef.current !== requestedWorkspaceId) return;
      await api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/alias-remove`, {
        method: "POST", body: JSON.stringify({ version: tag.version, name })
      });
      if (workspaceIdRef.current === requestedWorkspaceId) setTagRefresh((value) => value + 1);
    } catch (cause) { void fail(cause, "移除標籤別名失敗"); throw cause; }
  }, [dialogs, fail, tagDirty, toast, workspaceTags]);

  const rewriteWorkspaceTagAlias = useCallback(async (tagId: string, aliasName: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const tag = workspaceTags.find((item) => item.id === tagId);
    if (!tag || !requireSaved()) return;
    try {
      const preview = await api<{ status: string; tag: WorkspaceTag; alias: string; primary: string; useCount: number;
        totalOccurrences: number; fingerprint: string; changes: Array<{ id: string; path: string; version: number; occurrences: number; diffs: Array<{ before: string; after: string }> }>; unsafe?: Array<{ path: string; occurrences: number }>;
        count?: number }>(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/rewrite-preview`, {
        method: "POST", body: JSON.stringify({ alias: aliasName })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      if (preview.status === "unsafe") {
        const samples = preview.unsafe?.slice(0, 8).map((row) => `${row.path}（${row.occurrences} 次）`).join("、");
        toast({ tone: "warning", title: "有無法安全改寫的位置", detail: `${samples ?? "部分引用"}。不會部分改寫；請保留別名或手動處理。` });
        return;
      }
      if (["limit", "rewrite-limit", "payload-limit"].includes(preview.status)) {
        toast({ tone: "warning", title: "批次改寫超出安全限制", detail: `最多 20 篇、完整快照 500 篇或正文 1 MiB；目前影響 ${preview.count ?? 0} 篇。可保留別名或手動處理。` });
        return;
      }
      if (!preview.useCount) { toast({ tone: "info", title: `沒有需要改寫的 #${aliasName} 引用` }); return; }
      const diff = preview.changes.map((change) => `${change.path}\n${change.diffs.map((row) => `- ${row.before}\n+ ${row.after}`).join("\n")}`).join("\n\n").slice(0, 9000);
      const confirmed = await dialogs.confirm({ title: `將 ${preview.useCount} 篇筆記中的 #${aliasName} 改為 #${preview.primary}？`,
        description: `會改寫 ${preview.totalOccurrences} 個安全命中，並遞增受影響筆記版本與重新排程向量索引。別名會保留。\n\n${diff}${preview.changes.length > 20 ? "\n\n另有未顯示的差異。" : ""}`,
        confirmLabel: "批次改寫" });
      if (!confirmed || workspaceIdRef.current !== requestedWorkspaceId || !requireSaved()) return;
      await mutateNotes([requestedWorkspaceId], () => api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/rewrite`, {
        method: "POST", body: JSON.stringify({ version: tag.version, alias: aliasName, fingerprint: preview.fingerprint })
      }));
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      if (workspaceIdRef.current === requestedWorkspaceId) {
        setTagRefresh((value) => value + 1);
        toast({ tone: "success", title: "標籤引用已改寫", detail: `更新 ${preview.useCount} 篇筆記；#${aliasName} 仍保留為別名。` });
      }
    } catch (cause) { void fail(cause, "批次改寫標籤引用失敗"); throw cause; }
  }, [dialogs, fail, mutateNotes, requireSaved, toast, workspaceTags]);

  const mergeWorkspaceTag = useCallback(async (sourceId: string, targetId: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const source = workspaceTags.find((tag) => tag.id === sourceId);
    const target = workspaceTags.find((tag) => tag.id === targetId);
    if (!source || !target || sourceId === targetId) return;
    if (tagDirty) { toast({ tone: "warning", title: "請先儲存標籤說明" }); return; }
    const descriptionChoice = await dialogs.choose({ eyebrow: "標籤說明", title: "如何處理來源說明？",
      description: "來源頁會保留在合併紀錄中。", options: [
        { id: "keep", path: "保留目標說明" }, { id: "append", path: "將來源說明附加到目標" }
      ] });
    if (!descriptionChoice || workspaceIdRef.current !== requestedWorkspaceId) return;
    try {
      const preview = await api<{ source: WorkspaceTag; target: WorkspaceTag; sourceNames: Array<{ label: string; is_primary: number }>;
        sourceReferences: WorkspaceTagNote[]; targetReferences: WorkspaceTagNote[];
        sourceTagPageReferences: Array<{ id: string; name: string; occurrences: number }>;
        targetTagPageReferences: Array<{ id: string; name: string; occurrences: number }>;
        resultingUseCount: number }>(
        `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(sourceId)}/merge-preview`, {
          method: "POST", body: JSON.stringify({ targetId, appendSourceDescription: descriptionChoice === "append" })
        });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      const confirmed = await dialogs.confirm({ title: `合併「${source.name}」至「${target.name}」？`,
        description: `正名與 ${preview.sourceNames.length - 1} 個別名會保留為目標別名；${preview.resultingUseCount} 篇筆記與 ${preview.sourceTagPageReferences.length} 個標籤頁會連至合併後的標籤。一般筆記正文不會被改寫。`,
        confirmLabel: "合併標籤", tone: "danger" });
      if (!confirmed || workspaceIdRef.current !== requestedWorkspaceId) return;
      await api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(sourceId)}/merge`, {
        method: "POST", body: JSON.stringify({ targetId, sourceVersion: preview.source.version, targetVersion: preview.target.version,
          appendSourceDescription: descriptionChoice === "append",
          sourceReferences: preview.sourceReferences.map(({ id, version }) => ({ id, version })),
          targetReferences: preview.targetReferences.map(({ id, version }) => ({ id, version })) })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      setSelectedTagId(target.id); setTagRefresh((value) => value + 1);
      toast({ tone: "success", title: "標籤已合併", detail: `「${target.name}」的標籤 ID 已保留。` });
    } catch (cause) { void fail(cause, "合併標籤失敗"); throw cause; }
  }, [dialogs, fail, tagDirty, toast, workspaceTags]);

  const deleteWorkspaceTag = useCallback(async (tagId: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const tag = workspaceTags.find((item) => item.id === tagId);
    if (!tag) return;
    if (tagDirty) { toast({ tone: "warning", title: "請先儲存標籤說明" }); return; }
    try {
      const preview = await api<{ references: WorkspaceTagNote[]; tagPageReferences: Array<{ id: string; name: string }>;
        useCount: number; totalOccurrences: number }>(
        `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/delete-preview`, { method: "POST", body: "{}" });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      if (preview.useCount || preview.tagPageReferences.length) {
        toast({ tone: "warning", title: `「${tag.name}」仍有 ${preview.useCount} 篇使用筆記`,
          detail: `另有 ${preview.tagPageReferences.length} 個標籤頁以此標籤為標籤。先合併或移除關係；刪除不會自動改寫內容。` });
        return;
      }
      if (!await dialogs.confirm({ title: `刪除零引用標籤「${tag.name}」？`, description: "正名與所有別名將移除，標籤 ID 留作刪除紀錄。此操作無法復原。", confirmLabel: "刪除標籤", tone: "danger" })
        || workspaceIdRef.current !== requestedWorkspaceId) return;
      await api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/delete`, {
        method: "POST", body: JSON.stringify({ version: tag.version })
      });
      if (workspaceIdRef.current === requestedWorkspaceId) {
        setSelectedTagId(""); setTagRefresh((value) => value + 1);
        toast({ tone: "success", title: "標籤頁已刪除" });
      }
    } catch (cause) { void fail(cause, "刪除標籤失敗"); throw cause; }
  }, [dialogs, fail, tagDirty, toast, workspaceTags]);

  const selectTagTarget = useCallback((target: TagTarget) => {
    if (!tagTargetsEnabled || tagTargetsStatus.status !== "ready"
      || tagTargetsDisabledWorkspaceRef.current === workspaceIdRef.current) return;
    void (async () => {
      if (selectedTagTarget?.kind === target.kind && selectedTagTarget.id === target.id) {
        setTagTab(target.kind === "note" ? "notes" : "tags"); setMobilePanel("edit"); return;
      }
      const noteProceed = await guardDraft();
      if (!noteProceed?.() || !await guardTagDraft() || !noteProceed()) return;
      setSelectedTagId("");
      if (target.kind === "note") {
        const note = notes.find((item) => item.id === (target.note?.id ?? target.id));
        if (note && (!await selectNote(note, true) || !noteProceed())) return;
        setSelectedTagTarget(target);
        setTagTab("notes"); setMobilePanel("edit");
        return;
      }
      setSelectedTagTarget(target);
      setTagTab("tags"); setMobilePanel("edit");
    })();
  }, [guardDraft, guardTagDraft, notes, selectNote, selectedTagTarget, tagTargetsEnabled, tagTargetsStatus.status]);

  const selectWorkspaceTag = useCallback((tagId: string) => {
    void (async () => {
      if (tagId === selectedTagId && !selectedTagTarget) { setTagTab("tags"); setMobilePanel("edit"); return; }
      const noteProceed = await guardDraft();
      if (!noteProceed?.() || !await guardTagDraft() || !noteProceed()) return;
      const tag = workspaceTags.find((item) => item.id === tagId);
      if (!tag) return;
      syncTagDraft(tag);
      setSelectedTagTarget(null); setTagTab("tags"); setSelectedTagId(tagId); setMobilePanel("edit");
    })();
  }, [guardDraft, guardTagDraft, selectedTagId, selectedTagTarget, syncTagDraft, workspaceTags]);

  const openLegacyTagByName = useCallback((rawName: string) => {
    const key = noteTagKey(rawName);
    const tag = key && workspaceTags.find((item) => [item.name, ...item.aliases].some((name) => noteTagKey(name) === key));
    if (tag) selectWorkspaceTag(tag.id);
    else {
      setTagTab("tags"); setTagSearch(rawName); setMobilePanel("files");
      toast({ tone: "info", title: `正在尋找標籤 #${rawName}` });
    }
  }, [selectWorkspaceTag, toast, workspaceTags]);

  const openTagByName = useCallback(async (rawName: string) => {
    if (!tagTargetsEnabled || tagTargetsStatus.status !== "ready"
      || tagTargetsDisabledWorkspaceRef.current === workspaceIdRef.current) { openLegacyTagByName(rawName); return; }
    const key = noteTagKey(rawName);
    const requestedWorkspaceId = workspaceIdRef.current;
    if (!key || !requestedWorkspaceId) return;
    try {
      const result = await api<TagTargetResolution>(
        `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tag-targets/resolve?${new URLSearchParams({ key })}`);
      if (workspaceIdRef.current !== requestedWorkspaceId || document.visibilityState !== "visible") return;
      if (!result.enabled) {
        tagTargetsDisabledWorkspaceRef.current = requestedWorkspaceId;
        setTagTargetsEnabled(false);
        setTagTargets([]);
        setTagTargetNotes([]);
        setTagTargetNotesStatus("pending");
        setTagTargetNotesHasMore(false);
        setTagTargetNotesCursor(null);
        openLegacyTagByName(rawName);
        return;
      }
      if (result.status !== "ready") {
        toast({ tone: "info", title: `正在解析 #${rawName}` });
        setTagRefresh((value) => value + 1);
        return;
      }
      if (result.resolution === "note" && result.note) {
        const note = notes.find((item) => item.id === result.note!.id);
        const target = tagTargets.find((item) => item.kind === "note" && item.id === result.note!.id);
        if (target) selectTagTarget(target);
        else if (note) await selectNote(note);
        else {
          setTagTab("notes"); setQuery(`#${rawName}`); setMobilePanel("files");
        }
        return;
      }
      if (result.resolution === "ambiguous") {
        toast({ tone: "warning", title: `#${rawName} 有多個筆記候選`, detail: "不會自動開啟候選筆記；改顯示一般標籤目標。" });
      }
      if ((result.resolution === "tag" || result.resolution === "ambiguous") && result.tag) {
        const target = tagTargets.find((item) => item.kind === "tag" && item.id === result.tag!.id);
        if (target) { selectTagTarget(target); return; }
        const adminTag = workspaceTags.find((item) => item.id === result.tag!.id
          || [item.name, ...item.aliases].some((name) => noteTagKey(name) === key));
        if (adminTag) { selectWorkspaceTag(adminTag.id); return; }
      }
      if (result.resolution === "ambiguous") {
        setTagTab("tags"); setTagSearch(rawName); setMobilePanel("files");
        return;
      }
      setTagTab("tags"); setTagSearch(rawName); setMobilePanel("files");
      toast({ tone: "info", title: `找不到 #${rawName} 的有效目標` });
    } catch (cause) {
      if (document.visibilityState === "visible") { setTagRefresh((value) => value + 1); void fail(cause, `解析 #${rawName} 失敗`); }
    }
  }, [fail, notes, openLegacyTagByName, selectNote, selectTagTarget, selectWorkspaceTag, tagTargets, tagTargetsEnabled,
    tagTargetsStatus.status, toast, workspaceTags]);

  const loadMoreTagNotes = useCallback(async () => {
    if (!workspaceId || !selectedTagId || !tagNotesHasMore || !tagNotesCursor || tagNotesLoading) return;
    const requestedWorkspaceId = workspaceId, requestedTagId = selectedTagId, cursor = tagNotesCursor;
    setTagNotesLoading(true);
    try {
      const params = new URLSearchParams({ cursor });
      const result = await api<{ notes: WorkspaceTagNote[]; hasMore: boolean; nextCursor: string | null }>(
        `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(requestedTagId)}/notes?${params}`);
      if (workspaceIdRef.current !== requestedWorkspaceId || document.visibilityState !== "visible" || selectedTagId !== requestedTagId) return;
      setTagNotes((current) => [...current, ...result.notes.filter((row) => !current.some((item) => item.id === row.id))]);
      setTagNotesHasMore(result.hasMore); setTagNotesCursor(result.nextCursor);
     } catch (cause) { if (workspaceIdRef.current === requestedWorkspaceId && document.visibilityState === "visible") void fail(cause, "載入更多標籤筆記失敗"); }
     finally { if (workspaceIdRef.current === requestedWorkspaceId && document.visibilityState === "visible" && selectedTagId === requestedTagId) setTagNotesLoading(false); }
  }, [fail, selectedTagId, tagNotesCursor, tagNotesHasMore, tagNotesLoading, workspaceId]);

  const openTagNote = useCallback(async (id: string) => {
    const note = notes.find((item) => item.id === id);
    if (note) await selectNote(note);
  }, [notes, selectNote]);

  const loadMoreTagTargetNotes = useCallback(async () => {
    const target = selectedTagTarget;
    if (!workspaceId || !tagTargetsEnabled || tagTargetsStatus.status !== "ready"
      || tagTargetsDisabledWorkspaceRef.current === workspaceId || !target
      || !tagTargetNotesHasMore || !tagTargetNotesCursor || tagTargetNotesLoading) return;
    const requestedWorkspaceId = workspaceId, requestedTargetId = target.id, requestedTargetKind = target.kind, cursor = tagTargetNotesCursor;
    setTagTargetNotesLoading(true);
    try {
      const params = new URLSearchParams({ cursor, limit: "100" });
      const result = await api<TagTargetNotesPage>(
        `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tag-targets/${requestedTargetKind}/${encodeURIComponent(requestedTargetId)}/notes?${params}`);
      if (workspaceIdRef.current !== requestedWorkspaceId || document.visibilityState !== "visible" || selectedTagTarget?.kind !== requestedTargetKind
        || selectedTagTarget.id !== requestedTargetId) return;
      if (!result.enabled) {
        tagTargetsDisabledWorkspaceRef.current = requestedWorkspaceId;
        setTagTargetsEnabled(false);
        setTagTargets([]);
        setTagTargetNotes([]);
        setTagTargetNotesStatus("pending");
        setTagTargetNotesHasMore(false);
        setTagTargetNotesCursor(null);
        return;
      }
      setTagTargetNotesStatus(result.status);
      if (result.status !== "ready") {
        setTagTargetNotes([]);
        setTagTargetNotesHasMore(false);
        setTagTargetNotesCursor(null);
        setTagRefresh((value) => value + 1);
        return;
      }
      setTagTargetNotes((current) => [...current, ...result.notes.filter((row) => !current.some((item) => item.id === row.id))]);
      setTagTargetNotesHasMore(Boolean(result.next_cursor)); setTagTargetNotesCursor(result.next_cursor);
     } catch (cause) { if (workspaceIdRef.current === requestedWorkspaceId && document.visibilityState === "visible") { setTagRefresh((value) => value + 1); void fail(cause, "載入更多使用筆記失敗"); } }
     finally { if (workspaceIdRef.current === requestedWorkspaceId && document.visibilityState === "visible" && selectedTagTarget?.kind === requestedTargetKind
      && selectedTagTarget.id === requestedTargetId) setTagTargetNotesLoading(false); }
  }, [fail, selectedTagTarget, tagTargetNotesCursor, tagTargetNotesHasMore, tagTargetNotesLoading, tagTargetsEnabled,
    tagTargetsStatus.status, workspaceId]);

  const renameOrMoveNote = useCallback(async () => {
    if (!selectedNote) return;
    const path = await dialogs.prompt({
      title: "重新命名或移動筆記", label: "新路徑", initialValue: selectedNote.path,
      hint: "保留 .md 副檔名；使用 / 可移動到其他資料夾。", maxLength: 300
    });
    if (!path || path === selectedNote.path || noteIdRef.current !== selectedNote.id) return;
    if (!requireSaved()) return;
    const moved = await submitNote(selectedNote.id, { path, body: savedBodyRef.current, version: versionRef.current },
      (error) => { if (!error.affectedLinks?.length) void fail(error, "移動筆記失敗"); });
    if (moved) toast({ tone: "success", title: "筆記已移動", detail: path });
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

  const newConversation = useCallback(async () => {
    if (!workspaceId) return;
    try {
      const result = await api<{ conversation: Conversation }>("/api/conversations", { method: "POST", body: JSON.stringify({ workspaceId }) });
      setConversations((current) => [result.conversation, ...current]);
      setConversationId(result.conversation.id);
      setChatError("");
      setSelectedSources(parseSourceIds(result.conversation.source_workspace_ids));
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
        method: "PATCH", body: JSON.stringify({ ...patch, sourceWorkspaceIds: selectedSources })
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

  const sendMessage = useCallback(async (options?: { retry?: string; replyToMessageId?: string; approval?: {
    token: string; decision: "approved" | "denied"; requestId: string; targetMessageId: string; conversationId: string; agentFileHandoffId?: string;
  }; actionApproval?: {
    token: string; decision: "approved" | "denied"; requestId: string; targetMessageId: string; conversationId: string;
  } }) => {
    const content = (options?.retry ?? chatInput).trim();
    if (!content || activeChatRequest.current) return;
    const isApprovalResume = Boolean(options?.approval || options?.actionApproval);
    const hasPendingApproval = messages.some((message) => message.pending_consent || message.pending_action_approval);
    const handoffForRequest = hasPendingApproval && !isApprovalResume ? null : agentImportHandoff;
    if (hasPendingApproval && !isApprovalResume) setAgentImportHandoff(null);
    let targetConversation = options?.approval || options?.actionApproval
      ? conversations.find((conversation) => conversation.id === (options.approval?.conversationId ?? options.actionApproval?.conversationId)) ?? null
      : selectedConversation;
    if (!targetConversation && !selectedNote) return;
    if (targetConversation?.note_id && !requireSaved()) return;
    if (!targetConversation && selectedNote && !requireSaved()) return;
    if (handoffForRequest && targetConversation && targetConversation.workspace_id !== handoffForRequest.workspaceId) {
      setChatError("Agent 匯入 ZIP 綁定於其他工作區；請切換到該工作區的對話後重新傳送。");
      return;
    }
    const requestId = options?.approval?.requestId ?? options?.actionApproval?.requestId ?? handoffForRequest?.requestId ?? crypto.randomUUID();
    const requestWorkspaceId = targetConversation?.workspace_id ?? workspaceId;
    const requestNoteId = targetConversation?.note_id ?? (!targetConversation ? selectedNote?.id ?? null : null);
    const startingConversationId = conversationIdRef.current;
    const approvalMessageId = options?.approval?.targetMessageId ?? options?.actionApproval?.targetMessageId;
    const replyToMessageId = options?.replyToMessageId ?? (approvalMessageId !== requestId ? approvalMessageId : undefined);
    const anchor = replyToMessageId ?? requestId;
    const optimisticAssistantId = `pending-${requestId}-assistant`;
    const existingAssistant = messages.find((message) => message.id === optimisticAssistantId);
    const previousAnswer = isApprovalResume ? existingAssistant?.content ?? "" : "";
    const previousSelectedReplyId = messages.find((message) => message.id === anchor && message.role === "user")?.selected_reply_id ?? null;
    const nowIso = new Date().toISOString();
    const context: ActiveChatContext = {
      requestId, conversationId: targetConversation?.id ?? null, workspaceId: requestWorkspaceId, noteId: requestNoteId,
      loginGeneration: loginGenerationRef.current, cacheScope: activeCacheScopeRef.current,
      message: { ...(existingAssistant ?? {}), id: optimisticAssistantId, role: "assistant", content: previousAnswer,
        activity: isApprovalResume ? "正在恢復請求" : "正在準備請求", reply_to_message_id: anchor, created_at: nowIso,
        pending_request_id: requestId }, previousSelectedReplyId
    };
    activeChatRequest.current = requestId;
    activeChatConversationId.current = context.conversationId;
    activeChatContext.current = context;
    chatAbort.current = new AbortController();
    setChatInput(""); setChatLoading(true); setChatError("");
    setChatRequestOwner({ workspaceId: requestWorkspaceId, conversationId: context.conversationId, noteId: requestNoteId });
    if (!targetConversation && selectedNote) {
      try {
        const result = await api<{ conversation: Conversation }>("/api/conversations", {
          method: "POST", body: JSON.stringify(noteConversationPayload(requestWorkspaceId, selectedNote.id, preNotesEnabled, preWebEnabled))
        });
        if (activeChatContext.current !== context || activeChatRequest.current !== requestId) return;
        targetConversation = result.conversation;
        context.conversationId = result.conversation.id;
        activeChatConversationId.current = result.conversation.id;
        setChatRequestOwner({ workspaceId: requestWorkspaceId, conversationId: result.conversation.id, noteId: requestNoteId });
        if (workspaceIdRef.current === requestWorkspaceId && loginGenerationRef.current === context.loginGeneration
          && activeCacheScopeRef.current === context.cacheScope) {
          setConversations((current) => current.some((item) => item.id === result.conversation.id)
            ? current : [result.conversation, ...current]);
          if (noteIdRef.current === requestNoteId
            && (conversationIdRef.current === startingConversationId || conversationIdRef.current === result.conversation.id)) {
            setConversationId(result.conversation.id);
          }
        }
      } catch (cause) {
        if (activeChatContext.current === context && activeChatRequest.current === requestId) {
          if (workspaceIdRef.current === requestWorkspaceId && conversationIdRef.current === startingConversationId) {
            setChatError(cause instanceof Error ? cause.message : "建立筆記對話失敗");
          }
          discardActiveChat();
        }
        return;
      }
    }
    if (!targetConversation || activeChatContext.current !== context || activeChatRequest.current !== requestId) return;
    if (handoffForRequest && targetConversation.workspace_id !== handoffForRequest.workspaceId) {
      setChatError("Agent 匯入 ZIP 綁定於其他工作區；請切換到該工作區的對話後重新傳送。");
      discardActiveChat();
      return;
    }
    const mayWriteNotes = modelCatalog.find((model) => model.id === targetConversation.model)?.supportsTools !== false;
    const modelSupportsTools = modelCatalog.find((model) => model.id === targetConversation.model)?.supportsTools === true;
    const controller = chatAbort.current!;
    let streamBatch: ReturnType<typeof createFrameBatcher> | null = null;
    let streamedAnswer = previousAnswer;
    let streamedReasoning = existingAssistant?.reasoning ?? "";
    let streamedTools = existingAssistant?.tools ?? [];
    let streamedTimeline = existingAssistant?.timeline ?? [];
    if (conversationIdRef.current === targetConversation.id) setMessagesReadyConversationId(targetConversation.id);
    if (!isApprovalResume && conversationIdRef.current === targetConversation.id) setMessages((current) => current.map((message) => message.pending_consent || message.pending_action_approval
      ? { ...message, pending_consent: undefined, pending_action_approval: undefined, activity: "確認因新訊息已撤銷" }
      : message));
    if (isApprovalResume) {
      context.message = { ...context.message, content: previousAnswer, reasoning: streamedReasoning || undefined,
        tools: streamedTools, timeline: streamedTimeline, activity: "正在恢復請求", pending_consent: undefined,
        pending_action_approval: undefined };
    } else if (options?.replyToMessageId) {
      const previous = messages.find((message) => isVariantCarrier(message, anchor));
      if (previous) pendingPreviousAnswers.current.set(optimisticAssistantId, previous);
      const priorVariants = previous ? normalizeVariants(previous) : [];
      context.message = { ...context.message, ...(priorVariants.length ? { variants: priorVariants,
        variant_ids: priorVariants.map((item) => item.id), variant_index: priorVariants.length - 1 } : {}) };
      if (conversationIdRef.current === targetConversation.id) setMessages((current) => {
        const carrierIndex = current.findIndex((message) => isVariantCarrier(message, anchor));
        const pending: Message = { id: optimisticAssistantId, role: "assistant", content: "", activity: "正在準備請求",
          reply_to_message_id: anchor, created_at: nowIso,
          ...(priorVariants.length ? { variants: priorVariants, variant_ids: priorVariants.map((item) => item.id),
            variant_index: priorVariants.length - 1 } : {}) };
        const cleaned = carrierIndex >= 0 ? current.filter((_, index) => index !== carrierIndex) : current.slice();
        const idx = cleaned.findIndex((message) => message.id === anchor);
        if (idx >= 0) cleaned.splice(idx + 1, 0, pending); else cleaned.push(pending);
        return cleaned;
      });
    } else if (!isApprovalResume && conversationIdRef.current === targetConversation.id) {
      setMessages((current) => [...current.filter((message) => message.id !== optimisticAssistantId),
        { id: requestId, role: "user", content, created_at: nowIso },
        { id: optimisticAssistantId, role: "assistant", content: "", activity: "正在準備請求", reply_to_message_id: anchor, created_at: nowIso }]);
    }
    writeChatTransientMessage(context, context.message);

    try {
      if (mayWriteNotes) await invalidateNotes(undefined, true);
      if (activeChatRequest.current !== requestId || activeChatContext.current !== context || controller.signal.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      const isMobileLayout = window.matchMedia("(max-width: 940px)").matches;
      const uiContext = {
        platform: /Android/i.test(navigator.userAgent) ? "android" : "other",
        layout: isMobileLayout ? "mobile" : "desktop",
        page: settingsOpen ? "settings" : workspaceId ? "workspace" : "welcome",
        ...(isMobileLayout ? { panel: mobilePanel } : {}),
        ...(settingsOpen ? { settingsTab } : {}),
        ...(selectedWorkspace ? { workspaceName: selectedWorkspace.name } : {}),
        ...(selectedNote ? { noteTitle: selectedNote.title, hasUnsavedChanges: hasDirtyDraft() } : {}),
        ...(targetConversation ? {
          conversationTitle: targetConversation.title,
          anchoredNote: Boolean(targetConversation.note_id),
          notesEnabled: Boolean(targetConversation.notes_enabled),
          webEnabled: Boolean(targetConversation.web_enabled)
        } : {})
      };
      const response = await apiResponse("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: targetConversation.id, content, requestId, modelSupportsTools,
          uiContext,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(options?.approval ? { approvalToken: options.approval.token, approvalDecision: options.approval.decision } : {}),
          ...(options?.actionApproval ? { actionApprovalToken: options.actionApproval.token,
            actionApprovalDecision: options.actionApproval.decision } : {}),
          ...((options?.approval?.agentFileHandoffId ?? handoffForRequest?.id)
            ? { agentFileHandoffId: options?.approval?.agentFileHandoffId ?? handoffForRequest!.id } : {}) }),
        signal: controller.signal
      });
      if (!response.ok || !response.body) {
        if (response.status === 401 || response.type === "opaqueredirect") redirectToAccess();
        const payload = await response.json().catch(() => ({})) as { error?: string };
        throw new ApiError(payload.error ?? "AI 回覆失敗", response.status);
      }
      if (!response.headers.get("content-type")?.includes("text/event-stream")) {
        redirectToAccess();
        throw new ApiError("Access 工作階段可能已過期，請重新驗證。");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let answer = previousAnswer;
      let resumeHasBody = false;
      let sawDone = false;
      let completedMessageId: string | null = null;
      let completed = false;
      let sources: Source[] = [];
      let proposalData: { base: string; body: string; version: number; instruction: string; sources?: Source[] } | null = null;
      let contextSummary: Message['context_summary'] = undefined;
      let callUsage: AiCallUsage[] = [];
      let pendingConsent: Omit<ToolConsent, "requestId" | "targetMessageId" | "conversationId"> | null = null;
      let pendingActionApproval: AgentActionApproval | null = null;
      let pendingDownloadAction: BrowserDownloadAction | null = null;
      let stateChanged = false;
      let stateChangedConversationId: string | null = null;
      let activity = "正在產生回答";
      const reasoningChunks: string[] = streamedReasoning ? [streamedReasoning] : [];
      let toolsBuf: ToolEvent[] = [...streamedTools];
      let timelineBuf: ChatTimelineEntry[] = [...streamedTimeline];
      streamedTools = toolsBuf;
      streamedTimeline = timelineBuf;
      let streamError = "";
      let eventName = "message";
      let renderDirty = false;
      streamBatch = createFrameBatcher(() => {
        if (!renderDirty) return;
        renderDirty = false;
        const reasoning = reasoningChunks.join("").slice(-20000);
        writeChatTransientMessage(context, { ...context.message, content: answer, sources, context_summary: contextSummary, activity,
          reasoning: reasoning || undefined, tools: toolsBuf.length ? [...toolsBuf] : undefined,
          timeline: timelineBuf.length ? [...timelineBuf] : undefined });
      });
      const scheduleFlush = () => { renderDirty = true; streamBatch?.schedule(); };
      const handleLine = (rawLine: string) => {
        const line = rawLine.replace(/\r$/, "");
        if (line.startsWith("event: ")) { eventName = line.slice(7).trim(); return; }
        if (!line.startsWith("data: ")) return;
        const data = line.slice(6);
        if (data === "[DONE]") { sawDone = true; eventName = "message"; return; }
        if (eventName === "complete") {
          try {
            const payload = JSON.parse(data) as { messageId?: string };
            if (payload.messageId) { completedMessageId = payload.messageId; completed = true; }
            else streamError = "AI 回覆未提供完成訊息識別碼。";
          } catch { streamError = "AI 回覆完成事件格式錯誤。"; }
          eventName = "message";
          return;
        }
        if (eventName === "sources") {
          try { sources = JSON.parse(data) as Source[]; scheduleFlush(); } catch { /* Ignore malformed source metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "usage") {
          try {
            callUsage.push(JSON.parse(data) as AiCallUsage);
            if (conversationIdRef.current === targetConversation.id && workspaceIdRef.current === context.workspaceId) {
              setConversationUsage((current) => [...new Map([...current, ...callUsage].map((item) => [item.id, item])).values()]);
            }
          } catch { /* Ignore malformed usage metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "proposal") {
          try { proposalData = JSON.parse(data) as typeof proposalData; } catch { proposalData = null; }
          eventName = "message"; return;
        }
        if (eventName === "context") {
          try { contextSummary = JSON.parse(data) as Message["context_summary"]; scheduleFlush(); } catch { /* Ignore malformed context metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "activity") {
          try {
            const payload = JSON.parse(data) as { status?: string };
            if (typeof payload.status === "string") { activity = payload.status.slice(0, 100); scheduleFlush(); }
          } catch { /* Ignore malformed activity metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "reasoning") {
          try {
            const text = (JSON.parse(data) as { text?: string }).text ?? "";
            if (text) { reasoningChunks.push(text); streamedReasoning = reasoningChunks.join("").slice(-20000); scheduleFlush(); }
          } catch { /* Ignore malformed reasoning metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "timeline") {
          try {
            const payload = JSON.parse(data) as ChatTimelineEntry[] | { entries?: ChatTimelineEntry[]; tools?: ToolEvent[] };
            const entries = Array.isArray(payload) ? payload : payload.entries;
            let changed = false;
            if (Array.isArray(entries) && JSON.stringify(entries) !== JSON.stringify(timelineBuf)) {
              timelineBuf = entries; streamedTimeline = entries; changed = true;
            }
            if (!Array.isArray(payload) && Array.isArray(payload.tools) && JSON.stringify(payload.tools) !== JSON.stringify(toolsBuf)) {
              toolsBuf = payload.tools; streamedTools = toolsBuf; changed = true;
            }
            if (changed) scheduleFlush();
          } catch { /* Ignore malformed timeline metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "tool") {
          try {
            const next = mergeToolEvent(toolsBuf, JSON.parse(data) as ToolEvent);
            if (next !== toolsBuf) { toolsBuf = next; streamedTools = next; scheduleFlush(); }
          } catch { /* Ignore malformed tool metadata. */ }
          eventName = "message"; return;
        }
        if (eventName === "consent") {
          try { pendingConsent = JSON.parse(data) as Omit<ToolConsent, "requestId" | "targetMessageId" | "conversationId">; }
          catch { pendingConsent = null; }
          eventName = "message"; return;
        }
        if (eventName === "action_approval") {
          try { pendingActionApproval = JSON.parse(data) as AgentActionApproval; } catch { pendingActionApproval = null; }
          eventName = "message"; return;
        }
        if (eventName === "state_changed") {
          stateChanged = true;
          try { stateChangedConversationId = (JSON.parse(data) as { conversationId?: string | null }).conversationId ?? null; }
          catch { stateChangedConversationId = null; }
          eventName = "message"; return;
        }
        if (eventName === "download") {
          try { pendingDownloadAction = JSON.parse(data) as BrowserDownloadAction; } catch { pendingDownloadAction = null; }
          eventName = "message"; return;
        }
        if (eventName === "error") {
          try { streamError = (JSON.parse(data) as { error?: string }).error?.slice(0, 300) ?? "AI 回覆串流失敗，請重試。"; }
          catch { streamError = "AI 回覆串流失敗，請重試。"; }
          eventName = "message"; return;
        }
        try {
          const chunk = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string } }> };
          const text = chunk.choices?.[0]?.delta?.content ?? "";
          if (text) {
            answer = isApprovalResume && !resumeHasBody ? text : answer + text;
            resumeHasBody = true;
            streamedAnswer = answer;
            scheduleFlush();
          }
        } catch { /* Ignore non-JSON provider events. */ }
        eventName = "message";
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer) handleLine(buffer);
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n");
        buffer = parts.pop() ?? "";
        for (const line of parts) handleLine(line);
        if (streamError) throw new ApiError(streamError);
      }
      if (streamError) throw new ApiError(streamError);
      if (!sawDone || (!completed && !pendingConsent && !pendingActionApproval)) {
        throw new ApiError("AI 回覆串流意外中斷，未收到完成或暫停訊號。");
      }

      streamBatch.flush();
      const consentToResolve = pendingConsent as Omit<ToolConsent, "requestId" | "targetMessageId" | "conversationId"> | null;
      const actionToResolve = pendingActionApproval as AgentActionApproval | null;
      if (consentToResolve) {
        writeChatTransientMessage(context, { ...context.message, content: answer, sources, activity: "等待本輪授權", pending_consent: {
            ...consentToResolve, requestId, targetMessageId: replyToMessageId ?? requestId, conversationId: targetConversation!.id
          }, tools: toolsBuf.length ? [...toolsBuf] : undefined, timeline: timelineBuf.length ? [...timelineBuf] : undefined,
            has_reasoning: reasoningChunks.length > 0, pending_request_id: requestId });
        if (conversationIdRef.current === targetConversation.id && workspaceIdRef.current === context.workspaceId) {
          setConversationUsage((current) => [...new Map([...current, ...callUsage].map((item) => [item.id, item])).values()]);
        }
        return;
      }
      if (actionToResolve) {
        writeChatTransientMessage(context, { ...context.message, content: answer, sources, activity: "等待操作確認", pending_action_approval: actionToResolve,
            tools: toolsBuf.length ? [...toolsBuf] : undefined, timeline: timelineBuf.length ? [...timelineBuf] : undefined,
            has_reasoning: reasoningChunks.length > 0, pending_request_id: requestId });
        if (conversationIdRef.current === targetConversation.id && workspaceIdRef.current === context.workspaceId) {
          setConversationUsage((current) => [...new Map([...current, ...callUsage].map((item) => [item.id, item])).values()]);
        }
        return;
      }
      const finalAnswer = answer || (proposalData ? "已建立筆記修改提案。請檢視差異並手動套用。" : "模型沒有產生文字回覆。");
      const finalReasoning = reasoningChunks.join("").slice(-20000);
      const assistantId = completedMessageId!;
      const priorVariants = context.message.variants ?? [];
      const entry: Message = { id: assistantId, role: "assistant", content: finalAnswer, sources,
        proposal_json: proposalData ? JSON.stringify(proposalData) : null, usage: callUsage, context_summary: contextSummary,
        download_action: pendingDownloadAction ?? undefined,
        activity: "完成", reasoning: finalReasoning || undefined, has_reasoning: Boolean(finalReasoning), tools: toolsBuf.length ? [...toolsBuf] : undefined,
        timeline: timelineBuf.length ? [...timelineBuf] : undefined,
        pending_request_id: undefined,
        reply_to_message_id: anchor, created_at: nowIso };
      context.message = entry;
      chatTransientMessages.current.set(targetConversation.id, { message: entry, previousSelectedReplyId: context.previousSelectedReplyId });
      if (workspaceIdRef.current === context.workspaceId && loginGenerationRef.current === context.loginGeneration
        && activeCacheScopeRef.current === context.cacheScope && conversationIdRef.current === targetConversation.id) {
        setMessages((current) => {
          const cleaned = current.filter((message) => message.id !== optimisticAssistantId && !isVariantCarrier(message, anchor));
          const idx = cleaned.findIndex((message) => message.id === anchor);
          const insert = (message: Message) => { const copy = [...cleaned]; if (idx >= 0) copy.splice(idx + 1, 0, message); else copy.push(message); return copy; };
          const variants = [...priorVariants, summarizeVariant(entry)];
          return insert({ ...entry, variant_ids: [...priorVariants.map((item) => item.id), assistantId],
            variant_index: priorVariants.length, variants });
        });
        setConversationUsage((current) => [...new Map([...current, ...callUsage].map((item) => [item.id, item])).values()]);
      }
      pendingPreviousAnswers.current.delete(optimisticAssistantId);
      if (workspaceIdRef.current === context.workspaceId && loginGenerationRef.current === context.loginGeneration
        && activeCacheScopeRef.current === context.cacheScope) {
        setConversations((current) => current.map((conversation) => (
          conversation.id === targetConversation!.id && (conversation.title === "新對話" || conversation.title === "筆記對話")
            ? { ...conversation, title: content.slice(0, 32) } : conversation
        )));
      }
      if (handoffForRequest?.requestId === requestId && activeChatContext.current === context) setAgentImportHandoff(null);
      if (stateChanged && activeChatContext.current === context && workspaceIdRef.current === context.workspaceId
        && loginGenerationRef.current === context.loginGeneration && activeCacheScopeRef.current === context.cacheScope) {
        await loadBootstrap().catch(() => null);
        if (stateChangedConversationId === targetConversation.id && conversationIdRef.current === targetConversation.id) {
          const historyRequest = ++conversationHistoryRequest.current;
          const refreshedConversationMessages = await api<{ messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(
            `/api/conversations/${encodeURIComponent(targetConversation.id)}`).catch(() => null);
          if (refreshedConversationMessages && conversationIdRef.current === targetConversation.id
            && conversationHistoryRequest.current === historyRequest) {
            const refreshed = attachMessageUsage(refreshedConversationMessages.messages, refreshedConversationMessages.usage ?? []);
            setMessages(mergeLoadedChatMessages(targetConversation.id, refreshed));
            setConversationUsage(refreshedConversationMessages.usage ?? []);
            setConversationPage(refreshedConversationMessages.page ?? { hasOlder: false, olderCursor: null });
          }
        }
      }
    } catch (cause) {
      streamBatch?.cancel();
      const isActiveRequest = activeChatRequest.current === requestId && activeChatContext.current === context;
      const identityValid = workspaceIdRef.current === context.workspaceId && loginGenerationRef.current === context.loginGeneration
        && activeCacheScopeRef.current === context.cacheScope;
      const aborted = cause instanceof Error && cause.name === "AbortError";
      const interrupted = isActiveRequest && identityValid && (streamedAnswer || streamedTools.length || streamedTimeline.length) ? {
        ...context.message,
        id: optimisticAssistantId, role: "assistant" as const, content: streamedAnswer,
        activity: aborted ? "回答已停止" : "回答中斷", tools: streamedTools, timeline: streamedTimeline,
        reasoning: streamedReasoning || undefined,
        pending_request_id: undefined,
        reply_to_message_id: anchor, created_at: nowIso,
        pending_consent: undefined, pending_action_approval: undefined
      } satisfies Message : null;
      if (isActiveRequest && identityValid && targetConversation) {
        if (interrupted) {
          context.message = interrupted;
          chatTransientMessages.current.set(targetConversation.id, { message: interrupted,
            previousSelectedReplyId: context.previousSelectedReplyId });
        } else chatTransientMessages.current.delete(targetConversation.id);
      }
      let reconciled = false;
      if (isActiveRequest && identityValid && interrupted && conversationIdRef.current === targetConversation.id) {
        try {
          const snapshot = await api<{ messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(`/api/conversations/${targetConversation.id}`);
          if (activeChatRequest.current === requestId && activeChatContext.current === context
            && workspaceIdRef.current === context.workspaceId && conversationIdRef.current === targetConversation.id) {
            const refreshedMessages = attachMessageUsage(snapshot.messages, snapshot.usage ?? []);
            setMessages(mergeLoadedChatMessages(targetConversation.id, refreshedMessages));
            setConversationUsage(snapshot.usage ?? []);
            setConversationPage(snapshot.page ?? { hasOlder: false, olderCursor: null });
            reconciled = true;
          }
        } catch { /* Keep the optimistic fallback if the refresh also fails. */ }
      }
      if (isActiveRequest && identityValid && conversationIdRef.current === targetConversation.id && !reconciled) {
        setMessages((current) => {
          if (interrupted) return mergeInterruptedAssistant(current, interrupted, context.previousSelectedReplyId);
          const pending = current.find((message) => message.id === optimisticAssistantId);
          if (!pending) return current;
          const prior = pendingPreviousAnswers.current.get(optimisticAssistantId);
          if (prior) {
            return current.map((message) => message.id === optimisticAssistantId
              ? { ...prior, variants: pending.variants, variant_ids: pending.variant_ids, variant_index: pending.variant_index }
              : message);
          }
          return current.filter((message) => message.id !== optimisticAssistantId);
        });
      }
      if (isActiveRequest && cause instanceof TypeError && navigator.onLine) { redirectToAccess(); return; }
      const message = aborted ? "已停止產生回覆。原始訊息仍保留。" : cause instanceof Error ? cause.message : "AI 回覆失敗";
      if (isActiveRequest && identityValid && conversationIdRef.current === targetConversation.id) {
        if (isAccessFailure(message)) setAccessBlocked(true);
        else setChatError(message);
      }
    } finally {
      streamBatch?.cancel();
      pendingPreviousAnswers.current.delete(optimisticAssistantId);
      if (activeChatRequest.current === requestId) {
        activeChatRequest.current = null;
        activeChatConversationId.current = null;
        chatAbort.current = null;
        activeChatContext.current = context;
        setChatRequestOwner(null);
        setChatLoading(false);
      }
      if (mayWriteNotes && workspaceIdRef.current === context.workspaceId && loginGenerationRef.current === context.loginGeneration
        && activeCacheScopeRef.current === context.cacheScope) {
        await invalidateNotes(undefined, true);
        if (workspaceIdRef.current === context.workspaceId && loginGenerationRef.current === context.loginGeneration
          && activeCacheScopeRef.current === context.cacheScope) await loadCompleteNotes(context.workspaceId, true).catch(() => null);
      }
    }
  }, [agentImportHandoff, chatInput, conversations, discardActiveChat, fail, hasDirtyDraft, messages, mobilePanel, preNotesEnabled, preWebEnabled,
    invalidateNotes, loadBootstrap, loadCompleteNotes, mergeLoadedChatMessages, modelCatalog, requireSaved, selectedConversation, selectedNote, selectedWorkspace,
    settingsOpen, settingsTab, workspaceId, writeChatTransientMessage]);

  const stopChat = useCallback(() => chatAbort.current?.abort(), []);

  const rollbackMessage = useCallback(async (message: Message) => {
    if (chatLoading || !selectedConversation || message.role !== "user") return;
    const ok = await dialogs.confirm({
      title: "回退對話",
      description: "將保留這則使用者訊息，並永久刪除它的回答版本與後續所有訊息。已發生的 AI 用量紀錄會保留。",
      confirmLabel: "回退並刪除後續", tone: "danger"
    });
    if (!ok) return;
    try {
      await api(`/api/conversations/${selectedConversation.id}/messages/${message.id}/rollback`, { method: "POST", body: "{}" });
      setMessages((current) => current.slice(0, current.findIndex((item) => item.id === message.id) + 1)
        .map((item) => item.id === message.id ? { ...item, selected_reply_id: null, variant_ids: undefined, variant_index: undefined, variants: undefined } : item));
      setReasoningState({});
      toast({ tone: "success", title: "已回退至指定訊息" });
    } catch (cause) { setChatError(cause instanceof Error ? cause.message : "回退訊息失敗"); }
  }, [chatLoading, dialogs, selectedConversation, toast]);

  const editMessage = useCallback(async (message: Message) => {
    if (chatLoading || !selectedConversation || message.role !== "user") return;
    const content = await dialogs.prompt({ title: "編輯訊息", label: "訊息內容", initialValue: message.content,
      multiline: true, maxLength: 20000 });
    if (content === null || content.trim() === message.content.trim()) return;
    const ok = await dialogs.confirm({ title: "編輯並重新產生", description: "這會刪除此訊息的舊回答版本與後續所有訊息，並以新內容重新產生回答。已發生的 AI 用量紀錄會保留。",
      confirmLabel: "編輯並重新產生", tone: "danger" });
    if (!ok) return;
    try {
      const result = await api<{ content: string }>(`/api/conversations/${selectedConversation.id}/messages/${message.id}/edit`, {
        method: "PATCH", body: JSON.stringify({ content })
      });
      setMessages((current) => current.slice(0, current.findIndex((item) => item.id === message.id) + 1)
        .map((item) => item.id === message.id ? { ...item, content: result.content, selected_reply_id: null } : item));
      setReasoningState({});
      await sendMessage({ retry: result.content, replyToMessageId: message.id });
    } catch (cause) { setChatError(cause instanceof Error ? cause.message : "編輯訊息失敗"); }
  }, [chatLoading, dialogs, selectedConversation, sendMessage]);

  const selectAnswerVariant = useCallback(async (message: Message, index: number) => {
    if (chatLoading || !selectedConversation || !message.reply_to_message_id) return;
    const summary = message.variants?.[index];
    if (!summary || switchingVariant) return;
    const targetConversationId = selectedConversation.id;
    const parentId = message.reply_to_message_id;
    setSwitchingVariant(parentId);
    try {
      const fullVariant = await loadAndSelectVariant(api, targetConversationId, parentId, summary);
      if (conversationIdRef.current !== targetConversationId) return;
      setMessages((current) => current.map((item) => item.role === "assistant" && item.reply_to_message_id === parentId
        ? { ...fullVariant, variants: message.variants, variant_ids: message.variant_ids, variant_index: index,
          has_reasoning: summary.has_reasoning } : item));
    } catch (cause) { setChatError(cause instanceof Error ? cause.message : "切換回答版本失敗"); }
    finally { setSwitchingVariant((current) => current === parentId ? null : current); }
  }, [chatLoading, selectedConversation, switchingVariant]);

  const handleImport = useCallback(async (file?: File) => {
    if (!file || !workspaceId) return;
    const requestedWorkspaceId = workspaceId;
    setImportFile(file); setAgentImportHandoff(null);
    setImportBusy(true); setImportName(file.name); setImportPreview(null); setTagImportPreview([]); setTagImportChoices({});
    try {
      const response = await apiResponse(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/import/preview`, {
        method: "POST", headers: { "content-type": "application/zip" }, body: file
      });
      if (response.status === 401 || response.type === "opaqueredirect" || response.headers.get("content-type")?.includes("text/html")) {
        redirectToAccess();
        throw new ApiError("Access 工作階段已過期，正在重新驗證。", response.status || undefined);
      }
      const result = await response.json() as { items?: ImportItem[]; tags?: ImportTagItem[]; summary?: { files: number; conflicts: number; skippedUnsupported?: number }; error?: string };
      if (!response.ok || !result.items) throw new ApiError(result.error ?? "匯入預覽失敗", response.status);
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      setImportPreview(result.items);
      setTagImportPreview(result.tags ?? []);
      setTagImportChoices(Object.fromEntries((result.tags ?? []).map((tag) => [tag.id, tag.conflict ? "skip" : "apply"])));
      setImportSkipped(result.summary?.skippedUnsupported ?? 0);
    } catch (cause) { void fail(cause, "匯入預覽失敗"); }
    finally { setImportBusy(false); }
  }, [fail, workspaceId]);

  const createAgentImportHandoff = useCallback(async () => {
    if (!workspaceId || !importFile || !importPreview) return;
    if (tagImportPreview.length) {
      toast({ tone: "warning", title: "標籤頁僅能手動匯入", detail: "Agent 不會收到或寫入 ZIP 標籤定義；請在此確認後匯入。" });
      return;
    }
    setImportBusy(true);
    try {
      const result = await api<{ handoffId: string; workspaceId: string; fileName: string; fileHash: string;
        summary: AgentImportHandoff["summary"]; expiresAt: number }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/agent-import-handoffs`, {
        method: "POST", headers: { "content-type": "application/zip", "x-agent-import-file-name": encodeURIComponent(importName) }, body: importFile
      });
      setAgentImportHandoff({ id: result.handoffId, workspaceId: result.workspaceId, fileName: result.fileName,
        fileHash: result.fileHash, summary: result.summary, expiresAt: result.expiresAt, requestId: crypto.randomUUID() });
      if (!selectedConversation) await newConversation();
      setImportPreview(null); setImportFile(null); setMobilePanel("chat");
      setChatInput("請先預覽剛才選取的 ZIP，然後將筆記匯入目前工作區；遇到同路徑衝突先略過，不要覆寫。");
      toast({ tone: "success", title: "ZIP 已交給 Agent", detail: `${result.summary.fileCount} 個 Markdown 檔，5 分鐘內有效` });
    } catch (cause) { void fail(cause, "建立 Agent 匯入交接失敗"); }
    finally { setImportBusy(false); }
  }, [fail, importFile, importName, importPreview, newConversation, selectedConversation, tagImportPreview.length, toast, workspaceId]);

  const clearAgentImportHandoff = useCallback(() => {
    setAgentImportHandoff(null);
    if (chatInput.includes("剛才選取的 ZIP")) setChatInput("");
  }, [chatInput]);

  const closeImportPreview = useCallback(() => {
    setImportPreview(null); setTagImportPreview([]); setTagImportChoices({}); setImportFile(null);
  }, []);

  const runImport = useCallback(async (mode: "replace" | "skip") => {
    if (!workspaceId || !importPreview) return;
    const requestedWorkspaceId = workspaceId;
    const decision = Object.fromEntries(importPreview.filter((item) => item.conflict).map((item) => [item.path, mode])) as Record<string, "replace" | "skip">;
    setImportBusy(true);
    try {
      const result = await mutateNotes([requestedWorkspaceId], () => api<{ complete?: boolean; imported: number; skipped: number; unchanged?: number; blocked?: number; tagsImported?: number; tagsSkipped?: number;
        wikiBlocked?: Array<{ path: string }>; tagsBlocked?: string[]; preservedAliases?: string[]; error?: string; remainingPaths?: string[]; failedPath?: string }>(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/import`, {
        method: "POST", body: JSON.stringify({ items: importPreview, conflicts: decision, tags: tagImportPreview, tagDecisions: tagImportChoices })
      }));
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      if (result.complete === false) {
        setTagRefresh((value) => value + 1);
        const remainingCount = result.remainingPaths?.length ?? 0;
        const remaining = result.remainingPaths?.slice(0, 4).join("、");
        toast({ tone: "warning", title: "匯入部分完成，已安全重新預覽",
          detail: `${result.error ?? "匯入資料在套用期間變更。"} 已新增／更新筆記 ${result.imported} 頁、略過 ${result.skipped} 頁、標籤頁 ${result.tagsImported ?? 0} 個；剩餘 ${remainingCount} 項${remaining ? `：${remaining}` : ""}${remainingCount > 4 ? " 等" : ""}。` });
        if (importFile) await handleImport(importFile);
        return;
      }
      setImportPreview(null); setTagImportPreview([]); setImportFile(null);
      setTagRefresh((value) => value + 1);
      const wikiBlockedPaths = [...new Set((result.wikiBlocked ?? []).map(({ path }) => path))];
      const wikiBlockedDetail = wikiBlockedPaths.length
        ? ` ${wikiBlockedPaths.length} 頁因 Wiki 連結安全檢查略過：${wikiBlockedPaths.slice(0, 3).join("、")}${wikiBlockedPaths.length > 3 ? "等" : ""}。`
        : "";
      toast({ tone: "success", title: "匯入完成", detail: `筆記新增／更新 ${result.imported} 頁，略過 ${result.skipped} 頁，${result.unchanged ?? 0} 頁無變更；新增／更新 ${result.tagsImported ?? 0} 個標籤頁。${result.blocked ? ` ${result.blocked} 頁因標籤衝突略過。` : ""}${wikiBlockedDetail}${result.tagsBlocked?.length ? ` ${result.tagsBlocked.length} 個標籤頁因目標標籤被略過。` : ""}${result.preservedAliases?.length ? ` 保留 ${result.preservedAliases.length} 個仍有引用的舊別名。` : ""}` });
    } catch (cause) { void fail(cause, "匯入失敗"); }
    finally { setImportBusy(false); }
  }, [fail, handleImport, importFile, importPreview, mutateNotes, tagImportChoices, tagImportPreview, toast, workspaceId]);

  const exportNotes = useCallback(async () => {
    if (!workspaceId) return;
    try { await downloadFile(`/api/workspaces/${workspaceId}/export.zip`, "workspace-export.zip"); }
    catch (cause) { void fail(cause, "匯出筆記失敗"); }
  }, [fail, workspaceId]);

  const exportChats = useCallback(async () => {
    if (!workspaceId) return;
    try { await downloadFile(`/api/workspaces/${workspaceId}/chats.json`, "workspace-chats.json"); }
    catch (cause) { void fail(cause, "匯出聊天失敗"); }
  }, [fail, workspaceId]);

  const exportConversation = useCallback(async (targetConversationId: string, format: "markdown" | "json") => {
    const target = conversations.find((item) => item.id === targetConversationId);
    const generatingTarget = chatLoading && (!chatRequestOwner || chatRequestOwner.conversationId === targetConversationId
      || Boolean(target?.note_id && !chatRequestOwner.conversationId && chatRequestOwner.noteId === target.note_id));
    if (!workspaceId || messagesReadyConversationId !== targetConversationId || generatingTarget || switchingVariant
      || exportingConversationIdsRef.current.has(targetConversationId)) return;
    exportingConversationIdsRef.current.add(targetConversationId);
    setExportingConversationIds(new Set(exportingConversationIdsRef.current));
    const extension = format === "markdown" ? "md" : "json";
    try {
      await downloadFile(`/api/conversations/${encodeURIComponent(targetConversationId)}/export?format=${format}`,
        `conversation-${targetConversationId}.${extension}`);
    } catch (cause) { void fail(cause, "匯出對話失敗"); }
    finally {
      exportingConversationIdsRef.current.delete(targetConversationId);
      setExportingConversationIds(new Set(exportingConversationIdsRef.current));
    }
  }, [chatLoading, chatRequestOwner, conversations, fail, messagesReadyConversationId, switchingVariant, workspaceId]);

  const downloadAgentExport = useCallback(async (message: Message) => {
    if (!message.download_action) return;
    try {
      await downloadFile(message.download_action.url, message.download_action.fileName);
      toast({ tone: "success", title: "已要求瀏覽器下載", detail: message.download_action.fileName });
    } catch (cause) { setChatError(cause instanceof Error ? cause.message : "下載失敗"); }
  }, [toast]);

  const refreshWorkspace = useCallback(async () => {
    const requestedWorkspaceId = workspaceId;
    const requestedConversationId = conversationId;
    const historyRequest = ++conversationHistoryRequest.current;
    try {
      const data = await loadBootstrap();
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      if (requestedWorkspaceId) {
        const requestedNoteId = noteIdRef.current;
        const requestedVersion = versionRef.current;
        await loadCompleteNotes(requestedWorkspaceId, true);
        if (workspaceIdRef.current !== requestedWorkspaceId) return;
        if (noteIdRef.current === requestedNoteId && versionRef.current === requestedVersion) {
          reconcileNotes(canonicalNotesRef.current ?? [], requestedNoteId, requestedVersion);
        }
      }
      if (requestedConversationId && conversationIdRef.current === requestedConversationId
        && conversationHistoryRequest.current === historyRequest) {
        const result = await api<{ messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(`/api/conversations/${requestedConversationId}`);
        if (conversationIdRef.current !== requestedConversationId || conversationHistoryRequest.current !== historyRequest) return;
        setMessages(mergeLoadedChatMessages(requestedConversationId,
          attachMessageUsage(result.messages, result.usage ?? [])));
        setConversationUsage(result.usage ?? []);
        setConversationPage(result.page ?? { hasOlder: false, olderCursor: null });
        setReasoningState({});
      }
      if (workspaceIdRef.current !== requestedWorkspaceId || conversationIdRef.current !== requestedConversationId) return;
      if (data.settings.credentials.openrouter.configured && !modelCatalog.length) void refreshModelCatalog();
      toast({ tone: "success", title: import.meta.env.MODE === "native" ? "已重新載入本機資料" : "已同步最新資料" });
    } catch (cause) { void fail(cause, "重新載入資料失敗"); }
  }, [conversationId, fail, loadBootstrap, loadCompleteNotes, mergeLoadedChatMessages, modelCatalog.length, reconcileNotes, refreshModelCatalog, toast, workspaceId]);

  const requestNoteProposal = useCallback(async () => {
    if (!selectedNote || chatLoading || !requireSaved()) return;
    const instruction = await dialogs.prompt({
      title: "AI 修改提案",
      description: "筆記正文會作為上下文送給所選模型；提案產生後需你先檢視差異。",
      label: "你想如何修改這一頁？",
      placeholder: "例如：把待辦事項整理成表格，並補上缺失的驗收條件。",
      multiline: true, maxLength: 4000
    });
    if (!instruction || selectedNote.id !== noteIdRef.current || !requireSaved()) return;
    const base = savedBodyRef.current;
    const baseVersion = versionRef.current;
    const webEnabled = proposalWebEnabledRef.current;
    let proposalConversationId = selectedConversation?.id;
    if (!proposalConversationId && workspaceId) {
      try {
        const result = await api<{ conversation: Conversation }>("/api/conversations", {
          method: "POST", body: JSON.stringify({ workspaceId, noteId: selectedNote.id, webEnabled })
        });
        proposalConversationId = result.conversation.id;
        setConversations((current) => current.some((item) => item.id === result.conversation.id)
          ? current : [result.conversation, ...current]);
        if (noteIdRef.current === selectedNote.id) setConversationId(result.conversation.id);
      } catch (cause) {
        void fail(cause, "建立筆記對話失敗");
        return;
      }
    }
    if (selectedNote.id !== noteIdRef.current || baseVersion !== versionRef.current || !requireSaved()) return;
    setProposalBusy(true);
    try {
      const result = await api<{ body: string; version: number; sources?: Source[]; usage?: AiCallUsage; conversation?: Conversation; retrievalUnavailable?: boolean; webSearchPerformed?: boolean }>(`/api/notes/${selectedNote.id}/proposal`, {
        method: "POST", body: JSON.stringify(noteProposalPayload(instruction, proposalConversationId, baseVersion, webEnabled))
      });
      if (noteIdRef.current === selectedNote.id) setProposal({ base, body: result.body, version: result.version,
        instruction, noteId: selectedNote.id, sources: result.sources, retrievalUnavailable: result.retrievalUnavailable,
        webSearchPerformed: result.webSearchPerformed });
      if (result.conversation) {
        setConversations((current) => current.some((item) => item.id === result.conversation!.id)
          ? current.map((item) => item.id === result.conversation!.id ? result.conversation! : item)
          : [result.conversation!, ...current]);
        if (noteIdRef.current === selectedNote.id) setConversationId(result.conversation.id);
      }
      if (result.usage) setConversationUsage((current) => [...current, result.usage!]);
    } catch (cause) { void fail(cause, "AI 提案失敗"); }
    finally { setProposalBusy(false); }
  }, [chatLoading, dialogs, fail, requireSaved, selectedConversation, selectedNote, workspaceId]);

  const openMessageProposal = useCallback(async (message: Message) => {
    try {
      if (!message.proposal_json) return;
      const stored = JSON.parse(message.proposal_json) as { base: string; body: string; version: number; instruction: string; noteId?: string; sources?: Source[]; retrievalUnavailable?: boolean; webSearchPerformed?: boolean };
      const target = notes.find((note) => note.id === stored.noteId);
      if (stored.noteId && !target) { setChatError("提案所屬筆記已不存在，無法檢視或套用。"); return; }
      if (target && target.id !== noteId) {
        if (!(await selectNote(target))) return;
      }
      setProposal(stored);
    } catch { setChatError("這則提案資料格式無效，無法開啟。"); }
  }, [noteId, notes, selectNote]);

  const applyNoteProposal = useCallback(async () => {
    if (!selectedNote || !proposal || (proposal.noteId && proposal.noteId !== selectedNote.id)) return;
    const proceed = await guardDraft();
    if (!proceed?.() || noteIdRef.current !== selectedNote.id) return;
    if (proposal.version !== versionRef.current || proposal.base !== savedBodyRef.current) {
      toast({ tone: "warning", title: "筆記已更新，請重新產生提案" });
      return;
    }
    const applied = await submitNote(selectedNote.id, { body: proposal.body, version: proposal.version },
      (error) => void fail(error, "套用提案失敗"));
    if (applied) {
      if (saveStateRef.current === "saved" && !hasDirtyDraft() && noteIdRef.current === selectedNote.id) {
        draftHistory.current.reset(selectedNote.id, draftRef.current);
      }
      setProposal((current) => current === proposal ? null : current);
      toast({ tone: "success", title: "提案已套用" });
    }
  }, [fail, guardDraft, hasDirtyDraft, proposal, selectedNote, submitNote, toast]);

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

  const saveSettings = useCallback(async () => {
    if (!settingsDraft) return;
    setSettingsBusy(true);
    try {
      const result = await api<SettingsPayload>("/api/settings", { method: "PATCH", body: JSON.stringify(settingsDraft) });
      setBootstrap((current) => (current ? { ...current, settings: result } : current));
      setSettingsDraft(result.preferences);
      toast({ tone: "success", title: "AI 偏好已儲存", detail: "聊天生成設定立即生效。" });
    } catch (cause) { void fail(cause, "儲存設定失敗"); }
    finally { setSettingsBusy(false); }
  }, [fail, settingsDraft, toast]);

  const saveCredential = useCallback(async (provider: Provider) => {
    const key = credentialKeys[provider].trim();
    if (!key) { toast({ tone: "warning", title: "請先輸入要儲存的 Key" }); return; }
    const label = provider === "openrouter" ? "OpenRouter" : "Tavily";
    setCredentialBusy(provider);
    try {
      await api<{ ok: true }>(`/api/settings/credentials/${provider}`, { method: "POST", body: JSON.stringify({ key }) });
      setCredentialKeys((current) => ({ ...current, [provider]: "" }));
      await api<{ ok: true }>(`/api/settings/credentials/${provider}/test`, { method: "POST", body: "{}" });
      const result = await api<SettingsPayload>("/api/settings");
      setBootstrap((current) => (current ? { ...current, settings: result } : current));
      toast({ tone: "success", title: `${label} Key 已驗證並啟用` });
      if (provider === "openrouter") void refreshModelCatalog();
    } catch (cause) {
      setCredentialKeys((current) => ({ ...current, [provider]: "" }));
      toast({ tone: "error", title: `${label} Key 驗證失敗`, detail: `${cause instanceof Error ? cause.message : "未知錯誤"} 原本有效的 Key 未變更。` });
      try {
        const result = await api<SettingsPayload>("/api/settings");
        setBootstrap((current) => (current ? { ...current, settings: result } : current));
      } catch { /* keep current status when refresh fails */ }
    } finally { setCredentialBusy(""); }
  }, [credentialKeys, refreshModelCatalog, toast]);

  const deleteCredential = useCallback(async (provider: Provider) => {
    const label = provider === "openrouter" ? "OpenRouter" : "Tavily";
    const ok = await dialogs.confirm({
      title: `刪除 ${label} Key`, description: provider === "openrouter"
        ? "刪除後聊天與筆記提案將無法生成，直到你重新輸入有效的 Key。"
        : "刪除後所有對話的網路搜尋會一併停用。",
      confirmLabel: "刪除 Key", tone: "danger"
    });
    if (!ok) return;
    setCredentialBusy(provider);
    try {
      await api(`/api/settings/credentials/${provider}`, { method: "DELETE" });
      const result = await api<SettingsPayload>("/api/settings");
      setBootstrap((current) => (current ? { ...current, settings: result } : current));
      if (provider === "openrouter") { setModelCatalog([]); setModelError(""); }
      if (provider === "tavily") setSettingsDraft((current) => (current ? { ...current, webEnabled: false } : current));
      toast({ tone: "success", title: `${label} Key 已刪除` });
    } catch (cause) { void fail(cause, "刪除 Key 失敗"); }
    finally { setCredentialBusy(""); }
  }, [dialogs, fail, toast]);

  useEffect(() => {
    if (!paletteOpen || !workspaceId) { if (!paletteOpen) { setSearchHits([]); } return; }
    const term = paletteQuery.trim();
    if (!term) { setSearchHits([]); return; }
    setSearchBusy(true);
    let active = true;
    const timer = window.setTimeout(() => {
      const search = async () => {
        try {
          let complete = canonicalNotes;
          const age = Date.now() - noteSyncedAtRef.current;
          const fresh = Boolean(complete && workspaceIdRef.current === workspaceId
            && !invalidatedNoteWorkspacesRef.current.has(workspaceId) && !noteCacheInvalidatedRef.current
            && age >= 0 && age < NOTE_CACHE_TTL_MS);
          if (complete && !fresh) {
            try { complete = await ensureNotesFresh(workspaceId) ?? complete; }
            catch { /* Use the existing full snapshot and keep its stale/error indicator. */ }
          } else if (!complete) {
            try { complete = await loadCompleteNotes(workspaceId); } catch { /* Fall back to the existing server search. */ }
          }
          const local = complete ? searchCompleteNotes(complete, term) : null;
          if (local !== null) { if (active) setSearchHits(local); return; }
          if (!active || workspaceIdRef.current !== workspaceId) return;
          const result = await api<{ results: SearchHit[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/search?q=${encodeURIComponent(term.slice(0, 100))}`);
          if (active) setSearchHits(result.results);
        } catch {
          if (active) setSearchHits([]);
        } finally { if (active) setSearchBusy(false); }
      };
      void search();
    }, 220);
    return () => { active = false; window.clearTimeout(timer); setSearchBusy(false); };
  }, [canonicalNotes, ensureNotesFresh, loadCompleteNotes, paletteQuery, paletteOpen, workspaceId]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        setTagRefresh((current) => current + 1);
        setTagDetailRefresh((current) => current + 1);
        setTagNotesLoading(false);
        setTagTargetNotesLoading(false);
        return;
      }
      if (workspaceIdRef.current) {
        if (tagTargetsDisabledWorkspaceRef.current === workspaceIdRef.current) tagTargetsDisabledWorkspaceRef.current = "";
        void ensureNotesFresh(workspaceIdRef.current).catch(() => {});
        setTagRefresh((current) => current + 1);
        setTagDetailRefresh((current) => current + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [ensureNotesFresh]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector(".dialog-scrim")) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (workspaceId) setPaletteOpen((current) => !current);
        return;
      }
      const focused = document.activeElement as HTMLElement | null;
      const editor = focused?.closest(".note-editor-panel");
      const center = editor?.closest(".workspace-col-mid");
      if (!center || window.matchMedia?.("(max-width: 940px)").matches && !center.classList.contains("mobile-active")) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        if (!selectedNote) return;
        event.preventDefault();
        if (!event.repeat) void saveNote();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        if (!selectedNote) return;
        event.preventDefault();
        if (!event.repeat) void saveAndView();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [saveAndView, saveNote, selectedNote, workspaceId]);

  const tagTargetsAvailable = tagTargetsEnabled && tagTargetsStatus.status === "ready";

  const visibleNotes = useMemo(() => {
    const raw = /^#([^\s#]+)$/.exec(query.trim())?.[1];
    const key = raw ? noteTagKey(raw) : null;
    if (key && tagTargetsAvailable) return tagFilterResult?.key === key && tagFilterResult.status === "ready" && tagFilterResult.ids
      ? notes.filter((note) => tagFilterResult.ids!.has(note.id)) : [];
    if (key) {
      const match = tagIndexStatus.status === "ready" ? workspaceTags.find((tag) =>
        [tag.name, ...tag.aliases].some((name) => noteTagKey(name) === key)) : undefined;
      if (match) return tagFilterResult?.key === key && tagFilterResult.tagId === match.id
        && tagFilterResult.status === "ready" && tagFilterResult.ids
        ? notes.filter((note) => tagFilterResult.ids!.has(note.id)) : [];
    }
    return filterNotes(notes, query);
  }, [notes, query, tagFilterResult, tagIndexStatus.status, tagTargetsAvailable, workspaceTags]);

  const selectedTagTargetNotes = tagTargetNotes;

  const noteTargetIds = useMemo(() => new Set(tagTargetsAvailable ? tagTargets.filter((target) => target.kind === "note")
    .map((target) => target.note?.id ?? target.id) : []), [tagTargets, tagTargetsAvailable]);
  const tagResolveMessage = tagTargetsAvailable && /^#([^\s#]+)$/.test(query.trim()) ? tagFilterResult?.status === "pending" ? "正在解析標籤目標…"
    : tagFilterResult?.status === "failed" ? "標籤目標索引暫時不可用。"
      : tagFilterResult?.resolution?.resolution === "ambiguous" ? "名稱對應多篇筆記，請使用完整標題或路徑；不會自動開啟筆記。"
        : tagFilterResult?.resolution?.resolution === "missing" ? "沒有保存的筆記或標籤使用這個名稱。" : "" : "";

  const workspaceConversations = useMemo(
    () => conversations.filter((conversation) => conversation.workspace_id === workspaceId),
    [conversations, workspaceId]
  );

  const [modelQuery, setModelQuery] = useState("");

  const visibleModels = useMemo(() => {
    const term = modelQuery.trim().toLowerCase();
    const list = term
      ? modelCatalog.filter((model) => `${model.name} ${model.id}`.toLowerCase().includes(term))
      : modelCatalog;
    return [...list].sort((a, b) => {
      const aSelected = a.id === settingsDraft?.defaultModel ? 1 : 0;
      const bSelected = b.id === settingsDraft?.defaultModel ? 1 : 0;
      return bSelected - aSelected || a.name.localeCompare(b.name);
    });
  }, [modelCatalog, modelQuery, settingsDraft]);

  const [sidebarWidth, setSidebarWidth] = useState(() => readStoredNumber(SIDEBAR_KEY, 268, 224, 420));
  const [chatWidth, setChatWidth] = useState(() => readStoredNumber(CHAT_KEY, 396, 320, 580));

  const resizeSidebar = useCallback((value: number) => {
    const next = Math.min(420, Math.max(224, Math.round(value)));
    setSidebarWidth(next);
    writeStoredNumber(SIDEBAR_KEY, next);
  }, []);

  const resizeChat = useCallback((value: number) => {
    const next = Math.min(580, Math.max(320, Math.round(value)));
    setChatWidth(next);
    writeStoredNumber(CHAT_KEY, next);
  }, []);

  useEffect(() => {
    if (!workspaceId || pendingViewRestoreRef.current?.workspaceId === workspaceId) return;
    persistWorkspaceView({ noteId, conversationId, mobilePanel, editorMode, tagTab });
  }, [conversationId, editorMode, mobilePanel, noteId, persistWorkspaceView, tagTab, workspaceId]);

  return {
    loading, accessBlocked, bootstrap, theme, toggleTheme, online, conflictMessage,
    workspaceId, switchWorkspace, selectedWorkspace, workspaceViewState, persistWorkspaceView, stageWorkspaceView, flushWorkspaceViewState,
    notes, visibleNotes, noteId, selectNote, createNote, selectedNote,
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
    savedBody, version, saveState, saveError, dirty, saveNote, saveAndView, reloadRemoteNote, addNoteTag,
    indexStatusRefreshing, refreshNoteIndexStatus,
    wikiImpact, checkWikiImpact,
    saveDraftAsCopy, renameOrMoveNote, deleteNote, currentBacklinks,
    editorMode, setEditorMode, mobilePanel, setMobilePanel, query, setQuery,
    conversations, workspaceConversations, conversationId, setConversationId,
    selectedConversation, newConversation, selectConversation, renameConversation, editConversationSubtitle, deleteConversation, updateConversation,
    rollbackMessage, editMessage, selectAnswerVariant,
    messages, messagesReadyConversationId, chatInput, setChatInput, chatLoading, chatRequestOwner, chatError, setChatError,
    selectedSources, setSelectedSources, sendMessage, stopChat, messagesEnd, messagesViewport, chatNearBottom, jumpToChatBottom,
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
