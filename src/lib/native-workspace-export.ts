import JSZip from "jszip";
import { apiResponse } from "./api";

type NativeApiError = { error?: string };

async function requestJSON<T>(path: string): Promise<T> {
  const response = await apiResponse(path);
  const value = await response.json().catch(() => ({})) as T & NativeApiError;
  if (!response.ok) throw new Error(value.error ?? "無法完整匯出工作區。");
  return value;
}

function serializeTagPage(tag: { id: string; name: string; aliases: string[]; description_md: string }) {
  const aliases = tag.aliases.length
    ? `tag_aliases: [${tag.aliases.map((alias) => JSON.stringify(alias)).join(", ")}]\n`
    : "tag_aliases: []\n";
  return `---\nkind: impeller-tag\nschema: 1\nid: ${JSON.stringify(tag.id)}\nname: ${JSON.stringify(tag.name)}\n${aliases}---\n${tag.description_md}`;
}

export async function nativeWorkspaceExportResponse(path: string) {
  const match = path.match(/^\/api\/workspaces\/([^/]+)\/export\.zip(?:\?.*)?$/u);
  if (!match) return null;
  let workspaceId: string;
  try { workspaceId = decodeURIComponent(match[1]!); }
  catch { return Response.json({ error: "工作區識別碼格式無效。" }, { status: 400 }); }

  try {
    const selection = new URLSearchParams(path.split("?")[1]).getAll("note");
    const [{ notes: all }, { tags }] = await Promise.all([
      requestJSON<{ notes: Array<{ id: string; path: string; body: string }> }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/notes`),
      selection.length ? {tags:[]} : requestJSON<{ tags: Array<{ id: string; name: string; aliases: string[]; description_md: string }> }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/tags`)
    ]);
    const ids = new Set(selection);
    const notes = ids.size ? all.filter(n=>ids.has(n.id)) : all;
    if (ids.size && notes.length!==ids.size) throw new Error("選取的筆記已變更，請重新選取。");
    if (notes.length > 500 || tags.length > 500) throw new Error("工作區超過 500 個筆記／標籤頁的完整匯出限制。");
    const encoder = new TextEncoder();
    let totalBytes = 0;
    const zip = new JSZip();
    for (const note of notes) {
      const bytes = encoder.encode(note.body).byteLength;
      if (bytes > 2 * 1024 * 1024) throw new Error(`單一筆記超過 2 MiB，未產生截斷匯出檔：${note.path}`);
      totalBytes += bytes;
      zip.file(note.path, note.body);
    }
    for (const tag of tags) {
      if (!tag.name || tag.aliases.length > 64) throw new Error(`標籤頁無法完整匯出：${tag.id}`);
      const content = serializeTagPage(tag);
      const bytes = encoder.encode(content).byteLength;
      if (bytes > 2 * 1024 * 1024) throw new Error(`標籤頁超過 2 MiB，未產生截斷匯出檔：${tag.id}`);
      totalBytes += bytes;
      zip.file(`.impeller/tags/${tag.id}.md`, content);
    }
    if (totalBytes > 25 * 1024 * 1024) throw new Error("筆記與標籤頁合計超過 25 MiB，未產生截斷匯出檔。");
    const data = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    if (data.byteLength > 15 * 1024 * 1024) throw new Error("ZIP 壓縮後超過 15 MiB，無法完整匯出。");
    const body = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    return new Response(body, {
      headers: {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="workspace-${workspaceId}.zip"`,
        "cache-control": "no-store"
      }
    });
  } catch (cause) {
    return Response.json({ error: cause instanceof Error ? cause.message : "工作區匯出失敗。" }, {
      status: 409,
      headers: { "cache-control": "no-store" }
    });
  }
}
