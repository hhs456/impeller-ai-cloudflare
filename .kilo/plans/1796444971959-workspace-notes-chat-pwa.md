# 個人工作區筆記與 AI 聊天 PWA 初版

## 目標與已確認決策

- 從空白 repo 建立私人、手機與電腦皆可使用的 PWA；桌面與 Android 優先驗證，介面採「工作區」而非單一聊天首頁。
- 每個工作區代表一個專案／類 Logseq graph，包含 Markdown 檔案樹、頁面、聊天及 AI 上下文。聊天歸屬目前工作區；預設只參照該區，使用者可明確勾選其他工作區作為來源。
- 工作區只管理 Markdown，不執行程式、不提供終端。支援資料夾、`[[頁面連結]]` 與反向連結；不實作 Logseq block references、查詢語法或圖譜視覺化。
- 初版支援既有 Logseq Markdown／ZIP 匯入；不匯入 Chatbox 對話，不處理二進位附件。匯入時保留原始文字及資料夾路徑，Logseq 專屬語法保留為文字。
- 筆記編輯自動儲存；版本不符時提示衝突並保留草稿，不允許舊版本靜默覆蓋。
- AI 可提出新增筆記或修改建議，但必須先顯示預覽／差異並由使用者確認才寫入。
- OpenRouter 提供按對話保存的允許清單模型選擇；Tavily 網路搜尋及筆記檢索都是使用者逐對話開啟，預設關閉，並顯示引用來源。
- 筆記語意搜尋使用 Cloudflare Workers AI 產生 embeddings、Vectorize 儲存與查詢；筆記文字只在開啟筆記參照後才送往 OpenRouter。使用者已接受筆記內容由 Cloudflare AI 建立語意索引。
- 單一使用者，Cloudflare Access Email OTP，只允許設定的信箱；資料仍含 owner 欄位。線上使用，裝置重新開啟／重新整理時取得最新資料，不做即時推送或離線編輯。
- 採 Cloudflare Workers + Static Assets、D1；本階段不需要 R2。可匯入 Markdown ZIP，並匯出保留目錄結構的 Markdown ZIP 與聊天 JSON，以便日後轉成自製圖譜。

## 產品介面

- 工作區首頁：建立／切換工作區、顯示最近使用項目；提供一個可選的「個人」工作區作為一般聊天與私人筆記空間。
- 桌面工作區：左側工作區／檔案樹，中間 Markdown 編輯與預覽，右側聊天面板；面板可收合，避免窄螢幕擠壓。
- 手機工作區：保留工作區選擇，使用「檔案、編輯、聊天」單一主畫面切換，不強制三欄並排；PWA 可安裝，但無網路時提示需連線。
- 編輯器支援 Markdown 原始碼與預覽、建立／重新命名／移動／刪除頁面、資料夾、標籤、搜尋及 wiki links/backlinks。
- 聊天提供串流回覆、停止、重試、改名、刪除、模型選擇、筆記來源選擇器、Tavily 開關；搜尋結果／筆記引用顯示來源。
- 當 AI 要寫入筆記時顯示目標頁面與 diff，使用者確認後才套用；若目標頁已變更，拒絕套用舊 diff 並重新載入。

## 架構與資料流程

1. Vite + React + TypeScript 建置響應式 PWA 靜態資產；Cloudflare Worker 同時提供 API 與靜態資產，使用 Wrangler、D1 migrations、Workers AI 與 Vectorize bindings。
2. 所有 API 由 Worker 驗證 Cloudflare Access JWT；不得只依賴頁面受 Access 保護。每次資料查詢都以已驗證身份的 owner_id 限制範圍，並再檢查 workspace 所有權。
3. D1 保存使用者／工作區、Markdown 頁面與版本、標籤、wiki link/backlink 索引、聊天／訊息、模型及對話工具設定。Markdown 正文是工作區筆記正本。
4. 筆記新增或修改後切段並以 Workers AI 建立 embeddings；Vectorize metadata 至少含 owner_id、workspace_id、note_id、note_version。更新／刪除時同步清除或替換舊向量。Vectorize 搜尋結果必須依已授權的工作區 ID 過濾，再以 D1 驗證來源仍存在且版本有效。
5. 聊天請求只送必要對話上下文。筆記開啟時，對目前工作區及使用者明確勾選的其他工作區做語意檢索；結果以可檢視引用片段呈現。Tavily 開啟時才呼叫搜尋，並將 URL／標題保留為回答來源。模型 API key、Tavily key 僅存 Worker secrets，不傳至瀏覽器。
6. AI 筆記變更採提案／確認流程；確認時以筆記版本號做 compare-and-swap，避免覆蓋並發修改。
7. 同步採重新載入／手動重新整理，不做 WebSocket 或即時同步。筆記自動儲存採 debounce；API 回傳新版本號及明確衝突狀態。

## 實作順序

