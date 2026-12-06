import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, downloadFile, isAccessFailure, redirectToAccess } from "./api";
import { applyTheme, readStoredNumber, readTheme, writeStoredNumber } from "./theme";
import type { Theme } from "./theme";
import { parseSourceIds, titleFromPath } from "./utils";
import type {
  Bootstrap, Conversation, EditorMode, ImportItem, Message, MobilePanel, ModelInfo,
  Note, Preferences, Provider, SaveState, SearchHit, SettingsPayload, Source
} from "./types";
import { useToast } from "../ui/toast";

export type SettingsTab = "providers" | "models" | "generation";

type DialogActions = {
  prompt: (options: {
    title: string; description?: string; label: string; initialValue?: string;
    placeholder?: string; hint?: string; multiline?: boolean; maxLength?: number;
  }) => Promise<string | null>;
  confirm: (options: {
    title: string; description?: string; confirmLabel?: string; cancelLabel?: string; tone?: "neutral" | "danger";
  }) => Promise<boolean>;
};

const SIDEBAR_KEY = "impeller.sidebarWidth";
const CHAT_KEY = "impeller.chatWidth";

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
  const [chatInput, setChatInput] = useState("");
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState("");
  const [selectedSources, setSelectedSources] = useState<string[]>([]);

  const [importPreview, setImportPreview] = useState<ImportItem[] | null>(null);
  const [importName, setImportName] = useState("");
  const [importSkipped, setImportSkipped] = useState(0);
  const [importBusy, setImportBusy] = useState(false);

  const [backlinks, setBacklinks] = useState<Array<{ id: string; path: string; title: string }>>([]);
  const [proposal, setProposal] = useState<{ base: string; body: string; version: number; instruction: string } | null>(null);
  const [proposalBusy, setProposalBusy] = useState(false);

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
  const chatAbort = useRef<AbortController | null>(null);
  const messagesEnd = useRef<HTMLDivElement>(null);

  const selectedWorkspace = bootstrap?.workspaces.find((workspace) => workspace.id === workspaceId);
  const selectedNote = notes.find((note) => note.id === noteId);
  const selectedConversation = conversations.find((conversation) => conversation.id === conversationId);
  const dirty = Boolean(selectedNote && draft !== savedBody);
  const openrouterReady = Boolean(bootstrap?.settings.credentials.openrouter.configured);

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
        if (isAccessFailure(message)) setAccessBlocked(true);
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
    void api<{ notes: Note[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/notes`)
      .then(({ notes: next }) => {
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
      .catch((cause: unknown) => { void fail(cause, "載入筆記失敗"); });
  }, [workspaceId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!selectedNote) { setBacklinks([]); return; }
    void api<{ backlinks: Array<{ id: string; path: string; title: string }> }>(`/api/notes/${selectedNote.id}/backlinks`)
      .then(({ backlinks: result }) => setBacklinks(result))
      .catch(() => setBacklinks([]));
  }, [noteId, notes.length]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!conversationId) { setMessages([]); return; }
    void api<{ conversation: Conversation; messages: Message[] }>(`/api/conversations/${conversationId}`)
      .then(({ conversation, messages: result }) => {
        setMessages(result);
        setSelectedSources(parseSourceIds(conversation.source_workspace_ids));
      })
      .catch((cause: unknown) => setChatError(cause instanceof Error ? cause.message : "載入對話失敗"));
  }, [conversationId]);

  useEffect(() => {
    messagesEnd.current?.scrollIntoView({ behavior: chatLoading ? "auto" : "smooth", block: "end" });
  }, [messages, chatLoading]);

  const saveNote = useCallback(async (): Promise<boolean> => {
    if (!selectedNote || draft === savedBody) return true;
    setSaveState("saving");
    try {
      const result = await api<{ note: Note }>(`/api/notes/${selectedNote.id}`, {
        method: "PUT", body: JSON.stringify({ body: draft, version })
      });
      setVersion(result.note.version);
      setSavedBody(draft);
      setNotes((current) => current.map((note) => (note.id === result.note.id ? result.note : note)));
      setSaveState("saved");
      setConflictMessage("");
      return true;
    } catch (cause) {
      const error = cause instanceof ApiError ? cause : new ApiError(cause instanceof Error ? cause.message : "儲存失敗");
      if (error.status === 409) {
        if (error.current) {
          const remote = error.current;
          setNotes((current) => current.map((note) => (note.id === remote.id ? remote : note)));
        }
        setSaveState("conflict");
        setConflictMessage(error.message);
        return false;
      }
      setSaveState("error");
      toast({ tone: "error", title: "儲存筆記失敗", detail: error.message });
      return false;
    }
  }, [draft, savedBody, selectedNote, toast, version]);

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
    if (note.id === noteId) return;
    if (dirty && !(await saveNote())) return;
    setNoteId(note.id); setDraft(note.body); setSavedBody(note.body); setVersion(note.version);
    setSaveState("saved"); setConflictMessage("");
  }, [dirty, noteId, saveNote]);

  const switchWorkspace = useCallback(async (next: string) => {
    if (next === workspaceId) return;
    if (dirty && !(await saveNote())) return;
    setWorkspaceId(next);
    setConversationId("");
    setQuery("");
  }, [dirty, saveNote, workspaceId]);

  const createWorkspaceWithName = useCallback(async (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return false;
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
  }, [fail, loadBootstrap, toast]);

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
    try {
      await api<{ ok: true }>(`/api/workspaces/${encodeURIComponent(selectedWorkspace.id)}`, { method: "DELETE" });
      setWorkspaceId("");
      await loadBootstrap();
      toast({ tone: "success", title: "工作區已刪除" });
    } catch (cause) { void fail(cause, "刪除工作區失敗"); }
  }, [dialogs, fail, loadBootstrap, notes.length, selectedWorkspace, toast]);

  const createNote = useCallback(async () => {
    if (!workspaceId) return;
    const path = await dialogs.prompt({
      title: "建立筆記", label: "筆記路徑", initialValue: "新筆記.md",
      placeholder: "專案/想法.md", hint: "使用 / 建立資料夾，路徑需以 .md 結尾。", maxLength: 300
    });
    if (!path) return;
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
  }, [dialogs, fail, toast, workspaceId]);

  const renameOrMoveNote = useCallback(async () => {
    if (!selectedNote) return;
    const path = await dialogs.prompt({
      title: "重新命名或移動筆記", label: "新路徑", initialValue: selectedNote.path,
      hint: "保留 .md 副檔名；使用 / 可移動到其他資料夾。", maxLength: 300
    });
    if (!path || path === selectedNote.path) return;
    try {
      const result = await api<{ note: Note }>(`/api/notes/${selectedNote.id}`, {
        method: "PUT", body: JSON.stringify({ path, body: draft, version })
      });
      setNotes((current) => current.map((note) => (note.id === result.note.id ? result.note : note)).sort((a, b) => a.path.localeCompare(b.path)));
      setDraft(result.note.body); setSavedBody(result.note.body); setVersion(result.note.version);
      setSaveState("saved"); setConflictMessage("");
      toast({ tone: "success", title: "筆記已移動", detail: result.note.path });
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) { setSaveState("conflict"); setConflictMessage(cause.message); }
      else void fail(cause, "移動筆記失敗");
    }
  }, [dialogs, draft, fail, selectedNote, toast, version]);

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
  }, [dialogs, dirty, fail, notes, saveNote, selectedNote, toast]);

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
    if (!selectedConversation) return;
    const title = await dialogs.prompt({ title: "重新命名對話", label: "對話名稱", initialValue: selectedConversation.title, maxLength: 100 });
    if (!title || title === selectedConversation.title) return;
    await updateConversation({ title });
  }, [dialogs, selectedConversation, updateConversation]);

  const deleteConversation = useCallback(async () => {
    if (!selectedConversation) return;
    const ok = await dialogs.confirm({
      title: `刪除對話「${selectedConversation.title}」`,
      description: "對話與其訊息會永久移除，建議先匯出聊天記錄。",
      confirmLabel: "刪除對話", tone: "danger"
    });
    if (!ok) return;
    try {
      await api<{ ok: true }>(`/api/conversations/${selectedConversation.id}`, { method: "DELETE" });
      setConversations((current) => current.filter((conversation) => conversation.id !== selectedConversation.id));
      setConversationId("");
      toast({ tone: "success", title: "對話已刪除" });
    } catch (cause) { void fail(cause, "刪除對話失敗"); }
  }, [dialogs, fail, selectedConversation, toast]);

  const sendMessage = useCallback(async (options?: { retry?: string }) => {
    const content = (options?.retry ?? chatInput).trim();
    if (!content || !selectedConversation || chatLoading) return;
    setChatInput(""); setChatLoading(true); setChatError("");
    chatAbort.current = new AbortController();
    const optimisticId = `pending-${Date.now()}`;
    setMessages((current) => [...current,
      { id: optimisticId, role: "user", content },
      { id: `${optimisticId}-assistant`, role: "assistant", content: "" }]);

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId, content }),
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
      let eventName = "message";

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
            try { sources = JSON.parse(line.slice(6)) as Source[]; } catch { sources = []; }
            eventName = "message";
            continue;
          }
          if (line === "data: [DONE]") continue;
          try {
            const chunk = JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> };
            answer += chunk.choices?.[0]?.delta?.content ?? "";
          } catch { /* non-JSON provider events */ }
        }
        setMessages((current) => current.map((message) => (
          message.id === `${optimisticId}-assistant` ? { ...message, content: answer, sources } : message
        )));
      }

      setMessages((current) => current
        .filter((message) => message.id !== optimisticId && message.id !== `${optimisticId}-assistant`)
        .concat([
          { id: `local-${Date.now()}`, role: "user", content },
          { id: `local-answer-${Date.now()}`, role: "assistant", content: answer || "模型沒有產生文字回覆。", sources }
        ]));
      setConversations((current) => current.map((conversation) => (
        conversation.id === selectedConversation.id && conversation.title === "新對話"
          ? { ...conversation, title: content.slice(0, 32) } : conversation
      )));
    } catch (cause) {
      setMessages((current) => current.filter((message) => message.id !== `${optimisticId}-assistant`));
      if (cause instanceof TypeError && navigator.onLine) { redirectToAccess(); return; }
      const aborted = cause instanceof Error && cause.name === "AbortError";
      const message = aborted ? "已停止產生回覆。原始訊息仍保留。" : cause instanceof Error ? cause.message : "AI 回覆失敗";
      if (isAccessFailure(message)) setAccessBlocked(true);
      else setChatError(message);
    } finally {
      chatAbort.current = null;
      setChatLoading(false);
    }
  }, [chatInput, chatLoading, conversationId, selectedConversation]);

  const stopChat = useCallback(() => chatAbort.current?.abort(), []);

  const handleImport = useCallback(async (file?: File) => {
    if (!file || !workspaceId) return;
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
      setImportPreview(null);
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

  const refreshWorkspace = useCallback(async () => {
    try {
      const data = await loadBootstrap();
      if (workspaceId) {
        const result = await api<{ notes: Note[] }>(`/api/workspaces/${workspaceId}/notes`);
        const remote = result.notes.find((note) => note.id === noteId);
        setNotes(result.notes);
        if (selectedNote && !remote) {
          setNoteId(""); setDraft(""); setSavedBody(""); setVersion(0);
        } else if (selectedNote && remote) {
          if (dirty && remote.version !== version) {
            setSaveState("conflict");
            setConflictMessage("另一個裝置已有更新版本。這份本機草稿仍保留，可重新載入或另存副本。");
          } else if (!dirty) {
            setDraft(remote.body); setSavedBody(remote.body); setVersion(remote.version); setSaveState("saved");
          }
        }
      }
      if (conversationId) {
        const result = await api<{ messages: Message[] }>(`/api/conversations/${conversationId}`);
        setMessages(result.messages);
      }
      if (data.settings.credentials.openrouter.configured && !modelCatalog.length) void refreshModelCatalog();
      toast({ tone: "success", title: "已同步最新資料" });
    } catch (cause) { void fail(cause, "重新整理同步資料失敗"); }
  }, [conversationId, dirty, fail, loadBootstrap, modelCatalog.length, noteId, refreshModelCatalog, selectedNote, toast, version, workspaceId]);

  const requestNoteProposal = useCallback(async () => {
    if (!selectedNote || dirty || saveState !== "saved") return;
    const instruction = await dialogs.prompt({
      title: "AI 修改提案",
      description: "筆記正文會作為上下文送給所選模型；提案產生後需你先檢視差異。",
      label: "你想如何修改這一頁？",
      placeholder: "例如：把待辦事項整理成表格，並補上缺失的驗收條件。",
      multiline: true, maxLength: 4000
    });
    if (!instruction) return;
    setProposalBusy(true);
    try {
      const result = await api<{ body: string; version: number }>(`/api/notes/${selectedNote.id}/proposal`, {
        method: "POST", body: JSON.stringify({ instruction, conversationId: selectedConversation?.id, version })
      });
      setProposal({ base: draft, body: result.body, version: result.version, instruction });
    } catch (cause) { void fail(cause, "AI 提案失敗"); }
    finally { setProposalBusy(false); }
  }, [dialogs, draft, dirty, fail, saveState, selectedConversation, selectedNote, toast, version]);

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

  const openWikiTarget = useCallback(async (target: string) => {
    const existing = notes.find((note) => note.title.toLowerCase() === target.toLowerCase()
      || note.path.toLowerCase() === `${target.toLowerCase()}.md`);
    if (existing) { await selectNote(existing); setMobilePanel("edit"); return; }
    const create = await dialogs.confirm({
      title: `建立「${target}」`, description: "這個 Wiki 連結指向尚未存在的頁面。", confirmLabel: "建立頁面"
    });
    if (!create || !workspaceId) return;
    try {
      const result = await api<{ note: Note }>("/api/notes", {
        method: "POST", body: JSON.stringify({ workspaceId, path: `${target}.md`, body: `# ${target}\n\n` })
      });
      setNotes((current) => [...current, result.note].sort((a, b) => a.path.localeCompare(b.path)));
      setNoteId(result.note.id); setDraft(result.note.body); setSavedBody(result.note.body); setVersion(result.note.version);
      setSaveState("saved");
    } catch (cause) { void fail(cause, "建立頁面失敗"); }
  }, [dialogs, fail, notes, selectNote, toast, workspaceId]);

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

  const visibleNotes = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return notes;
    return notes.filter((note) => `${note.path} ${note.title} ${note.body}`.toLowerCase().includes(term));
  }, [notes, query]);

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
    draft, setDraft, savedBody, version, saveState, dirty, saveNote, reloadRemoteNote,
    saveDraftAsCopy, renameOrMoveNote, deleteNote, backlinks,
    editorMode, setEditorMode, mobilePanel, setMobilePanel, query, setQuery,
    conversations, workspaceConversations, conversationId, setConversationId,
    selectedConversation, newConversation, renameConversation, deleteConversation, updateConversation,
    messages, chatInput, setChatInput, chatLoading, chatError, setChatError,
    selectedSources, setSelectedSources, sendMessage, stopChat, messagesEnd,
    importPreview, importName, importSkipped, importBusy, handleImport, runImport, setImportPreview,
    proposal, setProposal, proposalBusy, requestNoteProposal, applyNoteProposal, openWikiTarget,
    settingsOpen, setSettingsOpen, settingsTab, setSettingsTab, settingsDraft, setSettingsDraft,
    settingsBusy, saveSettings, modelCatalog, visibleModels,
    modelQuery, setModelQuery, modelLoading, modelError, refreshModelCatalog,
    credentialKeys, setCredentialKeys, credentialBusy, saveCredential, deleteCredential,
    paletteOpen, setPaletteOpen, paletteQuery, setPaletteQuery, searchHits, searchBusy,
    exportNotes, exportChats, refreshWorkspace, createWorkspace, createWorkspaceWithName, renameWorkspace,
    editWorkspaceDescription, deleteWorkspace, fail,
    sidebarWidth, chatWidth, resizeSidebar, resizeChat,
    openrouterReady
  };
}

export type AppController = ReturnType<typeof useApp>;
