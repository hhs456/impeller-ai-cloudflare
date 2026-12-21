# Plan 1：現有產品本機優先重構

功能盤點基準為 `main` 的 `a5bfda1`；續作以目前工作樹為準：已有 Tauri／Android 骨架、原生建置腳本和前端 API 調整。`src-tauri/Cargo.toml` 尚無 SQLite 依賴，`src-tauri/src/lib.rs` 仍為啟動骨架，不視為原生資料層已完成或兩平台已驗收。沿用現有變更，不重跑平台選型或原生探針。本文件只規劃，不修改產品、不搬移正式資料、不部署。附件新功能另案。

## 1. 需求與決策

- **已確認：** Windows、Android 各自有可離線讀寫的本機 SQLite 正本，共用 React、產品規則與現有操作流程；不得刪功能。AI 生成與 embedding 仍在雲端，但不使用 Cloudflare。Cloudflare 僅是預設、可替換、明確按「上傳／下載」才使用的同步 provider；未設定、失效或取消均不影響本機操作。正式 D1 無縫搬遷不在本案。
- **技術假設：** 同步是同一位擁有者的設備交換，不新增多人共編或共享工作區。裝置採 OS 帳戶／App 沙盒隔離；私人資料集與工作區仍有自己明確的 scope，不能用「本機」為由省略授權。外部 AI、網路工具及語意查詢不承諾飛航模式可用；離線可瀏覽、編輯、匯入匯出、建立草稿及使用一般搜尋。
- **建議採用：** Tauri 2 + 共用 Rust 原生 SQLite adapter；使用者自帶 AI 憑證；一個非 Cloudflare embedding adapter；新設備按需重建向量；Cloudflare R2 + 最小同步 Worker；手動加密備份；同步衝突保留兩版，不自動用時間或最後寫入者決勝。
- **留待里程碑決定：** 兩平台最低支援版本、安裝簽署與發佈管道由 M2 實機和發佈要求鎖定（首輪 Windows x64 安裝包、Android arm64 APK）；embedding 模型以中文查詢相關性、價格與資料政策在 M4 選定（首選測試 `text-embedding-3-small`）。備援平台方案只在首選未通過門檻時啟用。公開網頁的靜態主機選擇、正式舊資料遷移、其他同步 provider、附件新功能不阻擋本案。

## 2. 現況與功能保留對照

`README.md:3–13`、`USER_GUIDE.md:5–85` 與程式一致：現行是 React/Vite PWA，不能離線登入或編輯。`src/lib/api.ts` 呼叫相對 `/api`，`vite.config.ts` 本機開發轉發至 Wrangler；`src/lib/note-cache.ts:141–189` 的 IndexedDB 只保存帳號／工作區的五分鐘筆記快照，`useApp.ts:3266–3294` 的「同步最新資料」只是重新載入伺服器資料，並非變更交換。`wrangler.toml:6–56` 綁定 Worker 靜態頁與 API、D1、Workers AI、Vectorize、Access 和每五分鐘 Cron。`worker/index.ts:3950–3990` 尚有 `waitUntil` 用於索引與短效工作；這些不能直接移植成雲端背景依賴。指南未完整記錄近期的單一對話匯出、首頁恢復與生成期間導覽；以實際程式與測試為準。

