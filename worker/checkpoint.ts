import type { Entry } from "./history-pack";
import { write, type BudgetEnv } from "./storage-budget";

export type Baseline = { archive:string; hash:string; size:number };
const max=32*1024*1024;
const reject=(status:number)=>new Response(null,{status});
const digest=async (raw:ArrayBuffer)=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",raw)),
  n=>n.toString(16).padStart(2,"0")).join("");
const bytes=(s:string)=>new TextEncoder().encode(s).buffer;

// Only the active suffix counts towards chain limits. A cold lookup of an older
// cursor needs at most one additional index, even after several rotations.
export async function prefixEntries(env:BudgetEnv,prefix:string,active:Entry[]) {
  const base=active[0]?.baseline;
  if (!base) return [];
  const saved=await env.SYNC.get(prefix+"baselines/index/"+base.archive);
  if (!saved || saved.size>max) throw Error("missing checkpoint index");
  const data=await new Response(saved.body).arrayBuffer();
  if (await digest(data)!==base.archive) throw Error("checkpoint index checksum");
  return JSON.parse(new TextDecoder().decode(data)) as Entry[];
}

async function persist(env:BudgetEnv,key:string,body:ArrayBuffer,hash:string) {
  const result=await write(env,key,body);
  if (!result.ok && result.status!==412) return result;
  const check=await env.SYNC.get(key);
  if (!check || check.size!==body.byteLength || await digest(await new Response(check.body).arrayBuffer())!==hash)
    return reject(502);
  return null;
}

export async function publish(req:Request,env:BudgetEnv,prefix:string,active:Entry[],etag:string,id:string|null) {
  const tail=active.at(-1);
  if (!tail || tail.id!==id || tail.baseline || req.headers.get("x-confirm-checkpoint")!==id) return reject(409);
  const size=Number(req.headers.get("content-length"));
  if (!Number.isSafeInteger(size)||size<1||size>max) return reject(413);
  const raw=await req.arrayBuffer();
  if (raw.byteLength!==size) return reject(400);
  const hash=await digest(raw);
  if (hash!==req.headers.get("x-checkpoint-sha256")) return reject(400);
  const previous=await prefixEntries(env,prefix,active);
  const archiveData=bytes(JSON.stringify([...previous,...active.slice(0,-1).map(({baseline,...entry})=>entry)]));
  if (archiveData.byteLength>max) return reject(413);
  const archive=await digest(archiveData);
  const failed=await persist(env,prefix+"baselines/state/"+hash,raw,hash)
    ?? await persist(env,prefix+"baselines/index/"+archive,archiveData,archive);
  if (failed) return failed;
  // Publishing a new pointer never invalidates a pinned upload receipt or an old device.
  const next=JSON.stringify([{...tail,baseline:{archive,hash,size}}]);
  const result=await write(env,prefix+"chain",next,etag);
  return result.ok?Response.json({cursor:id,hash}):result;
}

export async function windowPlan(env:BudgetEnv,prefix:string,active:Entry[],cursor:string|null,bootstrap:boolean) {
  const first=active[0];
  const baseline=bootstrap && !cursor && first?.baseline ? first.id : null;
  let entries=active;
  if (!baseline && first?.baseline && !active.some(e=>e.id===cursor))
    entries=[...await prefixEntries(env,prefix,active),...active];
  const start=baseline ?? cursor;
  const pos=start===null?-1:entries.findIndex(e=>e.id===start);
  if (start!==null && pos<0) return reject(409);
  let through=start, total=0, count=0;
  for(const entry of entries.slice(pos+1,pos+129)){
    // Even an empty operation's mandatory JSON field names exceed 80 bytes.
    // Older entries have no operation count; never trust a sender's estimate.
    const upper=Math.min(16384,Math.ceil(entry.size/80));
    if ((through!==start || baseline) && (total+entry.size>24*1024*1024 || count+upper>16384)) break;
    total+=entry.size;
    count+=upper;
    through=entry.id;
  }
  return Response.json({through,baseline,head:active.at(-1)?.id??null},{headers:{"cache-control":"no-store"}});
}
