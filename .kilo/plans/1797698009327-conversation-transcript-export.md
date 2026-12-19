# 單一對話逐字稿匯出

## 目標與邊界

- 在目前對話的「⋯」選單提供「匯出 Markdown」和「匯出 JSON」。兩個選項都只下載點擊時選取的那一段對話，包含尚未載入畫面的舊訊息；一般與筆記錨定對話皆適用。未建立或未選取對話時不顯示入口。
- Markdown 是已儲存的逐字稿：使用者正文、每輪目前選取的助理正文、各自的角色和時間，另附聊天顯示的引用與工具摘要。不匯出思考（即使曾展開）、原始工具資料、用量與費用、未選取的回答、控制訊息、操作卡片、待授權內容或尚未儲存的串流片段。
- 現有 JSON 匯出位於 `FilesPanel.tsx`，由 `/api/workspaces/:id/chats.json` 提供，並非單一對話功能。原入口、格式與行為保持不變；新增的單一對話 JSON 沿用 `{ conversations, messages, aiCalls }` 結構，`conversations` 僅含目標對話，另兩個陣列僅含該對話資料。JSON 是原始資料格式（可包含內部欄位），不套用 Markdown 逐字稿篩選。選單可標示「JSON（原始資料）」以區分。
- 不變更筆記匯出、備份、串流、授權、版本切換或一般歷史分頁。不新增依賴、設定、資料庫 migration 或回填。

## 實作順序

1. **新增獨立下載路由。** 在 `worker/index.ts` 新增 `GET /api/conversations/:id/export?format=markdown|json`，沿用現有驗證；以 `identity.ownerId` 與明確的 conversation ID 查詢，未知格式回 `400`，不存在與他人對話同樣回 `404`。兩個格式分開取資料，回 UTF-8、對應 `Content-Type`、`Content-Disposition: attachment` 與 `Cache-Control: no-store`。JSON 沿用工作區 JSON 的資料欄位與排序策略，加 `id` 作同時間排序的平手判準；不修改舊路由。匯出為唯讀，不更新對話或清理待授權資料，也不寫入 R2。
2. **取得與畫面一致的完整 Markdown 歷史。** 不使用前端 `app.messages`，也不重跑每頁 20 輪的歷史 API。從 `idx_messages_user_cursor` 所對應的非控制使用者列出發，以 `(created_at, id)` 由舊至新，透過 `selected_reply_id` 左連接同 owner、同 conversation、對應該則使用者的非控制助理列，套用現有 `LEGACY_CONSENT_STATUS_CONTENTS` 排除條件。每輪先寫使用者，再寫有效的所選助理回答（採助理本身的時間，即使重新產生晚於後續輪次）；選取為空、指標失效或不符條件時只寫使用者，不能自動選最新版本。查詢只投影正文、時間、選取關聯與生成引用／工具摘要所需的欄位，不讀 `reasoning`、`ai_calls` 或其他版本的正文，不查詢來源筆記或外部網站。使用參數化、具索引的查詢，避免逐訊息追加查詢和掃描其他對話。
3. **產生可讀逐字稿。** 在 Worker 加入獨立的純格式化函式（可置於 `worker/conversation-export.ts`），由明確白名單組裝標題、`使用者`／`助理` 小節、時間與內容。使用者正文以純文字呈現並保留換行；助理保留原有 Markdown、列表、程式碼圍欄及可用連結。用獨立內容區塊隔離訊息與小節，避免未閉合的程式碼圍欄吞掉後續訊息；不把原始 HTML 當成可執行的標記，並限制輸出的可點連結為安全 URL。對標題、引用與工具欄位做對應的 Markdown 跳脫與形狀驗證。
4. **投影引用與工具摘要。** 參照 `ChatPanel.tsx` 的 `MessageRow`／`CiteRow`，按保存順序列出引用標題，網頁只連到有效的 `http(s)` URL，筆記顯示既存路徑文字，不查筆記正文或產生私有下載連結。工具僅輸出畫面顯示的 `label`、`status`、`detail`；有有效 timeline 則以其中的工具條目順序，略過所有思考條目，否則依畫面的工具排序規則。可沿用 `worker/index.ts` 的儲存資料解析，但嚴格檢查每個項目，只輸出顯示欄位；格式錯誤的引用或工具資料略過，不影響其他訊息。不得序列化 JSON 或輸出工具的輸入、結果、內部 ID 或操作卡片。
5. **固定時間與檔名。** `migrations/0001_initial.sql` 的訊息預設時間為 SQLite `datetime('now')`（UTC）。建議每則顯示 `YYYY-MM-DD HH:mm:ss UTC`：明確把 SQLite 格式當 UTC 解析；有時區的 ISO 值按原偏移換算，不重複加 `Z`。缺失、無法解析或不合法的日曆日期顯示 `時間不明`，保留訊息與既有排序。空對話產生帶標題及「尚無訊息」的 Markdown；空 JSON 仍包含對話且訊息陣列為空。檔名建議 `<對話顯示標題>-<匯出日 YYYY-MM-DD（UTC）>.md`，JSON 使用 `.json`；筆記錨定對話以介面顯示的標題（含非空副標題）為準。清理路徑分隔符、控制字元、Windows 不允許字元與尾端空白／句點，限制長度，提供 `conversation-YYYY-MM-DD` 後備名稱。回 ASCII `filename` 與 UTF-8 `filename*`；`src/lib/api.ts` 的 `downloadFile` 目前只讀 `filename`，新增優先解碼 `filename*`，失敗時維持原後備行為。
6. **接上選單與錯誤處理。** 在 `src/views/workspace/ChatPanel.tsx` 的既有「對話操作」`Menu` 增加兩項非破壞性操作。由 `src/lib/useApp.ts` 捕捉點擊當下的 ID，關閉選單並走 `downloadFile`／既有錯誤提示；切換對話不能讓下載改成另一個 ID。不匯出前端暫存，目標對話仍在生成或切換版本時暫停操作，避免把未儲存或尚未切換完成的狀態當成快照；匯出中避免重複送出。若資料庫或下載失敗，顯示失敗而非下載空檔或截斷檔。新增路由與選單同批發布；回退只移除本階段路由與選單，不需資料回退。

