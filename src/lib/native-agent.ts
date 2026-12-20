import { invoke } from "@tauri-apps/api/core";
import JSZip from "jszip";
import {
  buildAgentActionConfirmation,
  isAgentWriteTool,
  isExplicitAgentManagementIntent,
  isExplicitAgentNoteIntent,
  type AgentActionConfirmation
} from "../../worker/agent-actions";
import { CAPABILITY_CATALOG, getToolCapability, TOOL_CATALOG, validateToolArguments } from "../../worker/capabilities";
import { classifyImportArchivePath, inspectZipCentralDirectory, parseTagPageMarkdown } from "../../shared/zip-import-rules";
import { buildAgentUIGuide, findAgentOperations, sanitizeAgentUIContext } from "../../worker/agent-operations";
import { apiResponse } from "./api";
import type { AgentImportHandoff, ImportItem, ImportTagItem } from "./types";
import { buildNoteIndex, noteTagKey, parseNoteMarkdown } from "../../shared/note-markdown";
import type { SimilarNoteSearch } from "../../shared/agent-note-types";

type NativeToolCall = {
  requestId: string;
  toolCallId: string;
  conversationId: string;
  targetMessageId: string;
  userContent: string;
  toolCall: { id: string; name: string; arguments: string };
  conversation: Record<string, unknown>;
  fileHandoffId?: string;
  fileHandoff?: Record<string, unknown>;
  uiContext?: unknown;
  sourceOffset?: number;
  capabilityApproved?: boolean;
  actionApproved?: boolean;
};

type NativeToolResult = {
  content: string;
  sources?: Array<Record<string, unknown>>;
  toolEvent?: { name: string; status: string; detail?: string };
  pause?: {
    kind: "capability" | "action";
    capability?: "notes" | "web";
    payload: Record<string, unknown>;
  };
  downloadAction?: Record<string, unknown>;
  proposal?: Record<string, unknown>;
  usage?: { call_id: string; input_tokens: number | null; output_tokens: number | null; cached_tokens: number | null; cost_usd: number | null };
  stateChanged?: boolean;
};

type ImportHandoffState = {
  id: string;
  workspaceId: string;
  fileName: string;
  fileHash: string;
  expiresAt: number;
  items: ImportItem[];
  tags: ImportTagItem[];
  summary: AgentImportHandoff["summary"];
  requestId?: string;
  plan?: { requestId: string; toolCallId: string; args: string; snapshot: string; conflictMode: "skip" | "replace";
    expectedConflicts: string[]; wikiBlockedPaths: string[]; actions: Array<{ path: string; action: "create" | "replace" | "skip"; id?: string; version?: number }> };
};

const agentImportHandoffs = new Map<string, ImportHandoffState>();

