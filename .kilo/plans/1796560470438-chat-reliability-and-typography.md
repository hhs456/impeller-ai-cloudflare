# 聊天可靠性、檢索與字體修復計畫

## 已確認決策

- 筆記搜尋啟用時，每次檢索直接使用固定上限：錨定筆記圖譜 2 層、最多 10 篇；無錨定筆記時圖譜層數為 0、語意結果最多 10 篇。Notes 開關關閉時仍不檢索。
- 暫停「模型要求擴大筆記範圍」功能：不提供 `request_context_expansion` 工具、不顯示同意卡、不建立新 consent；保留既有 DB schema，舊 token 續行拒絕，舊待處理卡片不再回傳。
- 對話歷史以 cursor 分頁，初始載入最近 20 輪，往上載入較舊輪次；同秒以 `(created_at, id)` 穩定排序。版本先回摘要，切換時才取全文；推理持久化，但使用者展開「思考與工具」時才讀取。
- UI 與 Markdown 中英文均使用無襯線字體；程式碼、token、用量等保留等寬字體。
- 僅部署 staging；不觸碰正式 D1/Worker。現有工作樹含未提交的多項 WIP，實作前需先檢視並延續，不可清除或重置。

## 批次 1：檢索與版本正確性

1. 修正聊天 history 查詢：先按 `(created_at DESC, id DESC)` 取最近 10 個 user turns，再 join 每輪的 `selected_reply_id`，最後以升冪回傳模型。重新產生較早輪次時只包含目標及之前輪次、包含目標 user、不包含目標舊回答與後續輪次。
2. 將 chat claim 建立移至訊息驗證／插入後、模型目錄與脈絡檢索之前，關閉 rollback/edit busy guard 的 claim 落地競態。所有 claim 後的早期錯誤都必須標記 failed 或可靠釋放，避免留下 processing lease。
3. 統一 `initialAttemptId` 與完成回放查詢，讓重新產生、失敗重播共用一致的 response-id／reply-to fallback 語意。
4. 修正已存在 consent 通知污染回答版本的問題：逾時、取消或已送出的通知不得轉成可選 assistant variant；GET 分組及 variant 選擇端點均排除已知通知列。所選回答缺失時不得用 `variants.at(-1)` 猜選。
5. 保留既有回答版本載體與錯誤回復語意；完成 consent 相關舊請求清理後，確認正常重新產生仍累加真實持久化版本，pending placeholder 不計為版本。

## 批次 2：停用範圍同意與資料相容 migration

1. 移除 chat system prompt 的擴大範圍指示、`request_context_expansion` tool 宣告與處理分支；一般 Notes 檢索直接採用固定 2 層／10 篇上限。
2. 停用前端 consent 狀態、卡片、批准／取消互動及對話 API 的 pending-consent 回傳。`consentToken` 舊請求回 410/409 明確停用錯誤；既有未使用 consent 記錄失效並清理。保留表與欄位以利未來重作，不做 DROP TABLE。
3. 新增 migration `0014`（不可修改已套用的 0012/0013）：
   - 將尚未關聯的舊 assistant 回答依同一 conversation/owner 中前一個 user 的 `(created_at, id)` 回填 `reply_to_message_id`，排除控制訊息與已知同意狀態通知；相應回填 user 的 `selected_reply_id`。
   - 對已存的取消、逾時、已送出通知保持／改回 control 狀態，使它們不被 UI、版本分頁或模型 history 當成回答。
   - 清除停用功能後不再有效的未使用 context-consent rows。
   - 回填子查詢補齊 `owner_id` 與 `conversation_id` 條件，使用既有 reply-to 索引。
   - DROP 0012 中無讀取路徑使用的 `idx_messages_selected_reply` 與 `idx_chat_request_claims_message`。
   - 建立支援 user-turn cursor 的索引（owner、conversation、created_at、id；可採 user/is_control partial index）。