## 驗證

- **Worker／格式化：** 以 `worker/conversations-api.test.ts` 的多輪與版本測資為參考，覆蓋超過 20 輪、同秒排序、晚於其他輪次才建立的選取回答、選取缺失／失效、跨對話／owner 的指標、控制與舊授權訊息、空對話、SQLite UTC、含偏移 ISO 與錯誤時間。驗證 UTF-8、兩格式下載標頭、跨 owner `404`、未知格式 `400`。
- **Markdown／JSON：** 檢查使用者純文字、多行助理 Markdown、程式碼圍欄、可見引用及工具順序、損壞的 metadata、中文／特殊字元檔名。用各自的識別字串確認 Markdown 不含思考、原始工具 JSON、用量或未選取回答。確認新 JSON 仍可解析、只含指定對話及其資料，並回歸原工作區 JSON 和既有下載檔名。
- **介面與成本：** 桌機、手機以一般／錨定對話操作兩個選項，測未選取、空對話、生成／切版中、下載途中切換對話、失敗提示。執行 `npm test` 與 `npm run build`。以本機 D1 `EXPLAIN QUERY PLAN` 及代表性資料比對 `rows_read`：短對話和超過 20 輪的長對話，加入同工作區與其他工作區的無關資料及大量未選取版本，確認 Markdown 不查用量或掃描無關列，JSON 只讀目標範圍；一般聊天／筆記開啟不新增查詢。匯出僅在點擊後執行，不呼叫模型，不增加模型 tokens 或用量費用。確認長對話能完整下載，超過執行環境限制時不可靜默截斷。
