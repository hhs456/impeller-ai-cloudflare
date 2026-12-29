import { beforeEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage: (message: string) => void = () => {};
  },
  invoke: invokeMock
}));

import { api, apiResponse } from "./api";
import "./native-api";

it("routes offline core requests through local IPC with fetch blocked", async () => {
  const blocked = vi.fn(() => { throw new Error("Network disabled"); });
  vi.stubGlobal("fetch", blocked);
  invokeMock.mockReset().mockResolvedValue({ status: 200, body: {} });
  try {
    const workspace = JSON.stringify({ name: "Research" });
    const note = JSON.stringify({ workspaceId: "w", path: "ideas/first.md", body: "# First\noffline marker" });
    const search = "/api/workspaces/w/search?q=offline%20marker";
    const requests = [
      ["/api/bootstrap", "GET", null],
      ["/api/workspaces", "POST", workspace],
      ["/api/notes", "POST", note],
      [search, "GET", null],
      ["/api/bootstrap", "GET", null],
      ["/api/workspaces/w/notes", "GET", null],
      [search, "GET", null]
    ] as const;
    for (const [path, method, body] of requests) {
      await api(path, { method, body });
    }
    expect(blocked).not.toHaveBeenCalled();
    expect(invokeMock.mock.calls).toEqual(requests.map(([path, method, body]) =>
      ["local_api_request", { path, method, body }]));
  } finally {
    vi.unstubAllGlobals();
    invokeMock.mockReset();
  }
});

it.each([
  ["safe", "---\naliases: [Old, New]\n---\n", 1, 200, { ok: true }],
  ["collision", "---\naliases: [Source]\n---\n", 1, 409, { code: "alias_name_conflict" }],
  ["lost link", "", 1, 409, { code: "wiki_link_impact", affectedLinks: [{ id: "s", target: "Old", status: "missing" }] }],
  ["changed snapshot", "", 2, 409, { code: "note_version_conflict", current: { version: 2 } }]
] as const)("previews offline Wiki changes read-only: %s", async (_, body, version, status, expected) => {
  const note = { id: "n", workspace_id: "w", path: "Note.md", title: "Note", body: "---\naliases: [Old]\n---\n", version: 1 };
  const source = { ...note, id: "s", path: "Source.md", title: "Source", body: "[[Old]]" };
  invokeMock.mockReset()
    .mockResolvedValueOnce({ status: 200, body: note })
    .mockResolvedValueOnce({ status: 200, body: { notes: [{ ...note, version }, source] } });
  const response = await apiResponse("/api/notes/n/wiki-impact", { method: "POST", body: JSON.stringify({ body, version: 1 }) });
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject(expected);
  expect(invokeMock.mock.calls).toEqual([
    ["local_api_request", { path: "/api/notes/n", method: "GET", body: null }],
    ["local_api_request", { path: "/api/workspaces/w/wiki-snapshot", method: "GET", body: null }]
  ]);
  invokeMock.mockReset();
});

