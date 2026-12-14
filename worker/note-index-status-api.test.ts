import { describe, expect, it } from "vitest";
import worker from "./index";
import type { Env } from "./types";

type Note = { id: string; workspace_id: string; owner_id: string; version: number; embedding_status: string; updated_at: string };

class Statement {
  private values: unknown[] = [];
  constructor(private readonly db: IndexStatusDb, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() { return this.db.first<T>(this.sql, this.values); }
  async all<T>() { return { results: this.db.all<T>(this.sql, this.values) }; }
  async run() { return this.db.run(this.sql, this.values); }
}

class IndexStatusDb {
  readonly notes: Note[] = [
    { id: "stuck", workspace_id: "workspace-1", owner_id: "email:notes@example.com", version: 2, embedding_status: "pending", updated_at: "2020-01-01 00:00:00" },
    { id: "working", workspace_id: "workspace-1", owner_id: "email:notes@example.com", version: 4, embedding_status: "pending", updated_at: new Date().toISOString().slice(0, 19).replace("T", " ") },
    { id: "ready", workspace_id: "workspace-1", owner_id: "email:notes@example.com", version: 1, embedding_status: "ready", updated_at: "2026-12-06 15:00:00" },
    { id: "untracked", workspace_id: "workspace-1", owner_id: "email:notes@example.com", version: 7, embedding_status: "pending", updated_at: "2020-01-01 00:00:00" }
  ];
  prepare(sql: string) { return new Statement(this, sql); }
  async first<T>(sql: string, values: unknown[]): Promise<T | null> {
    if (sql.includes("SELECT id FROM workspaces WHERE id = ? AND owner_id = ?")) {
      return values[0] === "workspace-1" && values[1] === "email:notes@example.com" ? { id: "workspace-1" } as T : null;
    }
    return null;
  }
  all<T>(sql: string, values: unknown[]): T[] {
    if (sql.includes("SELECT id, version, embedding_status FROM notes")) {
      const ids = new Set(values.slice(2) as string[]);
      return this.notes.filter((note) => note.owner_id === values[0] && note.workspace_id === values[1] && ids.has(note.id))
        .map(({ id, version, embedding_status }) => ({ id, version, embedding_status })) as T[];
    }
    return [];
  }
  async run(sql: string, values: unknown[]) {
    if (sql.includes("UPDATE notes SET embedding_status = 'failed'")) {
      for (const note of this.notes) {
        if (note.owner_id === values[0] && note.workspace_id === values[1] && (values.slice(2) as string[]).includes(note.id)
          && note.embedding_status === "pending" && note.updated_at <= new Date(Date.now() - 5 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ")) note.embedding_status = "failed";
      }
    }
    return { meta: { changes: 1 } };
  }
}

function setup() {
  const DB = new IndexStatusDb();
  const env = { DB, APP_ENV: "development", DEV_AUTH_EMAIL: "notes@example.com", ACCESS_ALLOWED_EMAIL: "notes@example.com" } as unknown as Env;
  const context = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  return { DB, env, context };
}

describe("note index status API", () => {
  it("recovers stale pending states and returns fresh status without note bodies", async () => {
    const { DB, env, context } = setup();
    const response = await worker.fetch(new Request("http://localhost/api/workspaces/workspace-1/notes/index-status?ids=stuck,working,ready"), env, context);
    expect(response.status).toBe(200);
    const result = await response.json() as { notes: Array<Record<string, unknown>> };
    expect(result.notes).toEqual([
      { id: "stuck", version: 2, embedding_status: "failed" },
      { id: "working", version: 4, embedding_status: "pending" },
      { id: "ready", version: 1, embedding_status: "ready" }
    ]);
    expect(result.notes.every((note) => !("body" in note))).toBe(true);
    expect(DB.notes[0]?.embedding_status).toBe("failed");
    expect(DB.notes[3]?.embedding_status).toBe("pending");
  });

  it("does not expose another owner's workspace status", async () => {
    const { env, context } = setup();
    const response = await worker.fetch(new Request("http://localhost/api/workspaces/foreign/notes/index-status?ids=stuck"), env, context);
    expect(response.status).toBe(404);
  });

  it("requires a bounded set of tracked note IDs", async () => {
    const { env, context } = setup();
    const response = await worker.fetch(new Request("http://localhost/api/workspaces/workspace-1/notes/index-status?ids="), env, context);
    expect(response.status).toBe(400);
  });
});
