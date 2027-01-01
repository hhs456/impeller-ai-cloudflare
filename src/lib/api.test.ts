import { afterEach, describe, expect, it, vi } from "vitest";
import { api, deleteNoteRequest, downloadFile, setApiTransport } from "./api";

describe("native API", () => {
  let restoreTransport: (() => void) | undefined;
  afterEach(() => {
    restoreTransport?.();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("does not fall back to fetch without a native transport", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(api("/api/bootstrap")).rejects.toThrow("無法連接本機服務");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("preserves provider errors without redirecting or clearing local state", async () => {
    restoreTransport = setApiTransport({ request: async () => Response.json({error:"需重新授權"}, {status:401}) });
    await expect(api("/api/test")).rejects.toMatchObject({status:401, message:"需重新授權"});
    await expect(downloadFile("/api/export", "test.zip")).rejects.toThrow("需重新授權");
  });

  it("retries a note delete once after an unstructured 503", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    restoreTransport = setApiTransport({ request: fetchMock });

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
    restoreTransport = setApiTransport({ request: fetchMock });

    const result = deleteNoteRequest("note-1");
    await vi.advanceTimersByTimeAsync(300);

    await expect(result).resolves.toEqual({ ok: true });
  });

  it("does not retry a structured 503 with a specific server error", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ error: "Wiki 索引尚未就緒。" }, { status: 503 }));
    restoreTransport = setApiTransport({ request: fetchMock });

    await expect(deleteNoteRequest("note-1")).rejects.toMatchObject({
      message: "Wiki 索引尚未就緒。", status: 503
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("原生匯出傳送完整位元組，區分儲存、取消及失敗", async () => {
    const invoke = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("儲存失敗"));
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
    const data = new Uint8Array([0, 255, 1]);
    restoreTransport = setApiTransport({ request: async () => new Response(data) });
    expect(await downloadFile("/api/workspaces/a/export.zip", "notes.zip")).toBe("已儲存匯出檔案");
    expect(invoke).toHaveBeenCalledWith("save_export", data, { headers: { "x-export-name": "notes.zip" } });
    expect(await downloadFile("/api/conversations/c/export?format=markdown", "chat.md")).toBe("已取消匯出");
    await expect(downloadFile("/api/workspaces/a/chats.json", "chat.json")).rejects.toThrow("儲存失敗");
  });

});
