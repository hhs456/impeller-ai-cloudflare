import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Note } from "./types";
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
    if (init?.method === "PUT" && path === "/api/notes/first") return put(JSON.parse(String(init.body)));
    if (init?.method === "POST" && path === "/api/notes/first/wiki-impact") return preflight(JSON.parse(String(init.body)));
    if (init?.method && init.method !== "GET") throw new Error(`Unexpected ${init.method} ${path}`);
    if (path === "/api/bootstrap") return Response.json({
      workspaces: [{ id: "workspace", name: "Test", description: "" }], conversations: [],
      settings: { credentials: { openrouter: { configured: false } }, preferences: {} }
    });
    if (path === "/api/workspaces/workspace/notes") return list();
    if (path === "/api/workspaces/workspace/tags") return Response.json({ tags: [tagPage], index: { status: "ready", indexed: 2, total: 2 } });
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
    if (path.endsWith("/conversation")) return Response.json({ conversation: null });
    if (path.endsWith("/backlinks")) return Response.json({ backlinks: [] });
    throw new Error(`Unexpected GET ${path}`);
  });
  const mutations = () => fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== "GET");
  let app: ReturnType<typeof useApp>;
  let root: Root;
  let browser: EventTarget;

  function Harness() {
    app = useApp(dialogs);
    return null;
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    semanticEnabled = true;
    semanticStatus = "ready";
    dialogs.choose.mockReset().mockResolvedValue(null);
    dialogs.prompt.mockReset().mockResolvedValue(null);
    list.mockReset().mockImplementation(() => Response.json({ notes: [first, second] }));
    put.mockReset().mockImplementation(({ body, version }) => Response.json({ note: { ...first, body, version: version + 1 } }));
    preflight.mockReset().mockImplementation(() => Response.json({ ok: true }));

    // React renders no host nodes: only the root container's event targets and document are needed.
    const document = Object.assign(new EventTarget(), { nodeType: 9, documentElement: { dataset: {} }, querySelector: () => null });
    browser = Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {}, setTimeout, clearTimeout });
    const container = Object.assign(new EventTarget(), {
      nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: document
    });
    vi.stubGlobal("window", browser);
    vi.stubGlobal("document", document);
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", fetchMock);
    root = createRoot(container as unknown as HTMLElement);
    await act(() => root.render(createElement(Harness)));
    expect(app.selectedNote?.id).toBe(first.id);
  });

  afterEach(async () => {
    await act(() => root?.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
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

  it.each(["pending", "failed"] as const)("hides partial note and tag source pages when status is %s", async (status) => {
    await act(async () => { await vi.waitFor(() => expect(app.tagTargetsAvailable).toBe(true), { timeout: 100 }); });
    semanticStatus = status;
    for (const kind of ["note", "tag"] as const) {
      const target = app.tagTargets.find((item) => item.kind === kind)!;
      await act(async () => { app.selectTagTarget(target); for (let i = 0; i < 12; i++) await Promise.resolve(); });
      expect(app.tagTargetNotesStatus).toBe(status);
      expect(app.selectedTagTargetNotes).toEqual([]);
    }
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
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("/tag-targets?"))).toBe(false);

    semanticEnabled = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); for (let i = 0; i < 12; i++) await Promise.resolve(); });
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
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); for (let i = 0; i < 12; i++) await Promise.resolve(); });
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
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); for (let i = 0; i < 12; i++) await Promise.resolve(); });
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
    const press = (repeat: boolean) => browser.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), {
      key: "s", ctrlKey: true, repeat
    }));
    await act(() => { expect(press(false)).toBe(false); });
    await act(() => app.setDraft(newer));
    await act(() => { expect(press(true)).toBe(false); });
    expect(put).toHaveBeenCalledExactlyOnceWith({ body: draft, version: 3 });
    expect(app).toMatchObject({ draft: newer, dirty: true });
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
    expect(state === "conflict" ? app.conflictMessage : app.saveError).not.toBe("");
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
  });

  it("only prevents unload while the current draft is dirty", async () => {
    const unload = () => !browser.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    expect(unload()).toBe(false);
    await act(() => app.setDraft(draft));
    expect(unload()).toBe(true);
    await act(async () => { await app.saveNote(); });
    expect(unload()).toBe(false);
  });
});
