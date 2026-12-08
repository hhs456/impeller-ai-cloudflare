import { describe, expect, it } from "vitest";
import { buildAgentActionConfirmation } from "./agent-actions";
import { executeAgentMessageAction, resolveAgentMessageAction } from "./agent-message-tools";
import type { Env } from "./types";

class MessageStatement {
  private values: unknown[] = [];
  constructor(private db: MessageDb, private sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() { return this.db.first<T>(this.sql, this.values); }
  get boundValues() { return this.values; }
  get statement() { return this.sql; }
}

class MessageDb {
  targetRow = 10;
  currentRow = 20;
  activeOther = false;
  prepare(sql: string) { return new MessageStatement(this, sql); }
  async first<T>(sql: string, values: unknown[]): Promise<T | null> {
    if (sql.includes("SELECT rowid, id, content, created_at FROM messages")) {
      return { rowid: this.targetRow, id: String(values[0]), content: "old text", created_at: "t1" } as T;
    }
    if (sql.includes("SELECT rowid FROM messages")) return { rowid: this.currentRow } as T;
    if (sql.includes("SELECT request_id FROM chat_request_claims")) return this.activeOther ? { request_id: "other" } as T : null;
    if (sql.includes("SELECT COUNT(*) AS count FROM messages")) return { count: 3 } as T;
    return null;
  }
  async batch(statements: MessageStatement[]) {
    for (const statement of statements) {
      expect(statement.statement.match(/\?/gu)?.length ?? 0).toBe(statement.boundValues.length);
    }
    return statements.map((_, index) => ({ meta: { changes: index === 0 ? 1 : index === 7 ? 3 : 1 } }));
  }
}

function setup(db = new MessageDb()) {
  return { db, env: { DB: db } as unknown as Env };
}

describe("confirmed message history operations", () => {
  it("binds the confirmation to current content hash and the exact removal impact", async () => {
    const { env } = setup();
    const args = { conversationId: "conversation-a", messageId: "old-message", content: "new text" };
    const base = buildAgentActionConfirmation("edit_user_message", args)!;
    const snapshot = await resolveAgentMessageAction(env, "owner-a", "conversation-a", "current-message", "request-a",
      "edit_user_message", args, base);
    expect(snapshot?.confirmation.target).toContain("新內容");
    expect(snapshot?.confirmation.target).toContain("SHA-256");
    expect(snapshot?.confirmation.impact).toContain("3 則後續訊息");
    expect(snapshot?.descendantCount).toBe(3);
  });

  it("rejects future message targets and concurrent requests before confirmation", async () => {
    const { db, env } = setup();
    const args = { conversationId: "conversation-a", messageId: "future-message", content: "new" };
    const base = buildAgentActionConfirmation("edit_user_message", args)!;
    db.targetRow = 30;
    expect(await resolveAgentMessageAction(env, "owner-a", "conversation-a", "current-message", "request-a",
      "edit_user_message", args, base)).toBeNull();
    db.targetRow = 10; db.activeOther = true;
    expect(await resolveAgentMessageAction(env, "owner-a", "conversation-a", "current-message", "request-a",
      "edit_user_message", args, base)).toBeNull();
  });

  it("uses guarded, fully bound batched SQL and reports the actual deleted count", async () => {
    const { env } = setup();
    const args = { conversationId: "conversation-a", messageId: "old-message", content: "new text" };
    const base = buildAgentActionConfirmation("edit_user_message", args)!;
    const snapshot = await resolveAgentMessageAction(env, "owner-a", "conversation-a", "current-message", "request-a",
      "edit_user_message", args, base);
    const result = await executeAgentMessageAction(env, "owner-a", "conversation-a", "current-message", "request-a",
      "edit_user_message", args, snapshot!.confirmation);
    expect(result).toEqual({ removedMessages: 3, updatedContent: true });
  });
});
