import { expect, it } from "vitest";
import worker from "./manual-sync";
import { StorageBudget, permitted, standardBytes } from "./storage-budget";

function testBudget(exclusive = true) {
  const objects = new Map<string, number>();
  const bodies = new Map<string, ArrayBuffer>();
  const storage = new Map<string, unknown>();
  const ctx = { storage: {
    get: async (key:string) => structuredClone(storage.get(key)),
    put: async (key:string, value:unknown) => storage.set(key, structuredClone(value))
  }} as unknown as DurableObjectState;
  const bucket = {
    list: async () => ({ objects: [...objects.values()].map(size => ({size})), truncated:false }),
    head: async (key:string) => objects.has(key) ? {size:objects.get(key),etag:String(objects.get(key))} : null,
    get: async (key:string) => {
      const body=bodies.get(key);
      return body && {body,size:body.byteLength,etag:String(body.byteLength),json:()=>new Response(body).json()};
    },
    put: async (key:string, data:ReadableStream|string) => {
      const body=await new Response(data).arrayBuffer();
      objects.set(key,body.byteLength);
      bodies.set(key,body);
      return {};
    },
    delete: async (key:string) => { objects.delete(key); bodies.delete(key); }
  } as unknown as R2Bucket;
  const env = { SYNC:bucket, CAPACITY:{} as DurableObjectNamespace, R2_EXCLUSIVE: String(exclusive) };
  const handler = new StorageBudget(ctx,env);
  const send = (path:string, init?: RequestInit) => handler.fetch(new Request("https://budget/"+path,init));
  const put = (key:string) => send("write?key="+key,{method:"PUT",body:"abc",headers:{"x-length":"3","Content-Length":"3"}});
  env.CAPACITY={idFromName:()=>"account",get:()=>({fetch:(url:string,init?:RequestInit)=>{
    const req=new Request(url,init);
    if (req.body) req.headers.set("content-length",req.headers.get("x-length")!);
    return handler.fetch(req);
  }})} as unknown as DurableObjectNamespace;
  return {objects,put,send,env};
}

it("refuses stale or invalid metrics without exclusive ownership", async () => {
  expect(standardBytes({result:{standard:{published:{payloadSize:4,metadataSize:1},uploaded:{payloadSize:2,metadataSize:3}}}})).toBe(10);
  expect(() => standardBytes({})).toThrow();
  expect((await testBudget(false).put("a")).status).toBe(503);
  expect(permitted(1,7999999999,1,80)).toBe(true);
  expect(permitted(8000000000,1,1,80)).toBe(false);
});
it("serializes concurrent attempts, permits cleanup and requires explicit paid consent",async()=>{
  const {objects,put,send}=testBudget();
  objects.set("other",7999999997);
  const pair=await Promise.all([put("a"),put("b")]);
  expect(pair.map(r=>r.status)).toEqual([201,507]);
  expect((await put("a")).status).toBe(412);
  expect((await send("write?key=a",{method:"DELETE"})).status).toBe(204);
  expect((await put("b")).status).toBe(201);
  expect((await send("policy?percent=150",{method:"POST",headers:{"x-policy-version":"0"}})).status).toBe(403);
  expect((await send("policy?percent=150",{method:"POST",headers:{"x-policy-version":"0","x-confirm-policy":"v1:150"}})).ok).toBe(true);
  expect((await send("policy?percent=80",{method:"POST",headers:{"x-policy-version":"0"}})).status).toBe(409);
  expect((await put("a")).status).toBe(201);
});
it("denies foreign datasets, tokens and unassigned workspaces", async()=>{
  const token="a".repeat(43);
  const env={...testBudget().env, DEVICE_TOKENS:token, DATASET:"home", FILE_ACCESS:"{}"};
  const call=(dataset:string,auth:string,method:string)=>worker.fetch(new Request("https://sync.invalid/files/object?dataset="+dataset+"&id=w/"+"a".repeat(36)+"/"+"b".repeat(64),{method,headers:{Authorization:"Bearer "+auth}}),env);
  const denied = await worker.fetch(new Request("https://sync.invalid/objects/retire?dataset=home&id=init_"+"a".repeat(64)+"/"+"b".repeat(64),
    {method:"DELETE",headers:{Authorization:"Bearer "+token}}),env);
  expect(denied.status).toBe(403);
  for(const path of ["objects/check","objects/content","bootstrap/object"]){
    const response = await worker.fetch(new Request("https://sync.invalid/"+path+"?dataset=home&id=snapshot/"+"a".repeat(64),
      {headers:{Authorization:"Bearer "+token}}),env);
    expect(response.status).toBe(403);
  }
  for(const method of ["GET","DELETE","PUT"]){
    expect((await call("home","bad",method)).status).toBe(401);
    expect((await call("other",token,method)).status).toBe(403);
    expect((await call("home",token,method)).status).toBe(403);
  }
});

