# 同步與備份

## 手動同步

頭像 → 設定 → 同步（`SyncSettings.tsx`）。`manual_sync/settings.rs` 離線驗證格式，依 HTTPS 來源與資料集將權杖存入系統憑證庫，留空沿用同一組憑證。舊版使用者需儲存一次。來源、資料集與上次成功時間存於 `local_meta.sync_settings`（鍵名 sync_settings），不隨邏輯備份匯出。頭像 → 手動同步（`ManualSync.tsx`）選上傳或下載。`manual_sync.rs` 讀取已存設定並經原生確認後連線。完整同步成功時更新時間，舊版服務的相容上傳保留原時間，單批成功仍可能有待送變更。還原後的離線隔離仍有效。

- 伺服器需另外設定，未隨 App 部署。專用 [Worker](../../worker/manual-sync.ts) 使用 [Wrangler 範例](../../wrangler.sync.example.jsonc)。將 DATASET 設為來源裝置的資料集 ID，SYNC 綁定專用私有 R2 bucket。以 Worker secret DEVICE_TOKENS 設定每台裝置各自的高熵隨機權杖，至少 32 個隨機位元組以無填充 base64url 編碼，多組用逗號隔開。移除該權杖即可撤銷。不得使用 Cloudflare 管理金鑰當裝置權杖。
- 兩端輸入相同 HTTPS 來源（不含路徑）及資料集 ID，各用自己的權杖。來源端按上傳，若有多批則再按直到沒有待送。新裝置在空白庫按下載，成功後一起寫入資料集 ID 和進度。已綁定的庫拒絕切換端點。上傳發現遠端領先會提示先下載。下載不順帶上傳。
- [同步模組](../../src-tauri/src/sync_bundle/) 的 transfer 處理固定批次、條件提交與回執。download 取回固定鏈，apply 在單一交易內寫入一般資料與附件事件、去重並推進進度。conflicts 以本機版本和下載內容重驗選版，僅處理同路徑、未分組的筆記雙改。一次至多十篇一起選版。雙方內容留在本機 local_meta 的 sync_conflict 記錄，尚無查閱介面，完整備份不含這些記錄。
- 下載一次最多 256 包、16,384 操作、64 MiB。超限會停止，暫無分頁補齊。伺服器可讀內容。Worker 使用條件寫入更新鏈，限制已提交內容合計 8 GiB 及 16,384 包。孤立物件、請求及帳戶其他用量另計，沒有費用保證。0.2.0 已用隔離資料驗證專用 Worker 與 R2。費用、實機憑證庫及雙平台互還仍待驗證。
- Windows 和 Android 共用同一還原命令。下方為舊版實作紀錄，平台範圍以本節和 v3 為準。

## 0.2.0 檔案與容量

建議先備份並升級所有裝置。舊 App 無法解析附件事件或新增偏好。新版 App 先驗證 /head，協定 2 支援檔案。只有舊格式游標搭配 /usage 空白 400 或 404 才採相容模式。附件與引用事件留在本機，已固定批次沿用原篩選方式。服務更新後再次手動上傳。檔案本體與同步包分開傳送，中斷可能留下未引用物件，缺檔可再次下載。

