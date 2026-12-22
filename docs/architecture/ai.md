# AI、Agent 與語意搜尋

[native-api.ts](../../src/lib/native-api.ts) 建立事件通道，呼叫 [lib.rs](../../src-tauri/src/lib.rs) 註冊的 `native_chat_stream`。接著查 [native_ai.rs](../../src-tauri/src/native_ai.rs) 的 `chat_stream`、`run_chat_stream`、`stream_provider_round`。[local_db.rs](../../src-tauri/src/local_db.rs) 的 `prepare_chat`、`complete_chat` 管理準備與持久化。請求期間避免長時間持有資料庫鎖。

| 情境 | 優先追蹤 | 測試篩選 |
|---|---|---|
| 串流取消 | [native-api.ts](../../src/lib/native-api.ts) → `cancel_native_chat` → `ChatCancellations`、`cancel_chat`。檢查重試及結算。 | [native-api.test.ts](../../src/lib/native-api.test.ts)、`chat_retry_with_embedding_rejects_replay_and_duplicate_settlement` |
| Agent 暫停與繼續 | [native_ai.rs](../../src-tauri/src/native_ai.rs) 的 `drive_agent`、`continue_agent_run`，[native-agent.ts](../../src/lib/native-agent.ts) 的 `handleNativeToolCall`，再查 `native_tool_result`。 | `agent_batch_resumes_without_resending_or_exceeding_budget` |
| 寫入工具 | 原生 `authorize_tool_operation` 與 [local_db.rs](../../src-tauri/src/local_db.rs) 的 `consume_agent_approval`。核對操作內容、作用域、過期及單次使用。 | `native_agent_approval_is_bound_expiring_and_single_use`、`native_agent_approval_commits_only_the_saved_transfer_once` |
| 模型、憑證 | [credentials.rs](../../src-tauri/src/native_ai/credentials.rs) 的 `credential_request`、`credential_status`，以及 [native_ai.rs](../../src-tauri/src/native_ai.rs) 的 `model_catalog_request`。密鑰由 OS 安全儲存管理，不放進可攜資料。 | `credential_status_exposes_only_flags_and_masked_suffix`、`model_catalog_normalizes_metadata_without_invalid_ids` |
| 用量及價格 | [usage.rs](../../src-tauri/src/native_ai/usage.rs) 的 `provider_usage`、`estimate_usage`、`chat_call_id` → [local_db.rs](../../src-tauri/src/local_db.rs) 的 `record_chat_usage` → [sync_outbox.rs](../../src-tauri/src/sync_outbox.rs) 的 `record_usage`。保留費率快照與去重。 | `native_usage_estimates_and_snapshots_prices`、`sync_history_preferences_and_usage_are_atomic` |
| 語意索引 | [native_semantic.rs](../../src-tauri/src/native_semantic.rs) 以 local_db::semantic 載入。查 `index_request`、`settings_request`。一般搜尋另見[本機查詢](local-data.md)。 | `reuses_unchanged_chunks_and_rejects_index_write_after_edit`、`traditional_chinese_scope_direct_priority_and_offline_fallback` |

[原生 AI 測試](../../src-tauri/src/native_ai/tests.rs)使用替身，憑證遮罩測試位於 credentials.rs。還原、刷新及同步不得重播工具、有效核准、生成、網搜或付費索引。

## 還原後的離線限制

[lib.rs](../../src-tauri/src/lib.rs) 取得共享權後先查 [restore_policy.rs](../../src-tauri/src/local_db/restore_policy.rs)。還原庫的一般請求走本機路由，僅讀取本機語意設定，不查系統鑰匙圈或模型目錄。串流聊天、網搜與工具提案在原生入口拒絕。保留業務偏好與對話歷史，偏好不能解除限制。未刪除目的裝置原有金鑰，尚無重新授權流程。
