import { vectors } from "./vector-cache";

// Dedicated private Worker. The bucket is never exposed to the WebView.
interface Env {
  SYNC: R2Bucket;
  DATASET: string;
  DEVICE_TOKENS: string;
}
type Entry = { id: string; hash: string; size: number };
const maxBytes = 64 * 1024 * 1024;
const deny = (status: number) => new Response(null, { status });
const reply = (cursor: string | null) => Response.json({ cursor }, { headers: { "cache-control": "no-store" } });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const bearer = request.headers.get("Authorization") ?? "";
    const tokens = (env.DEVICE_TOKENS ?? "").split(",").map(t => t.trim()).filter(t => /^[a-zA-Z0-9_-]{43,128}$/.test(t));
    if (!tokens.some(t => bearer === "Bearer " + t)) return deny(401);
    const url = new URL(request.url);
    if (!env.DATASET || url.searchParams.get("dataset") !== env.DATASET) return deny(403);
    const prefix = "v1/" + encodeURIComponent(env.DATASET) + "/";
    if (url.pathname.startsWith("/vectors/")) {
      return vectors(request, url, env.SYNC, prefix + "vectors/v1/");
    }
    const key = prefix + "chain";
    const index = await env.SYNC.get(key);
    const chain = index ? await index.json<Entry[]>() : [];
    const head = chain.at(-1)?.id ?? null;
    const id = url.searchParams.get("id");
    if (request.method === "GET" && url.pathname === "/head") return reply(head);
    if (!id || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) return deny(400);
    const entry = chain.find(item => item.id === id);
    if (request.method === "GET" && url.pathname === "/receipt") return reply(entry?.id ?? null);
    if (request.method === "GET" && url.pathname === "/fetch") {
      if (!entry) return deny(404);
      const data = await env.SYNC.get(prefix + entry.hash);
      if (!data || data.size !== entry.size) return deny(502);
      return new Response(data.body, { headers: { "cache-control": "no-store", "x-bundle-sha256": entry.hash } });
    }
    if (request.method !== "POST" || url.pathname !== "/commit") return deny(404);
    if (url.searchParams.get("parent") !== head || entry) return deny(409);
    const length = Number(request.headers.get("content-length"));
    if (!Number.isSafeInteger(length) || length < 1 || length > maxBytes) return deny(413);
    if (chain.length >= 16384 || chain.reduce((n, e) => n + e.size, length) > 8 * 1024 ** 3) return deny(507);
    const data = await request.arrayBuffer();
    if (data.byteLength !== length) return deny(400);
    const digest = await crypto.subtle.digest("SHA-256", data);
    const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    await env.SYNC.put(prefix + hash, data, { sha256: digest, onlyIf: { etagDoesNotMatch: "*" } });
    chain.push({ id, hash, size: length });
    const saved = await env.SYNC.put(key, JSON.stringify(chain), {
      onlyIf: index ? { etagMatches: index.etag } : { etagDoesNotMatch: "*" }
    });
    return saved ? reply(id) : deny(409);
  }
};
