import { describe, expect, it, vi } from "vitest";
import { buildAgentTransferConfirmation, executeAgentTransfer, prepareAgentTransfer } from "./agent-transfer-tools";
import type { AppContext, Env } from "./types";
import worker from "./index";
import { encryptCredential } from "./settings";

type Note = { id: string; owner_id: string; workspace_id: string; path: string; title: string; version: number; body: string };
type Conversation = { id: string; owner_id: string; workspace_id: string; note_id: string | null; title: string; model?: string; notes_enabled?: number; web_enabled?: number; source_workspace_ids?: string };
type Link = { owner_id: string; workspace_id: string; source_note_id: string; target_title: string };
type Workspace = { id: string; name: string; owner_id: string };

class TransferStatement {
  private values: unknown[] = [];
  constructor(private readonly db: TransferDb, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async all<T>() { return { results: this.db.all<T>(this.sql, this.values) }; }
  async first<T>() { return this.db.first<T>(this.sql, this.values); }
  async run() { return this.db.run(this.sql, this.values); }
}

class TransferDb {
  readonly owner: string;
  readonly workspaces: Workspace[];
  notes: Note[];
  conversations: Conversation[] = [];
  links: Link[];
  tags: Array<{ owner_id: string; note_id: string; tag: string }>;
  blocked = false;
  failBatchAt = -1;

  constructor(owner = "owner-a") {
    this.owner = owner;
    this.workspaces = [
      { id: "source", owner_id: owner, name: "Source" },
      { id: "target", owner_id: owner, name: "Target" },
      { id: "foreign", owner_id: "owner-b", name: "Private" }
    ];
    this.notes = [
      { id: "n1", owner_id: owner, workspace_id: "source", path: "Guides/Plan.md", title: "Plan", version: 2, body: "[[Reference]]" },
      { id: "n2", owner_id: owner, workspace_id: "source", path: "Guides/Reference.md", title: "Reference", version: 1, body: "Content" },
      { id: "n3", owner_id: owner, workspace_id: "source", path: "Guides/Not-selected.md", title: "Not selected", version: 1, body: "Content" }
    ];
    this.links = [{ owner_id: owner, workspace_id: "source", source_note_id: "n1", target_title: "Reference" }];
    this.tags = [{ owner_id: owner, note_id: "n1", tag: "plan" }];
  }

  prepare(sql: string) { return new TransferStatement(this, sql); }

  async batch(statements: Array<{ run(): Promise<unknown> }>) {
    const before = structuredClone({ notes: this.notes, conversations: this.conversations, links: this.links, tags: this.tags });
    try {
      const results = [];
      for (const [index, statement] of statements.entries()) {
        if (index === this.failBatchAt) throw new Error("Injected batch failure");
        results.push(await statement.run() as { meta: { changes: number } });
      }
      return results;
    } catch (cause) {
      this.notes = before.notes;
      this.conversations = before.conversations;
      this.links = before.links;
      this.tags = before.tags;
      throw cause;
    }
  }

  all<T>(sql: string, values: unknown[]): T[] {
    if (sql.includes("SELECT id, name FROM workspaces")) {
      const [owner, ...ids] = values.map(String);
      return this.workspaces.filter((item) => item.owner_id === owner && ids.includes(item.id)) as T[];
    }
    if (sql.includes("FROM workspaces WHERE owner_id = ?")) {
      const [owner, ...ids] = values.map(String);
      return this.workspaces.filter((item) => item.owner_id === owner && ids.includes(item.id)).map(({ id }) => ({ id })) as T[];
    }
    if (sql.includes("SELECT id, path, title, version, body FROM notes")) {
      return this.notes.filter((item) => item.owner_id === values[0] && item.workspace_id === values[1]
        && values.slice(2).includes(item.id)) as T[];
    }
    if (sql.includes("SELECT id, path, title, version FROM notes")) {
      return this.notes.filter((item) => item.owner_id === values[0] && item.workspace_id === values[1]) as T[];
    }
    if (sql.includes("SELECT id, path, title FROM notes")) {
      return this.notes.filter((item) => item.owner_id === values[0] && item.workspace_id === values[1])
        .map(({ id, path, title }) => ({ id, path, title })) as T[];
    }
    if (sql.includes("SELECT id, workspace_id, note_id, title FROM conversations")) {
      return this.conversations.filter((item) => item.owner_id === values[0] && values.slice(1).includes(item.note_id)) as T[];
    }
    if (sql.includes("SELECT DISTINCT links.target_title")) {
      const excludedCount = (sql.match(/source\.id NOT IN \((?:\?,?)+\)/)?.[0].match(/\?/g) ?? []).length;
      const owner = String(values[0]); const workspace = String(values[1]);
      const excluded = new Set(values.slice(2, 2 + excludedCount).map(String));
      const aliases = new Set(values.slice(2 + excludedCount).map(String));
      return this.links.filter((link) => link.owner_id === owner && link.workspace_id === workspace
        && !excluded.has(link.source_note_id) && aliases.has(link.target_title.toLocaleLowerCase()))
        .flatMap((link) => {
          const note = this.notes.find((item) => item.id === link.source_note_id);
          return note ? [{ target_title: link.target_title, id: note.id, path: note.path, title: note.title }] : [];
        }) as T[];
    }
    if (sql.includes("SELECT * FROM notes WHERE owner_id = ? AND id IN")) {
      const [owner, ...ids] = values.map(String);
      return this.notes.filter((note) => note.owner_id === owner && ids.includes(note.id)) as T[];
    }
    return [];
  }

  async first<T>(sql: string, _values: unknown[]): Promise<T | null> {
    if (this.blocked && /FROM (?:chat_request_claims|context_consents|agent_tool_approvals|agent_action_approvals|agent_tool_runs|agent_file_handoffs)/u.test(sql)) {
      return { id: "pending" } as T;
    }
    return null;
  }

