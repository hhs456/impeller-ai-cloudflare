import { extractWikiLinks, splitIntoChunks } from "./domain";
import { indexTagNote } from "./tag-index";
import { indexNoteHashtags } from "./note-hashtag-index";
import type { AppContext, Env } from "./types";

type MoveKind = "note" | "conversation";
type MoveInput = {
  kind?: unknown;
  sourceWorkspaceId?: unknown;
  targetWorkspaceId?: unknown;
  itemId?: unknown;
  expectedVersion?: unknown;
  snapshot?: unknown;
};
type MoveNote = {
  id: string; workspace_id: string; owner_id: string; path: string; title: string; body: string;
  version: number; embedding_status: string; created_at: string; updated_at: string;
};
type MoveConversation = { id: string; workspace_id: string; owner_id: string; note_id: string | null; title: string };
type WorkspaceNote = { id: string; path: string; title: string };
type LinkImpact =
  | { direction: "outgoing"; target: string }
  | { direction: "incoming"; target: string; noteId: string; path: string; title: string };
type MoveSnapshot = { version: number | null; conflicts: string[]; links: LinkImpact[] };

const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const MAX_CHUNKS_PER_NOTE = 32;
const EMBEDDING_MODEL = "@cf/baai/bge-m3";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers });
}

function failure(message: string, status = 400) {
  return json({ error: message }, status);
}

export type WorkspaceNoteMoveGroup = { noteId: string; version: number; conversationId: string | null };

function placeholders(count: number) {
  return Array.from({ length: count }, () => "?").join(",");
}

function pendingMovePredicate(conversationIds: string[]) {
  const ids = placeholders(conversationIds.length);
  return `NOT EXISTS (SELECT 1 FROM chat_request_claims WHERE owner_id = ? AND conversation_id IN (${ids}) AND state = 'processing' AND lease_until > ?)
    AND NOT EXISTS (SELECT 1 FROM context_consents WHERE owner_id = ? AND conversation_id IN (${ids}) AND used_at IS NULL AND expires_at > ?)
    AND NOT EXISTS (SELECT 1 FROM agent_tool_approvals WHERE owner_id = ? AND conversation_id IN (${ids}) AND status = 'pending' AND expires_at > ?)
    AND NOT EXISTS (SELECT 1 FROM agent_action_approvals WHERE owner_id = ? AND conversation_id IN (${ids}) AND status IN ('pending', 'approved') AND expires_at > ?)
    AND NOT EXISTS (SELECT 1 FROM agent_tool_runs WHERE owner_id = ? AND conversation_id IN (${ids}) AND state IN ('processing', 'waiting') AND updated_at > datetime('now', '-5 minutes'))
    AND NOT EXISTS (SELECT 1 FROM agent_file_handoffs WHERE owner_id = ? AND conversation_id IN (${ids}) AND status = 'bound' AND expires_at > ?)`;
}

