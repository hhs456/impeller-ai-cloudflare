import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const read = path => readFileSync(path, "utf8");
export const sha = path => createHash("sha256").update(readFileSync(path)).digest("hex");
export const files = ["package.json", "package-lock.json", "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock", "src-tauri/tauri.conf.json"];

export function check(ok, message) {
  if (!ok) throw new Error(message);
}

export function versionParts(value) {
  check(typeof value === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value), "版本格式應為 X.Y.Z");
  const parts = value.split(".").map(Number);
  check(parts.every(x => x <= 65535), "超出 Windows 版本範圍");
  return parts;
}

export function plan(sources, next) {
  const [pkg, lock, cargo, rustLock, config] = files.map(f => sources[f]);
  const { version, bundle, identifier } = JSON.parse(config);
  const current = versionParts(version);
  const code = bundle.android.versionCode;
  check(Number.isSafeInteger(code) && code > 0 && code < 2100000000, "Android versionCode 無效");
  check(identifier === "com.impellerai.localfirst", "應用程式識別碼不符");
  const target = next ?? version;
  const parts = versionParts(target);
  if (next !== undefined) {
    const i = parts.findIndex((v, i) => v !== current[i]);
    check(i >= 0 && parts[i] > current[i], "新版本須高於目前版本");
  }
  const newCode = next === undefined ? code : code + 1;
  function replace(text, pattern, count = 1) {
    let seen = 0;
    const result = text.replace(pattern, (_, prefix, old) => {
      check(old === version, "版本不一致，請核對五個版本檔");
      seen++;
      return prefix + target;
    });
    check(seen === count, "找不到預期的版本欄位");
    return result;
  }
  const output = [
    replace(pkg, /^(  "version": ")([^"]+)/m),
    replace(lock, /^(  "version": "|    "": \{\r?\n      "name": "[^"]+",\r?\n      "version": ")([^"]+)/gm, 2),
    replace(cargo, /(\[package\]\r?\nname = "impeller-ai"\r?\nversion = ")([^"]+)/),
    replace(rustLock, /(\[\[package\]\]\r?\nname = "impeller-ai"\r?\nversion = ")([^"]+)/),
    replace(config, /^(  "version": ")([^"]+)/m).replace(/("versionCode": )\d+/, (_, prefix) => prefix + newCode)
  ];
  const npmLock = JSON.parse(output[1]);
  check(npmLock.version === target && npmLock.packages[""].version === target
    && JSON.parse(output[4]).bundle.android.versionCode === newCode, "版本計畫驗證失敗");
  return { version, target, code, newCode, output: Object.fromEntries(files.map((f,i) => [f,output[i]])) };
}

export const msixRevision = version => version === "0.5.0" ? "1" : "0";

export function sharedManifest(template, personal) {
  const name = personal ? "TinkerPump.ImpellerPages" : "TinkerPump.ImpellerPages.SharedProbe";
  const publisher = personal ? "CN=TinkerPump Impeller Pages" : "CN=TinkerPump Impeller Pages Probe";
  const display = personal ? "Impeller Pages" : "Impeller Pages (Shared DB Probe)";
  const result = template.replace("@NAME@", name).replace("@PUBLISHER@", publisher)
    .replaceAll("@DISPLAY@", display)
    .replace("@DESCRIPTION@", personal ? display : "Isolated MSIX testing only");
  check(result.includes('Name="'+name+'" Publisher="'+publisher+'"') &&
    (!personal || !/probe|testing only/i.test(result)), "MSIX 身分不符");
  return result;
}

export function scan(text) {
  check(!/-----BEGIN (?:\w+ )?PRIVATE KEY-----|(?:github_pat_|gh[pousr]_|sk-or-v1-|tvly-(?:dev|prod)-)[\w-]{24,}|AKIA[A-Z0-9]{16}|(?:authorization:\s*bearer|(?:api[_-]?key|password|secret|token)\s*[:=])\s*["']?[a-z0-9_./+=-]{24,}/i.test(text),
    "疑似包含敏感資訊，未輸出內容，請檢查變更及發布說明");
}

export function notesFor(text, code) {
  check(text.includes("## 本版更新") && text.includes("## 安裝注意事項")
    && text.includes("versionCode " + code) && !/TODO|待填|待補|\{\{/.test(text), "發布說明未完成或 versionCode 不符");
  scan(text);
  return text;
}

export function verifyApkMetadata(badging, target, code, signed = false) {
  const id = signed ? "com.tinkerpump.impellerpages" : "com.impellerai.localfirst";
  check(badging.includes("package: name='" + id + "' versionCode='" + code + "' versionName='" + target + "'")
    && /^native-code: 'arm64-v8a'\s*$/m.test(badging), "APK 版本、應用 ID 或 ABI 不符");
}
export function verifyApk(badging, cert, target, code, signed = false) {
  verifyApkMetadata(badging, target, code, signed);
  const expected = signed ? "7ba25e2213577238dc78b14417ca735099494b9fa487ecb7076cea2cc9d78df8" : "8bee89f143b794a6d8bf535968dc3c5bddd290ecf84b5314aa958ebb2fbf992c";
  const ids = [...cert.matchAll(/Signer #\d+ certificate SHA-256 digest: ([a-f0-9]+)/gi)];
  check(ids.length === 1 && ids[0][1].toLowerCase() === expected,
    "APK 與指定通路簽章不符");
}
