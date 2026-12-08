import { describe, expect, it } from "vitest";
import { classifyImportArchivePath, loadAgentImportPreview, sameOrderedStrings, type AgentFileHandoff } from "./agent-file-tools";
import type { Env } from "./types";

class FileStatement {
  private values: unknown[] = [];
  constructor(private db: FileDb, private sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() { return this.db.first<T>(this.sql, this.values); }
  async all<T>() { return { results: this.db.all<T>(this.sql, this.values) }; }
}

class FileDb {
  handoff: AgentFileHandoff = { id: "handoff-1", owner_id: "owner-a", workspace_id: "workspace-a", conversation_id: "conversation-a",
    request_id: "request-a", file_name: "notes.zip", file_hash: "a".repeat(64),
    payload_json: JSON.stringify([{ path: "Plan.md", content: "private note body" }, { path: "New.md", content: "new" }]),
    summary_json: "{}", status: "bound", expires_at: 5000 };
  notes = [{ id: "note-1", path: "Plan.md", version: 3 }];
  prepare(sql: string) { return new FileStatement(this, sql); }
  async first<T>(sql: string, values: unknown[]): Promise<T | null> {
    if (sql.includes("FROM agent_file_handoffs")) {
      if (values[0] === "handoff-1" && values[1] === "owner-a" && values[2] === "workspace-a" && values[3] === "conversation-a"
        && values[4] === "request-a" && this.handoff.expires_at > Number(values[5])) return this.handoff as T;
    }
    return null;
  }
  all<T>(sql: string, values: unknown[]): T[] {
    if (sql.includes("FROM notes WHERE owner_id = ? AND workspace_id = ?")) {
      return this.notes.filter(() => values[0] === "owner-a" && values[1] === "workspace-a") as T[];
    }
    return [];
  }
}

function setup() {
  const db = new FileDb();
  return { db, env: { DB: db } as unknown as Env };
}

const args = { handoffId: "handoff-1", fileHash: "a".repeat(64), fileName: "notes.zip", workspaceId: "workspace-a" };

describe("short-lived Agent ZIP handoffs", () => {
  it("returns metadata and conflict versions while keeping import bodies separate", async () => {
    const { env } = setup();
    const preview = await loadAgentImportPreview(env, "owner-a", "conversation-a", "request-a", args, 1000);
    expect(preview?.files).toEqual([
      { path: "Plan.md", conflict: true, existingNoteId: "note-1", existingVersion: 3 },
      { path: "New.md", conflict: false }
    ]);
    expect(preview?.expectedConflicts).toEqual(["Plan.md@3"]);
    expect(preview?.entries[0]?.content).toBe("private note body");
  });

  it("rejects cross-owner, cross-workspace, cross-request, expired, and modified-file tokens", async () => {
    const { db, env } = setup();
    expect(await loadAgentImportPreview(env, "owner-b", "conversation-a", "request-a", args, 1000)).toBeNull();
    expect(await loadAgentImportPreview(env, "owner-a", "conversation-b", "request-a", args, 1000)).toBeNull();
    expect(await loadAgentImportPreview(env, "owner-a", "conversation-a", "request-b", args, 1000)).toBeNull();
    expect(await loadAgentImportPreview(env, "owner-a", "conversation-a", "request-a", { ...args, fileHash: "b".repeat(64) }, 1000)).toBeNull();
    db.handoff.expires_at = 1000;
    expect(await loadAgentImportPreview(env, "owner-a", "conversation-a", "request-a", args, 1000)).toBeNull();
  });

  it("compares conflict snapshots exactly and in order", () => {
    expect(sameOrderedStrings(["A.md@1", "B.md@2"], ["A.md@1", "B.md@2"])).toBe(true);
    expect(sameOrderedStrings(["B.md@2", "A.md@1"], ["A.md@1", "B.md@2"])).toBe(false);
    expect(sameOrderedStrings(["A.md@1"], ["A.md@2"])).toBe(false);
  });

  it("rejects unsafe ZIP paths, normalizes separators, and marks non-Markdown files unsupported", () => {
    expect(classifyImportArchivePath("Notes\\Plan.md")).toEqual({ kind: "markdown", path: "Notes/Plan.md" });
    expect(classifyImportArchivePath("../secret.md")).toEqual({ kind: "unsafe" });
    expect(classifyImportArchivePath("/absolute.md")).toEqual({ kind: "unsafe" });
    expect(classifyImportArchivePath("C:/secret.md")).toEqual({ kind: "unsafe" });
    expect(classifyImportArchivePath("assets/image.png")).toEqual({ kind: "unsupported" });
  });
});