export async function moveManualWorkspaceNoteGroups(
  env: Env,
  ownerId: string,
  sourceWorkspaceId: string,
  targetWorkspaceId: string,
  groups: WorkspaceNoteMoveGroup[]
) {
  if (!groups.length) return true;
  if (groups.length > 20 || new Set(groups.map((group) => group.noteId)).size !== groups.length) return false;
  const noteIds = groups.map((group) => group.noteId);
  const noteIdsSql = placeholders(noteIds.length);
  const versionPairs = groups.map(() => "(?, ?)").join(",");
  const versionValues = groups.flatMap((group) => [group.noteId, group.version]);
  const expectedNextVersions = groups.map(() => "(?, ?)").join(",");
  const expectedNextVersionValues = groups.flatMap((group) => [group.noteId, group.version + 1]);
  const targetConflict = `NOT EXISTS (SELECT 1 FROM notes source_note JOIN notes target_note
    ON target_note.owner_id = source_note.owner_id AND target_note.workspace_id = ? AND target_note.path = source_note.path
    WHERE source_note.owner_id = ? AND source_note.workspace_id = ? AND source_note.id IN (${noteIdsSql}))`;
  const targetConflictValues = [targetWorkspaceId, ownerId, sourceWorkspaceId, ...noteIds];
  const movedTargetConflict = `NOT EXISTS (SELECT 1 FROM notes moved_note JOIN notes target_note
    ON target_note.owner_id = moved_note.owner_id AND target_note.workspace_id = ? AND target_note.path = moved_note.path
      AND target_note.id != moved_note.id
    WHERE moved_note.owner_id = ? AND moved_note.workspace_id = ? AND moved_note.id IN (${noteIdsSql}))`;
  const movedTargetConflictValues = [targetWorkspaceId, ownerId, targetWorkspaceId, ...noteIds];
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(`DELETE FROM note_hashtag_tokens WHERE owner_id = ? AND workspace_id = ? AND source_note_id IN (${noteIdsSql})
      AND EXISTS (SELECT 1 FROM notes n WHERE n.id = note_hashtag_tokens.source_note_id AND n.owner_id = ? AND n.workspace_id = ?
        AND (n.id, n.version) IN (${versionPairs}))`)
      .bind(ownerId, sourceWorkspaceId, ...noteIds, ownerId, sourceWorkspaceId, ...versionValues),
    env.DB.prepare(`DELETE FROM note_hashtag_names WHERE owner_id = ? AND workspace_id = ? AND note_id IN (${noteIdsSql})
      AND EXISTS (SELECT 1 FROM notes n WHERE n.id = note_hashtag_names.note_id AND n.owner_id = ? AND n.workspace_id = ?
        AND (n.id, n.version) IN (${versionPairs}))`)
      .bind(ownerId, sourceWorkspaceId, ...noteIds, ownerId, sourceWorkspaceId, ...versionValues),
    env.DB.prepare(`DELETE FROM note_hashtag_index WHERE owner_id = ? AND workspace_id = ? AND note_id IN (${noteIdsSql})
      AND EXISTS (SELECT 1 FROM notes n WHERE n.id = note_hashtag_index.note_id AND n.owner_id = ? AND n.workspace_id = ?
        AND (n.id, n.version) IN (${versionPairs}))`)
      .bind(ownerId, sourceWorkspaceId, ...noteIds, ownerId, sourceWorkspaceId, ...versionValues),
    env.DB.prepare(`DELETE FROM note_tag_tokens WHERE owner_id = ? AND workspace_id = ? AND note_id IN (${noteIdsSql})
      AND EXISTS (SELECT 1 FROM notes n WHERE n.id = note_tag_tokens.note_id AND n.owner_id = ? AND n.workspace_id = ?
        AND (n.id, n.version) IN (${versionPairs}))`)
      .bind(ownerId, sourceWorkspaceId, ...noteIds, ownerId, sourceWorkspaceId, ...versionValues),
    env.DB.prepare(`DELETE FROM note_tag_index WHERE owner_id = ? AND workspace_id = ? AND note_id IN (${noteIdsSql})
      AND EXISTS (SELECT 1 FROM notes n WHERE n.id = note_tag_index.note_id AND n.owner_id = ? AND n.workspace_id = ?
        AND (n.id, n.version) IN (${versionPairs}))`)
      .bind(ownerId, sourceWorkspaceId, ...noteIds, ownerId, sourceWorkspaceId, ...versionValues),
    env.DB.prepare(`UPDATE notes SET workspace_id = ?, version = version + 1,
    embedding_status = 'pending', updated_at = datetime('now')
    WHERE owner_id = ? AND workspace_id = ? AND id IN (${noteIdsSql}) AND (id, version) IN (${versionPairs})
      AND EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND owner_id = ?) AND ${targetConflict}`)
    .bind(targetWorkspaceId, ownerId, sourceWorkspaceId, ...noteIds, ...versionValues,
      targetWorkspaceId, ownerId, ...targetConflictValues)
  ];

  const anchorGroups = groups.filter((group): group is WorkspaceNoteMoveGroup & { conversationId: string } => Boolean(group.conversationId));
  const anchorIds = anchorGroups.map((group) => group.conversationId);
  const anchorPairsSql = anchorGroups.map(() => "(id = ? AND note_id = ?)").join(" OR ");
  const anchorPairsValues = anchorGroups.flatMap((group) => [group.conversationId, group.noteId]);
  const now = Date.now();
  if (anchorGroups.length) {
    const pendingIds = placeholders(anchorIds.length);
    const pendingValues = [
      ownerId, ...anchorIds, now,
      ownerId, ...anchorIds, now,
      ownerId, ...anchorIds, now,
      ownerId, ...anchorIds, now,
      ownerId, ...anchorIds,
      ownerId, ...anchorIds, now
    ];
    statements.push(env.DB.prepare(`UPDATE conversations SET workspace_id = ?, updated_at = datetime('now')
      WHERE owner_id = ? AND workspace_id = ? AND (${anchorPairsSql})
        AND (SELECT count(*) FROM conversations WHERE owner_id = ? AND workspace_id = ? AND id IN (${pendingIds}) AND (${anchorPairsSql})) = ?
        AND (SELECT count(*) FROM notes WHERE owner_id = ? AND workspace_id = ? AND (id, version) IN (${expectedNextVersions})) = ?
        AND ${pendingMovePredicate(anchorIds)}`)
      .bind(targetWorkspaceId, ownerId, sourceWorkspaceId, ...anchorPairsValues,
        ownerId, sourceWorkspaceId, ...anchorIds, ...anchorPairsValues, anchorGroups.length,
        ownerId, targetWorkspaceId, ...expectedNextVersionValues, groups.length, ...pendingValues));
  }
  statements.push(env.DB.prepare(`UPDATE note_links SET workspace_id = ? WHERE owner_id = ? AND source_note_id IN (${noteIdsSql})
    AND EXISTS (SELECT 1 FROM notes moved_note WHERE moved_note.id = note_links.source_note_id
      AND moved_note.owner_id = ? AND moved_note.workspace_id = ? AND (moved_note.id, moved_note.version) IN (${expectedNextVersions}))`)
    .bind(targetWorkspaceId, ownerId, ...noteIds, ownerId, targetWorkspaceId, ...expectedNextVersionValues));

  const anchorGuard = anchorGroups.length ? `
      AND (SELECT count(*) FROM conversations WHERE owner_id = ? AND workspace_id = ? AND id IN (${placeholders(anchorIds.length)})
        AND (${anchorPairsSql})) = ?
      AND NOT EXISTS (SELECT 1 FROM conversations WHERE owner_id = ? AND note_id IN (${noteIdsSql}) AND id NOT IN (${placeholders(anchorIds.length)}))
       AND ${pendingMovePredicate(anchorIds)}`
    : `AND NOT EXISTS (SELECT 1 FROM conversations WHERE owner_id = ? AND note_id IN (${noteIdsSql}))`;
  const anchorGuardValues = anchorGroups.length ? [
    ownerId, targetWorkspaceId, ...anchorIds, ...anchorPairsValues, anchorGroups.length,
    ownerId, ...noteIds, ...anchorIds,
    ownerId, ...anchorIds, now,
    ownerId, ...anchorIds, now,
    ownerId, ...anchorIds, now,
    ownerId, ...anchorIds, now,
    ownerId, ...anchorIds,
    ownerId, ...anchorIds, now
  ] : [ownerId, ...noteIds];
  const guardValues = [
    ownerId, targetWorkspaceId, ...groups.flatMap((group) => [group.noteId, group.version + 1]), groups.length,
    ownerId, ...noteIds, targetWorkspaceId,
    ...anchorGuardValues,
    ...movedTargetConflictValues,
    ownerId, ...noteIds
  ];
  statements.push(env.DB.prepare(`UPDATE notes SET workspace_id = CASE WHEN
      (SELECT count(*) FROM notes WHERE owner_id = ? AND workspace_id = ? AND (id, version) IN (${expectedNextVersions})) = ?
      AND NOT EXISTS (SELECT 1 FROM note_links WHERE owner_id = ? AND source_note_id IN (${noteIdsSql}) AND workspace_id != ?)
      ${anchorGuard}
      AND ${movedTargetConflict}
      THEN workspace_id ELSE NULL END
    WHERE owner_id = ? AND id IN (${noteIdsSql})`)
    .bind(...guardValues));

  const results = await env.DB.batch(statements);
  const moved = Number(results.at(-1)?.meta.changes ?? 0) === groups.length;
  if (!moved) return false;
  for (const group of groups) {
    const note = await env.DB.prepare("SELECT id, owner_id, workspace_id, version, title, body FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ?")
      .bind(group.noteId, ownerId, targetWorkspaceId).first<{ id: string; owner_id: string; workspace_id: string; version: number; title: string; body: string }>();
    if (note) await indexTagNote(env.DB, note, note).catch((cause) => console.error("Failed to update moved note tag index", note.id, cause));
    if (note) await indexNoteHashtags(env.DB, note, note).catch((cause) => console.error("Failed to update moved note hashtag index", note.id, cause));
  }
  return true;
}

