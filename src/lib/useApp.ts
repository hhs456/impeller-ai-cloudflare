import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, downloadFile, isAccessFailure, redirectToAccess } from "./api";
import { createFrameBatcher, loadAndSelectVariant, mergeEmbeddingStatuses, mergeInterruptedAssistant, mergeOlderMessages, mergeToolEvent, noteConversationPayload, noteProposalPayload } from "./chat-state";
import { applyTheme, readStoredNumber, readTheme, writeStoredNumber } from "./theme";
import type { Theme } from "./theme";
import { decodeWikiTarget, filterNotes, parseSourceIds, titleFromPath } from "./utils";
import { buildNoteIndex, noteTagKey, parseNoteMarkdown } from "../../shared/note-markdown";
import type {
  AiCallUsage, AgentActionApproval, AgentImportHandoff, Bootstrap, BrowserDownloadAction, ChatTimelineEntry, Conversation, ConversationPage, EditorMode, ImportItem, ManualMoveKind, ManualMovePreview, ManualMoveState, Message, MessageVariant, MobilePanel, ModelInfo,
  Note, Preferences, Provider, SaveState, SearchHit, SettingsPayload, Source, ToolConsent, ToolEvent
} from "./types";
import { useToast } from "../ui/toast";
import type { useDialogs } from "./useDialogs";

export type SettingsTab = "providers" | "models" | "generation";

type DialogActions = Pick<ReturnType<typeof useDialogs>, "prompt" | "confirm" | "choose">;
type Backlink = Pick<Note, "id" | "path" | "title">;

const SIDEBAR_KEY = "impeller.sidebarWidth";
const CHAT_KEY = "impeller.chatWidth";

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

