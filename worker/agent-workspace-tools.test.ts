import { describe, expect, it } from "vitest";
import { executeAgentWorkspaceTool } from "./agent-workspace-tools";
import type { Env } from "./types";

type Workspace = { id: string; owner_id: string; name: string; description: string; updated_at: string };
type Conversation = {
  id: string; owner_id: string; workspace_id: string; note_id: string | null; title: string; subtitle: string; model: string;
  notes_enabled: number; web_enabled: number; source_workspace_ids: string; updated_at: string;
};

class MemoryStatement {
  private values: unknown[] = [];
  constructor(private db: MemoryDb, private sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() { return this.db.first<T>(this.sql, this.values); }
  async all<T>() { return { results: this.db.all<T>(this.sql, this.values) }; }
  async run() { return this.db.run(this.sql, this.values); }
}

class MemoryDb {
  workspaces: Workspace[] = [
    { id: "workspace-a", owner_id: "owner-a", name: "Personal", description: "", updated_at: "2026-01-01" },
    { id: "workspace-b", owner_id: "owner-b", name: "Private", description: "secret", updated_at: "2026-01-02" }
  ];
  conversations: Conversation[] = [{ id: "conversation-a", owner_id: "owner-a", workspace_id: "workspace-a", note_id: null,
    title: "Planning", subtitle: "", model: "openai/gpt-4o-mini", notes_enabled: 0, web_enabled: 0, source_workspace_ids: "[]", updated_at: "2026-01-01" }];
  preferences = new Map<string, Record<string, unknown>>([[
    "owner-a", { default_model: "openai/gpt-4o-mini", notes_enabled: 1, web_enabled: 0, temperature: 0.4,
      max_tokens: 2048, max_tool_calls: 7, system_instructions: "keep concise" }
  ]]);
  workspaceListQueryCount = 0;
  prepare(sql: string) { return new MemoryStatement(this, sql); }

  async first<T>(sql: string, values: unknown[]): Promise<T | null> {
    if (sql.includes("FROM workspaces WHERE id = ? AND owner_id = ?")) {
      return (this.workspaces.find((item) => item.id === values[0] && item.owner_id === values[1]) ?? null) as T | null;
    }
    if (sql.includes("FROM conversations WHERE id = ? AND owner_id = ?")) {
      return (this.conversations.find((item) => item.id === values[0] && item.owner_id === values[1]) ?? null) as T | null;
    }
    if (sql.includes("FROM ai_preferences WHERE owner_id = ?")) return (this.preferences.get(String(values[0])) ?? null) as T | null;
    return null;
  }

  all<T>(sql: string, values: unknown[]): T[] {
    if (sql.includes("FROM workspaces w LEFT JOIN notes")) {
      this.workspaceListQueryCount += 1;
      const cursor = sql.includes("w.updated_at < ?") ? {
        updatedAt: String(values[1]), name: String(values[3]).toLocaleLowerCase(), id: String(values[5])
      } : null;
      return this.workspaces.filter((item) => item.owner_id === values[0] && (!cursor
        || item.updated_at < cursor.updatedAt
        || (item.updated_at === cursor.updatedAt && (item.name.toLocaleLowerCase() > cursor.name
          || (item.name.toLocaleLowerCase() === cursor.name && item.id > cursor.id)))))
        .sort((left, right) => right.updated_at.localeCompare(left.updated_at)
          || left.name.toLocaleLowerCase().localeCompare(right.name.toLocaleLowerCase()) || left.id.localeCompare(right.id))
        .slice(0, 51).map(({ id, name, description, updated_at }) => ({ id, name, description, updated_at, note_count: 0 })) as T[];
    }
    if (sql.includes("FROM conversations c LEFT JOIN notes")) {
      return this.conversations.filter((item) => item.owner_id === values[0] && item.workspace_id === values[1])
        .map((item) => ({ ...item, note_title: null })) as T[];
    }
    if (sql.includes("SELECT id, path, title, version, updated_at FROM notes")) {
      return values[0] === "owner-a" && values[1] === "workspace-a"
        ? [{ id: "note-1", path: "Plan.md", title: "Plan", version: 3, updated_at: "now" }] as T[] : [];
    }
    if (sql.includes("SELECT id FROM workspaces WHERE owner_id = ?")) {
      return this.workspaces.filter((item) => item.owner_id === values[0] && values.slice(1).includes(item.id)).map(({ id }) => ({ id })) as T[];
    }
    return [];
  }

