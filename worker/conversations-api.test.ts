import { describe, expect, it } from "vitest";
import worker from "./index";
import type { Env } from "./types";

type Row = Record<string, unknown> & {
  id: string; role: string; content: string; owner_id: string; conversation_id: string;
  is_control: number; created_at: string; reply_to_message_id: string | null; selected_reply_id: string | null;
  reasoning: string | null; timeline_json: string | null;
};

class Statement {
  private values: unknown[] = [];
  constructor(private readonly db: ConversationsDb, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() { return this.db.first<T>(this.sql, this.values); }
  async all<T>() { return { results: this.db.all<T>(this.sql, this.values) }; }
  async run() { return { meta: { changes: 0 } }; }
}

class ConversationsDb {
  readonly owner = "email:notes@example.com";
  readonly conversation: { id: string; owner_id: string; workspace_id: string; title: string; note_id: string | null; subtitle: string; source_workspace_ids: string } = {
    id: "conversation-1", owner_id: this.owner, workspace_id: "workspace-1", title: "對話一", note_id: null,
    subtitle: "", source_workspace_ids: "[]" };
  anchorNoteTitle: string | null = null;
  readonly messages = new Map<string, Row>();
  pending = false;
  pendingApprovalActive = true;
  pendingSessionKey = "dev:notes@example.com";
  continuationQuery: { sql: string; values: unknown[] } | null = null;
  constructor() {
    for (let index = 1; index <= 21; index++) {
      const userId = `user-${String(index).padStart(3, "0")}`;
      const answerId = `answer-${String(index).padStart(3, "0")}`;
      const createdAt = `2026-01-01 00:${String(index).padStart(2, "0")}:00`;
      this.add({ id: userId, role: "user", content: `question-${index}`, created_at: createdAt, selected_reply_id: answerId });
      this.add({ id: answerId, role: "assistant", content: `answer-${index}`, created_at: `${createdAt.slice(0, -2)}01`, reply_to_message_id: userId,
        reasoning: index === 21 ? "private reasoning" : null });
    }
    const latestUser = this.messages.get("user-021")!;
    latestUser.selected_reply_id = "answer-021-v2";
    this.add({ id: "answer-021-v1", role: "assistant", content: "alternate one", created_at: "2026-01-01 00:21:02", reply_to_message_id: "user-021" });
    this.add({ id: "answer-021-v2", role: "assistant", content: "alternate two full text", created_at: "2026-01-01 00:21:03", reply_to_message_id: "user-021",
      reasoning: "private reasoning", timeline_json: JSON.stringify([{ type: "reasoning", start: 0, end: 16 }, { type: "tool", toolId: "call-1" }]) });
    this.add({ id: "status-1", role: "assistant", content: "已取消擴大筆記檢索；原問題未使用額外筆記脈絡。", created_at: "2026-01-01 00:22:00", reply_to_message_id: "user-021" });
    this.messages.get("status-1")!.is_control = 0;
  }
  private add(input: Partial<Row> & Pick<Row, "id" | "role" | "content" | "created_at">) {
    this.messages.set(input.id, { ...input, id: input.id, owner_id: this.owner, conversation_id: this.conversation.id, role: input.role,
      content: input.content, is_control: input.is_control ?? 0, created_at: input.created_at,
      reply_to_message_id: input.reply_to_message_id ?? null, selected_reply_id: input.selected_reply_id ?? null,
      reasoning: input.reasoning ?? null, timeline_json: input.timeline_json ?? null });
  }
  prepare(sql: string) { return new Statement(this, sql); }
  async first<T>(sql: string, values: unknown[]): Promise<T | null> {
    if (sql.includes("FROM conversations c LEFT JOIN notes")) {
      return (values[0] === this.conversation.id && values[1] === this.owner && this.conversation.owner_id === values[1]
        ? { title: this.conversation.title, note_id: this.conversation.note_id, subtitle: this.conversation.subtitle, anchor_note_title: this.anchorNoteTitle }
        : null) as T | null;
    }
    if (sql.includes("SELECT title FROM notes WHERE id = ? AND owner_id = ?")) {
      return (values[0] === "note-1" && values[1] === this.owner && this.anchorNoteTitle
        ? { title: this.anchorNoteTitle } : null) as T | null;
    }
    if (sql.includes("FROM conversations WHERE id = ? AND owner_id = ?")) {
      return (values[0] === this.conversation.id && values[1] === this.owner && this.conversation.owner_id === values[1] ? this.conversation : null) as T | null;
    }
    if (sql.includes("SELECT message_id FROM agent_tool_runs")) {
      return (this.pending && values[0] === this.owner && values[1] === this.conversation.id && values[2] === "request-1"
        ? { message_id: "user-021" } : null) as T | null;
    }
    if (sql.includes("SELECT r.continuation_json FROM agent_tool_runs")) {
      this.continuationQuery = { sql, values };
      const valid = this.pending && this.pendingApprovalActive && values[0] === this.owner && values[1] === this.conversation.id
        && values[2] === "user-021" && values[3] === "request-1"
        && values[4] === this.pendingSessionKey && values[4] === values[6];
      const continuation = { reasoning: "hidden pending reasoning", timeline: [
        { type: "reasoning", start: 0, end: 7 }, { type: "tool", toolId: "call-pending" }
      ], toolEvents: [{ id: "call-pending", order: 1, name: "search_notes", label: "搜尋筆記", status: "等待授權" }] };
      return (valid ? { continuation_json: JSON.stringify(continuation) } : null) as T | null;
    }
    const message = this.messages.get(String(values[0]));
    if (!message || message.owner_id !== values[2] || message.conversation_id !== values[1] || message.is_control) return null;
    if (sql.includes("SELECT reasoning FROM messages")) return { reasoning: message.reasoning } as T;
    if (sql.includes("SELECT id, role, content, sources")) {
      if (message.role !== "assistant") return null;
      return { ...message, sources: "[]", proposal_json: null, context_json: null, has_reasoning: Number(Boolean(message.reasoning)) } as T;
    }
    return null;
  }
  all<T>(sql: string, values: unknown[]): T[] {
    if (sql.includes("FROM messages u INDEXED BY idx_messages_user_cursor")) {
      return [...this.messages.values()]
        .filter((user) => user.owner_id === values.at(-2) && user.conversation_id === values.at(-1)
          && user.role === "user" && !user.is_control)
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
        .map((user) => {
          const reply = this.messages.get(String(user.selected_reply_id));
          const answer = reply && reply.owner_id === user.owner_id && reply.conversation_id === user.conversation_id
            && reply.reply_to_message_id === user.id && reply.role === "assistant" && !reply.is_control
            && !reply.content.startsWith("已取消擴大") ? reply : null;
          return { role: "user", content: user.content, created_at: user.created_at, selected_reply_id: user.selected_reply_id,
            assistant_content: answer?.content ?? null, assistant_created_at: answer?.created_at ?? null,
            assistant_sources: (answer?.sources as string | undefined) ?? null,
            assistant_tool_events_json: (answer?.tool_events_json as string | undefined) ?? null,
            assistant_timeline_json: answer?.timeline_json ?? null };
        }) as T[];
    }
    if (sql.includes("SELECT * FROM messages WHERE owner_id = ? AND conversation_id = ?")) {
      return [...this.messages.values()].filter((row) => row.owner_id === values[0] && row.conversation_id === values[1])
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)) as T[];
    }
    if (sql.includes("FROM agent_tool_approvals")) return (this.pending ? [{ token: "token-1", message_id: "user-021", request_id: "request-1",
      capability: "notes", purpose: "search", target: "", sequence: 1, total: 1 }] : []) as T[];
    if (sql.includes("FROM agent_action_approvals")) return [];
    if (sql.includes("FROM ai_calls WHERE conversation_id")) return [];
    if (sql.includes("SELECT id, selected_reply_id, created_at, role, content FROM messages")) {
      let turns = [...this.messages.values()].filter((row) => row.role === "user" && !row.is_control && row.conversation_id === values[0] && row.owner_id === values[1]);
      if (values[2] && values[3]) turns = turns.filter((row) => row.created_at < String(values[2])
        || (row.created_at === String(values[2]) && row.id < String(values[3])));
      return turns.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)).slice(0, 21) as T[];
    }
    if (sql.includes("substr(content, 1, 180) AS summary")) {
      const ids = values.slice(6).map(String);
      return [...this.messages.values()].filter((row) => ids.includes(row.reply_to_message_id ?? "") && row.role === "assistant" && !row.is_control
        && !row.content.startsWith("已取消擴大"))
        .map((row) => ({ id: row.id, reply_to_message_id: row.reply_to_message_id, created_at: row.created_at,
          length: row.content.length, summary: row.content.slice(0, 180), has_reasoning: Number(Boolean(row.reasoning)),
          has_timeline: Number(Boolean(row.timeline_json)) })) as T[];
    }
    if (sql.includes("AND id IN (")) {
      const ids = values.slice(6).map(String);
      return [...this.messages.values()].filter((row) => ids.includes(row.id) && row.role === "assistant" && !row.is_control)
        .map(({ reasoning, ...row }) => ({ ...row, sources: "[]", proposal_json: null, context_json: null, has_reasoning: Number(Boolean(reasoning)) })) as T[];
    }
    return [];
  }
}

