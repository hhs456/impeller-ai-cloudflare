# 第一階段｜安裝識別、簽章與資料遷移

2027-01-01 · 依 0.4.6（56f63a3）原始碼與發布腳本盤點。未驗證實際安裝包、商店帳戶或裝置。下方現況表為切換前基準。Windows 已切換設定，Android 正式版可獨立選用新 ID。Android 正式金鑰已建立，測試版仍使用原測試金鑰。

## 升級決策

**Android 正式版採用 com.tinkerpump.impellerpages，既有測試版保留 com.impellerai.localfirst，規劃並存遷移。** 目前測試 APK 使用 release 套件名稱搭配測試金鑰。Gradle 的 .debug 後綴只用於 debug 變體。換成獨立正式簽章後，同 ID 且無受信任簽章延續關係的 APK 無法直接覆蓋，增加 versionCode 也無法解決。

| 選項 | 使用者影響 | 發布前工作 |
|---|---|---|
| 正式版另用新 ID（已採納） | 可保留舊版，匯出後在新版還原並逐項比對，驗收前不必移除舊版 | 確認新 ID 在 Google Play 可用，盤點 Gradle、Tauri、發布腳本、原生橋接、FileProvider、OAuth 套件與憑證註冊，測試回呼歸屬 |
| 沿用 com.impellerai.localfirst 並更換簽章（未採用） | 既有測試版使用者需先在其他隔離環境證明外部備份可還原，才能規劃移除舊版再安裝 | 提供遷移指引、保留舊版安裝包和外部備份。若有無法攜出的資料，暫緩切換 |

兩案都不延用 debug 金鑰作正式簽章。規劃 Play App Signing 時分開管理上傳金鑰與裝置實際驗證的應用程式簽章。GitHub 正式 APK 與 Play 配送版共用自有簽章、相同 ID 和遞增版本碼。Play 匯入自有簽章金鑰，AAB 使用獨立上傳金鑰，詳見[發行文件](../releasing.md)。記錄保管人、復原流程與公開憑證指紋，私鑰及密碼不得進入儲存庫。

**Windows 使用 com.tinkerpump.impellerpages，保留 com.impellerai.localfirst 原始資料。** 另向 Partner Center 確認套件 Name 與 Publisher。商店套件身分、側載測試憑證和 NSIS 發行簽章分別規劃。以 NSIS → MSIX 為跨通路移轉案例，不承諾原地升級。首次開啟前先用隔離帳戶確認封裝後的資料重新導向、鎖檔及解除安裝影響。同一路徑不得讓兩版交替改寫不同 schema，分離路徑則以備份還原為基準。

## 現況對照

| 項目 | Windows | Android |
|---|---|---|
| 發行 | Impeller AI，NSIS，現行流程未簽章 | arm64 測試 APK，SDK debug.keystore，腳本核對既有指紋 |
| 識別 | Tauri com.impellerai.localfirst，未見 MSIX Identity 設定 | namespace 和 applicationId 同為 com.impellerai.localfirst，versionCode 1024 |
| D 即 app_data_dir | 一般 NSIS 預期 %APPDATA%\com.impellerai.localfirst | 預設取 Android 應用私有 dataDir |
| L 即 app_local_data_dir | 一般 NSIS 預期 %LOCALAPPDATA%\com.impellerai.localfirst | 預設同取 dataDir，不硬編碼使用者路徑 |
| 憑證 | keyring 外掛，AI 長憑證支援分段 | keyring 外掛，Manifest 關閉自動備份，另有資料移轉排除規則 |

兩端均以執行期解析值為準。尚未驗證系統憑證庫跨版本可見性、解除安裝殘留或商店包的實際路徑。

| 項目 | 來源 | 遷移處理 |
|---|---|---|
| 筆記、對話等主資料 | D/impeller.sqlite，另有 impeller.sqlite.lock | 用應用內完整備份及預覽還原。不可直接複製活動中的單一 SQLite 檔或鎖檔 |
| 附件、歷史、尚未同步的修改與衝突 | 主庫及相關儲存 | 逐類核對。完整備份不保證含所有同步內部狀態，未解決衝突先保留雙方內容 |
| Drive 帳戶識別與防回滾紀錄 | D/drive-sites.sqlite | 保留舊環境，重新連結前核對資料集，避免把缺少進度當作空白雲端 |
| AI 連線與選擇 | L/ai-services.sqlite | 預期需重新設定。使用合成憑證確認備份、日誌及同步中無秘密 |
| AI、Drive、同步權杖 | keyring 等憑證存取流程 | 不手動搬移，預備逐裝置重新授權。舊版登出前確認不會撤銷新版授權 |
| 離線模型 | L/models/e5-614241f6-int8 | 缺少時由使用者選擇重新下載，驗證不影響基本離線操作 |

## 跨通路隔離驗收計畫（安裝包與實機待執行）

