import { afterEach, describe, expect, it, vi } from "vitest";
import { api, deleteNoteRequest, downloadFile, restartAccessSession, setApiTransport } from "./api";

describe("api Access redirects", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("navigates to Access when fetch receives an opaque redirect", async () => {
    const assign = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue({ type: "opaqueredirect" });
    vi.stubGlobal("window", { location: { pathname: "/", search: "", hash: "", assign } });
    vi.stubGlobal("fetch", fetchMock);

    await expect(api("/api/bootstrap")).rejects.toMatchObject({
      message: "Access 工作階段已過期，正在重新驗證。"
    });

    expect(fetchMock).toHaveBeenCalledWith("/api/bootstrap", expect.objectContaining({ redirect: "manual" }));
    expect(assign).toHaveBeenCalledWith("/api/auth/start?returnTo=%2F");
  });

  it("keeps reporting actual fetch failures as network errors", async () => {
    vi.stubGlobal("window", { location: { pathname: "/", search: "", hash: "", assign: vi.fn() } });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await expect(api("/api/bootstrap")).rejects.toMatchObject({
      message: "無法連線到伺服器。請檢查網路連線，以及瀏覽器是否封鎖此網站的請求。"
    });
  });

  it("routes API requests through the injected transport and restores the previous transport", async () => {
    const request = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    const restore = setApiTransport({ request });

    await expect(api<{ ok: boolean }>("/api/bootstrap")).resolves.toEqual({ ok: true });
    expect(request).toHaveBeenCalledWith("/api/bootstrap", expect.objectContaining({ redirect: "manual" }));

    restore();
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await api("/api/bootstrap");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("retries a note delete once after an unstructured 503", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    const result = deleteNoteRequest("note/1");
    await vi.advanceTimersByTimeAsync(300);

    await expect(result).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/notes/note%2F1", expect.objectContaining({ method: "DELETE" }));
  });

  it("treats a retry 404 as success when the first delete returned 503", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ error: "找不到筆記。" }, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = deleteNoteRequest("note-1");
    await vi.advanceTimersByTimeAsync(300);

    await expect(result).resolves.toEqual({ ok: true });
  });

  it("does not retry a structured 503 with a specific server error", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ error: "Wiki 索引尚未就緒。" }, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(deleteNoteRequest("note-1")).rejects.toMatchObject({
      message: "Wiki 索引尚未就緒。", status: 503
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("clears the current Access app session and returns to the same URL", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: {
      origin: "https://impeller-ai.tinkerpump.workers.dev",
      pathname: "/", search: "?tab=notes", hash: "#recent", assign
    } });

    await restartAccessSession();

    const logoutUrl = new URL(assign.mock.calls[0][0] as string);
    expect(logoutUrl.origin).toBe("https://impeller-ai.tinkerpump.workers.dev");
    expect(logoutUrl.pathname).toBe("/cdn-cgi/access/logout");
    expect(logoutUrl.searchParams.get("returnTo")).toBe("https://impeller-ai.tinkerpump.workers.dev/?tab=notes#recent");
  });

  it("原生匯出傳送完整位元組，區分儲存、取消及失敗", async () => {
    vi.stubEnv("MODE", "native");
    const invoke = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("儲存失敗"));
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
    const data = new Uint8Array([0, 255, 1]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(data)));
    expect(await downloadFile("/api/workspaces/a/export.zip", "notes.zip")).toBe("已儲存匯出檔案");
    expect(invoke).toHaveBeenCalledWith("save_export", data, { headers: { "x-export-name": "notes.zip" } });
    expect(await downloadFile("/api/conversations/c/export?format=markdown", "chat.md")).toBe("已取消匯出");
    await expect(downloadFile("/api/workspaces/a/chats.json", "chat.json")).rejects.toThrow("儲存失敗");
  });

  it("prefers a valid UTF-8 filename* and falls back to the legacy name when decoding fails", async () => {
    const link = { href: "", download: "", click: vi.fn() };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("markdown", { headers: {
        "content-disposition": "attachment; filename=\"conversation.md\"; filename*=UTF-8''%E5%B0%8D%E8%A9%B1.md"
      } }))
      .mockResolvedValueOnce(new Response("json", { headers: {
        "content-disposition": "attachment; filename=\"fallback.json\"; filename*=UTF-8''%E0%A4%A"
      } }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("document", { createElement: () => link });
    vi.stubGlobal("URL", { createObjectURL: () => "blob:test", revokeObjectURL: vi.fn() });

    await downloadFile("/export.md", "default.md");
    expect(link.download).toBe("對話.md");
    await downloadFile("/export.json", "default.json");
    expect(link.download).toBe("fallback.json");
    expect(link.click).toHaveBeenCalledTimes(2);
  });
});