  async run(sql: string, values: unknown[]) {
    if (sql.startsWith("UPDATE notes SET workspace_id = ?") && sql.includes("AND (id, version) IN")) {
      const idsCount = (sql.match(/id IN \((?:\?,?)+\) AND \(id, version\)/)?.[0].match(/\?/g) ?? []).length;
      const target = String(values[0]); const owner = String(values[1]); const source = String(values[2]);
      const pairStart = 3 + idsCount;
      const versions = Array.from({ length: idsCount }, (_, index) => ({ id: String(values[pairStart + 2 * index]), version: Number(values[pairStart + 2 * index + 1]) }));
      if (versions.some(({ id, version }) => {
        const note = this.notes.find((item) => item.id === id);
        return !note || note.owner_id !== owner || note.workspace_id !== source || note.version !== version
          || this.notes.some((other) => other.owner_id === owner && other.workspace_id === target && other.path === note.path);
      })) return { meta: { changes: 0 } };
      for (const { id } of versions) {
        const note = this.notes.find((item) => item.id === id)!;
        note.workspace_id = target; note.version += 1;
      }
      return { meta: { changes: versions.length } };
    }
    if (sql.startsWith("UPDATE conversations SET workspace_id = ?") && sql.includes("SELECT count(*) FROM conversations")) {
      const pairCount = (sql.match(/\(id = \? AND note_id = \?\)/g) ?? []).length / 2;
      const target = String(values[0]); const owner = String(values[1]); const source = String(values[2]);
      const pairs = Array.from({ length: pairCount }, (_, index) => ({ id: String(values[3 + 2 * index]), noteId: String(values[4 + 2 * index]) }));
      if (this.blocked || pairs.some(({ id, noteId }) => {
        const conversation = this.conversations.find((item) => item.id === id);
        return !conversation || conversation.owner_id !== owner || conversation.workspace_id !== source || conversation.note_id !== noteId;
      })) return { meta: { changes: 0 } };
      for (const { id } of pairs) this.conversations.find((item) => item.id === id)!.workspace_id = target;
      return { meta: { changes: pairs.length } };
    }
    if (sql.startsWith("UPDATE note_links SET workspace_id = ?")) {
      const [workspaceId, ownerId, ...ids] = values.map(String);
      let changes = 0;
      for (const link of this.links) if (link.owner_id === ownerId && ids.includes(link.source_note_id)) {
        link.workspace_id = workspaceId!; changes += 1;
      }
      return { meta: { changes } };
    }
    if (sql.startsWith("UPDATE notes SET workspace_id = CASE WHEN")) {
      const where = sql.slice(sql.lastIndexOf("WHERE owner_id = ? AND id IN ("));
      const count = (where.match(/\?/g) ?? []).length - 1;
      const ids = values.slice(-count).map(String); const owner = String(values.at(-count - 1));
      const target = String(values[1]);
      const expected = Array.from({ length: count }, (_, index) => ({ id: String(values[2 + 2 * index]), version: Number(values[3 + 2 * index]) }));
      const valid = expected.every(({ id, version }) => {
        const note = this.notes.find((item) => item.id === id);
        return Boolean(note && note.owner_id === owner && note.workspace_id === target && note.version === version
          && this.links.filter((link) => link.owner_id === owner && link.source_note_id === id).every((link) => link.workspace_id === target));
      }) && ids.every((id) => this.notes.some((item) => item.id === id && item.owner_id === owner))
        && this.conversations.filter((item) => item.owner_id === owner && item.note_id !== null && ids.includes(item.note_id)).every((item) => item.workspace_id === target);
      if (!valid) throw new Error("Move consistency guard failed");
      return { meta: { changes: count } };
    }
    if (sql.startsWith("INSERT INTO notes (id, workspace_id, owner_id, path, title, body)")) {
      const [id, workspaceId, sourceId, ownerId, sourceWorkspace, version] = values.map(String);
      const source = this.notes.find((item) => item.id === sourceId);
      if (!source || source.owner_id !== ownerId || source.workspace_id !== sourceWorkspace || source.version !== Number(version)
        || this.notes.some((item) => item.owner_id === ownerId && item.workspace_id === workspaceId && item.path === source.path)) return { meta: { changes: 0 } };
      this.notes.push({ ...source, id: String(id), workspace_id: String(workspaceId), version: 1 });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("INSERT INTO note_links (owner_id, workspace_id, source_note_id, target_title)")) {
      const [workspaceId, copyId, ownerId, sourceId, sourceWorkspace] = values.map(String);
      const sourceLinks = this.links.filter((item) => item.owner_id === ownerId && item.workspace_id === sourceWorkspace && item.source_note_id === sourceId);
      if (this.notes.some((item) => item.id === copyId)) this.links.push(...sourceLinks.map((item) => ({ ...item, workspace_id: String(workspaceId), source_note_id: String(copyId) })));
      return { meta: { changes: sourceLinks.length } };
    }
    if (sql.startsWith("INSERT INTO tags (owner_id, note_id, tag)")) {
      const [copyId, ownerId, sourceId] = values.map(String);
      const sourceTags = this.tags.filter((item) => item.owner_id === ownerId && item.note_id === sourceId);
      if (this.notes.some((item) => item.id === copyId)) this.tags.push(...sourceTags.map((item) => ({ ...item, note_id: String(copyId) })));
      return { meta: { changes: sourceTags.length } };
    }
    if (sql.startsWith("DELETE FROM note_links")) {
      const [owner, ...ids] = values.map(String); const before = this.links.length;
      this.links = this.links.filter((link) => link.owner_id !== owner || !ids.includes(link.source_note_id));
      return { meta: { changes: before - this.links.length } };
    }
    if (sql.startsWith("DELETE FROM tags")) {
      const [owner, ...ids] = values.map(String); const before = this.tags.length;
      this.tags = this.tags.filter((tag) => tag.owner_id !== owner || !ids.includes(tag.note_id));
      return { meta: { changes: before - this.tags.length } };
    }
    if (sql.startsWith("DELETE FROM notes")) {
      const [owner, ...ids] = values.map(String); const before = this.notes.length;
      this.notes = this.notes.filter((note) => note.owner_id !== owner || !ids.includes(note.id));
      return { meta: { changes: before - this.notes.length } };
    }
    return { meta: { changes: 0 } };
  }
}

class AgentTransferChatDb extends TransferDb {
  readonly controlConversation: Conversation = {
    id: "control-chat", owner_id: this.owner, workspace_id: "source", note_id: null, title: "Move note",
    model: "openai/gpt-4o-mini", notes_enabled: 1, web_enabled: 0, source_workspace_ids: "[]"
  };
  preferences = { default_model: "openai/gpt-4o-mini", notes_enabled: 1, web_enabled: 0, temperature: 0.2,
    max_tokens: 1024, max_tool_calls: 4, system_instructions: "" };
  credential: { active_ciphertext: string; active_nonce: string; pending_ciphertext: null; pending_nonce: null; validated_at: number } | null = null;
  messages: Array<{ id: string; conversation_id: string; owner_id: string; role: string; content: string; sources?: string;
    proposal_json?: string | null; context_json?: string | null; reply_to_message_id?: string | null; reasoning?: string | null;
    tool_events_json?: string | null; timeline_json?: string | null }> = [];
  claims: Array<{ attempt_id: string; request_id: string; conversation_id: string; owner_id: string; state: string; lease_until: number;
    claim_token: string; message_id: string; response_message_id?: string | null }> = [];
  toolApprovals: Array<Record<string, unknown>> = [];
  noteSearchReads = 0;
  workspaceNoteListReads = 0;
  actionApprovals: Array<Record<string, unknown>> = [];
  fileHandoffs: Array<{ id: string; owner_id: string; workspace_id: string; conversation_id: string; request_id: string;
    file_hash: string; file_name: string; payload_json: string; summary_json: string; status: string; expires_at: number }> = [];
  runs: Array<{ owner_id: string; conversation_id: string; message_id: string; request_id: string; state: string; continuation_json: string | null; tool_count: number }> = [];

  constructor(owner: string) {
    super(owner);
    this.conversations.push(this.controlConversation, {
      id: "anchor-chat", owner_id: owner, workspace_id: "source", note_id: "n1", title: "Plan chat",
      model: "openai/gpt-4o-mini", notes_enabled: 1, web_enabled: 0, source_workspace_ids: "[]"
    });
  }