  async run(sql: string, values: unknown[]) {
    if (sql.includes("INSERT INTO workspaces")) {
      if (this.workspaces.some((item) => item.owner_id === values[1] && item.name === values[2])) throw new Error("unique");
      this.workspaces.push({ id: String(values[0]), owner_id: String(values[1]), name: String(values[2]), description: String(values[3]), updated_at: "now" });
      return { meta: { changes: 1 } };
    }
    if (sql.includes("UPDATE workspaces SET name")) {
      const item = this.workspaces.find((row) => row.id === values[2] && row.owner_id === values[3]);
      if (item) { item.name = String(values[0]); item.description = String(values[1]); }
      return { meta: { changes: Number(Boolean(item)) } };
    }
    if (sql.includes("INSERT INTO conversations")) {
      this.conversations.push({ id: String(values[0]), workspace_id: String(values[1]), owner_id: String(values[2]),
        title: String(values[3]), model: String(values[4]), notes_enabled: Number(values[5]), web_enabled: Number(values[6]),
        source_workspace_ids: "[]", note_id: null, subtitle: "", updated_at: "now" });
      return { meta: { changes: 1 } };
    }
    if (sql.includes("UPDATE conversations SET title")) {
      const item = this.conversations.find((row) => row.id === values[6] && row.owner_id === values[7]);
      if (item) Object.assign(item, { title: values[0], subtitle: values[1], model: values[2], notes_enabled: values[3], web_enabled: values[4], source_workspace_ids: values[5] });
      return { meta: { changes: Number(Boolean(item)) } };
    }
    if (sql.includes("INSERT INTO ai_preferences")) {
      this.preferences.set(String(values[0]), { default_model: values[1], notes_enabled: values[2], web_enabled: values[3],
        temperature: values[4], max_tokens: values[5], max_tool_calls: values[6], system_instructions: values[7] });
      return { meta: { changes: 1 } };
    }
    return { meta: { changes: 0 } };
  }
}

function setup() {
  const db = new MemoryDb();
  return { db, env: { DB: db } as unknown as Env };
}

describe("owner-scoped workspace and preference Agent tools", () => {
  it("lists only the authenticated owner's workspaces and conversation metadata", async () => {
    const { db, env } = setup();
    const workspaces = await executeAgentWorkspaceTool(env, "owner-a", "list_workspaces", {}, false);
    expect(JSON.parse(workspaces.content).workspaces.map((item: Workspace) => item.id)).toEqual(["workspace-a"]);
    expect(JSON.parse(workspaces.content)).toMatchObject({ hasMore: false });
    expect(JSON.parse(workspaces.content)).not.toHaveProperty("nextCursor");
    const conversations = await executeAgentWorkspaceTool(env, "owner-a", "list_conversations", { workspaceId: "workspace-a" }, false);
    expect(JSON.parse(conversations.content).conversations).toHaveLength(1);
    expect(conversations.content).not.toContain("message");
    expect(db.conversations).toHaveLength(1);
    const notes = await executeAgentWorkspaceTool(env, "owner-a", "list_workspace_notes", { workspaceId: "workspace-a" }, false);
    expect(JSON.parse(notes.content).notes).toEqual([{ id: "note-1", path: "Plan.md", title: "Plan", version: 3, updated_at: "now" }]);
    expect(notes.content).not.toContain("private body");
  });

  it("continues past 50 workspaces without duplicates or cross-owner results", async () => {
    const { db, env } = setup();
    db.workspaces = [
      ...Array.from({ length: 53 }, (_, index) => ({
        id: `workspace-${String(index).padStart(2, "0")}`, owner_id: "owner-a", name: `Workspace-${String(index).padStart(2, "0")}`,
        description: "", updated_at: "2026-01-01 00:00:00"
      })),
      { id: "workspace-alpha-z", owner_id: "owner-a", name: "alpha", description: "", updated_at: "2026-01-01 00:00:00" },
      { id: "workspace-alpha-a", owner_id: "owner-a", name: "Alpha", description: "", updated_at: "2026-01-01 00:00:00" },
      { id: "workspace-foreign", owner_id: "owner-b", name: "Private", description: "", updated_at: "2026-01-02 00:00:00" }
    ];

    const firstPage = JSON.parse((await executeAgentWorkspaceTool(env, "owner-a", "list_workspaces", {}, false)).content);
    expect(firstPage.workspaces).toHaveLength(50);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.nextCursor).toEqual(expect.any(String));
    expect(firstPage.workspaces.slice(0, 2).map((item: Workspace) => item.id)).toEqual(["workspace-alpha-a", "workspace-alpha-z"]);

    const lastPage = JSON.parse((await executeAgentWorkspaceTool(env, "owner-a", "list_workspaces", { cursor: firstPage.nextCursor }, false)).content);
    expect(lastPage.workspaces).toHaveLength(5);
    expect(lastPage.hasMore).toBe(false);
    expect(lastPage).not.toHaveProperty("nextCursor");

    const all = [...firstPage.workspaces, ...lastPage.workspaces];
    expect(all).toHaveLength(55);
    expect(new Set(all.map((item: Workspace) => item.id)).size).toBe(55);
    expect(all.some((item: Workspace) => item.id === "workspace-foreign")).toBe(false);
  });

  it("rejects malformed workspace cursors instead of silently restarting", async () => {
    const { db, env } = setup();
    const result = await executeAgentWorkspaceTool(env, "owner-a", "list_workspaces", { cursor: "e30" }, false);
    expect(result.status).toBe("游標無效");
    expect(JSON.parse(result.content)).toHaveProperty("error");
    expect(db.workspaceListQueryCount).toBe(0);
  });

  it("does not update another owner's workspace or conversation", async () => {
    const { db, env } = setup();
    const workspace = await executeAgentWorkspaceTool(env, "owner-a", "update_workspace", { workspaceId: "workspace-b", name: "Changed" }, false);
    const conversation = await executeAgentWorkspaceTool(env, "owner-a", "update_conversation", { conversationId: "other-conversation", title: "Changed" }, false);
    expect(workspace.changed).toBe(false);
    expect(conversation.changed).toBe(false);
    expect(db.workspaces[1]!.name).toBe("Private");
    expect(db.conversations[0]!.title).toBe("Planning");
  });

  it("rejects foreign source workspaces atomically and protects anchored conversation titles", async () => {
    const { db, env } = setup();
    const foreign = await executeAgentWorkspaceTool(env, "owner-a", "update_conversation", {
      conversationId: "conversation-a", sourceWorkspaceIds: ["workspace-b"]
    }, false);
    expect(foreign.changed).toBe(false);
    expect(db.conversations[0]!.source_workspace_ids).toBe("[]");
    db.conversations[0]!.note_id = "note-1";
    const anchored = await executeAgentWorkspaceTool(env, "owner-a", "update_conversation", {
      conversationId: "conversation-a", title: "New title"
    }, false);
    expect(anchored.changed).toBe(false);
    expect(db.conversations[0]!.title).toBe("Planning");
    const subtitle = await executeAgentWorkspaceTool(env, "owner-a", "update_conversation", {
      conversationId: "conversation-a", subtitle: "Topic"
    }, false);
    expect(subtitle.changed).toBe(true);
    expect(db.conversations[0]!.title).toBe("Planning");
    expect(db.conversations[0]!.subtitle).toBe("Topic");
  });

  it("creates only in an owned workspace and initializes from safe non-secret preferences", async () => {
    const { db, env } = setup();
    const denied = await executeAgentWorkspaceTool(env, "owner-a", "create_conversation", { workspaceId: "workspace-b" }, false);
    expect(denied.changed).toBe(false);
    expect(db.conversations).toHaveLength(1);
    const created = await executeAgentWorkspaceTool(env, "owner-a", "create_conversation", { workspaceId: "workspace-a", title: "Research" }, false);
    expect(created.changed).toBe(true);
    expect(JSON.parse(created.content).conversation).toMatchObject({ title: "Research", notesEnabled: true, webEnabled: false, sourceWorkspaceIds: [] });
  });

  it("merges partial global preference updates without exposing credentials", async () => {
    const { db, env } = setup();
    const updated = await executeAgentWorkspaceTool(env, "owner-a", "update_ai_preferences", { temperature: 0.8 }, false);
    expect(updated.changed).toBe(true);
    expect(db.preferences.get("owner-a")).toMatchObject({ default_model: "openai/gpt-4o-mini", temperature: 0.8, system_instructions: "keep concise" });
    expect(updated.content).not.toContain("apiKey");
    expect(updated.content).not.toContain("keep concise");
  });
});
