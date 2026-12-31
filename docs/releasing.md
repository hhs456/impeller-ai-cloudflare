# Windows 本機打包與 GitHub 預發布

使用現有的 Node.js、npm、Rust、Tauri、NSIS 與 Git。Android 依 [原生庫說明](../src-tauri/ANDROID.md) 設定 JAVA_HOME、ANDROID_HOME 及 NDK_HOME，使用 Android build-tools 36.0.0 和既有 ~/.android/debug.keystore。腳本只使用 Android SDK 預設測試簽章，核對 v0.3.2 公開憑證指紋，不建立新金鑰。Cargo 使用離線模式，Gradle、Tauri 仍需已有建置工具和快取。

## 常用指令

| 指令 | 結果 |
| --- | --- |
| `npm run package:windows` | Windows x64 NSIS 測試安裝程式 |
| `npm run package:android` | Android arm64 APK，對齊後簽章 |
| `npm run package:all` | 同一版本的雙平台產物 |
| `npm run release:test` | 以合成資料測試版本、說明、敏感字串及 APK 檢查 |
| `npm run release:check -- 0.3.2-ABC123` | 指定目前版本的產物子目錄，重新核對雙平台成品。省略目錄時查舊版同名版本目錄 |
| `npm run release:dry -- 0.3.3` | 檢查本機版本、標籤、說明、常見敏感資訊及 Android 工具，列出待整理數量。不連線、不改版、不建置 |
| `npm run release -- 0.3.3` | 實際提交、推送並公開 GitHub 預發布版。僅在取得授權後執行 |

正式版須另有明確授權，使用 npm run release:dry -- 0.4.0 --stable 預檢後，以 npm run release -- 0.4.0 --stable 發布並標記為最新版本。省略 --stable 時仍為預發布。

以上版本為範例。打包沿用目前版號，結果放在 src-tauri/target/releases/版本-隨機碼/，包含 SHA256SUMS.txt 和建置日誌。Windows 安裝程式未簽章。Android 僅使用名稱結尾為 arm64-test.apk 的成品。不要上傳日誌、未簽章 APK 或整個目錄。

## 發布順序

1. 查 Git 狀態與最近的版本標籤。由 Codex 依實際差異撰寫 docs/releases/版本.md，使用繁體中文，包含「## 本版更新」、「## 安裝注意事項」及正確的 versionCode。只列已完成的使用者功能，說明費用、限制、簽章與未驗證項目。可參考 [0.3.3 草稿](releases/0.3.3.md)。不呼叫額外模型。
2. 先執行 dry，人工核對將推送的提交、說明及敏感資訊。掃描僅供輔助。功能變更須先獲授權並提交，發布命令僅納入版本檔與本版說明。確認 main、origin、gh 登入與寫入權限。不要輸出、保存或提交任何憑證。
3. 正式執行會更新 npm、Cargo、兩份 lockfile 與 Tauri 版本，Android versionCode 加一。跑腳本測試、Vitest、Rust 單執行緒測試及雙平台建置。核對安裝檔版本、APK 應用 ID、ABI、原生庫、對齊及簽章。
4. 建立版本提交與標籤，一次推送 main 及標籤到 hhs456/impeller-ai-cloudflare。以說明原文和兩個成品、校驗檔建立草稿。下載比對雜湊並核對說明後才公開為預發布版。Cloudflare 部署、正式簽章及 GitHub Actions 均獨立於此流程。

## 中斷處理

測試與建置失敗時會回復腳本寫入且未被另行修改的版本檔。進入 Git 暫存步驟後保留現場，先檢查 git status、HEAD、標籤、遠端分支和 GitHub 草稿。若已推送，只處理缺少的發布步驟，核對提交與資產後才公開。不得盲目重跑、刪除標籤或強制推送。平時只查摘要，需要時才讀取對應日誌。

## 第三方清單

原生版 build:native 在 Vite 之後執行 scripts/licenses.mjs，將 npm 已安裝的非開發相依、Windows 和 Android 的 Cargo normal 相依，以及 Gradle universalReleaseRuntimeClasspath 模組整理至 dist/third-party.json。使用本機快取與 Gradle 離線模式，Windows 打包亦需 Android 工具鏈。清單包含上游提供的授權檔或 POM 網址，未標示項目仍須人工核對。可獨立執行 node scripts/licenses.mjs node_modules/licenses-check.json 檢查。
