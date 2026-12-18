# 首頁、檢視位置還原與 PWA 圖示

## 行為與界線

- `/` 永遠是工作區總覽；`/w/:workspaceId` 表示指定工作區。根路徑不得依瀏覽器儲存或工作區清單自動跳轉。PWA 完全關閉後冷啟動使用 manifest 的 `/`；喚醒既有視窗不改頁。PC 以瀏覽器還原的 URL 為準。
- 重新整理工作區後還原選取筆記、聊天對話、手機分頁與主要捲動容器。只保存檢視中繼資料；不保存草稿、游標、搜尋字串、訊息正文或分頁資料，不改筆記明確儲存和既有快取策略。
- 已確認：閱讀舊聊天時，若錨點不在預設首批訊息，停在目前最早可用位置；不自動補載，不跳到底。保留手動載入舊訊息。
- 不新增 DB schema、端點、模型呼叫、跨裝置同步或原生 APK 變更。直接沿用 bootstrap 回傳的工作區、筆記數、對話摘要和 `identity.cacheScope`。

## 實作順序

1. **把 URL 和工作區切換對齊。** 在 `src/lib/useApp.ts` 及小型純函式處理路徑編碼、解析及 History，不引入路由套件。初次 bootstrap 完成後才驗證 URL 指向的 ID；根路徑留在總覽，無法解析或不可用的工作區回 `/`（`replaceState`），不要將暫時 bootstrap 失敗當成「工作區不存在」。移除 `loadBootstrap()` 自動選第一個工作區，也不要在每次 bootstrap 更新時重跑進入流程。同步發現工作區失效時，保留既有草稿保護，不可靜默丟棄草稿。
2. **共用受保護的切換入口。** `App.tsx` 保持既有登入、載入及設定狀態；`Topbar.tsx` 的 Logo 保留真實 `href="/"` 並攔截一般點擊，保留新分頁等原生操作。首頁卡片、工作區選單、建立成功、跨工作區移動成功及刪除要讓 UI 和 URL 一起變更；主動導航 `pushState`，失效路徑／已刪除工作區以首頁取代。一般切換與上一頁／下一頁共用筆記、標籤草稿防護，僅在確定切換後更新 controller、關閉設定與搜尋並執行既有聊天中止流程。瀏覽器 `popstate` 已先移動 history：為 App 管理的 entries 標註位置，取消時回到原 entry 並忽略該次修正的 `popstate`，不新增 history entry；以 entry/generation 防止慢速防護覆蓋後續導航。重新整理及跨文件離開仍沿用 `beforeunload`。
3. **總覽及部署。** 在 `WelcomeView.tsx` 與 `src/styles/views.css` 沿用既有設計：無工作區保留建立即可開始的版面；有工作區顯示可點擊、鍵盤可達的響應式卡片，包含名稱、可選描述、`note_count` 和建立入口。若目前工作區已透過既有流程載入完整清單，將其筆記數反映到本機總覽；不為卡片另發請求，也不為其他工作區掃描筆記。`wrangler.toml` 的 `[assets]` 加上 SPA fallback，保留 `run_worker_first = ["/api/*"]`；確認 staging 也套用且深層 URL 首次造訪能載入 shell，不依賴既有 Service Worker。保留 Workbox 的 API 排除與 Access 登入返回路徑。
4. **先還原選取，再還原畫面。** 建立版本化 `sessionStorage` 記錄，以 `identity.cacheScope`、工作區 ID 隔離，僅解析允許的值，容忍 JSON 損壞、停用儲存或超額。只在成功進入驗證過的工作區讀取；不要在載入中或未驗證時以空 ID、預設分頁或 `0` 蓋掉舊資料。離開或重新整理前記錄已就緒的檢視狀態；捲動事件可節流，`pagehide` 與受控導航時補寫仍待寫入的狀態；避免使用 `unload`。
5. **接上既有資料流。** `useApp.ts` 以 `setCanonicalSnapshot()` 的第一份有效完整筆記清單驗證已存筆記 ID，沿用既有 IndexedDB／網路時序，無效則用第一篇，空清單則不選。以當次 bootstrap 中同工作區的對話摘要驗證獨立保存的對話 ID；刪除、移動或無權時走既有筆記錨定／無對話預設。還原不呼叫 `selectNote()` 或 `selectConversation()`，避免它們覆寫手機分頁及另一項選取。沒有有效的還原對話時才走錨定預設；有效還原選取與較新的使用者選取不可被晚回的 `/api/notes/:id/conversation` 改寫，也不要先請求暫時預設對話。使用既有 `workspaceEntryRef`、`loginGenerationRef` 和請求序號，在非同步快取讀寫後、提交到 UI 前重查；慢回應不得覆蓋工作區重入或使用者動作。用明確的資料就緒識別（工作區／筆記／對話及該次進入）而非 `messages.length`；空對話也可就緒。請求失敗仍顯示既有錯誤，不清空原快照。
6. **還原主要捲動容器。** 在 `WorkspaceView.tsx`、`FilesPanel.tsx`、`TagPanel.tsx`、`EditorPanel.tsx`、`ChatPanel.tsx` 使用對應 DOM ref。左欄 `.file-tree` 與 `.tag-list-scroll` 分開保存位置，保存左欄筆記／標籤分頁和筆記樹折疊狀態，使相同清單可回到原位；不保存篩選條件，不將篩選中捲動覆蓋未篩選位置。中欄 `textarea.md-source` 與 `.md-render` 依筆記及模式分開保存，還原編輯／預覽／分割的可用模式，手機分割依既有規則降級；編輯區只由伺服器或既有快取內已提交的內容重建，不自動取得焦點。右欄 `.message-list` 依對話保存底部標記，或第一個可定位的可見訊息 ID 加相對偏移。不還原浮層、巢狀輔助清單或所選標籤的詳情頁。
7. **控制位置還原與聊天跟底。** 同一容器、同一檢視只在內容就緒且實際可見時還原一次，在 layout 階段定位並限制在有效捲動範圍；手機 `display: none` 的欄位保留待還原值，等首次顯示再量測，不能回寫 `0`。Markdown 圖片等延遲排版可有限度等首次尺寸穩定；使用者開始操作後停止補正。聊天首批訊息載入後優先還原底部標記或訊息錨點；錨點不在首批時停在頂端。取代 `useApp.ts` 對 `messages`／`chatLoading` 無條件執行的 `scrollIntoView()`：只在使用者原先靠近底部時跟隨內容增長，並針對容器自身操作；在舊訊息閱讀位置提供「回到底部」按鈕。手動插入舊頁時，以插入前的可見錨點或高度差定位，優先於跟底，不能被生成狀態覆蓋。
8. **PWA 圖示。** 在 `vite.config.ts` 保留 `id`、`start_url`、`scope`，提供 PNG `192x192` 和 `512x512` 的 `any` 圖示，以及現有 `/icon-maskable-512.png` 的 `512x512`、`purpose: "maskable"`；不把同一 manifest entry 同時標為兩種用途。現有 maskable 圖檔已是滿版背景，先用現有圖檔測試，避免只為增加解析度重製。Android 若仍有方形邊緣或主圖偏小，先確認 launcher 實際採用哪個圖檔，再微調 maskable 圖案大小，主圖保留於以中心為基準、直徑為畫布 80% 的安全圓內，背景維持滿版。若實際更新圖檔後裝置仍用快取，可為圖檔更新 URL；不要變更 PWA `id`。

