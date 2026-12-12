import { DEFAULT_PREFERENCES, isModelId, parsePreferences } from "./settings";
import type { Env } from "./types";

export type AgentWorkspaceToolName =
  | "list_workspaces" | "list_conversations" | "list_workspace_notes" | "create_workspace" | "update_workspace"
  | "create_conversation" | "update_conversation" | "update_ai_preferences";

export type AgentWorkspaceToolResult = { content: string; status: string; detail: string; changed: boolean };

const output = (value: unknown) => JSON.stringify(value);
const WORKSPACE_PAGE_SIZE = 50;
type WorkspaceCursor = { updatedAt: string; name: string; id: string };

function encodeWorkspaceCursor(cursor: WorkspaceCursor) {
  const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, ...cursor }));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/gu, "");
}

function decodeWorkspaceCursor(value: unknown): WorkspaceCursor | null {
  if (typeof value !== "string" || !value || value.length > 512 || !/^[A-Za-z0-9_-]+$/u.test(value) || value.length % 4 === 1) return null;
  try {
    const base64 = value.replace(/-/gu, "+").replace(/_/gu, "/");
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;
    if (parsed.v !== 1 || Object.keys(parsed).sort().join(",") !== "id,name,updatedAt,v"
      || typeof parsed.updatedAt !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u.test(parsed.updatedAt)
      || typeof parsed.name !== "string" || !parsed.name || parsed.name.length > 80
      || typeof parsed.id !== "string" || !parsed.id || parsed.id.length > 100) return null;
    return { updatedAt: parsed.updatedAt, name: parsed.name, id: parsed.id };
  } catch {
    return null;
  }
}

