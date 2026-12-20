import { invoke } from "@tauri-apps/api/core";
import { nativeWikiBacklinks, type NativeWikiNote } from "./native-wiki";
import { setApiTransport } from "./api";

type NativeReply = { status: number; body: unknown };

async function localRequest(path: string, init?: RequestInit) {
  try {
    const reply = await invoke<NativeReply>("local_api_request", {
      path,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : null
    });
    return Response.json(reply.body, { status: reply.status });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "原生本機資料服務無法使用。";
    return Response.json({ error: message }, { status: 500 });
  }
}

async function loadBacklinks(path: string) {
  const match = path.match(/^\/api\/notes\/([^/?]+)\/backlinks(?:\?.*)?$/);
  if (!match) return null;

  let noteId: string;
  try {
    noteId = decodeURIComponent(match[1]!);
  } catch {
    return Response.json({ error: "找不到筆記。" }, { status: 404 });
  }
  const noteResponse = await localRequest(`/api/notes/${encodeURIComponent(noteId)}`);
  if (!noteResponse.ok) return noteResponse;
  const { note } = await noteResponse.json() as { note: NativeWikiNote & { workspace_id: string } };

  const notesResponse = await localRequest(`/api/workspaces/${encodeURIComponent(note.workspace_id)}/wiki-snapshot`);
  if (!notesResponse.ok) return notesResponse;
  const { notes } = await notesResponse.json() as { notes: NativeWikiNote[] };
  const result = nativeWikiBacklinks(notes, noteId);
  if (result.status === "limit") {
    return Response.json({ error: "工作區筆記超出 Wiki 連結檢查上限（500 篇或正文合計 1 MiB）。" }, { status: 503 });
  }
  if (result.status === "changed") {
    return Response.json({ error: "工作區筆記在 Wiki 連結檢查期間已變更，請重新載入後再試。" }, { status: 409 });
  }
  return Response.json({ backlinks: result.backlinks });
}

setApiTransport({
  async request(path, init) {
    if ((init?.method ?? "GET").toUpperCase() === "GET") {
      const backlinks = await loadBacklinks(path);
      if (backlinks) return backlinks;
    }
    return localRequest(path, init);
  }
});