## 驗證及發布

- 跑 `npm test` 與 `npm run build`。用既有 `useApp.test.ts` harness 與 deferred responses 補測根路徑不選工作區、有效／失效 ID、帳號隔離與儲存不可用、慢筆記清單和錨定對話回應不覆蓋新狀態、還原不多抓筆記或舊訊息。將既有依賴首個工作區的測試 fixture 明確設為工作區 URL，維持原本儲存與快取斷言。瀏覽器捲動幾何由實際瀏覽器檢查，不以 Node harness 代替。
- 在桌面驗證根路徑、有／無工作區、Logo、建立／刪除／移動、上一頁／下一頁、取消草稿離開後 URL 和 UI 一致、工作區分頁恢復及直接重新整理。關閉 Service Worker 或用新設定檔測深層 URL；檢查 Wrangler 本機與 staging 的 `/w/:id` shell、`/api/bootstrap` 與瀏覽器直接導航的 `/api/auth/start` 仍走 Worker，而非回傳 SPA HTML。
- 測試桌面三欄與手機隱藏欄各自回位、編輯／預覽分開還原、離開／重新整理不復原未提交內容。聊天驗證空對話、靠底、往上閱讀時等待／串流／完成不拉回、手動插入更舊頁不亂跳，以及錨點不在首批時停在最早可用處。用 Network 確認首頁沒有工作區筆記扇出請求、還原無額外舊頁 D1 讀取或 AI token 用量。
- 檢查 build 產出的 manifest 和 512 PNG。先用 staging 的 Android Chrome PWA 測乾淨安裝與既有安裝刷新：完全關閉後點圖示進入 `/`、工作區重新整理留在原頁、launcher 圓形遮罩無明顯內方框且主圖大小合適。若既裝圖示不更新，移除舊安裝後重裝以區分快取與圖檔問題；未做實機測試時，明列為尚未驗收。無資料遷移；回退版本時須注意舊版無法解讀新的工作區 URL，使用 `/` 作回退入口。