| 現有功能與證據 | 本機替代／保留驗收 |
| --- | --- |
| **啟動、首頁、授權與工作區**：Access Email OTP，Worker 檢查 JWT／允許信箱並得出 owner；`/api/auth/start`、`/api/bootstrap`、`/api/workspaces`；`src/App.tsx`、`Topbar`、`WelcomeView`、`workspace-view-state`、`workspace-route`。 | 本機首次啟動、私有 App profile、工作區切換／建改刪、已開頁與首頁恢復、跨 scope 拒絕。用 OS 使用者／App 沙盒及本機 scope 驗證取代 Access，並非搬 OTP。輸入憑證不阻擋基本功能；不把 legacy JWT/email 或 D1 憑證密文搬成裝置身分。 |
| **桌面／手機介面**：`src/views/workspace/`、`src/lib/keyboard-viewport.ts`、`src/ui/Logo.tsx`、`public/`。 | 保留既有視覺與 Logo、主題、桌面面板及尺寸、手機檔案／編輯／對話切換、鍵盤與可用高度、返回及快捷操作。既有 PWA 角色由原生安裝包替代；另外獨立的公開歡迎頁保留內容與公開／私人隔離（`src/public-site`、`worker/public-page.ts`、`wrangler.public.toml`），不作 native 啟動、下載以外功能或登入的先決條件。 |
| **筆記與 Markdown 編輯**：`/api/notes`、`/api/workspace-moves[/preview]`、`wiki-impact`、`worker/manual-workspace-moves.ts`、`src/lib/editor-*`、`markdown-source`。 | SQLite 儲存 Markdown 與邏輯路徑（不是 Windows 檔名）；保留建立、標題／路徑、資料夾瀏覽、同／跨工作區移動、同名衝突、另存草稿副本、刪除、影響預覽與版本 CAS。保留明確儲存、儲存並檢視、未儲存提醒、版本衝突草稿、預覽／編輯／桌面並排、工具列、撤銷／重做、IME、桌面雙擊定位、連結動作、YAML 不被格式化、複製。App 退出／Android 返回須保留原有捨棄提醒語義，不把草稿當已儲存。 |
| **搜尋、Wiki、標籤**：`/api/workspaces/:id/search`、`/api/notes/:id/backlinks`、`tag-targets`、`tags`、`worker/wiki-links.ts`、`tag-index.ts`、`note-hashtag-*`、`SearchPalette`。 | 保留當前工作區內容搜尋、排序／節錄、清單篩選與命令面板；Wiki 的標題／路徑／別名、多義或缺頁建立、反向連結、行內 hashtag／目標解析與來源定位、標籤頁和標籤目標瀏覽。保留標籤頁正名／別名、說明、用量、改名／合併／移除／重寫預覽及確認。業務標籤 UUID／合併記錄不以掃描原文重建。保持查詢範圍、索引狀態與過期保護；Worker Cron 索引修復改為本機按需有界重建。 |
| **對話與訊息**：`/api/conversations`、`/api/notes/:id/conversation`、訊息 `reasoning`／`rollback`／`edit`／`variant`、`/api/chat`；`chat-stream`、`chat-history`、`chat-timeline`、`deferred-navigation`。 | 本機 CRUD、筆記錨定及副標題、一般對話跨區移動或和錨定筆記成組移動、模型／筆記／網路／來源工作區設定、歷史分頁、編輯／回退／停止／重試／選版本、可見時間線、來源跳轉、核准與用量。用固定事件流驗證既有正文 delta、工具與推理事件、最終整段送達的相容性；有增量路徑不等於線上逐字呈現。等待／生成中不強拉至底，同工作區切換不串線，離開工作區則中止。失敗可對帳或明確重試，不重複送模型、寫資料或結算。 |
| **AI 設定、上游生成、提案與網路**：`/api/settings*`、`/api/notes/:id/proposal`、`worker/settings.ts`、`ai.ts`、`openrouter-attribution.ts`；OpenRouter 供應生成／模型目錄，Tavily 選用。 | 保留 BYOK 增刪／測試、模型目錄與新對話預設、生成／工具偏好、Tavily 額度提示、用量／成本與歸因、模型工具能力判斷與原有備援。Native 對原服務串流及取消；不新增預設代理或內嵌金鑰。筆記提案保留差異、引用、獨立網路選項、放棄及確認＋版本檢查。網搜保留必須啟用／授權、來源引用及防把私人筆記內容送往網搜的約束。 |
| **筆記來源與語意**：`worker/index.ts:306–506,617–717,1251–1319`，`note-sources.test.ts`、`note-tools.test.ts`。 | 保留直接提及、錨定正文、正反連結、既有共享標籤及優先順序；語意只補既有限額。錨定聊天現有最多兩層、40 個圖譜節點（metadata）、10 則節錄；手動提案一層、5 則。只有一般對話可選其他自有來源工作區，須重驗 scope；錨定對話維持原工作區。來源設定和實際訊息引用分開；保留原有限額及節錄長度，不增加遍歷、語意擴展、附件辨識或全庫背景索引。Workers AI `@cf/baai/bge-m3`／Vectorize 換為 §4，排除不符 scope、舊版本或過期向量。 |
| **內建 Agent 工具與核准**：`worker/capabilities.ts`、`agent-operations.ts`、`agent-*`；是 OpenRouter function calls，不是新增 MCP 服務。 | 保留已上線的讀／搜尋／清單與導覽、建立／改名筆記、工作區與對話管理、模型／副標題設定、訊息編輯／回退／選擇版本、網路、提案／套用、偏好、ZIP 預覽／匯入／匯出、明確要求的移轉／複製；保留分頁、工具預算、意圖判斷、擁有權、不同能力及逐動作確認、拒絕／取消、一次性續跑與範圍重驗。依原本 `planned/excluded` 不擴權（例如 Agent 不可永久刪除或讀 API Key）；手動操作仍保留。用本機前景工作和存取時有效期檢查取代 Worker runtime／Cron 的短效 claim、核准與 ZIP 交接清理；清理不是同步。 |
| **ZIP、對話匯出**：`worker/index.ts:3185–3389,3609–3667`、`conversation-export.ts`。 | 原生檔案操作保留 Logseq Markdown ZIP 預覽、路徑／大小限制、略過／取代同名、標籤頁選項、部分成功與附件略過但保留連結；保留工作區筆記含標籤 ZIP、工作區聊天 JSON、單一對話既有 JSON 及 Markdown。Markdown 輸出可見對話與時間戳，區分角色，只含選取回答，不含隱藏推理、工具原始 JSON 或 tokens；測空對話與錯誤時間。這些原格式不改成備份格式，不宣稱可完整還原。 |

