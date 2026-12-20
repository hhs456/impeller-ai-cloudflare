import { noteTagKey, parseNoteHashtagOccurrences, parseNoteMarkdown } from "../../shared/note-markdown";

export type NativeTagNote = { id: string; version: number; title: string; path: string; body: string };
export type NativeTagPage = { id: string; version: number; description_md: string };

export function buildNativeTagIndexPayload(notes: readonly NativeTagNote[], tagPages: readonly NativeTagPage[] = []) {
  return {
    notes: notes.map((note) => {
      const groups = new Map<string, { key: string; label: string; occurrences: number }>();
      for (const token of parseNoteHashtagOccurrences(note.body)) {
        const group = groups.get(token.key);
        if (group) group.occurrences++;
        else groups.set(token.key, { key: token.key, label: token.label, occurrences: 1 });
      }
      const names = new Map<string, { key: string; label: string }>();
      for (const label of [note.title, ...parseNoteMarkdown(note.body).aliases]) {
        const key = noteTagKey(label);
        if (key && !names.has(key)) names.set(key, { key, label });
      }
      return { id: note.id, version: note.version, tags: [...groups.values()], names: [...names.values()] };
    }),
    tagPages: tagPages.map((page) => {
      const groups = new Map<string, { key: string; label: string; occurrences: number }>();
      for (const token of parseNoteHashtagOccurrences(page.description_md)) {
        const current = groups.get(token.key);
        if (current) current.occurrences++;
        else groups.set(token.key, { key: token.key, label: token.label, occurrences: 1 });
      }
      return { id: page.id, version: page.version, tags: [...groups.values()] };
    })
  };
}

export async function syncNativeTagIndex(
  workspaceId: string,
  request: (path: string, init?: RequestInit) => Promise<Response>
) {
  const workspace = encodeURIComponent(workspaceId);
  const status = await request(`/api/workspaces/${workspace}/tag-index-status`);
  if (!status.ok) return status;
  const current = await status.json() as { status: "pending" | "ready" | "failed" };
  if (current.status === "ready") return status;
  const [snapshot, tagSnapshot] = await Promise.all([
    request(`/api/workspaces/${workspace}/wiki-snapshot`),
    request(`/api/workspaces/${workspace}/tag-pages-snapshot`)
  ]);
  if (!snapshot.ok) return snapshot;
  if (!tagSnapshot.ok) return tagSnapshot;
  const { notes } = await snapshot.json() as { notes: NativeTagNote[] };
  const { tagPages } = await tagSnapshot.json() as { tagPages: NativeTagPage[] };
  return request(`/api/workspaces/${workspace}/tag-index`, {
    method: "POST",
    body: JSON.stringify(buildNativeTagIndexPayload(notes, tagPages))
  });
}

