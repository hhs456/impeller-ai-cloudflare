# Agent 工作區清單續讀計畫

## 目標與現況

依 `.kilo/plans/1797049177955-ai-capability-awareness.md` 批次 3 第一項，讓 Agent 可以逐頁讀取目前已驗證使用者完整的自有工作區清單。

- `worker/agent-workspace-tools.ts` 的 `list_workspaces` 查詢 `LIMIT 51`，回傳最多 50 筆及 `hasMore`，但無 continuation cursor。
- `TOOL_CATALOG.list_workspaces` 目前不接受參數，因此模型無法取得後續頁。
- 人用 bootstrap `/api/bootstrap` 已回傳 owner 範圍內完整工作區，前端未見 50 筆截斷；本次不改人用 UI 或 bootstrap API。

## 實作決策

1. 維持每頁 50 筆及既有排序 `updated_at DESC, name COLLATE NOCASE ASC`，以最後一筆的 `updated_at`、`name`、`id` 作 keyset continuation，加入 `id` 作唯一排序 tie-breaker。
2. 游標採版本化 base64url JSON，解碼後嚴格驗證版本、時間、名稱及 ID 欄位長度；無效游標明確回錯並要求重新從第一頁開始，不靜默重設到第一頁。游標只影響排序位置，每頁仍重新套用 owner filter，不作授權憑證。
3. 有後續頁時回傳 `hasMore: true` 與 `nextCursor`；最後一頁回傳 `hasMore: false` 且不給下一游標。工作區摘要仍只包含既有 ID、名稱、說明、更新時間及筆記數，不讀取筆記正文。
4. system prompt 指示模型僅在使用者明確要求清單時呼叫；若回傳 `hasMore`，使用原樣 `nextCursor` 續讀並合併頁面。達到本輪工具呼叫或上下文上限時必須如實標示部分清單，不可宣稱完整。
5. 使用 keyset 避免固定資料集中的重複／跳頁；多次工具呼叫間若工作區被新增、刪除或重新命名，排序集合會變動，本功能不建立跨請求資料庫快照。

## 實作步驟與驗收

1. 新增游標編碼／解碼與欄位驗證，更新 `list_workspaces` schema、SQL、結果及操作目錄。
2. 擴充工具提示，清楚要求 Agent 續讀所有頁面或揭露頁數限制。
3. 測試超過 50 個 owner 工作區的多頁完整性、固定排序與 tie-breaker、跨頁無重複、owner 隔離、下一游標、最後一頁及無效／偽造游標。
4. 確認 `/api/bootstrap` 與 UI 不需修改；執行相關 Worker 測試、完整 `npm test`、`npm run build` 及 `git diff --check`。

## 不在本計畫範圍

- 不更改對話或筆記清單的既有 100 筆分頁。
- 不調整人用工作區列表、bootstrap payload 或新增 UI 分頁。
- 不實作 `transfer_notes` 移轉修改；依主計畫，工作區清單續讀完成後，下一步先獨立回溯並重現移轉失敗，再另行規劃修正。
- 不執行 D1 migration 或對遠端 D1 寫入測試。

## 執行結果

- 已完成：Agent `list_workspaces` 每頁回傳最多 50 筆，加入版本化 base64url keyset cursor，依更新時間、大小寫不敏感名稱及 ID 排序；後續頁重新套用 owner filter，無效游標會明確拒絕。
- 已完成：工具 schema、操作目錄及 system prompt 支援自動續讀；受呼叫數／上下文限制時要求模型揭露清單不完整。
- 確認人用 `/api/bootstrap` 已無 50 筆限制，因此未修改 UI/API。
- 驗證：`npm test` 通過（30 個測試檔、131 項）；`npm run build` 與 `git diff --check` 通過。
- 未執行遠端資料庫測試。游標跨請求不固定快照；若分頁期間工作區排序欄位變更，清單可能相應變動。