**資料和測試基準：** `migrations/0001–0023` 含工作區、筆記、連結、標籤定義及衍生索引、對話與訊息分支／來源／推理／事件、AI 偏好／憑證／`ai_calls`、核准、claim、短效 handoff。現行筆記表有 `version` 並非獨立全歷史表，不將其誤寫成既有版本瀏覽功能。刪除錨點時保留對話且解除錨定；`selected_reply_id` 需驗證屬於正確提問，不能只靠 FK。`tag_pages/tag_names` 的描述、正名、別名、合併／刪除是業務資料。IndexedDB、內容 ZIP、聊天 JSON／Markdown 及 D1 `embedding_status` 都不能單獨復原完整資料；D1 不含 Vectorize 向量。

**容易漏測的契約：** 新鮮筆記快照原本可直接在瀏覽器查全文，不要改成每次搜尋全量讀取或呼叫雲端。更換 provider Key 測試成功才覆蓋，移除 Tavily Key 時關閉受影響的既有及預設網路開關。Agent 的 ZIP 只交接短效 Markdown 匯入：手動送出、限量、一次綁定、模型只見摘要、實際覆寫須確認；匯出回傳下載卡，不自動下載或把匯出內容送模型。這與另案的工作區附件無關。

**API 錯誤契約：** 保留 UI 可區分的輸入錯誤、越界／不存在、版本／路徑衝突（含 `code`、`current` 或影響資料）、過期／不可續跑、大小／context 上限、未配置、上游失敗與取消。不要求保留實際 HTTP transport；成功開啟串流不等於完成，匯入回應亦可能是部分成功。明確區分「尚未寫入」和「結果待確認」，不因 `500`、串流中斷或取消而無條件重送。以快照涵蓋已寫助理回答但尚未選取或結算的中間狀態。保留索引狀態批次查詢語義，不把刷新狀態當付費重建。

`vitest.config.ts` 的 Node tests 涵蓋 `src`／`shared`／`worker`；盤點有 7 份 `node:sqlite` 共享測資但皆為 `:memory:`，多數其餘 API 測試用 SQL fake。沿用 `migration-0014`、`tag-index`、`tag-management-api`、`note-hashtag-targets`、`wiki-links-api`、`note-search`、`useApp`、`conversations-api`、`chat-*`、`agent-*`、`workspace-moves-api` 與 `conversation-export` 的輸入與預期。`tag-migration.test.mjs` 兩個舊版 fixture 已套 `0023`，需加真正歷史前綴；`wiki-links-api.test.mjs` 的 `batch` fake 非交易，不能證明 rollback。另加實際 SQLite 檔、程序重啟、native UX 與兩端 E2E；現有測試不代表平台或雲端已驗收。

## 3. 目標架構與打包