async function readInput(request: Request): Promise<MoveInput | null> {
  try { return await request.json() as MoveInput; } catch { return null; }
}

function validInput(input: MoveInput | null): input is MoveInput & {
  kind: MoveKind; sourceWorkspaceId: string; targetWorkspaceId: string; itemId: string;
} {
  return Boolean(input && (input.kind === "note" || input.kind === "conversation")
    && typeof input.sourceWorkspaceId === "string" && input.sourceWorkspaceId.length > 0 && input.sourceWorkspaceId.length <= 200
    && typeof input.targetWorkspaceId === "string" && input.targetWorkspaceId.length > 0 && input.targetWorkspaceId.length <= 200
    && typeof input.itemId === "string" && input.itemId.length > 0 && input.itemId.length <= 200);
}

function matchesTarget(note: WorkspaceNote, target: string) {
  const value = target.toLocaleLowerCase();
  return [note.title, note.path, note.path.replace(/\.md$/i, "")].some((candidate) => candidate.toLocaleLowerCase() === value);
}

function sameSnapshot(left: MoveSnapshot, right: MoveSnapshot) {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function loadMoveState(env: Env, ownerId: string, input: ReturnType<typeof normalizedInput>) {
  const ownedWorkspaces = await env.DB.prepare(`SELECT id, name FROM workspaces
    WHERE owner_id = ? AND id IN (?, ?)`)
    .bind(ownerId, input.sourceWorkspaceId, input.targetWorkspaceId).all<{ id: string; name: string }>();
  const workspaceById = new Map(ownedWorkspaces.results.map((workspace) => [workspace.id, workspace]));
  if (!workspaceById.has(input.sourceWorkspaceId) || !workspaceById.has(input.targetWorkspaceId)) return { error: failure("找不到來源或目標工作區。", 404) };

  let note: MoveNote | null = null;
  let conversation: MoveConversation | null = null;
  if (input.kind === "note") {
    note = await env.DB.prepare("SELECT * FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ?")
      .bind(input.itemId, ownerId, input.sourceWorkspaceId).first<MoveNote>();
    if (!note) return { error: failure("找不到來源工作區中的筆記。", 404) };
    conversation = await env.DB.prepare("SELECT * FROM conversations WHERE note_id = ? AND owner_id = ?")
      .bind(note.id, ownerId).first<MoveConversation>();
  } else {
    conversation = await env.DB.prepare("SELECT * FROM conversations WHERE id = ? AND owner_id = ? AND workspace_id = ?")
      .bind(input.itemId, ownerId, input.sourceWorkspaceId).first<MoveConversation>();
    if (!conversation) return { error: failure("找不到來源工作區中的對話。", 404) };
    if (conversation.note_id) {
      note = await env.DB.prepare("SELECT * FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ?")
        .bind(conversation.note_id, ownerId, input.sourceWorkspaceId).first<MoveNote>();
      if (!note) return { error: failure("固定筆記已不存在或不屬於來源工作區，無法移動此對話。", 409) };
    }
  }

  if (conversation && (conversation.workspace_id !== input.sourceWorkspaceId || (note && conversation.note_id !== note.id))) {
    return { error: failure("筆記與固定對話的工作區關聯不一致，未移動任何資料。", 409) };
  }

  const conflictPaths = note ? await findPathConflicts(env, ownerId, input.targetWorkspaceId, note.path) : [];
  const links = note ? await findLinkImpact(env, ownerId, input.sourceWorkspaceId, input.targetWorkspaceId, note) : [];
  const snapshot: MoveSnapshot = { version: note?.version ?? null, conflicts: conflictPaths, links };
  const blocked = conversation ? await findMoveBlockers(env, ownerId, conversation.id) : [];
  return { note, conversation, workspaces: workspaceById, conflictPaths, links, snapshot, blocked };
}

function normalizedInput(input: MoveInput & { kind: MoveKind; sourceWorkspaceId: string; targetWorkspaceId: string; itemId: string }) {
  return { kind: input.kind, sourceWorkspaceId: input.sourceWorkspaceId, targetWorkspaceId: input.targetWorkspaceId, itemId: input.itemId };
}

async function findPathConflicts(env: Env, ownerId: string, workspaceId: string, path: string) {
  const conflict = await env.DB.prepare("SELECT path FROM notes WHERE owner_id = ? AND workspace_id = ? AND path = ? LIMIT 1")
    .bind(ownerId, workspaceId, path).first<{ path: string }>();
  return conflict ? [conflict.path] : [];
}

async function findLinkImpact(env: Env, ownerId: string, sourceWorkspaceId: string, targetWorkspaceId: string, note: MoveNote): Promise<LinkImpact[]> {
  const [sourceNotes, targetNotes, incoming] = await Promise.all([
    env.DB.prepare("SELECT id, path, title FROM notes WHERE owner_id = ? AND workspace_id = ?")
      .bind(ownerId, sourceWorkspaceId).all<WorkspaceNote>(),
    env.DB.prepare("SELECT id, path, title FROM notes WHERE owner_id = ? AND workspace_id = ?")
      .bind(ownerId, targetWorkspaceId).all<WorkspaceNote>(),
    env.DB.prepare(`SELECT DISTINCT links.target_title, source.id, source.path, source.title FROM note_links links
      JOIN notes source ON source.id = links.source_note_id AND source.owner_id = links.owner_id AND source.workspace_id = links.workspace_id
      WHERE links.owner_id = ? AND links.workspace_id = ? AND source.id != ?
        AND lower(links.target_title) IN (?, ?) ORDER BY source.path, lower(links.target_title), links.target_title`)
      .bind(ownerId, sourceWorkspaceId, note.id, note.title.toLocaleLowerCase(), note.path.replace(/\.md$/i, "").toLocaleLowerCase())
      .all<{ target_title: string; id: string; path: string; title: string }>()
  ]);
  const sourceWithoutMovedNote = sourceNotes.results.filter((candidate) => candidate.id !== note.id);
  const impacts: LinkImpact[] = [];
  for (const target_title of extractWikiLinks(note.body)) {
    const wasResolved = sourceNotes.results.some((candidate) => matchesTarget(candidate, target_title));
    const willResolve = targetNotes.results.some((candidate) => matchesTarget(candidate, target_title));
    if (wasResolved && !willResolve) impacts.push({ direction: "outgoing", target: target_title });
  }
  for (const link of incoming.results) {
    const wasResolvedToMovedNote = matchesTarget(note, link.target_title);
    const willResolve = sourceWithoutMovedNote.some((candidate) => matchesTarget(candidate, link.target_title));
    if (wasResolvedToMovedNote && !willResolve) impacts.push({ direction: "incoming", target: link.target_title,
      noteId: link.id, path: link.path, title: link.title });
  }
  return impacts.sort((a, b) => `${a.direction}:${a.direction === "incoming" ? a.path : ""}:${a.target}`
    .localeCompare(`${b.direction}:${b.direction === "incoming" ? b.path : ""}:${b.target}`));
}

export async function findMoveBlockers(env: Env, ownerId: string, conversationId: string) {
  const now = Date.now();
  const [claim, contextConsent, consent, action, run, handoff] = await Promise.all([
    env.DB.prepare(`SELECT attempt_id FROM chat_request_claims WHERE owner_id = ? AND conversation_id = ?
      AND state = 'processing' AND lease_until > ? LIMIT 1`).bind(ownerId, conversationId, now).first(),
    env.DB.prepare(`SELECT token FROM context_consents WHERE owner_id = ? AND conversation_id = ?
      AND used_at IS NULL AND expires_at > ? LIMIT 1`)
      .bind(ownerId, conversationId, now).first(),
    env.DB.prepare(`SELECT token FROM agent_tool_approvals WHERE owner_id = ? AND conversation_id = ?
      AND status = 'pending' AND expires_at > ? LIMIT 1`).bind(ownerId, conversationId, now).first(),
    env.DB.prepare(`SELECT token FROM agent_action_approvals WHERE owner_id = ? AND conversation_id = ?
      AND status IN ('pending', 'approved') AND expires_at > ? LIMIT 1`).bind(ownerId, conversationId, now).first(),
    env.DB.prepare(`SELECT request_id FROM agent_tool_runs WHERE owner_id = ? AND conversation_id = ?
      AND state IN ('processing', 'waiting') AND updated_at > datetime('now', '-5 minutes') LIMIT 1`).bind(ownerId, conversationId).first(),
    env.DB.prepare(`SELECT id FROM agent_file_handoffs WHERE owner_id = ? AND conversation_id = ?
      AND status = 'bound' AND expires_at > ? LIMIT 1`).bind(ownerId, conversationId, now).first()
  ]);
  return [
    claim && "對話仍有進行中的 AI 請求。",
    contextConsent && "對話仍有待處理的筆記範圍授權。",
    consent && "對話仍有待處理的 Agent 工具同意。",
    action && "對話仍有待處理的 Agent 操作核准。",
    run && "Agent 尚有未完成的操作。",
    handoff && "對話仍有有效的檔案交接。"
  ].filter((reason): reason is string => Boolean(reason));
}

export async function handleManualWorkspaceMove(request: Request, env: Env, context: AppContext, ownerId: string, execute: boolean) {
  const input = await readInput(request);
  if (!validInput(input)) return failure("移動項目或工作區資料格式無效。");
  if (input.sourceWorkspaceId === input.targetWorkspaceId) return failure("來源與目標必須是不同工作區。", 400);
  const normalized = normalizedInput(input);
  const state = await loadMoveState(env, ownerId, normalized);
  if ("error" in state) return state.error ?? failure("找不到來源或目標工作區。", 404);

  if (!execute) {
    return json({
      kind: normalized.kind,
      sourceWorkspace: state.workspaces.get(normalized.sourceWorkspaceId),
      targetWorkspace: state.workspaces.get(normalized.targetWorkspaceId),
      note: state.note,
      conversation: state.conversation,
      snapshot: state.snapshot,
      blocked: state.blocked
    });
  }

  if (!input.snapshot || typeof input.snapshot !== "object" || Array.isArray(input.snapshot)) return failure("移動確認資料無效，請重新預覽。", 409);
  const expectedSnapshot = input.snapshot as MoveSnapshot;
  if (state.note && input.expectedVersion !== state.note.version) return failure("筆記版本已變更，請重新預覽並確認。", 409);
  if (!sameSnapshot(expectedSnapshot, state.snapshot)) return failure("移動影響或路徑衝突已變更，請重新預覽並確認。", 409);
  if (state.conflictPaths.length) return failure(`目標工作區已有相同路徑：${state.conflictPaths[0]}。整筆移動已取消。`, 409);
  if (state.blocked.length) return failure(state.blocked.join(" "), 409);

  const pendingConditions = () => `
    NOT EXISTS (SELECT 1 FROM chat_request_claims WHERE owner_id = ? AND conversation_id = ? AND state = 'processing' AND lease_until > ?)
    AND NOT EXISTS (SELECT 1 FROM context_consents WHERE owner_id = ? AND conversation_id = ? AND used_at IS NULL AND expires_at > ?)
    AND NOT EXISTS (SELECT 1 FROM agent_tool_approvals WHERE owner_id = ? AND conversation_id = ? AND status = 'pending' AND expires_at > ?)
    AND NOT EXISTS (SELECT 1 FROM agent_action_approvals WHERE owner_id = ? AND conversation_id = ? AND status IN ('pending', 'approved') AND expires_at > ?)
    AND NOT EXISTS (SELECT 1 FROM agent_tool_runs WHERE owner_id = ? AND conversation_id = ? AND state IN ('processing', 'waiting') AND updated_at > datetime('now', '-5 minutes'))
    AND NOT EXISTS (SELECT 1 FROM agent_file_handoffs WHERE owner_id = ? AND conversation_id = ? AND status = 'bound' AND expires_at > ?)`;
  const bindPending = (conversationId: string, now: number) => [
    ownerId, conversationId, now, ownerId, conversationId, now, ownerId, conversationId, now, ownerId, conversationId, now,
    ownerId, conversationId, ownerId, conversationId, now
  ];
  const now = Date.now();
  if (state.note) {
    try {
      const moved = await moveManualWorkspaceNoteGroups(env, ownerId, normalized.sourceWorkspaceId, normalized.targetWorkspaceId, [{
        noteId: state.note.id, version: state.note.version, conversationId: state.conversation?.id ?? null
      }]);
      if (!moved) return failure("項目在移動期間已變更，請重新預覽。", 409);
    } catch {
      return failure("項目在移動期間已變更或無法完整更新；未完成任何移動，請重新預覽。", 409);
    }
  } else if (state.conversation) {
    const statements: D1PreparedStatement[] = [];
    statements.push(env.DB.prepare(`UPDATE conversations SET workspace_id = ?, updated_at = datetime('now')
      WHERE id = ? AND owner_id = ? AND workspace_id = ? AND note_id IS NULL
        AND ${pendingConditions()}`)
      .bind(normalized.targetWorkspaceId, state.conversation.id, ownerId, normalized.sourceWorkspaceId,
        ...bindPending(state.conversation.id, now)));
    statements.push(env.DB.prepare(`UPDATE conversations SET workspace_id = CASE WHEN workspace_id = ?
        AND ${pendingConditions()} THEN workspace_id ELSE NULL END WHERE id = ? AND owner_id = ?`)
      .bind(normalized.targetWorkspaceId, ...bindPending(state.conversation.id, now), state.conversation.id, ownerId));
    try {
      const results = await env.DB.batch(statements);
      if (!results.length || !results[results.length - 1]?.meta.changes) return failure("項目在移動期間已變更，請重新預覽。", 409);
    } catch {
      return failure("項目在移動期間已變更或無法完整更新；未完成任何移動，請重新預覽。", 409);
    }
  }

  if (state.note) {
    const movedNote = await env.DB.prepare("SELECT * FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ?")
      .bind(state.note.id, ownerId, normalized.targetWorkspaceId).first<MoveNote>().catch(() => null)
      ?? { ...state.note, workspace_id: normalized.targetWorkspaceId, version: state.note.version + 1,
        embedding_status: "pending", updated_at: new Date().toISOString() };
    context.waitUntil(refreshEmbedding(env, movedNote));
    return json({ note: movedNote, conversation: state.conversation ? { ...state.conversation, workspace_id: normalized.targetWorkspaceId } : null });
  }
  return json({ conversation: state.conversation ? { ...state.conversation, workspace_id: normalized.targetWorkspaceId } : null });
}

async function refreshEmbedding(env: Env, note: MoveNote) {
  const ids = Array.from({ length: MAX_CHUNKS_PER_NOTE }, (_, index) => `${note.id}-${index}`);
  try {
    await env.NOTE_INDEX.deleteByIds(ids);
    const chunks = splitIntoChunks(`${note.title}\n${note.path}\n\n${note.body}`).slice(0, MAX_CHUNKS_PER_NOTE);
    if (chunks.length) {
      const result = await env.AI.run(EMBEDDING_MODEL, { text: chunks }) as { data?: number[][] };
      if (!result.data || result.data.length !== chunks.length) throw new Error("Embedding response is incomplete");
      await env.NOTE_INDEX.upsert(result.data.map((values, index) => ({
        id: `${note.id}-${index}`, values,
        metadata: { owner_id: note.owner_id, workspace_id: note.workspace_id, note_id: note.id, note_version: note.version,
          path: note.path, title: note.title, chunk_index: index, text: chunks[index]?.slice(0, 1200) ?? "" }
      })));
    }
    await env.DB.prepare("UPDATE notes SET embedding_status = 'ready' WHERE id = ? AND owner_id = ? AND workspace_id = ? AND version = ?")
      .bind(note.id, note.owner_id, note.workspace_id, note.version).run();
  } catch (cause) {
    console.error("Failed to refresh moved note embedding", note.id, note.version, cause);
    try {
      await env.DB.prepare("UPDATE notes SET embedding_status = 'failed' WHERE id = ? AND owner_id = ? AND workspace_id = ? AND version = ?")
        .bind(note.id, note.owner_id, note.workspace_id, note.version).run();
    } catch (statusError) {
      console.error("Failed to record moved note embedding failure", note.id, note.version, statusError);
    }
  }
}
