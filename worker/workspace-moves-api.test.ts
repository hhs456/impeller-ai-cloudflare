import { describe, expect, it } from "vitest";
import worker from "./index";
import type { Env } from "./types";

type Note = {
  id: string; owner_id: string; workspace_id: string; path: string; title: string; body: string;
  version: number; embedding_status: string; created_at: string; updated_at: string;
};
type Conversation = { id: string; owner_id: string; workspace_id: string; note_id: string | null; title: string; model: string; notes_enabled: number; web_enabled: number; source_workspace_ids: string };
type Link = { owner_id: string; workspace_id: string; source_note_id: string; target_title: string };

class Statement {
  private values: unknown[] = [];
  constructor(private readonly db: MoveDb, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() { return this.db.first<T>(this.sql, this.values); }
  async all<T>() { return { results: this.db.all<T>(this.sql, this.values) }; }
  async run() { return this.db.run(this.sql, this.values); }
}

class MoveDb {
  readonly owner = "email:notes@example.com";
  readonly workspaces = [
    { id: "source", owner_id: this.owner, name: "來源研究" },
    { id: "target", owner_id: this.owner, name: "產品規劃" },
    { id: "other", owner_id: "email:other@example.com", name: "他人工作區" }
  ];
  notes = new Map<string, Note>();
  conversations = new Map<string, Conversation>();
  links: Link[] = [];
  claims: Array<{ owner_id: string; conversation_id: string; state: string; lease_until: number }> = [];
  contextConsents: Array<{ owner_id: string; conversation_id: string; used_at: string | null; expires_at: number }> = [];
  consents: Array<{ owner_id: string; conversation_id: string; status: string; expires_at: number }> = [];
  actions: Array<{ owner_id: string; conversation_id: string; status: string; expires_at: number }> = [];
  runs: Array<{ owner_id: string; conversation_id: string; state: string; updated_at: string }> = [];
  handoffs: Array<{ owner_id: string; conversation_id: string; status: string; expires_at: number }> = [];
  readonly messages = [{ id: "message-1", conversation_id: "anchored-chat", content: "歷史訊息" }];
  readonly usage = [{ id: "usage-1", conversation_id: "anchored-chat", model: "model-original" }];
  failConversationUpdateWithBlocker = false;
  createAnchorDuringNoteUpdate = false;

  constructor() {
    this.notes.set("note-1", { id: "note-1", owner_id: this.owner, workspace_id: "source", path: "Research/Anchor.md",
      title: "Anchor", body: "# Anchor\n\n[[Source only]]", version: 3, embedding_status: "ready",
      created_at: "2026-01-01", updated_at: "2026-01-01" });
    this.notes.set("source-only", { id: "source-only", owner_id: this.owner, workspace_id: "source", path: "Source only.md",
      title: "Source only", body: "", version: 1, embedding_status: "ready", created_at: "2026-01-01", updated_at: "2026-01-01" });
    this.notes.set("backlink", { id: "backlink", owner_id: this.owner, workspace_id: "source", path: "Backlink.md",
      title: "Backlink", body: "[[Anchor]]", version: 1, embedding_status: "ready", created_at: "2026-01-01", updated_at: "2026-01-01" });
    this.links = [
      { owner_id: this.owner, workspace_id: "source", source_note_id: "note-1", target_title: "Source only" },
      { owner_id: this.owner, workspace_id: "source", source_note_id: "backlink", target_title: "Anchor" }
    ];
    this.conversations.set("anchored-chat", { id: "anchored-chat", owner_id: this.owner, workspace_id: "source", note_id: "note-1",
      title: "固定對話", model: "model-original", notes_enabled: 1, web_enabled: 1, source_workspace_ids: '["other-source"]' });
    this.conversations.set("plain-chat", { id: "plain-chat", owner_id: this.owner, workspace_id: "source", note_id: null,
      title: "一般對話", model: "model-plain", notes_enabled: 0, web_enabled: 0, source_workspace_ids: "[]" });
  }

