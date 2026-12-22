# 前端與本機傳輸

## 入口

[useApp](../../src/lib/useApp.ts) 負責組合並維持原有 AppController。[功能 Hooks](../../src/lib/app/) 按責任分工。共用狀態及草稿由 useAppState 管理，讀寫分別查 useNoteCache、useNoteSaving 與 useNoteActions。工作區導覽查 useNavigation，標籤查 useTagActions，聊天查 useChatStream，匯入匯出查 useImportExport，搜尋查 usePanelEffects。同步入口是 Topbar → ManualSync。以下舊紀錄中的 useApp 業務函式請依名稱在 app 目錄定位。

[main.tsx](../../src/main.tsx) 在 native 模式動態載入 [native-api.ts](../../src/lib/native-api.ts)，以 [api.ts](../../src/lib/api.ts) 的 `setApiTransport` 註冊本機傳輸後才啟動 [App.tsx](../../src/App.tsx)。其他模式直接啟動。先查模式與傳輸，再追個別路由。

[App.tsx](../../src/App.tsx) 使用 [useApp.ts](../../src/lib/useApp.ts) 的 `useApp` 及 `AppController` 契約。重構保留呼叫端與回傳結構。[native-api.ts](../../src/lib/native-api.ts) 會分流 Wiki、標籤、匯出及聊天，普通請求才經 `local_api_request` 進 [lib.rs](../../src-tauri/src/lib.rs)。

## 定位與測試

| 情境 | 搜尋位置與不變條件 | 選用 Vitest |
|---|---|---|
| 初始化、傳輸、寫入錯誤 | [useApp.ts](../../src/lib/useApp.ts) 的 `loadBootstrap`，[api.ts](../../src/lib/api.ts) 的 `saveNoteRequest`。保留版本及 Wiki 錯誤資訊。 | [api.test.ts](../../src/lib/api.test.ts)、[native-api.test.ts](../../src/lib/native-api.test.ts) |
| 編輯與儲存 | [useApp.ts](../../src/lib/useApp.ts) 的 `commitDraft`、`saveNote`、`draftRevision`，再查 [editor-history.ts](../../src/lib/editor-history.ts)。舊回應不可蓋掉新草稿。 | [editor-history.test.ts](../../src/lib/editor-history.test.ts)、[useApp.test.ts](../../src/lib/useApp.test.ts) |
| 筆記清單與快取 | [note-snapshot.ts](../../src/lib/note-snapshot.ts) 的 `completeNoteList`、`sameNoteCacheGeneration`。核對工作區、重複 ID 及快取世代。 | [note-snapshot.test.ts](../../src/lib/note-snapshot.test.ts) |
| 工作區切換 | `selectNote`、`switchWorkspace`、[deferred-navigation.ts](../../src/lib/deferred-navigation.ts)、[workspace-view-state.ts](../../src/lib/workspace-view-state.ts)。分別檢查筆記及標籤草稿。 | [deferred-navigation.test.ts](../../src/lib/deferred-navigation.test.ts)、[workspace-view-state.test.ts](../../src/lib/workspace-view-state.test.ts) |
| 對話分頁與分支 | [useApp.ts](../../src/lib/useApp.ts) 的 `loadOlderMessages`、[chat-messages.ts](../../src/lib/chat-messages.ts) 的 `normalizeVariants`、`showPendingVariant`、`showCompletedVariant`，再查[chat-state.ts](../../src/lib/chat-state.ts)。區分顯示選版與持久歷史。 | [chat-messages.test.ts](../../src/lib/chat-messages.test.ts)、[chat-state.test.ts](../../src/lib/chat-state.test.ts)、[useApp.test.ts](../../src/lib/useApp.test.ts) |
| 暫態訊息與用量 | [chat-messages.ts](../../src/lib/chat-messages.ts) 的 `mergeChatTransientMessage`、`mergeConversationUsage`、`attachMessageUsage`。按呼叫 ID 去重，按訊息 ID 掛載用量。 | [chat-messages.test.ts](../../src/lib/chat-messages.test.ts) |
| 備份檔預覽 | [useBackupRestore](../../src/lib/useBackupRestore.ts) 與匯出共用忙碌狀態。preview_backup 無參數，取消不開窗。[BackupPreview](../../src/views/BackupPreview.tsx) 顯示摘要。Windows 可按「還原全部資料…」，由 [runRestore](../../src/lib/restore-backup.ts) 區分取消、安全失敗、重啟與未知結果。後兩者維持凍結。B6-3c-2a 由 App 每次渲染預覽時以 [restoreDraftBlockers](../../src/lib/restore-drafts.ts) 檢查筆記與標籤的修改、儲存或衝突、偏好差異、未送出的憑證及聊天輸入。只顯示類別，不自動保存或丟棄。空清單不代表可置換。B6-3c-2b 的準備流程見下節。成功後須重啟原生程序並清除舊工作區狀態，單純重載頁面無法解除 restart_required。目前關閉或卸載由 hook 以識別碼呼叫 discard_backup_preview。 | [useBackupRestore.test.ts](../../src/lib/useBackupRestore.test.ts) |
| 全部工作區備份 | [App.tsx](../../src/App.tsx) 的 Shell 持有 [useBackupRestore](../../src/lib/useBackupRestore.ts)，[Topbar](../../src/views/Topbar.tsx) 僅原生模式提供入口。確認後使用無參數 export_backup。 | [useBackupRestore.test.ts](../../src/lib/useBackupRestore.test.ts)、[原生輸出](sync-backup.md) |
| 匯出 | [native-conversation-export.ts](../../src/lib/native-conversation-export.ts)、[native-workspace-export.ts](../../src/lib/native-workspace-export.ts)。檢查對話版本與內容格式。 | [native-conversation-export.test.ts](../../src/lib/native-conversation-export.test.ts) |
| Wiki 或標籤 | [native-wiki-preview.ts](../../src/lib/native-wiki-preview.ts)、[native-tags.ts](../../src/lib/native-tags.ts)。寫入後續看[原生交易](local-data.md)。 | [native-wiki.test.ts](../../src/lib/native-wiki.test.ts)、[native-tags.test.ts](../../src/lib/native-tags.test.ts) |

## 還原準備

預覽由 Dialog 掛在 document.body，背景 shell 設為 inert。預覽期間既有工作仍可完成。工作提示來自 [useRestorePreparation](../../src/lib/useRestorePreparation.ts) 與 [restoreWork](../../src/lib/restore-work.ts)。只有呼叫 prepareRestore 時才會暫停新原生資料請求。繁忙就返回 null，無排隊或強制取消。取得暫停權後，下一個事件迴圈重查同一份預覽、最新已提交的 React 狀態、筆記和標籤 ref 及所有 saveInFlight。卸載或檢查失敗不進入確認。

[原生傳輸](../../src/lib/native-api.ts) 追蹤整段請求，另追蹤串流、取消及工具回報。關閉讀取端不代表原生工作已結束。凍結時輪詢與可見性恢復仍可能觸發前端回呼，但請求會在進入 IPC 前失敗。接入時須驗證取消後輪詢恢復、輸入法與延遲回呼。測試見 [restore-work.test.ts](../../src/lib/restore-work.test.ts) 及 useApp.test.ts 的 rechecks live edits。

[串流與工具](ai.md)另走 Tauri 命令。未來同步或還原後重新載入時，先收斂未保存草稿、未完成請求及生成。
