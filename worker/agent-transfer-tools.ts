import { extractWikiLinks } from "./domain";
import { findMoveBlockers, moveManualWorkspaceNoteGroups } from "./manual-workspace-moves";
import { indexTagNote } from "./tag-index";
import { indexNoteHashtags } from "./note-hashtag-index";
import type { Env } from "./types";

export type AgentTransferConversation = { id: string; title: string };
export type AgentTransferNote = {
  id: string; path: string; title: string; version: number; body: string;
  conversation: AgentTransferConversation | null;
};
export type AgentTransferLinkImpact = {
  notePath: string;
  direction: "outgoing" | "incoming";
  target: string;
  sourcePath?: string;
  sourceTitle?: string;
};
export type AgentTransferPlan = {
  source: { id: string; name: string };
  target: { id: string; name: string };
  mode: "move" | "copy";
  notes: AgentTransferNote[];
  conflicts: string[];
  conflictPaths: string[];
  linkImpacts: AgentTransferLinkImpact[];
  linkImpactCount: number;
  linkImpactsTruncated: boolean;
  blocked: string[];
};

export function buildAgentTransferConfirmation(plan: AgentTransferPlan) {
  const notes = plan.notes.map((note) => `${JSON.stringify(note.path)} V${note.version}${note.conversation
    ? ` ＋錨定對話 ${JSON.stringify(note.conversation.title)}` : ""}`).join("、");
  const impacts = plan.linkImpacts.map((link) => `${JSON.stringify(link.notePath)} ${link.direction === "incoming" ? "受入向連結影響" : "出向連結影響"} ${JSON.stringify(link.target)}${link.sourcePath ? `（來源 ${JSON.stringify(link.sourcePath)}）` : ""}`).join("；");
  return {
    target: `來源 ${JSON.stringify(plan.source.name)} → 目標 ${JSON.stringify(plan.target.name)}；${plan.mode === "move" ? "移動" : "複製筆記"}：${notes}；路徑衝突（略過）：${plan.conflicts.map((conflict) => JSON.stringify(conflict)).join("、") || "無"}；可能失效的 Wiki 連結 (${plan.linkImpactCount})：${impacts || "無"}${plan.linkImpactsTruncated ? "；其餘影響未列出" : ""}`,
    impact: plan.mode === "move"
      ? "錨定筆記與其對話會成組移動；已確認的連結影響不會自動改寫。目標路徑衝突項目略過；技術或版本錯誤時本批移動交易整體回復。"
      : "只建立筆記正文副本，不複製對話或更動來源錨定；已確認的連結影響不會自動改寫。目標路徑衝突項目略過；複製交易失敗時回復本批新增。"
  };
}

type TransferWorkspace = { id: string; name: string };
type TransferNote = { id: string; path: string; title: string; version: number; body: string };
type TransferNoteMetadata = { id: string; path: string; title: string };
type TransferConversationRow = { id: string; workspace_id: string; note_id: string; title: string };
type TransferTargetMetadata = TransferNoteMetadata & { version: number };

const withoutExtension = (value: string) => value.replace(/\.md$/i, "").toLocaleLowerCase();
const matchesTarget = (note: TransferNoteMetadata, target: string) =>
  [note.title, note.path, note.path.replace(/\.md$/i, "")].some((value) => value.toLocaleLowerCase() === target.toLocaleLowerCase());