`React / hooks → 共用 TypeScript 用例與資料介面 → 原生 SQLite／檔案／安全儲存`。同一份前端及 TS 業務層供兩個安裝包使用；App 不開本機 HTTP 服務、不等待遠端 bootstrap 登入。`src/lib/api` 先加可注入 transport，保留 DTO、分頁、錯誤與事件契約，讓 UI 不直接呼叫 SQL、IPC 或 Cloudflare。按功能用例抽出 Worker 內原有驗證、context/tool orchestration 和匯出規則，必要的交易、權限和資料約束在原生邊界再驗證；不要把產品規則重寫兩次，也不要以假 HTTP 伺服器模擬整支 Worker。

- **原生資料介面：** 查詢按工作區分頁與欄位投影；寫入為具型別的用例命令，每次交易包含主資料、版本、引用／一般索引及 sync outbox。並行寫入序列化、每連線開 FK；測 WAL、busy、磁碟不足、App 中止與 migration 失敗。先保留現有 ID、路徑正規化／唯一性、排序、時間戳、版本與錯誤語義；加強 owner/scope 複合約束。D1 的 `batch`、回傳 `meta.changes`、JSON/`RETURNING`、partial/expression indexes 與 `INDEXED BY` 逐個轉換並用 query plan 驗證，不逐字搬 D1 migrations 當 App schema。
- **資料身分：** `datasetId` 識別同一私人資料集；`deviceId` 每次新安裝唯一；工作區 ID 與資源 ID 識別資料，與舊 JWT `sub`、email、雲端 bucket 或路徑無關。所有讀寫、索引查詢、工具執行、備份／匯入及同步驗證對應的資料集與工作區；從開啟 App 的本機 profile 得到身分，不信任呼叫者或模型傳進來的 owner。Windows 使用 per-user 本機 App Data，Android 使用內部持久目錄；不可用 cache 或 WebView storage 取代。索引和快取可重建；對已儲存的工作內容不作自動清除。
- **平台介面：** 檔案選擇、儲存、分享、剪貼簿與外部連結使用窄能力；Windows 由原生對話框選路徑，Android 走 SAF 與 `content://` 串流，必要時加最薄 Kotlin bridge，不假設可以選資料夾或把 URI 當路徑。App bundle 內建 UI／字型／圖示，不在 native build 註冊 PWA service worker。遠端連結由 OS 開啟，不讓外部頁面使用原生 IPC；不暴露任意 SQL、任意路徑或通用 HTTP 代理。
- **秘密與網路：** Windows 優先 Credential Manager（必要時 current-user DPAPI）；Android Keystore 保管不可匯出的包裝金鑰，App 私有目錄放憑證密文。Native 僅提供設定／測試／使用憑證的操作，不讓 React 讀回明文；不得寫入 JS bundle、SQLite、日誌、fixture、業務匯出或同步。AI、embedding、網頁工具和同步分開控管網路，不互相轉送憑證。SQLite 本體首版依 OS 檔案保護，不宣稱另有資料庫層加密；獨立備份及同步包需加密。

| 方案 | Windows / Android | 比較與決策 |
| --- | --- | --- |
| Tauri 2 + 窄原生 command + 同一套 bundled SQLite（首選驗證 `rusqlite`） | WebView2 + NSIS；Android WebView + APK，後續視通路提供 AAB；原生資料庫、檔案、備份共用 Rust，少量 OS 接合 | 共用一個殼和交易實作，保留 React；代價是 Rust/MSVC/JDK/SDK/NDK、系統 WebView 差異與 Android URI 驗證。Tauri SQL plugin 文件列兩平台，但不直接授予 renderer SQL 權限，也不靠跨多次 IPC 保證同連線交易。 |
| Windows Electron + Android Capacitor | Windows main process SQLite；Android SQLite plugin／Room；兩端共用 React、TS 用例與測試契約 | Electron 內含 Chromium、Windows 渲染較一致；兩套殼、橋接、SQLite driver、發佈與安全更新。若 Tauri 無法穩定支援檔案、生命週期或串流，沿用同一 contract 後備，不改產品模型。 |
| 只用 PWA 或 SQLite WASM / OPFS | WebView／瀏覽器管理資料，安裝與資料清理受其生命週期限制 | 不符合本機持久正本要求；不作產品資料層。 |

