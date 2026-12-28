import { buildNoteTree } from "./utils";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation, Message, Note } from "./types";
import { searchCompleteNotes } from "./note-search";
import { useRestorePreparation } from "./useRestorePreparation";
import { useApp } from "./useApp";

vi.mock("../ui/toast", () => ({ useToast: () => toast }));

const toast = vi.fn();
const first: Note = {
  id: "first", workspace_id: "workspace", path: "First.md", title: "First",
  body: "# First\n\n#canonical #legacy\n", version: 3, embedding_status: "ready"
};
const second: Note = { ...first, id: "second", path: "Second.md", title: "Second", body: "# Second\n", version: 9 };
const draft = "# First\n\nLocal draft\n";
const newer = "# First\n\nNewer edit\n";
const aliases = `---\naliases: [Alternative]\n---\n${draft}`;
const tagPage = { id: "tag-id", name: "canonical", description_md: "#method", version: 2, aliases: ["legacy"], use_count: 1 };
let semanticEnabled = true;
let semanticStatus: "pending" | "failed" | "ready" = "ready";
let indexStatusRequests: string[] = [];
let indexedNotes = new Map<string, Note>();
let indexStatusValue: "pending" | "failed" | "ready" = "ready";
let indexStatusSequence: Array<"pending" | "failed" | "ready"> = [];
let noteConversationDeferred: ReturnType<typeof deferredResponse> | null = null;
let chatConversationDeferred: ReturnType<typeof deferredResponse> | null = null;
let chatResponseDeferred: ReturnType<typeof deferredResponse> | null = null;
let chatStreamController: ReadableStreamDefaultController<Uint8Array> | null = null;
let chatRequestId = "";
let chatConversations = new Map<string, Conversation>();
let chatHistory = new Map<string, Message[]>();
let chatHistoryDeferred = new Map<string, Array<ReturnType<typeof deferredResponse>>>();
let frameCallbacks: FrameRequestCallback[] = [];

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("useApp explicit note saves", () => {
  const dialogs = {
    choose: vi.fn<Parameters<typeof useApp>[0]["choose"]>(),
    confirm: vi.fn<Parameters<typeof useApp>[0]["confirm"]>(),
    prompt: vi.fn<Parameters<typeof useApp>[0]["prompt"]>()
  };
  const list = vi.fn<() => Response | Promise<Response>>();
  const put = vi.fn<(body: { body: string; version: number; path?: string }) => Response | Promise<Response>>();
  const preflight = vi.fn<(body: { body: string; version: number }) => Response | Promise<Response>>();
  const fetchMock = vi.fn(async (path: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST" && path === "/api/notes") {
      const created = { ...first, id: "new", path: "New.md", body: "# New\n\n", title: "New", version: 1 };
      list.mockImplementation(() => Response.json({ notes: [first, second, created] }));
      return Response.json({ note: created });
    }
    if (init?.method === "POST" && path === "/api/conversations") {
      if (chatConversationDeferred) return chatConversationDeferred.promise;
      const payload = JSON.parse(String(init.body)) as { workspaceId: string; noteId?: string };
      const conversation: Conversation = { id: "created-chat", workspace_id: payload.workspaceId, note_id: payload.noteId,
        title: "筆記對話", model: "test-model", notes_enabled: 0, web_enabled: 0 };
      chatConversations.set(conversation.note_id ?? conversation.id, conversation);
      return Response.json({ conversation });
    }
    if (init?.method === "POST" && path === "/api/chat") {
      chatRequestId = (JSON.parse(String(init.body)) as { requestId: string }).requestId;
      if (chatResponseDeferred) return chatResponseDeferred.promise;
      throw new Error("Unexpected chat request without a configured response");
    }
    if (init?.method === "PUT" && path === "/api/notes/first") return put(JSON.parse(String(init.body)));
    if (init?.method === "POST" && path === "/api/notes/first/wiki-impact") return preflight(JSON.parse(String(init.body)));
    if (init?.method && init.method !== "GET") throw new Error(`Unexpected ${init.method} ${path}`);
    if (path === "/api/bootstrap") return Response.json({
      identity: { email: "test@example.com", cacheScope: "test-cache-scope" },
      workspaces: [{ id: "workspace", name: "Test", description: "" }, { id: "other", name: "Other", description: "" }], conversations: [],
      settings: { credentials: { openrouter: { configured: false } }, preferences: {} }
    });
    if (path === "/api/workspaces/workspace/notes") return list();
    if (path === "/api/workspaces/other/notes") return Response.json({ notes: [] });
    if (path.includes("/notes/index-status?")) {
      indexStatusRequests.push(path);
      const ids = new URL(`https://local${path}`).searchParams.get("ids")?.split(",") ?? [];
      const statusValue = indexStatusSequence.shift() ?? indexStatusValue;
      return Response.json({ notes: ids.flatMap((id) => {
        const note = indexedNotes.get(id);
        return note ? [{ id: note.id, version: note.version, embedding_status: statusValue }] : [];
      }) });
    }
    if (path === "/api/workspaces/workspace/tags") return Response.json({ tags: [tagPage], index: { status: "ready", indexed: 2, total: 2 } });
    if (path === "/api/workspaces/other/tags") return Response.json({ tags: [], index: { status: "ready", indexed: 0, total: 0 } });
    if (path.startsWith("/api/workspaces/other/tag-targets?")) return Response.json({ enabled: false, status: "ready", indexed: 0, total: 0, targets: [], next_cursor: null });
    if (path.includes("/tag-targets/resolve?")) {
      const key = new URL(`https://local${path}`).searchParams.get("key");
      if (key === "same") return Response.json({ enabled: semanticEnabled, status: semanticStatus, resolution: "ambiguous", key,
        candidates: [{ id: first.id, path: first.path, title: first.title }, { id: second.id, path: second.path, title: second.title }] });
      if (key === "first-note") return Response.json({ enabled: semanticEnabled, status: semanticStatus, resolution: "note", key,
        note: { id: first.id, path: first.path, title: first.title } });
      if (key === "canonical" || key === "legacy") return Response.json({ enabled: semanticEnabled, status: semanticStatus, resolution: "tag", key,
        tag: { id: "tag-id", name: "canonical" } });
      return Response.json({ enabled: semanticEnabled, status: semanticStatus, resolution: "missing", key });
    }
    if (path.includes("/tag-targets/tag/tag-id/notes")) return Response.json({ enabled: semanticEnabled, status: semanticStatus, notes: [
      { id: second.id, path: second.path, title: second.title, version: second.version, matched_labels: "#legacy", occurrences: 2 }
    ], next_cursor: null });
    if (path.includes("/tag-targets/note/first/notes")) return Response.json({ enabled: semanticEnabled, status: semanticStatus, notes: [
      { id: second.id, path: second.path, title: second.title, version: second.version, matched_labels: "#first-note", occurrences: 1 }
    ], next_cursor: null });
    if (path.startsWith("/api/workspaces/workspace/tag-targets?")) return Response.json({ enabled: semanticEnabled, status: semanticStatus, indexed: 2, total: 2, targets: [
      { kind: "note", id: first.id, name: first.title, aliases: ["first-note"], use_count: 1,
        note: { id: first.id, path: first.path, title: first.title } },
      { kind: "tag", id: "tag-id", name: "canonical", aliases: ["legacy"], use_count: 1, admin_tag_ids: ["tag-id"] }
    ], next_cursor: null });
    if (path.startsWith("/api/workspaces/workspace/tags/tag-id/notes")) return Response.json({
      notes: [{ id: first.id, path: first.path, title: first.title, version: first.version, matched_labels: "legacy", occurrences: 2 }],
      hasMore: false, nextCursor: null
    });
    if (path.startsWith("/api/conversations/")) {
      const id = decodeURIComponent(path.slice("/api/conversations/".length).split("?")[0]!);
      const conversation = [...chatConversations.values()].find((item) => item.id === id);
      const pending = chatHistoryDeferred.get(id)?.shift();
      if (pending) return pending.promise;
      return Response.json({ conversation, messages: chatHistory.get(id) ?? [], usage: [], page: { hasOlder: false, olderCursor: null } });
    }
    if (path.endsWith("/conversation")) {
      if (noteConversationDeferred) return noteConversationDeferred.promise;
      const noteId = path.split("/")[3] ?? "";
      return Response.json({ conversation: chatConversations.get(noteId) ?? null });
    }
    if (path.endsWith("/backlinks")) return Response.json({ backlinks: [] });
    throw new Error(`Unexpected GET ${path}`);
  });
  const mutations = () => fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== "GET");
  const noteListRequests = () => fetchMock.mock.calls.filter(([path]) => path === "/api/workspaces/workspace/notes").length;
  const viewStorage = new Map<string, string>();
  let app: ReturnType<typeof useApp>;
  let root: Root;
  let container: HTMLElement;
  let browser: EventTarget & { document: EventTarget; matchMedia: (query: string) => { matches: boolean };
    location: { pathname: string; search: string; hash: string }; history: { state: unknown; go: ReturnType<typeof vi.fn> };
    sessionStorage: { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void } };

  const preview = {};
  let preparation: ReturnType<typeof useRestorePreparation>;

  function Harness() {
    app = useApp(dialogs);
    preparation = useRestorePreparation(app, preview, false);
    return null;
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    viewStorage.clear();
    semanticEnabled = true;
    semanticStatus = "ready";
    indexStatusRequests = [];
    indexedNotes = new Map();
    indexStatusValue = "ready";
    indexStatusSequence = [];
    noteConversationDeferred = null;
    chatConversationDeferred = null;
    chatResponseDeferred = null;
    chatStreamController = null;
    chatRequestId = "";
    chatConversations = new Map();
    chatHistory = new Map();
    chatHistoryDeferred = new Map();
    frameCallbacks = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frameCallbacks.push(callback); return frameCallbacks.length; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { frameCallbacks[id - 1] = () => {}; });
    dialogs.choose.mockReset().mockResolvedValue(null);
    dialogs.prompt.mockReset().mockResolvedValue(null);
    list.mockReset().mockImplementation(() => Response.json({ notes: [first, second] }));
    put.mockReset().mockImplementation(({ body, version }) => Response.json({ note: { ...first, body, version: version + 1 } }));
    preflight.mockReset().mockImplementation(() => Response.json({ ok: true }));

    // React renders no host nodes: only the root container's event targets and document are needed.
    const document = Object.assign(new EventTarget(), { nodeType: 9, visibilityState: "visible", documentElement: { dataset: {} },
      activeElement: null as HTMLElement | null, querySelector: () => null });
    const location = { pathname: "/w/workspace", search: "", hash: "" };
    const history = {
      state: null as unknown,
      pushState(state: unknown, _title: string, path?: string | URL | null) { this.state = state; if (path) location.pathname = String(path); },
      replaceState(state: unknown, _title: string, path?: string | URL | null) { this.state = state; if (path) location.pathname = String(path); },
      go: vi.fn()
    };
    browser = Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {}, setTimeout, clearTimeout,
      matchMedia: () => ({ matches: false }), location, history, sessionStorage: {
        getItem: (key: string) => viewStorage.get(key) ?? null,
        setItem: (key: string, value: string) => { viewStorage.set(key, value); }
      } });
    container = Object.assign(new EventTarget(), {
      nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: document
    }) as unknown as HTMLElement;
    vi.stubGlobal("window", browser);
    vi.stubGlobal("document", document);
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", fetchMock);
    root = createRoot(container);
    await act(() => root.render(createElement(Harness)));
    expect(app.selectedNote?.id).toBe(first.id);
    expect(app.editorMode).toBe("preview");
  });

  async function reopenAt(pathname: string) {
    await act(() => root.unmount());
    browser.location.pathname = pathname;
    browser.history.state = null;
    root = createRoot(container);
    await act(() => root.render(createElement(Harness)));
  }

  afterEach(async () => {
    await act(() => root?.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function focusPanel(panel: "note" | "tag" | "chat" | "dialog", mobileActive = true) {
    const center = { classList: { contains: (name: string) => name === "mobile-active" && mobileActive } };
    const editor = { closest: (selector: string) => selector === ".workspace-col-mid" ? center : null };
    const focused = { closest: (selector: string) => panel === "note" && selector === ".note-editor-panel" ? editor : null };
    const testDocument = browser.document as EventTarget & {
      activeElement: HTMLElement | null; querySelector: (selector: string) => Element | null
    };
    testDocument.activeElement = focused as unknown as HTMLElement;
    testDocument.querySelector = (selector) => panel === "dialog" && selector === ".dialog-scrim" ? {} as Element : null;
  }

  it("rechecks live edits before restore without saving or clearing drafts", async () => {
    let check!: ReturnType<typeof preparation.prepareRestore>;
    await act(() => { check = preparation.prepareRestore(); });
    expect(preparation.frozen).toBe(true);
    await act(() => app.setChatInput("late draft"));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(await check).toBeNull();
    expect(preparation.frozen).toBe(false);
    expect(app.chatInput).toBe("late draft");
    await act(() => app.setChatInput(""));
    await act(async () => {
      app.setDraft(draft);
      expect(await preparation.prepareRestore()).toBeNull();
    });
    expect(app.draft).toBe(draft);
    expect(mutations()).toHaveLength(0);
  });

  it("does not submit after the old debounce interval or on same-note panel switches", async () => {
    fetchMock.mockClear();
    await act(() => app.setDraft(draft));
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    await act(() => {
      app.setEditorMode("preview");
      app.setMobilePanel("files");
    });
    await act(async () => { await app.selectNote(first); });

    expect(app.editorMode).toBe("preview");
    expect(app.mobilePanel).toBe("edit");
    expect(app.draft).toBe(draft);
    expect(app.dirty).toBe(true);
    expect(dialogs.choose).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("opens different notes in preview and keeps the current mode during same-note sync", async () => {
    await act(() => app.setEditorMode("edit"));
    await act(async () => { expect(await app.selectNote(second)).toBe(true); });
    expect(app.editorMode).toBe("preview");

    const remote = { ...first, body: "# First\n\nSynced body\n", version: first.version + 1 };
    await act(async () => { await app.selectNote(first); });
    await act(() => app.setEditorMode("edit"));
    list.mockImplementationOnce(() => Response.json({ notes: [remote, second] }));
    await act(async () => { await app.refreshWorkspace(); });

    expect(app.draft).toBe(remote.body);
    expect(app.editorMode).toBe("edit");
  });

  it("shares draft history across edits and resets on replacement or a new note", async () => {
    await act(() => app.setDraft(draft, { kind: "command" }));
    expect(app.canUndoDraft).toBe(true);
    let undone!: ReturnType<typeof app.undoDraft>;
    await act(() => { undone = app.undoDraft(); });
    expect(undone?.value).toBe(first.body);
    expect(app.canUndoDraft).toBe(false);
    expect(app.canRedoDraft).toBe(true);
    let redone!: ReturnType<typeof app.redoDraft>;
    await act(() => { redone = app.redoDraft(); });
    expect(redone?.value).toBe(draft);

    await act(() => app.setDraft("replacement", { kind: "replace" }));
    expect(app.canUndoDraft).toBe(false);
    dialogs.choose.mockResolvedValueOnce("discard");
    await act(async () => { expect(await app.selectNote(second)).toBe(true); });
    expect(app.canUndoDraft).toBe(false);
    expect(app.canRedoDraft).toBe(false);
  });

  it("searches the complete local snapshot without a search or notes request", async () => {
    expect(app.notes).toHaveLength(2);
    expect(app.noteSyncedAt).toBeGreaterThan(0);
    expect(searchCompleteNotes(app.notes, "First")).toHaveLength(1);
    fetchMock.mockClear();
    await act(() => app.setPaletteOpen(true));
    await act(() => app.setPaletteQuery("First"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });

    expect(app.searchHits.map((hit) => hit.id)).toEqual([first.id]);
    expect(noteListRequests()).toBe(0);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("/search?q="))).toBe(false);
  });

  it("waits for one expired-snapshot refresh before searching", async () => {
    const delayed = deferredResponse();
    const updated = { ...first, title: "Updated title", path: "Updated.md", body: "# Updated title\n", version: first.version + 1 };
    list.mockReset().mockImplementationOnce(() => delayed.promise).mockImplementation(() => Response.json({ notes: [updated, second] }));
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000 + 1));
    fetchMock.mockClear();
    await act(() => app.setPaletteOpen(true));
    await act(() => app.setPaletteQuery("Updated"));
    await act(async () => { await vi.advanceTimersByTimeAsync(220); for (let i = 0; i < 10; i++) await Promise.resolve(); });

    expect(noteListRequests()).toBe(1);
    expect(app.searchHits).toEqual([]);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("/search?q="))).toBe(false);

    delayed.resolve(Response.json({ notes: [updated, second] }));
    await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
    await act(() => vi.advanceTimersByTimeAsync(220));
    expect(app.searchHits.map((hit) => hit.id)).toEqual([first.id]);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("/search?q="))).toBe(false);
  });

  it("does not fetch while an expired snapshot is idle, then syncs once on note selection", async () => {
    fetchMock.mockClear();
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000 + 1));
    expect(noteListRequests()).toBe(0);

    await act(async () => { await app.selectNote(second); });
    expect(noteListRequests()).toBe(1);
    expect(fetchMock.mock.calls.some(([path]) => path === "/api/bootstrap")).toBe(false);
    expect(fetchMock.mock.calls.some(([path]) => String(path).endsWith("/conversation"))).toBe(true);
  });

  it("manual workspace sync bypasses the snapshot and performs one full network load", async () => {
    fetchMock.mockClear();
    await act(async () => { await app.refreshWorkspace(); });

    expect(noteListRequests()).toBe(1);
    expect(fetchMock.mock.calls.filter(([path]) => path === "/api/bootstrap")).toHaveLength(1);
  });

  it("ignores an older full-list response after a newer forced sync completes", async () => {
    const delayed = deferredResponse();
    const older = { ...first, body: "# First\n\nOlder response\n", version: 4 };
    const latest = { ...first, body: "# First\n\nLatest response\n", version: 5 };
    list.mockReset()
      .mockImplementationOnce(() => delayed.promise)
      .mockImplementationOnce(() => Response.json({ notes: [latest, second] }))
      .mockImplementation(() => Response.json({ notes: [first, second] }));

    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000 + 1));
    let selection!: Promise<boolean>;
    await act(async () => {
      selection = app.selectNote(second);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(list).toHaveBeenCalledTimes(1);
    await act(async () => { await app.refreshWorkspace(); });
    expect(app.draft).toBe(latest.body);

    delayed.resolve(Response.json({ notes: [older, second] }));
    await act(async () => { await selection; });
    expect(app.draft).toBe(latest.body);
    expect(app.version).toBe(latest.version);
  });

  it("checks only pending embeddings in serial batches of 50 and stops after ready", async () => {
    const pending = Array.from({ length: 51 }, (_, index) => ({ ...first,
      id: `pending-${String(index).padStart(2, "0")}`, path: `Pending/${index}.md`, title: `Pending ${index}`,
      version: index + 1, embedding_status: "pending" }));
    indexedNotes = new Map(pending.map((note) => [note.id, note]));
    list.mockImplementation(() => Response.json({ notes: pending }));

    await act(async () => { await app.refreshWorkspace(); });
    await act(async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); });
    expect(indexStatusRequests).toHaveLength(2);
    expect(indexStatusRequests.map((path) => new URL(`https://local${path}`).searchParams.get("ids")!.split(",").length)).toEqual([50, 1]);
    expect(app.notes.every((note) => note.embedding_status === "ready")).toBe(true);

    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(indexStatusRequests).toHaveLength(2);
  });

  it("pauses embedding polling in the background and confirms once on return", async () => {
    const pending = { ...first, embedding_status: "pending" };
    indexedNotes = new Map([[pending.id, pending]]);
    indexStatusValue = "pending";
    list.mockImplementation(() => Response.json({ notes: [pending, second] }));
    await act(async () => { await app.refreshWorkspace(); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(indexStatusRequests).toHaveLength(1);
    expect(app.notes.find((note) => note.id === first.id)?.embedding_status).toBe("pending");

    const testDocument = browser.document as EventTarget & { visibilityState: string };
    testDocument.visibilityState = "hidden";
    await act(async () => { testDocument.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(120_000); });
    expect(indexStatusRequests).toHaveLength(1);

    indexStatusValue = "ready";
    testDocument.visibilityState = "visible";
    await act(async () => { testDocument.dispatchEvent(new Event("visibilitychange")); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(indexStatusRequests).toHaveLength(2);
    expect(app.notes.find((note) => note.id === first.id)?.embedding_status).toBe("ready");
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(indexStatusRequests).toHaveLength(2);
  });

  it("confirms a timed-out failed index once in case background indexing finishes late", async () => {
    const pending = { ...first, embedding_status: "pending" };
    indexedNotes = new Map([[pending.id, pending]]);
    indexStatusSequence = ["failed", "ready"];
    list.mockImplementation(() => Response.json({ notes: [pending, second] }));

    await act(async () => { await app.refreshWorkspace(); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(indexStatusRequests).toHaveLength(1);
    expect(app.notes.find((note) => note.id === first.id)?.embedding_status).toBe("pending");

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(indexStatusRequests).toHaveLength(2);
    expect(app.notes.find((note) => note.id === first.id)?.embedding_status).toBe("ready");
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(indexStatusRequests).toHaveLength(2);
  });

  it("creates only once and clears the previous conversation on the new note", async () => {
    await act(() => app.setConversationId("old-chat"));
    dialogs.prompt.mockResolvedValueOnce("New.md");
    await act(async () => { await Promise.all([app.createNote(), app.createNote()]); });
    expect(dialogs.prompt).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.filter(([path]) => path === "/api/notes")).toHaveLength(1);
    expect(app.selectedNote?.id).toBe("new");
    expect(app.conversationId).toBe("");
    expect(app.editorMode).toBe("edit");
  });

  it("manually refreshes the selected note index status without reindexing", async () => {
    const failed = { ...first, embedding_status: "failed" };
    indexedNotes = new Map([[failed.id, failed]]);
    list.mockImplementation(() => Response.json({ notes: [failed, second] }));

    await act(async () => { await app.refreshWorkspace(); });
    expect(app.notes.find((note) => note.id === first.id)?.embedding_status).toBe("failed");

    await act(async () => { await app.refreshNoteIndexStatus(); });
    expect(indexStatusRequests).toHaveLength(1);
    expect(app.notes.find((note) => note.id === first.id)?.embedding_status).toBe("ready");
    expect(app.indexStatusRefreshing).toBe(false);
    expect(put).not.toHaveBeenCalled();
  });

  it("submits exactly one captured body and version on explicit save and accepts the server baseline", async () => {
    const serverBody = `${draft}\n`;
    put.mockReturnValueOnce(Response.json({ note: { ...first, body: serverBody, version: 5 } }));
    await act(async () => {
      app.setDraft(draft);
      expect(app.getDraft()).toBe(draft);
      expect(await app.saveNote()).toBe(true);
    });
    await act(async () => { await app.saveNote(); });
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(mutations()).toHaveLength(1);
    expect(put).toHaveBeenCalledExactlyOnceWith({ body: draft, version: first.version });
    expect(app).toMatchObject({ draft: serverBody, savedBody: serverBody, version: 5, dirty: false, saveState: "saved" });
  });

  it("recognizes a save already committed before an unstructured 503 response", async () => {
    const committed = { ...first, body: draft, version: first.version + 1 };
    put.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ error: "筆記已在其他裝置更新，請先重新載入。", code: "note_version_conflict", current: committed }, { status: 409 }));
    await act(() => app.setDraft(draft));
    let saving!: Promise<boolean>;
    await act(() => { saving = app.saveNote(); });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
      expect(await saving).toBe(true);
    });

    expect(put).toHaveBeenCalledTimes(2);
    expect(app).toMatchObject({ draft, savedBody: draft, version: committed.version, dirty: false, saveState: "saved" });
  });

  it("does not retry a save when the 503 contains a specific server error", async () => {
    put.mockResolvedValueOnce(Response.json({ error: "Wiki 索引尚未就緒。", code: "wiki_snapshot_unavailable" }, { status: 503 }));
    await act(() => app.setDraft(aliases));
    await act(async () => { expect(await app.saveNote()).toBe(false); });

    expect(put).toHaveBeenCalledTimes(1);
    expect(app).toMatchObject({ draft: aliases, dirty: true, saveState: "blocked", saveError: "Wiki 索引尚未就緒。" });
  });

  it("returns to preview without a write when clean and after a successful explicit save", async () => {
    fetchMock.mockClear();
    await act(() => app.setEditorMode("edit"));
    await act(async () => { expect(await app.saveAndView()).toBe(true); });
    expect(app.editorMode).toBe("preview");
    expect(put).not.toHaveBeenCalled();

    await act(() => { app.setEditorMode("edit"); app.setDraft(draft); });
    await act(async () => { expect(await app.saveAndView()).toBe(true); });
    expect(put).toHaveBeenCalledExactlyOnceWith({ body: draft, version: first.version });
    expect(app).toMatchObject({ editorMode: "preview", dirty: false, saveState: "saved" });
  });

  it("stays in edit mode when a newer draft appears while save-and-view is in flight", async () => {
    const pending = deferredResponse();
    put.mockReturnValueOnce(pending.promise);
    await act(() => { app.setEditorMode("edit"); app.setDraft(draft); });
    let saving!: Promise<boolean>;
    await act(() => { saving = app.saveAndView(); });
    await act(() => app.setDraft(newer));
    await act(async () => {
      pending.resolve(Response.json({ note: { ...first, body: draft, version: first.version + 1 } }));
      expect(await saving).toBe(false);
    });

    expect(app).toMatchObject({ editorMode: "edit", draft: newer, savedBody: draft, version: first.version + 1, dirty: true, saveState: "saved" });
  });

  it("filters saved tag references through exact resolution and indexed tag sources", async () => {
    await act(async () => { await vi.waitFor(() => expect(app.workspaceTags).toHaveLength(1), { timeout: 100 }); });
    await act(async () => {
      app.setQuery("#canonical");
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(app.visibleNotes.map((note) => note.id)).toEqual([second.id]);
    await act(async () => {
      app.setQuery("#legacy");
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(app.visibleNotes.map((note) => note.id)).toEqual([second.id]);
    expect(fetchMock.mock.calls.some(([path]) => path === "/api/workspaces/workspace/tag-targets/resolve?key=legacy")).toBe(true);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("/tag-targets/tag/tag-id/notes?limit=100"))).toBe(true);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("/tags/tag-id/notes?limit=100"))).toBe(false);
  });

  it("shows note-target usage from the saved index without counting draft edits", async () => {
    await act(async () => { await vi.waitFor(() => expect(app.tagTargets).toHaveLength(2), { timeout: 100 }); });
    const target = app.tagTargets.find((item) => item.kind === "note")!;
    await act(async () => { app.selectTagTarget(target); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(app.selectedTagTarget?.id).toBe(first.id);
    expect(app.selectedNote?.id).toBe(first.id);
    expect(app.tagTab).toBe("notes");
    expect(app.selectedTagTargetNotes.map((item) => item.id)).toEqual([second.id]);
    await act(() => app.setDraft(`${app.draft}\n#new-reference`));
    expect(app.tagTargets.find((item) => item.id === first.id)?.use_count).toBe(1);
  });

  it("loads tag-target sources from the semantic source API rather than parsing note bodies", async () => {
    await act(async () => { await vi.waitFor(() => expect(app.tagTargetsAvailable).toBe(true), { timeout: 100 }); });
    const target = app.tagTargets.find((item) => item.kind === "tag")!;
    await act(async () => { app.selectTagTarget(target); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(app.selectedTagTarget?.kind).toBe("tag");
    expect(app.selectedTagTargetNotes.map((item) => item.id)).toEqual([second.id]);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("/tag-targets/tag/tag-id/notes?limit=100"))).toBe(true);
  });

  it.each(["pending", "failed"] as const)("hides partial source pages when the parent index is %s", async (status) => {
    await act(async () => { await vi.waitFor(() => expect(app.tagTargetsAvailable).toBe(true), { timeout: 100 }); });
    semanticStatus = status;
    fetchMock.mockClear();
    const target = app.tagTargets.find((item) => item.kind === "note")!;
    await act(async () => {
      app.selectTagTarget(target);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(app.tagTargetNotesStatus).not.toBe("ready");
    expect(app.selectedTagTargetNotes).toEqual([]);
    expect(fetchMock.mock.calls.some(([path]) => String(path).startsWith("/api/workspaces/workspace/tag-targets?"))).toBe(true);
  });

  it("does not navigate when an exact hashtag resolves ambiguously", async () => {
    const selectedId = app.noteId;
    await act(async () => {
      app.setQuery("#same");
      for (let i = 0; i < 12; i++) await Promise.resolve();
    });
    expect(app.noteId).toBe(selectedId);
    expect(app.visibleNotes).toEqual([]);
    expect(app.tagResolveMessage).toContain("名稱對應多篇筆記");
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("tag-targets/resolve?key=same"))).toBe(true);
  });

  it("resolves a hashtag chip to its note target without opening an admin tag page", async () => {
    await act(async () => { await app.openTagByName("first-note"); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(app.selectedNote?.id).toBe(first.id);
    expect(app.selectedTagTarget?.kind).toBe("note");
    expect(app.tagTab).toBe("notes");
    expect(app.selectedTagId).toBe("");
  });

  it("falls back atomically to the management list and legacy chip APIs when semantic targets are disabled", async () => {
    await act(async () => { await vi.waitFor(() => expect(app.tagTargetsEnabled).toBe(true), { timeout: 100 }); });
    semanticEnabled = false;
    await act(async () => { app.refreshTagIndex(); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(app.tagTargetsEnabled).toBe(false);
    expect(app.tagTargets).toEqual([]);

    fetchMock.mockClear();
    await act(async () => { app.setQuery("#legacy"); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(app.visibleNotes.map((note) => note.id)).toEqual([first.id]);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("/tags/tag-id/notes?limit=100"))).toBe(true);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("tag-targets/resolve"))).toBe(false);

    await act(async () => { await app.openTagByName("legacy"); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(app.selectedTagId).toBe("tag-id");
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("tag-targets/resolve"))).toBe(false);

    fetchMock.mockClear();
    await act(async () => { app.refreshTagIndex(); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("/tag-targets?"))).toBe(true);

    semanticEnabled = true;
    await act(async () => { browser.document.dispatchEvent(new Event("visibilitychange")); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(app.tagTargetsAvailable).toBe(true);
    expect(app.tagTargets).toHaveLength(2);
  });

  it("switches back to legacy hashtag filtering if resolve reports disabled", async () => {
    await act(async () => { await vi.waitFor(() => expect(app.tagTargetsEnabled).toBe(true), { timeout: 100 }); });
    semanticEnabled = false;
    fetchMock.mockClear();
    await act(async () => { app.setQuery("#legacy"); for (let i = 0; i < 16; i++) await Promise.resolve(); });
    expect(app.tagTargetsEnabled).toBe(false);
    expect(app.visibleNotes.map((note) => note.id)).toEqual([first.id]);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("tag-targets/resolve?key=legacy"))).toBe(true);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("/tags/tag-id/notes?limit=100"))).toBe(true);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("tag-targets/note/"))).toBe(false);

    semanticEnabled = true;
    await act(async () => { browser.document.dispatchEvent(new Event("visibilitychange")); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(app.tagTargetsAvailable).toBe(true);
  });

  it("discards semantic source results and restores the note editor when a source response disables the feature", async () => {
    await act(async () => { await vi.waitFor(() => expect(app.tagTargetsEnabled).toBe(true), { timeout: 100 }); });
    semanticEnabled = false;
    const target = app.tagTargets.find((item) => item.kind === "note")!;
    await act(async () => { app.selectTagTarget(target); for (let i = 0; i < 16; i++) await Promise.resolve(); });
    expect(app.tagTargetsEnabled).toBe(false);
    expect(app.selectedTagTarget).toBeNull();
    expect(app.tagTab).toBe("notes");
    expect(app.selectedTagTargetNotes).toEqual([]);

    semanticEnabled = true;
    await act(async () => { browser.document.dispatchEvent(new Event("visibilitychange")); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(app.tagTargetsAvailable).toBe(true);
  });

  it("uses the legacy list and chip path while an enabled target index is pending", async () => {
    await act(async () => { await vi.waitFor(() => expect(app.tagTargetsEnabled).toBe(true), { timeout: 100 }); });
    semanticStatus = "pending";
    await act(async () => { app.refreshTagIndex(); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(app.tagTargetsEnabled).toBe(true);
    expect(app.tagTargetsStatus.status).toBe("pending");
    expect(app.tagTargetsAvailable).toBe(false);
    expect(app.tagTargets).toEqual([]);

    fetchMock.mockClear();
    await act(async () => { app.setQuery("#legacy"); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(app.visibleNotes.map((note) => note.id)).toEqual([first.id]);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("/tags/tag-id/notes?limit=100"))).toBe(true);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("tag-targets/resolve"))).toBe(false);
  });

  it("opens a selected tag in the central editor and keeps its Markdown draft there", async () => {
    await act(async () => { await vi.waitFor(() => expect(app.workspaceTags).toHaveLength(1), { timeout: 100 }); });
    await act(async () => { app.selectWorkspaceTag("tag-id"); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(app.tagTab).toBe("tags");
    expect(app.mobilePanel).toBe("edit");
    expect(app.selectedTag?.id).toBe("tag-id");
    expect(app.tagDraft).toBe("#method");
    await act(async () => { app.setTagDraft("#method\n\nDescription"); });
    expect(app.tagDirty).toBe(true);
  });

  it("keeps tag-page description hashtags linked to management pages", async () => {
    await act(async () => { await vi.waitFor(() => expect(app.workspaceTags).toHaveLength(1), { timeout: 100 }); });
    fetchMock.mockClear();
    await act(async () => { app.openWorkspaceTagByName("legacy"); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(app.selectedTag?.id).toBe("tag-id");
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("tag-targets/resolve"))).toBe(false);
  });

  it("saves with the desktop shortcut, but does not submit when the key auto-repeats", async () => {
    await act(() => app.setDraft(draft));
    focusPanel("note");
    const press = (repeat: boolean) => browser.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), {
      key: "s", ctrlKey: true, repeat
    }));
    await act(() => { expect(press(false)).toBe(false); });
    await act(() => app.setDraft(newer));
    await act(() => { expect(press(true)).toBe(false); });
    expect(put).toHaveBeenCalledExactlyOnceWith({ body: draft, version: 3 });
    expect(app).toMatchObject({ draft: newer, dirty: true });
  });

  it("limits editor shortcuts to the active note panel and supports Ctrl+Enter", async () => {
    await act(() => app.setDraft(draft));
    const press = (panel: "note" | "tag" | "chat" | "dialog", key: string, mobileActive = true, isComposing = false) => {
      focusPanel(panel, mobileActive);
      browser.matchMedia = () => ({ matches: panel === "note" && !mobileActive });
      return browser.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), {
        key, ctrlKey: true, repeat: false, isComposing
      }));
    };

    expect(press("chat", "s")).toBe(true);
    expect(press("tag", "s")).toBe(true);
    expect(press("dialog", "Enter")).toBe(true);
    expect(press("note", "s", false)).toBe(true);
    expect(press("note", "s", true, true)).toBe(true);
    expect(put).not.toHaveBeenCalled();

    await act(async () => {
      expect(press("note", "Enter")).toBe(false);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(put).toHaveBeenCalledExactlyOnceWith({ body: draft, version: first.version });
    expect(app).toMatchObject({ editorMode: "preview", dirty: false });
  });

  it("supports Meta+S and preserves global Ctrl+K search outside the note editor", async () => {
    await act(() => app.setDraft(draft));
    focusPanel("note");
    await act(() => {
      expect(browser.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), {
        key: "s", metaKey: true, repeat: false
      }))).toBe(false);
    });
    expect(put).toHaveBeenCalledExactlyOnceWith({ body: draft, version: first.version });

    focusPanel("dialog");
    await act(() => {
      expect(browser.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), {
        key: "k", ctrlKey: true, repeat: false
      }))).toBe(true);
    });
    expect(app.paletteOpen).toBe(false);

    focusPanel("chat");
    await act(() => {
      expect(browser.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), {
        key: "k", ctrlKey: true, repeat: false
      }))).toBe(false);
    });
    expect(app.paletteOpen).toBe(true);
    await act(() => {
      expect(browser.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), {
        key: "k", ctrlKey: true, repeat: false, isComposing: true
      }))).toBe(true);
    });
    expect(app.paletteOpen).toBe(true);
  });

  it.each([
    { action: null, leaves: false, writes: 0 },
    { action: "discard", leaves: true, writes: 0 },
    { action: "save", leaves: true, writes: 1 }
  ])("leaves a dirty note according to $action", async ({ action, leaves, writes }) => {
    dialogs.choose.mockResolvedValueOnce(action);
    await act(() => app.setDraft(draft));
    await act(async () => { expect(await app.selectNote(second)).toBe(leaves); });

    expect(dialogs.choose).toHaveBeenCalledTimes(1);
    expect(dialogs.choose.mock.calls[0][0].options.map(({ id }) => id)).toEqual(["save", "discard"]);
    expect(mutations()).toHaveLength(writes);
    if (writes) expect(put).toHaveBeenCalledWith({ body: draft, version: first.version });
    expect(app.selectedNote?.id).toBe(leaves ? second.id : first.id);
    expect(app.draft).toBe(leaves ? second.body : draft);
    expect(app.dirty).toBe(!leaves);
  });

  it("uses the home route and workspace routes for explicit navigation", async () => {
    await act(async () => { await app.switchWorkspace(""); });
    expect(app.workspaceId).toBe("");
    expect(browser.location.pathname).toBe("/");
    expect(app.selectedNote).toBeUndefined();

    await act(async () => { await app.switchWorkspace("other"); });
    expect(app.workspaceId).toBe("other");
    expect(browser.location.pathname).toBe("/w/other");
  });

  it("returns to the original managed history entry when a guarded pop is cancelled", async () => {
    await act(async () => { await app.switchWorkspace("other"); });
    await act(() => app.setDraft(draft));
    dialogs.choose.mockResolvedValueOnce(null);
    browser.history.state = { __impellerWorkspaceIndex: 0 };
    browser.location.pathname = "/w/workspace";
    await act(async () => {
      browser.dispatchEvent(Object.assign(new Event("popstate"), { state: browser.history.state }));
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });

    expect(app.workspaceId).toBe("other");
    expect(browser.history.go).toHaveBeenCalledExactlyOnceWith(1);
    expect(dialogs.choose).toHaveBeenCalledTimes(1);
  });

  it("does not let a late note-chat anchor replace a newer conversation selection", async () => {
    const pending = deferredResponse();
    noteConversationDeferred = pending;
    await act(async () => { expect(await app.selectNote(second)).toBe(true); });
    await act(() => app.setConversationId("manual-selection"));
    await act(async () => {
      pending.resolve(Response.json({ conversation: null }));
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });

    expect(app.conversationId).toBe("manual-selection");
  });

  it("creates a note conversation once and waits for the first source before sending", async () => {
    const pending = deferredResponse();
    const attach = vi.fn(async (_id: string) => { await pending.promise; });
    await act(() => app.setChatInput("first question"));
    let saving: Promise<void> | undefined;
    await act(async () => {
      saving = app.withSourceConversation(attach);
      await app.withSourceConversation(attach);
    });
    expect(attach).toHaveBeenCalledExactlyOnceWith("created-chat");
    expect(app.selectedConversation?.note_id).toBe(first.id);
    expect(app.sourceBusy).toBe(true);
    await act(async () => { await app.sendMessage(); });
    expect(fetchMock.mock.calls.some(([path]) => path === "/api/chat")).toBe(false);
    pending.resolve(Response.json({}));
    await act(async () => { await saving; });
    expect(app.sourceBusy).toBe(false);
    expect(app.chatInput).toBe("first question");
    await act(async () => { await app.withSourceConversation(attach); });
    expect(fetchMock.mock.calls.filter(([path, init]) => path === "/api/conversations" && init?.method === "POST")).toHaveLength(1);
  });

  it("keeps a note chat attached to its original conversation across a note switch", async () => {
    const createResponse = deferredResponse();
    const streamResponse = deferredResponse();
    chatConversationDeferred = createResponse;
    chatResponseDeferred = streamResponse;
    const conversation: Conversation = { id: "chat-a", workspace_id: "workspace", note_id: first.id,
      title: "筆記對話", model: "test-model", notes_enabled: 0, web_enabled: 0 };
    let send: Promise<void> | undefined;
    const flushFrames = () => frameCallbacks.splice(0).forEach((callback) => callback(0));

    await act(() => app.setChatInput("question from A"));
    await act(async () => {
      send = app.sendMessage();
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(app.chatLoading).toBe(true);
    expect(fetchMock.mock.calls.some(([path]) => path === "/api/conversations" )).toBe(true);

    await act(async () => {
      expect(await app.selectNote(second)).toBe(true);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    await act(async () => { await app.sendMessage({ retry: "must not start in B" }); });
    expect(fetchMock.mock.calls.filter(([path]) => path === "/api/chat")).toHaveLength(0);

    const stream = new ReadableStream<Uint8Array>({ start(controller) { chatStreamController = controller; } });
    createResponse.resolve(Response.json({ conversation }));
    chatConversations.set(first.id, conversation);
    await act(async () => {
      streamResponse.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }));
      for (let i = 0; i < 30; i++) await Promise.resolve();
    });
    expect(fetchMock.mock.calls.filter(([path]) => path === "/api/chat")).toHaveLength(1);
    chatHistory.set(conversation.id, [{ id: chatRequestId, role: "user", content: "question from A" }]);

    const encoder = new TextEncoder();
    await act(async () => {
      chatStreamController!.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"A partial"}}]}\n\n'));
      for (let i = 0; i < 15; i++) await Promise.resolve();
      flushFrames();
    });
    expect(app.messages.some((message) => message.content === "A partial")).toBe(false);

    const staleHistory = deferredResponse();
    chatHistoryDeferred.set(conversation.id, [staleHistory]);
    await act(async () => {
      expect(await app.selectNote(first)).toBe(true);
      for (let i = 0; i < 30; i++) await Promise.resolve();
      flushFrames();
    });
    expect(app.conversationId).toBe(conversation.id);
    await act(async () => {
      await app.refreshWorkspace();
      for (let i = 0; i < 40; i++) await Promise.resolve();
      flushFrames();
    });
    expect(app.messages.some((message) => message.content === "A partial")).toBe(true);

    await act(async () => {
      expect(await app.selectNote(second)).toBe(true);
      for (let i = 0; i < 25; i++) await Promise.resolve();
    });
    expect(app.messages.some((message) => message.content.includes("A partial"))).toBe(false);
    chatHistory.set(conversation.id, [
      { id: chatRequestId, role: "user", content: "question from A", selected_reply_id: "assistant-formal" },
      { id: "assistant-formal", role: "assistant", content: "A partial answer", activity: "完成", reply_to_message_id: chatRequestId }
    ]);
    await act(async () => {
      chatStreamController!.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":" answer"}}]}\n\n'));
      chatStreamController!.enqueue(encoder.encode('event: complete\ndata: {"messageId":"assistant-formal"}\n\ndata: [DONE]\n\n'));
      chatStreamController!.close();
      for (let i = 0; i < 30; i++) await Promise.resolve();
      flushFrames();
      await send;
    });
    await act(async () => {
      staleHistory.resolve(Response.json({ conversation, messages: [], usage: [], page: { hasOlder: false, olderCursor: null } }));
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    await act(async () => {
      expect(await app.selectNote(first)).toBe(true);
      for (let i = 0; i < 30; i++) await Promise.resolve();
    });
    expect(app.messages.find((message) => message.id === "assistant-formal")?.content).toBe("A partial answer");
    expect(app.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(app.messages.find((message) => message.role === "assistant")).toMatchObject({
      id: "assistant-formal", content: "A partial answer", activity: "完成"
    });
  });

  it("retains plain-text output when a chat stream is stopped", async () => {
    const streamResponse = deferredResponse();
    chatResponseDeferred = streamResponse;
    let send: Promise<void> | undefined;

    await act(() => app.setChatInput("stop after first text"));
    await act(async () => {
      send = app.sendMessage();
      for (let i = 0; i < 30; i++) await Promise.resolve();
    });
    const stream = new ReadableStream<Uint8Array>({ start(controller) { chatStreamController = controller; } });
    await act(async () => {
      streamResponse.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }));
      for (let i = 0; i < 30; i++) await Promise.resolve();
    });
    const encoder = new TextEncoder();
    await act(async () => {
      chatStreamController!.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"keep this partial"}}]}\n\n'));
      for (let i = 0; i < 15; i++) await Promise.resolve();
    });
    await act(async () => {
      app.stopChat();
      chatStreamController!.error(new DOMException("The operation was aborted", "AbortError"));
      await send;
    });

    expect(app.chatLoading).toBe(false);
    expect(app.messages.find((message) => message.content === "keep this partial")).toMatchObject({
      activity: "回答已停止", id: expect.stringMatching(/^pending-/)
    });
  });

  it("replaces a paused answer prefix with the first continuation delta", async () => {
    const firstResponse = deferredResponse();
    chatResponseDeferred = firstResponse;
    await act(() => app.setChatInput("request with approval"));
    let initialSend: Promise<void> | undefined;
    await act(async () => {
      initialSend = app.sendMessage();
      for (let i = 0; i < 30; i++) await Promise.resolve();
    });
    const encoder = new TextEncoder();
    const pausedStream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"saved prefix"}}]}\n\n'
        + 'event: consent\ndata: {"token":"consent-token","capability":"notes","label":"筆記","purpose":"read","target":"Plan.md","sequence":1,"total":1}\n\n'
        + "data: [DONE]\n\n"));
      controller.close();
    } });
    await act(async () => {
      firstResponse.resolve(new Response(pausedStream, { headers: { "content-type": "text/event-stream" } }));
      await initialSend;
    });
    const pausedMessage = app.messages.find((message) => message.pending_consent);
    expect(pausedMessage?.content).toBe("saved prefix");
    expect(app.chatLoading).toBe(false);

    const resumedResponse = deferredResponse();
    chatResponseDeferred = resumedResponse;
    let resumedController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const resumedStream = new ReadableStream<Uint8Array>({ start(controller) { resumedController = controller; } });
    let resumed: Promise<void> | undefined;
    await act(async () => {
      resumed = app.sendMessage({ retry: "request with approval", approval: { token: "consent-token", decision: "approved", requestId: chatRequestId,
        targetMessageId: chatRequestId, conversationId: "created-chat" } });
      for (let i = 0; i < 30; i++) await Promise.resolve();
      resumedResponse.resolve(new Response(resumedStream, { headers: { "content-type": "text/event-stream" } }));
      for (let i = 0; i < 30; i++) await Promise.resolve();
    });
    await act(async () => {
      resumedController!.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"saved prefix continued"}}]}\n\n'));
      for (let i = 0; i < 15; i++) await Promise.resolve();
      frameCallbacks.splice(0).forEach((callback) => callback(0));
    });
    expect(app.messages.find((message) => message.id === pausedMessage?.id)?.content).toBe("saved prefix continued");
    await act(async () => {
      resumedController!.enqueue(encoder.encode('event: complete\ndata: {"messageId":"resumed-formal"}\n\ndata: [DONE]\n\n'));
      resumedController!.close();
      await resumed;
    });
    expect(app.messages.find((message) => message.id === "resumed-formal")?.content).toBe("saved prefix continued");
  });

  it("keeps the root on the home view and replaces unavailable workspace routes", async () => {
    const requestsBeforeHome = noteListRequests();
    await reopenAt("/");
    expect(app.workspaceId).toBe("");
    expect(browser.location.pathname).toBe("/");
    expect(noteListRequests()).toBe(requestsBeforeHome);

    await reopenAt("/w/missing");
    expect(app.workspaceId).toBe("");
    expect(browser.location.pathname).toBe("/");
  });

  it("restores only a saved note and view state after the complete note list is ready", async () => {
    browser.sessionStorage.setItem("impeller.workspace-view.v1:test-cache-scope:workspace", JSON.stringify({
      version: 1, cacheScope: "test-cache-scope", workspaceId: "workspace", noteId: second.id,
      conversationId: "", mobilePanel: "chat", editorMode: "edit", tagTab: "tags",
      collapsedFolders: ["Archive"], scroll: {}
    }));
    await reopenAt("/w/workspace");

    expect(app.selectedNote?.id).toBe(second.id);
    expect(app).toMatchObject({ mobilePanel: "chat", editorMode: "edit", tagTab: "tags" });
    expect(viewStorage.get("impeller.workspace-view.v1:test-cache-scope:workspace")).toContain('"noteId":"second"');
  });

  it("invalidates a pending leave confirmation after the workspace has changed away and back", async () => {
    const pendingChoice = deferredResponse();
    dialogs.choose.mockReturnValueOnce(pendingChoice.promise.then(async (response) => await response.json() as string));
    await act(() => app.setDraft(draft));
    let staleSwitch!: Promise<void>;
    await act(() => { staleSwitch = app.switchWorkspace("other"); });

    await act(() => app.setDraft(first.body));
    await act(async () => {
      await app.switchWorkspace("other");
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(app.workspaceId).toBe("other");
    await act(async () => {
      await app.switchWorkspace("workspace");
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(app.workspaceId).toBe("workspace");

    pendingChoice.resolve(Response.json("discard"));
    await act(async () => { await staleSwitch; });
    expect(app.workspaceId).toBe("workspace");
    expect(app.selectedNote?.id).toBe(first.id);
    expect(app.draft).toBe(first.body);
    expect(mutations()).toHaveLength(0);
  });

  it("keeps edits made during save-and-leave, blocks duplicates, and waits for a new explicit save", async () => {
    const pending = deferredResponse();
    put.mockReturnValueOnce(pending.promise);
    dialogs.choose.mockResolvedValueOnce("save");
    await act(() => app.setDraft(draft));
    let leave!: Promise<boolean>;
    await act(() => { leave = app.selectNote(second); });
    expect(app.saveState).toBe("saving");
    expect(put).toHaveBeenCalledExactlyOnceWith({ body: draft, version: first.version });

    await act(async () => {
      app.setDraft(newer);
      expect(await app.saveNote()).toBe(false);
      expect(await app.selectNote(second)).toBe(false);
    });
    await act(async () => {
      pending.resolve(Response.json({ note: { ...first, body: draft, version: 4 } }));
      expect(await leave).toBe(false);
    });
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(mutations()).toHaveLength(1);
    expect(app.selectedNote?.id).toBe(first.id);
    expect(app).toMatchObject({ draft: newer, savedBody: draft, version: 4, dirty: true });
    await act(async () => { expect(await app.saveNote()).toBe(true); });
    expect(put).toHaveBeenNthCalledWith(2, { body: newer, version: 4 });
    expect(app.dirty).toBe(false);
  });

  it("preserves edits made during proposal application without rebasing them on the proposal body", async () => {
    const pending = deferredResponse();
    const body = "# Independently generated proposal\n";
    put.mockReturnValueOnce(pending.promise);
    dialogs.choose.mockResolvedValueOnce("discard");
    await act(() => {
      app.setProposal({ base: first.body, body, version: first.version, instruction: "rewrite", noteId: first.id });
      app.setDraft(draft);
    });
    let apply!: Promise<void>;
    await act(() => { apply = app.applyNoteProposal(); });
    await act(() => app.setDraft(newer));
    await act(async () => {
      pending.resolve(Response.json({ note: { ...first, body, version: 4 } }));
      await apply;
    });
    expect(app.selectedNote).toMatchObject({ body, version: 4 });
    expect(app).toMatchObject({ draft: newer, savedBody: first.body, version: first.version, dirty: true, saveState: "conflict" });
    expect(put).toHaveBeenCalledExactlyOnceWith({ body, version: first.version });
  });

  it.each(["conflict", "error"] as const)("keeps the draft and does not leave or retry after a save %s", async (state) => {
    if (state === "conflict") {
      put.mockReturnValueOnce(Response.json({
        error: "Remote version changed", code: "note_version_conflict", current: { ...first, body: "Remote edit", version: 4 }
      }, { status: 409 }));
    } else put.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    dialogs.choose.mockResolvedValueOnce("save");
    await act(() => app.setDraft(draft));
    await act(async () => { expect(await app.selectNote(second)).toBe(false); });
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(mutations()).toHaveLength(1);
    expect(app.selectedNote?.id).toBe(first.id);
    expect(app).toMatchObject({ draft, savedBody: first.body, version: first.version, dirty: true, saveState: state });
    expect(app.editorMode).toBe("edit");
    expect(state === "conflict" ? app.conflictMessage : app.saveError).not.toBe("");
  });

  it("blocks history restore and batch move while keeping the draft", async () => {
    const action = vi.fn(async () => true);
    await act(() => app.setDraft(draft));
    await act(async () => {
      await expect(app.mutateSavedNotes(action)).rejects.toThrow("儲存草稿");
    });
    expect(action).not.toHaveBeenCalled();
    expect(app).toMatchObject({ draft, dirty: true, noteId: first.id });
  });

  it("keeps the filename when moving and rejects directories in rename", async () => {
    dialogs.prompt.mockResolvedValueOnce("Folder/Renamed.md");
    await act(async () => { await app.renameOrMoveNote(); });
    expect(put).not.toHaveBeenCalled();
    dialogs.prompt.mockResolvedValueOnce("Folder");
    await act(async () => { await app.renameOrMoveNote(true); });
    expect(put).toHaveBeenCalledWith({ path: "Folder/First.md", version: first.version, body: first.body });
  });

  it("retries a linked rename with the old title as an alias in the same version", async () => {
    dialogs.prompt.mockResolvedValueOnce("Renamed.md");
    put.mockReturnValueOnce(Response.json({ error: "Broken link", code: "wiki_link_impact",
      affectedLinks: [{ id: second.id, path: second.path, target: first.title, status: "missing" }]
    }, { status: 409 }));
    await act(async () => { await app.renameOrMoveNote(); });
    expect(put).toHaveBeenCalledTimes(2);
    expect(put).toHaveBeenLastCalledWith({ path: "Renamed.md", version: first.version,
      body: expect.stringContaining(`aliases: ["${first.title}"]`) });
    expect(app.draft.endsWith(first.body)).toBe(true);
    expect(app.dirty).toBe(false);
  });

  it("requires a saved version before renaming rather than writing the dirty body", async () => {
    dialogs.prompt.mockResolvedValueOnce("Renamed.md");
    await act(() => app.setDraft(draft));
    await act(async () => { await app.renameOrMoveNote(); });

    expect(dialogs.prompt).toHaveBeenCalledTimes(1);
    expect(mutations()).toHaveLength(0);
    expect(app.selectedNote?.path).toBe(first.path);
    expect(app).toMatchObject({ draft, dirty: true });
  });

  it("preflights and submits the same complete alias draft on explicit save", async () => {
    await act(async () => {
      app.setDraft(aliases);
      expect(await app.saveNote()).toBe(true);
    });

    expect(mutations().map(([path, init]) => [path, init?.method, JSON.parse(String(init?.body))])).toEqual([
      ["/api/notes/first/wiki-impact", "POST", { body: aliases, version: first.version }],
      ["/api/notes/first", "PUT", { body: aliases, version: first.version }]
    ]);
    expect(app).toMatchObject({ draft: aliases, savedBody: aliases, dirty: false });
  });

  it("keeps an alias draft blocked without a write when preflight finds a broken link", async () => {
    const affectedLinks = [{ id: second.id, path: second.path, target: "Alternative", status: "missing" }];
    preflight.mockReturnValueOnce(Response.json({ error: "Broken link", code: "wiki_link_impact", affectedLinks }, { status: 409 }));
    await act(async () => {
      app.setDraft(aliases);
      expect(await app.saveNote()).toBe(false);
    });
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(mutations()).toHaveLength(1);
    expect(put).not.toHaveBeenCalled();
    expect(app).toMatchObject({ draft: aliases, savedBody: first.body, dirty: true, saveState: "blocked",
      wikiImpact: { status: "blocked", error: { code: "wiki_link_impact", affectedLinks } } });
  });

  it("does not write an obsolete alias candidate after its save preflight returns", async () => {
    const pending = deferredResponse();
    preflight.mockReturnValueOnce(pending.promise);
    let save!: Promise<boolean>;
    await act(() => {
      app.setDraft(aliases);
      save = app.saveNote();
    });
    expect(preflight).toHaveBeenCalledExactlyOnceWith({ body: aliases, version: first.version });
    await act(() => app.setDraft(newer));
    await act(async () => {
      pending.resolve(Response.json({ ok: true }));
      expect(await save).toBe(false);
    });
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(mutations()).toHaveLength(1);
    expect(put).not.toHaveBeenCalled();
    expect(app).toMatchObject({ draft: newer, savedBody: first.body, dirty: true, wikiImpact: null });
  });

  it("ignores a late read-only wiki impact response after switching notes", async () => {
    const pending = deferredResponse();
    preflight.mockReturnValueOnce(pending.promise);
    let check!: Promise<void>;
    await act(() => { check = app.checkWikiImpact(); });
    await act(async () => { expect(await app.selectNote(second)).toBe(true); });
    await act(() => app.setDraft(newer));
    await act(async () => {
      pending.resolve(Response.json({ error: "Outdated impact", code: "wiki_link_impact" }, { status: 409 }));
      await check;
    });

    expect(put).not.toHaveBeenCalled();
    expect(app.selectedNote?.id).toBe(second.id);
    expect(app).toMatchObject({ draft: newer, savedBody: second.body, version: second.version, dirty: true, wikiImpact: null, saveError: "" });
  });

  it("preserves a newer draft when an explicitly requested remote reload arrives late", async () => {
    const pending = deferredResponse();
    list.mockReturnValueOnce(pending.promise);
    dialogs.choose.mockResolvedValueOnce("discard");
    await act(() => app.setDraft(draft));
    let reload!: Promise<void>;
    await act(() => { reload = app.reloadRemoteNote(); });
    expect(list).toHaveBeenCalledTimes(2);
    await act(() => app.setDraft(newer));
    await act(async () => {
      pending.resolve(Response.json({ notes: [{ ...first, body: "Late remote body", version: 4 }, second] }));
      await reload;
    });

    expect(mutations()).toHaveLength(0);
    expect(app.selectedNote?.id).toBe(first.id);
    expect(app).toMatchObject({ draft: newer, savedBody: first.body, version: first.version, dirty: true });
  });

  it.each(["updated", "removed"])("preserves edits started during sync when the remote note was %s", async (change) => {
    const pending = deferredResponse();
    list.mockReturnValueOnce(pending.promise);
    let sync!: Promise<void>;
    await act(() => { sync = app.refreshWorkspace(); });
    expect(list).toHaveBeenCalledTimes(2);
    await act(() => app.setDraft(newer));
    await act(async () => {
      const notes = change === "updated" ? [{ ...first, body: "Remote edit", version: 4 }, second] : [second];
      pending.resolve(Response.json({ notes }));
      await sync;
    });

    expect(mutations()).toHaveLength(0);
    expect(app.selectedNote?.id).toBe(first.id);
    expect(app).toMatchObject({ draft: newer, savedBody: first.body, version: first.version, dirty: true, saveState: "conflict" });
    expect(app.editorMode).toBe("edit");
  });

  it("prevents unload for dirty drafts and saves in progress", async () => {
    const unload = () => !browser.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    expect(unload()).toBe(false);
    await act(() => app.setDraft(draft));
    expect(unload()).toBe(true);
    await act(async () => { await app.saveNote(); });
    expect(unload()).toBe(false);

    const pending = deferredResponse();
    const proposalBody = "# Proposed body\n";
    const version = app.version;
    put.mockReturnValueOnce(pending.promise);
    await act(() => {
      app.setProposal({ base: app.savedBody, body: proposalBody, version, instruction: "replace", noteId: first.id });
    });
    let applying!: Promise<void>;
    await act(async () => {
      applying = app.applyNoteProposal();
      for (let i = 0; i < 12; i++) await Promise.resolve();
    });
    expect(app.dirty).toBe(false);
    expect(app.saveState).toBe("saving");
    expect(unload()).toBe(true);
    await act(async () => {
      pending.resolve(Response.json({ note: { ...first, body: proposalBody, version: version + 1 } }));
      await applying;
    });
    expect(unload()).toBe(false);
  });
});

it("keeps empty directories and merges explicit paths with note parents",()=>{
  const tree=buildNoteTree([{...first,path:"Work/First.md"}],["Work","Work/Empty","Archive/2026"]);
  expect(tree).toMatchObject([
    {path:"Archive",notes:0,children:[{path:"Archive/2026",notes:0,children:[]}]},
    {path:"Work",notes:1,children:[{path:"Work/Empty",notes:0},{kind:"note"}]}
  ]);
});