export async function executeAgentWorkspaceTool(
  env: Env, ownerId: string, name: AgentWorkspaceToolName, args: Record<string, unknown>, tavilyConfigured: boolean
): Promise<AgentWorkspaceToolResult> {
  if (name === "list_workspaces") {
    const cursor = args.cursor === undefined ? null : decodeWorkspaceCursor(args.cursor);
    if (args.cursor !== undefined && !cursor) {
      return { content: output({ error: "工作區清單游標無效，請從第一頁重新列出。" }), status: "游標無效", detail: "工作區清單未讀取", changed: false };
    }
    const query = cursor
      ? `SELECT w.id, w.name, w.description, w.updated_at, COUNT(n.id) AS note_count
        FROM workspaces w LEFT JOIN notes n ON n.workspace_id = w.id AND n.owner_id = w.owner_id
        WHERE w.owner_id = ? AND (w.updated_at < ? OR (w.updated_at = ? AND
          (w.name COLLATE NOCASE > ? OR (w.name COLLATE NOCASE = ? AND w.id > ?))))
        GROUP BY w.id ORDER BY w.updated_at DESC, w.name COLLATE NOCASE ASC, w.id ASC LIMIT ${WORKSPACE_PAGE_SIZE + 1}`
      : `SELECT w.id, w.name, w.description, w.updated_at, COUNT(n.id) AS note_count
      FROM workspaces w LEFT JOIN notes n ON n.workspace_id = w.id AND n.owner_id = w.owner_id
      WHERE w.owner_id = ? GROUP BY w.id ORDER BY w.updated_at DESC, w.name COLLATE NOCASE ASC, w.id ASC LIMIT ${WORKSPACE_PAGE_SIZE + 1}`;
    const values = cursor
      ? [ownerId, cursor.updatedAt, cursor.updatedAt, cursor.name, cursor.name, cursor.id]
      : [ownerId];
    const workspaces = await env.DB.prepare(query).bind(...values).all<{ id: string; name: string; description: string; updated_at: string; note_count: number }>();
    const page = workspaces.results.slice(0, WORKSPACE_PAGE_SIZE);
    const hasMore = workspaces.results.length > WORKSPACE_PAGE_SIZE;
    const nextCursor = hasMore && page.length
      ? encodeWorkspaceCursor({ updatedAt: page[page.length - 1]!.updated_at, name: page[page.length - 1]!.name, id: page[page.length - 1]!.id })
      : undefined;
    return { content: output({ workspaces: page, hasMore, ...(nextCursor ? { nextCursor } : {}) }),
      status: "完成", detail: `列出 ${page.length} 個工作區${hasMore ? "，尚有後續頁" : ""}`, changed: false };
  }

  if (name === "list_conversations") {
    const workspaceId = String(args.workspaceId ?? "");
    const workspace = await env.DB.prepare("SELECT id FROM workspaces WHERE id = ? AND owner_id = ?")
      .bind(workspaceId, ownerId).first();
    if (!workspace) return { content: output({ error: "找不到此工作區或無權存取。" }), status: "沒有找到", detail: "工作區不可用", changed: false };
    const conversations = await env.DB.prepare(`SELECT c.id, c.workspace_id, c.title, c.subtitle, c.model, c.note_id, n.title AS note_title,
      c.notes_enabled, c.web_enabled, c.source_workspace_ids, c.updated_at
      FROM conversations c LEFT JOIN notes n ON n.id = c.note_id AND n.owner_id = c.owner_id
      WHERE c.owner_id = ? AND c.workspace_id = ? ORDER BY c.updated_at DESC LIMIT 101`)
      .bind(ownerId, workspaceId).all<{ source_workspace_ids: string; [key: string]: unknown }>();
    return { content: output({ hasMore: conversations.results.length > 100, conversations: conversations.results.slice(0, 100).map(({ source_workspace_ids, ...conversation }) => ({
      ...conversation,
      sourceWorkspaceIds: (() => { try { return JSON.parse(source_workspace_ids).filter((id: unknown) => typeof id === "string"); } catch { return []; } })()
    })) }), status: "完成", detail: `共 ${conversations.results.length} 個對話`, changed: false };
  }

  if (name === "list_workspace_notes") {
    const workspaceId = String(args.workspaceId ?? "");
    const workspace = await env.DB.prepare("SELECT id FROM workspaces WHERE id = ? AND owner_id = ?")
      .bind(workspaceId, ownerId).first();
    if (!workspace) return { content: output({ error: "找不到此工作區或無權存取。" }), status: "沒有找到", detail: "工作區不可用", changed: false };
    const notes = await env.DB.prepare(`SELECT id, path, title, version, updated_at FROM notes
      WHERE owner_id = ? AND workspace_id = ? ORDER BY path LIMIT 101`)
      .bind(ownerId, workspaceId).all();
    return { content: output({ notes: notes.results.slice(0, 100), hasMore: notes.results.length > 100 }),
      status: "完成", detail: `列出 ${Math.min(notes.results.length, 100)} 篇筆記 metadata`, changed: false };
  }

  if (name === "create_workspace") {
    const workspaceName = String(args.name ?? "").trim();
    const description = typeof args.description === "string" ? args.description.trim() : "";
    if (!workspaceName || workspaceName.length > 80 || description.length > 500) {
      return { content: output({ error: "工作區名稱或說明長度無效。" }), status: "參數無效", detail: "工作區未建立", changed: false };
    }
    const workspaceId = crypto.randomUUID();
    try {
      await env.DB.prepare("INSERT INTO workspaces (id, owner_id, name, description) VALUES (?, ?, ?, ?)")
        .bind(workspaceId, ownerId, workspaceName, description).run();
    } catch {
      return { content: output({ error: "工作區名稱已存在或無法建立；沒有改用其他名稱。" }), status: "名稱衝突", detail: workspaceName, changed: false };
    }
    return { content: output({ workspace: { id: workspaceId, name: workspaceName, description } }), status: "已建立", detail: workspaceName, changed: true };
  }

  if (name === "update_workspace") {
    const workspaceId = String(args.workspaceId ?? "");
    const existing = await env.DB.prepare("SELECT id, name, description FROM workspaces WHERE id = ? AND owner_id = ?")
      .bind(workspaceId, ownerId).first<{ id: string; name: string; description: string }>();
    if (!existing) return { content: output({ error: "找不到此工作區或無權存取。" }), status: "沒有找到", detail: "工作區不可用", changed: false };
    if (!("name" in args) && !("description" in args)) {
      return { content: output({ error: "未指定要更新的工作區欄位。" }), status: "參數無效", detail: existing.name, changed: false };
    }
    const workspaceName = typeof args.name === "string" ? args.name.trim() : existing.name;
    const description = typeof args.description === "string" ? args.description.trim() : existing.description;
    if (!workspaceName || workspaceName.length > 80 || description.length > 500) {
      return { content: output({ error: "工作區名稱或說明長度無效。" }), status: "參數無效", detail: existing.name, changed: false };
    }
    try {
      const update = await env.DB.prepare(`UPDATE workspaces SET name = ?, description = ?, updated_at = datetime('now')
        WHERE id = ? AND owner_id = ?`).bind(workspaceName, description, workspaceId, ownerId).run();
      if (!update.meta.changes) return { content: output({ error: "找不到此工作區或無權存取。" }), status: "沒有找到", detail: "工作區不可用", changed: false };
    } catch {
      return { content: output({ error: "工作區名稱已存在；沒有更新任何欄位。" }), status: "名稱衝突", detail: workspaceName, changed: false };
    }
    return { content: output({ workspace: { id: workspaceId, name: workspaceName, description } }), status: "已更新", detail: workspaceName, changed: true };
  }

  if (name === "create_conversation") {
    const workspaceId = String(args.workspaceId ?? "");
    const workspace = await env.DB.prepare("SELECT id FROM workspaces WHERE id = ? AND owner_id = ?").bind(workspaceId, ownerId).first();
    if (!workspace) return { content: output({ error: "找不到此工作區或無權存取。" }), status: "沒有找到", detail: "工作區不可用", changed: false };
    const preferenceRow = await env.DB.prepare(`SELECT default_model, notes_enabled, web_enabled, temperature, max_tokens,
      max_tool_calls, system_instructions FROM ai_preferences WHERE owner_id = ?`).bind(ownerId).first<Record<string, unknown>>();
    const preferences = (preferenceRow ? parsePreferences({
      defaultModel: preferenceRow.default_model, notesEnabled: Boolean(preferenceRow.notes_enabled),
      webEnabled: Boolean(preferenceRow.web_enabled), temperature: preferenceRow.temperature,
      maxTokens: preferenceRow.max_tokens, maxToolCalls: preferenceRow.max_tool_calls,
      systemInstructions: preferenceRow.system_instructions
    }) : null) ?? DEFAULT_PREFERENCES;
    if (!isModelId(preferences.defaultModel)) return { content: output({ error: "目前預設模型無效，無法建立對話。" }), status: "模型無效", detail: "對話未建立", changed: false };
    const conversationId = crypto.randomUUID();
    const title = typeof args.title === "string" ? args.title.trim() : "新對話";
    if (!title || title.length > 100) return { content: output({ error: "對話標題長度無效。" }), status: "參數無效", detail: "對話未建立", changed: false };
    const webEnabled = preferences.webEnabled && tavilyConfigured;
    await env.DB.prepare(`INSERT INTO conversations (id, workspace_id, owner_id, title, model, notes_enabled, web_enabled, source_workspace_ids)
      VALUES (?, ?, ?, ?, ?, ?, ?, '[]')`)
      .bind(conversationId, workspaceId, ownerId, title, preferences.defaultModel, Number(preferences.notesEnabled), Number(webEnabled)).run();
    return { content: output({ conversation: { id: conversationId, workspaceId, title, model: preferences.defaultModel,
      notesEnabled: preferences.notesEnabled, webEnabled, sourceWorkspaceIds: [] } }), status: "已建立", detail: title, changed: true };
  }

  if (name === "update_conversation") {
    const conversationId = String(args.conversationId ?? "");
    const existing = await env.DB.prepare(`SELECT id, workspace_id, note_id, title, subtitle, model, notes_enabled, web_enabled, source_workspace_ids
      FROM conversations WHERE id = ? AND owner_id = ?`).bind(conversationId, ownerId)
      .first<{ id: string; workspace_id: string; note_id: string | null; title: string; subtitle: string; model: string; notes_enabled: number; web_enabled: number; source_workspace_ids: string }>();
    if (!existing) return { content: output({ error: "找不到此對話或無權存取。" }), status: "沒有找到", detail: "對話不可用", changed: false };
    const fields = ["title", "subtitle", "model", "notesEnabled", "webEnabled", "sourceWorkspaceIds"];
    if (!fields.some((field) => field in args)) return { content: output({ error: "未指定要更新的對話欄位。" }), status: "參數無效", detail: existing.title, changed: false };
    if (existing.note_id && "title" in args) return { content: output({ error: "錨定筆記對話不可修改主標題；請使用筆記副標題操作。" }), status: "操作受限", detail: existing.title, changed: false };
    if (!existing.note_id && "subtitle" in args) return { content: output({ error: "只有錨定筆記對話可以設定副標題。" }), status: "操作受限", detail: existing.title, changed: false };
    if (typeof args.model === "string" && !isModelId(args.model)) return { content: output({ error: "模型 ID 格式無效。" }), status: "參數無效", detail: existing.title, changed: false };
    if (args.webEnabled === true && !tavilyConfigured) return { content: output({ error: "尚未設定並測試 Tavily Key，無法啟用網路搜尋。" }), status: "不可用", detail: existing.title, changed: false };
    let sourceIds: string[];
    if (Array.isArray(args.sourceWorkspaceIds)) {
      const requested = [...new Set(args.sourceWorkspaceIds as string[])].filter((id) => id !== existing.workspace_id);
      if (existing.note_id && requested.length) return { content: output({ error: "錨定筆記對話不可加入其他工作區來源。" }), status: "操作受限", detail: existing.title, changed: false };
      const owned = await env.DB.prepare(`SELECT id FROM workspaces WHERE owner_id = ? AND id IN (${requested.map(() => "?").join(",") || "NULL"})`)
        .bind(ownerId, ...requested).all<{ id: string }>();
      if (owned.results.length !== requested.length) return { content: output({ error: "來源清單含有不存在或無權存取的工作區；沒有更新任何設定。" }), status: "來源無效", detail: existing.title, changed: false };
      sourceIds = requested;
    } else {
      try { sourceIds = JSON.parse(existing.source_workspace_ids).filter((id: unknown) => typeof id === "string"); }
      catch { sourceIds = []; }
    }
    const title = typeof args.title === "string" ? args.title.trim() : existing.title;
    if (!title || title.length > 100) return { content: output({ error: "對話標題長度無效。" }), status: "參數無效", detail: existing.title, changed: false };
    const subtitle = typeof args.subtitle === "string" ? args.subtitle.trim() : existing.subtitle;
    if (subtitle.length > 120) return { content: output({ error: "對話副標題長度無效。" }), status: "參數無效", detail: existing.title, changed: false };
    const model = typeof args.model === "string" ? args.model : existing.model;
    const notesEnabled = typeof args.notesEnabled === "boolean" ? Number(args.notesEnabled) : existing.notes_enabled;
    const webEnabled = typeof args.webEnabled === "boolean" ? Number(args.webEnabled) : existing.web_enabled;
    const update = await env.DB.prepare(`UPDATE conversations SET title = ?, subtitle = ?, model = ?, notes_enabled = ?, web_enabled = ?, source_workspace_ids = ?, updated_at = datetime('now')
      WHERE id = ? AND owner_id = ?`).bind(title, subtitle, model, notesEnabled, webEnabled, JSON.stringify(sourceIds), conversationId, ownerId).run();
    if (!update.meta.changes) return { content: output({ error: "找不到此對話或無權存取。" }), status: "沒有找到", detail: "對話不可用", changed: false };
    return { content: output({ conversation: { id: conversationId, workspaceId: existing.workspace_id, title, subtitle, model,
      notesEnabled: Boolean(notesEnabled), webEnabled: Boolean(webEnabled), sourceWorkspaceIds: sourceIds } }),
      status: "已更新", detail: title, changed: true };
  }

  const currentRow = await env.DB.prepare(`SELECT default_model, notes_enabled, web_enabled, temperature, max_tokens,
    max_tool_calls, system_instructions FROM ai_preferences WHERE owner_id = ?`).bind(ownerId).first<Record<string, unknown>>();
  const current = (currentRow ? parsePreferences({
    defaultModel: currentRow.default_model, notesEnabled: Boolean(currentRow.notes_enabled), webEnabled: Boolean(currentRow.web_enabled),
    temperature: currentRow.temperature, maxTokens: currentRow.max_tokens, maxToolCalls: currentRow.max_tool_calls,
    systemInstructions: currentRow.system_instructions
  }) : null) ?? DEFAULT_PREFERENCES;
  const next = parsePreferences({ ...current, ...args });
  if (!next || !Object.keys(args).length) return { content: output({ error: "偏好變更無效或沒有指定變更。" }), status: "參數無效", detail: "全域偏好未更新", changed: false };
  if (next.webEnabled && !tavilyConfigured) return { content: output({ error: "尚未設定並測試 Tavily Key，無法啟用新對話的網路搜尋預設。" }), status: "不可用", detail: "全域偏好未更新", changed: false };
  await env.DB.prepare(`INSERT INTO ai_preferences (owner_id, default_model, notes_enabled, web_enabled, temperature, max_tokens, max_tool_calls, system_instructions)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner_id) DO UPDATE SET default_model = excluded.default_model, notes_enabled = excluded.notes_enabled,
      web_enabled = excluded.web_enabled, temperature = excluded.temperature, max_tokens = excluded.max_tokens,
      max_tool_calls = excluded.max_tool_calls, system_instructions = excluded.system_instructions, updated_at = datetime('now')`)
    .bind(ownerId, next.defaultModel, Number(next.notesEnabled), Number(next.webEnabled), next.temperature,
      next.maxTokens, next.maxToolCalls, next.systemInstructions).run();
  const changedFields = Object.keys(args);
  return { content: output({ updated: changedFields, preferences: { defaultModel: next.defaultModel,
    notesEnabled: next.notesEnabled, webEnabled: next.webEnabled, temperature: next.temperature,
    maxTokens: next.maxTokens, maxToolCalls: next.maxToolCalls,
    ...(changedFields.includes("systemInstructions") ? { systemInstructionsUpdated: true } : {}) } }),
    status: "已更新", detail: changedFields.join(", "), changed: true };
}