export async function prepareAgentTransfer(env: Env, ownerId: string, args: Record<string, unknown>): Promise<AgentTransferPlan | null> {
  const sourceWorkspaceId = typeof args.sourceWorkspaceId === "string" ? args.sourceWorkspaceId : "";
  const targetWorkspaceId = typeof args.targetWorkspaceId === "string" ? args.targetWorkspaceId : "";
  const noteIds = Array.isArray(args.noteIds) ? args.noteIds as string[] : [];
  const notePaths = Array.isArray(args.notePaths) ? args.notePaths as string[] : [];
  const expectedVersions = Array.isArray(args.expectedVersions) ? args.expectedVersions as number[] : [];
  const expectedConflicts = Array.isArray(args.expectedConflicts) ? args.expectedConflicts as string[] : [];
  const mode = args.mode === "move" ? "move" : args.mode === "copy" ? "copy" : null;
  if (!sourceWorkspaceId || !targetWorkspaceId || sourceWorkspaceId === targetWorkspaceId || !mode
    || !noteIds.length || noteIds.length > 20 || notePaths.length !== noteIds.length || expectedVersions.length !== noteIds.length
    || new Set(noteIds).size !== noteIds.length) return null;

  const workspaces = await env.DB.prepare(`SELECT id, name FROM workspaces WHERE owner_id = ? AND id IN (?, ?)`)
    .bind(ownerId, sourceWorkspaceId, targetWorkspaceId).all<TransferWorkspace>();
  const source = workspaces.results.find((item) => item.id === sourceWorkspaceId);
  const target = workspaces.results.find((item) => item.id === targetWorkspaceId);
  if (!source || !target) return null;

  const placeholders = noteIds.map(() => "?").join(",");
  const notes = await env.DB.prepare(`SELECT id, path, title, version, body FROM notes WHERE owner_id = ? AND workspace_id = ? AND id IN (${placeholders})`)
    .bind(ownerId, sourceWorkspaceId, ...noteIds).all<TransferNote>();
  const notesById = new Map(notes.results.map((note) => [note.id, note]));
  const selected = noteIds.map((id) => notesById.get(id));
  if (selected.some((note, index) => !note || note.path !== notePaths[index] || note.version !== expectedVersions[index])) return null;
  const ownedNotes = selected as TransferNote[];
  const targetNotes = await env.DB.prepare("SELECT id, path, title, version FROM notes WHERE owner_id = ? AND workspace_id = ?")
    .bind(ownerId, targetWorkspaceId).all<TransferTargetMetadata>();
  const targetByPath = new Map(targetNotes.results.map((note) => [note.path, note]));
  const conflictPaths = ownedNotes.filter((note) => targetByPath.has(note.path)).map((note) => note.path);
  const conflicts = conflictPaths.map((path) => `${path}@${targetByPath.get(path)!.version}`);
  if (conflicts.length !== expectedConflicts.length || conflicts.some((value, index) => value !== expectedConflicts[index])) return null;

  const conflictPathSet = new Set(conflictPaths);
  const movable = ownedNotes.filter((note) => !conflictPathSet.has(note.path));
  const anchors = movable.length ? await env.DB.prepare(`SELECT id, workspace_id, note_id, title FROM conversations
    WHERE owner_id = ? AND note_id IN (${movable.map(() => "?").join(",")})`)
    .bind(ownerId, ...movable.map((note) => note.id)).all<TransferConversationRow>() : { results: [] as TransferConversationRow[] };
  const blocked: string[] = [];
  const conversationByNoteId = new Map<string, TransferConversationRow>();
  for (const note of movable) {
    const related = anchors.results.filter((conversation) => conversation.note_id === note.id);
    if (mode === "move" && (related.length > 1 || related.some((conversation) => conversation.workspace_id !== sourceWorkspaceId))) {
      blocked.push(`${note.path}：錨定對話關聯不一致。`);
      continue;
    }
    const conversation = related.length === 1 && related[0]!.workspace_id === sourceWorkspaceId ? related[0] : undefined;
    if (conversation) {
      conversationByNoteId.set(note.id, conversation);
      if (mode === "move") {
        const reasons = await findMoveBlockers(env, ownerId, conversation.id);
        blocked.push(...reasons.map((reason) => `${note.path}：${reason}`));
      }
    }
  }

  const sourceNotes = await env.DB.prepare("SELECT id, path, title FROM notes WHERE owner_id = ? AND workspace_id = ?")
    .bind(ownerId, sourceWorkspaceId).all<TransferNoteMetadata>();
  const sourceRemaining = sourceNotes.results.filter((note) => !movable.some((selectedNote) => selectedNote.id === note.id));
  const targetReferences = new Set<string>();
  for (const note of [...targetNotes.results, ...movable]) {
    targetReferences.add(note.title.toLocaleLowerCase());
    targetReferences.add(withoutExtension(note.path));
  }
  const linkImpacts: AgentTransferLinkImpact[] = [];
  for (const note of movable) {
    for (const targetName of extractWikiLinks(note.body)) {
      const wasResolved = sourceNotes.results.some((candidate) => matchesTarget(candidate, targetName));
      if (wasResolved && !targetReferences.has(withoutExtension(targetName))) {
        linkImpacts.push({ notePath: note.path, direction: "outgoing", target: targetName });
      }
    }
  }
  if (mode === "move" && movable.length) {
    const aliases = [...new Set(movable.flatMap((note) => [note.title.toLocaleLowerCase(), withoutExtension(note.path)]))];
    const incoming = aliases.length ? await env.DB.prepare(`SELECT DISTINCT links.target_title, source.id, source.path, source.title
      FROM note_links links JOIN notes source ON source.id = links.source_note_id
        AND source.owner_id = links.owner_id AND source.workspace_id = links.workspace_id
      WHERE links.owner_id = ? AND links.workspace_id = ? AND source.id NOT IN (${movable.map(() => "?").join(",")})
        AND lower(links.target_title) IN (${aliases.map(() => "?").join(",")})`)
      .bind(ownerId, sourceWorkspaceId, ...movable.map((note) => note.id), ...aliases)
      .all<{ target_title: string; id: string; path: string; title: string }>() : { results: [] };
    for (const link of incoming.results) {
      const moved = movable.find((note) => matchesTarget(note, link.target_title));
      if (moved && !sourceRemaining.some((note) => matchesTarget(note, link.target_title))) {
        linkImpacts.push({ notePath: moved.path, direction: "incoming", target: link.target_title, sourcePath: link.path, sourceTitle: link.title });
      }
    }
  }
  const uniqueImpacts = [...new Map(linkImpacts.map((impact) => [
    `${impact.notePath}:${impact.direction}:${impact.target}:${impact.sourcePath ?? ""}`, impact
  ])).values()].sort((left, right) => `${left.notePath}:${left.direction}:${left.sourcePath ?? ""}:${left.target}`
    .localeCompare(`${right.notePath}:${right.direction}:${right.sourcePath ?? ""}:${right.target}`));
  if (uniqueImpacts.length > 20) blocked.push("連結影響超過單次確認上限 20 項，請縮小清單並先用 UI 檢視影響。");
  const plannedNotes = ownedNotes.map((note) => {
    const conversation = conversationByNoteId.get(note.id);
    return { ...note, conversation: conversation ? { id: conversation.id, title: conversation.title } : null };
  });
  return { source, target, mode, notes: plannedNotes, conflicts, conflictPaths, linkImpacts: uniqueImpacts.slice(0, 20),
    linkImpactCount: uniqueImpacts.length, linkImpactsTruncated: uniqueImpacts.length > 20, blocked };
}

