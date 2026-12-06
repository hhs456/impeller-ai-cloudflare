# AI 設定頁實作計畫

## 目標與已確認決策

- 在現有 PWA 加入完整、響應式的 AI 設定畫面，從頂部設定入口開啟；歡迎頁與工作區都可進入，不使用擁擠的小型對話框。
- 首版只整合 OpenRouter 聊天／模型目錄與 Tavily 網路搜尋，不新增其他供應商直連。
- OpenRouter Key 必需、Tavily Key 選填。使用者在網站輸入，跨裝置同步；不再讀取 `OPENROUTER_API_KEY`、`TAVILY_API_KEY` 或 `MODEL_ALLOWLIST` Worker 設定。部署後需在網站重新輸入現有供應商 Key。
- 供應商 Key 以獨立 Worker secret `USER_SETTINGS_ENCRYPTION_KEY` 作 AES-GCM 加密後存入 D1。Staging 與正式環境使用不同且穩定的主金鑰；本機使用 `.dev.vars`。遺失主金鑰將無法解密已存 Key，需重新輸入；不在本次實作主金鑰輪替工具。
- 新 Key 採「儲存並測試」流程：候選 Key 暫存後由 Worker 測試，成功才取代有效 Key；失敗保留原有效 Key。Key 測試狀態只顯示已設定／有效及遮罩，不回傳明文；可明確刪除。
- OpenRouter 模型選擇使用供應商完整目錄，不再受 `MODEL_ALLOWLIST` 限制。設定頁可搜尋模型並顯示供應商回傳的名稱、模型 ID、上下文長度和輸入／輸出價格。
- 全域偏好包含：新對話預設模型、筆記檢索預設、網路搜尋預設、temperature（預設 0.4）、輸出 token 上限（預設 2048、應用上限 8192）及自訂聊天系統指示（最多 4000 字元）。Temperature 限 0–2；參數需服務端驗證，並依模型支援上限限制輸出 token。
- 模型、筆記檢索、網路搜尋設定只作新對話預設；既有對話的模型與工具選項維持逐對話設定，不被全域設定覆寫。Temperature、輸出 token 與自訂聊天指示是全域偏好，儲存後立即作用於所有現存及新聊天。
- 自訂指示不得取代現有服務端系統提示。筆記檢索、Tavily 搜尋等安全／引用規則保持服務端控制。
- AI 筆記提案共用已設定的 OpenRouter Key 與模型目錄，沿用目前選取對話的模型，未選取時使用全域預設模型；保留提案專用系統提示、JSON 格式契約及固定輸出限制，不套用聊天自訂指示或聊天生成參數。
- 每個 D1 資料及偏好都以已驗證 Access 身分的 `owner_id` 隔離。供應商 API Key、候選 Key、模型目錄代理回應不可寫入 log、前端儲存或一般 API 回應。

## 實作步驟

