import { describe, expect, it, vi } from "vitest";
import { findSimilarOwnedNotes, SIMILAR_NOTE_THRESHOLD } from "./agent-note-tools";
import type { Env } from "./types";

class SimilarityStatement {
  private values: unknown[] = [];
  constructor(private readonly db: SimilarityDb, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() { return this.db.first<T>(this.sql, this.values); }
  async all<T>() { return { results: this.db.all<T>(this.sql, this.values) }; }
}

class SimilarityDb {
  unindexed = 0;
  notes: Array<{ id: string; path: string; title: string; version: number }> = [];
  prepare(sql: string) { return new SimilarityStatement(this, sql); }
  first<T>(sql: string, values: unknown[]) {
    expect(sql).toContain("COALESCE(embedding_status, '') != 'ready'");
    expect(values).toEqual(["owner-a", "workspace-a"]);
    return { count: this.unindexed } as T;
  }
  all<T>(sql: string, values: unknown[]) {
    expect(sql).toContain("WHERE owner_id = ? AND workspace_id = ?");
    expect(sql).toContain("embedding_status = 'ready'");
    const ids = values.slice(2).map(String);
    return this.notes.filter((note) => ids.includes(note.id)) as T[];
  }
}

describe("note creation similarity safety", () => {
  it("filters by owner and workspace, verifies current versions, and deduplicates chunks", async () => {
    const db = new SimilarityDb();
    db.notes = [{ id: "note-a", path: "Docs/Plan.md", title: "Plan", version: 3 }];
    const query = vi.fn(async (_vector: number[], options: Record<string, unknown>) => {
      expect(options).toMatchObject({ topK: 50, filter: { owner_id: "owner-a", workspace_id: "workspace-a" }, returnMetadata: "all" });
      return { matches: [
        { score: 0.91, metadata: { note_id: "note-a", note_version: 3, owner_id: "owner-a", workspace_id: "workspace-a" } },
        { score: 0.95, metadata: { note_id: "note-a", note_version: 3, owner_id: "owner-a", workspace_id: "workspace-a" } },
        { score: 0.99, metadata: { note_id: "foreign", note_version: 1, owner_id: "owner-b", workspace_id: "workspace-a" } },
        { score: SIMILAR_NOTE_THRESHOLD - 0.01, metadata: { note_id: "below", note_version: 1, owner_id: "owner-a", workspace_id: "workspace-a" } },
        { score: 0.99, metadata: { note_id: "stale", note_version: 1, owner_id: "owner-a", workspace_id: "workspace-a" } }
      ] };
    });
    const env = { DB: db, NOTE_INDEX: { query } } as unknown as Env;

    await expect(findSimilarOwnedNotes(env, "owner-a", "workspace-a", [1, 0])).resolves.toEqual({
      status: "similar", candidates: [{ id: "note-a", path: "Docs/Plan.md", title: "Plan", version: 3, score: 0.95 }], hasMore: false
    });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("does not report a clean search while notes are unindexed", async () => {
    const db = new SimilarityDb();
    db.unindexed = 1;
    const query = vi.fn();
    const env = { DB: db, NOTE_INDEX: { query } } as unknown as Env;
    await expect(findSimilarOwnedNotes(env, "owner-a", "workspace-a", [1])).resolves.toEqual({
      status: "unavailable", reason: "unindexed-notes", pendingCount: 1
    });
    expect(query).not.toHaveBeenCalled();
  });

  it("reports index failures instead of treating them as no conflict", async () => {
    const db = new SimilarityDb();
    const env = { DB: db, NOTE_INDEX: { query: async () => { throw new Error("index unavailable"); } } } as unknown as Env;
    await expect(findSimilarOwnedNotes(env, "owner-a", "workspace-a", [1])).resolves.toEqual({
      status: "unavailable", reason: "search-unavailable"
    });
  });

  it("caps the confirmation preview and indicates additional similar notes", async () => {
    const db = new SimilarityDb();
    db.notes = Array.from({ length: 6 }, (_, index) => ({
      id: `note-${index}`, path: `Docs/Plan-${index}.md`, title: `Plan ${index}`, version: 2
    }));
    const env = { DB: db, NOTE_INDEX: { query: async () => ({ matches: db.notes.map((note, index) => ({
      score: 0.96 - index / 100,
      metadata: { note_id: note.id, note_version: note.version, owner_id: "owner-a", workspace_id: "workspace-a" }
    })) }) } } as unknown as Env;
    const result = await findSimilarOwnedNotes(env, "owner-a", "workspace-a", [1]);
    expect(result.status).toBe("similar");
    if (result.status !== "similar") return;
    expect(result.candidates).toHaveLength(5);
    expect(result.hasMore).toBe(true);
  });
});