it("round trips files and serializes competing commits with receipts",async()=>{
  const token="s".repeat(43);
  const env={...testBudget().env, DEVICE_TOKENS:token, DATASET:"isolated"};
  const call=(path:string,method="GET",body?:string)=>worker.fetch(new Request("https://sync.invalid/"+path.replace("?","?dataset=isolated&"),{
    method,body,headers:{authorization:"Bearer "+token,"content-length":String(body?.length??0)}
  }),env);
  const block="bootstrap/object?id=ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  expect((await call(block)).status).toBe(404);
  expect((await call(block,"PUT","wrong")).status).toBe(400);
  expect((await call(block,"PUT","abc")).status).toBe(200);
  expect((await call(block,"PUT","abc")).status).toBe(200);
  const key = "snapshot/" + block.split("=")[1];
  expect(await (await call("objects/check?id="+key+",snapshot/"+"0".repeat(64))).json()).toEqual([true,false]);
  expect((await call("objects/check?id="+Array(33).fill(key).join(","))).status).toBe(400);
  expect((await call("objects/content?id=../"+key)).status).toBe(400);
  expect((await call("objects/content?id="+key,"PUT","bad")).status).toBe(400);
  expect(await (await call("objects/content?id="+key)).text()).toBe("abc");
  expect(await (await call(block)).text()).toBe("abc");
  expect(await (await call("head?")).json()).toMatchObject({cursor:null});
  const object="files/object?id=w/"+"a".repeat(36)+"/ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  expect((await call(object,"PUT","bad")).status).toBe(400);
  for(let i=0;i<2;i++)expect((await call(object,"PUT","abc")).ok).toBe(true);
  expect(await (await call(object)).text()).toBe("abc");
  const results=await Promise.all(["a","b"].map(id=>call("commit?id="+id,"POST",id)));
  expect(results.map(r=>r.status).sort()).toEqual([200,409]);
  const winner=results[0].ok?"a":"b";
  expect(await (await call("receipt?id="+winner)).json()).toEqual({cursor:winner});
  expect(await (await call("fetch?id="+winner)).text()).toBe(winner);
  expect((await call("commit?id=c&parent="+winner,"POST","next")).ok).toBe(true);
  expect((await call(object,"DELETE")).status).toBe(204);
  expect((await call(object)).status).toBe(404);
  expect(await (await call("usage?")).json()).toMatchObject({percent:80,revision:0});
});

it("packs only after explicit confirmation and serves identical bytes by original cursor",async()=>{
  const token="c".repeat(43);
  const {objects,env:base}=testBudget();
  const env={...base,DEVICE_TOKENS:token,DATASET:"test"};
  const call=(path:string,method="GET",body?:string,confirm?:string)=>worker.fetch(new Request("https://sync.invalid/"+path,{
    method,body,headers:{authorization:"Bearer "+token,...(body?{"content-length":String(body.length)}:{}),
      ...(confirm?{"x-confirm-compact":confirm}:{})}
  }),env);
  const original="hello".repeat(500);
  expect((await call("commit?dataset=test&id=a","POST",original)).ok).toBe(true);
  expect((await call("commit?dataset=test&id=b&parent=a","POST",original+"b")).ok).toBe(true);
  const plan=await (await call("compact?dataset=test")).json() as {count:number;token:string};
  expect(plan.count).toBe(2);
  expect((await call("compact?dataset=test","POST",undefined,"stale")).status).toBe(409);
  expect(objects.size).toBe(3);
  expect((await call("compact?dataset=test","POST",undefined,plan.token)).status).toBe(200);
  expect(objects.size).toBe(2);
  expect(await (await call("fetch?dataset=test&id=a")).text()).toBe(original);
  expect(await (await call("fetch?dataset=test&id=b")).text()).toBe(original+"b");
  expect(await (await call("receipt?dataset=test&id=a")).json()).toEqual({cursor:"a"});
});

