import { describe, expect, it, vi } from "vitest";
import worker from "./public-page";

function createEnv(status = 200) {
  const fetch = vi.fn(async (_request: Request) => new Response("public page", { status }));
  return { env: { ASSETS: { fetch } as unknown as Fetcher }, fetch };
}

describe("public landing worker", () => {
  it("serves the shared landing app at the root with restrictive headers", async () => {
    const { env, fetch } = createEnv();
    const response = await worker.fetch(new Request("https://public.example/"), env);

    expect(fetch).toHaveBeenCalledOnce();
    expect(new URL(fetch.mock.calls[0]![0].url).pathname).toBe("/");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(response.headers.get("content-security-policy")).toContain("connect-src 'none'");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("does not expose an API and leaves unknown paths as asset misses", async () => {
    const { env, fetch } = createEnv(404);
    const response = await worker.fetch(new Request("https://public.example/api/bootstrap"), env);

    expect(fetch).toHaveBeenCalledOnce();
    expect(response.status).toBe(404);
    expect(response.headers.has("content-security-policy")).toBe(false);
  });
});