describe("offline Wiki saves", () => {
  const note = { id: "n", workspace_id: "w", path: "A.md", title: "A", version: 1, body: "---\naliases: [Old]\n---\n" };
  const source = { ...note, id: "s", path: "B.md", title: "B", body: "", version: 3 };
  const save = (body: string) => apiResponse("/api/notes/n", { method: "PUT", body: JSON.stringify({ body, version: 1 }) });
  const snapshot = (other = source) => {
    invokeMock.mockResolvedValueOnce({ status: 200, body: note })
      .mockResolvedValueOnce({ status: 200, body: { notes: [note, other] } });
  };
  beforeEach(() => { invokeMock.mockReset(); });

  it("rechecks links added after a successful preview before issuing PUT", async () => {
    snapshot();
    await expect(api("/api/notes/n/wiki-impact", {
      method: "POST", body: JSON.stringify({ body: "", version: 1 })
    })).resolves.toEqual({ ok: true });
    snapshot({ ...source, version: 4, body: "[[Old]]" });
    const response = await save("");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "wiki_link_impact" });
    expect(invokeMock.mock.calls.map(([, request]) => request.method)).toEqual(["GET", "GET", "GET", "GET"]);
  });

  it("binds the actual save to the checked workspace and versions", async () => {
    snapshot();
    invokeMock.mockResolvedValueOnce({ status: 409, body: { code: "wiki_snapshot_changed" } });
    const response = await save("");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "wiki_snapshot_changed" });
    const [, request] = invokeMock.mock.calls[2]!;
    expect(request).toMatchObject({ path: "/api/notes/n", method: "PUT" });
    expect(JSON.parse(request.body)).toEqual({
      workspaceId: "w", path: "A.md", body: "", version: 1, wikiMembership: [["n", 1], ["s", 3]]
    });
  });

  it("includes membership for YAML edits with unchanged aliases", async () => {
    snapshot();
    invokeMock.mockResolvedValueOnce({ status: 200, body: { note } });
    expect((await save(note.body.replace("aliases:", "priority: 1\naliases:"))).status).toBe(200);
    expect(JSON.parse(invokeMock.mock.calls[2]![1].body).wikiMembership).toEqual([["n", 1], ["s", 3]]);
  });

  it("skips workspace snapshots for ordinary body edits", async () => {
    invokeMock.mockResolvedValueOnce({ status: 200, body: note })
      .mockResolvedValueOnce({ status: 200, body: { note } });
    expect((await save(note.body + "new text")).status).toBe(200);
    expect(invokeMock.mock.calls.map(([, request]) => request.method)).toEqual(["GET", "PUT"]);
  });
});

it.each([false, true])("loads offline backlinks from a flat IPC note (linked: %s)", async (linked) => {
  const target = { id: "target", workspace_id: "w", path: "Target.md", title: "Target", body: "" };
  const source = { id: "source", path: "Source.md", title: "Source" };
  invokeMock.mockReset()
    .mockResolvedValueOnce({ status: 503, body: {} })
    .mockResolvedValueOnce({ status: 200, body: target })
    .mockResolvedValueOnce({ status: 200, body: { notes: [target, { ...source, body: linked ? "[[Target]]" : "" }] } });
  await expect(api("/api/notes/target/backlinks")).resolves.toEqual({ backlinks: linked ? [source] : [] });
  expect(invokeMock.mock.calls).toEqual([
    ["local_api_request", { path: "/api/notes/target/backlinks", method: "GET", body: null }],
    ["local_api_request", { path: "/api/notes/target", method: "GET", body: null }],
    ["local_api_request", { path: "/api/workspaces/w/wiki-snapshot", method: "GET", body: null }]
  ]);
});

