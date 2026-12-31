# 頂欄、個人資料、設定與關於頁交接

2026-12-31 · 基準 2ab14ad，接續 8420cc6。以下皆待實作，設計建議尚未定案。使用者希望若費工就先提交現有成果並交接。未授權推送、發布、部署、安裝相依、付費或真實服務測試。下一輪先讀 AGENTS.md、核對 Git 狀態，保留既有工作。沿用原生介面風格及繁體中文。同步只保留 R2 與 Google Drive。

## 先修導覽與設定

1. 未選工作區 → 開啟設定 → 點左上 Impeller AI Logo，應回首頁。src/views/Topbar.tsx 呼叫 switchWorkspace("")，src/lib/app/useNavigation.ts 的 navigateWorkspace 在 next 等於 workspaceIdRef.current 時直接返回，略過 setSettingsOpen(false)。建議由 Logo 的明確離開動作處理同首頁情形，避免改變所有同工作區導覽。不得繞過筆記、標籤、偏好草稿保護。測試空資料集、有工作區但未選、已選工作區、瀏覽器返回及取消離開。
2. 設定頂部標題、主分頁和「模型與預設」子分頁固定。src/views/SettingsView.tsx、src/styles/views.css 目前 .settings 整頁 overflow:auto，建議只有 .settings-body 捲動，標題和底部操作列不捲動。子分頁目前在內容區，需移到固定區或吸頂。小螢幕縮短說明，確認橫向、鍵盤、字級放大時仍能看到表單及焦點。
3. 保留左上「返回工作區」，無工作區時顯示「返回首頁」。移除右下重複的「關閉」。底部左「取消」、右「儲存偏好」。建議取消還原未儲存草稿並留在當頁，返回才離開。返回、Logo、系統返回使用同一套未儲存確認，儲存失敗保留草稿。依實際儲存範圍說明跨頁影響，已立即儲存的功能連線、憑證、同步或索引操作不可被「取消」誤示為能復原。無偏好草稿的頁面避免空操作列。
4. 「操作指南」從設定頂部移到 Topbar 的「建立工作區」按鈕右側，沿用可搜尋的離線 Dialog 與 nativeGuide，支援鍵盤、無工作區及 Android 窄畫面，不依賴設定頁掛載。更新所有舊提示，包括 src-tauri/src/native_ai/stream.rs 的無工具引導。
5. 右上「已連線」可點進設定對應區。現況是 navigator.onLine（src/lib/app/useWorkspaceEffects.ts），不代表模型授權有效或同步成功。建議設定 → 同步的連線狀態區，分列裝置網路與同步站狀態；若要指 AI 連線，需改標示及狀態來源再導向供應商憑證。離線也能開啟，不觸發同步、測試或付費請求。.conn-pill 目前在窄畫面隱藏，應提供可達的替代入口。

## 本機個人資料

- 使用者截圖顯示「本機」圓形徽章與外層圓角方框重疊。核對 Topbar.tsx 的 Menu 觸發器、src/ui/overlay.tsx 及 src/styles/ui.css 的 .avatar。只留一層圓形外觀，保留足夠點擊區、焦點框與帳戶選單。無圖時用名稱首字或人像圖示。
- 頭像選單 → 個人資料，支援自訂使用者名稱、從裝置選圖、預覽、更換、移除及還原預設。建議第一版依本機資料集保存，重啟可用，不自動同步、上傳或外傳。跨裝置與備份是否攜帶另確認。顯示名稱不得改動登入身分、帳號識別、資料隔離或授權。
- 圖片使用既有原生選檔與解碼能力，限制大小及像素、檢查實際格式、校正方向、縮圖並移除定位等中繼資料。取消、無效圖片、寫入失敗保留原圖。名稱處理空白、長字串、符號與中日文字。
- src/views/workspace/ChatPanel.tsx 的 msg-role 目前 mine ? "你" : "Assistant"。自訂後顯示名稱，未設定沿用「你」。只改顯示，不改訊息角色、歷史原文、模型提示、匯出或同步資料。驗收新舊訊息、重新命名、還原、切換工作區及重啟。

## 建議的產品資訊與支持入口

頭像選單底部增設「關於 Impeller AI」，與「個人資料」分開，無工作區也可開啟。共用視窗離線顯示 App Logo、Impeller AI、實際安裝版本（交接當下 package.json 為 0.4.3，實作不可寫死）、作者 Hanson（TinkerPump）。下方放 GitHub、MIT 授權與第三方聲明，最後放帶外連圖示的次要按鈕「在 Ko-fi 支持開發」。不放進常駐工具列或用量費用區，以免誤會是購買額度。只有主動點擊才開系統瀏覽器，不嵌入追蹤元件。

- Ko-fi https://ko-fi.com/tinkerpump
- GitHub https://github.com/hhs456/impeller-ai-cloudflare
- LICENSE 原文 Copyright (c) 2026 Hanson (TinkerPump)，MIT License，提供完整離線授權文字。第三方聲明依實際相依授權核對。

## 驗收與交接界線

先修首頁、返回與偏好草稿，再調整頂欄及固定區域，最後做個人資料和關於頁。Windows、Android 分別核對入口、深淺色、窄版與操作結果。同步更新 worker/agent-operations.ts、worker/capabilities.ts、src/lib/native-guide.ts、src/lib/native-app-actions.ts 及 docs/plans/ai-capability-coverage.md。核對原生實際工具、授權、結果與「你能做什麼／怎麼做／幫我做」，個人圖片與支持開發建議僅引導，無工具時仍能找到指南。

2ab14ad 已含多供應商、原有金鑰整合、模型清單、用量、強制重建、手動同步介面及本機登入回傳頁 Logo。上一份雙平台測試包早於最後的設定整合與回傳頁變更，不代表此提交已打包或實機通過。真實帳號及雙平台實機仍待驗收。
## 2026-12-31 實作進度（取代上方待辦狀態）

頂欄、設定、個人資料及關於視窗已接入原生版。名稱與 192 px 頭像隨偏好寫入同步佇列、備份與快照。衝突以整組偏好比較和選擇。既有開發者聲明已停用，由原生端驗證 GitHub Gist 的作者 ID 與一次性驗證碼，結果僅限此裝置，無固定期限，不能作為授權。首頁與頂欄共用操作指南。第三方清單於原生建置時從 npm、Cargo、Gradle 自動產生。

Windows、Android 的 OpenRouter 歸屬沿用 wrangler.toml 的 OPENROUTER_REFERER 和 Impeller AI，可能列入公開應用統計。既有 OAuth 回呼與金鑰交換保持原流程，不保證服務端合併登入、配額或費用。ChatGPT 保留動態註冊與 agent_name_hint。Google Drive 發布前需由管理端核對 Desktop OAuth 與 Android 套件及簽章所屬的 OAuth 用戶端在同一 Google Cloud 專案。其他服務保持各裝置獨立授權，不傳個人資料或共用裝置 ID。

待驗收項目包括實機深淺色、橫向與鍵盤、Android 系統返回、實際安裝版本、選圖和系統瀏覽器，以及供應商後台歸屬。Cloudflare 部署獨立處理。