async function digestFile(file: Blob) {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeZipPath(value: string) {
  const classified = classifyImportArchivePath(value);
  return classified.kind === "markdown" ? classified.path : null;
}

type WorkspaceTagDefinition = { id: string; name: string; aliases: string[]; description_md: string; version: number };

function tagNameOwners(tags: WorkspaceTagDefinition[]) {
  const owners = new Map<string, string>();
  for (const tag of tags) for (const name of [tag.name, ...tag.aliases]) {
    const key = noteTagKey(name);
    if (key) owners.set(key, tag.id);
  }
  return owners;
}

function unresolvedTagImports(content: string, tags: ImportTagItem[], owners: Map<string, string>) {
  const keys = new Set(parseNoteMarkdown(content).tags.map(({ key }) => key));
  return tags.filter((tag) => [tag.name, ...tag.aliases].some((label) => {
    const key = noteTagKey(label);
    return key && keys.has(key) && owners.get(key) !== tag.id;
  }));
}

async function unpackWorkspaceZip(workspaceId: string, file: File) {
  if (file.size > 15 * 1024 * 1024) throw new Error("ZIP 壓縮檔超過 15 MiB。");
  const archive = await file.arrayBuffer();
  const inspection = inspectZipCentralDirectory(archive);
  if (inspection === "duplicate") throw new Error("ZIP 含重複原始 entry path，已取消匯入。");
  if (inspection === "unsupported") throw new Error("不支援 ZIP64 或多磁碟 ZIP。");
  // Inspect all declared sizes before inflating any entry, including unsupported files.
  const zip = await JSZip.loadAsync(archive, { checkCRC32: false, createFolders: false });
  const entries = Object.values(zip.files).filter((entry) => !entry.dir);
  if (entries.length > 500) throw new Error("ZIP 項目超過 500 個。");
  let declaredTotal = 0;
  const seen = new Set<string>();
  const planned = entries.map((entry) => {
    const original = entry.unsafeOriginalName ?? entry.name;
    const tagMatch = /^\.impeller\/tags\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.md$/u.exec(original);
    const classified = classifyImportArchivePath(original);
    if (!tagMatch && classified.kind === "unsafe") throw new Error("ZIP 含有不安全的路徑。");
    const path = tagMatch ? original : classified.kind === "markdown" ? classified.path : null;
    const key = (path ?? original.replaceAll("\\", "/")).toLocaleLowerCase();
    if (seen.has(key)) throw new Error(`ZIP 內含重複路徑：${original}`);
    seen.add(key);
    const permissions = typeof entry.unixPermissions === "number" ? entry.unixPermissions : 0;
    if ((permissions & 0o170000) === 0o120000) throw new Error("ZIP 連結項目不受支援。");
    const declaredSize = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
    if (typeof declaredSize !== "number") throw new Error("ZIP 缺少可驗證的檔案大小。");
    if (declaredSize > 2 * 1024 * 1024) throw new Error(`單一 ZIP 項目超過 2 MiB：${original}`);
    declaredTotal += declaredSize;
    if (declaredTotal > 25 * 1024 * 1024) throw new Error("ZIP 解壓後總大小超過 25 MiB。");
    return { entry, path, tagMatch };
  });
  const current = await getWorkspaceNotes(workspaceId);
  const pathMap = new Map(current.notes.map((note) => [String(note.path).toLocaleLowerCase(), note]));
  const titleMap = new Set(current.notes.map((note) => String(note.title).toLocaleLowerCase()));
  const existingTags = planned.some(({ tagMatch }) => tagMatch)
    ? (await localApi<{ tags: WorkspaceTagDefinition[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/tags`)).tags : [];
  const existingOwners = tagNameOwners(existingTags);
  const items: ImportItem[] = [];
  const tags: ImportTagItem[] = [];
  let skippedUnsupported = 0;
  let totalBytes = 0;
  for (const { entry, path, tagMatch } of planned) {
    if (!path) { skippedUnsupported++; continue; }
    const content = await entry.async("string");
    const bytes = new TextEncoder().encode(content).byteLength;
    if (bytes > 2 * 1024 * 1024) throw new Error(`單一 ZIP 項目超過 2 MiB：${path}`);
    totalBytes += bytes;
    if (totalBytes > 25 * 1024 * 1024) throw new Error("ZIP 解壓後總大小超過 25 MiB。");
    if (tagMatch) {
      const page = parseTagPageMarkdown(content, tagMatch[1]);
      if (!page) throw new Error(`標籤頁中繼資料無效：${path}`);
      const existing = existingTags.find(({ id }) => id === page.id);
      const unchanged = Boolean(existing && existing.name === page.name && existing.description_md === page.description
        && JSON.stringify([...existing.aliases].sort()) === JSON.stringify([...page.aliases].sort()));
      tags.push({ ...page, path, content, conflict: existing && !unchanged ? "content" : null, unchanged,
        existingVersion: existing?.version, conflictingNames: [], blockedNotes: [] });
      continue;
    }
    const existing = pathMap.get(path.toLocaleLowerCase());
    const title = path.split("/").at(-1)!.replace(/\.md$/iu, "").toLocaleLowerCase();
    const titleConflict = !existing && titleMap.has(title);
    items.push({ path, content, conflict: Boolean(existing), unchanged: existing?.body === content, existingNoteId: existing?.id as string | undefined,
      existingVersion: existing?.version as number | undefined, ...(titleConflict ? { blockedByTags: ["同標題筆記"] } : {}) });
  }
  if (tags.length) {
    const incoming = new Map<string, Set<string>>();
    for (const tag of tags) for (const label of [tag.name, ...tag.aliases]) {
      const key = noteTagKey(label)!;
      const owners = incoming.get(key) ?? new Set<string>();
      owners.add(tag.id);
      incoming.set(key, owners);
    }
    for (const tag of tags) {
      tag.conflictingNames = [tag.name, ...tag.aliases].filter((label) => {
        const key = noteTagKey(label)!;
        const owner = existingOwners.get(key);
        return (owner && owner !== tag.id) || incoming.get(key)!.size > 1;
      });
      if (tag.conflictingNames.length) tag.conflict = "name";
    }
    for (const item of items) {
      const blocked = unresolvedTagImports(item.content, tags, existingOwners);
      if (!blocked.length) continue;
      item.blockedByTags = [...(item.blockedByTags ?? []), ...blocked.map(({ name }) => name)];
      for (const tag of blocked) tag.blockedNotes.push(item.path);
    }
  }
  const expectedConflicts = items.filter((item) => item.conflict && item.existingVersion !== undefined)
    .map((item) => `${item.path}@${item.existingVersion}`);
  return {
    items,
    tags,
    skippedUnsupported,
    totalBytes,
    summary: {
      fileCount: items.length,
      conflicts: expectedConflicts.length,
      skippedUnsupported,
      totalBytes,
      expectedConflicts,
      files: items.slice(0, 100).map((item) => ({ path: item.path, conflict: item.conflict, existingVersion: item.existingVersion })),
      hasMoreFiles: items.length > 100,
      hasMoreConflicts: expectedConflicts.length > 100
    }
  };
}

export async function nativeImportPreviewResponse(path: string, file: File) {
  const match = path.match(/^\/api\/workspaces\/([^/]+)\/import\/preview$/u);
  if (!match) return null;
  try {
    const workspaceId = decodeURIComponent(match[1]!);
    const parsed = await unpackWorkspaceZip(workspaceId, file);
    const items = parsed.items.map((item) => item.unchanged ? { ...item, conflict: false } : item);
    return Response.json({ items, tags: parsed.tags, summary: {
      files: items.length, conflicts: items.filter((item) => item.conflict).length, skippedUnsupported: parsed.skippedUnsupported
    } }, { headers: { "cache-control": "no-store" } });
  } catch (cause) {
    return Response.json({ error: cause instanceof Error ? cause.message : "ZIP 預覽失敗。" }, { status: 409 });
  }
}

export async function nativeAgentImportHandoffResponse(path: string, file: File) {
  const match = path.match(/^\/api\/workspaces\/([^/]+)\/agent-import-handoffs$/u);
  if (!match) return null;
  try {
    const workspaceId = decodeURIComponent(match[1]!);
    const parsed = await unpackWorkspaceZip(workspaceId, file);
    if (parsed.tags.length) throw new Error("含有標籤頁的 ZIP 必須在匯入面板手動確認；Agent 不會處理標籤定義。");
    const expiresAt = Date.now() + 5 * 60_000;
    const handoff: ImportHandoffState = {
      id: crypto.randomUUID(), workspaceId, fileName: file.name.slice(0, 180), fileHash: await digestFile(file), expiresAt,
      items: parsed.items, tags: parsed.tags, summary: parsed.summary
    };
    agentImportHandoffs.set(handoff.id, handoff);
    for (const [id, existing] of agentImportHandoffs) if (existing.expiresAt <= Date.now()) agentImportHandoffs.delete(id);
    return Response.json({ handoffId: handoff.id, workspaceId, fileName: handoff.fileName, fileHash: handoff.fileHash,
      summary: handoff.summary, expiresAt }, { status: 200, headers: { "cache-control": "no-store" } });
  } catch (cause) {
    return Response.json({ error: cause instanceof Error ? cause.message : "無法交接 Agent ZIP。" }, { status: 409 });
  }
}

function getImportHandoff(id: string, workspaceId: string, requestId: string) {
  const handoff = agentImportHandoffs.get(id);
  if (!handoff || handoff.expiresAt <= Date.now() || handoff.workspaceId !== workspaceId
    || (handoff.requestId && handoff.requestId !== requestId)) return null;
  handoff.requestId ??= requestId;
  return handoff;
}

export function nativeAgentImportMetadata(id: string) {
  const handoff = agentImportHandoffs.get(id);
  if (!handoff || handoff.expiresAt <= Date.now()) return null;
  return {
    id: handoff.id,
    workspaceId: handoff.workspaceId,
    fileName: handoff.fileName,
    fileHash: handoff.fileHash,
    expiresAt: handoff.expiresAt,
    summary: handoff.summary
  };
}

export function clearNativeAgentRequest(requestId: string) {
  for (const [id, handoff] of agentImportHandoffs) if (handoff.requestId === requestId) agentImportHandoffs.delete(id);
}

async function importConflictSnapshot(workspaceId: string) {
  const { notes } = await getWorkspaceNotes(workspaceId);
  return { notes, hash: await digestFile(new Blob([JSON.stringify(notes.map((note) => ({
    id: note.id, path: note.path, version: note.version, title: note.title
  })).sort((a, b) => String(a.path).localeCompare(String(b.path))))])) };
}

async function prepareNativeAgentImport(payload: NativeToolCall, args: Record<string, unknown>) {
  const handoffId = String(args.handoffId ?? "");
  const workspaceId = String(args.workspaceId ?? "");
  if (!payload.fileHandoffId || handoffId !== payload.fileHandoffId) throw new Error("工具參數未綁定本輪使用者交接的 ZIP；未匯入。");
  const handoff = getImportHandoff(handoffId, workspaceId, payload.requestId);
  if (workspaceId !== String(payload.conversation.workspace_id ?? "")
    || !handoff || args.fileHash !== handoff.fileHash || args.fileName !== handoff.fileName) {
    throw new Error("ZIP 交接不存在、逾時、工作區不符或識別資料不符；未匯入。");
  }
  const conflictMode = args.conflictMode === "replace" ? "replace" : args.conflictMode === "skip" ? "skip" : null;
  if (!conflictMode) throw new Error("ZIP 衝突處理方式無效；未匯入。");
  const current = await importConflictSnapshot(workspaceId);
  const currentByPath = new Map(current.notes.map((note) => [String(note.path).toLocaleLowerCase(), note]));
  const conflicts = handoff.items.flatMap((item) => {
    const existing = currentByPath.get(item.path.toLocaleLowerCase());
    return existing ? [`${item.path}@${String(existing.version)}`] : [];
  }).sort();
  const expected = Array.isArray(args.expectedConflicts) ? args.expectedConflicts.filter((value): value is string => typeof value === "string").slice().sort() : [];
  if (JSON.stringify(conflicts) !== JSON.stringify(expected)) throw new Error("ZIP 衝突或筆記版本已變更；請重新預覽，未匯入。");

  const beforeIndex = buildNoteIndex(current.notes.map((note) => ({
    id: String(note.id), path: String(note.path), title: String(note.title), body: String(note.body ?? "")
  })));
  const existingIds = new Set(current.notes.map((note) => String(note.id)));
  const working = current.notes.map((note) => ({ id: String(note.id), path: String(note.path), title: String(note.title), body: String(note.body ?? "") }));
  const actions: NonNullable<ImportHandoffState["plan"]>["actions"] = [];
  const wikiBlockedPaths: string[] = [];
  for (const item of handoff.items) {
    const existing = currentByPath.get(item.path.toLocaleLowerCase());
    if (existing && conflictMode === "skip") { actions.push({ path: item.path, action: "skip" }); continue; }
    if (item.blockedByTags?.length) { actions.push({ path: item.path, action: "skip" }); continue; }
    const title = item.path.split("/").at(-1)!.replace(/\.md$/iu, "");
    const proposed = { id: String(existing?.id ?? `import:${item.path}`), path: item.path, title, body: item.content };
    const candidate = working.filter((note) => note.id !== proposed.id).concat(proposed);
    const afterIndex = buildNoteIndex(candidate);
    let changesExistingLink = false;
    for (const source of working) {
      if (!existingIds.has(source.id) || source.id === existing?.id) continue;
      for (const link of parseNoteMarkdown(source.body).links) {
        const before = beforeIndex.resolve(link.target);
        const after = afterIndex.resolve(link.target);
        if (before.status !== after.status || (before.status === "resolved" && after.status === "resolved" && before.note.id !== after.note.id)) {
          changesExistingLink = true;
          break;
        }
      }
      if (changesExistingLink) break;
    }
    if (changesExistingLink) {
      wikiBlockedPaths.push(item.path);
      actions.push({ path: item.path, action: "skip" });
      continue;
    }
    if (existing) {
      const index = working.findIndex((note) => note.id === String(existing.id));
      if (index >= 0) working[index] = proposed;
      actions.push({ path: item.path, action: "replace", id: String(existing.id), version: Number(existing.version) });
    } else {
      working.push(proposed);
      actions.push({ path: item.path, action: "create" });
    }
  }
  handoff.plan = {
    requestId: payload.requestId,
    toolCallId: payload.toolCallId,
    args: payload.toolCall.arguments,
    snapshot: current.hash,
    conflictMode,
    expectedConflicts: conflicts,
    wikiBlockedPaths,
    actions
  };
  return { handoff, current, plan: handoff.plan };
}

async function commitNativeAgentImport(payload: NativeToolCall, args: Record<string, unknown>) {
  const initialHandoff = getImportHandoff(String(args.handoffId ?? ""), String(args.workspaceId ?? ""), payload.requestId);
  const confirmedPlan = initialHandoff?.plan;
  if (!confirmedPlan || confirmedPlan.requestId !== payload.requestId || confirmedPlan.toolCallId !== payload.toolCallId
    || confirmedPlan.args !== payload.toolCall.arguments) throw new Error("找不到與此核准綁定的 ZIP 匯入預覽；未匯入。");
  const prepared = await prepareNativeAgentImport(payload, args);
  const { handoff, plan } = prepared;
  if (confirmedPlan.snapshot !== plan.snapshot) {
    throw new Error("ZIP 匯入確認與目前工具呼叫不相符；未匯入。");
  }
  const current = await importConflictSnapshot(handoff.workspaceId);
  if (current.hash !== plan.snapshot) throw new Error("確認後工作區筆記或版本已變更；未匯入，請重新預覽。");
  let imported = 0;
  let replaced = 0;
  let skipped = 0;
  for (let index = 0; index < handoff.items.length; index++) {
    const item = handoff.items[index]!;
    const action = plan.actions[index];
    if (!action || action.action === "skip") { skipped++; continue; }
    if (action.action === "replace") {
      const note = prepared.current.notes.find((candidate) => candidate.id === action.id && candidate.version === action.version);
      if (!note) throw new Error(`筆記版本已變更，停止匯入：${item.path}`);
      await localApi(`/api/notes/${encodeURIComponent(String(action.id))}`, "PUT", { body: item.content, version: action.version });
      replaced++;
    } else {
      await localApi("/api/notes", "POST", { workspaceId: handoff.workspaceId, path: item.path, body: item.content });
      imported++;
    }
  }
  agentImportHandoffs.delete(handoff.id);
  return { imported, replaced, skipped, wikiBlocked: plan.wikiBlockedPaths.map((path) => ({ path })), fileHash: handoff.fileHash };
}

export async function nativeWorkspaceImportResponse(path: string, rawBody: string) {
  const match = path.match(/^\/api\/workspaces\/([^/]+)\/import$/u);
  if (!match) return null;
  let workspaceId: string;
  let input: { items?: ImportItem[]; conflicts?: Record<string, "replace" | "skip">; tags?: ImportTagItem[]; tagDecisions?: Record<string, "apply" | "replace" | "skip"> };
  try {
    workspaceId = decodeURIComponent(match[1]!);
    input = JSON.parse(rawBody) as typeof input;
  } catch {
    return Response.json({ error: "匯入請求格式無效。" }, { status: 400 });
  }
  const items = Array.isArray(input.items) ? input.items : [];
  const tagItems = Array.isArray(input.tags) ? input.tags : [];
  if (items.length + tagItems.length > 500) return Response.json({ error: "匯入項目超過 500 個限制。" }, { status: 413 });
  let imported = 0, replaced = 0, skipped = 0, unchanged = 0, blocked = 0, tagsImported = 0, tagsSkipped = 0;
  try {
    const current = await getWorkspaceNotes(workspaceId);
    const currentByPath = new Map(current.notes.map((note) => [String(note.path).toLocaleLowerCase(), note]));
    const tagPath = `/api/workspaces/${encodeURIComponent(workspaceId)}/tags`;
    const encoder = new TextEncoder();
    let totalBytes = 0;
    const tagIds = new Set<string>();
    const tags = tagItems.map((tag) => {
      const page = typeof tag.content === "string" && parseTagPageMarkdown(tag.content, tag.id);
      if (!page || tag.id !== page.id || tag.path !== `.impeller/tags/${page.id}.md` || tagIds.has(page.id)) {
        throw new Error("標籤頁 metadata 或檔案 UUID 無效。");
      }
      tagIds.add(page.id);
      totalBytes += encoder.encode(tag.content).byteLength;
      return { ...tag, ...page };
    });
    const conflictingPaths = new Set<string>();
    const unchangedPaths = new Set<string>();
    for (const item of items) {
      const existing = currentByPath.get(item.path.toLocaleLowerCase());
      if (!existing) continue;
      if (item.unchanged && existing.body === item.content) unchangedPaths.add(item.path);
      else conflictingPaths.add(item.path);
    }
    const decisions = Object.entries(input.conflicts ?? {});
    if (decisions.some(([path, mode]) => (!conflictingPaths.has(path) && !unchangedPaths.has(path)) || (mode !== "replace" && mode !== "skip"))
      || [...conflictingPaths].some((path) => !decisions.some(([submitted]) => submitted === path))) {
      return Response.json({ complete: false, imported: 0, skipped: 0, error: "匯入預覽中的衝突已變更，請重新預覽。" }, { status: 409 });
    }

    const seen = new Set<string>();
    for (const item of items) {
      const normalized = normalizeZipPath(item.path);
      const key = item.path.toLocaleLowerCase();
      const contentBytes = typeof item.content === "string" ? encoder.encode(item.content).byteLength : Infinity;
      if (!normalized || normalized !== item.path || seen.has(key) || contentBytes > 2 * 1024 * 1024) throw new Error(`筆記路徑或內容無效：${item.path}`);
      seen.add(key);
      totalBytes += contentBytes;
      const existing = currentByPath.get(key);
      if (existing?.id !== item.existingNoteId || existing?.version !== item.existingVersion) {
        throw new Error("匯入預覽的筆記版本已變更，請重新預覽。");
      }
    }
    if (totalBytes > 25 * 1024 * 1024) throw new Error("筆記與標籤總大小超過 25 MiB。");

    const currentTags = tags.length ? (await localApi<{ tags: WorkspaceTagDefinition[] }>(tagPath)).tags : [];
    let owners = tagNameOwners(currentTags);
    const proposedOwners = new Map(owners);
    const changes = [];
    for (const tag of tags) {
      const decision = input.tagDecisions?.[tag.id] ?? "skip";
      const existing = currentTags.find(({ id }) => id === tag.id);
      if (decision === "skip" || (decision === "apply" && existing)) { tagsSkipped++; continue; }
      if (decision !== "apply" && decision !== "replace") throw new Error("標籤匯入選擇格式無效。");
      if (decision === "replace" && (!existing || tag.existingVersion !== existing.version)) {
        throw new Error("匯入預覽的標籤版本已變更，請重新預覽。");
      }
      const rename = existing && existing.name !== tag.name;
      const labels = [tag.name, ...tag.aliases];
      for (const label of labels) {
        const key = noteTagKey(label)!;
        const owner = proposedOwners.get(key);
        if (owner && owner !== tag.id) throw new Error(`標籤名稱 #${label} 已屬於其他標籤，筆記尚未匯入。`);
        proposedOwners.set(key, tag.id);
      }
      const currentKeys = new Set(existing ? [existing.name, ...existing.aliases].map(noteTagKey) : []);
      const finalKeys = new Set([...currentKeys, ...labels.map(noteTagKey)]);
      const newAliases = tag.aliases.filter((alias) => !currentKeys.has(noteTagKey(alias)));
      if (finalKeys.size > 65) throw new Error("更新標籤後別名超過 64 個，筆記尚未匯入。");
      changes.push({ tag, existing, rename, newAliases });
    }

    let tagWrites = 0;
    try {
      for (const { tag, existing, rename, newAliases } of changes) {
        const pagePath = `${tagPath}/${tag.id}`;
        let expectedVersion = tag.existingVersion;
        if (rename) {
          const { references } = await localApi<{ references: Array<{ id: string; version: number }> }>(
            `${pagePath}/rename-preview`, "POST", { name: tag.name });
          const { tag: renamed } = await localApi<{ tag: WorkspaceTagDefinition }>(`${pagePath}/rename`, "POST", {
            version: expectedVersion, name: tag.name, expectedReferences: references.map(({ id, version }) => ({ id, version }))
          });
          expectedVersion = renamed.version;
          tagWrites++;
        }
        const { tag: saved } = existing
          ? await localApi<{ tag: WorkspaceTagDefinition }>(pagePath, "PATCH", { version: expectedVersion, description: tag.description })
          : await localApi<{ tag: WorkspaceTagDefinition }>(tagPath, "POST", { importId: tag.id, name: tag.name, description: tag.description });
        tagWrites++;
        if (saved.id !== tag.id) throw new Error("標籤頁識別碼與 ZIP 不相符。");
        let version = saved.version;
        for (const name of newAliases) {
          const updated = await localApi<{ version: number }>(`${pagePath}/aliases`, "POST", { version, name });
          version = updated.version;
        }
        tagsImported++;
      }
      if (changes.length) owners = tagNameOwners((await localApi<{ tags: WorkspaceTagDefinition[] }>(tagPath)).tags);
    } catch (cause) {
      if (!tagWrites) throw cause;
      return Response.json({ complete: false, stage: "tags", imported, skipped, unchanged, blocked, tagsImported, tagsSkipped,
        remainingPaths: items.map(({ path }) => path), error: cause instanceof Error ? cause.message : "標籤匯入未完成。"
      }, { headers: { "cache-control": "no-store" } });
    }

    const working = current.notes.map((note) => ({ id: String(note.id), path: String(note.path), title: String(note.title), body: String(note.body ?? "") }));
    const beforeIndex = buildNoteIndex(working);
    const existingIds = new Set(working.map((note) => note.id));
    const wikiBlocked = new Set<string>();
    const safeItems: ImportItem[] = [];
    for (const item of items) {
      const existing = currentByPath.get(item.path.toLocaleLowerCase());
      if (!unchangedPaths.has(item.path) && tags.length && unresolvedTagImports(item.content, tags, owners).length) { blocked++; continue; }
      if (unchangedPaths.has(item.path) || (existing && input.conflicts?.[item.path] === "skip")) continue;
      const title = item.path.split("/").at(-1)!.replace(/\.md$/iu, "");
      if (!existing && current.notes.some((note) => String(note.title).toLocaleLowerCase() === title.toLocaleLowerCase())) continue;
      const proposed = { id: String(existing?.id ?? `import:${item.path}`), path: item.path, title, body: item.content };
      const after = buildNoteIndex(working.filter((note) => note.id !== proposed.id).concat(proposed));
      let changesLink = false;
      for (const source of working) {
        if (!existingIds.has(source.id) || source.id === existing?.id) continue;
        for (const link of parseNoteMarkdown(source.body).links) {
          const beforeResolution = beforeIndex.resolve(link.target);
          const afterResolution = after.resolve(link.target);
          if (beforeResolution.status !== afterResolution.status || (beforeResolution.status === "resolved" && afterResolution.status === "resolved" && beforeResolution.note.id !== afterResolution.note.id)) {
            changesLink = true;
            break;
          }
        }
        if (changesLink) break;
      }
      if (changesLink) { wikiBlocked.add(item.path); continue; }
      if (existing) {
        const index = working.findIndex((note) => note.id === String(existing.id));
        if (index >= 0) working[index] = proposed;
      } else working.push(proposed);
      safeItems.push(item);
    }

    unchanged = unchangedPaths.size;
    skipped = items.length - safeItems.length - unchanged;
    for (const [index, item] of safeItems.entries()) {
      const existing = currentByPath.get(item.path.toLocaleLowerCase());
      try {
        if (existing) {
          await localApi(`/api/notes/${encodeURIComponent(String(existing.id))}`, "PUT", { body: item.content, version: existing.version });
          imported++;
          replaced++;
        } else {
          await localApi("/api/notes", "POST", { workspaceId, path: item.path, body: item.content });
          imported++;
        }
      } catch (cause) {
        if (!imported && !tagsImported) throw cause;
        return Response.json({ complete: false, imported, replaced, skipped, unchanged, blocked, tagsImported, tagsSkipped,
          failedPath: item.path, remainingPaths: safeItems.slice(index).map(({ path }) => path),
          error: cause instanceof Error ? cause.message : "匯入失敗。"
        }, { headers: { "cache-control": "no-store" } });
      }
    }

    return Response.json({ complete: true, imported, replaced, skipped, unchanged, tagsImported, tagsSkipped, wikiBlocked: [...wikiBlocked].map((path) => ({ path })), blocked }, { headers: { "cache-control": "no-store" } });
  } catch (cause) {
    return Response.json({ complete: false, imported, replaced, skipped, unchanged, tagsImported, tagsSkipped,
      error: cause instanceof Error ? cause.message : "匯入失敗。" }, { status: 409 });
  }
}

async function localApi<T = Record<string, unknown>>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await apiResponse(path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const payload = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(payload.error ?? "本機工具操作失敗。");
  return payload;
}

function jsonResult(value: unknown) {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function capabilityPause(name: string, query: string, capability: "notes" | "web"): NativeToolResult {
  const info = CAPABILITY_CATALOG[capability];
  return {
    content: "",
    pause: {
      kind: "capability",
      capability,
      payload: {
        capability,
        label: info.label,
        purpose: info.purpose,
        target: query.slice(0, 300),
        sequence: 1,
        total: 1
      }
    },
    toolEvent: { name, status: "等待本輪授權", detail: query.slice(0, 120) }
  };
}

function actionPause(name: string, args: Record<string, unknown>, action?: AgentActionConfirmation): NativeToolResult {
  const item = action ?? {
    actionId: `native.${name}`,
    label: TOOL_CATALOG[name]?.label ?? "確認 Agent 操作",
    target: JSON.stringify(args, null, 2).slice(0, 14_000),
    impact: "核准後只執行此卡片綁定的單一工具操作；執行前仍會重新檢查本機資料與版本。"
  };
  return {
    content: "",
    pause: { kind: "action", payload: item },
    toolEvent: { name, status: "等待操作確認", detail: item.label }
  };
}

async function getWorkspaceNotes(workspaceId: string) {
  return localApi<{ notes: Array<Record<string, unknown>> }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/notes`);
}

function permittedWorkspaceIds(conversation: Record<string, unknown>) {
  const value = conversation.source_workspace_ids ?? conversation.sourceWorkspaceIds;
  let sources: unknown[] = [];
  if (Array.isArray(value)) sources = value;
  else if (typeof value === "string") {
    try { const decoded = JSON.parse(value) as unknown; if (Array.isArray(decoded)) sources = decoded; } catch { /* Invalid local scope grants no extra workspace. */ }
  }
  return [...new Set([conversation.workspace_id, ...sources].filter((id): id is string => typeof id === "string" && id.length > 0))];
}

async function dispatchTool(payload: NativeToolCall): Promise<NativeToolResult> {
  const { toolCall, conversationId, userContent, conversation } = payload;
  let rawArgs: Record<string, unknown>;
  try {
    rawArgs = JSON.parse(toolCall.arguments) as Record<string, unknown>;
    if (["preview_import", "import_notes"].includes(toolCall.name) && payload.fileHandoff) {
      rawArgs.handoffId = payload.fileHandoff.id;
      rawArgs.fileHash = payload.fileHandoff.fileHash;
      rawArgs.fileName = payload.fileHandoff.fileName;
      rawArgs.workspaceId = payload.fileHandoff.workspaceId;
    }
  } catch {
    return { content: "工具參數 JSON 格式無效；未執行任何操作。", toolEvent: { name: toolCall.name, status: "參數無效" } };
  }
  const args = validateToolArguments(toolCall.name, JSON.stringify(rawArgs));
  if (!args) return { content: "工具參數無效；未執行任何操作。", toolEvent: { name: toolCall.name, status: "參數無效" } };

  const capability = getToolCapability(toolCall.name);
  const capabilityEnabled = capability === "notes"
    ? conversation.notes_enabled === true || conversation.notes_enabled === 1
    : capability === "web" && (conversation.web_enabled === true || conversation.web_enabled === 1);
  const capabilityApproved = payload.capabilityApproved === true;
  if ((capability === "notes" || capability === "web") && !capabilityEnabled && !capabilityApproved) {
    const target = typeof args.query === "string" ? args.query : typeof args.note === "string" ? args.note : userContent;
    return capabilityPause(toolCall.name, target, capability);
  }

  if (isAgentWriteTool(toolCall.name)) {
    const isNoteAction = capability === "notes";
    const explicit = isNoteAction
      ? isExplicitAgentNoteIntent(toolCall.name, userContent)
      : isExplicitAgentManagementIntent(toolCall.name, userContent);
    if (!explicit) {
      return { content: "缺少使用者對此項操作的明確指令；未執行。", toolEvent: { name: toolCall.name, status: "缺少明確指令，未執行" } };
    }
    if (!payload.actionApproved) {
      let confirmation: AgentActionConfirmation | null = null;
      if (toolCall.name === "create_note") {
        const workspace = await localApi<Record<string, unknown>>("/api/bootstrap");
        const workspaceName = (workspace.workspaces as Array<Record<string, unknown>> | undefined)
          ?.find((item) => item.id === args.workspaceId)?.name;
        const similarity: SimilarNoteSearch = { status: "unavailable", reason: "embedding-unavailable" };
        confirmation = buildAgentActionConfirmation(toolCall.name, args, similarity,
          typeof workspaceName === "string" ? workspaceName : undefined);
      } else if (toolCall.name === "import_notes") {
        const importPlan = await prepareNativeAgentImport(payload, args);
        const importFiles = importPlan.plan.actions.map((action) => ({
          path: action.path,
          conflict: action.action === "replace",
          existingVersion: action.version
        }));
        const workspace = await localApi<{ workspace: Record<string, unknown> }>(`/api/workspaces/${encodeURIComponent(String(args.workspaceId))}`);
        confirmation = buildAgentActionConfirmation(toolCall.name, args, undefined,
          typeof workspace.workspace.name === "string" ? workspace.workspace.name : undefined, importFiles);
        if (confirmation && importPlan.plan.wikiBlockedPaths.length) {
          confirmation = { ...confirmation, target: `${confirmation.target}\nWiki 影響，將略過：${importPlan.plan.wikiBlockedPaths.join("、")}` };
        }
      } else if (toolCall.name === "apply_note_edit") {
        const page = await localApi<{ messages: Array<Record<string, unknown>> }>(`/api/conversations/${encodeURIComponent(conversationId)}`);
        const proposal = page.messages
          .map((message) => {
            try { return JSON.parse(String(message.proposal_json ?? "null")) as Record<string, unknown>; }
            catch { return null; }
          })
          .find((value) => value && value.proposalId === args.proposalId && value.noteId === args.noteId);
        if (proposal && typeof proposal.base === "string" && typeof proposal.body === "string" && typeof proposal.version === "number") {
          confirmation = buildAgentActionConfirmation(toolCall.name, args, undefined, undefined, undefined, {
            base: proposal.base,
            body: proposal.body,
            version: proposal.version
          });
        }
        if (!confirmation) return { content: "找不到可驗證的現有提案；未套用任何筆記。", toolEvent: { name: toolCall.name, status: "提案或版本無效，未套用" } };
      } else {
        confirmation = buildAgentActionConfirmation(toolCall.name, args) ?? {
          actionId: `native.${toolCall.name}`,
          label: TOOL_CATALOG[toolCall.name]?.label ?? "確認 Agent 操作",
          target: JSON.stringify(args, null, 2).slice(0, 14_000),
          impact: "核准後只執行此卡片綁定的單一工具操作；執行前仍會重新檢查本機資料與版本。"
        };
      }
      return actionPause(toolCall.name, args, confirmation ?? undefined);
    }
  }

  try {
    switch (toolCall.name) {
      case "get_ui_guide": {
        const query = String(args.query ?? "").slice(0, 300);
        const context = sanitizeAgentUIContext(payload.uiContext);
        return {
          content: buildAgentUIGuide(query, context),
          toolEvent: { name: toolCall.name, status: findAgentOperations(query, 1).length ? "完成" : "沒有相關指引", detail: query }
        };
      }
      case "list_workspaces": {
        const result = await localApi<{ workspaces: Array<Record<string, unknown>> }>("/api/bootstrap");
        const workspaces = result.workspaces ?? [];
        return { content: jsonResult({ workspaces: workspaces.slice(0, 50), hasMore: workspaces.length > 50 }), toolEvent: { name: toolCall.name, status: "完成" } };
      }
      case "list_conversations": {
        const result = await localApi<{ conversations: Array<Record<string, unknown>> }>("/api/bootstrap");
        const rows = (result.conversations ?? []).filter((item) => item.workspace_id === args.workspaceId);
        return { content: jsonResult({ conversations: rows.slice(0, 100), hasMore: rows.length > 100 }), toolEvent: { name: toolCall.name, status: "完成" } };
      }
      case "list_workspace_notes": {
        const result = await getWorkspaceNotes(String(args.workspaceId));
        const rows = (result.notes ?? []).map(({ body: _body, ...note }) => note);
        return { content: jsonResult({ notes: rows.slice(0, 100), hasMore: rows.length > 100 }), toolEvent: { name: toolCall.name, status: "完成" } };
      }
      case "search_notes": {
        const workspaces = permittedWorkspaceIds(conversation).slice(0, 2);
        const matches: Array<Record<string, unknown>> = [];
        for (const workspaceId of workspaces) {
          const result = await localApi<{ results: Array<Record<string, unknown>> }>(
            `/api/workspaces/${encodeURIComponent(workspaceId)}/search?q=${encodeURIComponent(String(args.query ?? "").slice(0, 100))}`
          );
          for (const note of result.results ?? []) {
            const source = { type: "note", title: String(note.title ?? note.path ?? "筆記"), path: note.path, noteId: note.id, excerpt: note.excerpt };
            matches.push({ source, citation: `[N${Number(payload.sourceOffset ?? 0) + matches.length + 1}]` });
            if (matches.length >= 10) break;
          }
          if (matches.length >= 10) break;
        }
        return {
          content: jsonResult(matches.map((item) => `${item.citation} ${JSON.stringify(item.source)}`)),
          sources: matches.map((item) => item.source as Record<string, unknown>),
          toolEvent: { name: toolCall.name, status: matches.length ? "完成" : "沒有結果", detail: String(args.query ?? "").slice(0, 120) }
        };
      }
      case "read_note": {
        const allowed = permittedWorkspaceIds(conversation);
        const target = String(args.note ?? "").trim();
        const candidates: Array<Record<string, unknown>> = [];
        for (const workspaceId of allowed.slice(0, 20)) {
          const result = await getWorkspaceNotes(workspaceId);
          candidates.push(...(result.notes ?? []).filter((note) => note.id === target || note.path === target || note.title === target));
          if (candidates.length > 1) break;
        }
        if (!candidates.length) return { content: `允許的工作區中找不到「${target}」。`, toolEvent: { name: toolCall.name, status: "沒有找到" } };
        if (candidates.length > 1) return { content: `筆記名稱不唯一，請先詢問選擇路徑：${candidates.map((note) => note.path).join("、")}`, toolEvent: { name: toolCall.name, status: "需要指定筆記" } };
        const note = candidates[0]!;
        const current = await localApi<{ note: Record<string, unknown> }>(`/api/notes/${encodeURIComponent(String(note.id))}`);
        if (current.note.version !== note.version) return { content: "筆記已變更，請重新搜尋後再讀取。", toolEvent: { name: toolCall.name, status: "筆記已變更" } };
        const body = String(current.note.body ?? "");
        const offset = Math.max(0, Math.min(body.length, Number.isInteger(args.offset) ? Number(args.offset) : 0));
        const chunk = body.slice(offset, offset + 4000);
        const nextOffset = offset + chunk.length;
        const source = { type: "note", title: String(note.title), path: note.path, noteId: note.id, excerpt: chunk.slice(0, 300) };
        return {
          content: jsonResult({ note: source, offset, nextOffset, complete: nextOffset >= body.length, body: chunk }),
          sources: [source],
          toolEvent: { name: toolCall.name, status: nextOffset >= body.length ? "已讀取全文" : "讀取部分", detail: `${note.path} ${offset}-${nextOffset}` }
        };
      }
      case "search_web": {
        const result = await invoke<{ content: string; sources: Array<Record<string, unknown>> }>("native_tavily_search", {
          query: String(args.query ?? "").slice(0, 500),
          requestId: payload.requestId,
          toolCallId: payload.toolCallId,
          sourceOffset: Number(payload.sourceOffset ?? 0)
        });
        return { content: result.content, sources: result.sources, toolEvent: { name: toolCall.name, status: result.sources.length ? "完成" : "沒有結果", detail: String(args.query ?? "").slice(0, 120) } };
      }
      case "create_workspace": {
        const result = await localApi("/api/workspaces", "POST", { name: args.name, description: args.description ?? "" });
        return { content: jsonResult(result), stateChanged: true, toolEvent: { name: toolCall.name, status: "已建立", detail: String(args.name) } };
      }
      case "update_workspace": {
        const result = await localApi(`/api/workspaces/${encodeURIComponent(String(args.workspaceId))}`, "PATCH", {
          ...(typeof args.name === "string" ? { name: args.name } : {}),
          ...(typeof args.description === "string" ? { description: args.description } : {})
        });
        return { content: jsonResult(result), stateChanged: true, toolEvent: { name: toolCall.name, status: "已更新" } };
      }
      case "create_conversation": {
        const result = await localApi("/api/conversations", "POST", { workspaceId: args.workspaceId, title: args.title });
        return { content: jsonResult(result), stateChanged: true, toolEvent: { name: toolCall.name, status: "已建立", detail: String(args.title ?? "") } };
      }
      case "update_conversation": {
        const { conversationId, ...updates } = args;
        const result = await localApi(`/api/conversations/${encodeURIComponent(String(conversationId))}`, "PATCH", updates);
        return { content: jsonResult(result), stateChanged: true, toolEvent: { name: toolCall.name, status: "已更新" } };
      }
      case "update_ai_preferences": {
        const result = await localApi("/api/settings", "PATCH", args);
        return { content: jsonResult(result), stateChanged: true, toolEvent: { name: toolCall.name, status: "已更新" } };
      }
      case "create_note": {
        const result = await localApi("/api/notes", "POST", {
          workspaceId: args.workspaceId,
          path: args.path,
          body: args.body ?? "",
          ...(args.anchorCurrentConversation === true ? { anchorConversationId: conversationId } : {})
        });
        return { content: jsonResult(result), stateChanged: true, toolEvent: { name: toolCall.name, status: "已建立", detail: String(args.path) } };
      }
      case "rename_note": {
        const workspaceId = String(args.workspaceId);
        const target = String(args.note);
        const notes = await getWorkspaceNotes(workspaceId);
        const matches = notes.notes.filter((note) => note.id === target || note.path === target || note.title === target);
        if (matches.length !== 1) return { content: "筆記目標不存在或不唯一；未重新命名。", toolEvent: { name: toolCall.name, status: "目標不唯一，未執行" } };
        const result = await localApi(`/api/notes/${encodeURIComponent(String(matches[0]!.id))}/rename`, "POST", { newPath: args.newPath, expectedVersion: matches[0]!.version });
        return { content: jsonResult(result), stateChanged: true, toolEvent: { name: toolCall.name, status: "已重新命名", detail: String(args.newPath) } };
      }
      case "apply_note_edit": {
        const page = await localApi<{ messages: Array<Record<string, unknown>> }>(`/api/conversations/${encodeURIComponent(conversationId)}`);
        const proposal = page.messages.map((message) => {
          try { return JSON.parse(String(message.proposal_json ?? "null")) as Record<string, unknown>; }
          catch { return null; }
        }).find((item) => item && item.proposalId === args.proposalId && item.noteId === args.noteId);
        if (!proposal || typeof proposal.body !== "string" || typeof proposal.version !== "number") throw new Error("找不到可套用的筆記提案。");
        const result = await localApi(`/api/notes/${encodeURIComponent(String(args.noteId))}`, "PUT", { body: proposal.body, version: proposal.version });
        return { content: jsonResult(result), stateChanged: true, toolEvent: { name: toolCall.name, status: "已套用提案" } };
      }
      case "select_answer_variant": {
        const result = await localApi(`/api/conversations/${encodeURIComponent(String(args.conversationId))}/messages/${encodeURIComponent(String(args.messageId))}/select`, "POST", { answerId: args.answerId });
        return { content: jsonResult(result), stateChanged: true, toolEvent: { name: toolCall.name, status: "已切換回答版本" } };
      }
      case "edit_user_message":
      case "rollback_user_message": {
        const result = await localApi(`/api/conversations/${encodeURIComponent(String(args.conversationId))}/messages/${encodeURIComponent(String(args.messageId))}/${toolCall.name === "edit_user_message" ? "edit" : "rollback"}`, "POST", args);
        return { content: jsonResult(result), stateChanged: true, toolEvent: { name: toolCall.name, status: toolCall.name === "edit_user_message" ? "已編輯訊息" : "已回退訊息" } };
      }
      case "export_workspace": {
        const format = args.format === "notes_zip" ? "notes_zip" : "chats_json";
        const workspaceId = String(args.workspaceId);
        return {
          content: jsonResult({ downloadActionReady: true, format, workspaceId }),
          downloadAction: {
            url: format === "notes_zip"
              ? `/api/workspaces/${encodeURIComponent(workspaceId)}/export.zip`
              : `/api/workspaces/${encodeURIComponent(workspaceId)}/chats.json`,
            fileName: `${workspaceId}-${format === "notes_zip" ? "notes.zip" : "chats.json"}`,
            format
          },
          toolEvent: { name: toolCall.name, status: "已提供瀏覽器下載" }
        };
      }
      case "propose_note_edit": {
        const result = await invoke<{
          proposal: Record<string, unknown>;
          sources: Array<Record<string, unknown>>;
          usage: NonNullable<NativeToolResult["usage"]>;
        }>("native_note_proposal", {
          conversationId,
          requestId: payload.requestId,
          toolCallId: payload.toolCallId,
          instruction: args.instruction,
          target: args.target ?? ""
        });
        return {
          content: jsonResult(result.proposal),
          sources: result.sources,
          proposal: result.proposal,
          usage: result.usage,
          toolEvent: { name: toolCall.name, status: "已建立提案" }
        };
      }
      case "preview_import":
      {
        const prepared = await prepareNativeAgentImport(payload, args);
        return { content: jsonResult({
          fileName: prepared.handoff.fileName,
          fileHash: prepared.handoff.fileHash,
          totalBytes: prepared.handoff.summary.totalBytes,
          files: prepared.plan.actions.map(({ path, action, version }) => ({ path, action, version })),
          conflicts: prepared.plan.expectedConflicts,
          wikiBlockedPaths: prepared.plan.wikiBlockedPaths,
          skippedUnsupported: prepared.handoff.summary.skippedUnsupported
        }), toolEvent: { name: toolCall.name, status: "已預覽 ZIP 路徑與衝突", detail: prepared.handoff.fileName } };
      }
      case "import_notes": {
        const result = await commitNativeAgentImport(payload, args);
        return { content: jsonResult(result), stateChanged: result.imported + result.replaced > 0,
          toolEvent: { name: toolCall.name, status: "匯入完成", detail: `${result.imported} 新增、${result.replaced} 覆寫、${result.skipped} 略過` } };
      }
      default:
        return { content: `不支援工具 ${toolCall.name}。`, toolEvent: { name: toolCall.name, status: "不支援" } };
    }
  } catch (cause) {
    return {
      content: jsonResult({ error: cause instanceof Error ? cause.message : "工具失敗；未回報成功。" }),
      toolEvent: { name: toolCall.name, status: "失敗" }
    };
  }
}

export async function handleNativeToolCall(payload: NativeToolCall) {
  let result: NativeToolResult;
  try {
    result = await dispatchTool(payload);
  } catch (cause) {
    result = {
      content: cause instanceof Error ? cause.message : "工具未執行。",
      toolEvent: { name: payload.toolCall.name, status: "失敗" }
    };
  }
  await invoke("native_tool_result", {
    requestId: payload.requestId,
    toolCallId: payload.toolCallId,
    result
  });
}
