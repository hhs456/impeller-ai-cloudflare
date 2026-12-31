import test from "node:test";
import assert from "node:assert/strict";
import { fixture,score } from "./embedding-eval.mjs";

test("synthetic retrieval and cross-device mismatch",()=>{
  const documents=fixture.documents.map((_,i)=>fixture.documents.map((_,j)=>Number(i===j)));
  const v={documents,queries:documents.flatMap(d=>[d,d])};
  assert.equal(score(v,v).local.mrr,1);
  assert.equal(score(v,v).minimumCosine,1);
  assert.equal(score(v,{documents:[...documents].reverse()}).crossDevice.zhTop1,0);
  assert.throws(()=>score({...v,queries:[]}));
  assert.throws(()=>score(v,{documents:documents.map(()=>[0,0])}));
});
