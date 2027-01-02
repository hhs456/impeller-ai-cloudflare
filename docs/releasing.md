# Windows 本機打包與 GitHub 預發布

使用現有的 Node.js、npm、Rust、Tauri、NSIS 與 Git。Android 依 [原生庫說明](../src-tauri/ANDROID.md) 設定 JAVA_HOME、ANDROID_HOME 及 NDK_HOME，使用 Android build-tools 36.0.0 和既有 ~/.android/debug.keystore。預設流程使用 Android SDK 測試簽章，核對 v0.3.2 公開憑證指紋，不建立新金鑰。Cargo 使用離線模式，Gradle、Tauri 仍需已有建置工具和快取。

## 常用指令

| 指令 | 結果 |
| --- | --- |
| `npm run package:windows` | Windows x64 NSIS 測試安裝程式 |
| `npm run package:msix` | [Windows x64 未簽章隔離測試包](plans/msix-probe.md)，不納入發布 |
| `npm run package:android` | Android arm64 APK，對齊後簽章 |
| `npm run package:all` | 同一版本的雙平台產物 |
| `npm run release:test` | 以合成資料測試版本、說明、敏感字串及 APK 檢查 |
| `npm run release:check -- 0.3.2-ABC123` | 指定目前版本的產物子目錄，重新核對雙平台成品。省略目錄時查舊版同名版本目錄 |
| `npm run release:dry -- 0.3.3` | 檢查本機版本、標籤、說明、常見敏感資訊及 Android 工具，列出待整理數量。不連線、不改版、不建置 |
| `npm run release -- 0.3.3` | 實際提交、推送並公開 GitHub 預發布版。僅在取得授權後執行 |

正式版須另有明確授權，使用 npm run release:dry -- 0.4.0 --stable 預檢後，以 npm run release -- 0.4.0 --stable 發布並標記為最新版本。省略 --stable 時仍為預發布。

以上版本為範例。打包沿用目前版號，結果放在 src-tauri/target/releases/版本-隨機碼/，包含 SHA256SUMS.txt 和建置日誌。Windows 安裝程式未簽章。預設 Android 測試版使用名稱結尾為 arm64-test.apk 的成品，明確選用正式簽章時只使用 arm64-signed.apk。不要上傳日誌、未簽章 APK 或整個目錄。

## 發布順序

1. 查 Git 狀態與最近的版本標籤。由 Codex 依實際差異撰寫 docs/releases/版本.md，使用繁體中文，包含「## 本版更新」、「## 安裝注意事項」及正確的 versionCode。只列已完成的使用者功能，說明費用、限制、簽章與未驗證項目。可參考 [0.3.3 草稿](releases/0.3.3.md)。不呼叫額外模型。
2. 先執行 dry，人工核對將推送的提交、說明及敏感資訊。掃描僅供輔助。功能變更須先獲授權並提交，發布命令僅納入版本檔與本版說明。確認 main、origin、gh 登入與寫入權限。不要輸出、保存或提交任何憑證。
3. 正式執行會更新 npm、Cargo、兩份 lockfile 與 Tauri 版本，Android versionCode 加一。跑腳本測試、Vitest、Rust 單執行緒測試及雙平台建置。核對安裝檔版本、APK 應用 ID、ABI、原生庫、對齊及簽章。
4. 建立版本提交與標籤，一次推送 main 及標籤到 hhs456/impeller-ai-cloudflare。以說明原文和兩個成品、校驗檔建立草稿。下載比對雜湊並核對說明後才公開為預發布版。Android APK 由正式金鑰簽署。Windows 程式碼簽章、Cloudflare 部署及 GitHub Actions 另行處理。

## 中斷處理

測試與建置失敗時會回復腳本寫入且未被另行修改的版本檔。進入 Git 暫存步驟後保留現場，先檢查 git status、HEAD、標籤、遠端分支和 GitHub 草稿。若已推送，只處理缺少的發布步驟，核對提交與資產後才公開。不得盲目重跑、刪除標籤或強制推送。平時只查摘要，需要時才讀取對應日誌。

## 第三方清單

原生版 build:native 在 Vite 之後執行 scripts/licenses.mjs，將 npm 已安裝的非開發相依、Windows 和 Android 的 Cargo normal 相依，以及 Gradle universalReleaseRuntimeClasspath 模組整理至 dist/third-party.json。使用本機快取與 Gradle 離線模式，Windows 打包亦需 Android 工具鏈。清單包含上游提供的授權檔或 POM 網址，未標示項目仍須人工核對。可獨立執行 node scripts/licenses.mjs node_modules/licenses-check.json 檢查。

## Impeller Pages 識別碼與簽章

- Windows 建置使用 tauri.windows.conf.json 的 com.tinkerpump.impellerpages。首次啟動前先完成外部備份、結束舊版並預留完整資料副本空間。詳見[遷移驗收](plans/distribution-identity-migration.md)。
- Android 預設 APK 使用 com.impellerai.localfirst 與既有測試憑證。IMPELLER_ANDROID_STORE=1 只供獨立的正式 ID 建置設定，Gradle applicationId 改用 com.tinkerpump.impellerpages，Kotlin 與 JNI 命名空間維持不變。現行測試簽署腳本拒絕此模式，簽署前也會檢查 APK 套件名稱。
- 正式發行前須另確認 Play 套件名稱、上傳金鑰、應用程式簽章和 Google OAuth 套件與憑證指紋。已配置本機正式簽章 APK，尚無 AAB 發布流程。勿把正式金鑰或密碼放進儲存庫。
### Windows Google Drive 登入

