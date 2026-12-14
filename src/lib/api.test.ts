import { afterEach, describe, expect, it, vi } from "vitest";
import { api, restartAccessSession } from "./api";

describe("api Access redirects", () => {
  afterEach(() => vi.unstubAllGlobals());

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
});