1. 新增 D1 migration：建立使用者 AI 偏好表，以及以 `owner_id`、供應商為鍵的加密憑證表；憑證列分別保存 active 與 pending 的加密資料和 nonce，以及格式版本、驗證時間，不保存明文。新 Key 只寫入 pending 欄位，測試成功後原子提升為 active；失敗時清除 pending、保留 active。未有偏好資料時由服務端提供上述預設值，避免需要回填現有使用者。
2. 新增 Worker 加密服務：使用 Web Crypto AES-GCM、每筆新 nonce，並以 `owner_id`／供應商作 authenticated additional data；驗證主金鑰格式。解密失敗或密文遭竄改時回傳可理解錯誤，不洩漏密文或 Key。
3. 新增 Access 保護的設定 API：取得／更新偏好、取得已遮罩的憑證狀態、設定候選憑證、測試憑證、刪除憑證，以及透過 Worker 代理取得 OpenRouter 模型目錄。每個讀寫都以 authenticated `owner_id` 限制；驗證欄位型別、範圍、字數及 provider 名稱。
4. OpenRouter Key 測試使用不會產生聊天回覆的驗證 API；Tavily 測試使用最小搜尋請求。UI 明示 Tavily 測試可能消耗供應商搜尋額度。只有測試成功才將 pending Key 原子提升為 active 並清除舊 Key；候選 Key 加密保存，測試失敗即清除。
5. 模型目錄只由 Worker 解密 Key 後向 OpenRouter 請求，前端不接觸供應商 Key。目錄載入失敗時保留已保存的預設模型並提供重試，不清空偏好；新對話及逐對話模型更新由伺服器驗證模型 ID。
6. 在 `src/App.tsx` 加入響應式設定畫面與頂部入口，區分「供應商 Key」、「模型與新對話預設」、「聊天生成偏好」區塊。密碼欄位送出後清空；畫面只呈現 Key 狀態／遮罩、測試狀態、錯誤和成功訊息。未設定 OpenRouter 時仍可使用筆記與設定畫面，但聊天及 AI 提案顯示前往設定的提示；未設定 Tavily 時停用網路搜尋預設／對話開關並說明原因。
7. 調整新增對話流程：以使用者偏好建立新對話的模型、筆記及網路搜尋值；既有對話設定和歷史不變。現有聊天模型選單改用動態目錄；模型目錄尚未載入時保留對話目前模型及可操作狀態。
8. 調整 `worker/index.ts` 聊天與筆記提案：由 D1 讀取並解密使用者 OpenRouter Key；聊天請求讀取全域生成參數與自訂指示；提案只取 Key 及選定模型，維持原有專用提示與限制。Tavily 搜尋改用使用者的解密 Key；刪除 Key 後不提供環境變數 fallback。
9. 移除 `worker/types.ts` 中已淘汰的供應商 Key／模型允許清單 bindings 及相關 Worker 邏輯。更新 `README.md`、`.dev.vars.example` 和 Wrangler 設定說明：新增固定加密主金鑰的 staging／正式／本機設定方式，刪除舊供應商 Key 與 `MODEL_ALLOWLIST` 設定步驟，提醒舊 Key 需由網站重新輸入及部署端舊 secrets 應清除。勿把任何真實主金鑰或供應商 Key 寫入 repo。

## 失敗處理與遷移

- 上線先套用 D1 migration，為 staging 設定獨立 `USER_SETTINGS_ENCRYPTION_KEY`，部署後由網站重新輸入並測試 OpenRouter／Tavily Key。舊 Worker secrets 不作 fallback；確認新設定完成後移除 Cloudflare 中不再使用的舊供應商 secrets。
- 缺少加密主金鑰時，設定頁提示需完成部署設定，不允許以明文寫入；筆記功能仍可用。主金鑰變更或遺失造成解密失敗時，不覆寫資料，提示使用者重新設定憑證。
- 供應商驗證失敗時保留舊有效 Key，候選 Key 不可用於聊天；上游聊天／搜尋錯誤使用不含憑證的訊息呈現。
- OpenRouter Key 缺失或已刪除時，聊天及筆記提案回覆可操作的設定提示；Tavily Key 缺失／已刪除時不執行網路搜尋，前端不應讓使用者誤以為搜尋已啟用。
- 新偏好採惰性預設；現有對話資料不需改寫。已存在的模型 ID 保留，即使模型目錄暫時不可用也不清除對話或設定。
- D1 備份只包含加密憑證。加密主金鑰需在 Cloudflare 環境之外安全備份；本次不做主金鑰輪替或從密文還原明文的管理介面。

## 驗證計畫

- 單元測試加密／解密往返、每次 nonce 不同、錯誤主金鑰與密文竄改會失敗；測試偏好範圍及模型／字串驗證。
- Worker API 測試確認未授權請求拒絕、跨 `owner_id` 讀寫隔離、API 回應和 log 不含明文 Key、測試失敗保留舊 Key、測試成功替換、刪除後不 fallback 至舊環境變數。
- 模擬 OpenRouter／Tavily：確認模型目錄代理使用使用者憑證、聊天使用新偏好與 Key、筆記提案維持專用格式／限制、缺少 Tavily Key 不發出搜尋請求。
- UI 驗收：手機與桌面可進入設定；儲存、測試失敗／成功、刪除、模型搜尋選取、偏好更新和載入錯誤都有狀態；Key 不會留在欄位或重載後回填。
- 回歸驗收：舊對話模型／工具設定不因更新全域預設而變；全域生成偏好修改立即影響聊天但不影響筆記提案；新對話使用新預設；沒有 Key 時筆記和工作區仍正常。
- 執行 `npm test`、`npm run build`；在獨立 staging D1 部署並以 Access 驗證完整設定、跨裝置讀取、聊天、搜尋及筆記提案流程。
