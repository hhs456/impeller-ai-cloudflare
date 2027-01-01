import type { Note } from "./types";

export type AffectedWikiLink = { id: string; path: string; target: string; title?: string;
  status?: "invalid" | "missing" | "ambiguous" | "redirected" };
export type AliasNameConflict = { alias: string; path: string; reason: "self_title" | "other_title" | "other_alias" };
export type NoteWriteErrorCode = "alias_name_conflict" | "wiki_link_impact" | "note_version_conflict" | "wiki_snapshot_changed"
  | "invalid_alias_metadata" | "note_path_conflict" | "wiki_snapshot_limit" | "wiki_snapshot_unavailable";

export interface ApiTransport {
  request(path: string, init?: RequestInit): Promise<Response>;
}

let apiTransport: ApiTransport = {
  async request() { throw new Error("本機服務尚未就緒。"); }
};

export function setApiTransport(transport: ApiTransport) {
  const previous = apiTransport;
  apiTransport = transport;
  return () => {
    if (apiTransport === transport) apiTransport = previous;
  };
}

export function apiResponse(path: string, init?: RequestInit) {
  return apiTransport.request(path, init);
}

export class ApiError extends Error {
  status?: number;
  current?: Note;

  constructor(message: string, status?: number, current?: Note,
    readonly affectedLinks?: AffectedWikiLink[], readonly hasMore?: boolean,
    readonly code?: NoteWriteErrorCode, readonly nameConflicts?: AliasNameConflict[]) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.current = current;
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await apiResponse(path, {
      ...init,
      redirect: "manual",
      headers: { ...(init?.body instanceof FormData ? {} : { "content-type": "application/json" }), ...init?.headers }
    });
  } catch {
    throw new ApiError("無法連接本機服務，請重新開啟應用程式。");
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as {
      error?: string; current?: Note; affectedLinks?: AffectedWikiLink[]; hasMore?: boolean;
      code?: NoteWriteErrorCode; nameConflicts?: AliasNameConflict[];
    };
    const message = payload.error ?? `請求失敗 (${response.status})`;
    throw new ApiError(message, response.status, payload.current, payload.affectedLinks, payload.hasMore, payload.code, payload.nameConflicts);
  }

  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new ApiError("本機服務回傳的資料格式不正確。");
  }

  return response.json() as Promise<T>;
}

export async function deleteNoteRequest(noteId: string) {
  const path = `/api/notes/${encodeURIComponent(noteId)}`;
  const remove = () => api<{ ok: true }>(path, { method: "DELETE" });
  try {
    return await remove();
  } catch (cause) {
    if (!(cause instanceof ApiError) || cause.status !== 503 || cause.message !== "請求失敗 (503)") throw cause;
  }

  await new Promise((resolve) => setTimeout(resolve, 300));
  try {
    return await remove();
  } catch (cause) {
    // A gateway may return 503 after the first delete already committed.
    if (cause instanceof ApiError && cause.status === 404) return { ok: true as const };
    throw cause;
  }
}

export async function saveNoteRequest(noteId: string, candidate: { body: string; version: number; path?: string }, currentPath: string) {
  const path = `/api/notes/${encodeURIComponent(noteId)}`;
  const save = () => api<{ note: Note }>(path, { method: "PUT", body: JSON.stringify(candidate) });
  try {
    return await save();
  } catch (cause) {
    if (!(cause instanceof ApiError) || cause.status !== 503 || cause.message !== "請求失敗 (503)") throw cause;
  }

  await new Promise((resolve) => setTimeout(resolve, 300));
  try {
    return await save();
  } catch (cause) {
    const expectedPath = candidate.path ?? currentPath;
    if (cause instanceof ApiError && cause.code === "note_version_conflict" && cause.current
      && cause.current.body === candidate.body && cause.current.path === expectedPath) {
      return { note: cause.current };
    }
    throw cause;
  }
}

export async function downloadFile(path: string, fallbackName: string) {
  const response = await apiResponse(path);
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new ApiError(typeof detail?.error === "string" ? detail.error : "匯出失敗，請稍後重試。", response.status);
  }
  if (response.headers.get("content-type")?.includes("text/html")) throw new ApiError("匯出檔案格式不正確。");
  const { invoke } = await import("@tauri-apps/api/core");
  const ext = path.includes("export.zip") ? "zip" : path.includes("format=markdown") ? "md" : "json";
  const name = (fallbackName.replace(/\.[^.]*$/, "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 150) || "export") + "." + ext;
  const saved = await invoke<boolean>("save_export", new Uint8Array(await response.arrayBuffer()), { headers: { "x-export-name": name } });
  return saved ? "已儲存匯出檔案" : "已取消匯出";
}
