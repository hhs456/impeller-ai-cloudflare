import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { files, sharedManifest, plan, notesFor, scan, verifyApk } from "./release-core.mjs";

test("keeps sideload identity separate from the shared probe and preserves both data paths", () => {
  const template = readFileSync(new URL("../src-tauri/windows/AppxManifest.shared.xml",import.meta.url),"utf8");
  const app = sharedManifest(template,true);
  assert.match(app, /Name="TinkerPump\.ImpellerPages" Publisher="CN=TinkerPump Impeller Pages"/);
  assert.doesNotMatch(app,/Probe|@(?!VERSION@)[A-Z]+@/);
  assert.match(app,/MinVersion="10\.0\.22000\.0"/);
  for (const folder of ["LocalAppData","RoamingAppData"]) {
    assert.ok(app.includes("$(KnownFolder:"+folder+")\\com.tinkerpump.impellerpages"));
  }
  const probe = sharedManifest(template,false);
  assert.match(probe,/ImpellerPages\.SharedProbe/);
  assert.throws(()=>sharedManifest(probe,true));
});

const sources = Object.fromEntries(files.map((f,i) => [f,[
  '{\n  "version": "1.9.9"\n}',
  '{\n  "version": "1.9.9",\n  "packages": {\n    "": {\n      "name": "test",\n      "version": "1.9.9"\n    }\n  }\n}',
  '[package]\nname = "impeller-ai"\nversion = "1.9.9"\n[dependencies]\nexample = "1.9.9"',
  '[[package]]\nname = "impeller-ai"\nversion = "1.9.9"\n[[package]]\nname = "other"\nversion = "1.9.9"',
  '{\n  "version": "1.9.9",\n  "identifier": "com.impellerai.localfirst",\n  "bundle": {"android": {"versionCode": 8}}\n}'
][i]]));
test("updates only application versions and increments versionCode once",()=>{
  assert.deepEqual(plan(sources).output,sources);
  const next=plan(sources,"1.10.0");
  assert.equal(next.newCode,9);
  assert.deepEqual(plan(next.output).output,next.output);
  assert.equal(plan(next.output).version,"1.10.0");
  assert.ok(next.output[files[2]].endsWith('example = "1.9.9"'));
  assert.ok(next.output[files[3]].endsWith('version = "1.9.9"'));
});
test("rejects mismatched, malformed and non-increasing versions",()=>{
  for(const v of ["1.9.8","1.9.9","0.10.0","v2.0.0","2.01.1","../../x",""]) assert.throws(()=>plan(sources,v));
  for(const f of files) assert.throws(()=>plan({...sources,[f]:sources[f].replace("1.9.9","1.9.8")},"2.0.0"));
});
test("blocks incomplete notes and common secret formats",()=>{
  const text="## 本版更新\n測試\n## 安裝注意事項\nversionCode 9\n";
  assert.equal(notesFor(text,9),text);
  assert.throws(()=>notesFor(text,8));
  assert.throws(()=>notesFor(text+"TODO",9));
  assert.throws(()=>scan("ghp_"+"a".repeat(36)));
});
test("blocks stale APK metadata and an unrelated certificate",()=>{
  const info="package: name='com.impellerai.localfirst' versionCode='9' versionName='1.10.0'\nnative-code: 'arm64-v8a'";
  assert.throws(()=>verifyApk(info,"", "1.10.0",8),/APK/);
  assert.throws(()=>verifyApk(info,"Signer #1 certificate SHA-256 digest: deadbeef","1.10.0",9),/簽章/);
});

test("production package and signing certificate must match the requested channel",()=>{
  const info="package: name='com.tinkerpump.impellerpages' versionCode='9' versionName='1.10.0'\nnative-code: 'arm64-v8a'";
  const cert="Signer #1 certificate SHA-256 digest: 7ba25e2213577238dc78b14417ca735099494b9fa487ecb7076cea2cc9d78df8";
  verifyApk(info,cert,"1.10.0",9,true);
  assert.throws(()=>verifyApk(info,cert,"1.10.0",9));
  assert.throws(()=>verifyApk(info.replace("com.tinkerpump.impellerpages","com.impellerai.localfirst"),cert,"1.10.0",9,true));
  assert.throws(()=>verifyApk(info,cert.replace("7ba2","0000"),"1.10.0",9,true));
});