1. 在隔離 Windows 帳戶或 VM、Android 模擬器或測試機建立舊版基準。用合成工作區、繁中筆記、連結、對話、附件、歷史、未送修改及衝突。記錄各類數量、內容摘要與附件雜湊。
2. 匯出到卸載不會移除的位置。在另一乾淨環境先預覽、還原及重啟。確認各類差異，列出需另存的項目。無法保全資料即停止遷移。
3. 分別測同通路升級、NSIS → MSIX、測試 APK → 正式測試包。記錄簽章、路徑、雙開鎖、OAuth 回呼、重啟及離線操作。只用模擬授權，未另獲授權不連真實服務。
4. 模擬備份損毀、磁碟不足與還原中斷。驗證拒絕或復原後原資料完整，不建立空庫掩蓋失敗。失敗時停止寫入、保留原環境，在乾淨隔離環境用舊版與升級前備份復原，不用舊程式直接開啟已升級的資料庫。
5. 確認無自動同步。手動觸發模擬同步，檢查無重複上傳、遠端覆寫或遺失修改。完成比對前保留舊環境及外部副本。

## 核對入口

- [發布流程](../releasing.md)、[腳本](../../scripts/release.mjs)、[Tauri 設定](../../src-tauri/tauri.conf.json)、[Gradle](../../src-tauri/gen/android/app/build.gradle.kts)、[Manifest](../../src-tauri/gen/android/app/src/main/AndroidManifest.xml)
- [啟動](../../src-tauri/src/lib.rs)、[AI 設定](../../src-tauri/src/native_ai/services.rs)、[憑證](../../src-tauri/src/native_ai/services/vault.rs)、[Drive](../../src-tauri/src/personal_drive/native.rs)、[同步及備份](../architecture/sync-backup.md)
- [Android 更新條件](https://developer.android.com/google/play/app-updates)、[Android 簽章](https://developer.android.com/studio/publish/app-signing)、[MSIX 檔案重新導向](https://learn.microsoft.com/en-us/windows/uwp/porting/desktop-to-uwp-behind-the-scenes)
## 品牌切換與相容性

產品定名 Impeller Pages，助理沿用 Impeller AI。名稱決策不代表取得商標或商店名稱。現況表為 0.4.6 基準。

- 保留儲存庫、套件內部名稱及舊備份格式。NSIS 需驗證捷徑、安裝路徑、解除安裝登錄及舊版升級。
- Windows 已同步更新 src-tauri/src/local_db/backup/archive/preflight/d1.rs 的固定舊路徑。新舊庫同時存在時禁止自動覆寫。
- Android 正式簽章到位後才能以新 ID 發行。核對 scripts/release*.mjs、Gradle、Manifest、ProGuard、Kotlin 與 Rust JNI 類別路徑，避免誤改歷史資料格式。並存時逐一驗證登入與檔案分享目標。
## 目前實作與驗收

Windows 由 tauri.windows.conf.json 覆寫 ID。首次啟動若舊目錄存在且新目錄不存在，先鎖舊庫，在同層暫存目錄複製主庫、Drive 狀態、附件、復原點和視窗設定。SQLite 副本含 WAL，通過 integrity_check 後才發布。舊庫忙碌或仍有還原標記時先回舊版結束操作。新庫有還原標記時優先交由原復原機制。若新目錄缺主庫而舊目錄存在，先查明原因，不自行合併。

本機 AI 連線設定另在 LocalAppData 以硬連結發布已驗證副本，不取代既有檔案。兩個磁碟位置無法單一交易提交，主庫發布失敗時可能已留下新 AI 設定。未搬移系統憑證、WebView 資料或模型快取。中斷時可能留有 migration 暫存目錄，視同私人資料。保留舊庫的期間，若整個新目錄消失，下次可能重新讀取舊快照。不要交替編輯或同步兩個版本。

合成測試涵蓋已提交的 WAL、重啟不覆寫、舊庫鎖定、毀損、還原標記及附件副本。仍需隔離環境實測 NSIS 升級、磁碟不足、中斷、登入及正式版安裝。Android 已比對兩種合併 Manifest 並編譯正式 ID 的 Kotlin，未驗證正式簽章、OAuth 註冊、並存安裝或實機還原。
## 預發布前補充驗收

以上待驗項目以本節更新。0.4.6 本機測試包已由使用者確認 Windows 本機內容保留，AI 連線與 API 金鑰需重設。Android 使用正式套件及簽章。新 Google Cloud 專案實測 Windows 首次上傳、Android 下載及兩端增量往返成功。此結果不涵蓋全部資料逐項核對、衝突、容量與中斷情境。

已在本機以復原後的簽章庫完成 APK 簽署，與原 APK 憑證一致。上傳金鑰已驗證私鑰操作。跨機復原、Play 上傳、跨商店更新及正式版號升級仍待驗證。