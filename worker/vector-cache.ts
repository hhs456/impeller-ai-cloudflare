const deny = (status: number) => new Response(null, { status });
const limit = 1024 * 1024;
const valid = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{128}$/.test(id);

export async function vectors(request: Request, url: URL, bucket: R2Bucket, prefix: string, save?: (key: string, data: Uint8Array) => Promise<Response>) {
  const key = (id: string) => prefix + id.slice(0, 64) + "/" + id.slice(64) + ".bin";
  const length = Number(request.headers.get("content-length"));
  if (request.method === "POST" && url.pathname === "/vectors/check") {
    if (!Number.isSafeInteger(length) || length < 1 || length > 8192) return deny(413);
    const ids = await request.json().catch(() => null);
    if (!Array.isArray(ids) || !ids.length || ids.length > 32 || !ids.every(valid)) return deny(400);
    return Response.json(await Promise.all(ids.map(async id => !!await bucket.head(key(id)))),
      { headers: { "cache-control": "no-store" } });
  }
  const id = url.searchParams.get("id");
  if (url.pathname !== "/vectors/object" || !valid(id)) return deny(400);
  if (request.method === "GET") {
    const data = await bucket.get(key(id));
    if (!data) return deny(404);
    if (data.size > limit) return deny(413);
    return new Response(data.body, { headers: { "cache-control": "no-store" } });
  }
  if (request.method !== "PUT") return deny(405);
  if (!Number.isSafeInteger(length) || length > limit || length < 212) return deny(413);
  const data = new Uint8Array(await request.arrayBuffer());
  const view = new DataView(data.buffer);
  if (data.length !== length || new TextDecoder().decode(data.subarray(0, 132)) !== "IV01" + id) return deny(400);
  const width = view.getUint32(132, true), count = view.getUint32(136, true);
  if (width < 2 || width > 4096 || count < 1 || count > 32 || length !== 172 + count * (32 + width * 4)) return deny(400);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data.subarray(0, -32)));
  if (!hash.every((v, i) => v === data[length - 32 + i])) return deny(400);
  if (save) {
    const result = await save(key(id), data);
    if (!result.ok && result.status !== 412) return result;
  } else await bucket.put(key(id), data, { onlyIf: { etagDoesNotMatch: "*" } });
  return new Response(null, { status: 200 });
}
