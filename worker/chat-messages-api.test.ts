import { describe, expect, it } from "vitest";
import worker from "./index";
import type { Env } from "./types";

type TestMessage = {
  id: string; role: string; content: string; owner_id: string; conversation_id: string;
  is_control: number; created_at: string; reply_to_message_id: string | null; selected_reply_id: string | null;
};

class BoundStatement {
  values: unknown[] = [];
  constructor(readonly db: ChatMessagesDb, readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() { return this.db.first<T>(this.sql, this.values); }
  async run() { return this.db.run(this.sql, this.values); }
  async all<T>() { return { results: [] as T[] }; }
}

class ChatMessagesDb {
  readonly owner = "email:notes@example.com";
  readonly conversationId = "conversation-1";
  readonly messages = new Map<string, TestMessage>();
  readonly claims: Array<{ owner_id: string; conversation_id: string; message_id: string; state: string; lease_until: number }> = [];
  readonly aiCalls = new Map<string, { message_id: string | null; cost_usd: number }>();
  claimAtBatch = false;
  lastBatchSql: string[] = [];

  constructor() {
    const add = (id: string, role: string, created_at: string, reply_to_message_id: string | null = null, is_control = 0) => {
      this.messages.set(id, { id, role, content: `${role}-${id}`, owner_id: this.owner, conversation_id: this.conversationId,
        is_control, created_at, reply_to_message_id, selected_reply_id: null });
    };
    add("user-1", "user", "2026-01-01T00:00:00Z");
    add("answer-1a", "assistant", "2026-01-01T00:00:01Z", "user-1");
    add("answer-1b", "assistant", "2026-01-01T00:00:02Z", "user-1");
    add("user-2", "user", "2026-01-02T00:00:00Z");
    add("answer-2", "assistant", "2026-01-02T00:00:01Z", "user-2");
    add("control-1", "user", "2026-01-03T00:00:00Z", null, 1);
    this.messages.get("user-1")!.selected_reply_id = "answer-1b";
    this.messages.get("user-2")!.selected_reply_id = "answer-2";
    this.aiCalls.set("usage-1", { message_id: "answer-1a", cost_usd: 0.25 });
    this.aiCalls.set("usage-2", { message_id: "answer-2", cost_usd: 0.5 });
  }

  prepare(sql: string) { return new BoundStatement(this, sql); }

  async first<T>(sql: string, values: unknown[]): Promise<T | null> {
    if (sql.includes("SELECT id, role, content, created_at FROM messages")) {
      const row = this.messages.get(String(values[0]));
      return (row && row.owner_id === values[2] && row.conversation_id === values[1] && !row.is_control ? row : null) as T | null;
    }
    if (sql.includes("SELECT attempt_id FROM chat_request_claims")) {
      const ownerId = String(values[0]);
      const conversationId = String(values[1]);
      const active = this.claims.find((claim) => claim.owner_id === ownerId && claim.conversation_id === conversationId
        && claim.state === "processing" && claim.lease_until > Number(values[2])
        && (!sql.includes("c.message_id = ?") || claim.message_id === values[3]));
      return (active ? { attempt_id: "active" } : null) as T | null;
    }
    if (sql.includes("SELECT id FROM messages WHERE id = ? AND owner_id = ? AND conversation_id = ?")) {
      const row = this.messages.get(String(values[0]));
      return (row && row.owner_id === values[1] && row.conversation_id === values[2]
        && row.reply_to_message_id === values[3] && row.role === "assistant" && !row.is_control ? { id: row.id } : null) as T | null;
    }
    return null;
  }

  async run(sql: string, values: unknown[]) {
    if (sql.includes("UPDATE messages SET selected_reply_id = ?")) {
      const row = this.messages.get(String(values[1]));
      if (row && row.owner_id === values[2] && row.conversation_id === values[3]) row.selected_reply_id = String(values[0]);
      return { meta: { changes: row ? 1 : 0 } };
    }
    return { meta: { changes: 1 } };
  }