沿用 Tauri；僅在本機 SQLite、檔案存取或串流有已重現的阻塞時才重新評估備援。若安裝目標未內建 WebView2 且須完全離線安裝，才需要離線 WebView2 安裝程式。不再單獨建 probe APK、啟動 emulator 或擴大平台矩陣；兩端的資料重啟和檔案操作併入實際產品包驗收。參考 [Tauri SQL](https://v2.tauri.app/plugin/sql/)、[Windows Installer](https://v2.tauri.app/distribute/windows-installer/)、[Android SAF](https://developer.android.com/training/data-storage/shared/documents-files)、[Capacitor Android](https://capacitorjs.com/docs/android)。

## 4. 本機索引與非 Cloudflare AI

- **一般索引：** 沿用 `shared/note-markdown.ts` 的 Markdown、標籤和連結解析；以 SQLite 維護標籤／別名、筆記別名、路徑、wiki link、反向連結及現有查詢投影。只更新受影響的筆記與連結；以繁中、短查詢、同名別名、未解析連結、重新命名／移動和大小寫 fixture 鎖住語義。FTS5 只在證實符合原有搜尋匹配與兩端 binary 能力時使用；不拿 tokenizer 改變既有結果。搜尋、解析、反向查詢與索引修復均不呼叫雲端。
- **向量：** 定義 `EmbeddingProvider` 和 `LocalVectorStore`；先用 SQLite 存向量、在原生端對現有 scope 內候選作相似度查詢，不引入雲端向量庫。量測真機記憶體／延遲，只有超過 M2/M4 基準才加本機向量索引 extension。記錄 provider、模型 ID、有效版本（沒有供應商版本時用 App 設定版本）、維度、切塊版本、note revision 與 scope。編輯／移動／刪除立即使不符版本／範圍的向量失效；返回結果須再驗證，刪除或被取代的工作不得回寫索引。沒有就緒向量不能標 `ready`。
- **兩個語意用例分開驗收：** 聊天／`search_notes` 先直接提及再補語意，既有 Vectorize `topK:10` 是切塊數，不是筆記數；獨立提案有自己的上下文與 Tavily 流程，不由聊天檢索開關決定。Agent `create_note` 先檢查同路徑／標題，再作目標工作區內相似度比對（既有候選上限 50、呈現最多 5 篇）；新模型的分數門檻用 fixture 校準，不能直接假設 `0.9` 等價。候選相似、向量未建完或服務故障時，維持要求確認的保護，不顯示「無相似筆記」。
- **新設備建議重建：** 下載只匯入結構化資料並標記需索引，**不**自動觸發付費全庫 embedding。使用者啟用並確認後，前景批次重建、可暫停、續跑；平時僅處理有變化的切塊。重建流量是文字請求及向量回應，成本按新增／變更切塊與查詢的計費輸入 tokens 計算，優點是模型可換且同步包小。若同步衍生向量可節省第 2 台設備重複 API 費用，但每個 float32 向量至少 `4 × 維度` bytes，再加 metadata、加密及包裝，且須完全核對模型、維度、切塊版本、note revision 與 scope；模型切換仍需重建。例如 10,000 個切塊、每塊 300 tokens，依 [候選模型價格](https://platform.openai.com/docs/models/text-embedding-3-small) US$0.02／百萬 tokens 重建約 US$0.06／設備（不含查詢）；1536 維的同批裸向量約 61 MB／設備。選定前須用實測位元組、供應商費率與中文結果覆蓋驗證，這不是正式資料估價。第一版不發送衍生向量；向使用者揭露啟用後有哪些文字會傳往哪個服務。
- **降級與成本：** 未設定、離線、逾時、限額、模型切換或索引未完成，保留同一授權 scope 內的標題、路徑、標籤、文字及明確來源查找，回報語意服務／覆蓋狀態。AI context 只退回現有直接／關聯來源，不把一般搜尋命中擴充為新的自動來源。API 失敗不阻擋儲存；不掃描未授權工作區，也不擴張來源、關聯跳數、Top-K 或注入 context。核對相同對話 fixture 的模型呼叫數、prompt tokens、估算費用（分 embedding、生成、付費工具）與既有 budgets；去重、批次與重試上限，不為索引移植新增生成呼叫。

## 5. 手動同步

**資料契約。** App 定義版本化結構化變更包，不匯出 D1／SQLite rows。每包有 `formatVersion`、`datasetId`、`deviceId`、`bundleId`、`parentCursor`；操作含 `opId`、資源類型／穩定 ID／scope、`baseRevisionId`、`newRevisionId`、upsert payload 或 tombstone，保留必要的原子 group。既有筆記版本是產品歷史，不等於同步 revision；兩設備同時修改不能靠時間戳或相同數字版本推斷勝負。支援同一包重送、未知版本拒絕且資料不變；cursor 屬於資料集與同步端點，不等於 R2 ETag，也不隨意歸零。下載套用不產生回送 outbox。

| 同步／備份資料分類 | 首版行為 |
| --- | --- |
| 產品結構化資料 | 工作區與邏輯路徑、筆記與版本欄位、標籤身分／描述／合併狀態、對話、訊息、選取回覆及既有來源、可攜的非密設定、產品需顯示的持久記錄；支援新增／修改／刪除及引用一致。 |
| 衍生資料／裝置狀態 | 一般索引、向量、索引工作、快取可重建而非同步；視窗／所在頁與裝置設定保存該端，不覆蓋他端。用量或歷史需保留時，以穩定事件 ID 去重，避免兩端重算。 |
| 秘密與可執行狀態 | 不傳 credential、OS key、裝置密鑰或有效核准／進行中旗標；可保留必要已完成結果／稽核，但在同步及還原端不得觸發重跑或沿用授權。附件二進位另案；只納入現有結構化內容。 |

**Provider 契約。** App sync engine 提供讀最新 cursor、依 ID 取不可變包、附 `expectedCursor` 條件提交及查驗已收件的能力。R2 存每資料集的 head 與加密不可變變更包；Worker 只做同步裝置憑證驗證、scope、大小及限流、物件讀寫／head 條件更新，不具備核心 API、D1、使用者內容解析、解密或 Cron。以 [R2 條件寫入](https://developers.cloudflare.com/r2/reference/consistency/#conditional-writes) 驗證原子的 CAS；後續 provider 若沒有等價條件提交不能拿不安全覆蓋代替。直接 R2/S3 需把較廣的 bucket 憑證交給終端，故首選可撤銷的每裝置、資料集範圍 token + 最小代理；token 存 OS vault。資料用成熟加密格式與程式庫作端到端保護；金鑰由 App／使用者保管，不交代理。引導使用者把同步復原密鑰另存，第二台裝置手動加入、可撤銷傳輸 token；遺失資料金鑰不能靠 Cloudflare 帳戶解密。密碼／金鑰輪換不靠背景工作，不承諾撤回已下載的內容。

1. **上傳：** 同一交易先持久化業務變更與 outbox；按「上傳」才切出有界批次及固定 `bundleId`。讀 head 比較已套用 cursor，若遠端走在前面則提示先按「下載」，不在上傳背後偷偷合併。寫不可變密文後 CAS head；CAS 失敗保留 outbox，不前進。僅在確認提交後標記該批 opIds，後續本機編輯仍待上傳。收到逾時／中斷用相同 ID 和同一包查證；若 head 已往前且不能證明該包已提交，保留待確認直到明確下載處理，不重複發新包。
2. **下載：** 一次固定目標 head，沿不可變包的 parent cursor 讀到本機 cursor，按依賴順序暫存、驗證加密完整性、版本、資料集、引用、限制和操作去重；重讀本機 revision 後才以交易套用及推進 cursor。中斷或驗證失敗不造成半個業務操作或竄改本機資料。已有本機資料時加入同一遠端必須先檢查資料集並保留本機改動，不能把已填資料庫當空庫覆蓋。看到自身已提交的操作應確認既有 opIds，不當作他端衝突。
3. **衝突：** 遠端版本與未上傳本機版本分歧、刪改競爭、相同路徑競爭、跨工作區移動或父項刪除影響已變更子項，都留存兩方與基準資訊。本機可讀寫；衝突群組與依賴操作暫不生效或上傳，無關的操作可繼續。下載同一交易保存衝突紀錄及依賴變更與已讀 cursor，避免反覆取回；後續同一資源的遠端發展追加到衝突遠端版本。UI 顯示版本、刪除及受影響項目，人工選擇採用遠端或將本機變更基於遠端最新 revision 重新提交，也可另存筆記副本。若選擇會違反引用或唯一性，須先解決相關項目；若期間又來新修訂則重新驗證，不靜默覆蓋。不要上 CRDT、自動文字合併或多使用者共編。
4. **刪除與保留：** 墓碑僅含所需識別及版本，不把已刪正文寫進墓碑；正常畫面及索引立即移除。首版保留同步歷史及墓碑防止長期離線裝置復活資料；告知使用者舊加密同步包和已有備份仍可含舊版本，與 UI 刪除不同。已有刪除流程（包含級聯）仍須驗收；保留歷史、驗證大量歷史的首次下載成本，完整壓縮／雲端歷史清除另案，不依 R2 列全桶作日常同步。孤兒包不得自動套用；清理先留給受控管理，不能刪 reachable 歷史。

畫面保留本機刷新能力並顯示最後一次**成功**上傳、下載與目前待送／待確認／衝突狀態；不得因啟動、恢復前景、重連、編輯、AI 完成或一般本機刷新而觸發同步。R2/Worker 直接成本按本次請求與密文位元組量測，日常操作及同步都不讀 D1。

## 6. 備份、還原與切換

- 「備份」透過 SQLite [Online Backup API](https://sqlite.org/backup.html) 從一致的資料庫取 snapshot，處理 WAL，不直接複製活動中的 `.sqlite`。封裝格式版本、schema、資料集、快照時間與內容核對；用成熟函式庫提供可跨 OS 解密的加密備份，使用單獨的可攜復原密碼且不隨檔案存放。保留資料及未送操作／衝突／可用 cursor；排除憑證、可執行核准及可重建索引資料，或於封包前從快照排除。匯出到使用者選擇、卸載不會抹除的位置，鼓勵另存其他設備或媒體。OS 自動備份排除私庫和秘密，不用它暗中同步，明確警示 App 清除、卸載、裝置故障及密鑰遺失。
- 「還原」先讀檔至 staging，驗證格式與密碼、大小、schema 版本、SQLite `integrity_check`、`foreign_key_check` 和 owner/scope／必備引用。支援已驗證舊版 migration，拒絕未知未來版。顯示預覽與覆蓋確認，寫入暫停、保留現庫回復點，以可復原的檔案置換方式切換；遇到壞檔、斷電、未完成替換或磁碟不足能保留或恢復原庫。用新裝置身分且不自動連同步；若要接回原鏈，要重新配對並在下載證明資料集／cursor 相容後才允許上傳，保留原有 opIds 去重，不能讓舊備份悄悄改寫遠端。索引本機重建，向量視配置而定。
- 舊 D1 做可重複回歸：以現有 D1 合成 fixture 或已有的脫敏測試快照為基準，不預設重新擷取遠端 D1。以單向 fixture loader 保留 ID／角色、時間、關聯與邊界資料；禁止重播核准，重新計算衍生索引。雙端通過後新路徑才切為日常使用；不雙寫、不刪遠端資料，也不承諾新 App 自動回灌舊系統。

## 7. 里程碑與門檻

| 里程碑 | 依賴 | 交付與放行條件 |
| --- | --- | --- |
| M1 現況與基準 | 無 | 沿用本文件已盤點的功能表、API、資料表和既有測資，不重做盤點、不查遠端數字。用固定模型回應核對相同輸入的 prompt、工具呼叫數；以無 D1 呼叫驗證新端的成本隔離。 |
| M2 沿用原生骨架 | M1 | 直接接續 Tauri Windows／Android 骨架，不建立探針 App。剩餘平台驗證併入 M3 及 M6 的產品驗收，不另設前置測試關卡。 |
| M3 共用契約與資料層 | M2 骨架 | 先完成一條看得到的產品流程：離線啟動 → 建工作區 → 新增／儲存筆記 → 重開仍在。以實際 SQLite 檔驗證交易及隔離，不用瀏覽器快取冒充正本。同一資料邊界接上對話 CRUD，確定 revision/outbox 後移植其餘功能。 |
| M4 功能與索引移植 | M3 | 依功能表順序處理筆記／標籤與連結 → 對話和匯出 → AI／工具／核准 → 非 Cloudflare 語意。按行簽收 scope、成本、離線行為與語意降級；停用核心 Worker／D1／Cron 依賴，並證明功能不靠 provider 可啟動。 |
| M5 手動同步 | M3；發布門檻需 M4 | 先用測試 provider 驗證雙裝置契約與失敗注入，再接 R2/Worker，驗證 CAS、重試、版本、衝突、刪除、憑證和斷網；無同步帳號也能使用 App。 |
| M6 備份、全回歸與切換 | M4、M5 | 兩平台互相備份／還原、兩向同步、新設備重建、fixture 回歸、流量與費用及離線重啟全過才切換。新版升級失敗有原庫回復點；切換不包含正式資料無縫遷移或未授權部署。 |

## 8. 主要風險與驗收

**執行上限：** 開發中只跑受影響的既有測試，重用合成資料、模型固定回應與本機同步替身；不每個里程碑重跑全套。發布前才合併一次全套 `npm test`，並用 Windows／Android 的實際產品包各做一次離線及資料安全驗收；失敗只重跑修正的項目及直接依賴。下列清單是覆蓋需求，不代表每項都要另跑一次或連真實服務。不要建探針、啟 emulator、下載非必要工具、跑效能壓測、部署或呼叫可能計費的服務；若真實 provider 端到端驗收或產品建置確實需要額外支出或工具，先說明預估費用、目的及不做的影響，取得同意後才執行。沒有許可時繼續可離線完成的工作，未驗證項如實標記，不當作完成。

- [ ] **功能回歸：** 逐項重用既有自動測試或共用 fixture，不為兩平台各複製一套；人工走查只覆蓋現有測試未涵蓋的原生操作與高風險流程。現有規劃未執行建置、測試、遠端操作或 migration。
- [ ] **離線正本：** Windows、Android 安裝後首次離線開啟，建立、編輯、移動、刪除筆記／工作區，查看對話和來源、查詢標籤和反向連結並匯入匯出；強制關閉、重啟，清 WebView storage 後資料仍在。Cloudflare 整站不可用或沒設定時重做；對真正需外網功能只顯示可行的錯誤／降級，不使本機 UI 失效。
- [ ] **同步不損毀：** A 編輯後僅「上傳」，B 僅「下載」才出現；反向也成立。測並行上傳 CAS、上傳回應遺失、下載中斷、同包重播、舊／錯資料集、空遠端、新設備、刪改、目錄／工作區移動、同名與依賴衝突。故障前後核對業務資料、版本、未送操作與 cursor；未點同步按鈕時同步端點請求為零。
- [ ] **備份與還原：** 用同一份小型資料集驗證兩平台的檔案讀寫及跨平台還原；用空白 profile 模擬裝置替換，不必實際卸載或清除正常資料。其餘損毀、錯密碼、部分寫入、磁碟不足與舊備份接回新遠端，以本機故障測試覆蓋；驗證不覆蓋現庫、不復活已刪資料、不帶回憑證或有效核准。
- [ ] **索引與費用：** 索引斷電重啟、刪除和延遲回應競賽、embedding 429／逾時／未配置、模型不同或維度變動、含少量過期向量、繁中與短查詢；來源範圍、文字搜尋及關聯不擴張。零 Cloudflare 核心流量、零 D1 read rows（包括同步）；用相同溯源 fixture 核對生成 prompt tokens、生成／工具呼叫、embedding 計費、首輪重建與同步請求成本，不容許未說明的成本回歸。
- [ ] **反覆讀取與重建：** 現行已用快照、狀態分批及 `0023` Wiki 查詢索引降低重讀，仍有冷快照、LIKE、對話分頁讀取整段用量、部分向量驗證重讀，且手動 ZIP 覆寫會重排 embedding／索引。以同資料驗證新端使用分頁／有界查詢、只維護受影響索引，同一 revision 不重複付費。若取得舊 staging 權限，使用 D1 掃描列數而非回傳列數或 `EXPLAIN` 作比較；未取得則只記 SQL 行為與新端零 D1 呼叫，不捏造線上數值。
- [ ] **權限與平台：** 依功能表驗證跨資料集／工作區拒絕、刪除／移動確認、舊核准不可重放、檔案 picker 安全邊界、憑證無明文持久化、不暴露於備份、匯出或同步；真機測 Android 生命週期、Windows 多開、背景／前景切換與串流不中斷或可明確收斂。