  override async first<T>(sql: string, values: unknown[]): Promise<T | null> {
    if (/FROM conversations c\s+JOIN workspaces/u.test(sql)) {
      return values[0] === this.controlConversation.id && values[1] === this.owner ? this.controlConversation as T : null;
    }
    if (sql.includes("FROM ai_preferences WHERE owner_id = ?")) return this.preferences as T;
    if (sql.includes("FROM ai_credentials WHERE owner_id = ? AND provider = ?")) return this.credential as T | null;
    if (sql.includes("SELECT name FROM workspaces WHERE id = ? AND owner_id = ?")) {
      return (this.workspaces.find((workspace) => workspace.id === values[0] && workspace.owner_id === values[1]) as T | undefined) ?? null;
    }
    if (sql.includes("SELECT id FROM workspaces WHERE id = ? AND owner_id = ?")) {
      return (this.workspaces.find((workspace) => workspace.id === values[0] && workspace.owner_id === values[1]) as T | undefined) ?? null;
    }
    if (sql.includes("FROM agent_file_handoffs WHERE id = ? AND owner_id = ? AND workspace_id = ?")) {
      return (this.fileHandoffs.find((handoff) => handoff.id === values[0] && handoff.owner_id === values[1]
        && handoff.workspace_id === values[2] && handoff.conversation_id === values[3] && handoff.request_id === values[4]
        && handoff.status === "bound" && handoff.expires_at > Number(values[5])) as T | undefined) ?? null;
    }
    if (sql.includes("FROM agent_file_handoffs WHERE id = ? AND owner_id = ?")) {
      return (this.fileHandoffs.find((handoff) => handoff.id === values[0] && handoff.owner_id === values[1]) as T | undefined) ?? null;
    }
    if (sql.includes("FROM agent_tool_runs") && sql.includes("continuation_json")) {
      return this.runs.find((run) => run.owner_id === values[0] && run.conversation_id === values[1]
        && run.message_id === values[2] && run.request_id === values[3]) as T ?? null;
    }
    if (sql.includes("FROM agent_action_approvals WHERE token = ?")) {
      return (this.actionApprovals.find((row) => row.token === values[0]) as T | undefined) ?? null;
    }
    if (sql.includes("FROM agent_tool_approvals WHERE token = ?")) {
      return (this.toolApprovals.find((row) => row.token === values[0]) as T | undefined) ?? null;
    }
    if (sql.includes("FROM agent_tool_approvals") && sql.includes("capability = ?") && sql.includes("status = 'pending'")) {
      return (this.toolApprovals.find((row) => row.owner_id === values[0] && row.conversation_id === values[1]
        && row.message_id === values[2] && row.request_id === values[3] && row.session_key === values[4]
        && row.capability === values[5] && row.status === "pending" && Number(row.expires_at) > Number(values[6])) as T | undefined) ?? null;
    }
    if (sql.includes("FROM notes WHERE id = ? AND owner_id = ?")) {
      return (this.notes.find((note) => note.id === values[0] && note.owner_id === values[1]) as T | undefined) ?? null;
    }
    if (sql.includes("FROM agent_action_approvals") && sql.includes("tool_call_id = ?")) {
      return (this.actionApprovals.find((row) => row.owner_id === values[0] && row.conversation_id === values[1]
        && row.request_id === values[2] && row.tool_call_id === values[3]) as T | undefined) ?? null;
    }
    if (sql.includes("FROM messages") && sql.includes("WHERE id = ? AND conversation_id = ? AND owner_id = ?")) {
      return this.messages.find((message) => message.id === values[0] && message.conversation_id === values[1]
        && message.owner_id === values[2]) as T ?? null;
    }
    if (sql.includes("FROM messages") && sql.includes("reply_to_message_id = ?")) {
      const replies = this.messages.filter((message) => message.conversation_id === values[0] && message.owner_id === values[1]
        && message.role === "assistant" && message.reply_to_message_id === values[2]);
      return (replies.find((message) => message.id === values[3]) ?? replies.at(-1) ?? null) as T | null;
    }
    if (sql.includes("FROM chat_request_claims") && sql.includes("response_message_id")) {
      return (this.claims.find((claim) => claim.attempt_id === values[0] && claim.owner_id === values[1]
        && claim.conversation_id === values[2]) ?? null) as T | null;
    }
    return super.first(sql, values);
  }

  override all<T>(sql: string, values: unknown[]): T[] {
    if (sql.includes("SELECT id, path, version FROM notes")) {
      return this.notes.filter((item) => item.owner_id === values[0] && item.workspace_id === values[1]) as T[];
    }
    if (sql.includes("WITH recent_turns AS")) return [];
    if (sql.includes("FROM agent_tool_approvals")) {
      return this.toolApprovals.filter((row) => row.owner_id === values[0] && row.conversation_id === values[1]
        && row.message_id === values[2] && row.request_id === values[3] && row.session_key === values[4]) as T[];
    }
    if (sql.includes("SELECT id, path, title FROM notes WHERE owner_id = ?") && sql.includes("workspace_id IN")) {
      this.noteSearchReads++;
      return [];
    }
    if (sql.includes("SELECT id, path, title, version, updated_at FROM notes")) {
      this.workspaceNoteListReads++;
      return this.notes.filter((note) => note.owner_id === values[0] && note.workspace_id === values[1])
        .map(({ id, path, title, version }) => ({ id, path, title, version, updated_at: "2026-12-18 00:00:00" })) as T[];
    }
    if (sql.includes("SELECT response_message_id")) return [];
    if (sql.includes("SELECT id, role, content FROM messages")) {
      return this.messages.filter((message) => message.owner_id === values[0] && message.conversation_id === values[1]) as T[];
    }
    return super.all(sql, values);
  }