it("rotates the active chain twice while preserving offline cursors, raw bundles and receipts",async()=>{
  const {env:base}=testBudget();
  const env={...base,DEVICE_TOKENS:"z".repeat(43),DATASET:"home"};
  const call=(path:string,body?:string,headers:Record<string,string>={})=>worker.fetch(new Request("https://sync.invalid/"+path.replace("?","?dataset=home&"),{
    method:body?"POST":"GET",body,headers:{authorization:"Bearer "+env.DEVICE_TOKENS,...(body?{"content-length":String(body.length)}:{}),...headers}
  }),env);
  const commit=(id:string,parent?:string)=>call("commit?id="+id+(parent?"&parent="+parent:""),"bundle"+id);
  const publish=async(id:string)=>{
    const body=JSON.stringify({dataset:"home",cursor:id,version:1,rows:[]});
    const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(body))),
      n=>n.toString(16).padStart(2,"0")).join("");
    return call("checkpoint?id="+id,body,{"x-confirm-checkpoint":id,"x-checkpoint-sha256":hash});
  };
  expect((await commit("a")).ok).toBe(true);
  expect((await commit("b","a")).ok).toBe(true);
  expect((await publish("a")).status).toBe(409);
  expect((await publish("b")).ok).toBe(true);
  expect((await commit("c","b")).ok).toBe(true);
  expect((await publish("c")).ok).toBe(true);
  expect((await commit("d","c")).ok).toBe(true);
  expect(await (await call("window?")).json()).toEqual({head:"d",through:"d",baseline:"c"});
  expect(await (await call("window-all?id=a")).json()).toEqual({head:"d",through:"d",baseline:null});
  expect((await call("window-all?id=unknown")).status).toBe(409);
  expect(await (await call("checkpoint?id=c")).json()).toMatchObject({cursor:"c"});
  expect(await (await call("receipt?id=a")).json()).toEqual({cursor:"a"});
  expect(await (await call("fetch?id=b")).text()).toBe("bundleb");
  expect((await commit("a","d")).status).toBe(409);
  expect(await (await env.SYNC.get("v1/home/chain"))!.json()).toHaveLength(2);
});

it("bounds catch-up pages by cursor, size and operation budget without splitting bundles",async()=>{
  const {windowPlan}=await import("./checkpoint");
  const {env}=testBudget();
  const rows=Array.from({length:259},(_,i)=>({id:String(i+1),size:120,hash:"test"}));
  const page=async(cursor:string|null)=> (await windowPlan(env,"test",rows,cursor,false)).json();
  expect(await page(null)).toMatchObject({through:"128",head:"259"});
  expect(await page("128")).toMatchObject({through:"256"});
  expect(await page("256")).toMatchObject({through:"259"});
  rows[1]!.size=30*1024*1024;
  expect(await page(null)).toMatchObject({through:"1"});
  expect(await page("1")).toMatchObject({through:"2"});
});

