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
  readonly conversation = { id: "conversation-1", owner_id: this.owner, workspace_id: "workspace-1", source_workspace_ids: "[]" };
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
    this.messages.set(input.id, { id: input.id, owner_id: this.owner, conversation_id: this.conversation.id, role: input.role,
      content: input.content, is_control: input.is_control ?? 0, created_at: input.created_at,
      reply_to_message_id: input.reply_to_message_id ?? null, selected_reply_id: input.selected_reply_id ?? null,
      reasoning: input.reasoning ?? null, timeline_json: input.timeline_json ?? null });
  }
  prepare(sql: string) { return new Statement(this, sql); }
  async first<T>(sql: string, values: unknown[]): Promise<T | null> {
    if (sql.includes("FROM conversations WHERE id = ? AND owner_id = ?")) {
      return (values[0] === this.conversation.id && values[1] === this.owner ? this.conversation : null) as T | null;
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
});