async function tagRewritePreview(
  workspaceId: string,
  tagId: string,
  alias: unknown,
  request: (path: string, init?: RequestInit) => Promise<Response>
) {
  const workspace = encodeURIComponent(workspaceId);
  const tagPath = `/api/workspaces/${workspace}/tags/${encodeURIComponent(tagId)}`;
  const key = typeof alias === "string" ? noteTagKey(alias) : null;
  if (!key) return Response.json({ error: "別名格式錯誤。" }, { status: 400 });
  const [tagResponse, snapshotResponse, indexResponse] = await Promise.all([
    request(tagPath), request(`/api/workspaces/${workspace}/wiki-snapshot`),
    request(`/api/workspaces/${workspace}/tag-index-status`)
  ]);
  if (!tagResponse.ok) return tagResponse;
  if (!snapshotResponse.ok) return snapshotResponse;
  if (!indexResponse.ok) return indexResponse;
  const index = await indexResponse.json() as { status: string };
  if (index.status !== "ready") return Response.json({ error: "標籤索引整理中，完成後才能安全改寫。" }, { status: 503 });
  const { tag } = await tagResponse.json() as { tag: { id: string; name: string; version: number; aliases: string[] } };
  const aliasName = tag.aliases.find((name) => noteTagKey(name) === key);
  if (!aliasName) return Response.json({ error: "找不到標籤或別名。" }, { status: 404 });
  if (noteTagKey(tag.name) === key) return Response.json({ error: "正名不能改寫為自身。" }, { status: 409 });
  const { notes } = await snapshotResponse.json() as { notes: NativeTagNote[] };
  const changes: Array<Record<string, unknown>> = [];
  const unsafe: Array<Record<string, unknown>> = [];
  for (const note of notes) {
    const tokens = parseNoteHashtagOccurrences(note.body).filter((token) => token.key === key);
    if (!tokens.length) continue;
    const labels = [...new Set(tokens.map((token) => token.label))];
    if (tokens.some((token) => !token.safeToRewrite)) {
      unsafe.push({ id: note.id, path: note.path, title: note.title, occurrences: tokens.length, labels });
      continue;
    }
    let after = note.body;
    for (const token of [...tokens].sort((a, b) => b.start - a.start)) {
      after = `${after.slice(0, token.start)}#${tag.name}${after.slice(token.end)}`;
    }
    const beforeTokens = parseNoteHashtagOccurrences(note.body).map(({ key: tokenKey, label }) => ({ key: tokenKey, label: tokenKey === key ? tag.name : label }));
    const afterTokens = parseNoteHashtagOccurrences(after).map(({ key: tokenKey, label }) => ({ key: tokenKey, label }));
    const beforeLinks = parseNoteMarkdown(note.body).links.map(({ target, label }) => [target, label]);
    const afterLinks = parseNoteMarkdown(after).links.map(({ target, label }) => [target, label]);
    if (JSON.stringify(beforeTokens) !== JSON.stringify(afterTokens) || JSON.stringify(beforeLinks) !== JSON.stringify(afterLinks)) {
      unsafe.push({ id: note.id, path: note.path, title: note.title, occurrences: tokens.length, labels });
      continue;
    }
    const diffs = tokens.slice(0, 3).map((token) => {
      const start = Math.max(note.body.lastIndexOf("\n", token.start - 1), note.body.lastIndexOf("\r", token.start - 1)) + 1;
      const end = [note.body.indexOf("\n", token.end), note.body.indexOf("\r", token.end)].filter((value) => value >= 0).sort((a, b) => a - b)[0] ?? note.body.length;
      const before = note.body.slice(start, end);
      return { before, after: before.replace(`#${token.label}`, `#${tag.name}`) };
    });
    changes.push({ id: note.id, path: note.path, title: note.title, version: note.version,
      occurrences: tokens.length, labels, before: note.body, after, diffs });
  }
  if (unsafe.length) return Response.json({ error: "含有無法安全改寫的 Markdown 標籤位置；請保留別名或手動處理。", unsafe }, { status: 409 });
  if (changes.length > 20) return Response.json({ error: "超出單次安全改寫上限。", count: changes.length }, { status: 409 });
  const payloadBytes = changes.reduce((sum, change) => sum + new TextEncoder().encode(String(change.before)).byteLength + new TextEncoder().encode(String(change.after)).byteLength, 0);
  if (payloadBytes > 2 * 1024 * 1024) return Response.json({ error: "改寫內容超出安全上限。", count: changes.length }, { status: 409 });
  const serialized = JSON.stringify(notes.map(({ id, version, body }) => [id, version, body]));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized));
  const fingerprint = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return Response.json({ status: "ready", tag, alias: aliasName, primary: tag.name,
    useCount: changes.length, totalOccurrences: changes.reduce((sum, item) => sum + Number(item.occurrences), 0), fingerprint, changes });
}

export async function handleNativeTagRewrite(
  path: string,
  init: RequestInit | undefined,
  request: (path: string, init?: RequestInit) => Promise<Response>
) {
  const match = path.match(/^\/api\/workspaces\/([^/]+)\/tags\/([^/]+)\/(rewrite-preview|rewrite)$/);
  if (!match) return null;
  let workspaceId: string;
  let tagId: string;
  try { workspaceId = decodeURIComponent(match[1]!); tagId = decodeURIComponent(match[2]!); }
  catch { return Response.json({ error: "找不到標籤。" }, { status: 404 }); }
  let input: Record<string, unknown>;
  try { input = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>; }
  catch { return Response.json({ error: "標籤批次改寫提交格式錯誤。" }, { status: 400 }); }
  const sync = await syncNativeTagIndex(workspaceId, request);
  if (!sync.ok) return sync;
  const preview = await tagRewritePreview(workspaceId, tagId, input.alias, request);
  if (match[3] === "rewrite-preview" || !preview.ok) return preview;
  const result = await preview.clone().json() as { status?: string; tag?: { version?: number }; fingerprint?: string; changes?: Array<Record<string, unknown>> };
  if (!Number.isInteger(input.version) || result.tag?.version !== input.version || result.fingerprint !== input.fingerprint) {
    return Response.json({ error: "工作區或標籤在預覽後已變更，請重新預覽。" }, { status: 409 });
  }
  const workspace = encodeURIComponent(workspaceId);
  const snapshotResponse = await request(`/api/workspaces/${workspace}/wiki-snapshot`);
  if (!snapshotResponse.ok) return snapshotResponse;
  const { notes } = await snapshotResponse.json() as { notes: NativeTagNote[] };
  const commit = await request(`/api/workspaces/${workspace}/tag-rewrite`, {
    method: "POST",
    body: JSON.stringify({ tagId, version: input.version, fingerprint: input.fingerprint,
      snapshot: notes.map(({ id, version }) => ({ id, version })), changes: result.changes?.map(({ id, version, before, after }) => ({ id, version, before, after })) ?? [] })
  });
  if (!commit.ok) return commit;
  const indexed = await syncNativeTagIndex(workspaceId, request);
  if (indexed.ok) return commit;
  const committed = await commit.json() as Record<string, unknown>;
  return Response.json({ ...committed, indexStatus: "pending" });
}
