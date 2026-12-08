import { normalizeNotePath } from "./domain";
import type { Env } from "./types";

export type AgentFileHandoff = {
  id: string;
  owner_id: string;
  workspace_id: string;
  conversation_id: string | null;
  request_id: string | null;
  file_name: string;
  file_hash: string;
  payload_json: string;
  summary_json: string;
  status: "pending" | "bound" | "consumed" | "expired";
  expires_at: number;
};

export type AgentImportEntry = { path: string; content: string };
export type AgentImportFilePreview = { path: string; conflict: boolean; existingNoteId?: string; existingVersion?: number };
export type AgentImportPreview = { handoff: AgentFileHandoff; entries: AgentImportEntry[]; files: AgentImportFilePreview[]; expectedConflicts: string[] };

export async function loadAgentImportPreview(
  env: Env,
  ownerId: string,
  conversationId: string,
  requestId: string,
  args: Record<string, unknown>,
  now = Date.now()
): Promise<AgentImportPreview | null> {
  const handoffId = typeof args.handoffId === "string" ? args.handoffId : "";
  const workspaceId = typeof args.workspaceId === "string" ? args.workspaceId : "";
  const fileHash = typeof args.fileHash === "string" ? args.fileHash : "";
  const fileName = typeof args.fileName === "string" ? args.fileName : "";
  if (!handoffId || !workspaceId || !/^[a-f0-9]{64}$/u.test(fileHash) || !fileName) return null;
  const handoff = await env.DB.prepare(`SELECT * FROM agent_file_handoffs WHERE id = ? AND owner_id = ? AND workspace_id = ?
    AND conversation_id = ? AND request_id = ? AND status = 'bound' AND expires_at > ?`)
    .bind(handoffId, ownerId, workspaceId, conversationId, requestId, now).first<AgentFileHandoff>();
  if (!handoff || handoff.file_hash !== fileHash || handoff.file_name !== fileName) return null;
  let entries: AgentImportEntry[];
  try { entries = JSON.parse(handoff.payload_json) as AgentImportEntry[]; } catch { return null; }
  if (!Array.isArray(entries) || entries.length > 100 || new TextEncoder().encode(JSON.stringify(entries)).byteLength > 900000) return null;
  const seen = new Set<string>();
  for (const item of entries) {
    const path = typeof item.path === "string" ? normalizeNotePath(item.path) : null;
    if (!path || path.length > 220 || path !== item.path || seen.has(path) || typeof item.content !== "string" || item.content.length > 2_000_000) return null;
    seen.add(path);
  }
  const existing = await env.DB.prepare("SELECT id, path, version FROM notes WHERE owner_id = ? AND workspace_id = ?")
    .bind(ownerId, workspaceId).all<{ id: string; path: string; version: number }>();
  const existingByPath = new Map(existing.results.map((note) => [note.path, note]));
  const files = entries.map(({ path }) => {
    const note = existingByPath.get(path);
    return { path, conflict: Boolean(note), ...(note ? { existingNoteId: note.id, existingVersion: note.version } : {}) };
  });
  if (files.filter((file) => file.conflict).length > 20) return null;
  return { handoff, entries, files,
    expectedConflicts: files.filter((file) => file.conflict).map((file) => `${file.path}@${file.existingVersion ?? 0}`) };
}

export function sameOrderedStrings(left: unknown, right: string[]) {
  return Array.isArray(left) && left.length === right.length && left.every((value, index) => value === right[index]);
}

export function classifyImportArchivePath(originalName: string): { kind: "markdown"; path: string } | { kind: "unsupported" } | { kind: "unsafe" } {
  const archivePath = originalName.replaceAll("\\", "/");
  const segments = archivePath.split("/");
  if (archivePath.startsWith("/") || archivePath.includes(":") || archivePath.includes("\0")
    || segments.some((part) => !part || part === "." || part === "..") || segments.length > 12) return { kind: "unsafe" };
  if (!archivePath.toLowerCase().endsWith(".md")) return { kind: "unsupported" };
  const path = normalizeNotePath(archivePath);
  return path ? { kind: "markdown", path } : { kind: "unsafe" };
}