  prepare(sql: string) { return new Statement(this, sql); }
  async batch(statements: Array<{ run(): Promise<unknown> }>) {
    const previous = structuredClone({ notes: this.notes, conversations: this.conversations, links: this.links, claims: this.claims });
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run() as { meta: { changes: number } });
      return results;
    } catch (cause) {
      this.notes = previous.notes;
      this.conversations = previous.conversations;
      this.links = previous.links;
      this.claims = previous.claims;
      throw cause;
    }
  }

  async first<T>(sql: string, values: unknown[]): Promise<T | null> {
    if (sql.includes("FROM workspaces")) {
      const owner = String(values[0]);
      const ids = values.slice(1).map(String);
      return this.workspaces.filter((row) => row.owner_id === owner && ids.includes(row.id)) as T[] as T | null;
    }
    if (sql.includes("FROM notes WHERE owner_id = ? AND workspace_id = ? AND path = ?")) {
      const row = [...this.notes.values()].find((note) => note.owner_id === values[0] && note.workspace_id === values[1] && note.path === values[2]);
      return (row ? { path: row.path } : null) as T | null;
    }
    if (sql.includes("FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ?")) {
      const row = this.notes.get(String(values[0]));
      return (row && row.owner_id === values[1] && row.workspace_id === values[2] ? { ...row } : null) as T | null;
    }
    if (sql.includes("FROM conversations WHERE note_id = ? AND owner_id = ?")) {
      const row = [...this.conversations.values()].find((conversation) => conversation.note_id === values[0] && conversation.owner_id === values[1]);
      return (row ? { ...row } : null) as T | null;
    }
    if (sql.includes("FROM conversations WHERE id = ? AND owner_id = ? AND workspace_id = ?")) {
      const row = this.conversations.get(String(values[0]));
      return (row && row.owner_id === values[1] && row.workspace_id === values[2] ? { ...row } : null) as T | null;
    }
    if (sql.includes("FROM chat_request_claims")) return (this.claims.some((row) => row.owner_id === values[0] && row.conversation_id === values[1] && row.state === "processing" && row.lease_until > Number(values[2])) ? { id: "claim" } : null) as T | null;
    if (sql.includes("FROM context_consents")) return (this.contextConsents.some((row) => row.owner_id === values[0] && row.conversation_id === values[1]
      && row.used_at === null && row.expires_at > Number(values[2])) ? { id: "context-consent" } : null) as T | null;
    if (sql.includes("FROM agent_tool_approvals")) return (this.consents.some((row) => row.owner_id === values[0] && row.conversation_id === values[1] && row.status === "pending" && row.expires_at > Number(values[2])) ? { id: "consent" } : null) as T | null;
    if (sql.includes("FROM agent_action_approvals")) return (this.actions.some((row) => row.owner_id === values[0] && row.conversation_id === values[1] && ["pending", "approved"].includes(row.status) && row.expires_at > Number(values[2])) ? { id: "action" } : null) as T | null;
    if (sql.includes("FROM agent_tool_runs")) return (this.runs.some((row) => row.owner_id === values[0] && row.conversation_id === values[1] && ["processing", "waiting"].includes(row.state)) ? { id: "run" } : null) as T | null;
    if (sql.includes("FROM agent_file_handoffs")) return (this.handoffs.some((row) => row.owner_id === values[0] && row.conversation_id === values[1] && row.status === "bound" && row.expires_at > Number(values[2])) ? { id: "handoff" } : null) as T | null;
    return null;
  }

  all<T>(sql: string, values: unknown[]): T[] {
    if (sql.includes("FROM workspaces")) {
      const owner = String(values[0]); const ids = values.slice(1).map(String);
      return this.workspaces.filter((row) => row.owner_id === owner && ids.includes(row.id)) as T[];
    }
    if (sql.includes("SELECT id, path, title FROM notes")) {
      return [...this.notes.values()].filter((note) => note.owner_id === values[0] && note.workspace_id === values[1])
        .map(({ id, path, title }) => ({ id, path, title })) as T[];
    }
    if (sql.includes("SELECT target_title FROM note_links")) {
      return this.links.filter((link) => link.owner_id === values[0] && link.workspace_id === values[1] && link.source_note_id === values[2])
        .map(({ target_title }) => ({ target_title })) as T[];
    }
    if (sql.includes("SELECT DISTINCT links.target_title")) {
      const [owner, workspace, excluded, ...targets] = values.map(String);
      return this.links.filter((link) => link.owner_id === owner && link.workspace_id === workspace && link.source_note_id !== excluded
        && targets.includes(link.target_title.toLocaleLowerCase()))
        .map((link) => {
          const note = this.notes.get(link.source_note_id)!;
          return { target_title: link.target_title, id: note.id, path: note.path, title: note.title };
        }) as T[];
    }
    return [];
  }

  async run(sql: string, values: unknown[]) {
    if (sql.startsWith("INSERT INTO users")) return { meta: { changes: 1 } };
    if (sql.startsWith("UPDATE notes SET workspace_id = ?") && sql.includes("AND (id, version) IN")) {
      const idClause = sql.match(/id IN \((?:\?,?)+\) AND \(id, version\)/)?.[0] ?? "";
      const count = (idClause.match(/\?/g) ?? []).length;
      const target = String(values[0]); const owner = String(values[1]); const source = String(values[2]);
      const ids = values.slice(3, 3 + count).map(String);
      const pairStart = 3 + count;
      const pairs = Array.from({ length: count }, (_, index) => ({ id: String(values[pairStart + index * 2]), version: Number(values[pairStart + index * 2 + 1]) }));
      const valid = pairs.every((pair) => {
        const note = this.notes.get(pair.id);
        return Boolean(note && note.owner_id === owner && note.workspace_id === source && note.version === pair.version
          && this.workspaces.some((workspace) => workspace.owner_id === owner && workspace.id === target)
          && ![...this.notes.values()].some((other) => other.owner_id === owner && other.workspace_id === target && other.path === note.path));
      });
      if (!valid || ids.length !== count) return { meta: { changes: 0 } };
      for (const pair of pairs) {
        const note = this.notes.get(pair.id)!;
        note.workspace_id = target; note.version++; note.embedding_status = "pending"; note.updated_at = "updated";
      }
      if (this.createAnchorDuringNoteUpdate) this.conversations.set("late-anchor", {
        id: "late-anchor", owner_id: this.owner, workspace_id: source, note_id: ids[0]!, title: "新建立的固定對話",
        model: "model", notes_enabled: 0, web_enabled: 0, source_workspace_ids: "[]"
      });
      return { meta: { changes: count } };
    }
    if (sql.startsWith("UPDATE conversations SET workspace_id = ?") && sql.includes("SELECT count(*) FROM conversations")) {
      const target = String(values[0]); const owner = String(values[1]); const source = String(values[2]);
      const idClause = sql.match(/id IN \((?:\?,?)+\)/)?.[0] ?? "";
      const count = (idClause.match(/\?/g) ?? []).length;
      const anchorIds = values.slice(3, 3 + count).map(String);
      const expectedStart = 5 + count * 3;
      const expected = values.slice(expectedStart, expectedStart + count * 2).map(String);
      const anchorCount = Number(values[expectedStart + count * 2]);
      if (this.failConversationUpdateWithBlocker) {
        this.claims.push({ owner_id: owner, conversation_id: anchorIds[0]!, state: "processing", lease_until: Date.now() + 60_000 });
      }
      const pairs = Array.from({ length: count }, (_, index) => ({ id: expected[index * 2], noteId: expected[index * 2 + 1] }));
      const valid = pairs.every((pair) => {
        const row = this.conversations.get(pair.id!);
        return Boolean(row && row.owner_id === owner && row.workspace_id === source && row.note_id === pair.noteId
          && !this.claims.some((claim) => claim.owner_id === owner && claim.conversation_id === row.id && claim.lease_until > Date.now()));
      });
      if (!valid || anchorCount !== count) return { meta: { changes: 0 } };
      for (const pair of pairs) this.conversations.get(pair.id!)!.workspace_id = target;
      return { meta: { changes: count } };
    }
    if (sql.startsWith("UPDATE note_links SET workspace_id = ?")) {
      const [workspaceId, ownerId, ...noteIds] = values.map(String);
      let changes = 0;
      for (const link of this.links) {
        if (link.owner_id === ownerId && noteIds.includes(link.source_note_id)) { link.workspace_id = workspaceId!; changes += 1; }
      }
      return { meta: { changes } };
    }
    if (sql.startsWith("UPDATE notes SET workspace_id") && !sql.includes("CASE WHEN")) {
      const [target, id, owner, source, version, targetAgain, targetOwner, conflictOwner, conflictWorkspace, path] = values;
      const note = this.notes.get(String(id));
      const conflict = [...this.notes.values()].some((candidate) => candidate.owner_id === conflictOwner && candidate.workspace_id === conflictWorkspace && candidate.path === path && candidate.id !== id);
      if (!note || note.owner_id !== owner || note.workspace_id !== source || note.version !== version || conflict
        || !this.workspaces.some((workspace) => workspace.id === targetAgain && workspace.owner_id === targetOwner)) return { meta: { changes: 0 } };
      note.workspace_id = String(target); note.version++; note.embedding_status = "pending"; note.updated_at = "updated";
      if (this.createAnchorDuringNoteUpdate) this.conversations.set("late-anchor", {
        id: "late-anchor", owner_id: this.owner, workspace_id: String(source), note_id: String(id), title: "新建立的固定對話",
        model: "model", notes_enabled: 0, web_enabled: 0, source_workspace_ids: "[]"
      });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE conversations SET workspace_id") && !sql.includes("CASE WHEN")) {
      const row = this.conversations.get(String(values[1]));
      if (this.failConversationUpdateWithBlocker) {
        this.claims.push({ owner_id: String(values[2]), conversation_id: String(values[1]), state: "processing", lease_until: Date.now() + 60_000 });
      }
      if (!row || row.owner_id !== values[2] || row.workspace_id !== values[3]) return { meta: { changes: 0 } };
      if (sql.includes("note_id = ?")) {
        if (row.note_id !== values[4] || this.claims.some((claim) => claim.conversation_id === row.id && claim.lease_until > Date.now())) return { meta: { changes: 0 } };
      } else if (row.note_id !== null || this.claims.some((claim) => claim.conversation_id === row.id && claim.lease_until > Date.now())) return { meta: { changes: 0 } };
      row.workspace_id = String(values[0]);
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("DELETE FROM note_links")) {
      const [owner, sourceNoteId] = values;
      const previousCount = this.links.length;
      this.links = this.links.filter((link) => link.owner_id !== owner || link.source_note_id !== sourceNoteId);
      return { meta: { changes: previousCount - this.links.length } };
    }
    if (sql.startsWith("INSERT INTO note_links")) {
      const [owner_id, workspace_id, source_note_id, target_title] = values.map(String);
      this.links.push({ owner_id, workspace_id, source_note_id, target_title });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE notes SET workspace_id = CASE WHEN")) {
      const endWhere = sql.lastIndexOf("WHERE owner_id = ? AND id IN (");
      const idClause = sql.slice(endWhere).match(/WHERE owner_id = \? AND id IN \((?:\?,?)+\)/)?.[0] ?? "";
      const count = (idClause.match(/\?/g) ?? []).length - 1;
      const ids = values.slice(-count).map(String); const ownerId = String(values.at(-count - 1));
      const target = String(values[1]);
      const pairStart = 2;
      const expected = Array.from({ length: count }, (_, index) => ({ id: String(values[pairStart + index * 2]), version: Number(values[pairStart + index * 2 + 1]) }));
      const valid = expected.every((pair) => {
        const note = this.notes.get(pair.id);
        return Boolean(note && note.owner_id === ownerId && note.workspace_id === target && note.version === pair.version
          && this.links.filter((link) => link.owner_id === ownerId && link.source_note_id === pair.id).every((link) => link.workspace_id === target));
      }) && ids.every((id) => this.notes.get(id)?.owner_id === ownerId)
        && !this.claims.some((claim) => ids.some((id) => [...this.conversations.values()].some((conversation) => conversation.note_id === id
          && conversation.id === claim.conversation_id)) && claim.lease_until > Date.now())
        && [...this.conversations.values()].filter((conversation) => conversation.owner_id === ownerId && ids.includes(conversation.note_id ?? ""))
          .every((conversation) => conversation.workspace_id === target);
      if (!valid) throw new Error("transaction consistency guard failed");
      return { meta: { changes: count } };
    }
    if (sql.startsWith("UPDATE notes SET workspace_id = CASE")) {
      const [target, version, , noteId, targetWorkspace, expectedLinks, , , , ...rest] = values;
      const combo = sql.includes("AND EXISTS (SELECT 1 FROM conversations WHERE id = ?");
      const conversation = combo ? this.conversations.get(String(rest[0])) : null;
      const note = this.notes.get(String(rest.at(-2)));
      const noteOwner = String(rest.at(-1));
      const movedLinks = this.links.filter((link) => link.owner_id === values[2] && link.source_note_id === noteId);
      const linksOk = movedLinks.length === expectedLinks && movedLinks.every((link) => link.workspace_id === targetWorkspace);
      const pairOk = combo
        ? Boolean(conversation && conversation.owner_id === rest[1] && conversation.workspace_id === rest[2] && conversation.note_id === rest[3])
        : ![...this.conversations.values()].some((item) => item.owner_id === noteOwner && item.note_id === noteId);
      const pending = combo && this.claims.some((claim) => claim.conversation_id === conversation?.id && claim.lease_until > Date.now());
      if (!note || note.owner_id !== noteOwner || note.workspace_id !== target || note.version !== version || !linksOk || !pairOk || pending) {
        if (note) throw new Error("constraint failed");
        return { meta: { changes: 0 } };
      }
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE conversations SET workspace_id = CASE")) {
      const row = this.conversations.get(String(values.at(-2)));
      if (!row || row.owner_id !== values.at(-1) || row.workspace_id !== values[0] || row.note_id !== null
        || this.claims.some((claim) => claim.conversation_id === row.id && claim.lease_until > Date.now())) {
        if (row) throw new Error("constraint failed");
        return { meta: { changes: 0 } };
      }
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("SELECT * FROM notes WHERE id = ?")) {
      const note = this.notes.get(String(values[0]));
      return { meta: { changes: 0 }, note };
    }
    if (sql.startsWith("UPDATE notes SET embedding_status")) return { meta: { changes: 1 } };
    return { meta: { changes: 0 } };
  }
}