  override async run(sql: string, values: unknown[]) {
    if (sql.startsWith("DELETE FROM agent_tool_approvals WHERE owner_id = ? AND conversation_id = ? AND request_id = ?")) {
      const [owner, conversation, request] = values;
      const before = this.toolApprovals.length;
      this.toolApprovals = this.toolApprovals.filter((row) => row.owner_id !== owner || row.conversation_id !== conversation || row.request_id !== request);
      return { meta: { changes: before - this.toolApprovals.length } };
    }
    if (sql.startsWith("INSERT INTO agent_tool_approvals")) {
      const [token, owner_id, conversation_id, message_id, request_id, session_key, capability, purpose, target,
        sequence, total, expires_at] = values;
      if (!this.toolApprovals.some((row) => row.owner_id === owner_id && row.conversation_id === conversation_id
        && row.request_id === request_id && row.capability === capability)) {
        this.toolApprovals.push({ token, owner_id, conversation_id, message_id, request_id, session_key, capability,
          purpose, target, sequence, total, expires_at, status: "pending" });
      }
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE agent_tool_approvals SET status = ?")) {
      const [status, token, owner, conversation, message, request, session, now] = values;
      const row = this.toolApprovals.find((item) => item.token === token && item.owner_id === owner && item.conversation_id === conversation
        && item.message_id === message && item.request_id === request && item.session_key === session && item.status === "pending"
        && Number(item.expires_at) > Number(now));
      if (row) row.status = String(status);
      return { meta: { changes: row ? 1 : 0 } };
    }
    if (sql.startsWith("UPDATE agent_file_handoffs SET conversation_id = ?, request_id = ?, status = 'bound'")) {
      const [conversationId, requestId, id, ownerId] = values;
      const handoff = this.fileHandoffs.find((item) => item.id === id && item.owner_id === ownerId && item.status === "pending");
      if (!handoff) return { meta: { changes: 0 } };
      handoff.conversation_id = String(conversationId); handoff.request_id = String(requestId); handoff.status = "bound";
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE agent_file_handoffs SET status = 'consumed'")) {
      const [id, ownerId, conversationId, requestId] = values;
      const handoff = this.fileHandoffs.find((item) => item.id === id && item.owner_id === ownerId
        && item.conversation_id === conversationId && item.request_id === requestId && item.status === "bound");
      if (!handoff) return { meta: { changes: 0 } };
      handoff.status = "consumed"; handoff.payload_json = ""; handoff.summary_json = "";
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("INSERT INTO notes (id, workspace_id, owner_id, path, title, body)") && String(values[2]) === this.owner) {
      const [id, workspaceId, ownerId, path, title, body] = values.map(String);
      if (this.notes.some((note) => note.owner_id === ownerId && note.workspace_id === workspaceId && note.path === path)) {
        throw new Error("Path conflict");
      }
      this.notes.push({ id, owner_id: ownerId, workspace_id: workspaceId, path, title, body, version: 1 });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("INSERT INTO messages")) {
      const role = sql.includes("'user'") ? "user" : "assistant";
      this.messages.push({ id: String(values[0]), conversation_id: String(values[1]), owner_id: String(values[2]), role,
        content: String(values[3] ?? ""), ...(role === "assistant" ? { sources: String(values[4] ?? "[]"), proposal_json: values[5] as string | null,
          context_json: values[6] as string | null, reply_to_message_id: values[7] as string | null,
          reasoning: values[8] as string | null, tool_events_json: values[9] as string | null, timeline_json: values[10] as string | null } : {}) });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("INSERT INTO chat_request_claims")) {
      const [attemptId, requestId, conversationId, ownerId, leaseUntil, claimToken, messageId] = values;
      if (this.claims.some((claim) => claim.attempt_id === attemptId)) return { meta: { changes: 0 } };
      this.claims.push({ attempt_id: String(attemptId), request_id: String(requestId), conversation_id: String(conversationId),
        owner_id: String(ownerId), state: "processing", lease_until: Number(leaseUntil), claim_token: String(claimToken), message_id: String(messageId) });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE chat_request_claims SET state = 'processing'")) {
      const [leaseUntil, claimToken, attemptId] = values;
      const claim = this.claims.find((item) => item.attempt_id === attemptId);
      if (!claim) return { meta: { changes: 0 } };
      claim.state = "processing"; claim.lease_until = Number(leaseUntil); claim.claim_token = String(claimToken);
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE chat_request_claims SET response_message_id = ?")) {
      const [responseMessageId, attemptId, claimToken] = values;
      const claim = this.claims.find((item) => item.attempt_id === attemptId && item.claim_token === claimToken);
      if (claim) claim.response_message_id = String(responseMessageId);
      return { meta: { changes: Number(Boolean(claim)) } };
    }
    if (sql.startsWith("UPDATE chat_request_claims SET state = ?")) {
      const [state, leaseUntil, responseMessageId, attemptId, claimToken] = values;
      const claim = this.claims.find((item) => item.attempt_id === attemptId && item.claim_token === claimToken);
      if (!claim) return { meta: { changes: 0 } };
      claim.state = String(state); claim.lease_until = Number(leaseUntil);
      if (responseMessageId) claim.response_message_id = String(responseMessageId);
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("INSERT OR IGNORE INTO agent_tool_runs")) {
      const [owner, conversation, message, request] = values.map(String);
      if (!this.runs.some((run) => run.owner_id === owner && run.conversation_id === conversation && run.request_id === request)) {
        this.runs.push({ owner_id: owner, conversation_id: conversation, message_id: message, request_id: request,
          state: "processing", continuation_json: null, tool_count: 0 });
      }
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE agent_tool_runs SET state = 'waiting'")) {
      if (sql.includes("tool_count = 0")) {
        const [continuation, owner, conversation, message, request] = values;
        const run = this.runs.find((item) => item.owner_id === owner && item.conversation_id === conversation
          && item.message_id === message && item.request_id === request);
        if (!run) return { meta: { changes: 0 } };
        run.state = "waiting"; run.tool_count = 0; run.continuation_json = String(continuation);
        return { meta: { changes: 1 } };
      }
      const [toolCount, continuation, owner, conversation, message, request] = values;
      const run = this.runs.find((item) => item.owner_id === owner && item.conversation_id === conversation && item.message_id === message && item.request_id === request);
      if (!run) return { meta: { changes: 0 } };
      run.state = "waiting"; run.tool_count = Number(toolCount); run.continuation_json = String(continuation);
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE agent_tool_runs SET state = 'processing'")) {
      const [owner, conversation, request] = values;
      const run = this.runs.find((item) => item.owner_id === owner && item.conversation_id === conversation && item.request_id === request);
      if (!run) return { meta: { changes: 0 } };
      run.state = "processing";
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE agent_tool_runs SET state = ?")) {
      const [state, _toolCount, owner, conversation, request] = values;
      const run = this.runs.find((item) => item.owner_id === owner && item.conversation_id === conversation && item.request_id === request);
      if (run) run.state = String(state);
      return { meta: { changes: run ? 1 : 0 } };
    }
    if (sql.startsWith("INSERT OR IGNORE INTO agent_action_approvals")) {
      const [token, owner_id, conversation_id, message_id, request_id, session_key, tool_call_id, tool_name,
        action_id, label, arguments_hash, target, impact, expires_at] = values;
      if (!this.actionApprovals.some((row) => row.tool_call_id === tool_call_id && row.request_id === request_id)) {
        this.actionApprovals.push({ token, owner_id, conversation_id, message_id, request_id, session_key, tool_call_id, tool_name,
          action_id, label, arguments_hash, target, impact, expires_at, status: "pending" });
      }
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE agent_action_approvals SET status = ?")) {
      const [status, token] = values;
      const row = this.actionApprovals.find((item) => item.token === token);
      if (row) row.status = String(status);
      return { meta: { changes: row ? 1 : 0 } };
    }
    if (sql.startsWith("UPDATE agent_action_approvals SET status = 'consumed'")) {
      const [token] = values;
      const row = this.actionApprovals.find((item) => item.token === token);
      if (row) { row.status = "consumed"; row.target = ""; row.impact = ""; }
      return { meta: { changes: row ? 1 : 0 } };
    }
    return super.run(sql, values);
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
  it("returns the exact owned source, destination, versions, and copy-only note set", async () => {
    const { env } = setup();
    const plan = await prepareAgentTransfer(env, "owner-a", args);
    expect(plan).toMatchObject({ source: { id: "source" }, target: { id: "target" }, mode: "copy", conflicts: [], blocked: [] });
    expect(plan?.notes.map((note) => note.path)).toEqual(args.notePaths);
    expect(plan?.notes[0]?.conversation).toBeNull();
    expect(plan?.linkImpacts).toEqual([]);
  });

  it("rejects stale version/path snapshots and a target-conflict list that changed", async () => {
    const { db, env } = setup();
    expect(await prepareAgentTransfer(env, "owner-a", { ...args, expectedVersions: [1, 1] })).toBeNull();
    db.notes.push({ id: "existing", owner_id: "owner-a", workspace_id: "target", path: "Guides/Plan.md", title: "Plan", version: 5, body: "" });
    expect(await prepareAgentTransfer(env, "owner-a", args)).toBeNull();
    const plan = await prepareAgentTransfer(env, "owner-a", { ...args, expectedConflicts: ["Guides/Plan.md@5"] });
    expect(plan?.conflicts).toEqual(["Guides/Plan.md@5"]);
  });

  it("matches transfer conflicts by exact path when another path starts with the conflict path", async () => {
    const { db, env } = setup();
    db.notes[0]!.path = "foo.md";
    db.notes[0]!.title = "foo";
    db.notes[1]!.path = "foo.md@5.md";
    db.notes[1]!.title = "foo@5";
    db.notes.push({ id: "target-conflict", owner_id: "owner-a", workspace_id: "target", path: "foo.md@5.md",
      title: "foo@5", version: 5, body: "" });
    const plan = await prepareAgentTransfer(env, "owner-a", {
      ...args, notePaths: ["foo.md", "foo.md@5.md"], expectedConflicts: ["foo.md@5.md@5"]
    });

    expect(plan?.conflicts).toEqual(["foo.md@5.md@5"]);
    expect(plan?.conflictPaths).toEqual(["foo.md@5.md"]);
    const result = await executeAgentTransfer(env, "owner-a", plan!);
    expect(result.skippedConflicts).toEqual(["foo.md@5.md"]);
    expect(result.copied.map((note) => note.path)).toEqual(["foo.md"]);
  });

  it("allows an anchored note move as a grouped note and conversation operation", async () => {
    const { db, env } = setup();
    db.conversations.push({ id: "conversation-1", owner_id: "owner-a", workspace_id: "source", note_id: "n1", title: "Plan chat" });
    const plan = await prepareAgentTransfer(env, "owner-a", { ...args, mode: "move" });
    expect(plan?.notes[0]?.conversation).toEqual({ id: "conversation-1", title: "Plan chat" });
    expect(plan?.blocked).toEqual([]);
    const confirmation = buildAgentTransferConfirmation(plan!);
    expect(confirmation.target).toContain("來源 \"Source\" → 目標 \"Target\"");
    expect(confirmation.target).toContain("錨定對話 \"Plan chat\"");
    expect(confirmation.target).not.toContain("workspace id");
    expect(confirmation.impact).toContain("成組移動");

    const result = await executeAgentTransfer(env, "owner-a", plan!);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, stateChanged: true });
    expect(result.moved).toHaveLength(2);
    expect(result.moved[0]).toMatchObject({ id: "n1", workspace_id: "target", version: 3, conversation: { title: "Plan chat" } });
    expect(db.notes.find((note) => note.id === "n1")).toMatchObject({ workspace_id: "target", version: 3 });
    expect(db.notes.find((note) => note.id === "n2")).toMatchObject({ workspace_id: "target", version: 2 });
    expect(db.conversations[0]).toMatchObject({ workspace_id: "target", note_id: "n1" });
    expect(db.links.find((link) => link.source_note_id === "n1")?.workspace_id).toBe("target");
  });

