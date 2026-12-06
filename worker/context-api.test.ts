import { describe, expect, it } from "vitest";
import worker from "./index";
import type { Env } from "./types";

class TestDb {
  readonly note = { id: "note-1", owner_id: "email:notes@example.com", workspace_id: "workspace-1", path: "note.md", title: "Note", body: "body", version: 1 };
  readonly conversation = { id: "conversation-1", note_id: "note-1", workspace_id: "workspace-1", owner_id: "email:notes@example.com" };
  readonly messages = new Map<string, { content: string; is_control: number }>([["assistant-1", { content: "waiting", is_control: 1 }]]);
  readonly consents = new Map<string, { owner_id: string; assistant_message_id: string; used_at: string | null }>([["token-1", { owner_id: "email:notes@example.com", assistant_message_id: "assistant-1", used_at: null }]]);

  prepare(sql: string) {
    let values: unknown[] = [];
    const db = this;
    return {
      bind(...args: unknown[]) { values = args; return this; },
      async first<T>() {
        if (sql.includes("FROM notes WHERE id = ? AND owner_id = ?")) {
          return (values[0] === db.note.id && values[1] === db.note.owner_id ? db.note : null) as T | null;
        }
        if (sql.includes("FROM conversations WHERE note_id = ? AND owner_id = ?")) {
          return (values[0] === db.conversation.note_id && values[1] === db.conversation.owner_id ? db.conversation : null) as T | null;
        }
        if (sql.includes("SELECT assistant_message_id FROM context_consents")) {
          const row = db.consents.get(String(values[0]));
          return (row && row.owner_id === values[1] ? { assistant_message_id: row.assistant_message_id } : null) as T | null;
        }
        if (sql.includes("DELETE FROM context_consents") && sql.includes("RETURNING assistant_message_id")) {
          const row = db.consents.get(String(values[0]));
          if (!row || row.owner_id !== values[1] || row.used_at) return null;
          db.consents.delete(String(values[0]));
          return { assistant_message_id: row.assistant_message_id } as T;
        }
        if (sql.includes("SELECT used_at, assistant_message_id FROM context_consents")) {
          const row = db.consents.get(String(values[0]));
          return (row && row.owner_id === values[1] ? { used_at: row.used_at, assistant_message_id: row.assistant_message_id } : null) as T | null;
        }
        return null;
      },
      async run() {
        if (sql.includes("UPDATE messages SET content = ?")) {
          const row = db.messages.get(String(values[1]));
          if (row) { row.content = String(values[0]); row.is_control = 0; }
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.includes("DELETE FROM context_consents")) {
          const row = db.consents.get(String(values[0]));
          if (row?.owner_id === values[1]) db.consents.delete(String(values[0]));
          return { meta: { changes: row?.owner_id === values[1] ? 1 : 0 } };
        }
        return { meta: { changes: 1 } };
      },
      async all<T>() { return { results: [] as T[] }; }
    };
  }
}

function setup() {
  const DB = new TestDb();
  const env = { DB, APP_ENV: "development", DEV_AUTH_EMAIL: "notes@example.com", ACCESS_ALLOWED_EMAIL: "notes@example.com" } as unknown as Env;
  const context = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  return { DB, env, context };
}

describe("note-bound conversation APIs", () => {
  it("returns only the signed-in owner's note conversation", async () => {
    const { env, context } = setup();
    const response = await worker.fetch(new Request("http://localhost/api/notes/note-1/conversation"), env, context);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ conversation: expect.objectContaining({ id: "conversation-1" }) });
  });

  it("does not expose another owner's note or conversation", async () => {
    const { DB, env, context } = setup();
    DB.note.owner_id = "email:other@example.com";
    DB.conversation.owner_id = "email:other@example.com";
    const response = await worker.fetch(new Request("http://localhost/api/notes/note-1/conversation"), env, context);
    expect(response.status).toBe(404);
  });

  it("keeps legacy consent notifications hidden and rejects consent cancellation", async () => {
    const { DB, env, context } = setup();
    const response = await worker.fetch(new Request("http://localhost/api/context-consents/token-1", { method: "DELETE" }), env, context);
    expect(response.status).toBe(410);
    expect(DB.messages.get("assistant-1")).toEqual({ content: "waiting", is_control: 1 });

    const second = setup();
    second.DB.consents.get("token-1")!.owner_id = "email:other@example.com";
    const denied = await worker.fetch(new Request("http://localhost/api/context-consents/token-1", { method: "DELETE" }), second.env, second.context);
    expect(denied.status).toBe(410);
    expect(second.DB.consents.has("token-1")).toBe(true);
    expect(second.DB.messages.get("assistant-1")?.is_control).toBe(1);
  });

  it("rejects stale consent tokens before checking model credentials", async () => {
    const { DB, env, context } = setup();
    DB.consents.get("token-1")!.used_at = "2026-12-06 09:00:00";
    const response = await worker.fetch(new Request("http://localhost/api/chat", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId: "conversation-1", content: "question", consentToken: "token-1" }) }), env, context);
    expect(response.status).toBe(410);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("已停用") });
    expect(DB.messages.get("assistant-1")).toEqual({ content: "waiting", is_control: 1 });
  });
});