Windows 打包預設從儲存庫上兩層的 ImpellerAI-Secrets/google-desktop-pages.json 讀取桌面 OAuth 設定。完整的 IMPELLER_GOOGLE_DESKTOP_ID 與 IMPELLER_GOOGLE_DESKTOP_SECRET 優先，其次為 IMPELLER_GOOGLE_DESKTOP_JSON 指定的路徑。預設檔缺少時停用，不會自動切回 google-desktop.json。若需回復，明確指定舊檔並重新打包。不要提交 JSON 或輸出憑證。

更換 Google Cloud 專案後，先以隔離帳號驗證授權、資料集及雲端可見性。舊專案的隱藏資料可能無法由新專案讀取。不要把空白結果當作舊資料已刪除，也不要直接重新上傳。Android 須另行註冊相應專案的套件與簽章。
### Android 正式版簽章決策

正式版共用 com.tinkerpump.impellerpages。採用開發者持有的應用程式簽章金鑰。首次設定 [Play App Signing](https://developer.android.com/studio/publish/app-signing) 時選擇匯入自有金鑰，依 Play Console 當時提供的 PEPK 指示加密傳送。另用獨立的上傳金鑰。設定前確認套件可用，並核對公開憑證指紋。

| 產物 | 簽署者 | 用途 |
|---|---|---|
| GitHub 正式 APK | 開發者使用 app-signing | 供使用者安裝 |
| Play AAB | 開發者使用 upload | 驗證上傳者身分 |
| Play 配送 APK | Google 使用匯入的 app-signing | 安裝簽章應與 GitHub 正式 APK 相符 |
| 原測試 APK | 既有 debug 金鑰 | 舊 ID 測試，不加入正式更新鏈 |

- 在新 Google Cloud 專案註冊 Android OAuth 時使用正式套件名稱與 app-signing 憑證 SHA-1。Play 設定後再與 Play 顯示的應用程式簽章核對。上傳憑證不供裝置登入。
- 兩把金鑰分開加密保存，密碼另存密碼管理器。保留離線異地副本，在隔離位置驗證可開啟、別名與公開憑證 SHA-256 相符後再正式發行。不得提交密碼、私鑰、加密匯入包或金鑰庫。
- 兩通路共用遞增 versionCode。用隔離裝置分別測試 GitHub 到 Play、Play 到 GitHub 的較高版本更新，核對資料、登入及系統更新來源限制。舊測試版另走備份還原。
- 以上是採納的策略。GitHub 發布與預發布一律使用 app-signing 正式簽章。僅本機 package:android、package:all 省略 --signed 時使用舊測試簽章。
本機已建立兩份 PKCS12 金鑰庫，別名與檔名主體相同。密碼由目前 Windows 帳戶的 DPAPI 保護。已在原機驗證可攜備份復原、兩份憑證與 APK 簽署。跨機復原尚待驗收。請在原帳戶可用時以 keytool -importkeystore 將兩份金鑰分別匯出到離線磁碟的新金鑰庫，互動設定獨立備份密碼並保存於密碼管理器。核對復原後的公開指紋。僅複製 .dpapi 檔案不足以跨機復原。

- app-signing 公開憑證 SHA-256 7B:A2:5E:22:13:57:72:38:DC:78:B1:44:17:CA:73:50:99:49:4B:9F:A4:87:EC:B7:07:6C:EA:2C:C9:D7:8D:F8
- upload 公開憑證 SHA-256 01:9D:89:16:B8:51:ED:C1:48:89:8A:F7:CB:97:1B:73:B9:F9:92:65:5D:B1:FD:7B:F0:0E:0D:0D:A2:17:79:BA

### 本機正式簽章驗收

- 使用 npm run package:all -- --signed 或 npm run package:android -- --signed。不要另外設定 IMPELLER_ANDROID_STORE。發布預檢及發布要求使用預設 Pages 桌面 OAuth JSON，並檢查正式簽章檔案存在。此選項只改 Android 通路，Windows NSIS 仍未簽章。
- 由建置腳本設定正式 applicationId，先核對 ARM64、套件名稱及版本，再由 scripts/sign-android.ps1 使用儲存庫上兩層 ImpellerAI-Secrets/android-signing 的 app-signing.p12 與同名 .dpapi。僅原 Windows 帳戶可使用此密碼檔。缺少正式金鑰或解密失敗時不退回測試簽章。
- 雙平台成品可用 npm run release:check -- <產物子目錄> --signed 重新驗證。APK 簽章須符合上列 app-signing 公開憑證。僅安裝 arm64-signed.apk，不要散布 aligned-unsigned.apk 或日誌。
- Android 正式版與舊測試版分開儲存。先從舊版備份到外部位置，在新版預覽後還原，確認資料完整再登入。先確認 Google Drive 專案與遠端資料集，避免誤上傳。