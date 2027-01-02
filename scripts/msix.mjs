import { execFileSync } from "node:child_process";
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { sharedManifest, msixRevision } from "./release-core.mjs";

process.chdir(join(import.meta.dirname, ".."));
assert(process.platform === "win32" && process.arch === "x64");
const json = path => JSON.parse(readFileSync(path, "utf8"));
const { version } = json("package.json");
const personal = process.argv[2] === "--personal";
const revision = personal ? msixRevision(version) : process.argv[2] ?? "0";
const parts = [...version.split("."), revision];
const shared = personal || process.argv[3] === "--shared";
if (personal) assert.equal(process.argv[3], version, "Unexpected Windows build version");
assert((process.argv.length <= 3 || (shared && process.argv.length === 4)) && parts.length === 4 &&
  parts.every(x => /^(0|[1-9]\d*)$/.test(x) && Number(x) <= 65535), "Invalid MSIX version");
const packageVersion = parts.join(".");
const sdk = join(process.env["ProgramFiles(x86)"], "Windows Kits/10/bin");
const tool = readdirSync(sdk).filter(x => /^10\.0\.\d+\.\d+$/.test(x))
  .sort((a,b) => b.localeCompare(a, "en", { numeric: true }))
  .map(x => join(sdk, x, "x64/MakeAppx.exe")).find(x => statSync(x, {throwIfNoEntry:false})?.isFile());
assert(tool, "Missing x64 MakeAppx");
const env = { ...process.env, CARGO_NET_OFFLINE: "true" };
for (const key of Object.keys(env)) {
  if (personal && /^IMPELLER_(GOOGLE_DESKTOP_(ID|SECRET)|DRIVE_PROJECT)$/.test(key)) continue;
  if (/^(IMPELLER_|TAURI_|GH_TOKEN$|GITHUB_TOKEN$)/i.test(key)) delete env[key];
}
const archive = "src-tauri/target/ort-win-x64/microsoft.ml.onnxruntime.1.22.0.nupkg";
assert.equal(hash(archive), "d571e63a2329baacb713f441e65ad75284de354db6e1ac435fe4bebbb417986a",
  "Missing or invalid local ONNX Runtime cache");
// Keep browser state outside the LocalAppData directory shared with NSIS.
const overrides = [];
if (shared) {
  const windows = json("src-tauri/tauri.conf.json").app.windows.map(window => ({
    ...window, dataDirectory: personal ? "com.tinkerpump.impellerpages.msix-webview" : "com.tinkerpump.impellerpages.shared-webview"
  }));
  overrides.push("--config", JSON.stringify({ app: { windows } }));
}
const template = shared ? "AppxManifest.shared.xml" : "AppxManifest.probe.xml";
const raw = readFileSync(join("src-tauri/windows", template), "utf8");
const manifest = shared ? sharedManifest(raw, personal) : raw;
assert(manifest.includes('Version="@VERSION@"'));
const start = Date.now();
execFileSync(process.execPath, ["node_modules/@tauri-apps/cli/tauri.js", "build", "--ci", "--no-bundle", ...overrides],
  { env, stdio: "inherit", windowsHide: true });

const exe = "src-tauri/target/release/ImpellerPages.exe";
assert(statSync(exe).mtimeMs >= start, "Expected a fresh Windows build");
assert.equal(json("src-tauri/tauri.conf.json").version, version);
const config = json("src-tauri/tauri.windows.conf.json");
assert.equal(config.identifier, "com.tinkerpump.impellerpages");
const resources = ["onnxruntime.dll", "onnxruntime_providers_shared.dll",
  "licenses/onnxruntime/LICENSE", "licenses/onnxruntime/ThirdPartyNotices.txt"];
const inputs = new Map([["ImpellerPages.exe", exe]]);
for (const dest of resources) {
  const source = "target/ort-win-x64/" + dest.split("/").pop();
  assert.equal(config.bundle.resources[source], dest);
  inputs.set(dest, join("src-tauri", source));
}
assert.equal(Object.keys(config.bundle.resources).length, resources.length);
for (const logo of ["StoreLogo", "Square44x44Logo", "Square150x150Logo"]) {
  inputs.set("Assets/" + logo + ".png", "src-tauri/icons/" + logo + ".png");
}

const root = personal ? "src-tauri/target/msix/personal" : shared ? "src-tauri/target/msix/shared" : "src-tauri/target/msix";
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, packageVersion + "-"));
const stage = join(dir, "stage");
const unpack = join(dir, "unpacked");
const file = join(dir, (personal ? "ImpellerPages_" : "ImpellerPages-Probe_") + packageVersion + "_x64-unsigned.msix");
function hash(path) { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
const hashes = {};
for (const [name, source] of inputs) {
  const dest = join(stage, name);
  mkdirSync(dirname(dest), { recursive: true });
  hashes[name] = hash(source);
  copyFileSync(source, dest);
}
writeFileSync(join(stage, "AppxManifest.xml"), manifest.replace("@VERSION@", packageVersion));
hashes["AppxManifest.xml"] = hash(join(stage, "AppxManifest.xml"));

function makeappx(...args) {
  execFileSync(tool, args, { stdio: "inherit", windowsHide: true });
}
makeappx("pack", "/d", stage, "/p", file);
makeappx("unpack", "/p", file, "/d", unpack);
const files = readdirSync(unpack, { recursive: true })
  .filter(name => statSync(join(unpack, name)).isFile())
  .map(name => name.replaceAll("\\", "/"))
  .filter(name => !["AppxBlockMap.xml", "[Content_Types].xml"].includes(name));
assert.deepEqual(files.sort(), Object.keys(hashes).sort());
for (const name of files) assert.equal(hash(join(unpack, name)), hashes[name], name);
writeFileSync(join(dir, "verification.json"), JSON.stringify({
  packageVersion, template, tool, unsignedSha256: hash(file), hashes
}, null, 2));
if (personal) {
  const destination = process.env.IMPELLER_MSIX_OUTPUT;
  assert(destination && destination.endsWith("_x64.msix"));
  copyFileSync(file, destination, constants.COPYFILE_EXCL);
}
console.log("Verified unsigned MSIX (" + files.length + " files):", file);
