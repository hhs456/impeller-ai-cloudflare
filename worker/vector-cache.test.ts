import { expect, it } from "vitest";
import worker from "./manual-sync";

it("isolates vector objects, validates envelopes and preserves the first upload", async () => {
  const objects = new Map<string, Uint8Array>();
  const token = "a".repeat(43);
  const env = {
    DEVICE_TOKENS: token, DATASET: "test",
    CAPACITY: { idFromName: () => "test", get: () => ({
      async fetch(url: string, init: RequestInit) {
        const key = new URL(url).searchParams.get("key")!;
        if (objects.has(key)) return new Response(null,{status:412});
        objects.set(key,new Uint8Array(await new Request(url,init).arrayBuffer()));
        return new Response(null,{status:201});
      }
    }) } as unknown as DurableObjectNamespace,
    SYNC: {
      head: async (key: string) => objects.has(key) || null,
      get: async (key: string) => {
        const body = objects.get(key);
        return body && { body, size: body.length };
      },
      put: async (key: string, data: Uint8Array, options: R2PutOptions) => {
        expect(options.onlyIf).toEqual({ etagDoesNotMatch: "*" });
        if (!objects.has(key)) objects.set(key, data);
      }
    } as unknown as R2Bucket
  };
  const id = "b".repeat(128);
  const call = (method: string, body?: string | ArrayBuffer, dataset = "test", auth = token) => {
    const path = method === "POST" ? "check" : "object";
    const headers = { Authorization: "Bearer " + auth, "Content-Length": String(typeof body === "string" ? body.length : body?.byteLength ?? 0) };
    return worker.fetch(new Request("https://sync.invalid/vectors/" + path + "?dataset=" + dataset + "&id=" + id,
      { method, headers, body }), env);
  };
  const bytes = new Uint8Array(212);
  bytes.set(new TextEncoder().encode("IV01" + id));
  bytes[132] = 2;
  bytes[136] = 1;
  new DataView(bytes.buffer).setFloat32(172, 1, true);
  const seal = async () => bytes.set(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice(0, -32))), 180);
  expect((await call("GET", undefined, "other")).status).toBe(403);
  expect((await call("GET", undefined, "test", "bad")).status).toBe(401);
  expect((await call("POST", JSON.stringify(Array(33).fill(id)))).status).toBe(400);
  expect(await (await call("POST", JSON.stringify([id]))).json()).toEqual([false]);
  expect((await call("PUT", bytes.buffer)).status).toBe(400);
  await seal();
  const original = bytes.slice();
  expect((await call("PUT", bytes.buffer)).status).toBe(200);
  bytes[140] = 1;
  await seal();
  await call("PUT", bytes.buffer);
  expect(await (await call("POST", JSON.stringify([id]))).json()).toEqual([true]);
  expect(new Uint8Array(await (await call("GET")).arrayBuffer())).toEqual(original);
  expect([...objects.keys()]).toEqual(["v1/test/vectors/v1/" + id.slice(0,64) + "/" + id.slice(64) + ".bin"]);
});