1. 建立 React/TypeScript/Vite、PWA、Workers Static Assets 專案骨架，設定本機開發、測試與 Cloudflare bindings；加入 Cloudflare Access 登入流程與 Worker JWT 驗證 middleware。
2. 建立 D1 schema、migration 與 owner/workspace 授權服務；實作工作區建立／切換、筆記 CRUD、版本衝突及 Markdown 檔案樹。
3. 實作桌面／手機工作區 UI、編輯器／預覽、`[[wikilinks]]`、反向連結與關鍵字搜尋。
4. 實作 Logseq `.md`／ZIP 匯入預覽與工作區 ZIP/聊天 JSON 匯出。ZIP 匯入需限制檔案數、總解壓大小與單檔大小，正規化路徑並拒絕 `..` 路徑穿越；重名衝突需讓使用者選擇或取消，不可靜默覆蓋。
5. 加入 Workers AI embedding 與 Vectorize 索引／查詢、向量更新與刪除；先以繁中、英文混合筆記驗證分段、相關度與跨工作區隔離。
6. 加入 OpenRouter 串流聊天及允許清單模型選擇、逐對話筆記來源與 Tavily 開關、來源引用、訊息保存、重試／停止，以及需要使用者確認的筆記變更提案。
7. 部署前設定 Access 單信箱 allow policy、D1、Vectorize、Workers AI bindings 和 OpenRouter/Tavily secrets；加上用量上限／告警說明，確認實際 Cloudflare 與供應商額度，不承諾一定零成本。

## 主要資料表概念

- `users`: 以 Access 身份識別，保留 owner_id 供未來擴充。
- `workspaces`: owner_id、名稱、描述、建立／更新時間。
- `notes`: workspace_id、owner_id、相對路徑、標題、Markdown 正文、版本號、時間戳；路徑需在同一工作區唯一。
- `note_links`: 來源頁、目標頁；保存可解析的 wiki links，未知目標允許成為未建立頁面的連結。
- `conversations`、`messages`: workspace_id、模型、工具開關、被明確選取的來源工作區、訊息內容、來源 metadata、時間戳。
- 不在 D1 保存 API secrets；不把 embeddings 當作 Markdown 正本。

## 失敗模式與防護

- Access session 過期或缺少 JWT：API 回 401，前端導回登入；Access identity 需在 API 端驗證簽章、issuer、audience 與期限。
- D1／Vectorize／Workers AI／OpenRouter／Tavily 暫時失敗：保留已儲存資料，顯示可重試錯誤；embedding 失敗時標示索引待更新，不阻止 Markdown 儲存。
- 向量索引延遲或舊向量：查詢結果按 note_id/version 回 D1 驗證，忽略刪除或舊版本向量。
- 跨工作區資料外洩：所有 Vectorize metadata filter 由伺服器從 Access owner 與明確來源選擇生成，忽略客戶端傳入的 owner_id；測試未選工作區絕不被查詢或引用。
- 匯入 ZIP 炸彈／路徑穿越：限制壓縮後大小、檔案數、路徑深度及副檔名，只接受 Markdown；顯示匯入摘要與衝突，不自動套用。
- 同步衝突：版本比較失敗回 409，保留使用者本地草稿並提供重新載入／另存副本選項。
- OpenRouter/Tavily 用量：工具預設關閉、模型以允許清單限制，服務端設定 timeout、輸入大小與輸出 token 上限；API key 不向客戶端暴露。
- Logseq 附件路徑因不匯入二進位檔而可能無法顯示；保留 Markdown 連結並於匯入預覽提示，不靜默移除。

## 驗證與驗收

- 單元測試：Access JWT middleware、owner/workspace 授權、筆記版本 compare-and-swap、wiki link/backlink 解析、ZIP 路徑與容量限制、匯入重名處理、提示內容與工具開關。
- Worker/API 整合測試：D1 migrations 與 CRUD、Vectorize 更新／刪除、embedding 失敗降級、跨工作區檢索隔離、OpenRouter/Tavily secrets 不出現在回應、聊天與引用持久化。
- E2E：桌面瀏覽器與 Android Chrome 安裝 PWA；同一工作區在手機新增筆記後，電腦重新整理可看到最新內容；反向驗證聊天記錄同步。
- E2E：匯入一份含繁中、英文、資料夾、wiki links、重名檔及附件引用的 Logseq 匯出 ZIP；確認文字／路徑保留、連結可解析、附件缺失有提示；匯出後重新匯入到測試工作區可讀取。
- E2E：編輯衝突可恢復草稿；AI 筆記修改未確認不落庫，確認後產生新版本；筆記與網路搜尋均預設關閉且來源只在開啟時送出。
- 部署 smoke test：未授權請求拒絕、允許信箱可登入、錯誤信箱被拒、API 受保護、手機與桌面版核心操作可用。

## 初版不包含

- Chatbox 歷史聊天匯入、Logseq block reference/query/圖譜視覺化、程式碼編輯或執行、終端、非 Markdown 附件上傳、離線編輯、即時推送、語意 embedding 本地運算及公開多使用者註冊。

## 部署前置條件

- Cloudflare 帳戶與已接入 Cloudflare DNS 的網域／子網域，用於部署 Worker 與設定 Access。
- 一個被 Access allow policy 明確允許的 Email OTP 信箱。
- OpenRouter API key 與 Tavily API key 以 Worker secrets 提供；Workers AI 與 Vectorize 是否可在預算內啟用，部署前依當期價格、免費額度和帳戶限制核實。
