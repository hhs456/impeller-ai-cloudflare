import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

type Workspace = { id: string; name: string; description: string; note_count?: number };
type Note = { id: string; workspace_id: string; path: string; title: string; body: string; version: number; embedding_status: string };
type Conversation = { id: string; workspace_id: string; title: string; model: string; notes_enabled: number; web_enabled: number; source_workspace_ids?: string };
type Source = { type: "note" | "web"; title: string; path?: string; url?: string; excerpt?: string; noteId?: string };
type Message = { id: string; role: "user" | "assistant"; content: string; sources?: string | Source[] };
type ImportItem = { path: string; content: string; conflict: boolean };
type Preferences = { defaultModel: string; notesEnabled: boolean; webEnabled: boolean; temperature: number; maxTokens: number; systemInstructions: string };
type CredentialState = { configured: boolean; valid: boolean; masked: string };
type SettingsPayload = { preferences: Preferences; credentials: { openrouter: CredentialState; tavily: CredentialState }; encryptionConfigured: boolean };
type ModelInfo = { id: string; name: string; contextLength: number | null; pricing: { input: string | null; output: string | null }; maxCompletionTokens: number | null };
type Bootstrap = { identity: { email: string }; workspaces: Workspace[]; conversations: Conversation[]; settings: SettingsPayload };