  it("rolls back all selected note/conversation groups when a move batch fails", async () => {
    const { db, env } = setup();
    db.conversations.push({ id: "conversation-1", owner_id: "owner-a", workspace_id: "source", note_id: "n1", title: "Plan chat" });
    const plan = await prepareAgentTransfer(env, "owner-a", { ...args, mode: "move" });
    db.failBatchAt = 1;
    const result = await executeAgentTransfer(env, "owner-a", plan!);
    expect(result).toMatchObject({ ok: false, stateChanged: false, failedPaths: args.notePaths });
    expect(db.notes.filter((note) => ["n1", "n2"].includes(note.id)).map((note) => note.workspace_id)).toEqual(["source", "source"]);
    expect(db.conversations[0]?.workspace_id).toBe("source");
    expect(db.links.find((link) => link.source_note_id === "n1")?.workspace_id).toBe("source");
  });

  it("warns on link impacts instead of blocking a move after explicit confirmation", async () => {
    const { db, env } = setup();
    db.notes[0]!.body = "[[Not selected]]";
    db.links.push({ owner_id: "owner-a", workspace_id: "source", source_note_id: "n3", target_title: "Plan" });
    const plan = await prepareAgentTransfer(env, "owner-a", { ...args, noteIds: ["n1"], notePaths: ["Guides/Plan.md"],
      expectedVersions: [2], mode: "move" });
    expect(plan?.linkImpacts).toEqual(expect.arrayContaining([
      expect.objectContaining({ notePath: "Guides/Plan.md", direction: "outgoing", target: "Not selected" }),
      expect.objectContaining({ notePath: "Guides/Plan.md", direction: "incoming", target: "Plan", sourcePath: "Guides/Not-selected.md" })
    ]));
    const confirmation = buildAgentTransferConfirmation(plan!);
    expect(confirmation.target).toContain("可能失效的 Wiki 連結 (2)");
    expect(confirmation.impact).toContain("不會自動改寫");
  });

  it("blocks an impact list too large for a complete confirmation card", async () => {
    const { db, env } = setup();
    db.notes[0]!.body = Array.from({ length: 21 }, (_, index) => `[[Reference ${index}]]`).join("\n");
    db.notes.push(...Array.from({ length: 21 }, (_, index) => ({ id: `ref-${index}`, owner_id: "owner-a", workspace_id: "source",
      path: `Guides/Reference-${index}.md`, title: `Reference ${index}`, version: 1, body: "" })));
    const plan = await prepareAgentTransfer(env, "owner-a", { ...args, noteIds: ["n1"], notePaths: ["Guides/Plan.md"],
      expectedVersions: [2], mode: "move" });
    expect(plan?.linkImpactCount).toBe(21);
    expect(plan?.linkImpacts).toHaveLength(20);
    expect(plan?.blocked).toContain("連結影響超過單次確認上限 20 項，請縮小清單並先用 UI 檢視影響。");
  });

  it("blocks moving an anchored group with a pending operation", async () => {
    const { db, env } = setup();
    db.blocked = true;
    db.conversations.push({ id: "conversation-1", owner_id: "owner-a", workspace_id: "source", note_id: "n1", title: "Plan chat" });
    const plan = await prepareAgentTransfer(env, "owner-a", { ...args, noteIds: ["n1"], notePaths: ["Guides/Plan.md"],
      expectedVersions: [2], mode: "move" });
    expect(plan?.blocked.length).toBeGreaterThan(0);
    const result = await executeAgentTransfer(env, "owner-a", plan!);
    expect(result.ok).toBe(false);
    expect(db.notes.find((note) => note.id === "n1")?.workspace_id).toBe("source");
  });

  it("copies note content and indexes only without copying its anchored conversation", async () => {
    const { db, env } = setup();
    db.conversations.push({ id: "conversation-1", owner_id: "owner-a", workspace_id: "source", note_id: "n1", title: "Plan chat" });
    const plan = await prepareAgentTransfer(env, "owner-a", { ...args, noteIds: ["n1"], notePaths: ["Guides/Plan.md"],
      expectedVersions: [2], mode: "copy" });
    const result = await executeAgentTransfer(env, "owner-a", plan!);
    expect(result).toMatchObject({ ok: true, stateChanged: true });
    expect(result.copied).toHaveLength(1);
    expect(result.copied[0]).toMatchObject({ path: "Guides/Plan.md", title: "Plan", body: "[[Reference]]", workspace_id: "target", version: 1 });
    expect(result.copied[0]!.id).not.toBe("n1");
    expect(db.notes.find((note) => note.id === "n1")).toMatchObject({ workspace_id: "source", version: 2 });
    expect(db.conversations).toEqual([{ id: "conversation-1", owner_id: "owner-a", workspace_id: "source", note_id: "n1", title: "Plan chat" }]);
    expect(db.links.some((link) => link.source_note_id === result.copied[0]!.id && link.workspace_id === "target")).toBe(true);
    expect(db.tags.some((tag) => tag.note_id === result.copied[0]!.id)).toBe(true);
  });

  it("rolls back the complete copy transaction on injected D1 batch failure", async () => {
    const { db, env } = setup();
    const plan = await prepareAgentTransfer(env, "owner-a", { ...args, noteIds: ["n1"], notePaths: ["Guides/Plan.md"], expectedVersions: [2] });
    db.failBatchAt = 1;
    const result = await executeAgentTransfer(env, "owner-a", plan!);
    expect(result).toMatchObject({ ok: false, stateChanged: false, failedPaths: ["Guides/Plan.md"] });
    expect(db.notes).toHaveLength(3);
    expect(db.links).toHaveLength(1);
  });

  it("cleans up earlier copies when a later source version changed after preflight", async () => {
    const { db, env } = setup();
    const plan = await prepareAgentTransfer(env, "owner-a", args);
    db.notes.find((note) => note.id === "n2")!.version += 1;
    const result = await executeAgentTransfer(env, "owner-a", plan!);
    expect(result).toMatchObject({ ok: false, stateChanged: false, failedPaths: args.notePaths });
    expect(db.notes).toHaveLength(3);
    expect(db.links).toHaveLength(1);
    expect(db.tags).toHaveLength(1);
  });

  it("rejects identical workspaces and notes that are not all owned by the source", async () => {
    const { env } = setup();
    expect(await prepareAgentTransfer(env, "owner-a", { ...args, targetWorkspaceId: "source" })).toBeNull();
    expect(await prepareAgentTransfer(env, "owner-a", { ...args, noteIds: ["n1", "foreign"], notePaths: args.notePaths, expectedVersions: args.expectedVersions })).toBeNull();
  });
});