describe("native chat stream transport", () => {
  beforeEach(() => invokeMock.mockReset());

  it("adapts native channel events to the existing SSE response contract", async () => {
    invokeMock.mockImplementation(async (command: string, args?: { onEvent?: { onmessage: (value: string) => void } }) => {
      if (command !== "native_chat_stream" || !args?.onEvent) return;
      args.onEvent.onmessage("data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\n");
      args.onEvent.onmessage("event: complete\ndata: {\"messageId\":\"answer-1\"}\n\n");
      args.onEvent.onmessage("data: [DONE]\n\n");
    });

    const response = await apiResponse("/api/chat", {
      method: "POST",
      body: JSON.stringify({ requestId: "request-1" })
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(await response.text()).toContain("answer-1");
    expect(invokeMock.mock.calls.map(([command]) => command)).toContain("native_chat_stream");
    expect(invokeMock).toHaveBeenCalledOnce();
  });

  it.each(["signal", "reader"])("cancels the native request once via %s", async (source) => {
    let finish!: () => void;
    invokeMock.mockImplementation((command: string) => {
      if (command === "native_chat_stream") return new Promise<void>((resolve) => { finish = resolve; });
      return Promise.resolve();
    });
    const controller = new AbortController();
    const response = await apiResponse("/api/chat", {
      method: "POST",
      signal: controller.signal,
      body: JSON.stringify({ requestId: "request-cancel" })
    });

    if (source === "reader") await response.body!.getReader().cancel();
    controller.abort();
    expect(invokeMock.mock.calls.filter(([command]) => command === "cancel_native_chat"))
      .toEqual([["cancel_native_chat", { requestId: "request-cancel" }]]);
    finish();
    if (source === "signal") await response.body?.cancel();
  });

  it("keeps native tool RPC events out of the renderer SSE stream", async () => {
    invokeMock.mockImplementation(async (command: string, args?: { onEvent?: { onmessage: (value: string) => void } }) => {
      if (command !== "native_chat_stream" || !args?.onEvent) return;
      args.onEvent.onmessage(`event: native_tool_call\ndata: ${JSON.stringify({
        requestId: "request-tool",
        toolCallId: "tool-1",
        conversationId: "conversation-1",
        targetMessageId: "request-tool",
        userContent: "how to create a note",
        conversation: {},
        toolCall: { id: "tool-1", name: "get_ui_guide", arguments: JSON.stringify({ query: "how to create a note" }) }
      })}\n\n`);
      args.onEvent.onmessage("data: [DONE]\n\n");
    });

    const response = await apiResponse("/api/chat", {
      method: "POST",
      body: JSON.stringify({ requestId: "request-tool", modelSupportsTools: true })
    });
    const body = await response.text();
    await Promise.resolve();
    await Promise.resolve();
    const input = JSON.parse(invokeMock.mock.calls.find(([command]) => command === "native_chat_stream")![1].input);
    expect(input.tools).toHaveLength(36);
    for (const name of ["set_theme", "open_settings", "manual_sync"]) {
      expect(input.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name }) }));
      expect(input.toolPolicies[name]).toMatchObject({ write: name === "manual_sync", capability: "ui" });
    }
    for (const name of ["search_notes_keyword", "search_notes_by_tag", "get_note_outline", "read_note_section", "list_note_history", "read_note_history", "get_local_status"]) {
      expect(input.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name }) }));
      expect(input.toolPolicies[name]).toMatchObject({ write: false, capability: "notes" });
    }
    for (const name of ["rename_note", "transfer_notes", "batch_move_notes", "manage_folder", "build_semantic_index"]) {
      expect(input.toolPolicies[name]).toMatchObject({ write: true, capability: "notes" });
    }
    expect(body).not.toContain("native_tool_call");
    expect(invokeMock.mock.calls.map(([command]) => command)).toContain("native_tool_result");
  });
});

