import { describe, expect, it } from "vitest";
import { assembleNoteContext, loadNoteSources } from "./index";
import type { Env } from "./types";

const ownerId = "owner-1";
const workspaceId = "workspace-1";

const anchor = {
  id: "anchor", owner_id: ownerId, workspace_id: workspaceId, path: "Anchor.md", title: "Anchor", body: "Links to Forward.",
  version: 1, embedding_status: "ready", created_at: "2026-01-01", updated_at: "2026-01-01"
};

const forward = { id: "forward", path: "Forward.md", title: "Forward", body: "Forward note body includes the requested evidence." };
const backlink = { id: "backlink", path: "Backlink.md", title: "Backlink", body: "Backlink note body includes the requested evidence." };

class Statement {
  private values: unknown[] = [];
  constructor(private readonly db: NoteSourcesDb, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async all<T>() { return { results: this.db.all<T>(this.sql, this.values) }; }
}

class NoteSourcesDb {
  prepare(sql: string) { return new Statement(this, sql); }
  all<T>(sql: string, values: unknown[]): T[] {
    if (sql.includes("SELECT tag FROM tags")) return [];
    if (sql.includes("SELECT DISTINCT l.target_title")) {
      return [{ ...forward, target_title: "Forward" }] as T[];
    }
    if (sql.includes("SELECT DISTINCT n.id, n.path, n.title, n.body FROM note_links l JOIN notes n\n      ON n.id = l.source_note_id")) {
      return [backlink] as T[];
    }
    if (sql.includes("SELECT DISTINCT n.id, n.path, n.title FROM note_links l")) {
      return [forward, backlink].map(({ id, path, title }) => ({ id, path, title })) as T[];
    }
    if (sql.includes("SELECT n.id, n.path, n.title, GROUP_CONCAT")) return [];
    if (sql.includes("SELECT id, path, title FROM notes")) {
      return [{ id: "named", path: "research/atlas.md", title: "Project Atlas" }] as T[];
    }
    if (sql.includes("SELECT id, path, title, body FROM notes")) {
      expect(values).toContain("named");
      return [{ id: "named", path: "research/atlas.md", title: "Project Atlas", body: "The named note body contains the relevant project evidence." }] as T[];
    }
    return [];
  }
}

function setup() {
  return { DB: new NoteSourcesDb() } as unknown as Env;
}

describe("note citation sources", () => {
  it("includes body excerpts from both outgoing links and backlinks", async () => {
    const result = await assembleNoteContext(setup(), ownerId, anchor, [], "requested evidence", { layers: 1, noteLimit: 10 });
    expect(result.excerpts).toEqual(expect.arrayContaining([
      expect.objectContaining({ noteId: "forward", relation: "正向連結", excerpt: expect.stringContaining("Forward note body") }),
      expect.objectContaining({ noteId: "backlink", relation: "反向連結", excerpt: expect.stringContaining("Backlink note body") })
    ]));
  });

  it("loads a named note body directly without relying on Vectorize ranking", async () => {
    const result = await loadNoteSources(setup(), ownerId, [workspaceId], "請引用 Project Atlas 的正文", 1);
    expect(result.sources).toEqual([
      expect.objectContaining({ noteId: "named", relation: "直接提及", excerpt: expect.stringContaining("named note body") })
    ]);
  });
});
