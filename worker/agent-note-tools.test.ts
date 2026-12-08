import { describe, expect, it } from "vitest";
import { findOwnedNoteBacklinks } from "./agent-note-tools";
import type { Env } from "./types";

class BacklinkStatement {
  private values: unknown[] = [];
  constructor(private readonly db: BacklinkDb, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async all<T>() { return { results: this.db.query<T>(this.sql, this.values) }; }
}

class BacklinkDb {
  prepare(sql: string) { return new BacklinkStatement(this, sql); }
  query<T>(sql: string, values: unknown[]) {
    expect(sql).toContain("links.owner_id = ? AND links.workspace_id = ?");
    const [ownerId, workspaceId, ...targets] = values.map(String);
    const rows = [
      { id: "linked-note", owner_id: "owner-a", workspace_id: "workspace-a", path: "Docs/Plan.md", title: "Plan" },
      { id: "other-owner", owner_id: "owner-b", workspace_id: "workspace-a", path: "Private.md", title: "Private" },
      { id: "other-workspace", owner_id: "owner-a", workspace_id: "workspace-b", path: "Other.md", title: "Other" }
    ];
    return rows.filter((row) => row.owner_id === ownerId && row.workspace_id === workspaceId && targets.includes(row.title.toLocaleLowerCase())) as T[];
  }
}

describe("note rename backlink safety", () => {
  it("scopes inbound links by owner and workspace and matches legacy title references", async () => {
    const env = { DB: new BacklinkDb() } as unknown as Env;
    const result = await findOwnedNoteBacklinks(env, {
      id: "target", owner_id: "owner-a", workspace_id: "workspace-a", path: "Docs/Plan.md", title: "Plan"
    });
    expect(result.results).toEqual([{ id: "linked-note", owner_id: "owner-a", workspace_id: "workspace-a", path: "Docs/Plan.md", title: "Plan" }]);
  });
});