describe("native ZIP import transport", () => {
  const workspace = "/api/workspaces/mine";
  const previewZip = async (entries: Record<string, string>) => {
    const zip = new JSZip();
    for (const [path, content] of Object.entries(entries)) zip.file(path, content);
    const bytes = await zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
    return apiResponse(`${workspace}/import/preview`, { method: "POST", body: new File([bytes], "notes.zip") });
  };

  beforeEach(() => { invokeMock.mockReset(); });

  it("re-previews a partial import and does not rewrite the already imported note", async () => {
    const notes: Array<{ id: string; path: string; title: string; body: string; version: number }> = [];
    const writes: string[] = [];
    invokeMock.mockImplementation(async (command, { path, method, body }) => {
      if (command !== "local_api_request") throw new Error(`Unexpected command: ${command}`);
      if (path === `${workspace}/notes` && method === "GET") return { status: 200, body: { notes } };
      if ((path === `${workspace}/tag-index-status` || path === `${workspace}/indexes`) && method === "GET") return { status: 200, body: { status: "ready" } };
      if (path === `${workspace}/tags` && method === "GET") return { status: 200, body: { tags: [] } };
      if (path === "/api/notes" && method === "POST") {
        const item = JSON.parse(body);
        writes.push(item.path);
        const row = { id: item.path, path: item.path, title: item.path.slice(0, -3), body: item.body, version: 1 };
        if (item.path === "Second.md") {
          notes.push({ ...row, body: "#user" });
          return { status: 409, body: { error: "Path conflict" } };
        }
        notes.push(row);
        return { status: 200, body: { note: row } };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    const entries = { "First.md": "#first", "Second.md": "#second", "assets/image.png": "asset" };
    const preview = await previewZip(entries);
    expect(preview.status).toBe(200);
    const initial = await preview.json();
    expect(initial.summary).toEqual({ files: 2, conflicts: 0, skippedUnsupported: 1 });
    const submit = (items: unknown, conflicts: Record<string, string>) => api(`${workspace}/import`, {
      method: "POST", body: JSON.stringify({ items, conflicts })
    });
    await expect(submit(initial.items, {})).resolves.toMatchObject({
      complete: false, imported: 1, failedPath: "Second.md", remainingPaths: ["Second.md"]
    });

    const retry = await (await previewZip(entries)).json();
    expect(retry.items).toMatchObject([
      { path: "First.md", unchanged: true, conflict: false },
      { path: "Second.md", conflict: true, existingVersion: 1 }
    ]);
    notes[1]!.version++;
    await expect(submit(retry.items, { "Second.md": "replace" })).rejects.toMatchObject({ status: 409 });
    notes[1]!.version--;
    await expect(submit(retry.items, { "Second.md": "skip" })).resolves.toMatchObject({
      complete: true, imported: 0, unchanged: 1, skipped: 1
    });
    expect(writes).toEqual(["First.md", "Second.md"]);
    expect(notes.map(({ body }) => body)).toEqual(["#first", "#user"]);
  });

  it("rejects an entry beyond the supported size before requesting workspace data", async () => {
    const response = await previewZip({ "First.md": "a".repeat(2 * 1024 * 1024 + 1) });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("2 MiB") });
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it.each([
    { name: "research", finalAliases: ["lab", "study"], steps: [["PATCH", 1], ["POST", 2]], version: 3 },
    { name: "Research", finalAliases: ["lab", "study"], steps: [["rename", 1], ["PATCH", 2], ["POST", 3]], version: 4 },
    { name: "lab", finalAliases: ["research", "study"], steps: [["rename", 1], ["PATCH", 2], ["POST", 3]], version: 4 },
    { name: "science", finalAliases: ["lab", "research", "study"], steps: [["rename", 1], ["PATCH", 2], ["POST", 3]], version: 4 }
  ])("revalidates ZIP tag versions and overwrites the primary name with $name", async ({ name, finalAliases, steps, version }) => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const tag = { id, name: "research", aliases: ["lab"], description_md: "old", version: 1 };
    const writes: Array<[string, number]> = [];
    invokeMock.mockImplementation(async (command, { path, method, body }) => {
      if (command !== "local_api_request") throw new Error(`Unexpected command: ${command}`);
      if (method === "GET" && path === `${workspace}/notes`) return { status: 200, body: { notes: [] } };
      if (method === "GET" && (path === `${workspace}/tag-index-status` || path === `${workspace}/indexes`)) return { status: 200, body: { status: "ready" } };
      if (method === "GET" && path === `${workspace}/tags`) return { status: 200, body: { tags: [tag] } };
      if (method === "POST" && path === `${workspace}/tags/${id}/rename-preview`) {
        expect(JSON.parse(body)).toMatchObject({ name });
        return { status: 200, body: { references: [{ id: "source", version: 7, occurrences: 2 }] } };
      }
      if (method === "POST" && path === `${workspace}/tags/${id}/rename`) {
        const input = JSON.parse(body);
        expect(input).toMatchObject({ name, expectedReferences: [{ id: "source", version: 7 }] });
        writes.push(["rename", input.version]);
        if (input.version !== tag.version) return { status: 409, body: { error: "Version conflict" } };
        if (tag.name.toLowerCase() !== name.toLowerCase()) tag.aliases = [...tag.aliases.filter((alias) => alias !== name), tag.name];
        tag.name = name;
        tag.version++;
        return { status: 200, body: { tag } };
      }
      if ((method === "PATCH" && path === `${workspace}/tags/${id}`)
        || (method === "POST" && path === `${workspace}/tags/${id}/aliases`)) {
        const input = JSON.parse(body);
        writes.push([method, input.version]);
        if (input.version !== tag.version) return { status: 409, body: { error: "Version conflict" } };
        tag.version++;
        if (method === "PATCH") {
          tag.description_md = input.description;
          return { status: 200, body: { tag } };
        }
        tag.aliases.push(input.name);
        return { status: 200, body: tag };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const file = await previewZip({
      "Added.md": "#study",
      [`.impeller/tags/${id}.md`]: `---\nkind: impeller-tag\nschema: 1\nid: ${id}\nname: ${name}\ntag_aliases: [${name.toLowerCase() === "research" ? "" : "research, "}study]\n---\nhand imported`
    });
    expect(file.status).toBe(200);
    const preview = await file.json();
    const submit = (items: unknown) => apiResponse(`${workspace}/import`, {
      method: "POST", body: JSON.stringify({ items, tags: preview.tags, tagDecisions: { [id]: "replace" } })
    });
    tag.version++;
    const rejected = await submit(preview.items);
    expect(rejected.status).toBe(409);
    await expect(rejected.json()).resolves.toMatchObject({ imported: 0, error: expect.stringContaining("標籤版本") });
    expect(writes).toEqual([]);
    expect(invokeMock.mock.calls.some(([, request]) => request.path === "/api/notes" && request.method === "POST")).toBe(false);
    tag.version--;
    await expect((await submit([])).json()).resolves.toMatchObject({ complete: true, tagsImported: 1 });
    expect(writes).toEqual(steps);
    expect(tag).toMatchObject({ id, name, description_md: "hand imported", aliases: finalAliases, version });
  });

  it("blocks dependent notes if a ZIP tag is skipped and preserves its UUID when applied", async () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const sourceTag = { id, name: "team", version: 1, aliases: [], description_md: "hand imported" };
    const tags: Array<typeof sourceTag> = [];
    const writes: string[] = [];
    invokeMock.mockImplementation(async (command, { path, method, body }) => {
      if (command !== "local_api_request") throw new Error(`Unexpected command: ${command}`);
      if (method === "GET" && (path.endsWith("/tag-index-status") || path.endsWith("/indexes"))) return { status: 200, body: { status: "ready" } };
      if (method === "GET" && path === "/api/workspaces/source/notes") return { status: 200, body: { notes: [{ id:"new", path: "New.md", body: "#team" }] } };
      if (method === "GET" && path === "/api/workspaces/source/tags") return { status: 200, body: { tags: [sourceTag] } };
      if (method === "GET" && path === `${workspace}/notes`) return { status: 200, body: { notes: [] } };
      if (path === `${workspace}/tags`) {
        if (method === "GET") return { status: 200, body: { tags } };
        if (method === "POST") {
          const input = JSON.parse(body);
          expect(input).toMatchObject({ importId: id, name: "team", description: "hand imported" });
          writes.push("tag");
          const tag = { ...sourceTag, id: input.importId };
          tags.push(tag);
          return { status: 200, body: { tag } };
        }
      }
      if (method === "POST" && path === "/api/notes") {
        expect(JSON.parse(body)).toMatchObject({ workspaceId: "mine", path: "New.md", body: "#team" });
        writes.push("note");
        return { status: 200, body: {} };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const selected = await apiResponse("/api/workspaces/source/export.zip?note=new");
    expect(Object.keys((await JSZip.loadAsync(await selected.arrayBuffer())).files)).toEqual(["New.md"]);
    expect((await apiResponse("/api/workspaces/source/export.zip?note=missing")).status).toBe(409);
    const exported = await apiResponse("/api/workspaces/source/export.zip");
    expect(exported.status).toBe(200);
    const preview = await apiResponse(`${workspace}/import/preview`, {
      method: "POST", body: new File([await exported.arrayBuffer()], "workspace.zip")
    });
    const data = await preview.json();
    expect(data.items[0]).toMatchObject({ path: "New.md", blockedByTags: ["team"] });
    expect(data.tags[0]).toMatchObject({ id, blockedNotes: ["New.md"] });
    const submit = (decision: "skip" | "apply") => api(`${workspace}/import`, {
      method: "POST", body: JSON.stringify({ ...data, items: [{ ...data.items[0], blockedByTags: [] }], tagDecisions: { [id]: decision } })
    });
    await expect(submit("skip")).resolves.toMatchObject({ complete: true, imported: 0, blocked: 1, skipped: 1, tagsImported: 0 });
    expect(writes).toEqual([]);
    await expect(submit("apply")).resolves.toMatchObject({ complete: true, imported: 1, blocked: 0, tagsImported: 1 });
    expect(writes).toEqual(["tag", "note"]);
    expect(tags[0]?.id).toBe(id);
  });
});