function setup() {
  const DB = new MoveDb();
  const env = {
    DB, APP_ENV: "development", DEV_AUTH_EMAIL: "notes@example.com", ACCESS_ALLOWED_EMAIL: "notes@example.com",
    AI: { run: async (_model: string, input: { text: string[] }) => ({ data: input.text.map(() => [0.1, 0.2]) }) },
    NOTE_INDEX: { deleteByIds: async () => {}, upsert: async () => {} }
  } as unknown as Env;
  const context = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  return { DB, env, context };
}

async function call(env: Env, context: ExecutionContext, path: string, body: unknown) {
  return worker.fetch(new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }), env, context);
}

const anchoredMove = { kind: "note", sourceWorkspaceId: "source", targetWorkspaceId: "target", itemId: "note-1" };

describe("manual workspace moves API", () => {
  it("previews link impact and atomically moves an anchored note and conversation", async () => {
    const { DB, env, context } = setup();
    const previewResponse = await call(env, context, "/api/workspace-moves/preview", anchoredMove);
    expect(previewResponse.status).toBe(200);
    const preview = await previewResponse.json() as { snapshot: { version: number; conflicts: string[]; links: unknown[] }; conversation: Conversation };
    expect(preview.snapshot).toMatchObject({ version: 3, conflicts: [] });
    expect(preview.snapshot.links).toHaveLength(2);
    expect(preview.conversation).toMatchObject({ id: "anchored-chat", title: "固定對話" });

    const moved = await call(env, context, "/api/workspace-moves", { ...anchoredMove, expectedVersion: 3, snapshot: preview.snapshot });
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect(DB.notes.get("note-1")).toMatchObject({ workspace_id: "target", version: 4, embedding_status: "pending" });
    expect(DB.conversations.get("anchored-chat")).toMatchObject({ workspace_id: "target", model: "model-original", notes_enabled: 1, web_enabled: 1, source_workspace_ids: '["other-source"]' });
    expect(DB.links.find((link) => link.source_note_id === "note-1")?.workspace_id).toBe("target");
    expect(DB.messages).toEqual([{ id: "message-1", conversation_id: "anchored-chat", content: "歷史訊息" }]);
    expect(DB.usage).toEqual([{ id: "usage-1", conversation_id: "anchored-chat", model: "model-original" }]);
  });

  it("rejects missing, foreign, cross-source, and same-workspace requests", async () => {
    const { env, context } = setup();
    expect((await call(env, context, "/api/workspace-moves/preview", { ...anchoredMove, sourceWorkspaceId: "other" })).status).toBe(404);
    expect((await call(env, context, "/api/workspace-moves/preview", { ...anchoredMove, targetWorkspaceId: "other" })).status).toBe(404);
    expect((await call(env, context, "/api/workspace-moves/preview", { ...anchoredMove, itemId: "missing" })).status).toBe(404);
    expect((await call(env, context, "/api/workspace-moves/preview", { ...anchoredMove, targetWorkspaceId: "source" })).status).toBe(400);
  });

  it("rejects stale versions, changed impacts, and destination path conflicts without writes", async () => {
    const { DB, env, context } = setup();
    const previewResponse = await call(env, context, "/api/workspace-moves/preview", anchoredMove);
    const preview = await previewResponse.json() as { snapshot: { version: number; conflicts: string[]; links: unknown[] } };
    const before = DB.notes.get("note-1")?.workspace_id;
    expect((await call(env, context, "/api/workspace-moves", { ...anchoredMove, expectedVersion: 2, snapshot: preview.snapshot })).status).toBe(409);
    DB.links.push({ owner_id: DB.owner, workspace_id: "source", source_note_id: "backlink", target_title: "Research/Anchor" });
    expect((await call(env, context, "/api/workspace-moves", { ...anchoredMove, expectedVersion: 3, snapshot: preview.snapshot })).status).toBe(409);
    expect(DB.notes.get("note-1")?.workspace_id).toBe(before);

    DB.notes.set("collision", { ...DB.notes.get("note-1")!, id: "collision", workspace_id: "target" });
    const conflictedPreview = await call(env, context, "/api/workspace-moves/preview", anchoredMove);
    const conflicted = await conflictedPreview.json() as { snapshot: { version: number; conflicts: string[]; links: unknown[] } };
    expect(conflicted.snapshot.conflicts).toEqual(["Research/Anchor.md"]);
    expect((await call(env, context, "/api/workspace-moves", { ...anchoredMove, expectedVersion: 3, snapshot: conflicted.snapshot })).status).toBe(409);
    expect(DB.notes.get("note-1")?.workspace_id).toBe("source");
  });

  it("blocks active chat and approval state on the Worker", async () => {
    const { DB, env, context } = setup();
    DB.claims.push({ owner_id: DB.owner, conversation_id: "anchored-chat", state: "processing", lease_until: Date.now() + 30_000 });
    DB.contextConsents.push({ owner_id: DB.owner, conversation_id: "anchored-chat", used_at: null, expires_at: Date.now() + 30_000 });
    DB.consents.push({ owner_id: DB.owner, conversation_id: "anchored-chat", status: "pending", expires_at: Date.now() + 30_000 });
    DB.actions.push({ owner_id: DB.owner, conversation_id: "anchored-chat", status: "approved", expires_at: Date.now() + 30_000 });
    DB.runs.push({ owner_id: DB.owner, conversation_id: "anchored-chat", state: "waiting", updated_at: new Date().toISOString() });
    DB.handoffs.push({ owner_id: DB.owner, conversation_id: "anchored-chat", status: "bound", expires_at: Date.now() + 30_000 });
    const previewResponse = await call(env, context, "/api/workspace-moves/preview", anchoredMove);
    expect((await previewResponse.json() as { blocked: string[] }).blocked).toEqual([
      "對話仍有進行中的 AI 請求。", "對話仍有待處理的筆記範圍授權。", "對話仍有待處理的 Agent 工具同意。",
      "對話仍有待處理的 Agent 操作核准。", "Agent 尚有未完成的操作。", "對話仍有有效的檔案交接。"
    ]);
    const preview = await (await call(env, context, "/api/workspace-moves/preview", anchoredMove)).json() as { snapshot: unknown };
    expect((await call(env, context, "/api/workspace-moves", { ...anchoredMove, expectedVersion: 3, snapshot: preview.snapshot })).status).toBe(409);
    expect(DB.notes.get("note-1")?.workspace_id).toBe("source");
  });

  it("rolls back the note if its anchored conversation cannot be moved", async () => {
    const { DB, env, context } = setup();
    const preview = await (await call(env, context, "/api/workspace-moves/preview", anchoredMove)).json() as { snapshot: unknown };
    DB.failConversationUpdateWithBlocker = true;
    const response = await call(env, context, "/api/workspace-moves", { ...anchoredMove, expectedVersion: 3, snapshot: preview.snapshot });
    expect(response.status).toBe(409);
    expect(DB.notes.get("note-1")).toMatchObject({ workspace_id: "source", version: 3 });
    expect(DB.conversations.get("anchored-chat")?.workspace_id).toBe("source");
    expect(DB.links.filter((link) => link.source_note_id === "note-1").map((link) => link.workspace_id)).toEqual(["source"]);
  });

  it("moves a plain conversation without changing its identity", async () => {
    const { DB, env, context } = setup();
    const input = { kind: "conversation", sourceWorkspaceId: "source", targetWorkspaceId: "target", itemId: "plain-chat" };
    const preview = await (await call(env, context, "/api/workspace-moves/preview", input)).json() as { snapshot: unknown };
    const response = await call(env, context, "/api/workspace-moves", { ...input, snapshot: preview.snapshot });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(DB.conversations.get("plain-chat")).toMatchObject({ workspace_id: "target", model: "model-plain", title: "一般對話" });
  });

  it("moves an anchored note when started from its conversation", async () => {
    const { DB, env, context } = setup();
    const input = { kind: "conversation", sourceWorkspaceId: "source", targetWorkspaceId: "target", itemId: "anchored-chat" };
    const preview = await (await call(env, context, "/api/workspace-moves/preview", input)).json() as { snapshot: { version: number } };
    const response = await call(env, context, "/api/workspace-moves", { ...input, expectedVersion: preview.snapshot.version, snapshot: preview.snapshot });
    expect(response.status).toBe(200);
    expect(DB.notes.get("note-1")?.workspace_id).toBe("target");
    expect(DB.conversations.get("anchored-chat")?.workspace_id).toBe("target");
  });

  it("rolls back when an unanchored note gains a fixed conversation mid-move", async () => {
    const { DB, env, context } = setup();
    const input = { kind: "note", sourceWorkspaceId: "source", targetWorkspaceId: "target", itemId: "source-only" };
    const preview = await (await call(env, context, "/api/workspace-moves/preview", input)).json() as { snapshot: unknown };
    DB.createAnchorDuringNoteUpdate = true;
    const response = await call(env, context, "/api/workspace-moves", { ...input, expectedVersion: 1, snapshot: preview.snapshot });
    expect(response.status).toBe(409);
    expect(DB.notes.get("source-only")?.workspace_id).toBe("source");
    expect(DB.conversations.has("late-anchor")).toBe(false);
  });

  it("allows a note move after displaying link impact", async () => {
    const { DB, env, context } = setup();
    const input = { kind: "note", sourceWorkspaceId: "source", targetWorkspaceId: "target", itemId: "source-only" };
    const preview = await (await call(env, context, "/api/workspace-moves/preview", input)).json() as { snapshot: { version: number; links: unknown[] } };
    expect(preview.snapshot.links).toHaveLength(1);
    const response = await call(env, context, "/api/workspace-moves", { ...input, expectedVersion: 1, snapshot: preview.snapshot });
    expect(response.status).toBe(200);
    expect(DB.notes.get("source-only")).toMatchObject({ workspace_id: "target", version: 2, body: "" });
    expect(DB.links.find((link) => link.source_note_id === "backlink")?.workspace_id).toBe("source");
  });
});
