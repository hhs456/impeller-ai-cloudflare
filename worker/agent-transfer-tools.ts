import { extractWikiLinks } from "./domain";
import type { Env } from "./types";

export type AgentTransferPlan = {
  source: { id: string; name: string };
  target: { id: string; name: string };
  mode: "move" | "copy";
  notes: Array<{ id: string; path: string; title: string; version: number; body: string }>;
  conflicts: string[];
};

type TransferWorkspace = { id: string; name: string };
type TransferNote = { id: string; path: string; title: string; version: number; body: string };
type TransferNoteMetadata = { id: string; path: string; title: string };
type TransferTargetMetadata = TransferNoteMetadata & { version: number };
const withoutExtension = (value: string) => value.replace(/\.md$/i, "").toLocaleLowerCase();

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
  const orderedNotes = noteIds.map((id) => notesById.get(id));
  if (orderedNotes.some((note, index) => !note || note.path !== notePaths[index] || note.version !== expectedVersions[index])) return null;
  const selected = orderedNotes as TransferNote[];
  const targetNotes = await env.DB.prepare("SELECT id, path, title, version FROM notes WHERE owner_id = ? AND workspace_id = ?")
    .bind(ownerId, targetWorkspaceId).all<TransferTargetMetadata>();
  const targetByPath = new Map(targetNotes.results.map((note) => [note.path, note]));
  const conflicts = selected.filter((note) => targetByPath.has(note.path))
    .map((note) => `${note.path}@${targetByPath.get(note.path)!.version}`);
  if (conflicts.length !== expectedConflicts.length || conflicts.some((value, index) => value !== expectedConflicts[index])) return null;

  const sourceMetadata = await env.DB.prepare("SELECT id, path, title FROM notes WHERE owner_id = ? AND workspace_id = ?")
    .bind(ownerId, sourceWorkspaceId).all<TransferNoteMetadata>();
  const sourceReferences = new Map<string, TransferNoteMetadata>();
  for (const note of sourceMetadata.results) {
    sourceReferences.set(note.title.toLocaleLowerCase(), note);
    sourceReferences.set(withoutExtension(note.path), note);
  }
  const targetReferences = new Set<string>();
  for (const note of targetNotes.results) {
    targetReferences.add(note.title.toLocaleLowerCase());
    targetReferences.add(withoutExtension(note.path));
  }
  const selectedIds = new Set(noteIds);
  for (const note of selected) {
    for (const targetName of extractWikiLinks(note.body).map(withoutExtension)) {
      const linked = sourceReferences.get(targetName);
      if (linked && !selectedIds.has(linked.id) && !targetReferences.has(targetName)) return null;
    }
  }

  if (mode === "move") {
    const anchored = await env.DB.prepare(`SELECT id FROM conversations WHERE owner_id = ? AND note_id IN (${placeholders}) LIMIT 1`)
      .bind(ownerId, ...noteIds).first();
    if (anchored) return null;
    const inbound = await env.DB.prepare(`SELECT DISTINCT source.path FROM note_links links JOIN notes source
      ON source.id = links.source_note_id AND source.owner_id = links.owner_id AND source.workspace_id = links.workspace_id
      WHERE links.owner_id = ? AND links.workspace_id = ? AND lower(links.target_title) IN (${[...new Set(selected.flatMap((note) => [note.title.toLocaleLowerCase(), withoutExtension(note.path)]))].map(() => "?").join(",")})
        AND source.id NOT IN (${placeholders}) LIMIT 1`)
      .bind(ownerId, sourceWorkspaceId,
        ...[...new Set(selected.flatMap((note) => [note.title.toLocaleLowerCase(), withoutExtension(note.path)]))], ...noteIds).first();
    if (inbound) return null;
  }

  return { source, target, mode, notes: selected, conflicts };
}
