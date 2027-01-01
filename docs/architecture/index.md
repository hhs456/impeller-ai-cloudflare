# Impeller AI 架構索引

先看 [Roadmap 交接摘要](../plans/local-first-roadmap.md) 確認交付範圍，再依下表選一份導引。每列從左到右是建議閱讀順序。搜尋符號即可定位，無須載入整個大檔。

## v3 模組

- [前端 Hooks](../../src/lib/app/) 由 useApp 組合，功能對照見[前端](frontend.md)。
- [SQLite](../../src-tauri/src/local_db/) 的 conversations、messages、chat_transactions、agent_transfer 分別負責對話、訊息編輯、聊天交易與移轉。
- [原生 AI](../../src-tauri/src/native_ai/) 的 catalog、stream、tool_dispatch、agent 分別處理模型目錄、串流、工具及執行迴圈。
- [手動同步與備份](sync-backup.md) 涵蓋原生確認、條件上傳、交易套用及裝置配對。

## 從修改需求找入口

| 要改什麼 | 優先閱讀 | 驗證入口 |
|---|---|---|
| 啟動、API 走錯環境 | [main.tsx](../../src/main.tsx) → [native-api.ts](../../src/lib/native-api.ts) → [lib.rs](../../src-tauri/src/lib.rs) | [前端](frontend.md) |
| 筆記清單與快取世代 | [note-snapshot.ts](../../src/lib/note-snapshot.ts) → [note-cache.ts](../../src/lib/note-cache.ts) → [useApp.ts](../../src/lib/useApp.ts) | [前端](frontend.md) |
| 編輯、切換、草稿 | [useApp.ts](../../src/lib/useApp.ts) → [editor-history.ts](../../src/lib/editor-history.ts) → [api.ts](../../src/lib/api.ts) | [前端](frontend.md) |
| 筆記改名、別名、Wiki | [native-wiki-preview.ts](../../src/lib/native-wiki-preview.ts) → [notes.rs](../../src-tauri/src/local_db/notes.rs) → [wiki.rs](../../src-tauri/src/local_db/wiki.rs) → [wiki-impact.ts](../../shared/wiki-impact.ts) → [sync_outbox.rs](../../src-tauri/src/sync_outbox.rs) | [資料](local-data.md) |
| 離線索引與反向連結 | [啟動與異動](../../src/lib/useApp.ts) → [索引管理](../../src-tauri/src/local_db/indexes.rs) → [原生解析](../../src-tauri/wiki-check.ts) → [標籤投影](../../shared/local-tags.ts) | GET /api/workspaces/{id}/indexes 補齊、POST 強制重建。local_wiki_sources 為可丟棄快取，不參與同步與可攜備份。 |
| 向量模型目錄與選擇 | [EmbeddingModelPicker](../../src/views/EmbeddingModelPicker.tsx) → [原生模型目錄](../../src-tauri/src/embedding_models.rs) | GET 讀本機、POST 更新公開目錄。semantic_preferences 為裝置設定。note_embedding_chunks 保存切塊文字與向量，可攜備份不含此表。啟用共享後只交換向量與驗證資料。 |
| 手動向量共享 | [交換流程](../../src-tauri/src/manual_sync/vectors.rs) → [原生快取](../../src-tauri/src/semantic_cache.rs) → [Worker](../../worker/vector-cache.ts) | 見[向量共享](sync-backup.md#語意向量共享)。 |
| 索引管理與語意批次 | [設定](../../src/views/IndexSettings.tsx) → [批次](../../src/lib/semantic-batch.ts) → [原生向量](../../src-tauri/src/native_semantic.rs) | 手動逐篇呼叫，原生端以模型、切塊版本及筆記修訂判定進度。 |
| 標籤與索引 | [native-tags.ts](../../src/lib/native-tags.ts) → [tags.rs](../../src-tauri/src/local_db/tags.rs) → [sync_outbox.rs](../../src-tauri/src/sync_outbox.rs) | [資料](local-data.md) |
| 工作區移轉 | [native-agent.ts](../../src/lib/native-agent.ts) → [local_db.rs](../../src-tauri/src/local_db.rs) → [sync_outbox.rs](../../src-tauri/src/sync_outbox.rs) | [資料](local-data.md) |
| 還原後身分及離線限制 | [restore.rs](../../src-tauri/src/local_db/backup/archive/preflight/restore.rs) → [restore_policy.rs](../../src-tauri/src/local_db/restore_policy.rs) → [lib.rs](../../src-tauri/src/lib.rs) | [同步與備份](sync-backup.md)、[AI](ai.md) |
| 候選庫 WAL 與放行核對 | [候選庫產生](../../src-tauri/src/local_db/backup/archive/preflight/restore.rs) → [seal_candidate](../../src-tauri/src/local_db/recovery/journal.rs) | [放行核對](sync-backup.md#b5-放行核對) |
| 置換紀錄與啟動復原 | [database_owner.rs](../../src-tauri/src/database_owner.rs) → [journal.rs](../../src-tauri/src/local_db/recovery/journal.rs) 的 open_after_lock、install_sealed、resume | [同步與備份](sync-backup.md) |
| 本機回復點 | [recovery.rs](../../src-tauri/src/local_db/recovery.rs) 的 with_recovery_point → create → verify → publish_file | [同步與備份](sync-backup.md) |
| 啟動鎖與跨程序排他 | [lib.rs](../../src-tauri/src/lib.rs) setup → [database_owner.rs](../../src-tauri/src/database_owner.rs) open、source | [資料](local-data.md) |
| WAL 與連線關閉、重開 | [lifecycle.rs](../../src-tauri/src/local_db/lifecycle.rs) 的 with_closed_database → run_closed → reopen | [資料](local-data.md) |
| 還原期間的工作互斥與置換後隔離 | [restore_gate.rs](../../src-tauri/src/restore_gate.rs) → [lib.rs](../../src-tauri/src/lib.rs)、[backup_export.rs](../../src-tauri/src/backup_export.rs) | [同步與備份](sync-backup.md) |
| 還原確認核心與平台視窗（尚未接 IPC） | [confirmation.rs](../../src-tauri/src/backup_preview/confirmation.rs) | [同步與備份](sync-backup.md#b6-3a-原生確認與取用核心) |
| 還原前工作檢查 | [useRestorePreparation.ts](../../src/lib/useRestorePreparation.ts) → [restore-work.ts](../../src/lib/restore-work.ts) ← [native-api.ts](../../src/lib/native-api.ts) | [前端](frontend.md) |
| 預覽草稿提示 | [restore-drafts.ts](../../src/lib/restore-drafts.ts) → [BackupPreview.tsx](../../src/views/BackupPreview.tsx) | [前端](frontend.md) |
| 備份選檔與預覽 | [useBackupRestore.ts](../../src/lib/useBackupRestore.ts) → [backup_preview.rs](../../src-tauri/src/backup_preview.rs) → [BackupPreview.tsx](../../src/views/BackupPreview.tsx) | [同步與備份](sync-backup.md)、[前端](frontend.md) |
| 還原預檢與預覽 | [preflight.rs](../../src-tauri/src/local_db/backup/archive/preflight.rs) 的 `inspect` → [validate.rs](../../src-tauri/src/local_db/backup/archive/preflight/validate.rs) → [invalid.sql](../../src-tauri/src/local_db/backup/archive/preflight/invalid.sql) | [同步與備份](sync-backup.md) |
| App 備份入口 | [Topbar.tsx](../../src/views/Topbar.tsx) → [useBackupRestore.ts](../../src/lib/useBackupRestore.ts) → export_backup | [前端](frontend.md)、[同步與備份](sync-backup.md) |
| 原生備份輸出 | [backup_export.rs](../../src-tauri/src/backup_export.rs) 的 `export_backup` → [Windows](../../src-tauri/src/backup_export/windows.rs) 或 [Android](../../src-tauri/src/backup_export/android.rs) | [同步與備份](sync-backup.md) |
| 備份格式與欄位 | [archive.rs](../../src-tauri/src/local_db/backup/archive.rs) 的 `write_archive`、`TABLES` → [sync_bundle.rs](../../src-tauri/src/sync_bundle.rs) 的 `project` | [同步與備份](sync-backup.md) |
| SQLite 一致快照 | [backup.rs](../../src-tauri/src/local_db/backup.rs) 的 `snapshot` | [同步與備份](sync-backup.md) |
| SQLite 升級 | [migration.rs](../../src-tauri/src/local_db/migration.rs) → [sync_history.sql](../../src-tauri/src/sync_history.sql) → [sync_store.sql](../../src-tauri/src/sync_store.sql) | [資料](local-data.md) |
| 對話顯示、分支、用量與匯出 | [chat-messages.ts](../../src/lib/chat-messages.ts) → [chat-state.ts](../../src/lib/chat-state.ts) → [useApp.ts](../../src/lib/useApp.ts) → [native-conversation-export.ts](../../src/lib/native-conversation-export.ts) | [前端](frontend.md) |
| 串流、取消、工具核准 | [native-api.ts](../../src/lib/native-api.ts) → [lib.rs](../../src-tauri/src/lib.rs) → [native_ai.rs](../../src-tauri/src/native_ai.rs) → [local_db.rs](../../src-tauri/src/local_db.rs) | [AI](ai.md) |
| AI 憑證 | [credentials.rs](../../src-tauri/src/native_ai/credentials.rs) → [native_ai.rs](../../src-tauri/src/native_ai.rs) | [AI](ai.md) |
| 價格與用量 | [usage.rs](../../src-tauri/src/native_ai/usage.rs) → [local_db.rs](../../src-tauri/src/local_db.rs) → [sync_outbox.rs](../../src-tauri/src/sync_outbox.rs) | [AI](ai.md) |
| 偏好設定、工作區管理 | [settings.rs](../../src-tauri/src/local_db/settings.rs) 或 [workspace.rs](../../src-tauri/src/local_db/workspace.rs) | [資料](local-data.md) |
| 搜尋及 embedding | [note-search.ts](../../src/lib/note-search.ts) → [search.rs](../../src-tauri/src/local_db/search.rs) → [native_semantic.rs](../../src-tauri/src/native_semantic.rs) | [AI](ai.md) |
| 變更包、重試與端點 | [sync_bundle.rs](../../src-tauri/src/sync_bundle.rs) → [sync_store.rs](../../src-tauri/src/sync_store.rs) → [sync_provider.rs](../../src-tauri/src/sync_provider.rs) | [同步與備份](sync-backup.md) |

## 相依方向

- 原生模式由 React 經傳輸介面進 Tauri。Rust 管理 SQLite、交易、憑證與執行權限。前端可預覽，不能自行核准寫入。
- SQLite 是各裝置正本。一般編輯只記本機異動。雲端交換須另由使用者觸發。現有內容匯出無法完整復原資料庫。
- 原生前端仍引用部分 worker 純規則。改共用規則時檢查兩端使用處，不引入 D1、舊 Worker 執行環境或外部服務依賴。

## 最小驗證

在專案根目錄依導引選一個受影響案例。Rust 篩選要確認實際執行數大於零。Vitest 用現有本機相依。僅用隔離資料，禁止測試連往正式服務。

~~~powershell
cargo test --offline --manifest-path src-tauri/Cargo.toml --lib workspace_search_decodes_query_and_stays_in_scope
npm test -- src/lib/editor-history.test.ts
~~~

拆檔時就地更新對應連結、符號及測試。進度與未來目錄只記在 Roadmap。

## Cloudflare 網頁版封存

2027-01-02 在本機建立 archive/cloudflare-web 分支及 cloudflare-web-archive-20270102 標籤，均指向 71a119b0de1adce7fb74bded287a941a518c08ed。已推送至 origin 並核對兩個參照。整理前在 Windows 使用 Node.js 26.14.0、npm 11.21.3 和既有相依通過型別檢查及 PWA 建置。未驗證線上服務，封存不含正式資料或憑證。

還原時使用獨立工作樹，沒有本機標籤時可改用上方提交雜湊。

    git worktree add --detach ../impeller-cloudflare-web cloudflare-web-archive-20270102

在新目錄依該版 README 操作。經授權後使用 npm ci 還原相依，執行 npm run build。僅以隔離的本機 D1 和合成資料測試。

- main 的原生前端輸出 dist/。shared/ 下的 capabilities、agent-operations、agent-actions 共用 AI 目錄及確認規則，domain 處理筆記路徑，conversation-export 與 chat-timeline 處理對話匯出。後兩者仍引用 src/lib/types.ts 型別。原生授權與交易由 Rust 控制。
- 保留 worker/manual-sync.ts、checkpoint.ts、history-pack.ts、storage-budget.ts、vector-cache.ts、原生舊資料匯入及公開站 worker/public-page.ts。公開站輸出 dist-public/。
- 主線已移除舊 PWA、專用 Worker、D1 遷移檔、Cloudflare Access 登入與舊版測試。src/main.tsx 載入 native-api 後才啟動介面，本機服務未就緒時不退回瀏覽器請求。線上下架及資料清除另行決策。
- 本機備份 cloudflare-web-archive-20270102-71a119b.zip 含 593 個已追蹤檔案，包括 .kilo/plans 的 34 份歷史計畫。已逐檔核對 Git 內容（忽略 CRLF 與 LF 差異）。ZIP 不含 Git 歷史。可解壓至空白目錄查閱舊版 README.md，或使用上方工作樹方式還原。
