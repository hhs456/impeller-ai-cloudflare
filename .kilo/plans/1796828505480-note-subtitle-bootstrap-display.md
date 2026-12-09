# 錨定筆記對話副標題持久化與標題同步

## 目標

- 修正重新載入後錨定筆記對話副標題從 bootstrap 對話清單遺失的問題。
- 讓對話選擇器與目前對話標題區使用一致的辨識文字：`筆記名稱 · 副標題`；副標題為空時沿用既有對話標題。
- 不更動副標題儲存格式、Agent 工具、推理載入流程或資料庫 schema。

## 現況

- `worker/index.ts` 的 `/api/bootstrap` 對話清單查詢未選取 `subtitle`。
- `src/lib/types.ts` 的 `Conversation.subtitle` 已可選，對話選擇器已依筆記名稱及副標題組合標籤。
- `src/views/workspace/ChatPanel.tsx` 的目前標題區仍固定顯示「對話」。

## 實作範圍

1. 在 `/api/bootstrap` 對話查詢加入 `subtitle`，保留現有所有權條件與排序，不回傳其他使用者資料。
2. 將錨定筆記對話標籤顯示邏輯整理為清單與標題區共用的語義；標題區顯示筆記名稱及副標題，未設定副標題時退回既有對話標題。一般對話的標題行為維持不變。
3. 新增或擴充 Worker API 測試，驗證 bootstrap 回應含有已儲存副標題及非錨定對話資料，並確認所有者範圍不變。使用現有 Vitest，不新增測試框架。
4. 執行完整測試與建置；透過既有本機登入情境手動修改副標題後重載，確認清單與目前標題區顯示一致。

## 驗收條件

- 已有副標題的錨定筆記對話在 `/api/bootstrap` 回應中包含 `subtitle`。
- 修改副標題、重新載入應用程式後，選擇器及目前對話標題區仍顯示 `筆記名稱 · 副標題`。
- 清除副標題後重載，兩處都使用既有對話標題作為後備文字。
- 一般對話標題與錨定筆記主標題不變；其他使用者的對話不會出現在 bootstrap 回應。
- `npm test`、`npm run build` 通過；不連線或寫入遠端 D1，不執行 migration。

## 檔案邊界

- `worker/index.ts`
- Worker bootstrap API 測試（優先在合適的 Worker API 測試檔擴充；若無合適 fixture，再新增專用測試檔）
- `src/views/workspace/ChatPanel.tsx`
- 僅在型別需要時修改 `src/lib/types.ts`；目前 `subtitle` 已存在，預期不需變更。

## 執行結果

- 已在 `/api/bootstrap` 對話查詢加入 `subtitle`，保留所有者條件及排序。
- 已讓錨定筆記對話的選擇器與目前標題區共用「筆記名稱 · 副標題」標籤，空副標題仍退回既有對話標題；一般對話標題維持不變。
- 已新增 `worker/bootstrap-api.test.ts`，驗證副標題、一般對話資料及其他使用者資料隔離。
- `npm test` 通過（28 個測試檔、108 項）；`npm run build` 通過；`git diff --check` 通過。
- 尚未執行本機 UI 手動修改副標題並重載驗收；未連線或寫入遠端 D1，未執行 migration。
