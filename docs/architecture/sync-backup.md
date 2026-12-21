# 同步與備份

## 目前可追蹤的本機實作

下列 Rust 模組由 [local_db.rs](../../src-tauri/src/local_db.rs) 以 path 宣告。業務交易已記錄異動。變更包、狀態與 Provider 各有離線驗證，尚未接成正式上下載流程。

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

## 尚待實作

- **B2～B6** 以一致快照為基礎，排除秘密及執行狀態。驗證 WAL、損毀、空間不足、斷電與雙平台回復。內容匯出不具此保證。
- **S1～S6** 串接上述模組。測試遺失回應、同筆衝突、不同資料合併、舊備份重新接入及交易回滾。替身測試不代表引擎已放行。
- **U1～U3、C1～C4** 僅手動連線，確認無背景請求，驗證授權、費用及限額。實際 R2 驗證另需授權。

完整放行條件見 [Roadmap](../plans/local-first-roadmap.md)。