function redirectToAccess() {
  const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}` || "/";
  window.location.assign(`/api/auth/start?returnTo=${encodeURIComponent(returnTo)}`);
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, headers: { ...(init?.body instanceof FormData ? {} : { "content-type": "application/json" }), ...init?.headers } });
  } catch {
    throw new Error("無法連線到伺服器。請檢查網路連線，以及瀏覽器是否封鎖此網站的請求。");
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string; current?: Note };
    const message = response.status === 401 ? "Access 驗證失敗，請重新登入。" : payload.error ?? `請求失敗 (${response.status})`;
    const failure = new Error(message) as Error & { status?: number; current?: Note };
    failure.status = response.status;
    failure.current = payload.current;
    throw failure;
  }
  if (!response.headers.get("content-type")?.includes("application/json")) throw new Error("Access 工作階段可能已過期，請重新驗證。");
  return response.json() as Promise<T>;
}

function wikiMarkdown(body: string) {
  return body.replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (_match, target: string, alias?: string) => `[${alias ?? target}](wiki:${encodeURIComponent(target.trim())})`);
}

function markdownTags(body: string) {
  return [...new Set([...body.matchAll(/(?:^|[\s([{])#([\p{L}\p{N}_-]+)/gu)].map((match) => match[1] ?? "").filter(Boolean))];
}

function parseSources(input?: string | Source[]) {
  if (Array.isArray(input)) return input;
  try { return input ? JSON.parse(input) as Source[] : []; } catch { return []; }
}

function diffPreview(before: string, after: string) {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix++;
  return [
    ...oldLines.slice(0, prefix).map((text) => ({ kind: "same", text })),
    ...oldLines.slice(prefix, oldLines.length - suffix).map((text) => ({ kind: "removed", text })),
    ...newLines.slice(prefix, newLines.length - suffix).map((text) => ({ kind: "added", text })),
    ...(suffix ? oldLines.slice(oldLines.length - suffix).map((text) => ({ kind: "same", text })) : [])
  ];
}

function App() {
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [workspaceId, setWorkspaceId] = useState("");
  const [notes, setNotes] = useState<Note[]>([]);
  const [noteId, setNoteId] = useState("");
  const [draft, setDraft] = useState("");
  const [savedBody, setSavedBody] = useState("");
  const [version, setVersion] = useState(0);
  const [saveState, setSaveState] = useState<"saved" | "saving" | "conflict" | "error">("saved");
  const [errorText, setErrorText] = useState("");
  const [loading, setLoading] = useState(true);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [creatingNote, setCreatingNote] = useState(false);
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const [mobilePanel, setMobilePanel] = useState<"files" | "edit" | "chat">("edit");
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
  const [proposal, setProposal] = useState<{ base: string; body: string; version: number } | null>(null);
  const [proposalBusy, setProposalBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsDraft, setSettingsDraft] = useState<Preferences | null>(null);
  const [settingsError, setSettingsError] = useState("");
  const [settingsNotice, setSettingsNotice] = useState("");
  const [modelCatalog, setModelCatalog] = useState<ModelInfo[]>([]);
  const [modelQuery, setModelQuery] = useState("");
  const [modelLoading, setModelLoading] = useState(false);
  const [modelError, setModelError] = useState("");
  const [credentialKeys, setCredentialKeys] = useState({ openrouter: "", tavily: "" });
  const [credentialBusy, setCredentialBusy] = useState<"openrouter" | "tavily" | "">("");
  const [online, setOnline] = useState(navigator.onLine);
  const saveTimer = useRef<number | undefined>(undefined);
  const messagesEnd = useRef<HTMLDivElement>(null);
  const chatAbort = useRef<AbortController | null>(null);
  const selectedWorkspace = bootstrap?.workspaces.find((workspace) => workspace.id === workspaceId);
  const selectedNote = notes.find((note) => note.id === noteId);
  const selectedConversation = conversations.find((conversation) => conversation.id === conversationId);
  const dirty = Boolean(selectedNote && draft !== savedBody);

  async function loadBootstrap() {
    const data = await api<Bootstrap>("/api/bootstrap");
    setBootstrap(data);
    setSettingsDraft((current) => settingsOpen ? current ?? data.settings.preferences : data.settings.preferences);
    setConversations(data.conversations);
    setWorkspaceId((current) => data.workspaces.some((workspace) => workspace.id === current) ? current : data.workspaces[0]?.id ?? "");
    if (data.settings.credentials.openrouter.configured) void refreshModelCatalog();
  }

  async function refreshModelCatalog() {
    setModelLoading(true);
    setModelError("");
    try {
      const result = await api<{ models: ModelInfo[] }>("/api/settings/models");
      setModelCatalog(result.models);
    } catch (cause) {
      setModelError(cause instanceof Error ? cause.message : "模型目錄載入失敗");
    } finally { setModelLoading(false); }
  }

  async function saveSettings(event?: React.FormEvent) {
    event?.preventDefault();
    if (!settingsDraft) return;
    setSettingsError("");
    setSettingsNotice("");
    try {
      const result = await api<SettingsPayload>("/api/settings", { method: "PATCH", body: JSON.stringify(settingsDraft) });
      setBootstrap((current) => current ? { ...current, settings: result } : current);
      setSettingsDraft(result.preferences);
      setSettingsNotice("AI 偏好已儲存，聊天生成設定立即生效。");
    } catch (cause) { setSettingsError(cause instanceof Error ? cause.message : "儲存設定失敗"); }
  }

  async function saveCredential(provider: "openrouter" | "tavily") {
    const key = credentialKeys[provider].trim();
    if (!key) { setSettingsError("請先輸入要儲存的 Key。"); return; }
    setCredentialBusy(provider);
    setSettingsError("");
    setSettingsNotice("");
    try {
      await api<{ ok: true }>(`/api/settings/credentials/${provider}`, { method: "POST", body: JSON.stringify({ key }) });
      setCredentialKeys((current) => ({ ...current, [provider]: "" }));
      await api<{ ok: true }>(`/api/settings/credentials/${provider}/test`, { method: "POST", body: "{}" });
      const result = await api<SettingsPayload>("/api/settings");
      setBootstrap((current) => current ? { ...current, settings: result } : current);
      setSettingsNotice(`${provider === "openrouter" ? "OpenRouter" : "Tavily"} Key 已驗證並啟用。`);
      if (provider === "openrouter") void refreshModelCatalog();
    } catch (cause) {
      setCredentialKeys((current) => ({ ...current, [provider]: "" }));
      setSettingsError(cause instanceof Error ? cause.message : "Key 驗證失敗；原本有效的 Key 未變更。");
      try {
        const result = await api<SettingsPayload>("/api/settings");
        setBootstrap((current) => current ? { ...current, settings: result } : current);
      } catch { /* Keep the current status when settings could not be refreshed. */ }
    } finally { setCredentialBusy(""); }
  }

  async function deleteCredential(provider: "openrouter" | "tavily") {
    if (!window.confirm(`確定刪除已儲存的 ${provider === "openrouter" ? "OpenRouter" : "Tavily"} Key？`)) return;
    setSettingsError("");
    setSettingsNotice("");
    try {
      await api(`/api/settings/credentials/${provider}`, { method: "DELETE" });
      const result = await api<SettingsPayload>("/api/settings");
      setBootstrap((current) => current ? { ...current, settings: result } : current);
      if (provider === "openrouter") { setModelCatalog([]); setModelError(""); }
      if (provider === "tavily" && settingsDraft) setSettingsDraft({ ...settingsDraft, webEnabled: false });
      setSettingsNotice(`${provider === "openrouter" ? "OpenRouter" : "Tavily"} Key 已刪除。`);
    } catch (cause) { setSettingsError(cause instanceof Error ? cause.message : "刪除 Key 失敗"); }
  }

  useEffect(() => {
    const updateOnline = () => setOnline(navigator.onLine);
    window.addEventListener("online", updateOnline);
    window.addEventListener("offline", updateOnline);
    loadBootstrap().catch((cause: unknown) => setErrorText(cause instanceof Error ? cause.message : "載入工作區失敗"))
      .finally(() => setLoading(false));
    return () => {
      window.removeEventListener("online", updateOnline);
      window.removeEventListener("offline", updateOnline);
    };
  }, []);

  useEffect(() => {
    if (!workspaceId) { setNotes([]); setNoteId(""); return; }
    api<{ notes: Note[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/notes`)
      .then(({ notes: next }) => {
        setNotes(next);
        const current = next.find((note) => note.id === noteId);
        if (current) {
          setDraft(current.body);
          setSavedBody(current.body);
          setVersion(current.version);
        } else if (next[0]) {
          selectNote(next[0]);
        } else {
          setNoteId(""); setDraft(""); setSavedBody(""); setVersion(0);
        }
      })
      .catch((cause: unknown) => setErrorText(cause instanceof Error ? cause.message : "載入筆記失敗"));
  }, [workspaceId]);

  useEffect(() => {
    if (!selectedNote) { setBacklinks([]); return; }
    api<{ backlinks: Array<{ id: string; path: string; title: string }> }>(`/api/notes/${selectedNote.id}/backlinks`)
      .then(({ backlinks: result }) => setBacklinks(result)).catch(() => setBacklinks([]));
  }, [noteId, notes]);

  useEffect(() => {
    if (!conversationId) { setMessages([]); return; }
    api<{ conversation: Conversation; messages: Message[] }>(`/api/conversations/${conversationId}`)
      .then(({ conversation, messages: result }) => {
        setMessages(result);
        try { setSelectedSources(JSON.parse(conversation.source_workspace_ids ?? "[]") as string[]); } catch { setSelectedSources([]); }
      })
      .catch((cause: unknown) => setChatError(cause instanceof Error ? cause.message : "載入對話失敗"));
  }, [conversationId]);

  useEffect(() => {
    messagesEnd.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, chatLoading]);

  useEffect(() => {
    if (!selectedNote || draft === savedBody || saveState === "conflict") return;
    setSaveState("saving");
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => { void saveNote(); }, 750);
    return () => window.clearTimeout(saveTimer.current);
  }, [draft, noteId]);

  useEffect(() => {
    const preventLoss = (event: BeforeUnloadEvent) => {
      if (!dirty) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", preventLoss);
    return () => window.removeEventListener("beforeunload", preventLoss);
  }, [dirty]);

  async function selectNote(note: Note) {
    if (note.id === noteId) return;
    if (dirty && !(await saveNote())) return;
    setNoteId(note.id);
    setDraft(note.body);
    setSavedBody(note.body);
    setVersion(note.version);
    setSaveState("saved");
    setErrorText("");
  }

  async function saveNote(): Promise<boolean> {
    if (!selectedNote || draft === savedBody) return true;
    setSaveState("saving");
    try {
      const result = await api<{ note: Note }>(`/api/notes/${selectedNote.id}`, {
        method: "PUT", body: JSON.stringify({ body: draft, version })
      });
      setVersion(result.note.version);
      setSavedBody(draft);
      setNotes((current) => current.map((note) => note.id === result.note.id ? result.note : note));
      setSaveState("saved");
      return true;
    } catch (cause) {
      const failure = cause as Error & { status?: number; current?: Note };
      if (failure.status === 409) {
        if (failure.current) setNotes((current) => current.map((note) => note.id === failure.current!.id ? failure.current! : note));
        setSaveState("conflict");
        setErrorText("這份筆記已在其他裝置變更。草稿仍保留，請重新載入或另存副本。");
        return false;
      } else {
        setSaveState("error");
        setErrorText(failure.message);
        return false;
      }
    }
  }

  async function createWorkspace() {
    const name = window.prompt("工作區名稱");
    if (!name?.trim()) return;
    setErrorText("");
    setCreatingWorkspace(true);
    try {
      const result = await api<{ workspace: Workspace }>("/api/workspaces", { method: "POST", body: JSON.stringify({ name }) });
      await loadBootstrap();
      setWorkspaceId(result.workspace.id);
    } catch (cause) { setErrorText(cause instanceof Error ? cause.message : "建立工作區失敗"); }
    finally { setCreatingWorkspace(false); }
  }

  async function createNote() {
    if (!workspaceId) return;
    const path = window.prompt("新筆記路徑（例如：專案/想法.md）", "新筆記.md");
    if (!path?.trim()) return;
    setCreatingNote(true);
    try {
      const result = await api<{ note: Note }>("/api/notes", { method: "POST", body: JSON.stringify({ workspaceId, path, body: `# ${path.split("/").at(-1)?.replace(/\.md$/i, "") ?? "新筆記"}\n\n` }) });
      setNotes((current) => [...current, result.note].sort((a, b) => a.path.localeCompare(b.path)));
      selectNote(result.note);
      setMobilePanel("edit");
    } catch (cause) { setErrorText(cause instanceof Error ? cause.message : "建立筆記失敗"); }
    finally { setCreatingNote(false); }
  }

  async function newConversation() {
    if (!workspaceId) return;
    try {
      const result = await api<{ conversation: Conversation }>("/api/conversations", {
        method: "POST", body: JSON.stringify({ workspaceId })
      });
      setConversations((current) => [result.conversation, ...current]);
      setConversationId(result.conversation.id);
    } catch (cause) { setChatError(cause instanceof Error ? cause.message : "建立對話失敗"); }
  }

  async function updateConversation(patch: Record<string, unknown>) {
    if (!selectedConversation) return;
    try {
      const result = await api<{ conversation: Conversation }>(`/api/conversations/${selectedConversation.id}`, {
        method: "PATCH", body: JSON.stringify({ ...patch, sourceWorkspaceIds: selectedSources })
      });
      setConversations((current) => current.map((conversation) => conversation.id === result.conversation.id ? result.conversation : conversation));
    } catch (cause) { setChatError(cause instanceof Error ? cause.message : "更新對話設定失敗"); }
  }

  async function sendMessage(event?: React.FormEvent, retryContent?: string) {
    event?.preventDefault();
    const content = (retryContent ?? chatInput).trim();
    if (!content || !selectedConversation || chatLoading) return;
    setChatInput(""); setChatLoading(true); setChatError("");
    chatAbort.current = new AbortController();
    const optimisticId = `pending-${Date.now()}`;
    setMessages((current) => [...current, { id: optimisticId, role: "user", content }, { id: `${optimisticId}-assistant`, role: "assistant", content: "" }]);
    try {
      const response = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId, content }), signal: chatAbort.current.signal });
      if (!response.ok || !response.body) {
        const payload = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(payload.error ?? "AI 回覆失敗");
      }
      if (!response.headers.get("content-type")?.includes("text/event-stream")) throw new Error("Access 工作階段可能已過期，請重新驗證。");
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
          } catch { /* Ignore non-JSON provider events. */ }
        }
        setMessages((current) => current.map((message) => message.id === `${optimisticId}-assistant` ? { ...message, content: answer, sources } : message));
      }
      setMessages((current) => current.filter((message) => message.id !== optimisticId && message.id !== `${optimisticId}-assistant`)
        .concat([{ id: `local-${Date.now()}`, role: "user", content }, { id: `local-answer-${Date.now()}`, role: "assistant", content: answer || "模型沒有產生文字回覆。", sources }]));
      setConversations((current) => current.map((conversation) => conversation.id === selectedConversation.id && conversation.title === "新對話"
        ? { ...conversation, title: content.slice(0, 32) } : conversation));
    } catch (cause) {
      setMessages((current) => current.filter((message) => message.id !== `${optimisticId}-assistant`));
      if (cause instanceof TypeError && navigator.onLine) { redirectToAccess(); return; }
      const message = cause instanceof Error && cause.name === "AbortError" ? "已停止產生回覆。原始訊息仍保留。" : cause instanceof Error ? cause.message : "AI 回覆失敗";
      if (message.includes("Access")) setErrorText(message);
      else setChatError(message);
    } finally { chatAbort.current = null; setChatLoading(false); }
  }

  async function stopChat() { chatAbort.current?.abort(); }

  async function renameConversation() {
    if (!selectedConversation) return;
    const title = window.prompt("對話名稱", selectedConversation.title);
    if (!title?.trim()) return;
    await updateConversation({ title: title.trim() });
  }

  async function deleteConversation() {
    if (!selectedConversation || !window.confirm(`確定刪除對話「${selectedConversation.title}」？`)) return;
    try {
      await api<{ ok: true }>(`/api/conversations/${selectedConversation.id}`, { method: "DELETE" });
      setConversations((current) => current.filter((conversation) => conversation.id !== selectedConversation.id));
      setConversationId("");
    } catch (cause) { setChatError(cause instanceof Error ? cause.message : "刪除對話失敗"); }
  }

  async function handleImport(file?: File) {
    if (!file || !workspaceId) return;
    setImportBusy(true); setImportName(file.name); setImportPreview(null); setErrorText("");
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/import/preview`, { method: "POST", headers: { "content-type": "application/zip" }, body: file });
      const result = await response.json() as { items?: ImportItem[]; summary?: { files: number; conflicts: number; skippedUnsupported?: number }; error?: string };
      if (!response.ok || !result.items) throw new Error(result.error ?? "ZIP 預覽失敗");
      setImportPreview(result.items);
      setImportSkipped(result.summary?.skippedUnsupported ?? 0);
    } catch (cause) { setErrorText(cause instanceof Error ? cause.message : "匯入預覽失敗"); }
    finally { setImportBusy(false); }
  }

  async function applyImport() {
    if (!workspaceId || !importPreview) return;
    const conflicts = importPreview.filter((item) => item.conflict);
    const replace = conflicts.length > 0 && window.confirm(`匯入包含 ${conflicts.length} 個同名筆記。確定以 ZIP 內容取代這些頁面？選擇「取消」會保留原檔並略過衝突。`);
    setImportBusy(true);
    try {
      const result = await api<{ imported: number; skipped: number }>(`/api/workspaces/${workspaceId}/import`, {
        method: "POST", body: JSON.stringify({ items: importPreview, conflicts: Object.fromEntries(conflicts.map((item) => [item.path, replace ? "replace" : "skip"])) })
      });
      const updated = await api<{ notes: Note[] }>(`/api/workspaces/${workspaceId}/notes`);
      setNotes(updated.notes); setImportPreview(null);
      setErrorText(`匯入完成：新增／更新 ${result.imported} 頁，略過 ${result.skipped} 頁。`);
    } catch (cause) { setErrorText(cause instanceof Error ? cause.message : "匯入失敗"); }
    finally { setImportBusy(false); }
  }

  async function download(path: string) {
    try {
      const response = await fetch(path);
      if (!response.ok) throw new Error("匯出失敗");
      const blob = await response.blob();
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = response.headers.get("content-disposition")?.match(/filename="([^"]+)/)?.[1] ?? "workspace-export";
      link.click();
      URL.revokeObjectURL(link.href);
    } catch (cause) { setErrorText(cause instanceof Error ? cause.message : "匯出失敗"); }
  }

  async function refreshWorkspace() {
    try {
      await loadBootstrap();
      if (workspaceId) {
        const result = await api<{ notes: Note[] }>(`/api/workspaces/${workspaceId}/notes`);
        const remote = result.notes.find((note) => note.id === noteId);
        setNotes(result.notes);
        if (selectedNote && !remote) {
          setNoteId(""); setDraft(""); setSavedBody(""); setVersion(0);
        } else if (selectedNote && remote) {
          if (dirty && remote.version !== version) {
            setSaveState("conflict");
            setErrorText("另一個裝置已有更新版本。這份本機草稿仍保留，可重新載入或另存副本。");
          } else if (!dirty) {
            setDraft(remote.body); setSavedBody(remote.body); setVersion(remote.version); setSaveState("saved");
          }
        }
      }
      if (conversationId) {
        const result = await api<{ messages: Message[] }>(`/api/conversations/${conversationId}`);
        setMessages(result.messages);
      }
    } catch (cause) { setErrorText(cause instanceof Error ? cause.message : "重新整理同步資料失敗"); }
  }

  async function saveDraftAsCopy() {
    if (!selectedNote || !workspaceId) return;
    const path = window.prompt("另存草稿路徑", selectedNote.path.replace(/\.md$/i, "-draft.md"));
    if (!path) return;
    try {
      const result = await api<{ note: Note }>("/api/notes", { method: "POST", body: JSON.stringify({ workspaceId, path, body: draft }) });
      setNotes((current) => [...current, result.note].sort((a, b) => a.path.localeCompare(b.path)));
      setNoteId(result.note.id); setDraft(result.note.body); setSavedBody(result.note.body); setVersion(result.note.version); setSaveState("saved"); setErrorText("");
    } catch (cause) { setErrorText(cause instanceof Error ? cause.message : "另存副本失敗"); }
  }

  async function renameOrMoveNote() {
    if (!selectedNote) return;
    const path = window.prompt("重新命名或移動筆記（保留 .md）", selectedNote.path);
    if (!path?.trim() || path === selectedNote.path) return;
    try {
      const result = await api<{ note: Note }>(`/api/notes/${selectedNote.id}`, {
        method: "PUT", body: JSON.stringify({ path, body: draft, version })
      });
      setNotes((current) => current.map((note) => note.id === result.note.id ? result.note : note).sort((a, b) => a.path.localeCompare(b.path)));
      setDraft(result.note.body); setSavedBody(result.note.body); setVersion(result.note.version); setSaveState("saved");
    } catch (cause) {
      const failure = cause as Error & { status?: number; current?: Note };
      if (failure.status === 409) setSaveState("conflict");
      setErrorText(failure.message);
    }
  }

  async function deleteNote() {
    if (!selectedNote || !window.confirm(`確定刪除「${selectedNote.path}」？此操作無法復原。`)) return;
    if (dirty && !(await saveNote())) return;
    try {
      await api<{ ok: true }>(`/api/notes/${selectedNote.id}`, { method: "DELETE" });
      const remaining = notes.filter((note) => note.id !== selectedNote.id);
      setNotes(remaining);
      if (remaining[0]) selectNote(remaining[0]);
      else { setNoteId(""); setDraft(""); setSavedBody(""); setVersion(0); }
    } catch (cause) { setErrorText(cause instanceof Error ? cause.message : "刪除筆記失敗"); }
  }

  async function requestNoteProposal() {
    if (!selectedNote || dirty || saveState !== "saved") return;
    const instruction = window.prompt("描述你希望 AI 如何修改這一頁。筆記正文會傳送給所選模型作為提案上下文。");
    if (!instruction?.trim()) return;
    setProposalBusy(true); setErrorText("");
    try {
      const result = await api<{ body: string; version: number }>(`/api/notes/${selectedNote.id}/proposal`, {
        method: "POST", body: JSON.stringify({ instruction, conversationId: selectedConversation?.id, version })
      });
      setProposal({ base: draft, body: result.body, version: result.version });
    } catch (cause) { setErrorText(cause instanceof Error ? cause.message : "AI 提案失敗"); }
    finally { setProposalBusy(false); }
  }

  async function applyNoteProposal() {
    if (!selectedNote || !proposal) return;
    try {
      const result = await api<{ note: Note }>(`/api/notes/${selectedNote.id}`, {
        method: "PUT", body: JSON.stringify({ body: proposal.body, version: proposal.version })
      });
      setNotes((current) => current.map((note) => note.id === result.note.id ? result.note : note));
      setDraft(result.note.body); setSavedBody(result.note.body); setVersion(result.note.version); setSaveState("saved"); setProposal(null);
    } catch (cause) {
      const failure = cause as Error & { status?: number; current?: Note };
      if (failure.status === 409) { setSaveState("conflict"); setProposal(null); }
      setErrorText(failure.message);
    }
  }

  function openWikiTarget(target: string) {
    const note = notes.find((item) => item.title.toLowerCase() === target.toLowerCase() || item.path.toLowerCase() === `${target.toLowerCase()}.md`);
    if (note) selectNote(note);
    else if (window.confirm(`「${target}」尚未建立。現在建立？`)) {
      void api<{ note: Note }>("/api/notes", { method: "POST", body: JSON.stringify({ workspaceId, path: `${target}.md`, body: `# ${target}\n\n` }) })
        .then(({ note: created }) => { setNotes((current) => [...current, created].sort((a, b) => a.path.localeCompare(b.path))); selectNote(created); })
        .catch((cause: unknown) => setErrorText(cause instanceof Error ? cause.message : "建立頁面失敗"));
    }
  }

  const visibleNotes = notes.filter((note) => `${note.path} ${note.title} ${note.body}`.toLowerCase().includes(query.toLowerCase()));
  const workspaceConversations = conversations.filter((conversation) => conversation.workspace_id === workspaceId);
  const visibleModels = modelCatalog.filter((model) => `${model.name} ${model.id}`.toLowerCase().includes(modelQuery.toLowerCase()));

  if (loading) return <main className="loading-screen"><div className="loading-mark">W</div><span>正在整理你的工作區</span></main>;
  if (errorText.includes("Access") || errorText.includes("401")) return <main className="auth-screen"><span className="eyebrow">PRIVATE WORKSPACE</span><h1>請透過 Cloudflare Access 登入</h1><p>此工作區只允許已設定的信箱使用。使用 Access 重新驗證後即可繼續。</p><button className="primary-button" onClick={redirectToAccess}>前往 Access 登入</button></main>;

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Workspace Notes 首頁"><span className="brand-mark">W</span><span>FIELDNOTES<span className="brand-subtitle">PRIVATE WORKSPACE</span></span></a>
        <div className="workspace-switcher">
          <span className="eyebrow">CURRENT SPACE</span>
          <select aria-label="切換工作區" value={workspaceId} onChange={(event) => { const nextWorkspaceId = event.target.value; void (async () => { if (dirty && !(await saveNote())) return; setWorkspaceId(nextWorkspaceId); setConversationId(""); })(); }}>
            <option value="">選擇工作區</option>
            {bootstrap?.workspaces.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
          </select>
        </div>
        <div className="topbar-actions">
          <button className="settings-entry" onClick={() => { setCredentialKeys({ openrouter: "", tavily: "" }); setSettingsOpen(true); setSettingsError(""); setSettingsNotice(""); }}>AI 設定</button>
          <span className={`connection ${online ? "is-online" : "is-offline"}`}><i />{online ? "已連線" : "需連線使用"}</span>
          <span className="avatar" title={bootstrap?.identity.email}>{bootstrap?.identity.email.slice(0, 1).toUpperCase()}</span>
        </div>
      </header>
      {!online && <div className="offline-banner">目前無網路連線。此工作區不提供離線讀取或編輯，恢復連線後請重新整理以載入最新資料。</div>}

      {settingsOpen ? (
        <section className="settings-screen">
          <div className="settings-topline"><button className="settings-back" onClick={() => { setCredentialKeys({ openrouter: "", tavily: "" }); setSettingsOpen(false); }}>← 返回工作區</button><span className="eyebrow">PERSONAL AI WORKSPACE</span></div>
          <div className="settings-intro"><div><span className="eyebrow">PREFERENCES & PROVIDERS</span><h1>AI 設定</h1><p>憑證會以加密形式儲存在你的私人帳戶，可跨裝置同步。聊天生成偏好儲存後立即生效。</p></div><span className="settings-index">01 <i>/</i> SETTINGS</span></div>
          {settingsError && <div className="settings-message error" role="alert">{settingsError}</div>}
          {settingsNotice && <div className="settings-message success" role="status">{settingsNotice}</div>}
          <div className="settings-grid">
            <section className="settings-card provider-card">
              <div className="settings-card-heading"><span className="eyebrow">01 / PROVIDERS</span><h2>供應商 Key</h2><p>OpenRouter 為必要項目；Tavily 僅在啟用網路搜尋時使用。</p></div>
              {!bootstrap?.settings.encryptionConfigured && <div className="settings-warning">部署尚未設定 <code>USER_SETTINGS_ENCRYPTION_KEY</code>，目前不能安全儲存憑證。設定此 Worker secret 後重新載入。</div>}
              {(["openrouter", "tavily"] as const).map((provider) => {
                const status = bootstrap?.settings.credentials[provider];
                const label = provider === "openrouter" ? "OpenRouter" : "Tavily";
                return <div className="provider-row" key={provider}>
                  <div className="provider-title"><div><h3>{label}</h3><span className={`credential-state ${status?.valid ? "is-valid" : status?.configured ? "is-configured" : ""}`}><i />{status?.valid ? "已設定並驗證" : status?.configured ? "已設定，需重新測試" : "尚未設定"}</span></div>{status?.configured && <span className="credential-mask" aria-label="Key 已遮罩">{status.masked}</span>}</div>
                  <div className="credential-entry"><input aria-label={`${label} API Key`} type="password" autoComplete="new-password" value={credentialKeys[provider]} onChange={(event) => setCredentialKeys((current) => ({ ...current, [provider]: event.target.value }))} placeholder={status?.configured ? "輸入新 Key 以取代目前設定" : `貼上 ${label} API Key`} /><button className="primary-button" disabled={credentialBusy !== "" || !bootstrap?.settings.encryptionConfigured || !credentialKeys[provider].trim()} onClick={() => void saveCredential(provider)}>{credentialBusy === provider ? "驗證中…" : "儲存並測試"}</button></div>
                  {provider === "tavily" && <p className="provider-help">測試會執行一筆最小搜尋請求，可能消耗 Tavily 搜尋額度。</p>}
                  {status?.configured && <button className="text-danger" onClick={() => void deleteCredential(provider)}>刪除已儲存的 {label} Key</button>}
                </div>;
              })}
            </section>

            <section className="settings-card model-card">
              <div className="settings-card-heading"><span className="eyebrow">02 / NEW CONVERSATIONS</span><h2>模型與新對話預設</h2><p>只套用至之後建立的對話；每段既有對話的模型和檢索設定不會被改寫。</p></div>
              <div className="model-toolbar"><label className="settings-field"><span>搜尋 OpenRouter 模型目錄</span><input value={modelQuery} onChange={(event) => setModelQuery(event.target.value)} placeholder="模型名稱或 ID" /></label><button className="secondary-button" onClick={() => void refreshModelCatalog()} disabled={!bootstrap?.settings.credentials.openrouter.configured || modelLoading}>{modelLoading ? "載入中…" : "重新載入目錄"}</button></div>
              {modelError && <div className="settings-inline-error" role="status">{modelError}<button onClick={() => void refreshModelCatalog()}>重試</button></div>}
              {!bootstrap?.settings.credentials.openrouter.configured && <p className="settings-empty">先設定並測試 OpenRouter Key，即可載入完整模型目錄。已儲存的預設模型仍會保留。</p>}
              {modelLoading && <p className="settings-empty">正在載入供應商模型目錄…</p>}
              {!modelLoading && modelCatalog.length > 0 && <div className="model-list" role="listbox" aria-label="選擇新對話預設模型">{visibleModels.slice(0, 120).map((model) => <button type="button" role="option" aria-selected={settingsDraft?.defaultModel === model.id} className={`model-option ${settingsDraft?.defaultModel === model.id ? "selected" : ""}`} key={model.id} onClick={() => setSettingsDraft((current) => current ? { ...current, defaultModel: model.id } : current)}><span className="model-option-title"><b>{model.name}</b><code>{model.id}</code></span><span className="model-metadata">{model.contextLength ? `${model.contextLength.toLocaleString()} context` : "context 未提供"}<small>輸入 {model.pricing.input ?? "未提供"} · 輸出 {model.pricing.output ?? "未提供"}（每 token）</small></span><i>{settingsDraft?.defaultModel === model.id ? "已選" : "選取"}</i></button>)}</div>}
              {!modelLoading && modelCatalog.length > 0 && !visibleModels.length && <p className="settings-empty">找不到符合的模型。</p>}
              {settingsDraft && <div className="default-toggles"><label className="settings-toggle"><span><b>新對話預設參照筆記</b><small>只會搜尋對話工作區及你選擇的來源。</small></span><input type="checkbox" checked={settingsDraft.notesEnabled} onChange={(event) => setSettingsDraft({ ...settingsDraft, notesEnabled: event.target.checked })} /></label><label className="settings-toggle"><span><b>新對話預設網路搜尋</b><small>{bootstrap?.settings.credentials.tavily.configured ? "透過 Tavily 搜尋公開網頁。" : "需先設定並測試 Tavily Key。"}</small></span><input type="checkbox" checked={settingsDraft.webEnabled} disabled={!bootstrap?.settings.credentials.tavily.configured} onChange={(event) => setSettingsDraft({ ...settingsDraft, webEnabled: event.target.checked })} /></label></div>}
            </section>

            {settingsDraft && <section className="settings-card generation-card">
              <div className="settings-card-heading"><span className="eyebrow">03 / CHAT GENERATION</span><h2>聊天生成偏好</h2><p>Temperature、輸出上限和自訂指示會套用於所有新舊聊天，不會影響 AI 筆記提案。</p></div>
              <div className="generation-controls"><label className="settings-field"><span>Temperature <b>{settingsDraft.temperature.toFixed(2)}</b></span><input type="range" min="0" max="2" step="0.05" value={settingsDraft.temperature} onChange={(event) => setSettingsDraft({ ...settingsDraft, temperature: Number(event.target.value) })} /><small>較低值偏向穩定，較高值增加回答變化。</small></label><label className="settings-field"><span>輸出 token 上限</span><input type="number" min="1" max="8192" step="1" value={settingsDraft.maxTokens} onChange={(event) => setSettingsDraft({ ...settingsDraft, maxTokens: Number(event.target.value) })} /><small>服務端會依模型支援的輸出上限再次限制。</small></label></div>
              <label className="settings-field instruction-field"><span>自訂聊天系統指示 <b>{settingsDraft.systemInstructions.length} / 4000</b></span><textarea maxLength={4000} rows={6} value={settingsDraft.systemInstructions} onChange={(event) => setSettingsDraft({ ...settingsDraft, systemInstructions: event.target.value })} placeholder="例如：回答時先給結論，再列出可執行步驟。" /><small>這些指示會附加在服務端安全、檢索與引用規則之後，不會取代它們。</small></label>
              <div className="settings-actions"><button className="primary-button" onClick={() => void saveSettings()}>儲存偏好</button></div>
            </section>}
          </div>
        </section>
      ) : !workspaceId ? (
        <section className="welcome-screen">
          <div className="welcome-copy"><span className="eyebrow">A QUIETER PLACE TO THINK</span><h1>讓想法有個<br /><em>安放的地方。</em></h1><p>以 Markdown 保存專案知識，並在同一個工作區延續 AI 對話。內容私有，隨裝置重新整理同步。</p>{errorText && <div className="notice" role="alert">{errorText}</div>}<button className="primary-button" disabled={creatingWorkspace} onClick={() => void createWorkspace()}>{creatingWorkspace ? "建立中…" : "建立第一個工作區"} <span>↗</span></button></div>
          <div className="welcome-art" aria-hidden="true"><div className="paper paper-back">01 / NOTES</div><div className="paper paper-front"><span>WORKSPACE</span><b>Ideas<br />become<br /><i>visible.</i></b><small>MARKDOWN · MEMORY · CHAT</small></div><div className="art-stamp">01</div></div>
          <footer className="welcome-footer">私人工作區 <span>·</span> Markdown 優先 <span>·</span> 由你掌握脈絡</footer>
        </section>
      ) : (
        <div className="workspace-layout">
          <aside className={`files-panel panel ${mobilePanel === "files" ? "mobile-active" : ""}`}>
            <div className="panel-heading"><div><span className="eyebrow">YOUR LIBRARY</span><h2>檔案</h2></div><button className="icon-button" onClick={() => void createNote()} disabled={creatingNote} aria-label="新增筆記">＋</button></div>
            <label className="search-box"><span>⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜尋頁面…" /></label>
            <div className="file-list" role="list">
              {visibleNotes.map((note) => {
                const depth = note.path.split("/").length - 1;
                return <button role="listitem" key={note.id} className={`file-item ${note.id === noteId ? "selected" : ""}`} style={{ paddingLeft: `${14 + depth * 15}px` }} onClick={() => { void selectNote(note); setMobilePanel("edit"); }}>
                  <span className="file-glyph">{depth ? "↳" : "#"}</span><span className="file-copy"><b>{note.title}</b><small>{note.path}</small></span>
                </button>;
              })}
              {!visibleNotes.length && <p className="empty-hint">{query ? "沒有符合的頁面" : "這個工作區還很安靜。"}</p>}
            </div>
            <div className="side-tools">
              <label className="tool-row import-label"><span>⇧</span><span>匯入 Markdown ZIP</span><input type="file" accept=".zip,application/zip" onChange={(event) => void handleImport(event.target.files?.[0])} /></label>
              <button className="tool-row" onClick={() => void download(`/api/workspaces/${workspaceId}/export.zip`)}><span>↓</span><span>匯出筆記 ZIP</span></button>
              <button className="tool-row" onClick={() => void download(`/api/workspaces/${workspaceId}/chats.json`)}><span>⌘</span><span>匯出聊天 JSON</span></button>
            </div>
            <div className="workspace-card"><span className="workspace-dot" /><span><b>{selectedWorkspace?.name}</b><small>{notes.length} 個 Markdown 頁面</small></span><button title="新增工作區" onClick={() => void createWorkspace()}>＋</button></div>
          </aside>

          <section className={`editor-panel panel ${mobilePanel === "edit" ? "mobile-active" : ""}`}>
            <div className="editor-heading">
              <div className="breadcrumbs"><span>{selectedWorkspace?.name}</span><b>/</b><strong>{selectedNote?.path ?? "新工作區"}</strong></div>
              <div className="editor-actions">
                <span className={`save-indicator ${saveState}`}><i />{saveState === "saving" ? "儲存中" : saveState === "conflict" ? "有版本衝突" : saveState === "error" ? "未儲存" : "已同步"}</span>
                <div className="segmented"><button className={mode === "edit" ? "active" : ""} onClick={() => setMode("edit")}>編輯</button><button className={mode === "preview" ? "active" : ""} onClick={() => setMode("preview")}>預覽</button></div>
                {selectedNote && <details className="note-menu"><summary aria-label="筆記操作">···</summary><button onClick={() => void renameOrMoveNote()}>重新命名／移動</button><button className="danger-action" onClick={() => void deleteNote()}>刪除頁面</button></details>}
              </div>
            </div>
            {errorText && <div className={`notice ${saveState === "conflict" ? "warning" : ""}`} role="status"><span>{errorText}</span>{saveState === "conflict" && <div className="notice-actions"><button onClick={() => { const current = notes.find((note) => note.id === noteId); if (current) { setDraft(current.body); setSavedBody(current.body); setVersion(current.version); setSaveState("saved"); setErrorText(""); } }}>重新載入</button><button onClick={() => void saveDraftAsCopy()}>另存草稿</button></div>}</div>}
            {proposal && <div className="proposal-overlay" role="dialog" aria-modal="true" aria-labelledby="proposal-title"><section className="proposal-dialog"><header><div><span className="eyebrow">REVIEW BEFORE APPLY</span><h2 id="proposal-title">AI 筆記修改提案</h2><p>逐行檢視差異；確認後才會寫入並建立新版本。</p></div><button className="icon-button" onClick={() => setProposal(null)} aria-label="關閉差異">×</button></header><pre className="proposal-diff">{diffPreview(proposal.base, proposal.body).map((line, index) => <span className={`diff-${line.kind}`} key={`${index}-${line.kind}`}>{line.kind === "added" ? "+ " : line.kind === "removed" ? "− " : "  "}{line.text || " "}{"\n"}</span>)}</pre><footer><button onClick={() => setProposal(null)}>取消提案</button><button className="primary-button" onClick={() => void applyNoteProposal()}>確認套用</button></footer></section></div>}
            {importBusy && <div className="notice">正在檢查 {importName}…</div>}
            {importPreview && <div className="import-review"><div><b>匯入預覽：{importName}</b><span>{importPreview.length} 個 Markdown 檔，{importPreview.filter((item) => item.conflict).length} 個路徑衝突</span>{importSkipped > 0 && <span className="attachment-warning">另有 {importSkipped} 個非 Markdown 檔案（含附件）不會匯入，筆記中的附件連結將保留但可能無法顯示。</span>}</div><ul>{importPreview.filter((item) => item.conflict).slice(0, 5).map((item) => <li key={item.path}>{item.path}</li>)}</ul><div className="import-actions"><button onClick={() => setImportPreview(null)}>取消</button><button className="primary-button" onClick={() => void applyImport()} disabled={importBusy}>確認匯入</button></div></div>}
            {selectedNote ? <>
              {mode === "edit" ? <textarea className="markdown-editor" aria-label="Markdown 原始碼" value={draft} onChange={(event) => setDraft(event.target.value)} spellCheck={false} /> : <article className="markdown-preview"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ href, children, ...props }) => href?.startsWith("wiki:") ? <a {...props} href={href} onClick={(event) => { event.preventDefault(); openWikiTarget(decodeURIComponent(href.slice(5))); }}>{children}</a> : <a {...props} href={href} target="_blank" rel="noreferrer">{children}</a> }}>{wikiMarkdown(draft)}</ReactMarkdown></article>}
              <div className="backlinks"><span className="eyebrow">LINKED MENTIONS</span><b>反向連結</b>{backlinks.length ? backlinks.map((backlink) => <button key={backlink.id} onClick={() => { const target = notes.find((item) => item.id === backlink.id); if (target) void selectNote(target); }}>{backlink.title}<small>{backlink.path}</small></button>) : <small>還沒有其他頁面連結到這裡</small>}{markdownTags(draft).length > 0 && <div className="tag-list">{markdownTags(draft).map((tag) => <button key={tag} onClick={() => setQuery(`#${tag}`)}>#{tag}</button>)}</div>}</div>
              <div className="editor-footnote"><span>MARKDOWN SOURCE</span><span>V{version}</span><span>{dirty ? "草稿等待儲存" : "版本已同步"}</span><button title={!bootstrap?.settings.credentials.openrouter.configured ? "請先前往 AI 設定完成 OpenRouter 設定" : undefined} onClick={() => void requestNoteProposal()} disabled={dirty || saveState !== "saved" || proposalBusy || !bootstrap?.settings.credentials.openrouter.configured}>{proposalBusy ? "提案產生中…" : bootstrap?.settings.credentials.openrouter.configured ? "✳ AI 修改提案" : "設定 OpenRouter 後可用"}</button></div>
            </> : <div className="empty-editor"><span>✳</span><h2>從一頁開始</h2><p>在左側建立 Markdown 筆記，或讓 AI 對話先幫你整理思緒。</p><button className="primary-button" onClick={() => void createNote()}>建立筆記</button></div>}
          </section>

          <aside className={`chat-panel panel ${mobilePanel === "chat" ? "mobile-active" : ""}`}>
            <div className="chat-heading"><div><span className="eyebrow">THINK IT THROUGH</span><h2>對話</h2></div><button className="icon-button" onClick={() => void newConversation()} aria-label="新增對話">＋</button></div>
            <div className="conversation-picker"><select value={conversationId} onChange={(event) => setConversationId(event.target.value)} aria-label="選擇聊天"><option value="">選擇或開始對話</option>{workspaceConversations.map((conversation) => <option key={conversation.id} value={conversation.id}>{conversation.title}</option>)}</select><button onClick={() => void newConversation()}>新對話</button></div>
            {selectedConversation ? <>
              <div className="conversation-actions"><span title={selectedConversation.title}>{selectedConversation.title}</span><details><summary aria-label="對話操作">···</summary><button onClick={() => void renameConversation()}>重新命名對話</button><button className="danger-action" onClick={() => void deleteConversation()}>刪除對話</button></details></div>
              <div className="chat-settings">
                <label><span>模型</span><select value={selectedConversation.model} onChange={(event) => void updateConversation({ model: event.target.value })}>{!modelCatalog.some((model) => model.id === selectedConversation.model) && <option value={selectedConversation.model}>{selectedConversation.model}（目錄尚未載入）</option>}{modelCatalog.map((model) => <option key={model.id} value={model.id}>{model.name} · {model.id}</option>)}</select></label>
                <label className="toggle-row"><span><b>參照工作區筆記</b><small>搜尋結果會附上引用片段</small></span><input type="checkbox" checked={Boolean(selectedConversation.notes_enabled)} onChange={(event) => void updateConversation({ notesEnabled: event.target.checked })} /></label>
                {selectedConversation.notes_enabled === 1 && bootstrap?.workspaces.filter((workspace) => workspace.id !== workspaceId).length ? <details className="source-picker"><summary>額外來源工作區 ({selectedSources.length})</summary>{bootstrap.workspaces.filter((workspace) => workspace.id !== workspaceId).map((workspace) => <label key={workspace.id}><input type="checkbox" checked={selectedSources.includes(workspace.id)} onChange={(event) => setSelectedSources((current) => event.target.checked ? [...current, workspace.id] : current.filter((item) => item !== workspace.id))} onBlur={() => void updateConversation({})} />{workspace.name}</label>)}<button onClick={() => void updateConversation({})}>套用來源</button></details> : null}
                <label className="toggle-row"><span><b>網路搜尋</b><small>{bootstrap?.settings.credentials.tavily.configured ? "透過 Tavily 搜尋公開網頁" : "需先前往 AI 設定完成 Tavily 設定"}</small></span><input type="checkbox" checked={Boolean(selectedConversation.web_enabled)} disabled={!bootstrap?.settings.credentials.tavily.configured && !selectedConversation.web_enabled} onChange={(event) => void updateConversation({ webEnabled: event.target.checked })} /></label>
              </div>
              <div className="message-list">
                {!messages.length && <div className="chat-empty"><span>✳</span><b>從一個問題開始</b><p>筆記檢索與網路搜尋預設關閉，開啟後才會納入這段對話。</p></div>}
                {messages.map((message, index) => <article className={`message ${message.role}`} key={message.id}><span className="message-role">{message.role === "user" ? "YOU" : "ASSISTANT"}</span><div className="message-body"><ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content || (chatLoading ? "思考中…" : "")}</ReactMarkdown></div>{message.role === "assistant" && !chatLoading && messages[index - 1]?.role === "user" && <button className="retry-button" onClick={() => void sendMessage(undefined, messages[index - 1]!.content)}>重新產生 ↻</button>}{parseSources(message.sources).length > 0 && <div className="citation-list"><b>引用來源</b>{parseSources(message.sources).map((source, sourceIndex) => <a key={`${source.type}-${sourceIndex}`} href={source.url ?? (source.noteId ? `#note-${source.noteId}` : undefined)} onClick={source.noteId ? (event) => { event.preventDefault(); const note = notes.find((item) => item.id === source.noteId); if (note) { selectNote(note); setMobilePanel("edit"); } } : undefined} target={source.url ? "_blank" : undefined} rel="noreferrer"><span>{source.type === "note" ? "N" : "W"}{sourceIndex + 1}</span><span>{source.title}<small>{source.path ?? source.url}</small></span></a>)}</div>}</article>)}
                <div ref={messagesEnd} />
              </div>
              {chatError && <div className="chat-error" role="status"><span>{chatError}</span>{!chatLoading && messages.some((message) => message.role === "user") && <button onClick={() => { const lastUser = [...messages].reverse().find((message) => message.role === "user"); if (lastUser) void sendMessage(undefined, lastUser.content); }}>重試上一則</button>}</div>}
              <form className="chat-composer" onSubmit={(event) => void sendMessage(event)}><textarea value={chatInput} onChange={(event) => setChatInput(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void sendMessage(); } }} placeholder="寫下你正在思考的事…" rows={2} /><div><span>ENTER 傳送 · SHIFT + ENTER 換行</span>{chatLoading && <button className="stop-button" type="button" onClick={() => void stopChat()}>停止</button>}<button className="send-button" type="submit" disabled={chatLoading || !chatInput.trim()} aria-label="傳送訊息">↑</button></div></form>
            </> : <div className="chat-no-selection"><span>✳</span><p>選擇對話，或建立新對話來整理想法。</p>{!bootstrap?.settings.credentials.openrouter.configured && <small>尚未設定 OpenRouter。前往「AI 設定」輸入並測試 Key 後即可聊天。</small>}</div>}
            <div className="chat-footer"><span>AI CONTEXT IS ALWAYS YOUR CHOICE</span><button onClick={() => void refreshWorkspace()} title="重新整理同步資料">↻</button></div>
          </aside>
          <nav className="mobile-nav" aria-label="工作區面板"><button className={mobilePanel === "files" ? "active" : ""} onClick={() => setMobilePanel("files")}>▤<span>檔案</span></button><button className={mobilePanel === "edit" ? "active" : ""} onClick={() => setMobilePanel("edit")}>▧<span>編輯</span></button><button className={mobilePanel === "chat" ? "active" : ""} onClick={() => setMobilePanel("chat")}>✳<span>聊天</span></button></nav>
        </div>
      )}
    </main>
  );
}

export default App;