it("publishes Rust gzip conditionally and serves both device modes",async()=>{
  const token="r".repeat(43);
  const {env:base,objects}=testBudget();
  const env={...base,DEVICE_TOKENS:token,DATASET:"test"};
  const call=(path:string,body?:Uint8Array<ArrayBuffer>,version="")=>worker.fetch(new Request("https://sync.invalid/"+path,{
    method:body?"POST":"GET",body,headers:{authorization:"Bearer "+token,"x-source-version":version,...(body?{"content-length":String(body.length)}:{})}
  }),env);
  const source="hello".repeat(500);
  expect((await call("commit?dataset=test&id=a",new TextEncoder().encode(source))).ok).toBe(true);
  expect(await (await call("head?dataset=test")).json()).toMatchObject({localPacks:1});
  const baseline=new TextEncoder().encode(JSON.stringify({version:1,dataset:"test",cursor:"a",rows:[]}));
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",baseline)),x=>x.toString(16).padStart(2,"0")).join("");
  const published=await worker.fetch(new Request("https://sync.invalid/checkpoint?dataset=test&id=a",{
    method:"POST",body:baseline,headers:{authorization:"Bearer "+token,"content-length":String(baseline.length),
      "x-confirm-checkpoint":"a","x-checkpoint-sha256":hash}
  }),env);
  expect(published.ok).toBe(true);
  const {etag,entries}=await (await call("pack-plan?dataset=test")).json() as {etag:string;entries:{hash:string}[]};
  // Rust history_pack::build over the source above.
  const bytes=new Uint8Array([31,139,8,0,0,0,0,0,0,255,237,196,177,9,0,0,8,3,176,107,133,14,5,255,223,188,67,200,146,76,187,1,0,0,192,39,14,198,244,33,17,196,9,0,0]);
  const submit="pack-submit?dataset=test";
  expect((await call(submit,bytes,"stale")).status).toBe(409);
  expect((await call(submit,bytes.slice(1),etag)).status).toBe(400);
  expect(objects.has("v1/test/"+entries[0].hash)).toBe(true);
  // Simulate an interrupted publication after persisting the candidate.
  const put=env.SYNC.put.bind(env.SYNC);
  env.SYNC.put=(async(key:string,...rest:unknown[])=>{
    if(key.endsWith("/chain")) throw Error("interrupted");
    return Reflect.apply(put,env.SYNC,[key,...rest]);
  }) as R2Bucket["put"];
  expect((await call(submit,bytes,etag)).status).toBe(503);
  expect(await (await call("fetch?dataset=test&id=a")).text()).toBe(source);
  expect(objects.has("v1/test/"+entries[0].hash)).toBe(true);
  env.SYNC.put=put;
  expect((await call(submit,bytes,etag)).ok).toBe(true);
  expect((await call(submit,bytes,etag)).status).toBe(409);
  expect(await (await call("fetch?dataset=test&id=a")).text()).toBe(source);
  expect(await (await call("window?dataset=test")).json()).toMatchObject({baseline:"a"});
  expect(new Uint8Array(await (await call("checkpoint?dataset=test&id=a")).arrayBuffer())).toEqual(baseline);
  const raw=await call("raw?dataset=test&id=a");
  expect(JSON.parse(raw.headers.get("x-pack-entry")!)).toMatchObject({id:"a",offset:0,size:2500});
  expect(new Uint8Array(await raw.arrayBuffer())).toEqual(bytes);
  expect(await (await call("pack-receipt?dataset=test&id=a")).json()).toMatchObject({pack:JSON.parse(raw.headers.get("x-pack-entry")!).pack});
  expect(await (await call("receipt?dataset=test&id=a")).json()).toMatchObject({cursor:"a"});
  expect(await (await call("fetch?dataset=test&id=a")).text()).toBe(source);
});

it("binds authenticated heads to a location across aliases and token rotation",async()=>{
  const env={...testBudget().env,DEVICE_TOKENS:"x".repeat(43)+","+"y".repeat(43),DATASET:"isolated",R2_ACCOUNT_ID:"synthetic"};
  const head=async(host:string,token:string,bucket?:string)=>{
    const res=await worker.fetch(new Request("https://"+host+"/head?dataset=isolated",{headers:{authorization:"Bearer "+token.repeat(43)}}),{...env,R2_BUCKET_NAME:bucket});
    expect(res.status).toBe(200);
    return (await res.json() as {locationId:string}).locationId;
  };
  const a=await head("a.invalid","x");
  expect(a).toMatch(/^[a-f0-9]{64}$/);
  expect(await head("alias.invalid","y")).toBe(a);
  expect(await head("a.invalid","x","one")).not.toBe(await head("b.invalid","y","two"));
});

it("retires only unreferenced snapshot blocks behind a verified first commit", async () => {
  const token = "s".repeat(43);
  const env = {...testBudget().env, DEVICE_TOKENS:token, DATASET:"isolated"};
  const call = (route:string, id:string, method:string, body?:string) => worker.fetch(
    new Request("https://sync.invalid/"+route+"?dataset=isolated&id="+id, {
      method,body,headers:{authorization:"Bearer "+token,"content-length":String(body?.length??0)}
    }),env);
  const hash = async (s:string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s))), b=>b.toString(16).padStart(2,"0")).join("");
  const live = await hash("abc"), abandoned = await hash("def"), root = "init_"+live;
  for (const data of ["abc","def"]) expect((await call("bootstrap/object",await hash(data),"PUT",data)).ok).toBe(true);
  const retire = (key:string) => call("objects/retire",root+"/"+key,"DELETE");
  expect((await retire(abandoned)).status).toBe(409);
  const raw = JSON.stringify({formatVersion:3,bundleId:root,datasetId:"isolated",parentCursor:null,digest:live,size:3,operations:[live]});
  expect((await call("commit",root,"POST",raw)).ok).toBe(true);
  expect((await retire(live)).status).toBe(409);
  expect((await retire(abandoned)).status).toBe(204);
  expect((await call("bootstrap/object",abandoned,"GET")).status).toBe(404);
  expect(await (await call("bootstrap/object",live,"GET")).text()).toBe("abc");
});