4. 部署順序固定為先確認 staging 已有 0012/0013，再套用 0014，確認 migration 清單後才部署 Worker；migration 失敗時不得部署依賴新 schema 的 Worker。

## 批次 3：對話歷史與推理懶載入

1. GET 對話採 `(created_at, id)` cursor，初始回傳最近 20 輪；加入載入較舊輪次的 UI，載入前後頁不可重複或漏訊息。
2. 訊息列表只回所選回答全文及其他版本的 `{id, created_at, summary/length}` 摘要；切換版本時以 owner/conversation/message 關聯驗證後載入目標版本全文。
3. 推理仍存於 `messages.reasoning`；對話列表不回傳推理全文，展開「思考與工具」時由受 owner/conversation 驗證的按需端點載入並快取。工具事件目前不持久化，維持即時顯示。
4. search_web followup 改為串流並將 delta 轉送同一 SSE；維持 web_enabled 閘門，保留 Tavily 結果數／文字長度限制。完整 prompt 的再次計費屬工具兩階段呼叫的固有成本，不以刪除必要上下文換取錯誤答案。
5. reasoning 以片段陣列累積，僅持久化前 join 並裁切到 20,000 字元，避免每個 delta 複製累積字串。

## 批次 4：前端串流與聊天互動

1. SSE 讀取迴圈只在內容、reasoning、activity、sources 或 tools 確實改變時排程 UI 更新；以 requestAnimationFrame 合併 flush，完成時再做最終更新。
2. 只更新串流中的 assistant row；避免每個 chunk 重解析歷史 Markdown／proposal JSON。必要時對 `MessageRow`、`MarkdownBody` memo，將靜態 ReactMarkdown plugins/components 提至穩定參照；自動捲動依最後訊息變化觸發。
3. 保留訊息下方操作鈕、上方傳送時間、使用者訊息複製、首則筆記訊息的 pre-send Notes/Web 開關，以及已套用提案隱藏「放棄／套用」按鈕等目前 WIP，補測其與分頁／懶載入整合。
4. 重新產生、回退、編輯、版本切換和 consent 停用後的錯誤／重新載入狀態保持一致；刪除歷史訊息時保留 `ai_calls` 成本紀錄。

## 批次 5：無襯線字體與清理

1. 將 `--font-display` 改用現有 Inter／無襯線 UI font stack；確認拉丁字母使用 Inter Variable，繁中 fallback 為 PingFang TC、Microsoft JhengHei、Noto Sans TC/CJK TC 等無襯線字體。
2. 移除 Newsreader 的 CSS import、npm dependency 與 lockfile 記錄，避免載入未使用的襯線字體；保留 JetBrains Mono 作等寬用途。
3. 移除已確認未使用的 `sendMessage.options.requestId` 與 search_web 分支對 `webContext` 的死寫入；不順手清理與本次無關的既有死碼。

## 驗證與 rollout

- Worker 測試：超過 10 輪仍使用最新輪；同秒 ID 次排序穩定；重新產生不讀後續輪、不混入舊回答；legacy NULL reply-to migration/backfill；取消/逾時通知永不成為版本；舊 consent token 被拒；Notes 開啟時固定 2/10，關閉時零檢索；跨 owner/cursor/variant/reasoning 端點存取拒絕。
- 前端測試：cursor 載入無重複、variant 摘要按需取全文、推理只在展開時請求、串流 flush 節流、首則筆記開關、提案已套用狀態、時間與無襯線字體設定。
- Migration：在 SQLite 測試 fixture 覆蓋空資料、legacy NULL reply-to、同秒多訊息、通知訊息、已選版本；檢查 0014 對已套用 0012/0013 的 D1 向前相容與執行結果。
- 每批執行 `npm run build`、`npm test`、`git diff --check`；完成後先 `wrangler d1 migrations list ... --env staging`，按順序套 migration、確認狀態，再 `npm run deploy:staging`。部署後手測長對話、回退再重產、筆記 2 層／10 篇與 consent 舊 token、推理重新載入、手機 composer 和字體。正式環境保持不變。
