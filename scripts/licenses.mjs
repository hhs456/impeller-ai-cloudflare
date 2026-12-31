// Build an offline index from installed packages, locked Rust trees and the resolved APK graph.
import { execFileSync } from "node:child_process";
import { statSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const read = path => readFileSync(path, "utf8").replaceAll("\r\n","\n").trim();
const list = path => existsSync(path) ? readdirSync(path).sort() : [];
const texts = [], entries = [];
function add(platform, name, version, license, notices) {
  const ids = [...new Set(notices.filter(Boolean).map(text => {
    const id = texts.indexOf(text);
    return id < 0 ? texts.push(text)-1 : id;
  }))];
  entries.push({ platform, name, version, license: license || "未標示", ids });
}
function notices(dir) {
  return list(dir).filter(file => /^(licen[cs]e|copying|notice|copyright|ofl)([._-].*)?$/i.test(file))
    .flatMap(file => {
      const path = join(dir,file);
      return statSync(path).isFile() ? [read(path)] : list(path).map(sub=>join(path,sub)).filter(p=>statSync(p).isFile()).map(read);
    });
}

for (const [path, record] of Object.entries(JSON.parse(read("package-lock.json")).packages)) {
  if (!path || record.dev) continue;
  if (!existsSync(join(path,"package.json"))) {
    if (record.optional) continue;
    throw Error("Missing dependency "+path);
  }
  const pkg = JSON.parse(read(join(path,"package.json")));
  if (pkg.version !== record.version) throw Error("Dependency mismatch " + pkg.name);
  add("npm",pkg.name,pkg.version,pkg.license,notices(path));
}
const registry = join(process.env.CARGO_HOME || join(homedir(),".cargo"),"registry","src");
const roots = list(registry).map(dir => join(registry,dir));
const crates = new Map();
for (const [target, platform] of [["x86_64-pc-windows-msvc","Windows"],["aarch64-linux-android","Android"]]) {
  const tree = execFileSync("cargo",["tree","--manifest-path","src-tauri/Cargo.toml","--offline","--locked","-e","normal","--target",target,"--prefix","none","-f","{p}|{l}"],{encoding:"utf8"});
  for (const line of tree.trim().split(/\r?\n/).slice(1)) {
    const match = /^(\S+) v(\S+).*?\|(.*?)(?: \(\*\))?$/.exec(line);
    if (!match) throw Error("Unexpected cargo tree row");
    const [,name,version,license] = match;
    const key = name+"-"+version;
    if (!crates.has(key)) crates.set(key,{ name,version,license,targets:new Set() });
    crates.get(key).targets.add(platform);
  }
}
for (const [key,{name,version,license,targets}] of crates) {
  const dir = roots.map(root=>join(root,key)).find(existsSync);
  if (!dir) throw Error("Missing crate "+key);
  add("Rust · "+[...targets].join(" / "),name,version,license,notices(dir));
}
const android = "src-tauri/gen/android";
const gradle = process.platform === "win32" ? ["cmd.exe","/d","/c","gradlew.bat"] : ["./gradlew"];
execFileSync(gradle[0],[...gradle.slice(1),"--offline","--no-configuration-cache","-q",":app:impellerLicenseModules"],{cwd:android,stdio:"inherit"});
const cache = join(process.env.GRADLE_USER_HOME || join(homedir(),".gradle"),"caches/modules-2/files-2.1");
for (const line of read(join(android,"app/build/impeller-license-modules.txt")).split("\n")) {
  const [group,name,version] = line.split(":");
  const dir = join(cache,group,name,version);
  const pom = list(dir).map(hash=>join(dir,hash,name+"-"+version+".pom")).find(existsSync);
  const licenses = [...(pom ? read(pom) : "").matchAll(/<license>([\s\S]*?)<\/license>/g)].map(m=>m[1]);
  const field = (s,key) => s.match(new RegExp("<"+key+">([^<]+)</"+key+">"))?.[1].trim();
  add("Android · Gradle",group+":"+name,version,licenses.map(s=>field(s,"name")).join(" / "),licenses.map(s=>field(s,"url")));
}
if (!entries.some(e=>e.platform==="npm") || !crates.size || !entries.some(e=>e.platform.includes("Gradle"))) throw Error("Incomplete license inventory");
entries.sort((a,b)=>a.name.localeCompare(b.name));
writeFileSync(process.argv[2] || "dist/third-party.json",JSON.stringify({entries,texts}));
console.log("Offline license inventory:",entries.length,"entries,",texts.length,"unique texts");
