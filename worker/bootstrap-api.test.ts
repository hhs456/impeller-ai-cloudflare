import { describe, expect, it } from "vitest";
import worker from "./index";
import type { Env } from "./types";

class Statement {
  private values: unknown[] = [];
  constructor(private readonly db: BootstrapDb, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() { return this.db.first<T>(this.sql); }
  async all<T>() { return { results: this.db.all<T>(this.sql, this.values) }; }
  async run() { return { meta: { changes: 0 } }; }
}

class BootstrapDb {
  readonly owner = "email:notes@example.com";
  readonly conversations = [
    { id: "anchored", workspace_id: "workspace-1", note_id: "note-1", title: "筆記對話", subtitle: "已儲存副標題",
      model: "openai/gpt-4o-mini", notes_enabled: 1, web_enabled: 0, source_workspace_ids: "[]", updated_at: "2026-01-02", owner_id: this.owner },
    { id: "general", workspace_id: "workspace-1", note_id: null, title: "一般對話標題", subtitle: null,
      model: "openai/gpt-4o-mini", notes_enabled: 1, web_enabled: 0, source_workspace_ids: "[]", updated_at: "2026-01-01", owner_id: this.owner },
    { id: "other-owner", workspace_id: "workspace-private", note_id: "private-note", title: "他人對話", subtitle: "不可讀取",
      model: "openai/gpt-4o-mini", notes_enabled: 1, web_enabled: 0, source_workspace_ids: "[]", updated_at: "2026-01-03", owner_id: "email:other@example.com" }
  ];

  prepare(sql: string) { return new Statement(this, sql); }
  async first<T>(sql: string) {
    if (sql.includes("FROM ai_preferences") || sql.includes("FROM ai_credentials")) return null;
    return null as T | null;
  }
  all<T>(sql: string, values: unknown[]) {
    if (sql.includes("FROM conversations")) {
      const rows = sql.includes("WHERE owner_id = ?")
        ? this.conversations.filter((conversation) => conversation.owner_id === values[0])
        : this.conversations;
      return rows as T[];
    }
    if (sql.includes("FROM workspaces w")) return [] as T[];
    return [] as T[];
  }
}

describe("bootstrap API", () => {
  it("returns a stable non-credential cache scope and only signed-in owner conversations", async () => {
    const DB = new BootstrapDb();
    const env = { DB, APP_ENV: "development", DEV_AUTH_EMAIL: "notes@example.com", ACCESS_ALLOWED_EMAIL: "notes@example.com" } as unknown as Env;
    const context = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

    const response = await worker.fetch(new Request("http://localhost/api/bootstrap"), env, context);

    expect(response.status).toBe(200);
    const result = await response.json() as { identity: Record<string, unknown>; conversations: Array<Record<string, unknown>> };
    expect(result.identity.email).toBe("notes@example.com");
    expect(result.identity.cacheScope).toMatch(/^[a-f0-9]{64}$/);
    expect(result.identity.cacheScope).not.toContain(DB.owner);
    expect(result.identity).not.toHaveProperty("ownerId");
    expect(result.conversations).toHaveLength(2);
    expect(result.conversations).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "anchored", note_id: "note-1", title: "筆記對話", subtitle: "已儲存副標題" }),
      expect.objectContaining({ id: "general", note_id: null, title: "一般對話標題" })
    ]));
    expect(result.conversations.some((conversation) => conversation.id === "other-owner")).toBe(false);

    const repeated = await worker.fetch(new Request("http://localhost/api/bootstrap"), env, context);
    expect((await repeated.json() as { identity: { cacheScope: string } }).identity.cacheScope).toBe(result.identity.cacheScope);
  });
});
