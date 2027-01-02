import { desktopOAuth } from "./desktop-oauth.mjs";
import { execFileSync } from "node:child_process";
import { openSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { msixRevision, check, files, notesFor, plan, read, scan, sha, verifyApk, verifyApkMetadata } from "./release-core.mjs";

process.chdir(join(import.meta.dirname, ".."));
const repo = "hhs456/impeller-ai-cloudflare";
const env = { ...process.env, CARGO_NET_OFFLINE: "true", GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" };
// Gradle must invoke the Tauri CLI, never re-enter the release script.
delete env.npm_execpath;
delete env.npm_lifecycle_event;
// Keep GitHub credentials out of build tools, test processes and their logs.
const ghEnv = { ...env };
delete env.GH_TOKEN;
delete env.GITHUB_TOKEN;
const options = { env, windowsHide: true };
function get(cmd, ...args) {
  return execFileSync(cmd, args, { ...options, env: cmd === "gh" ? ghEnv : env, encoding: "utf8", maxBuffer: 64*1024*1024,
    stdio: ["ignore","pipe","inherit"] }).trimEnd();
}
const run = (cmd, ...args) => execFileSync(cmd,args,{...options,stdio:"inherit"});
const git = (...args) => get("git",...args);
const gh = (...args) => get("gh",...args,"--repo",repo);
function logged(log,cmd,...args) {
  const fd = openSync(log,"w");
  try {
    const childEnv = cmd === process.execPath && (args[0] === "scripts/msix.mjs" || (args[0] === cli && args[1] === "build")) ? desktopOAuth(env) : env;
    execFileSync(cmd,args,{...options,env:childEnv,stdio:["ignore",fd,fd]});
    console.log("通過",log);
  } catch {
    throw new Error("執行失敗，請檢查本機日誌 " + log);
  } finally { closeSync(fd); }
}
const cli = "node_modules/@tauri-apps/cli/tauri.js";
const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || "";
const tools = join(sdk,"build-tools","36.0.0");
const java = join(env.JAVA_HOME || "","bin","java.exe");
const jar = join(tools,"lib","apksigner.jar");
const keystore = join(homedir(),".android","debug.keystore");
const bin = join(env.NDK_HOME || "","toolchains","llvm","prebuilt","windows-x86_64","bin");
const align = join(tools,"zipalign.exe");
const aapt = join(tools,"aapt.exe");
const out = "src-tauri/target/releases";

function androidEnv(signed = false) {
  check(env.IMPELLER_ANDROID_STORE !== "1", "現有 APK 流程僅供測試簽章，不可使用正式套件名稱");
  for (const file of [java,jar,...(signed ? [] : [keystore]),align,aapt,join(bin,"libclang.dll"),join(bin,"aarch64-linux-android24-clang.cmd")])
    check(existsSync(file),"缺少 Android 工具或原測試金鑰：" + basename(file));
  const cc = join(bin,"aarch64-linux-android24-clang.cmd");
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === "path");
  Object.assign(env,{
    [pathKey]: bin + ";" + join(env.JAVA_HOME,"bin") + ";" + env[pathKey],
    CC_aarch64_linux_android: cc, AR_aarch64_linux_android: join(bin,"llvm-ar.exe"),
    CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER: cc, LIBCLANG_PATH: bin,
    BINDGEN_EXTRA_CLANG_ARGS_aarch64_linux_android: '--target=aarch64-linux-android24 --sysroot="' + bin.replaceAll("\\","/") + '/../sysroot"',
    WRY_ANDROID_PACKAGE: "com.impellerai.localfirst", WRY_ANDROID_LIBRARY: "impeller_ai_lib"
  });
}

function msix(action, ...args) {
  run("powershell.exe","-NoProfile","-NonInteractive","-File","scripts/windows-signing.ps1",action,...args);
}

function verify(path, target, code, signed = false) {
  if (path.endsWith(".exe")) {
    const version = get("powershell.exe","-NoProfile","-NonInteractive","-Command",
      "(Get-Item -LiteralPath '" + resolve(path).replaceAll("'","''") + "').VersionInfo.ProductVersion");
    check(version === target, "Windows 安裝檔版本不符");
    return;
  }
  if (path.endsWith(".msix")) {
    msix("Verify",path,`${target}.${msixRevision(target)}`,path.replace(/_x64\.msix$/, "_publisher.cer"));
    return;
  }
  get(align,"-c","-P","16","4",path);
  const entries = get(aapt,"list",path).split(/\r?\n/);
  check(entries.includes("lib/arm64-v8a/libonnxruntime.so"),"缺少 Android ONNX Runtime");
  check(entries.includes("lib/arm64-v8a/libimpeller_ai_lib.so"),"缺少 Android 原生程式庫");
  verifyApk(get(aapt,"dump","badging",path),get(java,"-jar",jar,"verify","--print-certs",path),target,code,signed);
}

function build(mode, {target,newCode}, signed = false) {
  mkdirSync(out,{recursive:true});
  const dir = mkdtempSync(join(out,target+"-"));
  console.log("產物目錄",dir);
  const prefix = join(dir,"ImpellerPages_"+target);
  const assets = [];
  if (mode === "msix") {
    msix("Check");
    const pkg = prefix+"_x64.msix";
    const cert = prefix+"_publisher.cer";
    env.IMPELLER_MSIX_OUTPUT = pkg;
    try {
      logged(join(dir,"windows.log"),process.execPath,"scripts/msix.mjs","--personal",target);
    } finally {
      delete env.IMPELLER_MSIX_OUTPUT;
    }
    msix("Sign",pkg,`${target}.${msixRevision(target)}`,cert);
    assets.push(pkg,cert);
  } else if (mode !== "android") {
    const start = Date.now();
    logged(join(dir,"windows.log"),process.execPath,cli,"build","--ci","--bundles","nsis");
    const src = "src-tauri/target/release/bundle/nsis/Impeller Pages_"+target+"_x64-setup.exe";
    check(statSync(src).mtimeMs >= start,"拒絕使用舊安裝檔");
    const exe = prefix+"_x64-setup.exe";
    copyFileSync(src,exe);
    verify(exe,target,newCode);
    assets.push(exe);
  }
  if (mode === "android" || mode === "all") {
    androidEnv(signed);
    if (signed) env.IMPELLER_ANDROID_STORE = "1";
    const start = Date.now();
    logged(join(dir,"android.log"),process.execPath,cli,"android","build","--ci","--apk","--target","aarch64");
    const src = "src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk";
    check(statSync(src).mtimeMs >= start,"拒絕使用舊 APK");
    const apk = prefix+(signed ? "_arm64-signed.apk" : "_arm64-test.apk");
    const aligned = join(dir,"aligned-unsigned.apk");
    run(align,"-P","16","4",src,aligned);
    verifyApkMetadata(get(aapt,"dump","badging",aligned),target,newCode,signed);
    if (signed) {
      run("powershell.exe","-NoProfile","-NonInteractive","-File","scripts/sign-android.ps1",java,jar,aligned,apk);
    } else {
      run(java,"-jar",jar,"sign","--ks",keystore,"--ks-key-alias","androiddebugkey",
        "--ks-pass","pass:android","--key-pass","pass:android","--v4-signing-enabled","false","--out",apk,aligned);
    }
    verify(apk,target,newCode,signed);
    assets.push(apk);
  }
  const hashes = join(dir,"SHA256SUMS.txt");
  const manifest = assets.map(a => sha(a)+"  "+basename(a)+"\n").join("");
  writeFileSync(hashes,manifest);
  console.log(manifest);
  return {dir,assets:[...assets,hashes]};
}

function inspect(base, notes) {
  const changed = git("diff","--name-only",base,"--").split("\n");
  const untracked = git("ls-files","-z","--others","--exclude-standard").split("\0").filter(Boolean);
  for (const path of [...changed,...untracked]) {
    check(!/(^|\/)(\.env|\.dev\.vars|credentials\.json|keystore\.properties)(\.|$)|\.(pem|pfx|dpapi|jks|keystore|key|p12)$/i.test(path)
      || path.endsWith(".example"),"包含敏感檔名，請先檢查");
  }
  for (const file of untracked) {
    if (/\.(?:tsx?|m?js|md|toml|rs|json|txt|ps1)$/i.test(file) && statSync(file).size < 2_000_000) scan(read(file));
  }
  scan(git("diff","--no-ext-diff","--no-textconv","-U0",base,"--").split("\n").filter(l=>l.startsWith("+")).join("\n"));
  const status = git("status","--porcelain","--untracked-files=all");
  const dirty = status.split("\n").filter(l=>l && l !== "?? "+notes && l !== " M "+notes);
  return dirty.length;
}

function checkOrigin(tag,head) {
  for(const args of [[],["--push"]]) {
    check(/^https:\/\/github\.com\/hhs456\/impeller-ai-cloudflare(?:\.git)?$|^git@github\.com:hhs456\/impeller-ai-cloudflare(?:\.git)?$/.test(
      git("remote","get-url",...args,"origin")),"origin 不符");
  }
  check(git("branch","--show-current")==="main","請在 main 發布");
  const remote = git("ls-remote","origin","refs/heads/main").split("\t")[0];
  check(/^[0-9a-f]{40}$/.test(remote) && git("merge-base",remote,head) === remote,"遠端 main 有未整合變更");
  check(!git("ls-remote","origin","refs/tags/"+tag),"遠端標籤已存在");
  get("gh","auth","status","--hostname","github.com");
  check(get("gh","repo","view",repo,"--json","viewerPermission","--jq",".viewerPermission").match(/^(ADMIN|MAINTAIN|WRITE)$/),"GitHub 缺少寫入權限");
}

function release(mode, version, sources, stable) {
  check(version, "請指定版本，例如 npm run release:dry -- 0.3.3");
  const change = plan(sources,version);
  const tag = "v"+version;
  const base = git("describe","--tags","--match","v[0-9]*","--abbrev=0");
  const notes = "docs/releases/"+version+".md";
  check(base === "v"+change.version,"目前版本與最近的本機標籤不一致");
  check(!git("tag","--list",tag),"標籤已存在，請檢查上次發布狀態");
  check(existsSync(notes),"請先撰寫 "+notes);
  const body = notesFor(read(notes),change.newCode);
  const dirty = inspect(base,notes);
  console.log(base,"→",tag,"Android",change.code,"→",change.newCode,
    "\n說明",notes,"\nWindows x64 NSIS、Android arm64、SHA256SUMS.txt → GitHub",stable ? "正式版" : "預發布版");
  if (mode === "dry") androidEnv(true);
  for (const ext of ["p12","dpapi"]) {
    check(existsSync(resolve(import.meta.dirname,"../../../ImpellerAI-Secrets/android-signing/app-signing."+ext)), "缺少正式 Android 簽章檔案");
  }
  const oauth = desktopOAuth(env);
  check(oauth.IMPELLER_GOOGLE_DESKTOP_ID && oauth.IMPELLER_DRIVE_PROJECT, "請確認 Pages 桌面 Google OAuth 專案設定");
  if (mode === "dry") {
    console.log("待整理檔案",dirty,"個。僅檢查本機計畫，未改版、建置、連線或發布。");
    return;
  }
  check(!dirty,"請先整理並提交功能變更，發布只會提交版本與說明");
  const head = git("rev-parse","HEAD");
  // Check every commit, including additions reverted before release. Deleted
  // lines and context can contain fixtures already present in the base tag.
  scan(git("log","--format=%B",base+"..HEAD"));
  scan(git("log","-p","-U0","--no-ext-diff","--no-textconv","--format=",base+"..HEAD")
    .split("\n").filter(line=>line.startsWith("+")).join("\n"));
  checkOrigin(tag,head);
  run("git","diff","--check",base,"--");
  mkdirSync(out,{recursive:true});
  const logs = mkdtempSync(join(out,"checks-"));
  let built;
  let staged = false;
  try {
    for (const f of files) writeFileSync(f,change.output[f]);
    logged(join(logs,"release.log"),process.execPath,"--test","scripts/release.test.mjs");
    logged(join(logs,"vitest.log"),process.execPath,"node_modules/vitest/vitest.mjs","run");
    logged(join(logs,"rust.log"),"cargo","test","--locked","--offline","--manifest-path","src-tauri/Cargo.toml","--lib","--","--test-threads=1");
    built = build("all",change,true);
    copyFileSync(notes,join(built.dir,"notes.md"));
    check(files.every(f=>read(f)===change.output[f]) && read(notes)===body && git("rev-parse","HEAD")===head,
      "建置期間版本、說明或 HEAD 已變更");
    const allowed = new Set([...files,notes]);
    check(!git("diff","--cached","--name-only") && git("status","--porcelain","--untracked-files=all")
      .split("\n").every(line=>allowed.has(line.slice(3))),"建置期間出現其他變更");
    staged = true;
    run("git","add","--",...allowed);
    run("git","diff","--cached","--check");
    run("git","commit","-m","chore: prepare desktop and Android release","--",...allowed);
  } finally {
    if (!staged) for (const f of files) {
      if (read(f)===change.output[f]) writeFileSync(f,sources[f]);
    }
  }
  check(files.every(f=>read(f)===change.output[f]) && read(notes)===body && !git("status","--porcelain") && git("rev-parse","HEAD^")===head,"提交後狀態異常，未推送");
  const revision = git("rev-parse","HEAD");
  run("git","tag",tag,revision);
  run("git","push","--atomic","origin",revision+":refs/heads/main","refs/tags/"+tag);
  const {dir,assets}=built;
  const verifiedNotes = join(dir,"notes.md");
  check(read(verifiedNotes)===body,"說明檔內容已變更");
  gh("release","create",tag,...assets,"--verify-tag","--draft",...(stable ? [] : ["--prerelease"]),
    "--title","Impeller Pages "+tag,"--notes-file",verifiedNotes);
  const downloaded=mkdtempSync(join(dir,"verified-"));
  gh("release","download",tag,"--dir",downloaded);
  for (const file of assets) check(sha(file)===sha(join(downloaded,basename(file))),"GitHub 資產雜湊不符，保留草稿");
  const draft = JSON.parse(gh("release","view",tag,"--json","isDraft,isPrerelease,assets,body"));
  check(draft.isDraft && draft.isPrerelease === !stable && draft.assets.length===assets.length &&
    draft.body.replaceAll("\r\n","\n").trim()===body.replaceAll("\r\n","\n").trim(),"草稿內容不符，未公開");
  gh("release","edit",tag,"--draft=false",...(stable ? ["--prerelease=false","--latest"] : ["--prerelease"]));
  const published=JSON.parse(gh("release","view",tag,"--json","url,isDraft,isPrerelease,assets"));
  check(!published.isDraft && published.isPrerelease === !stable && published.assets.length===assets.length,"請核對遠端發布狀態");
  console.log("發布完成",published.url);
}

function main([mode,version,...extra]) {
  const signed = (["all","android"].includes(mode) && version==="--signed") ||
    (mode==="check" && extra.length===1 && extra[0]==="--signed");
  const windowsOnly = mode==="check" && extra.length===1 && extra[0]==="--windows";
  const stable = ["dry","publish"].includes(mode) && extra.length === 1 && extra[0] === "--stable";
  check(stable || windowsOnly || (signed && mode==="check") || !extra.length,"多餘的參數");
  const sources = Object.fromEntries(files.map(f=>[f,read(f)]));
  if (mode==="dry" || mode==="publish") return release(mode,version,sources,stable);
  check((!version || signed || mode==="check") && ["windows","msix","android","all","check"].includes(mode),"未知的打包指令");
  const change = plan(sources);
  if (mode==="check") {
    if (!windowsOnly) androidEnv(signed);
    const folder = version ?? change.version;
    check(folder === change.version || (folder.startsWith(change.version+"-") && /^[0-9.]+-[a-zA-Z0-9]+$/.test(folder)), "請指定目前版本的產物目錄名稱");
    const prefix = join(out,folder,"ImpellerPages_"+change.version);
    const sums = read(join(out,folder,"SHA256SUMS.txt")).trimEnd().split(/\r?\n/);
    const suffixes = windowsOnly && existsSync(prefix+"_x64.msix") ? ["_x64.msix","_publisher.cer"] : ["_x64-setup.exe"];
    if (!windowsOnly) suffixes.push(signed ? "_arm64-signed.apk" : "_arm64-test.apk");
    for (const suffix of suffixes) {
      const path = prefix+suffix;
      check(sums.includes(sha(path)+"  "+basename(path)), "產物雜湊不符");
      if (!suffix.endsWith(".cer")) verify(path,change.target,change.code,signed);
      console.log("核對通過",basename(path),sha(path));
    }
    return;
  }
  build(mode,change,signed);
}

try { main(process.argv.slice(2)); }
catch (error) {
  console.error(error.status !== undefined ? "外部命令失敗，結束碼 "+error.status : error.message);
  process.exitCode=1;
}
