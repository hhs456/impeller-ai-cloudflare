import { budget, write, type BudgetEnv } from "./storage-budget";
export { StorageBudget } from "./storage-budget";
import { vectors } from "./vector-cache";

// Dedicated private Worker. The bucket is never exposed to the WebView.
interface Env extends BudgetEnv {
  SYNC: R2Bucket;
  DATASET: string;
  DEVICE_TOKENS: string;
  FILE_ACCESS?: string;
  // Optional physical location for distinct deployments sharing a bucket.
  R2_BUCKET_NAME?: string;
}
import { prefixEntries, publish, windowPlan } from "./checkpoint";
import { compact, fetchPacked, type Entry } from "./history-pack";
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
    // Each deployment is one private dataset. Optional token scopes can restrict file access further.
    let scopes: string[] = ["*"];
    if (env.FILE_ACCESS) {
      const fingerprint = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(bearer.slice(7)))),
        b => b.toString(16).padStart(2,"0")).join("");
      const acl = JSON.parse(env.FILE_ACCESS);
      scopes = Array.isArray(acl[fingerprint]) ? acl[fingerprint] : [];
    }
    // Bundles are opaque and dataset-wide. Scoped credentials are read-only file readers.
    if (!scopes.includes("*") && !(request.method==="GET" && ["/files/check","/files/object"].includes(url.pathname))) return deny(403);
    if (url.pathname === "/usage" && request.method === "GET") return budget(env).fetch("https://budget/usage");
    if (url.pathname === "/policy" && request.method === "POST") {
      if (!scopes.includes("*")) return deny(403);
      const percent = url.searchParams.get("id") ?? "";
      if (!/^\d{1,4}$/.test(percent)) return deny(400);
      return budget(env).fetch("https://budget/policy?percent="+percent, {method:"POST",
        headers:{"x-policy-version":request.headers.get("x-policy-version") ?? "", "x-confirm-policy":request.headers.get("x-confirm-policy") ?? ""}});
    }
    if (url.pathname === "/objects/retire") {
      if (request.method !== "DELETE") return deny(405);
      const parts = (url.searchParams.get("id") ?? "").match(/^(init_[a-f0-9]{64})\/([a-f0-9]{64})$/);
      if (!parts) return deny(400);
      const key = prefix + "bootstrap/v1/" + parts[2];
      return budget(env).fetch("https://budget/retire-part?key="+encodeURIComponent(key), {
        method:"DELETE", headers:{"x-root":parts[1]}
      });
    }
    if (url.pathname === "/objects/check") {
      if (request.method !== "GET") return deny(405);
      const ids = (url.searchParams.get("id") ?? "").split(",");
      if (ids.length > 32 || ids.some(id => !/^snapshot\/[a-f0-9]{64}$/.test(id))) return deny(400);
      // Presence is only a scheduling hint. Clients still verify the actual bytes.
      const present: boolean[] = [];
      for (let i = 0; i < ids.length; i += 4) {
        present.push(...await Promise.all(ids.slice(i, i + 4).map(async id =>
          (await env.SYNC.head(prefix + "bootstrap/v1/" + id.slice(9))) !== null)));
      }
      return Response.json(present, {headers:{"cache-control":"no-store"}});
    }
    if (url.pathname === "/bootstrap/object" || url.pathname === "/objects/content") {
      const name = url.searchParams.get("id") ?? "";
      const id = url.pathname === "/bootstrap/object" ? name : name.startsWith("snapshot/") ? name.slice(9) : "";
      if (!/^[a-f0-9]{64}$/.test(id)) return deny(400);
      const key = prefix + "bootstrap/v1/" + id;
      if (request.method === "GET") {
        const obj = await env.SYNC.get(key);
        return obj ? new Response(obj.body, {headers:{"cache-control":"no-store","content-length":String(obj.size)}}) : deny(404);
      }
      if (request.method !== "PUT") return deny(405);
      const n = Number(request.headers.get("content-length"));
      if (!Number.isSafeInteger(n) || n < 1 || n > 4194304) return deny(413);
      const body = await request.arrayBuffer();
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",body)), b=>b.toString(16).padStart(2,"0")).join("");
      if (n !== body.byteLength || hash !== id) return deny(400);
      const result = await write(env,key,body);
      return result.ok || result.status === 412 ? deny(200) : result;
    }
    if (url.pathname === "/files/object" || url.pathname === "/files/check") {
      const id = url.searchParams.get("id") ?? "";
      if (!/^[a-zA-Z0-9_-]{1,100}\/[a-f0-9-]{36}\/[a-f0-9]{64}$/.test(id)) return deny(400);
      if (!scopes.includes("*") && !scopes.includes(id.split("/")[0])) return deny(403);
      const objectKey = prefix+"files/v1/"+id;
      if (url.pathname === "/files/check") {
        if (request.method !== "GET") return deny(405);
        const existing = await env.SYNC.head(objectKey);
        return Response.json({present: !!existing}, {headers:{"cache-control":"no-store"}});
      }
      if (request.method === "GET") {
        const obj = await env.SYNC.get(objectKey);
        return obj ? new Response(obj.body,{headers:{"cache-control":"no-store","content-length":String(obj.size)}}) : deny(404);
      }
      if (request.method === "DELETE") return budget(env).fetch("https://budget/write?key="+encodeURIComponent(objectKey),{method:"DELETE"});
      if (request.method === "PUT") {
        const n=Number(request.headers.get("content-length"));
        if (!Number.isSafeInteger(n)||n<1||n>30000000) return deny(413);
        const body=await request.arrayBuffer();
        const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",body)),b=>b.toString(16).padStart(2,"0")).join("");
        if (n!==body.byteLength || digest!==id.split("/")[2]) return deny(400);
        const result=await write(env,objectKey,body);
        return result.ok || result.status===412 ? deny(200):result;
      }
      return deny(405);
    }
    if (url.pathname.startsWith("/vectors/")) {
      return vectors(request, url, env.SYNC, prefix + "vectors/v1/", (key, body) => write(env,key,body));
    }
    const key = prefix + "chain";
    const index = await env.SYNC.get(key);
    const chain = index ? await index.json<Entry[]>() : [];
    const id = url.searchParams.get("id");
    if (url.pathname==="/window" && request.method==="GET")
      return windowPlan(env,prefix,chain,id,true);
    if (url.pathname==="/window-all" && request.method==="GET")
      return windowPlan(env,prefix,chain,id,false);
    if (url.pathname==="/checkpoint"){
      if (!index) return deny(409);
      if (request.method==="POST") return publish(request,env,prefix,chain,index.etag,id);
      const first=chain[0], base=first?.baseline;
      if (request.method!=="GET" || !base || first?.id!==id) return deny(409);
      const data=await env.SYNC.get(prefix+"baselines/state/"+base.hash);
      if (!data || data.size!==base.size) return deny(502);
      return new Response(data.body,{headers:{"cache-control":"no-store","x-bundle-sha256":base.hash,"content-length":String(base.size)}});
    }
    if (url.pathname==="/pack-plan" && request.method==="GET" || url.pathname==="/pack-submit" && request.method==="POST") {
      return compact(env,prefix,chain,index?.etag ?? "",null,request);
    }
    if (url.pathname === "/compact") {
      if (!index) return Response.json({count:0,before:0,after:0});
      if (request.method !== "GET" && request.method !== "POST") return deny(405);
      const token = request.method === "POST" ? request.headers.get("x-confirm-compact") ?? "" : null;
      return compact(env,prefix,chain,index.etag,token);
    }
    const head = chain.at(-1)?.id ?? null;
    if (request.method === "GET" && url.pathname === "/head") {
      // A namespace identifies aliases of this Worker even in exclusive mode.
      const location = env.R2_ACCOUNT_ID && env.R2_BUCKET_NAME
        ? ["bucket",env.R2_ACCOUNT_ID,env.R2_BUCKET_NAME,prefix]
        : ["coordinator",String(env.CAPACITY.idFromName("account")),prefix];
      const digest = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(location)));
      const locationId = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("");
      return Response.json({cursor:head,protocol:2,windows:true,bootstrap:1,objects:1,retireParts:1,localPacks:1,locationId},{headers:{"cache-control":"no-store"}});
    }
    if (!id || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) return deny(400);
    const entry = chain.find(item => item.id === id) ??
      (await prefixEntries(env,prefix,chain)).find(item=>item.id===id);
    if (request.method==="GET" && url.pathname==="/pack-receipt")
      return Response.json({pack:entry?.pack ?? null},{headers:{"cache-control":"no-store"}});
    if (request.method === "GET" && url.pathname === "/receipt") return reply(entry?.id ?? null);
    if (request.method === "GET" && (url.pathname === "/fetch" || url.pathname === "/raw")) {
      if (!entry) return deny(404);
      if (entry.pack && url.pathname==="/raw") {
        const obj=await env.SYNC.get(prefix+"packs/"+entry.pack);
        if (!obj || obj.size>4194304) return deny(502);
        const {id,hash,size,pack,offset}=entry;
        return new Response(obj.body,{headers:{"cache-control":"no-store","x-pack-entry":JSON.stringify({id,hash,size,pack,offset}),"content-length":String(obj.size)}});
      }
      if (entry.pack) return fetchPacked(env,prefix,entry);
      const data = await env.SYNC.get(prefix + entry.hash);
      if (!data || data.size !== entry.size) return deny(502);
      return new Response(data.body, { headers: { "cache-control": "no-store", "x-bundle-sha256": entry.hash, "content-length":String(data.size) } });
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
    // The coordinator checks the index precondition and reserves both writes together.
    const result = await budget(env).fetch("https://budget/commit?key="+encodeURIComponent(key)+"&id="+id+"&hash="+hash,{
      method:"PUT", body:data, headers:{"x-length":String(length),...(index?{"if-match":index.etag}:{})}
    });
    return result.ok ? reply(id) : result.status===412 ? deny(409) : result;
  }
};
