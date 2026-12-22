# SQLite 與業務交易

[lib.rs](../../src-tauri/src/lib.rs) 的 `run` 在 App 資料目錄開啟 impeller.sqlite，註冊 `LocalStore`。不要拿實際使用者資料庫做測試。一般請求經 `local_api_request` 進 [local_db.rs](../../src-tauri/src/local_db.rs)，沿 `request`、`request_with_web`、`route` 找業務處理。憑證、模型與語意設定先在 IPC 層分流。

[一致快照](sync-backup.md)由原生端提供正本路徑，另開唯讀連線，不占用 LocalStore 的寫入連線或執行遷移。

調整 schema 或訊息欄位時，核對 [備份白名單](../../src-tauri/src/local_db/backup/archive.rs) 與 `portable_metadata`。原始快照僅供原生端讀取。備份只保存可攜資料，索引與 embedding 狀態須重建。

[還原預檢](sync-backup.md)只在全新 SQLite 暫存庫載入白名單資料。[migration.rs](../../src-tauri/src/local_db/migration.rs) 的 `migrate_to_v11` 可供 schema 11 暫存庫先建立舊結構，填入資料後再由 `migrate` 補齊 v12。一般開庫仍以 `migrate` 升至 v12。預檢不取得 LocalStore 或現庫路徑。[backup_preview.rs](../../src-tauri/src/backup_preview.rs) 持有唯一的 Staged 暫存連線，關閉預覽、重新選檔或逾時時丟棄。[確認核心](sync-backup.md#b6-3a-原生確認與取用核心) 僅能一次取出同一份 Staged，已接平台提示，尚未呼叫 install。

## 跨程序排他

[database_owner.rs](../../src-tauri/src/database_owner.rs) 的 open 在開庫前以 File::try_lock 排他鎖定同目錄 impeller.sqlite.lock。鎖忙時第二個 App 請求退出，其他鎖定錯誤中止初始化。成功後由靜態 OWNER 持有檔案與路徑，直到程序結束，涵蓋關庫、重開及背景備份。鎖檔可以留存，不依存在與否判斷忙碌，不刪除也不隨正本置換。僅約束使用同一鎖的程序。離線測試篩選 database_owner::tests::excludes 及 database_owner::tests::lock_open。

Windows 跨程序還原測試篩選 windows_process_restart_preserves_restore_and_recovery_point。測試組態下，database_owner 持有的正本使用程序全域 GATE，其餘暫存庫保留各自的 test_gate。回復點檢查沿用 immutable=1 唯讀開啟，避免產生 WAL 或 SHM。詳見[程序重啟](sync-backup.md#b6-3c-2-前端與程序重啟)。

## 連線生命週期

LocalStore::open 建立單一 LiveConnection，configure 啟用 WAL，再執行 migrate。semantic_index 只限制索引工作。生成與索引在等待網路時可放開 SQLite 鎖，完成後仍會寫入。另有備份唯讀連線，換庫須先取得[程序內排他權](sync-backup.md)。

[lifecycle.rs](../../src-tauri/src/local_db/lifecycle.rs) 的 with_closed_database 先取得程序內排他權，再嘗試鎖定連線。交易未結束、wal_checkpoint(TRUNCATE) 未回傳三個零或 close 失敗均不得進入維護操作。操作期間持有鎖，不得回呼 LocalStore。操作成功或失敗都須留下完整可開啟的正本。reopen 僅讀寫既有 v12 庫，重設外鍵與 WAL，不建立或遷移。置換提交後即使已重開，仍由 [GATE](sync-backup.md#b6-3c-1-置換後隔離) 拒絕工作直到程序重啟。重開失敗時連線保持空缺，GATE 拒絕一般請求及備份。測試篩選 local_db::lifecycle::。
[回復點](sync-backup.md)的 with_recovery_point 在同一段排他期間建立完整副本並將正本及回復點路徑交給原生操作。建立、驗證、發布或輪替刪檔失敗時不執行操作，沿用 B5-2 重開流程。僅限已關閉且無附帶檔的正本，仍須避免舊版或其他工具同時開庫。

取得程序鎖後由 [open_after_lock](../../src-tauri/src/local_db/recovery/journal.rs) 檢查 restore.pending。無紀錄才執行一般 LocalStore::open。有紀錄時先回復原庫再用 reopen 開啟既有 v12 檔案。復原失敗時停止啟動，避免缺檔時建立空庫。不得只搬移活動中的主檔或直接刪除 WAL。

候選庫先經 [seal_candidate](../../src-tauri/src/local_db/recovery/journal.rs) 呼叫 reopen，完成 WAL 切換並關閉。確認檔頭與附帶檔後才進入正本維護，避免在置換後首次重開時轉換日誌模式。見[放行核對](sync-backup.md#b5-放行核對)。

## 還原裝置身分

[Staged::install](../../src-tauri/src/local_db/backup/archive/preflight/restore.rs) 在暫存庫同一交易替換 device_id 並新增 local_meta.restore_offline。dataset_id、revision、outbox、cursor 與待確認紀錄不變。存在待確認清單時另存 restore_pending_device 供備份重建。兩個本機鍵均不接受外部備份直接指定。詳見[同步與備份](sync-backup.md)。

## 寫入邊界

- 先查下表指定模組，其餘符號查 [local_db.rs](../../src-tauri/src/local_db.rs)。沿既有連線追到交易提交位置，同時核對 [sync_outbox.rs](../../src-tauri/src/sync_outbox.rs) 的異動紀錄。跨領域寫入須一起成功或回滾。
- Wiki 預覽不能取代交易內重驗。[wiki.rs](../../src-tauri/src/local_db/wiki.rs) 負責快照、成員版本、frontmatter 判斷與 QuickJS 驗證。更新與刪除仍由呼叫端傳入原交易。移轉與聊天上下文共用 `extract_transfer_wiki_links`，此解析器不負責核准寫入。[build.rs](../../src-tauri/build.rs) 透過 [wiki-check.ts](../../src-tauri/wiki-check.ts) 打包 [wiki-impact.ts](../../shared/wiki-impact.ts) 供 QuickJS 執行。路徑相容性用 [note-paths.json](../../shared/note-paths.json)。
- [migration.rs](../../src-tauri/src/local_db/migration.rs) 的 `migrate` 依 user_version 選擇升級路徑。v10 → v11 使用 [sync_history.sql](../../src-tauri/src/sync_history.sql)，v11 → v12 使用 [sync_store.sql](../../src-tauri/src/sync_store.sql)。保留拒絕未知新版及舊 pending 相容性。

| 情境 | 符號 | Rust 測試篩選 |
|---|---|---|
| 筆記新增與刪除 | [notes.rs](../../src-tauri/src/local_db/notes.rs) 的 `insert_note` 分配 revision 並記錄 outbox，`insert_note_row` 接受指定版本且不回送。刪除時 `delete_note` 同交易解除對話錨定。 | `duplicate_note_path_preserves_original_and_outbox`、`sync_explicit_note_revision_does_not_enqueue`、`sync_delete_note_checks_redirect_and_detaches_atomically` |
| 路徑、筆記儲存 | [notes.rs](../../src-tauri/src/local_db/notes.rs) 的 `normalize_note_path`、`update_note` → [wiki.rs](../../src-tauri/src/local_db/wiki.rs) 的 `validate_wiki_change` | `sync_note_paths`、`wiki_save_rechecks_membership_inside_transaction` |
| 偏好設定 | [settings.rs](../../src-tauri/src/local_db/settings.rs) 的 `update_settings` | `ai_preferences_persist_validate_and_seed_new_conversations` |
| 工作區 CRUD | [workspace.rs](../../src-tauri/src/local_db/workspace.rs) 的 `workspace_exists`、`update_workspace` | `workspace_patch_preserves_revision_on_name_collision` |
| 查詢與工作區隔離 | [search.rs](../../src-tauri/src/local_db/search.rs) 的 `list_notes`、`search_notes`、`keyword_notes` | `workspace_search_decodes_query_and_stays_in_scope` |
| 工作區移轉 | `agent_transfer_plan`、`execute_agent_transfer` | `workspace_transfer_preview_and_commit_revalidate_versions_and_links` |
| 刪除與級聯 | `delete_note`、`delete_workspace` | `sync_delete_workspace_rolls_back_cascade_and_groups_revisions` |
| 標籤頁、名稱與版本 | [tags.rs](../../src-tauri/src/local_db/tags.rs) 的 `load_tag_value`、`tag_index_state`、`invalidate_tag_page_index` | `native_tag_index_tracks_versions_and_keeps_tag_pages` |
| 標籤索引與重寫 | [index.rs](../../src-tauri/src/local_db/tags/index.rs) 的 `commit_tag_rewrite`、`update_tag_index` | `tag_index_records_new_identity_once` |
| 編輯、改名與別名 | [edit.rs](../../src-tauri/src/local_db/tags/edit.rs) 的 `create_workspace_tag`、`rename_workspace_tag` | `native_tag_import_preserves_uuid_and_rejects_other_workspace_collision` |
| 刪除與合併 | [merge.rs](../../src-tauri/src/local_db/tags/merge.rs) 的 `delete_tag`、`merge_tags` | `tag_revision_chain_and_delete_rollback`、`four_b_native_merge_and_delete` |
| 標籤解析與反向查詢 | [lookup.rs](../../src-tauri/src/local_db/tags/lookup.rs) 的 `resolve_hashtag_key`、`list_hashtag_sources` | `tag_page_description_links_are_indexed_and_protect_target_deletion` |
| 對話 | `visible_timeline`、`load_conversation_usage` | `conversation_history_pages_selected_variants_and_exports_raw_data` |
| 升級 | `migrate`、[同步狀態](sync-backup.md) | `upgrades_existing_v2_tag_database_to_note_name_index`、`upgrade_preserves_legacy_pending` |

主測試在 [local_db/tests.rs](../../src-tauri/src/local_db/tests.rs)，以 `local_db::tests::` 篩選。路徑相容性案例 `local_db::sync_note_paths` 仍在 local_db.rs，需單獨選取。
