import { describe, expect, it } from "vitest";
import { prepareAgentTransfer } from "./agent-transfer-tools";
import type { Env } from "./types";

type Note = { id: string; path: string; title: string; version: number; body: string };
class TransferStatement {
  private values: unknown[] = [];
  constructor(private db: TransferDb, private sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async all<T>() { return { results: this.db.all<T>(this.sql, this.values) }; }
  async first<T>() { return this.db.first<T>(this.sql, this.values); }
}

class TransferDb {
  notes: Note[] = [
    { id: "n1", path: "Guides/Plan.md", title: "Plan", version: 2, body: "[[Reference]]" },
    { id: "n2", path: "Guides/Reference.md", title: "Reference", version: 1, body: "Content" },
    { id: "n3", path: "Guides/Not-selected.md", title: "Not selected", version: 1, body: "Content" }
  ];
  targetNotes: Array<{ id: string; path: string; title: string; version: number }> = [];
  anchored = false;
  inbound = false;
  prepare(sql: string) { return new TransferStatement(this, sql); }
  all<T>(sql: string, values: unknown[]): T[] {
    if (sql.includes("SELECT id, name FROM workspaces")) {
      return [{ id: "source", name: "Source" }, { id: "target", name: "Target" }].filter((item) => values.slice(1).includes(item.id)) as T[];
    }
    if (sql.includes("SELECT id, path, title, version, body FROM notes")) {
      return this.notes.filter((item) => values[1] === "source" && values.slice(2).includes(item.id)) as T[];
    }
    if (sql.includes("SELECT id, path, title, version FROM notes")) return this.targetNotes as T[];
    if (sql.includes("SELECT id, path, title FROM notes")) return this.notes.map(({ id, path, title }) => ({ id, path, title })) as T[];
    return [];
  }
  async first<T>(sql: string, _values: unknown[]): Promise<T | null> {
    if (sql.includes("FROM conversations WHERE owner_id")) return this.anchored ? { id: "conversation" } as T : null;
    if (sql.includes("FROM note_links links")) return this.inbound ? { path: "Backlink.md" } as T : null;
    return null;
  }
}

function setup(db = new TransferDb()) {
  return { db, env: { DB: db } as unknown as Env };
}

const args = {
  sourceWorkspaceId: "source", targetWorkspaceId: "target", noteIds: ["n1", "n2"],
  notePaths: ["Guides/Plan.md", "Guides/Reference.md"], expectedVersions: [2, 1], mode: "copy", expectedConflicts: []
};

describe("cross-workspace transfer preflight", () => {
  it("returns the exact owned source, destination, versions, and link-safe set", async () => {
    const { env } = setup();
    const plan = await prepareAgentTransfer(env, "owner-a", args);
    expect(plan).toMatchObject({ source: { id: "source" }, target: { id: "target" }, mode: "copy", conflicts: [] });
    expect(plan?.notes.map((note) => note.path)).toEqual(args.notePaths);
  });

  it("rejects stale version/path snapshots and a target-conflict list that changed", async () => {
    const { db, env } = setup();
    expect(await prepareAgentTransfer(env, "owner-a", { ...args, expectedVersions: [1, 1] })).toBeNull();
    db.targetNotes = [{ id: "existing", path: "Guides/Plan.md", title: "Plan", version: 5 }];
    expect(await prepareAgentTransfer(env, "owner-a", args)).toBeNull();
    const plan = await prepareAgentTransfer(env, "owner-a", { ...args, expectedConflicts: ["Guides/Plan.md@5"] });
    expect(plan?.conflicts).toEqual(["Guides/Plan.md@5"]);
  });

  it("blocks unsafe moves of anchored notes, external backlinks, or unresolved internal links", async () => {
    const { db, env } = setup();
    db.anchored = true;
    expect(await prepareAgentTransfer(env, "owner-a", { ...args, mode: "move" })).toBeNull();
    db.anchored = false;
    db.notes[0]!.body = "[[Not selected]]";
    expect(await prepareAgentTransfer(env, "owner-a", args)).toBeNull();
    db.notes[0]!.body = "Content";
    db.anchored = true;
    expect(await prepareAgentTransfer(env, "owner-a", { ...args, mode: "move" })).toBeNull();
    db.anchored = false; db.inbound = true;
    expect(await prepareAgentTransfer(env, "owner-a", { ...args, mode: "move" })).toBeNull();
  });

  it("rejects identical workspaces and notes that are not all owned by the source", async () => {
    const { env } = setup();
    expect(await prepareAgentTransfer(env, "owner-a", { ...args, targetWorkspaceId: "source" })).toBeNull();
    expect(await prepareAgentTransfer(env, "owner-a", { ...args, noteIds: ["n1", "foreign"], notePaths: args.notePaths, expectedVersions: args.expectedVersions })).toBeNull();
  });
});