function setup() {
  const DB = new ConversationsDb();
  const env = { DB, APP_ENV: "development", DEV_AUTH_EMAIL: "notes@example.com", ACCESS_ALLOWED_EMAIL: "notes@example.com" } as unknown as Env;
  const context = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  return { DB, env, context };
}

describe("conversation history APIs", () => {
  it("returns the newest 20 turns, selected text, and only variant summaries", async () => {
    const { env, context } = setup();
    const response = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1"), env, context);
    expect(response.status).toBe(200);
    const result = await response.json() as { messages: Array<Record<string, unknown>>; page: { hasOlder: boolean; olderCursor: string | null } };
    expect(result.messages).toHaveLength(40);
    expect(result.messages[0]).toMatchObject({ id: "user-002", role: "user" });
    expect(result.messages.at(-1)).toMatchObject({ id: "answer-021-v2", content: "alternate two full text" });
    const selected = result.messages.at(-1)!;
    expect(selected).not.toHaveProperty("reasoning");
    expect(selected).not.toHaveProperty("timeline_json");
    expect(selected.timeline).toEqual([{ type: "reasoning", start: 0, end: 16 }, { type: "tool", toolId: "call-1" }]);
    expect(selected.variants).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "answer-021-v1", summary: "alternate one" }),
      expect.objectContaining({ id: "answer-021-v2", summary: "alternate two full text" })
    ]));
    expect(result.messages.some((message) => message.id === "status-1")).toBe(false);
    expect(result.page.hasOlder).toBe(true);
    expect(result.page.olderCursor).toBeTruthy();
  });

  it("loads older pages without overlapping the current turn range", async () => {
    const { env, context } = setup();
    const first = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1"), env, context);
    const page = (await first.json() as { page: { olderCursor: string } }).page;
    const older = await worker.fetch(new Request(`http://localhost/api/conversations/conversation-1?before=${encodeURIComponent(page.olderCursor)}`), env, context);
    const result = await older.json() as { messages: Array<{ id: string }>; page: { hasOlder: boolean } };
    expect(result.messages.map((message) => message.id)).toEqual(["user-001", "answer-001"]);
    expect(result.page.hasOlder).toBe(false);
  });

  it("does not guess a selected answer when the stored pointer is invalid", async () => {
    const { DB, env, context } = setup();
    DB.messages.get("user-021")!.selected_reply_id = "status-1";
    const response = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1?before=invalid"), env, context);
    expect(response.status).toBe(400);
    const page = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1"), env, context);
    const result = await page.json() as { messages: Array<Record<string, unknown>> };
    const user = result.messages.find((message) => message.id === "user-021");
    expect(user?.selected_reply_id).toBeNull();
    expect(result.messages.some((message) => String(message.id) === "status-1" || String(message.id).startsWith("answer-021"))).toBe(false);
  });

  it("scopes version text and reasoning reads to an owned assistant message", async () => {
    const { DB, env, context } = setup();
    const detail = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/messages/answer-021-v2"), env, context);
    expect(await detail.json()).toMatchObject({ message: { id: "answer-021-v2", content: "alternate two full text",
      timeline: [{ type: "reasoning", start: 0, end: 16 }, { type: "tool", toolId: "call-1" }] } });
    const reasoning = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/messages/answer-021-v2/reasoning"), env, context);
    await expect(reasoning.json()).resolves.toEqual({ reasoning: "private reasoning" });
    DB.messages.get("answer-021-v2")!.owner_id = "email:other@example.com";
    expect((await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/messages/answer-021-v2"), env, context)).status).toBe(404);
    expect((await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/messages/answer-021-v2/reasoning"), env, context)).status).toBe(404);
  });

  it("restores only references for an active pending continuation and scopes lazy reads", async () => {
    const { DB, env, context } = setup();
    DB.pending = true;
    const history = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1"), env, context);
    const result = await history.json() as { messages: Array<Record<string, unknown>> };
    const pending = result.messages.find((message) => message.id === "pending-request-1-assistant")!;
    expect(pending).toMatchObject({ pending_request_id: "request-1", has_reasoning: true,
      timeline: [{ type: "reasoning", start: 0, end: 7 }, { type: "tool", toolId: "call-pending" }],
      tools: [{ id: "call-pending", status: "等待授權" }] });
    expect(pending).not.toHaveProperty("reasoning");
    const reasoning = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/pending/request-1/reasoning"), env, context);
    expect(reasoning.status).toBe(200);
    expect(await reasoning.json()).toEqual({ reasoning: "hidden pending reasoning" });
    expect(DB.continuationQuery?.sql).toContain("a.session_key = ? AND a.status = 'pending' AND a.expires_at > ?");
    expect(DB.continuationQuery?.values[4]).toBe(DB.continuationQuery?.values[6]);
    DB.pendingSessionKey = "another-session";
    expect((await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/pending/request-1/reasoning"), env, context)).status).toBe(404);
    DB.pendingSessionKey = "dev:notes@example.com";
    DB.pendingApprovalActive = false;
    const denied = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/pending/request-1/reasoning"), env, context);
    expect(denied.status).toBe(404);
  });

  it("exports every saved turn with only the currently selected answer", async () => {
    const { DB, env, context } = setup();
    DB.messages.get("user-001")!.created_at = "2026-01-01 00:02:00";
    DB.messages.get("answer-001")!.created_at = "2026-01-02 00:00:00";
    DB.messages.get("answer-021-v2")!.sources = JSON.stringify([
      { type: "web", title: "外部來源", url: "https://example.com/page", excerpt: "不匯出摘錄" },
      { type: "note", title: "筆記標題", path: "notes/one.md", excerpt: "不匯出筆記摘錄" }
    ]);
    DB.messages.get("answer-021-v2")!.tool_events_json = JSON.stringify([
      { id: "call-1", order: 2, name: "internal_tool", label: "搜尋網頁", status: "完成", detail: "摘要", input: "private input", result: "private result" }
    ]);
    DB.messages.get("answer-021-v2")!.timeline_json = JSON.stringify([
      { type: "reasoning", start: 0, end: 16 }, { type: "tool", toolId: "call-1" }
    ]);
    const response = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/export?format=markdown"), env, context);
    const markdown = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-disposition")).toContain("filename*=UTF-8''");
    expect(markdown.match(/^## 使用者$/gm)).toHaveLength(21);
    expect(markdown.match(/^## 助理$/gm)).toHaveLength(21);
    expect(markdown.indexOf("answer-1")).toBeLessThan(markdown.indexOf("question\\-2"));
    expect(markdown).toContain("時間：2026-01-02 00:00:00 UTC");
    expect(markdown).toContain("alternate two full text");
    expect(markdown).not.toContain("alternate one");
    expect(markdown).not.toContain("private reasoning");
    expect(markdown).toContain("搜尋網頁");
    expect(markdown).toContain("https://example.com/page");
    expect(markdown).toContain("notes/one\\.md");
    expect(markdown).not.toContain("private input");
    expect(markdown).not.toContain("private result");
    expect(markdown).not.toContain("不匯出");
  });

  it("keeps a broken or cross-owner selected pointer unanswered", async () => {
    const { DB, env, context } = setup();
    DB.messages.get("user-021")!.selected_reply_id = "status-1";
    const invalid = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/export?format=markdown"), env, context);
    expect((await invalid.text()).slice(-300)).not.toContain("已取消擴大筆記檢索");

    DB.messages.get("user-021")!.selected_reply_id = "answer-021-v2";
    DB.messages.get("answer-021-v2")!.owner_id = "email:other@example.com";
    const response = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/export?format=markdown"), env, context);
    const markdown = await response.text();
    const finalTurn = markdown.slice(markdown.lastIndexOf("## 使用者"));
    expect(finalTurn).toContain("question\\-21");
    expect(finalTurn).not.toContain("alternate two full text");

    DB.messages.get("answer-021-v2")!.owner_id = DB.owner;
    DB.messages.get("answer-021-v2")!.conversation_id = "another-conversation";
    const wrongConversation = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/export?format=markdown"), env, context);
    expect((await wrongConversation.text()).slice(-300)).not.toContain("alternate two full text");
  });

  it("exports scoped raw JSON and rejects unknown formats and foreign conversations", async () => {
    const { DB, env, context } = setup();
    const response = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/export?format=json"), env, context);
    const result = await response.json() as { conversations: unknown[]; messages: Array<{ id: string }>; aiCalls: unknown[] };
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("content-disposition")).toContain(".json");
    expect(result.conversations).toHaveLength(1);
    expect(result.messages).toHaveLength(45);
    expect(result.aiCalls).toEqual([]);
    expect((await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/export?format=csv"), env, context)).status).toBe(400);
    DB.messages.clear();
    const empty = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/export?format=json"), env, context);
    const emptyResult = await empty.json() as { conversations: unknown[]; messages: unknown[]; aiCalls: unknown[] };
    expect(emptyResult.conversations).toHaveLength(1);
    expect(emptyResult.messages).toEqual([]);
    expect(emptyResult.aiCalls).toEqual([]);
    DB.conversation.owner_id = "email:other@example.com";
    expect((await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/export?format=json"), env, context)).status).toBe(404);
  });

  it("uses the note-anchored display title for both download filenames", async () => {
    const { DB, env, context } = setup();
    DB.conversation.note_id = "note-1";
    DB.conversation.subtitle = "章節副標題";
    DB.anchorNoteTitle = "父筆記";
    const markdown = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/export?format=markdown"), env, context);
    expect(await markdown.text()).toContain("# 父筆記 · 章節副標題");
    const json = await worker.fetch(new Request("http://localhost/api/conversations/conversation-1/export?format=json"), env, context);
    expect(json.headers.get("content-disposition")).toContain("%E7%88%B6%E7%AD%86%E8%A8%98");
    expect(json.headers.get("content-disposition")).toContain("%E7%AB%A0%E7%AF%80%E5%89%AF%E6%A8%99%E9%A1%8C");
  });
});