  async batch(statements: BoundStatement[]) {
    this.lastBatchSql = statements.map((statement) => statement.sql);
    if (this.claimAtBatch) {
      this.claims.push({ owner_id: this.owner, conversation_id: this.conversationId, message_id: "user-1", state: "processing", lease_until: Date.now() + 60000 });
      return statements.map(() => ({ meta: { changes: 0 } }));
    }
    for (const statement of statements) {
      const { sql, values } = statement;
      if (sql.includes("DELETE FROM messages WHERE owner_id = ?")) {
        const [ownerId, conversationId, targetId, createdAt, , targetMessageId] = values;
        for (const [id, row] of this.messages) {
          const after = row.created_at > String(createdAt) || (row.created_at === createdAt && row.id > String(targetMessageId));
          if (row.owner_id === ownerId && row.conversation_id === conversationId
            && (row.reply_to_message_id === targetId || after)) {
            this.messages.delete(id);
            for (const call of this.aiCalls.values()) if (call.message_id === id) call.message_id = null;
          }
        }
      } else if (sql.includes("UPDATE messages SET content = ?")) {
        const row = this.messages.get(String(values[1]));
        if (row) { row.content = String(values[0]); row.selected_reply_id = null; }
      } else if (sql.includes("UPDATE messages SET selected_reply_id = NULL")) {
        const row = this.messages.get(String(values[0]));
        if (row) row.selected_reply_id = null;
      }
    }
    return statements.map(() => ({ meta: { changes: 1 } }));
  }
}

function setup() {
  const DB = new ChatMessagesDb();
  const env = { DB, APP_ENV: "development", DEV_AUTH_EMAIL: "notes@example.com", ACCESS_ALLOWED_EMAIL: "notes@example.com" } as unknown as Env;
  const context = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  return { DB, env, context };
}

function actionRequest(messageId: string, action: string, method = "POST", body = "{}", conversationId = "conversation-1") {
  return new Request(`http://localhost/api/conversations/${conversationId}/messages/${messageId}/${action}`, { method,
    headers: { "content-type": "application/json" }, body });
}

describe("conversation message actions", () => {
  it("rolls back later messages and every answer variant while retaining usage cost", async () => {
    const { DB, env, context } = setup();
    const response = await worker.fetch(actionRequest("user-1", "rollback"), env, context);
    expect(response.status).toBe(200);
    expect([...DB.messages.keys()]).toEqual(["user-1"]);
    expect(DB.aiCalls.get("usage-1")).toEqual({ message_id: null, cost_usd: 0.25 });
    expect(DB.aiCalls.get("usage-2")).toEqual({ message_id: null, cost_usd: 0.5 });
  });

  it("edits only the user message, preserves earlier turns, and truncates its answers and later turns", async () => {
    const { DB, env, context } = setup();
    const response = await worker.fetch(actionRequest("user-2", "edit", "PATCH", JSON.stringify({ content: "corrected question" })), env, context);
    expect(response.status).toBe(200);
    expect([...DB.messages.keys()]).toEqual(["user-1", "answer-1a", "answer-1b", "user-2"]);
    expect(DB.messages.get("user-2")?.content).toBe("corrected question");
    expect(DB.messages.get("user-2")?.selected_reply_id).toBeNull();
    expect(DB.aiCalls.get("usage-2")).toEqual({ message_id: null, cost_usd: 0.5 });
  });

  it("rejects assistant, control, and foreign-owner targets", async () => {
    const { DB, env, context } = setup();
    expect((await worker.fetch(actionRequest("answer-1a", "rollback"), env, context)).status).toBe(404);
    expect((await worker.fetch(actionRequest("control-1", "rollback"), env, context)).status).toBe(404);
    expect((await worker.fetch(actionRequest("user-1", "rollback", "POST", "{}", "other-conversation"), env, context)).status).toBe(404);
    DB.messages.get("user-1")!.owner_id = "email:other@example.com";
    expect((await worker.fetch(actionRequest("user-1", "rollback"), env, context)).status).toBe(404);
  });

  it("rejects mutations during an active request and accepts only owned variants", async () => {
    const { DB, env, context } = setup();
    DB.claims.push({ owner_id: DB.owner, conversation_id: DB.conversationId, message_id: "user-1", state: "processing", lease_until: Date.now() + 60000 });
    expect((await worker.fetch(actionRequest("user-1", "rollback"), env, context)).status).toBe(409);
    expect((await worker.fetch(actionRequest("user-1", "variant", "PATCH", JSON.stringify({ replyId: "answer-1a" })), env, context)).status).toBe(409);
    DB.claims.length = 0;
    expect((await worker.fetch(actionRequest("user-1", "variant", "PATCH", JSON.stringify({ replyId: "answer-1a" })), env, context)).status).toBe(200);
    expect(DB.messages.get("user-1")?.selected_reply_id).toBe("answer-1a");
    expect((await worker.fetch(actionRequest("user-1", "variant", "PATCH", JSON.stringify({ replyId: "answer-2" })), env, context)).status).toBe(404);
  });

  it("rechecks active claims inside the atomic rollback batch", async () => {
    const { DB, env, context } = setup();
    DB.claimAtBatch = true;
    const response = await worker.fetch(actionRequest("user-1", "rollback"), env, context);
    expect(response.status).toBe(409);
    expect(DB.lastBatchSql[0]).toContain("NOT EXISTS (SELECT 1 FROM chat_request_claims");
    expect([...DB.messages.keys()]).toEqual(["user-1", "answer-1a", "answer-1b", "user-2", "answer-2", "control-1"]);
  });
});
