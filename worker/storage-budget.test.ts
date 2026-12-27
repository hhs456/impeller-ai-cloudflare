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
