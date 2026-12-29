import { budget, write, type BudgetEnv } from "./storage-budget";

export type Entry = { baseline?: import("./checkpoint").Baseline; id: string; hash: string; size: number; pack?: string; offset?: number };
const limit = 4 * 1024 * 1024;
const sha = async (bytes: ArrayBuffer) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  x => x.toString(16).padStart(2,"0")).join("");

async function unpack(env: BudgetEnv, key: string, hash: string) {
  const obj = await env.SYNC.get(key);
  if (!obj || obj.size > limit) throw Error("missing pack");
  const compressed = await new Response(obj.body).arrayBuffer();
  if (await sha(compressed) !== hash) throw Error("pack checksum");
  return inflate(compressed);
}

async function inflate(compressed:ArrayBuffer) {
  const stream = new Response(compressed).body!.pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const out = new Uint8Array(limit);
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (size + chunk.value.length > limit) { await reader.cancel(); throw Error("pack overflow"); }
    out.set(chunk.value,size);
    size += chunk.value.length;
  }
  return out.subarray(0,size);
}

export async function fetchPacked(env:BudgetEnv,prefix:string,entry:Entry) {
  if (!entry.pack || entry.offset == null) throw Error("missing offset");
  const data = await unpack(env,prefix+"packs/"+entry.pack,entry.pack);
  const raw = data.slice(entry.offset,entry.offset+entry.size).buffer;
  if (raw.byteLength !== entry.size || await sha(raw) !== entry.hash) throw Error("bundle checksum");
  return new Response(raw,{headers:{"cache-control":"no-store","x-bundle-sha256":entry.hash}});
}

// Preserve every cursor and original byte sequence, including receipts for offline clients.
export async function compact(env:BudgetEnv,prefix:string,entries:Entry[],etag:string,confirmation:string|null, local?:Request) {
  const chosen:Entry[] = [];
  let before = 0;
  for (const e of entries) {
    if (e.pack || e.size > limit) continue;
    if (chosen.length >= 24 || before + e.size > limit) break;
    chosen.push(e);
    before += e.size;
  }
  if (local?.method==="GET") return Response.json({etag,entries:chosen.map(({id,hash,size})=>({id,hash,size}))},{headers:{"cache-control":"no-store"}});
  if (local && (!chosen.length || local.headers.get("x-source-version")!==etag)) return new Response(null,{status:409});
  if (!chosen.length) return Response.json({count:0,before:0,after:0});
  let candidate:ArrayBuffer|undefined;
  if (local) {
    const length=Number(local.headers.get("content-length"));
    if (!(length>0 && length<before)) return new Response(null,{status:400});
    candidate=await local.arrayBuffer();
    if (candidate.byteLength!==length) return new Response(null,{status:400});
  }
  const raw = candidate ? await inflate(candidate).catch(()=>null) : new Uint8Array(before);
  if (!raw || raw.length!==before) return new Response(null,{status:400});
  let offset = 0;
  for (const e of chosen) {
    if (candidate) {
      if (await sha(raw.slice(offset,offset+e.size).buffer)!==e.hash) return new Response(null,{status:400});
      offset+=e.size;
      continue;
    }
    const obj = await env.SYNC.get(prefix+e.hash);
    if (!obj || obj.size !== e.size) return new Response(null,{status:409});
    const bytes = await new Response(obj.body).arrayBuffer();
    if (await sha(bytes) !== e.hash) return new Response(null,{status:502});
    raw.set(new Uint8Array(bytes),offset);
    offset += bytes.byteLength;
  }
  const packed = candidate ?? await new Response(new Response(raw).body!.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const pack = await sha(packed);
  const token = await sha(new TextEncoder().encode(JSON.stringify([prefix,etag,pack])).buffer);
  const prev = new TextEncoder().encode(JSON.stringify(entries)).length;
  offset = 0;
  for (const e of chosen) { e.pack=pack; e.offset=offset; offset+=e.size; }
  const index = JSON.stringify(entries);
  const after = packed.byteLength + new TextEncoder().encode(index).length - prev;
  const preview = {count:chosen.length,before,after,token};
  if (!local && confirmation === null) return Response.json(preview);
  if ((!local && (!confirmation || confirmation !== token)) || after>=before) return new Response(null,{status:409});
  const key=prefix+"packs/"+pack;
  const saved=await write(env,key,packed);
  if (!saved.ok && saved.status!==412) return saved;
  const verified=await unpack(env,key,pack);
  if (verified.length!==raw.length || !verified.every((v,i)=>v===raw[i])) return new Response(null,{status:502});
  const committed=await write(env,prefix+"chain",index,etag);
  if (!committed.ok) return committed;
  const current=await env.SYNC.get(prefix+"chain");
  if (!current || await new Response(current.body).text()!==index) return new Response(null,{status:409});
  // The new index is durable. Never delete a blob still referenced by an unpacked entry.
  let retained=0;
  for (const hash of new Set(chosen.map(e=>e.hash))) {
    if (entries.some(e=>e.hash===hash&&!e.pack)) continue;
    const result=await budget(env).fetch("https://budget/retire?key="+encodeURIComponent(prefix+hash),{method:"DELETE"});
    if (!result.ok) retained++;
  }
  return Response.json({...preview,retained,pack});
}