describe("Worker chat stream completion", () => {
  it("streams tool-mode text, replays the committed id, and aborts before commit", async () => {
    const email = "chat-stream-completion@example.com";
    const owner = `email:${email}`;
    const encryptionKey = "5a".repeat(32);
    const encrypted = await encryptCredential(encryptionKey, owner, "openrouter", "test-router-key");
    const db = new AgentTransferChatDb(owner);
    db.credential = { active_ciphertext: encrypted.ciphertext, active_nonce: encrypted.nonce,
      pending_ciphertext: null, pending_nonce: null, validated_at: Date.now() };
    const responses: Promise<unknown>[] = [];
    const context: AppContext = { waitUntil: (promise) => { responses.push(promise); } };
    const encoder = new TextEncoder();
    let finishUpstream: (() => void) | null = null;
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "openai/gpt-4o-mini", name: "Test model",
        context_length: 32000, supported_parameters: ["tools"], pricing: { prompt: "0", completion: "0" },
        top_provider: { max_completion_tokens: 1024 } }] }), { headers: { "content-type": "application/json" } });
      if (url.endsWith("/chat/completions")) return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "即時正文" } }] })}\n\n`));
          init?.signal?.addEventListener("abort", () => controller.error(new Error("upstream cancelled")), { once: true });
          finishUpstream = () => {
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          };
        }
      }), { headers: { "content-type": "text/event-stream" } });
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchStub);
    const env = { DB: db, AI: { run: async (_model: string, input: { text: string[] }) => ({ data: input.text.map(() => Array(8).fill(0.1)) }) },
      NOTE_INDEX: { query: async () => ({ matches: [] }), deleteByIds: async () => undefined, upsert: async () => undefined },
      ASSETS: { fetch: async () => new Response("not found", { status: 404 }) }, APP_ENV: "development",
      DEV_AUTH_EMAIL: email, ACCESS_ALLOWED_EMAIL: email, USER_SETTINGS_ENCRYPTION_KEY: encryptionKey } as unknown as Env;
    const request = (requestId = "stream-request", signal?: AbortSignal) => worker.fetch(new Request("http://localhost/api/chat", { method: "POST",
      headers: { "content-type": "application/json" }, signal,
      body: JSON.stringify({ conversationId: "control-chat", requestId, content: "請即時回答" }) }), env, context);

    try {
      const response = await request();
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!text.includes('"content":"即時正文')) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      expect(text).toContain('"content":"即時正文');
      expect(finishUpstream).toBeTypeOf("function");
      finishUpstream!();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      const complete = text.match(/event: complete\ndata: (\{[^\r\n]+\})/u)?.[1];
      expect(complete).toBeTruthy();
      const messageId = (JSON.parse(complete!) as { messageId: string }).messageId;
      expect(db.messages.find((message) => message.id === messageId)?.content).toBe("即時正文");

      const replay = await request();
      const replayText = await replay.text();
      expect(replayText.match(/event: complete\ndata: (\{[^\r\n]+\})/u)?.[1]).toBe(complete);
      expect(fetchStub.mock.calls.filter(([url]) => String(url).endsWith("/chat/completions"))).toHaveLength(1);

      const abortController = new AbortController();
      const cancelledResponse = await request("cancel-request", abortController.signal);
      const cancelledReader = cancelledResponse.body!.getReader();
      let cancelledText = "";
      while (!cancelledText.includes('"content":"即時正文')) {
        const { done, value } = await cancelledReader.read();
        if (done) break;
        cancelledText += decoder.decode(value, { stream: true });
      }
      expect(cancelledText).toContain('"content":"即時正文');
      abortController.abort();
      while (true) {
        const { done, value } = await cancelledReader.read();
        if (done) break;
        cancelledText += decoder.decode(value, { stream: true });
      }
      expect(cancelledText).not.toContain("event: complete");
      expect(db.messages.some((message) => message.reply_to_message_id === "cancel-request")).toBe(false);
      expect(db.claims.find((claim) => claim.request_id === "cancel-request")?.state).toBe("failed");
      await Promise.all(responses);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Agent capability consent continuation", () => {
  it("uses a read-only note inventory for a task without requiring list wording", async () => {
    const email = "workspace-note-list@example.com";
    const owner = `email:${email}`;
    const encryptionKey = "50".repeat(32);
    const encrypted = await encryptCredential(encryptionKey, owner, "openrouter", "test-router-key");
    const db = new AgentTransferChatDb(owner);
    db.credential = { active_ciphertext: encrypted.ciphertext, active_nonce: encrypted.nonce,
      pending_ciphertext: null, pending_nonce: null, validated_at: Date.now() };
    const responses: Promise<unknown>[] = [];
    const context: AppContext = { waitUntil: (promise) => { responses.push(promise); } };
    const upstream = (event: unknown) => new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" }
    });
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "openai/gpt-4o-mini", name: "Test model",
        context_length: 32000, supported_parameters: ["tools"], pricing: { prompt: "0", completion: "0" },
        top_provider: { max_completion_tokens: 1024 } }] }), { headers: { "content-type": "application/json" } });
      if (url.endsWith("/chat/completions")) {
        const body = JSON.parse(String(init?.body)) as { messages?: Array<{ role?: string; content?: string }> };
        if (!body.messages?.some((message) => message.role === "tool")) return upstream({ choices: [{ delta: { tool_calls: [{ index: 0,
          id: "list-notes", function: { name: "list_workspace_notes", arguments: JSON.stringify({ workspaceId: "source" }) } }] } }] });
        expect(body.messages.find((message) => message.role === "tool")?.content).not.toContain("Content");
        return upstream({ choices: [{ delta: { content: "我會用研究區的筆記 metadata 規劃簡報素材。" } }] });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchStub);
    const env = { DB: db, AI: { run: async (_model: string, input: { text: string[] }) => ({ data: input.text.map(() => Array(8).fill(0.1)) }) },
      NOTE_INDEX: { query: async () => ({ matches: [] }), deleteByIds: async () => undefined, upsert: async () => undefined },
      ASSETS: { fetch: async () => new Response("not found", { status: 404 }) }, APP_ENV: "development",
      DEV_AUTH_EMAIL: email, ACCESS_ALLOWED_EMAIL: email, USER_SETTINGS_ENCRYPTION_KEY: encryptionKey } as unknown as Env;
    try {
      const response = await worker.fetch(new Request("http://localhost/api/chat", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "control-chat", requestId: "inventory-request", content: "請用研究區現有資料找出可作為簡報素材的筆記" })
      }), env, context);
      const text = await response.text();
      expect(response.status, text).toBe(200);
      expect(text).toContain("我會用研究區的筆記 metadata");
      expect(db.workspaceNoteListReads, text).toBe(1);
      expect(fetchStub.mock.calls.filter(([url]) => String(url).endsWith("/chat/completions"))).toHaveLength(2);
      await Promise.all(responses);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("waits for one-time consent before private search and resumes without another model call", async () => {
    const email = "capability-consent@example.com";
    const owner = `email:${email}`;
    const encryptionKey = "51".repeat(32);
    const encrypted = await encryptCredential(encryptionKey, owner, "openrouter", "test-router-key");
    const db = new AgentTransferChatDb(owner);
    db.controlConversation.notes_enabled = 0;
    db.credential = { active_ciphertext: encrypted.ciphertext, active_nonce: encrypted.nonce,
      pending_ciphertext: null, pending_nonce: null, validated_at: Date.now() };
    const responses: Promise<unknown>[] = [];
    const context: AppContext = { waitUntil: (promise) => { responses.push(promise); } };
    const upstream = (event: unknown) => new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" }
    });
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "openai/gpt-4o-mini", name: "Test model",
        context_length: 32000, supported_parameters: ["tools"], pricing: { prompt: "0", completion: "0" },
        top_provider: { max_completion_tokens: 1024 } }] }), { headers: { "content-type": "application/json" } });
      if (url.endsWith("/chat/completions")) {
        const body = JSON.parse(String(init?.body)) as { messages?: Array<{ role?: string }> };
        const toolSteps = body.messages?.filter((message) => message.role === "tool").length ?? 0;
        if (toolSteps === 0) return upstream({ choices: [{ delta: { tool_calls: [{ index: 0,
          id: "private-search", function: { name: "search_notes", arguments: JSON.stringify({ query: "簡報素材" }) } }] } }] });
        if (toolSteps === 1) return upstream({ choices: [{ delta: { tool_calls: [{ index: 0,
          id: "private-read", function: { name: "read_note", arguments: JSON.stringify({ note: "Guides/Plan.md" }) } }] } }] });
        return upstream({ choices: [{ delta: { content: "目前允許範圍內沒有符合筆記。" } }] });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchStub);
    const env = { DB: db, AI: { run: async (_model: string, input: { text: string[] }) => ({ data: input.text.map(() => Array(8).fill(0.1)) }) },
      NOTE_INDEX: { query: async () => ({ matches: [] }), deleteByIds: async () => undefined, upsert: async () => undefined },
      ASSETS: { fetch: async () => new Response("not found", { status: 404 }) }, APP_ENV: "development",
      DEV_AUTH_EMAIL: email, ACCESS_ALLOWED_EMAIL: email, USER_SETTINGS_ENCRYPTION_KEY: encryptionKey } as unknown as Env;
    const request = (requestId: string, approvalToken?: string, approvalDecision?: "approved" | "denied") => worker.fetch(new Request("http://localhost/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: "control-chat", requestId, content: "幫我找出可用素材",
        ...(approvalToken && approvalDecision ? { approvalToken, approvalDecision } : {}) })
    }), env, context);

    try {
      const paused = await request("private-search-request");
      const pausedText = await paused.text();
      expect(paused.status, pausedText).toBe(200);
      expect(pausedText).toContain("event: consent");
      expect(db.noteSearchReads).toBe(0);
      expect(fetchStub.mock.calls.filter(([url]) => String(url).endsWith("/chat/completions"))).toHaveLength(1);
      const event = pausedText.match(/event: consent\ndata: ([^\r\n]+)/u);
      expect(event?.[1]).toBeTruthy();
      const consent = JSON.parse(event![1]!) as { token: string };

      const resumed = await request("private-search-request", consent.token, "approved");
      const resumedText = await resumed.text();
      expect(resumed.status, resumedText).toBe(200);
      expect(resumedText).toContain("目前允許範圍內沒有符合筆記");
      expect(resumedText).not.toContain("event: consent");
      expect(db.noteSearchReads, resumedText).toBe(2);
      expect(fetchStub.mock.calls.filter(([url]) => String(url).endsWith("/chat/completions"))).toHaveLength(3);
      expect(db.toolApprovals).toHaveLength(0);

      const refusedPause = await request("private-refusal-request");
      const refusedPauseText = await refusedPause.text();
      const refusedEvent = refusedPauseText.match(/event: consent\ndata: ([^\r\n]+)/u);
      expect(refusedEvent?.[1]).toBeTruthy();
      const refusedConsent = JSON.parse(refusedEvent![1]!) as { token: string };
      const refused = await request("private-refusal-request", refusedConsent.token, "denied");
      const refusedText = await refused.text();
      expect(refused.status, refusedText).toBe(200);
      expect(refusedText).toContain("已拒絕");
      expect(refusedText).not.toContain("event: consent");
      expect(db.noteSearchReads).toBe(2);
      expect(db.toolApprovals).toHaveLength(0);
      await Promise.all(responses);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("restores the pre-model fallback pause after one-time approval", async () => {
    const email = "fallback-consent@example.com";
    const owner = `email:${email}`;
    const encryptionKey = "53".repeat(32);
    const encrypted = await encryptCredential(encryptionKey, owner, "openrouter", "test-router-key");
    const db = new AgentTransferChatDb(owner);
    db.controlConversation.notes_enabled = 0;
    db.credential = { active_ciphertext: encrypted.ciphertext, active_nonce: encrypted.nonce,
      pending_ciphertext: null, pending_nonce: null, validated_at: Date.now() };
    const responses: Promise<unknown>[] = [];
    const context: AppContext = { waitUntil: (promise) => { responses.push(promise); } };
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "openai/gpt-4o-mini", name: "No tools model",
        context_length: 32000, supported_parameters: [], pricing: { prompt: "0", completion: "0" },
        top_provider: { max_completion_tokens: 1024 } }] }), { headers: { "content-type": "application/json" } });
      if (url.endsWith("/chat/completions")) return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "已依核准範圍處理筆記查詢。" } }] })}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" }
      });
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchStub);
    const env = { DB: db, AI: { run: async (_model: string, input: { text: string[] }) => ({ data: input.text.map(() => Array(8).fill(0.1)) }) },
      NOTE_INDEX: { query: async () => ({ matches: [] }), deleteByIds: async () => undefined, upsert: async () => undefined },
      ASSETS: { fetch: async () => new Response("not found", { status: 404 }) }, APP_ENV: "development",
      DEV_AUTH_EMAIL: email, ACCESS_ALLOWED_EMAIL: email, USER_SETTINGS_ENCRYPTION_KEY: encryptionKey } as unknown as Env;
    const request = (approvalToken?: string, approvalDecision?: "approved" | "denied") => worker.fetch(new Request("http://localhost/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: "control-chat", requestId: "fallback-request", content: "請調閱 Guides/Plan.md 筆記全文",
        ...(approvalToken && approvalDecision ? { approvalToken, approvalDecision } : {}) })
    }), env, context);

    try {
      const paused = await request();
      const pausedText = await paused.text();
      expect(paused.status, pausedText).toBe(200);
      expect(pausedText).toContain("event: consent");
      expect(fetchStub.mock.calls.filter(([url]) => String(url).endsWith("/chat/completions"))).toHaveLength(0);
      expect(db.noteSearchReads).toBe(0);
      const event = pausedText.match(/event: consent\ndata: ([^\r\n]+)/u);
      expect(event?.[1]).toBeTruthy();
      const consent = JSON.parse(event![1]!) as { token: string };

      const resumed = await request(consent.token, "approved");
      const resumedText = await resumed.text();
      expect(resumed.status, resumedText).toBe(200);
      expect(resumedText).toContain("已依核准範圍處理筆記查詢");
      expect(resumedText).not.toContain("event: consent");
      expect(fetchStub.mock.calls.filter(([url]) => String(url).endsWith("/chat/completions"))).toHaveLength(1);
      expect(db.noteSearchReads).toBe(1);
      await Promise.all(responses);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Agent transfer chat confirmation", () => {
  it("pauses for confirmation, then moves an anchored note and conversation on approval", async () => {
    const email = "transfer-e2e@example.com";
    const owner = `email:${email}`;
    const encryptionKey = "31".repeat(32);
    const encrypted = await encryptCredential(encryptionKey, owner, "openrouter", "test-router-key");
    const db = new AgentTransferChatDb(owner);
    db.credential = { active_ciphertext: encrypted.ciphertext, active_nonce: encrypted.nonce,
      pending_ciphertext: null, pending_nonce: null, validated_at: Date.now() };
    const responses: Promise<unknown>[] = [];
    const context: AppContext = { waitUntil: (promise) => { responses.push(promise); } };
    const toolArguments = JSON.stringify({ sourceWorkspaceId: "source", targetWorkspaceId: "target", noteIds: ["n1"],
      notePaths: ["Guides/Plan.md"], expectedVersions: [2], mode: "move", expectedConflicts: [] });
    let multipleWriteBatch = true;
    const upstream = (event: unknown) => new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" }
    });
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "openai/gpt-4o-mini", name: "Test model",
        context_length: 32000, supported_parameters: ["tools"], pricing: { prompt: "0", completion: "0" },
        top_provider: { max_completion_tokens: 1024 } }] }), { headers: { "content-type": "application/json" } });
      if (url.endsWith("/chat/completions")) {
        const requestBody = JSON.parse(String(init?.body)) as { messages?: Array<{ role?: string }> };
        if (!requestBody.messages?.some((message) => message.role === "tool")) return upstream({ choices: [{ delta: { tool_calls: [
          { index: 0, id: "transfer-call", function: { name: "transfer_notes", arguments: toolArguments } },
          multipleWriteBatch
            ? { index: 1, id: "second-write-call", function: { name: "update_workspace", arguments: JSON.stringify({ workspaceId: "source", name: "Should not change" }) } }
            : { index: 1, id: "extra-list-call", function: { name: "list_workspace_notes", arguments: JSON.stringify({ workspaceId: "source" }) } }
        ] } }] });
        return upstream({ choices: [{ delta: { content: "筆記與錨定對話已移轉。" } }] });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchStub);
    const env = { DB: db, AI: { run: async (_model: string, input: { text: string[] }) => ({ data: input.text.map(() => Array(8).fill(0.1)) }) },
      NOTE_INDEX: { query: async () => ({ matches: [] }), deleteByIds: async () => undefined, upsert: async () => undefined },
      ASSETS: { fetch: async () => new Response("not found", { status: 404 }) }, APP_ENV: "development",
      DEV_AUTH_EMAIL: email, ACCESS_ALLOWED_EMAIL: email, USER_SETTINGS_ENCRYPTION_KEY: encryptionKey } as unknown as Env;
    const request = (requestId: string, actionApprovalToken?: string, actionApprovalDecision?: "approved" | "denied") => worker.fetch(new Request("http://localhost/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: "control-chat", requestId, content: "將 Plan.md 筆記移動到 Target 工作區",
        ...(actionApprovalToken && actionApprovalDecision ? { actionApprovalToken, actionApprovalDecision } : {}) })
    }), env, context);

    try {
      const multiWrite = await request("transfer-multiple-write");
      const multiWriteText = await multiWrite.text();
      expect(multiWrite.status, multiWriteText).toBe(200);
      expect(multiWriteText).not.toContain("event: action_approval");
      expect(multiWriteText).toContain("整批均未執行");
      expect(db.workspaces.find((workspace) => workspace.id === "source")?.name).toBe("Source");
      expect(db.notes.find((note) => note.id === "n1")?.workspace_id).toBe("source");

      multipleWriteBatch = false;
      const preview = await request("transfer-request-denied");
      const previewText = await preview.text();
      expect(preview.status, previewText).toBe(200);
      const approvalEvent = previewText.match(/event: action_approval\ndata: ([^\r\n]+)/u);
      expect(approvalEvent?.[1]).toBeTruthy();
      const approval = JSON.parse(approvalEvent![1]!) as { token: string; target: string; impact: string };
      expect(approval.target).toContain("Plan chat");
      expect(approval.impact).toContain("成組移動");
      expect(db.notes.find((note) => note.id === "n1")?.workspace_id).toBe("source");
      expect(db.conversations.find((conversation) => conversation.id === "anchor-chat")?.workspace_id).toBe("source");
      expect(db.workspaceNoteListReads).toBe(0);

      const denied = await request("transfer-request-denied", approval.token, "denied");
      expect(denied.status).toBe(200);
      expect(db.notes.find((note) => note.id === "n1")?.workspace_id).toBe("source");
      expect(db.conversations.find((conversation) => conversation.id === "anchor-chat")?.workspace_id).toBe("source");

      const secondPreview = await request("transfer-request-approved");
      const secondPreviewText = await secondPreview.text();
      const secondApprovalEvent = secondPreviewText.match(/event: action_approval\ndata: ([^\r\n]+)/u);
      expect(secondApprovalEvent?.[1]).toBeTruthy();
      const secondApproval = JSON.parse(secondApprovalEvent![1]!) as { token: string };

      const completed = await request("transfer-request-approved", secondApproval.token, "approved");
      const completedText = await completed.text();
      expect(completed.status, completedText).toBe(200);
      expect(completedText).toContain("筆記與錨定對話已移轉");
      expect(db.notes.find((note) => note.id === "n1")).toMatchObject({ workspace_id: "target", version: 3 });
      expect(db.conversations.find((conversation) => conversation.id === "anchor-chat")?.workspace_id).toBe("target");
      expect(db.conversations.find((conversation) => conversation.id === "control-chat")?.workspace_id).toBe("source");
      expect(db.workspaceNoteListReads).toBe(0);
      await Promise.all(responses);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Agent ZIP import confirmation", () => {
  it("requires a one-time path-specific approval before adding conflict-free notes", async () => {
    const email = "import-confirmation@example.com";
    const owner = `email:${email}`;
    const encryptionKey = "42".repeat(32);
    const encrypted = await encryptCredential(encryptionKey, owner, "openrouter", "test-router-key");
    const db = new AgentTransferChatDb(owner);
    db.credential = { active_ciphertext: encrypted.ciphertext, active_nonce: encrypted.nonce,
      pending_ciphertext: null, pending_nonce: null, validated_at: Date.now() };
    const responses: Promise<unknown>[] = [];
    const context: AppContext = { waitUntil: (promise) => { responses.push(promise); } };
    const addHandoff = (handoffId: string) => {
      db.fileHandoffs.push({ id: handoffId, owner_id: owner, workspace_id: "source", conversation_id: "",
        request_id: "", file_hash: "a".repeat(64), file_name: "notes.zip",
        payload_json: JSON.stringify([{ path: "New.md", content: "# New note\n" }]),
        summary_json: JSON.stringify({ fileCount: 1, files: [{ path: "New.md", conflict: false }] }),
        status: "pending", expires_at: Date.now() + 60_000 });
    };
    let activeHandoffId = "";
    const upstream = (event: unknown) => new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" }
    });
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "openai/gpt-4o-mini", name: "Test model",
        context_length: 32000, supported_parameters: ["tools"], pricing: { prompt: "0", completion: "0" },
        top_provider: { max_completion_tokens: 1024 } }] }), { headers: { "content-type": "application/json" } });
      if (url.endsWith("/chat/completions")) {
        const requestBody = JSON.parse(String(init?.body)) as { messages?: Array<{ role?: string }> };
        if (!requestBody.messages?.some((message) => message.role === "tool")) return upstream({ choices: [{ delta: { tool_calls: [{ index: 0,
          id: "preview-call", function: { name: "preview_import", arguments: JSON.stringify({ handoffId: activeHandoffId,
            fileHash: "a".repeat(64), fileName: "notes.zip", workspaceId: "source" }) } }] } }] });
        const previousToolCalls = requestBody.messages.filter((message) => message.role === "tool").length;
        if (previousToolCalls === 1) return upstream({ choices: [{ delta: { tool_calls: [{ index: 0, id: "import-call",
          function: { name: "import_notes", arguments: JSON.stringify({ handoffId: activeHandoffId, fileHash: "a".repeat(64),
            fileName: "notes.zip", workspaceId: "source", conflictMode: "replace", expectedConflicts: [] }) } }] } }] });
        return upstream({ choices: [{ delta: { content: "已完成 ZIP 筆記匯入。" } }] });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchStub);
    const env = { DB: db, AI: { run: async (_model: string, input: { text: string[] }) => ({ data: input.text.map(() => Array(8).fill(0.1)) }) },
      NOTE_INDEX: { query: async () => ({ matches: [] }), deleteByIds: async () => undefined, upsert: async () => undefined },
      ASSETS: { fetch: async () => new Response("not found", { status: 404 }) }, APP_ENV: "development",
      DEV_AUTH_EMAIL: email, ACCESS_ALLOWED_EMAIL: email, USER_SETTINGS_ENCRYPTION_KEY: encryptionKey } as unknown as Env;
    const request = (requestId: string, handoffId: string, actionApprovalToken?: string, actionApprovalDecision?: "approved" | "denied") => {
      activeHandoffId = handoffId;
      return worker.fetch(new Request("http://localhost/api/chat", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "control-chat", requestId, content: "匯入剛才預覽的 ZIP 筆記",
          ...(actionApprovalToken && actionApprovalDecision ? { actionApprovalToken, actionApprovalDecision } : {}),
          ...(actionApprovalToken ? {} : { agentFileHandoffId: handoffId }) })
      }), env, context);
    };

    try {
      addHandoff("handoff-denied");
      const firstPreview = await request("import-denied", "handoff-denied");
      const firstText = await firstPreview.text();
      const firstEvent = firstText.match(/event: action_approval\ndata: ([^\r\n]+)/u);
      expect(firstPreview.status, firstText).toBe(200);
      expect(firstEvent?.[1]).toBeTruthy();
      const firstApproval = JSON.parse(firstEvent![1]!) as { token: string; target: string };
      expect(firstApproval.target).toContain("New.md（新增）");
      expect(db.notes.some((note) => note.path === "New.md")).toBe(false);
      await request("import-denied", "handoff-denied", firstApproval.token, "denied");
      expect(db.notes.some((note) => note.path === "New.md")).toBe(false);

      addHandoff("handoff-approved");
      const secondPreview = await request("import-approved", "handoff-approved");
      const secondText = await secondPreview.text();
      const secondEvent = secondText.match(/event: action_approval\ndata: ([^\r\n]+)/u);
      expect(secondEvent?.[1]).toBeTruthy();
      const secondApproval = JSON.parse(secondEvent![1]!) as { token: string; target: string };
      expect(secondApproval.target).toContain("New.md（新增）");
      expect(db.notes.some((note) => note.path === "New.md")).toBe(false);

      const completed = await request("import-approved", "handoff-approved", secondApproval.token, "approved");
      const completedText = await completed.text();
      expect(completed.status, completedText).toBe(200);
      expect(completedText).toContain("已完成 ZIP 筆記匯入");
      expect(db.notes.find((note) => note.path === "New.md")).toMatchObject({ workspace_id: "source", body: "# New note\n" });
      await Promise.all(responses);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