export type AgentTransferExecution = {
  ok: boolean;
  stateChanged: boolean;
  moved: Array<TransferNote & { owner_id: string; workspace_id: string; conversation: AgentTransferConversation | null }>;
  copied: Array<TransferNote & { workspace_id: string; owner_id: string }>;
  skippedConflicts: string[];
  failedPaths: string[];
  error?: string;
};

export async function executeAgentTransfer(env: Env, ownerId: string, plan: AgentTransferPlan): Promise<AgentTransferExecution> {
  const conflictPaths = new Set(plan.conflictPaths);
  const skippedConflicts = [...conflictPaths];
  const eligible = plan.notes.filter((note) => !conflictPaths.has(note.path));
  const emptyResult = { moved: [], copied: [], skippedConflicts, failedPaths: [] };
  if (plan.blocked.length) return { ok: false, stateChanged: false, ...emptyResult, error: plan.blocked.join(" ") };
  if (!eligible.length) return { ok: true, stateChanged: false, ...emptyResult };

  if (plan.mode === "move") {
    try {
      const moved = await moveManualWorkspaceNoteGroups(env, ownerId, plan.source.id, plan.target.id, eligible.map((note) => ({
        noteId: note.id, version: note.version, conversationId: note.conversation?.id ?? null
      })));
      if (!moved) return { ok: false, stateChanged: false, ...emptyResult, failedPaths: eligible.map((note) => note.path),
        error: "移轉交易未通過版本、權限、連結索引或錨定狀態檢查；本批未移動任何項目，請重新預覽。" };
      return { ok: true, stateChanged: true, ...emptyResult,
        moved: eligible.map((note) => ({ ...note, owner_id: ownerId, workspace_id: plan.target.id, version: note.version + 1 })) };
    } catch {
      return { ok: false, stateChanged: false, ...emptyResult, failedPaths: eligible.map((note) => note.path),
        error: "移轉交易失敗；本批未移動任何項目，請重新預覽。" };
    }
  }

  const copyIds = eligible.map(() => crypto.randomUUID());
  const statements: D1PreparedStatement[] = [];
  for (const [index, note] of eligible.entries()) {
    const copyId = copyIds[index]!;
    statements.push(env.DB.prepare(`INSERT INTO notes (id, workspace_id, owner_id, path, title, body)
      SELECT ?, ?, source.owner_id, source.path, source.title, source.body FROM notes source
      WHERE source.id = ? AND source.owner_id = ? AND source.workspace_id = ? AND source.version = ?
        AND EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND owner_id = ?)
        AND NOT EXISTS (SELECT 1 FROM notes target WHERE target.owner_id = ? AND target.workspace_id = ? AND target.path = source.path)`)
      .bind(copyId, plan.target.id, note.id, ownerId, plan.source.id, note.version,
        plan.target.id, ownerId, ownerId, plan.target.id));
    statements.push(env.DB.prepare(`INSERT INTO note_links (owner_id, workspace_id, source_note_id, target_title)
      SELECT owner_id, ?, ?, target_title FROM note_links WHERE owner_id = ? AND source_note_id = ? AND workspace_id = ?
        AND EXISTS (SELECT 1 FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ?)`)
      .bind(plan.target.id, copyId, ownerId, note.id, plan.source.id, copyId, ownerId, plan.target.id));
    statements.push(env.DB.prepare(`INSERT INTO tags (owner_id, note_id, tag)
      SELECT owner_id, ?, tag FROM tags WHERE owner_id = ? AND note_id = ?
        AND EXISTS (SELECT 1 FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ?)`)
      .bind(copyId, ownerId, note.id, copyId, ownerId, plan.target.id));
  }

  let results: Array<{ meta: { changes: number } }>;
  try { results = await env.DB.batch(statements); }
  catch {
    return { ok: false, stateChanged: false, ...emptyResult, failedPaths: eligible.map((note) => note.path),
      error: "複製交易失敗；本批未建立任何副本。" };
  }
  const inserted = eligible.map((_, index) => Number(results[index * 3]?.meta.changes ?? 0) === 1);
  if (!inserted.every(Boolean)) {
    try {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM note_links WHERE owner_id = ? AND source_note_id IN (${copyIds.map(() => "?").join(",")})`)
          .bind(ownerId, ...copyIds),
        env.DB.prepare(`DELETE FROM tags WHERE owner_id = ? AND note_id IN (${copyIds.map(() => "?").join(",")})`)
          .bind(ownerId, ...copyIds),
        env.DB.prepare(`DELETE FROM notes WHERE owner_id = ? AND id IN (${copyIds.map(() => "?").join(",")})`)
          .bind(ownerId, ...copyIds)
      ]);
      return { ok: false, stateChanged: false, ...emptyResult, failedPaths: eligible.map((note) => note.path),
        error: "來源版本或目標路徑在確認後已變更；已回復本批副本，請重新預覽。" };
    } catch {
      let remaining: Array<{ id: string }>;
      try {
        remaining = (await env.DB.prepare(`SELECT id FROM notes WHERE owner_id = ? AND id IN (${copyIds.map(() => "?").join(",")})`)
          .bind(ownerId, ...copyIds).all<{ id: string }>()).results;
      } catch {
        return { ok: false, stateChanged: true, ...emptyResult, failedPaths: eligible.map((note) => note.path),
          error: "複製後回復失敗且無法核對目標狀態；可能有部分副本，請先查看目標工作區再重試。" };
      }
      const remainingIds = new Set(remaining.map((note) => note.id));
      const copied = eligible.flatMap((note, index) => remainingIds.has(copyIds[index]!)
        ? [{ ...note, id: copyIds[index]!, owner_id: ownerId, workspace_id: plan.target.id, version: 1 }]
        : []);
      if (!copied.length) return { ok: false, stateChanged: false, ...emptyResult, failedPaths: eligible.map((note) => note.path),
        error: "來源版本或目標路徑在確認後已變更；回復檢查確認未留下副本，請重新預覽。" };
      for (const note of copied) {
        await indexTagNote(env.DB, note, note).catch((cause) => console.error("Failed to index transferred note tags", note.id, cause));
        await indexNoteHashtags(env.DB, note, note).catch((cause) => console.error("Failed to index transferred note hashtags", note.id, cause));
      }
      return { ok: false, stateChanged: copied.length > 0, moved: [], copied, skippedConflicts,
        failedPaths: eligible.filter((_, index) => !remainingIds.has(copyIds[index]!)).map((note) => note.path),
        error: "複製只完成部分回復；請核對目標副本後再重試。" };
    }
  }
  const copied = eligible.map((note, index) => ({ ...note, id: copyIds[index]!, owner_id: ownerId, workspace_id: plan.target.id, version: 1 }));
  for (const note of copied) {
    await indexTagNote(env.DB, note, note).catch((cause) => console.error("Failed to index transferred note tags", note.id, cause));
    await indexNoteHashtags(env.DB, note, note).catch((cause) => console.error("Failed to index transferred note hashtags", note.id, cause));
  }
  return {
    ok: true, stateChanged: true, moved: [], skippedConflicts,
    failedPaths: [],
    copied
  };
}