部署專用 Worker 時沿用 DATASET、DEVICE_TOKENS、SYNC 與私有 bucket，加入範例中的 CAPACITY 綁定和 SQLite migration。容量預設為 8,000,000,000 bytes。使用 R2_ACCOUNT_ID 與 Worker secret R2_METRICS_TOKEN 查詢[帳號用量](https://developers.cloudflare.com/api/r2/buckets/metrics/methods/list/)。僅在帳號 R2 由本專案獨占且所有寫入經此 Worker 時，才可省略兩者並設 R2_EXCLUSIVE=true。增加其他 bucket 或寫入來源前先切換到帳號用量模式。盤點依物件大小，無法保證[每月費用](https://developers.cloudflare.com/r2/pricing/)。容量政策更新會比對版本，衝突時先下載並重新設定。

所有完整裝置權杖均須受信任，可讀寫整個資料集與政策。選配 FILE_ACCESS 為 JSON，鍵是權杖 SHA-256 小寫十六進位，值為工作區 ID 陣列。含星號代表完整存取。受限權杖只能查詢和下載指定工作區的檔案，無法操作一般同步包、向量或容量政策。

## 語意向量共享

同步設定的 vectors 預設關閉，僅保存在此裝置。啟用後，手動確認會列出向量。一般同步成功後，包含零變更，按原方向交換所有工作區目前模型的快取。待送筆記不參與，衝突及未確認上傳不進入交換。向量失敗不改動筆記游標，重試時重新查詢缺少項目。同步本身不呼叫模型。

Worker 在驗證裝置與 dataset 後分流。POST /vectors/check 接收最多 32 個識別碼，依序回傳存在旗標。PUT /vectors/object 只建立新物件，GET /vectors/object 讀取，兩者以 id 查找，限制 1 MiB。識別碼串接兩個 SHA-256 十六進位摘要，對應 v1/{dataset}/vectors/v1/{model}/{note}.bin。模型摘要含 provider、model_id 和切塊版本，筆記摘要含工作區、筆記 ID、修訂、版本及依序排列的切塊摘要。

IV01 格式依序為魔術字、128 字元識別碼、小端序 u32 維度與塊數、每塊 SHA-256 及 f32le 向量，最後附整體 SHA-256。原生交易重新切塊並驗證後整篇寫入。未知維度可從有效物件學得。原文及憑證不放入向量物件。向量可能透露內容，摘要無法防止獲授權的寫入者偽造。舊版本及損壞物件不自動清除，關閉共享也不刪除既有物件。

## 既有本機實作

下列 Rust 模組由 [local_db.rs](../../src-tauri/src/local_db.rs) 以 path 宣告。業務交易已記錄異動。變更包、狀態與 Provider 各有離線驗證。

| 責任 | 入口與限制 | Rust 測試篩選 |
|---|---|---|
| 交易內異動 | [sync_outbox.rs](../../src-tauri/src/sync_outbox.rs) 的 `record_operation`、`record_message`、`portable_message`、`record_workspace_cascade`。保留原子群組與墓碑。 | `sync_message_groups_revisions_and_rolls_back_failures` |
| 投影與固定批次 | [sync_bundle.rs](../../src-tauri/src/sync_bundle.rs) 的 `prepare`、`project_history`、`validate_references`。重試以固定內容為準。 | `four_c_frozen_history_and_retry`、`four_d_history_cascade_and_restart`、`four_d_hard_limit_preserves_queue` |
| v12 進度 | [sync_store.sql](../../src-tauri/src/sync_store.sql) 定義 sync_progress、sync_pending、sync_processed。[sync_store.rs](../../src-tauri/src/sync_store.rs) 依資料集與端點建立 `Scope`，查 `progress`、`pin`、`remember`。 | `endpoint_isolation_and_reopen`、`upgrade_preserves_legacy_pending` |
| 遠端契約 | [sync_provider.rs](../../src-tauri/src/sync_provider.rs) 的 `Provider` 提供 `head`、`fetch`、`commit`、`receipt`。fake 僅供測試。 | `two_devices_join_and_provider_failures` |

舊 manifest 缺父游標時需提供原值並核對摘要，不能猜測或清空待送。傳輸錯誤不代表提交失敗，需查證收件結果。超大群組目前重組仍需整包記憶體。

## SQLite 一致快照

[backup.rs](../../src-tauri/src/local_db/backup.rs) 的 `snapshot` 在唯讀交易內先讀 schema 固定 WAL 視圖，再以 rusqlite 的 Online Backup API 每次複製 128 頁。後續提交留在正本。遇到 Busy 或 Locked 即回傳錯誤，不交付部分結果。長時間讀取可能使 WAL 暫時增長。

成功時回傳 SQLite 私有暫存庫連線，關閉即清理。原始快照仍可能含敏感資料與執行狀態，禁止直接匯出。離線 Rust 篩選 `local_db::backup::`，涵蓋 WAL、未提交寫入與回滾、分頁間並行提交及快照完整性。

## 備份格式 v1

[archive.rs](../../src-tauri/src/local_db/backup/archive.rs) 的 `write_archive` 只接受原生端指定的正本路徑及輸出串流。UTF-8 JSON Lines 每行以 LF 結尾。首行記錄 impeller-backup、格式版本、schema 12、資料集、來源裝置及 UTC 封裝時間。來源裝置只供追溯固定批次，不授予裝置身分。中間每行為 table 與 data。末行 sha256 是先前所有位元組（含 LF）的 SHA-256 小寫十六進位摘要。寫入或 flush 失敗須丟棄輸出。摘要可檢查意外損毀，無法驗證來源。

- `TABLES` 列出業務、標籤及別名、對話分支、偏好、用量與版本欄位。訊息透過 `portable_metadata` 保留引用、提案內容、工具結果及時間軸，移除控制訊息、執行及核准資料。偏好不代表執行授權。
- outbox 按 sequence 排序，以 [project](../../src-tauri/src/sync_bundle.rs) 的 change 保存當時版本或墓碑，保留 op、群組及前後 revision。還原時需轉回本機 payload 格式並核對固定批次。保留 cursor、pending_upload 清單、待確認操作順序與去重摘要（十六進位）。
- 僅逐筆輸出白名單，不輸出 SQLite 頁面、附帶檔、裝置憑證、向量與索引。檔案為明文，使用者自行寫入筆記或對話的秘密仍會保留。
- [隔離測試](../../src-tauri/src/local_db/backup/archive/tests.rs) 篩選 `local_db::backup::archive::`。核對單檔、來源 WAL 標記、歷史與待確認狀態、摘要和未知格式拒絕。

## 原生備份輸出

[lib.rs](../../src-tauri/src/lib.rs) 在開庫成功後記錄正本路徑。[export_backup](../../src-tauri/src/backup_export.rs) 無路徑或內容參數，選定目的地後才透過 `write_archive` 串流。成功回傳 true，取消回傳 false，錯誤以代碼拒絕。備份含明文業務內容，目的地由使用者選擇。

- [Windows](../../src-tauri/src/backup_export/windows.rs) 用 GetSaveFileNameW 選新檔。同目錄建立唯一 .part，寫入並同步後以 MoveFileW 發布。既有檔名回報 exists。一般失敗移除暫存檔，程序中斷或無刪除權限仍可能殘留。
- [Android](../../src-tauri/src/backup_export/android.rs) 經 [BackupPlugin.kt](../../src-tauri/gen/android/app/src/main/java/com/impellerai/localfirst/BackupPlugin.kt) 啟動 ACTION_CREATE_DOCUMENT。僅接受 SAF 文件，背景執行緒透過 JNI 轉交複製的描述符。失敗嘗試刪除本次新文件，無法清理回報 partial_file。提供者可能延後寫回，管線無法保證落盤。
- [Manifest](../../src-tauri/gen/android/app/src/main/AndroidManifest.xml) 關閉自動備份，搭配 [舊版規則](../../src-tauri/gen/android/app/src/main/res/xml/backup_rules.xml) 及 [雲端與裝置移轉規則](../../src-tauri/gen/android/app/src/main/res/xml/data_extraction_rules.xml) 排除私庫。使用者匯出的副本由所選位置管理。
- Windows 離線 Rust 篩選 `backup_export::`。Android 依 [原生庫建置](../../src-tauri/ANDROID.md) 檢查 arm64，並在 src-tauri/gen/android 執行 `./gradlew.bat --offline :app:compileArm64ReleaseKotlin :app:processArm64ReleaseResources`。實機需用隔離資料驗證選檔、取消、拒絕權限、寫入失敗清理及輸出摘要。

## 還原預檢與預覽

[preflight.rs](../../src-tauri/src/local_db/backup/archive/preflight.rs) 的 `inspect` 接收原生讀取串流。僅解析 JSON Lines v1。暫定整檔 512 MiB、每行 64 MiB（含 LF），超限拒絕。輸出端共用同一上限，計入摘要行，超限時呼叫端須丟棄部分輸出。核對標頭、時間、SHA-256、結尾與欄位白名單。schema 11 僅支援沿用 v1 業務欄位且沒有 v12 端點表的邏輯資料，以合成資料驗證。原始 SQLite 檔不在支援範圍。

- 每次新建私有暫存庫。從 change 還原歷史 payload 後以 project 重驗。[validate.rs](../../src-tauri/src/local_db/backup/archive/preflight/validate.rs) 及 [invalid.sql](../../src-tauri/src/local_db/backup/archive/preflight/invalid.sql) 檢查 SQLite 完整性、外鍵、工作區、標籤、對話分支、用量、版本鏈及同步範圍。整份佇列重用 validate_references。固定批次依原裝置及父游標離線重建，核對摘要與 op 清單。
- Preview 僅含來源資訊、摘要、大小及數量。legacyPending 是缺少固定批次紀錄的舊清單數，尚無法核對父游標及重試摘要，不能據此放行上傳。Staged 保有暫存連線，丟棄即關閉。來源 device_id 只供查驗，後續置換必須建立新身分。摘要無法認證來源，預覽也不構成置換授權。
- [合成測試](../../src-tauri/src/local_db/backup/archive/preflight/tests.rs) 篩選 `local_db::backup::archive::preflight::`。同步核對升級時可另選 `upgrade_preserves_legacy_pending` 及 `upgrades_existing_v2_tag_database_to_note_name_index`。

## B5-1 工作互斥

[restore_gate.rs](../../src-tauri/src/restore_gate.rs) 的 GATE 限同一程序。[lib.rs](../../src-tauri/src/lib.rs) 一般 API（含索引）、聊天、提案與網搜從入口到返回持有共享權，涵蓋等待及結算。取消與工具回覆可繼續。兩平台在 [stream](../../src-tauri/src/backup_export.rs) 取得共享權，範圍從實際輸出開始，不含選檔。未來手動同步須涵蓋完整工作。

B5 原生置換已使用工作鎖，Windows 由 restore_backup 呼叫。begin_restore 遇既有工作回報 database_busy，待結束後重試，不強制取消。取得排他權後新工作立即失敗，避免排隊跨庫。須持有到重開或回滾成功，若兩者都失敗必須維持停用。跨程序排他另見 B5-4，舊畫面隔離見 B6-3c-1。離線測試篩選 restore_gate::。

## B5-2 關閉與重開

[連線生命週期](local-data.md)已提供原生維護入口，供 Staged::install 執行置換。WAL checkpoint 成功不能保證其他程序此後不再寫入。實際換庫前仍須確保跨程序排他，處理附帶檔與中斷復原。重開只確認版本、可寫及 WAL，完整性與正本選擇須由後續回復點及置換流程負責。

## B5-3 本機回復點

[recovery.rs](../../src-tauri/src/local_db/recovery.rs) 在 B5-2 關庫後檢查 WAL、SHM 及 journal 均不存在。將原庫串流到同目錄下的 recovery 私有子目錄，保留裝置身分、同步狀態及可能含敏感資訊的原始頁面。限本機復原，禁止上傳或作為跨裝置備份。跨程序限制見 B5-4。

- 新建唯一 .part，複製時算 SHA-256，落盤後重讀比對，透過唯讀 immutable 連線核對 v12、integrity_check 及 foreign_key_check。Windows 以 MoveFileExW WRITE_THROUGH 發布，Unix 使用 rename 及目錄同步。摘要不認證來源。
- 檔名為 20 位遞增序號、連字號、摘要與 .sqlite。發布成功才依序號由新到舊驗證舊份，超過三份有效副本才刪除較舊有效檔。損毀或無法驗證者保留且不計入三份，中斷殘留 .part 不參與輪替，實際檔數可能超過三份。
- [隔離測試](../../src-tauri/src/local_db/recovery/tests.rs) 篩選 local_db::recovery::。置換及啟動復原見 B5-5。實際掉電與 Android 檔案系統行為待驗證。

## B5-4 啟動鎖

[程序排他](local-data.md)與 GATE 分工。新版 App 在整個程序期間持有鎖。Windows 選檔與 Android SAF 回呼由 database_owner::source 取得已鎖定的正本路徑，實際串流仍須取得 GATE 共享權。啟動復原應在 Owner::acquire 成功後、LocalStore::open 前執行。此鎖無法阻止外部 SQLite 工具或舊版直接存取正本。

## B5-5 置換紀錄與啟動復原

[journal.rs](../../src-tauri/src/local_db/recovery/journal.rs) 只處理原生端產生的同目錄 .candidate。install_sealed 由 B5-6 的原生暫存庫產生候選檔。不得讓 WebView 指定候選檔。

1. 在程序鎖、GATE 與關庫期間建立回復點。核對正本及回復點一致，驗證候選庫並同步落盤。將版本、回復點檔名及紀錄摘要寫入暫存檔，同步後更名為 restore.pending。未成功發布前不替換正本。
2. 同目錄更名置換，重驗候選摘要、SQLite 完整性及外鍵。實際重開成功後將 pending 更名為唯一 .done 才放行工作。.done 可清理，殘留不觸發回復。置換操作回報錯誤且 pending 仍在時，先回滾再開庫。
3. 啟動取得程序鎖後若仍有 pending，一律回復原庫。只從私有目錄比對紀錄指定的回復點，驗證後複製到新暫存檔再置換，保留原回復點。正本已符合原摘要時略過複製。重開前再次中斷可重試。紀錄、回復點損毀或有非空 WAL、rollback journal 時停止，不建立空庫。空間不足可能需先釋放空間再啟動。

[隔離測試](../../src-tauri/src/local_db/recovery/journal/tests.rs) 篩選 local_db::recovery::journal::。透過合成檔案重建中斷階段，未驗證實際斷電、作業系統寫回順序或完整 App 啟動。完成界線為 SQLite 重開，後續 UI 初始化失敗不會自動撤銷已完成置換。

## B5-6 新身分及待確認批次

[Staged::install](../../src-tauri/src/local_db/backup/archive/preflight/restore.rs) 消耗 inspect 產生的私有暫存庫，交易內換發裝置 ID 並標記離線。使用 SQLite Backup API 產生同目錄唯一候選檔，再交 B5-5。失敗時嘗試清理候選檔，程序中斷仍可能留下私有暫存檔。

- v1 固定批次摘要包含原 device_id。只要仍有 pending_upload 清單，還原庫再次備份時 sourceDeviceId 沿用批次來源，供預檢重建。無清單則輸出目前裝置 ID。來源不代表執行或上傳授權，舊清單也不補猜父游標。
- [restore_policy.rs](../../src-tauri/src/local_db/restore_policy.rs) 依本機標記限制遠端操作。sync_bundle::prepare 拒絕離線還原庫的所有端點。後續同步須先處理原批次對帳與明確授權，未提供解除限制介面。
- [隔離測試](../../src-tauri/src/local_db/backup/archive/preflight/tests.rs) 篩選 preflight::tests::restore_tests。真實 IPC、平台檔案讀取、畫面快取切換與重新授權尚未驗收。

## B5 放行核對

B5 原生核心已條件式放行。B5-7 已修正 8fe7b95 核對時發現的候選庫日誌切換風險。以下沿用 Windows 合成資料與子程序證據，平台驗收仍待確認。

| 條件 | 既有證據及限制 |
|---|---|
| 工作與鎖定 | B5-1、2、4 涵蓋互斥、WAL 讀者及子程序。既有工作未結束會拒絕還原。未實測完整 IPC 競爭，正式同步尚未接入。 |
| 完整回復點與空間不足 | B5-3 核對完整副本與三份有效輪替，模擬部分寫入後空間不足。未驗證實際磁碟滿或回滾空間不足後重試。 |
| 中斷與啟動 | B5-5 覆蓋階段模擬、缺庫、重開失敗、損毀拒絕與重啟。完成界線為 SQLite 重開。未驗證實體斷電、完整 App 啟動或 Android。 |
| 身分與授權 | B5-6 驗證新 ID、持久離線、拒絕準備上傳及再次備份的批次一致性。未實測 WebView 與系統鑰匙圈。 |

**B5-7 候選庫 WAL**　[write_candidate](../../src-tauri/src/local_db/backup/archive/preflight/restore.rs) 產生候選檔後，[seal_candidate](../../src-tauri/src/local_db/recovery/journal.rs) 先在私有候選檔上切換 WAL，避免正本置換後才改寫 SQLite 檔頭。關閉後確認無附帶檔、檔頭第 18、19 位元組（從 0 起算）均為 2，再核對摘要、完整性、外鍵並同步落盤。失敗時不進入正本維護。未知非空附帶檔仍阻止回復。

[新增測試](../../src-tauri/src/local_db/recovery/journal/tests.rs) 使用實際匯出及 B4 預檢資料。locked_wal_conversion 驗證 SQLite 讀鎖阻擋模式切換，原庫及回復點不變。archive_candidate_reopen 驗證重開不改變候選摘要，模擬完成更名前中斷及空 WAL、SHM 殘留，重啟後原庫與回復點逐位元組相同。未實測斷電。

## B6-1 備份操作

原生版右上角頭像選單「備份全部資料」涵蓋所有工作區的已儲存資料。[useBackupRestore](../../src/lib/useBackupRestore.ts) 在確認、選檔與寫入期間防止重複觸發。選檔取消不顯示成功，只有原生回傳 true 才回報寫入，partial_file 提醒勿用殘檔還原。外部檔案提供者仍可能延後寫回。

[模擬 IPC 測試](../../src/lib/useBackupRestore.test.ts) 篩選 npm test -- src/lib/useBackupRestore.test.ts。平台驗收時另核對提示、取消、同名衝突、權限、空間不足、殘檔及輸出摘要。

## B6-2 選檔與預覽

原生版選單「預覽備份檔」呼叫 [preview_backup](../../src-tauri/src/backup_preview.rs)，不接收路徑或 URI。[Windows](../../src-tauri/src/backup_preview/windows.rs) 使用 GetOpenFileNameW 唯讀開檔。[Android](../../src-tauri/src/backup_preview/android.rs) 經 [BackupPlugin](../../src-tauri/gen/android/app/src/main/java/com/impellerai/localfirst/BackupPlugin.kt) 的 ACTION_OPEN_DOCUMENT 取得 content 文件，JNI 複製唯讀描述符，不保留 URI 權限。取消回傳 null。讀取或預檢失敗不發布預覽。

原生端一次只接受一個預覽請求。B4 inspect 串流完成即關檔，以隨機 UUID 綁定同一份 Staged。前端只收到識別碼及摘要，排除資料集與裝置 ID。重新選檔前丟棄前次結果，關閉時 discard_backup_preview 按 ID 釋放，五分鐘後原生端也會按 ID 清理。逾時後畫面可保留摘要。canRestore 由原生平台決定。

## B6-3a 原生確認與取用核心

[confirmation.rs](../../src-tauri/src/backup_preview/confirmation.rs) 的 confirm 與選檔共用互斥鎖。僅供原生端接入平台提示，禁止 IPC 傳入核准值。提示從 Staged 取得數量與 SHA-256，等待期間不鎖住暫存庫，允許關閉及逾時清理。提示前及同 ID 原子取出時均檢查單調時鐘。取消、錯誤或等待遭丟棄時清除相符預覽。取出後無法再撤銷或重試，失敗須重新預檢。

B6-3a 僅以模擬提示測試。

## B6-3b 平台確認視窗

backup_preview::confirm 僅供原生協調流程呼叫，不可由前端單獨呼叫。Windows 使用有擁有者的 MessageBoxW，預設取消，僅 IDOK 放行。Android 沿用 BackupPlugin 的 confirmRestore，由 AlertDialog 正向按鈕設定確認，關閉時回傳一次，Activity 暫停會關閉視窗。平台錯誤不放行。視窗開啟期間若預覽過期，確認後仍拒絕取用。

尚待實機驗收預設焦點、取消、背景切換、逾時及 Rust 與 Kotlin 串接。後續將同一份 Staged 交給 install，沿用 B5 排他、回復點及離線限制。既有工作忙碌時拒絕。

## B6-3c-1 置換後隔離

journal::resume 在有 pending、操作成功、重開及完成標記成功時回報已置換。lifecycle 在同一段排他期間將程序全域 GATE 設為 RestartRequired。所有經 operation 的請求及再次 begin_restore 均拒絕，避免舊畫面延遲寫入。未提供解鎖 IPC。回滾成功或一般維護完成恢復 Ready，重開失敗保持 Offline。

單純重載 WebView 或重建 Android Activity 不會重設程序全域狀態。開放入口前須驗證兩平台能安全重新啟動程序。測試篩選 restore_boundary，以每個隔離庫獨立的 Gate 模擬新程序。

## B6-3c-2 前端與程序重啟

2a 已完成[草稿提示](frontend.md)，2b 已加入[工作追蹤與準備檢查](frontend.md#還原準備)。Windows 的 [restore_backup](../../src-tauri/src/backup_preview.rs) 只接受識別碼，原生確認後使用一次性 Staged 建立候選庫並置換。成功時確認 GATE 已封鎖，再顯示完成提示、退出程序，由使用者手動重開。Android 未註冊此命令。

- 接入時先呼叫 prepareRestore，繁忙或有草稿就返回，不自動送出。取得的暫停權僅限目前 WebView，不能證明原生端閒置。原生端仍須自行確認、一次取用並取得 GATE 排他權。取消或確認安全回滾才恢復操作，結果不明保持封鎖。
- 2c-1 [Windows Rust 子程序測試](../../src-tauri/src/local_db/backup/archive/preflight/tests/process_restart.rs) 以合成備份進行置換。第一個程序釋放 LocalStore 後仍持有啟動鎖並拒絕工作，競爭程序無法開庫。退出後新程序取得鎖，驗證 bootstrap、筆記、遠端存取封鎖及原庫回復點雜湊與內容。未經 Tauri 視窗或實際 WebView。
- 2c-2 windows_tauri_restore_exit_and_reopen 已用隔離資料與隱藏 WebView2 視窗驗證 Tauri 退出、冷啟動及離線限制。尚未實測正式介面選檔與確認。
- 2c-3 Android MainActivity.onCreate 只設定畫面，返回桌面、重建 Activity 或移除工作卡片均不可當作程序已結束。先在隔離裝置驗證完成置換後從系統設定強制停止再手動開啟，未確認可靠流程前維持停用。
- 兩平台均須確認舊程序結束、新程序重新進入 setup、啟動復原與鎖定成功，舊工作區狀態不回寫，B5 回復點可用且維持 restore_offline。不得以頁面重載或解鎖命令解除 RestartRequired。

## 尚待實作

- **B6** 串接回復點選取與 Android 還原。驗證損毀、空間不足、斷電與雙平台回復。內容匯出不具此保證。
- **S1～S6** 串接上述模組。測試遺失回應、同筆衝突、不同資料合併、舊備份重新接入及交易回滾。替身測試不代表引擎已放行。
- **U1～U3、C1～C4** 僅手動連線，確認無背景請求，驗證授權、費用及限額。實際 R2 驗證另需授權。

完整放行條件見 [Roadmap](../plans/local-first-roadmap.md)。