export function useApp(dialogs: DialogActions) {
  const toast = useToast();
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [loading, setLoading] = useState(true);
  const [accessBlocked, setAccessBlocked] = useState(false);
  const [conflictMessage, setConflictMessage] = useState("");

  const [workspaceId, setWorkspaceId] = useState("");
  const [notes, setNotes] = useState<Note[]>([]);
  const [noteId, setNoteId] = useState("");
  const [draft, setDraft] = useState("");
  const [savedBody, setSavedBody] = useState("");
  const [version, setVersion] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [editorMode, setEditorMode] = useState<EditorMode>("edit");
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>("edit");
  const [query, setQuery] = useState("");

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationId, setConversationId] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversationUsage, setConversationUsage] = useState<AiCallUsage[]>([]);
  const [conversationPage, setConversationPage] = useState<ConversationPage>({ hasOlder: false, olderCursor: null });
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [switchingVariant, setSwitchingVariant] = useState<string | null>(null);
  const [reasoningState, setReasoningState] = useState<Record<string, { status: "loading" | "loaded" | "error"; text?: string; error?: string }>>({});
  const [chatInput, setChatInput] = useState("");
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState("");
  const [selectedSources, setSelectedSources] = useState<string[]>([]);
  const [preNotesEnabled, setPreNotesEnabled] = useState(true);
  const [preWebEnabled, setPreWebEnabled] = useState(false);

  const [importPreview, setImportPreview] = useState<ImportItem[] | null>(null);
  const [importName, setImportName] = useState("");
  const [importSkipped, setImportSkipped] = useState(0);
  const [importBusy, setImportBusy] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [agentImportHandoff, setAgentImportHandoff] = useState<AgentImportHandoff | null>(null);
  const [manualMove, setManualMove] = useState<ManualMoveState | null>(null);

  const [backlinkResult, setBacklinkResult] = useState<{ key: string; backlinks?: Backlink[]; error?: string } | null>(null);
  const [renameIssue, setRenameIssue] = useState<{ id: string; error: ApiError } | null>(null);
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

  const saveTimer = useRef<number | undefined>(undefined);
  const saveInFlight = useRef<Promise<boolean> | null>(null);
  const draftRef = useRef(draft);
  const savedBodyRef = useRef(savedBody);
  const versionRef = useRef(version);
  const selectedNoteRef = useRef<Note | undefined>(undefined);
  const proposalWebEnabledRef = useRef(false);
  const proposalWebNoteIdRef = useRef("");
  const noteIdRef = useRef(noteId);
  const conversationIdRef = useRef(conversationId);
  const workspaceIdRef = useRef(workspaceId);
  const activeChatRequest = useRef<string | null>(null);
  const activeChatConversationId = useRef<string | null>(null);
  const chatAbort = useRef<AbortController | null>(null);
  const preferredMoveConversationId = useRef<string | null>(null);
  const manualMoveRequest = useRef(0);
  const messagesEnd = useRef<HTMLDivElement>(null);
  const messagesViewport = useRef<HTMLDivElement>(null);
  const suppressAutoScroll = useRef(false);
  const pendingPreviousAnswers = useRef(new Map<string, Message>());

  const selectedWorkspace = bootstrap?.workspaces.find((workspace) => workspace.id === workspaceId);
  const selectedNote = notes.find((note) => note.id === noteId);
  const selectedConversation = conversations.find((conversation) => conversation.id === conversationId);
  const dirty = Boolean(selectedNote && draft !== savedBody);
  const openrouterReady = Boolean(bootstrap?.settings.credentials.openrouter.configured);
  const hasPendingEmbeddings = notes.some((note) => note.embedding_status === "pending");

  const setProposalWebEnabled = useCallback((enabled: boolean) => {
    proposalWebEnabledRef.current = enabled;
    setProposalWebEnabledState(enabled);
  }, []);

  useEffect(() => { draftRef.current = draft; savedBodyRef.current = savedBody; versionRef.current = version; selectedNoteRef.current = selectedNote; },
    [draft, savedBody, version, selectedNote]);
  useEffect(() => { noteIdRef.current = noteId; conversationIdRef.current = conversationId; workspaceIdRef.current = workspaceId; }, [noteId, conversationId, workspaceId]);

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
    setBootstrap(data);
    setSettingsDraft((current) => (settingsOpen ? current ?? data.settings.preferences : data.settings.preferences));
    setConversations(data.conversations);
    setWorkspaceId((current) => (data.workspaces.some((workspace) => workspace.id === current) ? current : data.workspaces[0]?.id ?? ""));
    return data;
  }, [settingsOpen]);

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
      .then((data) => { if (data.settings.credentials.openrouter.configured) void refreshModelCatalog(); })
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
    if (!workspaceId) { setNotes([]); setNoteId(""); return; }
    const requestedWorkspaceId = workspaceId;
    let active = true;
    void api<{ notes: Note[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/notes`)
      .then(({ notes: next }) => {
        if (!active || workspaceIdRef.current !== requestedWorkspaceId) return;
        setNotes(next);
        const current = next.find((note) => note.id === noteId);
        if (current) {
          setDraft(current.body); setSavedBody(current.body); setVersion(current.version);
        } else if (next[0]) {
          setNoteId(next[0].id); setDraft(next[0].body); setSavedBody(next[0].body); setVersion(next[0].version); setSaveState("saved");
        } else {
          setNoteId(""); setDraft(""); setSavedBody(""); setVersion(0);
        }
      })
      .catch((cause: unknown) => { if (active && workspaceIdRef.current === requestedWorkspaceId) void fail(cause, "載入筆記失敗"); });
    return () => { active = false; };
  }, [workspaceId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!workspaceId || !hasPendingEmbeddings) return;
    const targetWorkspaceId = workspaceId;
    let active = true;
    let timer = 0;
    const poll = async () => {
      try {
        const result = await api<{ notes: Array<{ id: string; version: number; embedding_status: string }> }>(
          `/api/workspaces/${encodeURIComponent(targetWorkspaceId)}/notes/index-status`);
        if (!active || workspaceIdRef.current !== targetWorkspaceId) return;
        setNotes((current) => mergeEmbeddingStatuses(current, result.notes));
      } catch { /* Keep polling while the workspace still reports pending notes. */ }
      if (active) timer = window.setTimeout(() => void poll(), 2500);
    };
    timer = window.setTimeout(() => void poll(), 1200);
    return () => { active = false; window.clearTimeout(timer); };
  }, [workspaceId, hasPendingEmbeddings]);

  useEffect(() => {
    if (!selectedNote) return;
    const currentNoteId = selectedNote.id;
    let active = true;
    const stillTargetingNote = () => {
      if (!active || noteIdRef.current !== currentNoteId || activeChatRequest.current) return false;
      if (preferredMoveConversationId.current && conversationIdRef.current === preferredMoveConversationId.current) {
        preferredMoveConversationId.current = null;
        return false;
      }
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
    setLoadingOlder(false);
    if (!conversationId) {
      setMessages([]); setConversationUsage([]); setConversationPage({ hasOlder: false, olderCursor: null });
      setReasoningState({}); return;
    }
    const currentConversationId = conversationId;
    let active = true;
    void api<{ conversation: Conversation; messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(`/api/conversations/${conversationId}`)
      .then(({ conversation, messages: result, usage, page }) => {
        if (!active || conversationIdRef.current !== currentConversationId) return;
        if (activeChatRequest.current && activeChatConversationId.current === currentConversationId) return;
        const calls = (usage ?? []) as AiCallUsage[];
        setMessages(attachMessageUsage(result, calls));
        setConversationUsage(calls);
        setConversationPage(page ?? { hasOlder: false, olderCursor: null });
        setReasoningState({});
        setSelectedSources(parseSourceIds(conversation.source_workspace_ids));
      })
      .catch((cause: unknown) => { if (active && conversationIdRef.current === currentConversationId) setChatError(cause instanceof Error ? cause.message : "載入對話失敗"); });
    return () => { active = false; };
  }, [conversationId]);

  useEffect(() => {
    if (suppressAutoScroll.current) { suppressAutoScroll.current = false; return; }
    messagesEnd.current?.scrollIntoView({ behavior: chatLoading ? "auto" : "smooth", block: "end" });
  }, [messages, chatLoading]);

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

  const saveNote = useCallback(async (): Promise<boolean> => {
    if (saveInFlight.current) {
      const completed = await saveInFlight.current;
      if (!completed) return false;
      if (draftRef.current === savedBodyRef.current) return true;
      return saveNote();
    }
    const note = selectedNoteRef.current;
    const body = draftRef.current;
    const currentVersion = versionRef.current;
    if (!note || body === savedBodyRef.current) return true;
    setSaveState("saving");
    const operation = (async () => {
      try {
        const result = await api<{ note: Note }>(`/api/notes/${note.id}`, {
          method: "PUT", body: JSON.stringify({ body, version: currentVersion })
        });
        versionRef.current = result.note.version;
        savedBodyRef.current = body;
        setVersion(result.note.version);
        setSavedBody(body);
        setNotes((current) => current.map((item) => (item.id === result.note.id ? result.note : item)));
        setSaveState("saved");
        setConflictMessage("");
        return true;
      } catch (cause) {
        const error = cause instanceof ApiError ? cause : new ApiError(cause instanceof Error ? cause.message : "儲存失敗");
        if (error.status === 409) {
          if (error.current) {
            const remote = error.current;
            setNotes((current) => current.map((item) => (item.id === remote.id ? remote : item)));
          }
          setSaveState("conflict");
          setConflictMessage(error.message);
          return false;
        }
        setSaveState("error");
        toast({ tone: "error", title: "儲存筆記失敗", detail: error.message });
        return false;
      }
    })();
    saveInFlight.current = operation;
    const saved = await operation;
    saveInFlight.current = null;
    if (!saved) return false;
    if (draftRef.current !== savedBodyRef.current) return saveNote();
    return true;
  }, [draft, savedBody, selectedNote, toast, version]);

  const abortActiveChat = useCallback(() => {
    if (!activeChatRequest.current) return;
    activeChatRequest.current = null;
    activeChatConversationId.current = null;
    chatAbort.current?.abort();
    chatAbort.current = null;
    setChatLoading(false);
  }, []);

  useEffect(() => {
    if (!selectedNote || draft === savedBody || saveState === "conflict") return;
    setSaveState("saving");
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => { void saveNote(); }, 750);
    return () => window.clearTimeout(saveTimer.current);
  }, [draft, noteId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => { if (dirty) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);

  const selectNote = useCallback(async (note: Note) => {
    abortActiveChat();
    if (note.id === noteId) {
      const noteConversation = conversations.find((conversation) => conversation.note_id === note.id);
      if (selectedConversation?.note_id !== note.id) setConversationId(noteConversation?.id ?? "");
      setMobilePanel("edit");
      return;
    }
    if (dirty && !(await saveNote())) return;
    setNoteId(note.id); setDraft(note.body); setSavedBody(note.body); setVersion(note.version);
    setSaveState("saved"); setConflictMessage("");
    const noteConversation = conversations.find((conversation) => conversation.note_id === note.id);
    setConversationId(noteConversation?.id ?? "");
    setMobilePanel("edit");
  }, [abortActiveChat, conversations, dirty, noteId, saveNote, selectedConversation]);

  const switchWorkspace = useCallback(async (next: string) => {
    if (next === workspaceId) return;
    abortActiveChat();
    if (dirty && !(await saveNote())) return;
    setWorkspaceId(next);
    setConversationId("");
    setQuery("");
  }, [abortActiveChat, dirty, saveNote, workspaceId]);

  const createWorkspaceWithName = useCallback(async (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return false;
    abortActiveChat();
    if (dirty && !(await saveNote())) return false;
    try {
      const result = await api<{ workspace: { id: string } }>("/api/workspaces", { method: "POST", body: JSON.stringify({ name: trimmed }) });
      await loadBootstrap();
      setWorkspaceId(result.workspace.id);
      toast({ tone: "success", title: "工作區已建立", detail: trimmed });
      return true;
    } catch (cause) {
      void fail(cause, "建立工作區失敗");
      return false;
    }
  }, [abortActiveChat, dirty, fail, loadBootstrap, saveNote, toast]);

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
    if (!selectedWorkspace) return;
    const ok = await dialogs.confirm({
      title: `刪除工作區「${selectedWorkspace.name}」`,
      description: `這會一併移除 ${selectedWorkspace.note_count ?? notes.length} 個筆記與相關對話，且無法復原。建議先匯出備份。`,
      confirmLabel: "刪除工作區", tone: "danger"
    });
    if (!ok) return;
    abortActiveChat();
    try {
      await api<{ ok: true }>(`/api/workspaces/${encodeURIComponent(selectedWorkspace.id)}`, { method: "DELETE" });
      setWorkspaceId("");
      await loadBootstrap();
      toast({ tone: "success", title: "工作區已刪除" });
    } catch (cause) { void fail(cause, "刪除工作區失敗"); }
  }, [abortActiveChat, dialogs, fail, loadBootstrap, notes.length, selectedWorkspace, toast]);

  const createNote = useCallback(async () => {
    if (!workspaceId) return;
    const path = await dialogs.prompt({
      title: "建立筆記", label: "筆記路徑", initialValue: "新筆記.md",
      placeholder: "專案/想法.md", hint: "使用 / 建立資料夾，路徑需以 .md 結尾。", maxLength: 300
    });
    if (!path) return;
    abortActiveChat();
    if (dirty && !(await saveNote())) return;
    const title = titleFromPath(path);
    try {
      const result = await api<{ note: Note }>("/api/notes", {
        method: "POST", body: JSON.stringify({ workspaceId, path, body: `# ${title}\n\n` })
      });
      setNotes((current) => [...current, result.note].sort((a, b) => a.path.localeCompare(b.path)));
      setNoteId(result.note.id); setDraft(result.note.body); setSavedBody(result.note.body);
      setVersion(result.note.version); setSaveState("saved"); setConflictMessage("");
      setMobilePanel("edit");
      toast({ tone: "success", title: "筆記已建立", detail: result.note.path });
    } catch (cause) { void fail(cause, "建立筆記失敗"); }
  }, [abortActiveChat, dialogs, dirty, fail, saveNote, toast, workspaceId]);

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
  }, [dialogs, noteId, toast]);

  const renameOrMoveNote = useCallback(async () => {
    if (!selectedNote) return;
    setRenameIssue(null);
    const path = await dialogs.prompt({
      title: "重新命名或移動筆記", label: "新路徑", initialValue: selectedNote.path,
      hint: "保留 .md 副檔名；使用 / 可移動到其他資料夾。", maxLength: 300
    });
    if (!path || path === selectedNote.path || noteIdRef.current !== selectedNote.id) return;
    if (saveInFlight.current && !(await saveInFlight.current)) return;
    if (noteIdRef.current !== selectedNote.id) return;
    const body = draftRef.current;
    try {
      const result = await api<{ note: Note }>(`/api/notes/${selectedNote.id}`, {
        method: "PUT", body: JSON.stringify({ path, body, version: versionRef.current })
      });
      setNotes((current) => current.map((note) => (note.id === result.note.id ? result.note : note)).sort((a, b) => a.path.localeCompare(b.path)));
      if (noteIdRef.current === selectedNote.id) {
        if (draftRef.current === body) setDraft(result.note.body);
        savedBodyRef.current = result.note.body; versionRef.current = result.note.version;
        setSavedBody(result.note.body); setVersion(result.note.version);
        setSaveState("saved"); setConflictMessage("");
      }
      toast({ tone: "success", title: "筆記已移動", detail: result.note.path });
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409 && cause.affectedLinks?.length) {
        setRenameIssue({ id: selectedNote.id, error: cause });
      } else if (cause instanceof ApiError && cause.status === 409 && cause.message.includes("版本已變更") && noteIdRef.current === selectedNote.id) {
        if (cause.current) setNotes((current) => current.map((note) => note.id === cause.current?.id ? cause.current : note));
        setSaveState("conflict"); setConflictMessage(cause.message);
      } else void fail(cause, "移動筆記失敗");
    }
  }, [dialogs, fail, selectedNote, toast]);

  const saveDraftAsCopy = useCallback(async () => {
    if (!selectedNote || !workspaceId) return;
    const path = await dialogs.prompt({
      title: "另存草稿副本", label: "副本路徑",
      initialValue: selectedNote.path.replace(/\.md$/i, "-draft.md"), maxLength: 300
    });
    if (!path) return;
    try {
      const result = await api<{ note: Note }>("/api/notes", { method: "POST", body: JSON.stringify({ workspaceId, path, body: draft }) });
      setNotes((current) => [...current, result.note].sort((a, b) => a.path.localeCompare(b.path)));
      setNoteId(result.note.id); setDraft(result.note.body); setSavedBody(result.note.body);
      setVersion(result.note.version); setSaveState("saved"); setConflictMessage("");
      toast({ tone: "success", title: "草稿已另存副本", detail: result.note.path });
    } catch (cause) { void fail(cause, "另存副本失敗"); }
  }, [dialogs, draft, fail, selectedNote, toast, workspaceId]);

  const reloadRemoteNote = useCallback(() => {
    const remote = notes.find((note) => note.id === noteId);
    if (!remote) return;
    setDraft(remote.body); setSavedBody(remote.body); setVersion(remote.version);
    setSaveState("saved"); setConflictMessage("");
  }, [noteId, notes]);

  const deleteNote = useCallback(async () => {
    if (!selectedNote) return;
    const ok = await dialogs.confirm({
      title: `刪除「${selectedNote.title}」`,
      description: `路徑 ${selectedNote.path} 將一併從索引移除，此操作無法復原。`,
      confirmLabel: "刪除筆記", tone: "danger"
    });
    if (!ok) return;
    abortActiveChat();
    if (dirty && !(await saveNote())) return;
    try {
      await api<{ ok: true }>(`/api/notes/${selectedNote.id}`, { method: "DELETE" });
      const remaining = notes.filter((note) => note.id !== selectedNote.id);
      setNotes(remaining);
      if (remaining[0]) {
        const next = remaining[0]!;
        setNoteId(next.id); setDraft(next.body); setSavedBody(next.body); setVersion(next.version);
      } else {
        setNoteId(""); setDraft(""); setSavedBody(""); setVersion(0);
      }
      toast({ tone: "success", title: "筆記已刪除" });
    } catch (cause) { void fail(cause, "刪除筆記失敗"); }
  }, [abortActiveChat, dialogs, dirty, fail, notes, saveNote, selectedNote, toast]);

  const newConversation = useCallback(async () => {
    if (!workspaceId) return;
    abortActiveChat();
    try {
      const result = await api<{ conversation: Conversation }>("/api/conversations", { method: "POST", body: JSON.stringify({ workspaceId }) });
      setConversations((current) => [result.conversation, ...current]);
      setConversationId(result.conversation.id);
      setChatError("");
      setSelectedSources(parseSourceIds(result.conversation.source_workspace_ids));
    } catch (cause) { void fail(cause, "建立對話失敗"); }
  }, [abortActiveChat, fail, toast, workspaceId]);

  const selectConversation = useCallback(async (next: string) => {
    const target = conversations.find((item) => item.id === next);
    if (target?.note_id) {
      const note = notes.find((item) => item.id === target.note_id);
      if (note) { await selectNote(note); return; }
    }
    abortActiveChat();
    setConversationId(next);
  }, [abortActiveChat, conversations, notes, selectNote]);

  const closeManualMove = useCallback(() => {
    manualMoveRequest.current++;
    setManualMove(null);
  }, []);

  const openManualMove = useCallback(async (kind: ManualMoveKind, itemId: string) => {
    if (!selectedWorkspace) return;
    if (saveState === "conflict") {
      toast({ tone: "error", title: "筆記版本衝突", detail: "請先解決目前草稿衝突，再移動工作區資料。" });
      return;
    }
    if (dirty || saveState === "saving") {
      window.clearTimeout(saveTimer.current);
      if (!(await saveNote())) return;
    }
    manualMoveRequest.current++;
    setManualMove({ kind, itemId, sourceWorkspaceId: selectedWorkspace.id, targetWorkspaceId: "",
      preview: null, loading: false, busy: false, error: "" });
  }, [dirty, saveNote, saveState, selectedWorkspace, toast]);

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
    if (saveState === "conflict") {
      setManualMove((state) => state ? { ...state, error: "筆記版本衝突，請先解決衝突並重新預覽。" } : state);
      return;
    }
    if (dirty || saveState === "saving") {
      window.clearTimeout(saveTimer.current);
      if (!(await saveNote())) return;
      await previewManualMove(current.targetWorkspaceId);
      setManualMove((state) => state ? { ...state, error: "草稿已儲存，請檢閱更新後的影響再確認移動。" } : state);
      return;
    }

    const requestId = ++manualMoveRequest.current;
    setManualMove((state) => state ? { ...state, busy: true, error: "" } : state);
    try {
      const result = await api<{ note: Note | null; conversation: Conversation | null }>("/api/workspace-moves", {
        method: "POST", body: JSON.stringify({ kind: current.kind, itemId: current.itemId,
          sourceWorkspaceId: current.sourceWorkspaceId, targetWorkspaceId: current.targetWorkspaceId,
          expectedVersion: current.preview.snapshot.version, snapshot: current.preview.snapshot })
      });
      if (result.conversation) {
        setConversations((items) => items.map((item) => item.id === result.conversation!.id ? result.conversation! : item));
      }
      if (result.note) {
        const remaining = notes.filter((item) => item.id !== result.note!.id);
        setNotes(remaining);
        setBootstrap((data) => data ? { ...data, workspaces: data.workspaces.map((workspace) => workspace.id === current.sourceWorkspaceId
          ? { ...workspace, note_count: Math.max(0, (workspace.note_count ?? 1) - 1) }
          : workspace.id === current.targetWorkspaceId ? { ...workspace, note_count: (workspace.note_count ?? 0) + 1 } : workspace) } : data);
      }
      if (result.conversation) preferredMoveConversationId.current = result.conversation.id;
      try { await loadBootstrap(); }
      catch { toast({ tone: "warning", title: "資料已移動", detail: "工作區清單同步失敗，已保留本機移動結果。" }); }
      setWorkspaceId(current.targetWorkspaceId);
      setConversationId(result.conversation?.id ?? "");
      setManualMove(null);
      const itemName = result.note?.path ?? result.conversation?.title ?? current.itemId;
      toast({ tone: "success", title: "已移至其他工作區", detail: `${itemName} → ${current.preview.targetWorkspace.name}` });
    } catch (cause) {
      if (manualMoveRequest.current === requestId) setManualMove((state) => state ? {
        ...state, busy: false, preview: cause instanceof ApiError && cause.status === 409 ? null : state.preview,
        error: cause instanceof Error ? cause.message : "移動失敗，請重新預覽。"
      } : state);
    }
  }, [dirty, loadBootstrap, manualMove, notes, previewManualMove, saveNote, saveState, toast]);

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
    abortActiveChat();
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
    if (!content || chatLoading || activeChatRequest.current) return;
    const isApprovalResume = Boolean(options?.approval || options?.actionApproval);
    const hasPendingApproval = messages.some((message) => message.pending_consent || message.pending_action_approval);
    const handoffForRequest = hasPendingApproval && !isApprovalResume ? null : agentImportHandoff;
    if (hasPendingApproval && !isApprovalResume) setAgentImportHandoff(null);
    let targetConversation = options?.approval || options?.actionApproval
      ? conversations.find((conversation) => conversation.id === (options.approval?.conversationId ?? options.actionApproval?.conversationId)) ?? null
      : selectedConversation;
    if (!targetConversation && selectedNote) {
      if (dirty) {
        window.clearTimeout(saveTimer.current);
        if (!(await saveNote())) return;
      }
      try {
        const result = await api<{ conversation: Conversation }>('/api/conversations', {
          method: 'POST', body: JSON.stringify(noteConversationPayload(workspaceId, selectedNote.id, preNotesEnabled, preWebEnabled))
        });
        targetConversation = result.conversation;
        setConversations((current) => current.some((item) => item.id === result.conversation.id)
          ? current : [result.conversation, ...current]);
      } catch (cause) {
        void fail(cause, '建立筆記對話失敗');
        return;
      }
    }
    if (!targetConversation) return;
    if (handoffForRequest && targetConversation.workspace_id !== handoffForRequest.workspaceId) {
      setChatError("Agent 匯入 ZIP 綁定於其他工作區；請切換到該工作區的對話後重新傳送。");
      return;
    }
    if (targetConversation.note_id && dirty) {
      window.clearTimeout(saveTimer.current);
      if (!(await saveNote())) return;
    }
    setChatInput(""); setChatLoading(true); setChatError("");
    chatAbort.current = new AbortController();
    const requestId = options?.approval?.requestId ?? options?.actionApproval?.requestId ?? handoffForRequest?.requestId ?? crypto.randomUUID();
    if (!requestId) { setChatLoading(false); return; }
    const optimisticAssistantId = `pending-${requestId}-assistant`;
    let streamBatch: ReturnType<typeof createFrameBatcher> | null = null;
    let streamedAnswer = "";
    let streamedReasoning = "";
    let streamedTools = messages.find((message) => message.id === optimisticAssistantId)?.tools ?? [];
    let streamedTimeline = messages.find((message) => message.id === optimisticAssistantId)?.timeline ?? [];
    activeChatRequest.current = requestId;
    activeChatConversationId.current = targetConversation.id;
    const approvalMessageId = options?.approval?.targetMessageId ?? options?.actionApproval?.targetMessageId;
    const replyToMessageId = options?.replyToMessageId ?? (approvalMessageId !== requestId ? approvalMessageId : undefined);
    const anchor = replyToMessageId ?? requestId;
    if (!isApprovalResume) setMessages((current) => current.map((message) => message.pending_consent || message.pending_action_approval
      ? { ...message, pending_consent: undefined, pending_action_approval: undefined, activity: "確認因新訊息已撤銷" }
      : message));
    const nowIso = new Date().toISOString();
    if (isApprovalResume) {
      setMessages((current) => current.map((message) => message.id === optimisticAssistantId
        ? { ...message, content: "", reasoning: undefined, activity: "正在恢復請求", pending_consent: undefined, pending_action_approval: undefined }
        : message));
    } else if (options?.replyToMessageId) {
      const previous = messages.find((message) => isVariantCarrier(message, anchor));
      if (previous) pendingPreviousAnswers.current.set(optimisticAssistantId, previous);
      const priorVariants = previous ? normalizeVariants(previous) : [];
      setMessages((current) => {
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
    } else {
      setMessages((current) => [...current,
        { id: requestId, role: "user", content, created_at: nowIso },
        { id: optimisticAssistantId, role: "assistant", content: "", activity: "正在準備請求", reply_to_message_id: anchor, created_at: nowIso }]);
    }

    try {
      const isMobileLayout = window.matchMedia("(max-width: 940px)").matches;
      const uiContext = {
        platform: /Android/i.test(navigator.userAgent) ? "android" : "other",
        layout: isMobileLayout ? "mobile" : "desktop",
        page: settingsOpen ? "settings" : workspaceId ? "workspace" : "welcome",
        ...(isMobileLayout ? { panel: mobilePanel } : {}),
        ...(settingsOpen ? { settingsTab } : {}),
        ...(selectedWorkspace ? { workspaceName: selectedWorkspace.name } : {}),
        ...(selectedNote ? { noteTitle: selectedNote.title, hasUnsavedChanges: dirty } : {}),
        ...(targetConversation ? {
          conversationTitle: targetConversation.title,
          anchoredNote: Boolean(targetConversation.note_id),
          notesEnabled: Boolean(targetConversation.notes_enabled),
          webEnabled: Boolean(targetConversation.web_enabled)
        } : {})
      };
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: targetConversation.id, content, requestId,
          uiContext,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(options?.approval ? { approvalToken: options.approval.token, approvalDecision: options.approval.decision } : {}),
          ...(options?.actionApproval ? { actionApprovalToken: options.actionApproval.token,
            actionApprovalDecision: options.actionApproval.decision } : {}),
          ...((options?.approval?.agentFileHandoffId ?? handoffForRequest?.id)
            ? { agentFileHandoffId: options?.approval?.agentFileHandoffId ?? handoffForRequest!.id } : {}) }),
        signal: chatAbort.current.signal
      });
      if (!response.ok || !response.body) {
        const payload = await response.json().catch(() => ({})) as { error?: string };
        throw new ApiError(payload.error ?? "AI 回覆失敗", response.status);
      }
      if (!response.headers.get("content-type")?.includes("text/event-stream")) {
        throw new ApiError("Access 工作階段可能已過期，請重新驗證。");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let answer = "";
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
      const reasoningChunks: string[] = [];
      const pendingAssistant = isApprovalResume ? messages.find((message) => message.id === optimisticAssistantId) : undefined;
      let toolsBuf: ToolEvent[] = pendingAssistant?.tools ? [...pendingAssistant.tools] : [];
      let timelineBuf: ChatTimelineEntry[] = pendingAssistant?.timeline ? [...pendingAssistant.timeline] : [];
      streamedTools = toolsBuf;
      streamedTimeline = timelineBuf;
      let streamError = "";
      let eventName = "message";
      let renderDirty = false;
      streamBatch = createFrameBatcher(() => {
        if (!renderDirty) return;
        renderDirty = false;
        const reasoning = reasoningChunks.join("").slice(-20000);
        setMessages((current) => current.map((message) => message.id === optimisticAssistantId
          ? { ...message, content: answer, sources, context_summary: contextSummary, activity,
            reasoning: reasoning || undefined, tools: toolsBuf.length ? [...toolsBuf] : undefined,
            timeline: timelineBuf.length ? [...timelineBuf] : undefined }
          : message));
      });
      const scheduleFlush = () => { renderDirty = true; streamBatch?.schedule(); };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n");
        buffer = parts.pop() ?? "";
        for (const line of parts) {
          if (line.startsWith("event: ")) eventName = line.slice(7).trim();
          if (!line.startsWith("data: ")) continue;
          if (eventName === "sources") {
            try {
              const nextSources = JSON.parse(line.slice(6)) as Source[];
              if (JSON.stringify(nextSources) !== JSON.stringify(sources)) { sources = nextSources; scheduleFlush(); }
            } catch { /* Ignore malformed source metadata. */ }
            eventName = "message";
            continue;
          }
          if (eventName === "usage") {
            try {
              const usage = JSON.parse(line.slice(6)) as AiCallUsage;
              callUsage.push(usage);
            } catch { /* Ignore malformed usage metadata. */ }
            eventName = "message";
            continue;
          }
          if (eventName === "proposal") {
            try { proposalData = JSON.parse(line.slice(6)) as typeof proposalData; } catch { proposalData = null; }
            eventName = "message";
            continue;
          }
          if (eventName === "context") {
            try {
              const nextContext = JSON.parse(line.slice(6)) as Message['context_summary'];
              if (JSON.stringify(nextContext) !== JSON.stringify(contextSummary)) { contextSummary = nextContext; scheduleFlush(); }
            } catch { /* Ignore malformed context metadata. */ }
            eventName = "message";
            continue;
          }
          if (eventName === "activity") {
            try {
              const payload = JSON.parse(line.slice(6)) as { status?: string };
              if (typeof payload.status === "string" && activity !== payload.status.slice(0, 100)) {
                activity = payload.status.slice(0, 100);
                scheduleFlush();
              }
            } catch { /* Ignore malformed activity metadata. */ }
            eventName = "message";
            continue;
          }
          if (eventName === "reasoning") {
            try {
              const payload = JSON.parse(line.slice(6)) as { text?: string };
              const text = payload.text ?? "";
              if (text) {
                reasoningChunks.push(text);
                streamedReasoning = reasoningChunks.join("").slice(-20000);
                scheduleFlush();
              }
            } catch { /* Ignore malformed reasoning metadata. */ }
            eventName = "message";
            continue;
          }
          if (eventName === "timeline") {
            try {
              const payload = JSON.parse(line.slice(6)) as ChatTimelineEntry[] | { entries?: ChatTimelineEntry[]; tools?: ToolEvent[] };
              const entries = Array.isArray(payload) ? payload : payload.entries;
              let changed = false;
              if (Array.isArray(entries) && JSON.stringify(entries) !== JSON.stringify(timelineBuf)) {
                timelineBuf = entries;
                streamedTimeline = entries;
                changed = true;
              }
              if (!Array.isArray(payload) && Array.isArray(payload.tools) && JSON.stringify(payload.tools) !== JSON.stringify(toolsBuf)) {
                toolsBuf = payload.tools;
                streamedTools = toolsBuf;
                changed = true;
              }
              if (changed) scheduleFlush();
            } catch { /* Ignore malformed timeline metadata. */ }
            eventName = "message";
            continue;
          }
          if (eventName === "tool") {
            try {
              const payload = JSON.parse(line.slice(6)) as ToolEvent;
              const next = mergeToolEvent(toolsBuf, payload);
              if (next !== toolsBuf) { toolsBuf = next; streamedTools = next; scheduleFlush(); }
            } catch { /* Ignore malformed tool metadata. */ }
            eventName = "message";
            continue;
          }
          if (eventName === "consent") {
            try {
              pendingConsent = JSON.parse(line.slice(6)) as Omit<ToolConsent, "requestId" | "targetMessageId" | "conversationId">;
            } catch { pendingConsent = null; }
            eventName = "message";
            continue;
          }
          if (eventName === "action_approval") {
            try { pendingActionApproval = JSON.parse(line.slice(6)) as AgentActionApproval; }
            catch { pendingActionApproval = null; }
            eventName = "message";
            continue;
          }
          if (eventName === "state_changed") {
            stateChanged = true;
            try {
              const update = JSON.parse(line.slice(6)) as { conversationId?: string | null };
              stateChangedConversationId = update.conversationId ?? null;
            } catch { stateChangedConversationId = null; }
            eventName = "message";
            continue;
          }
          if (eventName === "download") {
            try { pendingDownloadAction = JSON.parse(line.slice(6)) as BrowserDownloadAction; }
            catch { pendingDownloadAction = null; }
            eventName = "message";
            continue;
          }
          if (eventName === "error") {
            try {
              const payload = JSON.parse(line.slice(6)) as { error?: string };
              streamError = payload.error?.slice(0, 300) ?? "AI 回覆串流失敗，請重試。";
            } catch { streamError = "AI 回覆串流失敗，請重試。"; }
            eventName = "message";
            continue;
          }
          if (line === "data: [DONE]") continue;
          try {
            const chunk = JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> };
            const text = chunk.choices?.[0]?.delta?.content ?? "";
            if (text) { answer += text; streamedAnswer = answer; scheduleFlush(); }
          } catch { /* non-JSON provider events */ }
        }
        if (streamError) throw new ApiError(streamError);
      }

      streamBatch.flush();
      if (pendingConsent) {
        if (activeChatRequest.current === requestId
          && (!conversationIdRef.current || conversationIdRef.current === targetConversation.id)) setConversationId(targetConversation.id);
        setMessages((current) => current.map((message) => message.id === optimisticAssistantId
          ? { ...message, content: answer, sources, activity: "等待本輪授權", pending_consent: {
            ...pendingConsent!, requestId, targetMessageId: replyToMessageId ?? requestId, conversationId: targetConversation!.id
          }, tools: toolsBuf.length ? [...toolsBuf] : undefined, timeline: timelineBuf.length ? [...timelineBuf] : undefined,
            has_reasoning: reasoningChunks.length > 0, pending_request_id: requestId }
          : message));
        setConversationUsage((current) => [...new Map([...current, ...callUsage].map((item) => [item.id, item])).values()]);
        return;
      }
      if (pendingActionApproval) {
        if (activeChatRequest.current === requestId
          && (!conversationIdRef.current || conversationIdRef.current === targetConversation.id)) setConversationId(targetConversation.id);
        setMessages((current) => current.map((message) => message.id === optimisticAssistantId
          ? { ...message, content: answer, sources, activity: "等待操作確認", pending_action_approval: pendingActionApproval!,
            tools: toolsBuf.length ? [...toolsBuf] : undefined, timeline: timelineBuf.length ? [...timelineBuf] : undefined,
            has_reasoning: reasoningChunks.length > 0, pending_request_id: requestId }
          : message));
        setConversationUsage((current) => [...new Map([...current, ...callUsage].map((item) => [item.id, item])).values()]);
        return;
      }
      const finalAnswer = answer || (proposalData ? "已建立筆記修改提案。請檢視差異並手動套用。" : "模型沒有產生文字回覆。");
      const finalReasoning = reasoningChunks.join("").slice(-20000);
      const assistantId = callUsage[0]?.message_id ?? `local-answer-${requestId}`;
      if (activeChatRequest.current === requestId
        && (!conversationIdRef.current || conversationIdRef.current === targetConversation.id)) setConversationId(targetConversation.id);
      setMessages((current) => {
        const entry: Message = { id: assistantId, role: "assistant", content: finalAnswer, sources,
          proposal_json: proposalData ? JSON.stringify(proposalData) : null, usage: callUsage, context_summary: contextSummary,
          download_action: pendingDownloadAction ?? undefined,
          activity: "完成", reasoning: finalReasoning || undefined, has_reasoning: Boolean(finalReasoning), tools: toolsBuf.length ? [...toolsBuf] : undefined,
          timeline: timelineBuf.length ? [...timelineBuf] : undefined,
          pending_request_id: undefined,
          reply_to_message_id: anchor, created_at: nowIso };
        const cleaned = current.filter((message) => message.id !== optimisticAssistantId && !isVariantCarrier(message, anchor));
        const idx = cleaned.findIndex((message) => message.id === anchor);
        const insert = (message: Message) => { const copy = [...cleaned]; if (idx >= 0) copy.splice(idx + 1, 0, message); else copy.push(message); return copy; };
        const pendingMsg = current.find((message) => message.id === optimisticAssistantId);
        const priorVariants = pendingMsg?.variants ?? [];
        const variants = [...priorVariants, summarizeVariant(entry)];
        return insert({ ...entry,
          variant_ids: [...priorVariants.map((item) => item.id), assistantId], variant_index: priorVariants.length,
          variants });
      });
      pendingPreviousAnswers.current.delete(optimisticAssistantId);
      setConversationUsage((current) => [...new Map([...current, ...callUsage].map((item) => [item.id, item])).values()]);
      setConversations((current) => current.map((conversation) => (
        conversation.id === targetConversation!.id && (conversation.title === "新對話" || conversation.title === "筆記對話")
          ? { ...conversation, title: content.slice(0, 32) } : conversation
      )));
      if (handoffForRequest?.requestId === requestId) setAgentImportHandoff(null);
      if (stateChanged) {
        const refreshed = await loadBootstrap().catch(() => null);
        const refreshedConversation = refreshed?.conversations.find((item) => item.id === targetConversation!.id);
        const refreshWorkspaceId = refreshedConversation?.workspace_id ?? workspaceId;
        if (refreshWorkspaceId && refreshWorkspaceId === workspaceIdRef.current) {
          const noteSnapshot = await api<{ notes: Note[] }>(`/api/workspaces/${encodeURIComponent(refreshWorkspaceId)}/notes`).catch(() => null);
          if (noteSnapshot && workspaceIdRef.current === refreshWorkspaceId) {
            setNotes(noteSnapshot.notes);
            const refreshNoteId = refreshedConversation?.note_id ?? noteIdRef.current;
            const currentNote = noteSnapshot.notes.find((note) => note.id === refreshNoteId);
            const shouldSelectNote = currentNote && (noteIdRef.current === refreshNoteId
              || (refreshedConversation?.note_id === refreshNoteId && conversationIdRef.current === targetConversation!.id));
            if (currentNote && shouldSelectNote && !dirty) {
              setNoteId(currentNote.id); setDraft(currentNote.body); setSavedBody(currentNote.body); setVersion(currentNote.version);
            }
          }
        }
        if (stateChangedConversationId === targetConversation.id && conversationIdRef.current === targetConversation.id) {
          const refreshedConversationMessages = await api<{ messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(
            `/api/conversations/${encodeURIComponent(targetConversation.id)}`).catch(() => null);
          if (refreshedConversationMessages && conversationIdRef.current === targetConversation.id) {
            setMessages(attachMessageUsage(refreshedConversationMessages.messages, refreshedConversationMessages.usage ?? []));
            setConversationUsage(refreshedConversationMessages.usage ?? []);
            setConversationPage(refreshedConversationMessages.page ?? { hasOlder: false, olderCursor: null });
          }
        }
      }
    } catch (cause) {
      streamBatch?.cancel();
      const isActiveRequest = activeChatRequest.current === requestId;
      if (isActiveRequest && (!conversationIdRef.current || conversationIdRef.current === targetConversation.id)) setConversationId(targetConversation.id);
      const aborted = cause instanceof Error && cause.name === "AbortError";
      const interrupted = isActiveRequest && (streamedTools.length || streamedTimeline.length) ? {
        ...(messages.find((message) => message.id === optimisticAssistantId) ?? {}),
        id: optimisticAssistantId, role: "assistant" as const, content: streamedAnswer,
        activity: aborted ? "回答已停止" : "回答失敗", tools: streamedTools, timeline: streamedTimeline,
        reasoning: streamedReasoning || undefined,
        pending_request_id: undefined,
        reply_to_message_id: anchor, created_at: nowIso,
        pending_consent: undefined, pending_action_approval: undefined
      } satisfies Message : null;
      let reconciled = false;
      if (isActiveRequest && options?.replyToMessageId) {
        try {
          const snapshot = await api<{ messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(`/api/conversations/${targetConversation.id}`);
          if (activeChatRequest.current === requestId && conversationIdRef.current === targetConversation.id) {
            const refreshedMessages = attachMessageUsage(snapshot.messages, snapshot.usage ?? []);
            setMessages(interrupted ? mergeInterruptedAssistant(refreshedMessages, interrupted) : refreshedMessages);
            setConversationUsage(snapshot.usage ?? []);
            setConversationPage(snapshot.page ?? { hasOlder: false, olderCursor: null });
            reconciled = true;
          }
        } catch { /* Keep the optimistic fallback if the refresh also fails. */ }
      }
      if (!reconciled) setMessages((current) => {
        if (interrupted) return mergeInterruptedAssistant(current, interrupted);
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
      if (isActiveRequest && cause instanceof TypeError && navigator.onLine) { redirectToAccess(); return; }
      const message = aborted ? "已停止產生回覆。原始訊息仍保留。" : cause instanceof Error ? cause.message : "AI 回覆失敗";
      if (isActiveRequest) {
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
        setChatLoading(false);
      }
    }
  }, [agentImportHandoff, chatInput, chatLoading, conversations, dirty, fail, messages, mobilePanel, preNotesEnabled, preWebEnabled, saveNote,
    loadBootstrap, selectedConversation, selectedNote, selectedWorkspace, settingsOpen, settingsTab, workspaceId]);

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
    setImportFile(file); setAgentImportHandoff(null);
    setImportBusy(true); setImportName(file.name); setImportPreview(null);
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/import/preview`, {
        method: "POST", headers: { "content-type": "application/zip" }, body: file
      });
      const result = await response.json() as { items?: ImportItem[]; summary?: { files: number; conflicts: number; skippedUnsupported?: number }; error?: string };
      if (!response.ok || !result.items) throw new ApiError(result.error ?? "匯入預覽失敗", response.status);
      setImportPreview(result.items);
      setImportSkipped(result.summary?.skippedUnsupported ?? 0);
    } catch (cause) { void fail(cause, "匯入預覽失敗"); }
    finally { setImportBusy(false); }
  }, [fail, workspaceId]);

  const createAgentImportHandoff = useCallback(async () => {
    if (!workspaceId || !importFile || !importPreview) return;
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
  }, [fail, importFile, importName, importPreview, newConversation, selectedConversation, toast, workspaceId]);

  const clearAgentImportHandoff = useCallback(() => {
    setAgentImportHandoff(null);
    if (chatInput.includes("剛才選取的 ZIP")) setChatInput("");
  }, [chatInput]);

  const runImport = useCallback(async (mode: "replace" | "skip") => {
    if (!workspaceId || !importPreview) return;
    const conflicts = importPreview.filter((item) => item.conflict);
    const decision = Object.fromEntries(conflicts.map((item) => [item.path, mode])) as Record<string, "replace" | "skip">;
    setImportBusy(true);
    try {
      const result = await api<{ imported: number; skipped: number }>(`/api/workspaces/${workspaceId}/import`, {
        method: "POST", body: JSON.stringify({ items: importPreview, conflicts: decision })
      });
      const updated = await api<{ notes: Note[] }>(`/api/workspaces/${workspaceId}/notes`);
      setNotes(updated.notes);
      setImportPreview(null); setImportFile(null);
      toast({ tone: "success", title: "匯入完成", detail: `新增／更新 ${result.imported} 頁，略過 ${result.skipped} 頁。` });
    } catch (cause) { void fail(cause, "匯入失敗"); }
    finally { setImportBusy(false); }
  }, [fail, importPreview, toast, workspaceId]);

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

  const downloadAgentExport = useCallback(async (message: Message) => {
    if (!message.download_action) return;
    try {
      await downloadFile(message.download_action.url, message.download_action.fileName);
      toast({ tone: "success", title: "已要求瀏覽器下載", detail: message.download_action.fileName });
    } catch (cause) { setChatError(cause instanceof Error ? cause.message : "下載失敗"); }
  }, [toast]);

  const refreshWorkspace = useCallback(async () => {
    const requestedWorkspaceId = workspaceId;
    const requestedNoteId = noteId;
    const requestedConversationId = conversationId;
    try {
      const data = await loadBootstrap();
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      if (requestedWorkspaceId) {
        const result = await api<{ notes: Note[] }>(`/api/workspaces/${requestedWorkspaceId}/notes`);
        if (workspaceIdRef.current !== requestedWorkspaceId) return;
        const remote = result.notes.find((note) => note.id === requestedNoteId);
        setNotes(result.notes);
        if (noteIdRef.current === requestedNoteId && selectedNote && !remote) {
          setNoteId(""); setDraft(""); setSavedBody(""); setVersion(0);
        } else if (noteIdRef.current === requestedNoteId && selectedNote && remote) {
          if (draftRef.current !== savedBodyRef.current && remote.version !== versionRef.current) {
            setSaveState("conflict");
            setConflictMessage("另一個裝置已有更新版本。這份本機草稿仍保留，可重新載入或另存副本。");
          } else if (draftRef.current === savedBodyRef.current) {
            versionRef.current = remote.version;
            setDraft(remote.body); setSavedBody(remote.body); setVersion(remote.version); setSaveState("saved");
          }
        }
      }
      if (requestedConversationId && !(activeChatRequest.current && activeChatConversationId.current === requestedConversationId)) {
        const result = await api<{ messages: Message[]; usage: AiCallUsage[]; page: ConversationPage }>(`/api/conversations/${requestedConversationId}`);
        if (conversationIdRef.current !== requestedConversationId
          || (activeChatRequest.current && activeChatConversationId.current === requestedConversationId)) return;
        setMessages(attachMessageUsage(result.messages, result.usage ?? []));
        setConversationUsage(result.usage ?? []);
        setConversationPage(result.page ?? { hasOlder: false, olderCursor: null });
        setReasoningState({});
      }
      if (workspaceIdRef.current !== requestedWorkspaceId || conversationIdRef.current !== requestedConversationId) return;
      if (data.settings.credentials.openrouter.configured && !modelCatalog.length) void refreshModelCatalog();
      toast({ tone: "success", title: "已同步最新資料" });
    } catch (cause) { void fail(cause, "重新整理同步資料失敗"); }
  }, [conversationId, fail, loadBootstrap, modelCatalog.length, noteId, refreshModelCatalog, selectedNote, toast, workspaceId]);

  const requestNoteProposal = useCallback(async () => {
    if (!selectedNote || dirty || saveState !== "saved" || chatLoading) return;
    const instruction = await dialogs.prompt({
      title: "AI 修改提案",
      description: "筆記正文會作為上下文送給所選模型；提案產生後需你先檢視差異。",
      label: "你想如何修改這一頁？",
      placeholder: "例如：把待辦事項整理成表格，並補上缺失的驗收條件。",
      multiline: true, maxLength: 4000
    });
    if (!instruction) return;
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
        setConversationId(result.conversation.id);
      } catch (cause) {
        void fail(cause, "建立筆記對話失敗");
        return;
      }
    }
    setProposalBusy(true);
    try {
      const result = await api<{ body: string; version: number; sources?: Source[]; usage?: AiCallUsage; conversation?: Conversation; retrievalUnavailable?: boolean; webSearchPerformed?: boolean }>(`/api/notes/${selectedNote.id}/proposal`, {
        method: "POST", body: JSON.stringify(noteProposalPayload(instruction, proposalConversationId, version, webEnabled))
      });
      setProposal({ base: draft, body: result.body, version: result.version, instruction, noteId: selectedNote.id,
        sources: result.sources, retrievalUnavailable: result.retrievalUnavailable, webSearchPerformed: result.webSearchPerformed });
      if (result.conversation) {
        setConversations((current) => current.some((item) => item.id === result.conversation!.id)
          ? current.map((item) => item.id === result.conversation!.id ? result.conversation! : item)
          : [result.conversation!, ...current]);
        setConversationId(result.conversation.id);
      }
      if (result.usage) setConversationUsage((current) => [...current, result.usage!]);
    } catch (cause) { void fail(cause, "AI 提案失敗"); }
    finally { setProposalBusy(false); }
  }, [chatLoading, dialogs, draft, dirty, fail, saveState, selectedConversation, selectedNote, toast, version, workspaceId]);

  const openMessageProposal = useCallback(async (message: Message) => {
    try {
      if (!message.proposal_json) return;
      const stored = JSON.parse(message.proposal_json) as { base: string; body: string; version: number; instruction: string; noteId?: string; sources?: Source[]; retrievalUnavailable?: boolean; webSearchPerformed?: boolean };
      const target = notes.find((note) => note.id === stored.noteId);
      if (stored.noteId && !target) { setChatError("提案所屬筆記已不存在，無法檢視或套用。"); return; }
      if (target && target.id !== noteId) {
        if (dirty && !(await saveNote())) return;
        await selectNote(target);
      }
      setProposal(stored);
    } catch { setChatError("這則提案資料格式無效，無法開啟。"); }
  }, [dirty, noteId, notes, saveNote, selectNote]);

  const applyNoteProposal = useCallback(async () => {
    if (!selectedNote || !proposal) return;
    try {
      const result = await api<{ note: Note }>(`/api/notes/${selectedNote.id}`, {
        method: "PUT", body: JSON.stringify({ body: proposal.body, version: proposal.version })
      });
      setNotes((current) => current.map((note) => (note.id === result.note.id ? result.note : note)));
      setDraft(result.note.body); setSavedBody(result.note.body); setVersion(result.note.version);
      setSaveState("saved"); setProposal(null); setConflictMessage("");
      toast({ tone: "success", title: "提案已套用", detail: `新版本 V${result.note.version}` });
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) { setSaveState("conflict"); setProposal(null); setConflictMessage(cause.message); }
      else void fail(cause, "套用提案失敗");
    }
  }, [fail, proposal, selectedNote, toast]);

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
    abortActiveChat();
    if (dirty && !(await saveNote())) return;
    try {
      const created = await api<{ note: Note }>("/api/notes", {
        method: "POST", body: JSON.stringify({ workspaceId, path: result.path, body: `# ${title}\n\n` })
      });
      if (workspaceIdRef.current !== workspaceId) return;
      setNotes((current) => [...current, created.note].sort((a, b) => a.path.localeCompare(b.path)));
      setNoteId(created.note.id); setDraft(created.note.body); setSavedBody(created.note.body); setVersion(created.note.version);
      setSaveState("saved"); setConflictMessage(""); setMobilePanel("edit");
    } catch (cause) { void fail(cause, "建立頁面失敗"); }
  }, [abortActiveChat, dialogs, dirty, fail, notes, saveNote, selectNote, toast, workspaceId]);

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
    const timer = window.setTimeout(() => {
      void api<{ results: SearchHit[] }>(`/api/workspaces/${workspaceId}/search?q=${encodeURIComponent(term.slice(0, 100))}`)
        .then((result) => setSearchHits(result.results))
        .catch(() => setSearchHits([]))
        .finally(() => setSearchBusy(false));
    }, 220);
    return () => { window.clearTimeout(timer); setSearchBusy(false); };
  }, [paletteQuery, paletteOpen, workspaceId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (workspaceId) setPaletteOpen((current) => !current);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        if (!selectedNote || settingsOpen) return;
        event.preventDefault();
        void saveNote();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [saveNote, selectedNote, settingsOpen, workspaceId]);

  const visibleNotes = useMemo(() => filterNotes(notes, query), [notes, query]);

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

  return {
    loading, accessBlocked, bootstrap, theme, toggleTheme, online, conflictMessage,
    workspaceId, switchWorkspace, selectedWorkspace,
    notes, visibleNotes, noteId, selectNote, createNote, selectedNote,
    draft, setDraft, savedBody, version, saveState, dirty, saveNote, reloadRemoteNote, addNoteTag,
    saveDraftAsCopy, renameOrMoveNote, deleteNote, currentBacklinks,
    renameIssue: renameIssue?.id === noteId ? renameIssue.error : null, dismissRenameIssue: () => setRenameIssue(null),
    editorMode, setEditorMode, mobilePanel, setMobilePanel, query, setQuery,
    conversations, workspaceConversations, conversationId, setConversationId,
    selectedConversation, newConversation, selectConversation, renameConversation, editConversationSubtitle, deleteConversation, updateConversation,
    rollbackMessage, editMessage, selectAnswerVariant,
    messages, chatInput, setChatInput, chatLoading, chatError, setChatError,
    selectedSources, setSelectedSources, sendMessage, stopChat, messagesEnd, messagesViewport,
    conversationPage, loadingOlder, loadOlderMessages, reasoningState, loadMessageReasoning, switchingVariant,
    preNotesEnabled, setPreNotesEnabled, preWebEnabled, setPreWebEnabled,
    importPreview, importName, importSkipped, importBusy, handleImport, runImport, setImportPreview,
    createAgentImportHandoff, agentImportHandoff, clearAgentImportHandoff,
    manualMove, openManualMove, previewManualMove, executeManualMove, closeManualMove,
    proposal, setProposal, proposalBusy, requestNoteProposal, applyNoteProposal, openMessageProposal,
    proposalWebEnabled, setProposalWebEnabled, conversationUsage,
    openWikiTarget,
    settingsOpen, setSettingsOpen, settingsTab, setSettingsTab, settingsDraft, setSettingsDraft,
    settingsBusy, saveSettings, modelCatalog, visibleModels,
    modelQuery, setModelQuery, modelLoading, modelError, refreshModelCatalog,
    credentialKeys, setCredentialKeys, credentialBusy, saveCredential, deleteCredential,
    paletteOpen, setPaletteOpen, paletteQuery, setPaletteQuery, searchHits, searchBusy,
    exportNotes, exportChats, downloadAgentExport, refreshWorkspace, createWorkspace, createWorkspaceWithName, renameWorkspace,
    editWorkspaceDescription, deleteWorkspace, fail,
    sidebarWidth, chatWidth, resizeSidebar, resizeChat,
    openrouterReady
  };
}

export type AppController = ReturnType<typeof useApp>;
