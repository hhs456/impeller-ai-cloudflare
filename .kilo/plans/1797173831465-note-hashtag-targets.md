# 筆記作為 Wiki 連結與標籤目標

## 1. 現況與決策

基準為 `6201d3a`。前一份「工作區標籤管理」計畫已有實作（`003dd9b`、migration `0020`／`0021`）；本計畫以現行程式為準，並非重新設計標籤管理。

| 現有邊界 | 本次處理 |
| --- | --- |
| `shared/note-markdown.ts` 解析 Wiki 和 YAML `aliases`；Wiki 明確路徑只查路徑，裸名稱先查標題，再查別名。`worker/wiki-links.ts` 的 Wiki 反向連結與改名預檢使用有上限的正文快照；legacy `note_links` 仍供 Agent 等舊路徑使用。 | 不改 Wiki 規則、寫入防護及 API；不借用 Wiki 的全區正文快照做 hashtag 解析或反查。 |
| `migrations/0020_workspace_tag_management.sql` 的 `tag_pages`、`tag_names` 管理既有頁與別名；`note_tag_tokens.tag_id` 是必填外鍵，`note_tag_index` 記錄筆記版本。`worker/tag-index.ts` 目前只依 `tag_names` 解析筆記 hashtag，缺少定義會建立一般標籤。`0021` 的 `tag_page_tag_tokens`、`tag_page_tag_index` 另外索引標籤說明。 | 保留管理頁、ID、正名／別名、說明、合併／刪除紀錄及零引用頁；不把獨立頁轉成筆記。新版筆記 hashtag 可不帶 `tag_id`；標籤說明中的 hashtag 仍只解析至標籤頁，不計入筆記使用數。 |
| `worker/index.ts` 的 `updateLinks` 維護早期 `note_links` 與 `tags(owner_id,note_id,tag)`；早期 regex 與 shared parser 語意不同。Agent 共享標籤已優先按 `tag_id` 聚合，未就緒才回退至 `tags`。標籤清單 GET 目前會推進分頁回填。 | 舊表、舊讀路徑與 `updateLinks` 先保留；不拿舊 `tags` 當新索引來源。新查詢只讀索引，把回填移到獨立流程。 |

- `[[研究]]` 與 `#研究` 可以指向同一筆記 ID，但前者只屬於 Wiki 連結。只有保存後的有效 hashtag 引用會讓目標筆記出現在標籤檢視；不新增 `isTag`、`taggable`、`kind: tag` 或筆記副本。自身 hashtag 也算引用；同一來源重複寫或透過多個鍵指向同筆記，使用數只計一篇。
- 沿用單一 hashtag token：`#研究 方法` 只取 `研究`；含空白標題用 `[[研究 方法]]`，或設定無空白 YAML 別名後用 `#研究方法`。用 shared parser 的 `noteTagKey()` 規則（NFC、固定小寫與現有字元限制）處理 token 與可用的筆記名稱；`notes.title` 是筆記標題來源，H1／YAML `title` 不算。YAML 讀取、無效 metadata 和別名驗證沿用共用解析器，不引入新的 frontmatter。
- 在同一 owner/workspace 查標題及筆記 YAML 別名的**聯集**，以不同筆記 ID 去重。只有一個 ID 才命中；兩個以上標為 `ambiguous`，即使一個是標題、另一個是別名也不猜，不沿用 Wiki 的標題優先。無候選或歧義時走一般標籤，歧義另有提示；不自動建筆記。`tag_names` 的別名是舊標籤頁用的，不會轉作筆記別名。
- 已有獨立同名標籤頁時，`#研究` 的語意目標是唯一筆記；標籤檢視同一入口以開啟筆記為主，另有「管理標籤」可開啟舊頁。新命中不建立同名定義，也不複製正文或說明。只更新衍生索引，不自動插入或改寫 hashtag；既有明確點擊「新增標籤」的草稿操作不變。

## 2. 階段一：解析契約與可回填索引

1. 調整 `shared/note-markdown.ts` 的 hashtag 掃描，從同一份 Markdown AST 取得唯一鍵、原拼法及次數。保留 `# 標題` / `#hashtag` 區別；排除 fenced/indented code、inline code、Wiki、一般 Markdown link 的 label 和 destination、圖片、URL、跳脫及已辨識的 YAML。現行一般 link label **會計數但不可改寫**，新版明確不計數：以同一規則同步前端 chip、索引與改寫安全檢查；保留既有標籤頁定義和原文。檢查有 frontmatter 時 autolink 的 offset 座標，測試 inline HTML 等非一般文字位置；不得以 raw regex 補命中。
2. 在 `0021` 後做 additive migration：新增 `note_hashtag_names(owner_id,workspace_id,key,note_id)`（鍵順序支援按 key 找候選，另建按 note ID 反查的索引）、`note_hashtag_tokens(owner_id,workspace_id,source_note_id,key,label,occurrences)`（每篇／key 一列，另建 `(owner_id,workspace_id,key,source_note_id)`）、`note_hashtag_index`（每篇已索引版本，含零 token）、工作區回填／修復進度。候選表不是工作區 key 唯一；同 key 多個 note ID 合法。來源與候選以現有複合 note PK/unique key 約束 scope，刪除級聯，移動前依現有 FK 寫入順序移除舊範圍索引。所有查詢從授權 scope 出發。沒有 `target_note_id` 或 `tag_id` 的每次出現副本，也沒有筆記標籤狀態欄位。
3. 做單篇共用索引 helper：一次解析已保存正文，依 `owner/workspace/id/version` 以原子 batch 更換該篇的 token、候選、索引版本。一般正文更新只索引該篇；標題／別名新增、移除、刪除筆記或改區，只改其候選鍵，其他來源正文不讀取。解析／索引失敗不可將舊版本視為現況：查詢比對版本及工作區就緒狀態，偵測漏掛的寫入路徑；可重試修復。版本競態必須讓整批不生效，而非把零列更新視為成功。單篇大量 token 的 D1 batch 要分段 bind、量測上限；超限不可截斷後標成完成。
4. 掛接 `worker/index.ts` 的筆記新增／PUT、Wiki 改路徑、刪除、手動及 Agent ZIP 新增／覆寫、Agent 新建／改名／提案套用，以及 `worker/manual-workspace-moves.ts`、`worker/agent-transfer-tools.ts` 的移動／複製。既有標籤正文批次改寫也是筆記寫入：啟用前須接入同一索引與一致性檢查。移出移入分別用各自 scope，ZIP／多筆移動的 fallback 建立延到相關批次成員完成再重算，避免先匯入引用者就為稍後才出現的目標筆記建立多餘的定義。保留原回報的部分成功行為；實際已提交的資料仍須可修復。
5. 先以 shadow 模式回填：在獨立、可重入的頁處理程序按 workspace／筆記版本讀既有 Markdown，不從舊 `tags` 或舊 tokens 猜筆記別名。配合現有 Worker `scheduled` handler 做有界修復，另提供已驗權工作區的分頁修復觸發（環境沒有可用 cron 時亦可續跑）；對失敗、重啟、游標之前的新寫入有補查。Shadow 不改定義、正文、筆記版本或向量。遷移前後保留現有 tag 管理功能。

**通過條件：** 乾淨安裝與 `0021` 既有資料升級均可完成；shadow 讀結果可證明不跨工作區、版本正確、不改任何使用者資料。同一候選鍵從 0→1→2→1 個目標時，只需改該筆記的候選列；受影響來源不重讀 Markdown。此階段可單獨交付；舊讀路徑維持舊計數，先不啟用前端新語意。

## 3. 階段二：啟用解析、標籤 API 與畫面

1. 在 `worker/tag-index.ts` 或相鄰查詢模組，按 scope/key 對候選表做唯一性聚合，再 join 原始 token：唯一時身分為 `note:<noteId>`；否則為 `tag:<tagId>`（既有正名／別名優先，需時建立一般定義），並保留 `missing`/`ambiguous` 結果。只對**有現行來源 token 且沒有唯一候選**的鍵建立缺少的一般標籤；用 scope/key 唯一約束、存在性及版本檢查避免競態。儲存、候選改變和回填完成時處理本次 token／名稱的差集；去除原筆記目標時，若尚有引用且沒有舊定義，才補建一般標籤。普通查詢不建立定義。按目標筆記反查，先拿該筆記的鍵、檢查各鍵是否唯一，再走 token key 索引；清單只對實際使用的鍵聚合，使用數 `COUNT(DISTINCT source_note_id)`。以 `EXPLAIN QUERY PLAN` 驗證不讀 `notes.body`、不按每個 token 做 API 或 SQL 往返；大清單／反查要分頁。
2. 已啟用的工作區不再用 v1 note-tag 索引器為純筆記目標建立定義；原 `note_tag_tokens`／`note_tag_index` 保留在資料庫供未切換工作區，legacy `tags` 繼續維護。管理端改用新版 token 以 `key` join `tag_names` 的相容投影，提供既有頁的使用筆記及安全操作 guard：即使某個拼法語意上指向筆記，仍可被管理頁視為該名稱的使用並標示去向；這不是第二條有效 hashtag 關係，不併入語意計數和 Agent。`tag_page_tag_tokens` 保持獨立。標籤 rename／merge／delete／alias-remove 及 ZIP 更新沿用版本與完整影響集合的原子檢查；批量改寫仍須使用者確認，預覽及提交時驗證不會把原本的筆記目標悄悄改指另一篇或轉成一般標籤，否則拒絕。標籤頁正名／別名操作不應修改筆記名稱。
3. 保留既有 `/api/workspaces/:id/tags` 及 `/tags/:tagId`、`/tags/:tagId/notes`、管理 preview/commit API 的舊 ID 與用途。加一組 scope 內的語意查詢：例如 `GET .../tag-targets`（搜尋、分頁、狀態、命中型別與既有管理 ID）、`GET .../tag-targets/resolve?key=...`（標籤 chip／精確篩選），及 `GET .../tag-targets/note/:noteId/notes`（分頁的來源筆記；一般標籤篩選用同層 tag 目標的語意查詢，不誤用管理投影）。未就緒回報進度／錯誤，不顯示假 0 或部分候選；舊管理清單 GET 在啟用路徑也只讀索引，不再讀 Markdown 回填。
4. `src/lib/useApp.ts`、`FilesPanel`、`EditorPanel`、`TagPanel`／`TagEditorPanel`：一般筆記清單和筆記數仍包含所有筆記，對保存後有傳入 hashtag 的筆記標示用途（由索引批次回傳，不逐篇呼叫 API）。同一 ID 在標籤清單最多一個筆記項目，開啟同一篇普通筆記及「作為標籤的使用筆記」；既有頁則仍用原管理編輯器，兩種使用數不可相加或混標。以既有頁正名鍵與已被引用的筆記目標結合成一列，若同筆記對應多個既有頁，集中在管理選單；其餘既有頁仍保留管理入口，涵蓋零引用頁。「標籤（T）」計未篩選的清單列數，合併顯示的一列不重複計數。舊頁別名若仍有一般標籤用途，可由該管理入口存取；若別名鍵唯一命中另一篇筆記，出現在該筆記自己的項目，不把兩篇筆記合併。搜尋支援正名、筆記標題／別名、一般標籤別名；`#名稱` 精確篩選先走該 token 的有效身分，歧義不跳筆記。筆記標籤與 Wiki 連結行為分開，草稿不改計數；保留桌面／手機的可捲動長清單、明確儲存、換頁草稿保護與工作區過期回應防護。

**通過條件：** 同一篇筆記同時在兩個檢視呈現但只保存一次；只寫 Wiki 不增加標籤用途；最後一筆有效 hashtag 移除只去掉筆記的標籤用途，不刪筆記或獨立頁。不同拼法同目標只計一個來源。舊管理操作可驗收，任何大工作區的標籤 GET 都不掃正文。

## 4. 階段三：Agent、遷移與切換

- `worker/index.ts` 的 `graphNeighbors` 與 `assembleNoteContext` 共用新版查詢，僅在該 scope 啟用且索引就緒時按 `note:<id>`／`tag:<id>` 聚合；排名和去重採 ID，顯示時才用標題／正名（含空白標題搭配原 hashtag 拼法，不能把標題硬加 `#`）。同一筆記的多個 hashtag 別名不重複提高相似度。未切換用現有 v1 tag ID／legacy `tags` fallback；切換後若暫時落後，維持既有 legacy fallback，一次錨定上下文的摘要及兩層共享標籤圖譜只用一套來源，不混合新舊邊。標籤說明不是圖譜或向量來源。`search_notes`、`read_note` 不變成標籤查詢工具；筆記建立、改名、提案、`import_notes`／`transfer_notes` 走階段一的索引更新。維持工具名稱、consent、錨點與資料範圍，不新增管理工具；Wiki legacy graph 的既有差異另案處理。
- 舊 `tags` 原樣保留；只有舊 regex 命中的程式碼、連結等不轉新引用。既有 `tag_pages`／`tag_names`、說明、零引用、合併及刪除狀態按原樣保留；無對應筆記的一般標籤繼續有效。正名／別名命中結果不同時，只改新版的引用身分，不搬資料、不補前置欄位或重寫任何 Markdown。ZIP 照舊匯出普通 `.md` 和 `.impeller/tags/<UUID>.md`，新版索引不入檔；匯入重算目的工作區的索引，既有 UUID／別名衝突與 Agent 交接限制不變。
- 用 scope 級開關在 API、管理 guard、UI 與 Agent 改用同一份語意前，確認兩種索引（水位、版本差異、失敗數）及寫入路徑都已驗證。階段二、三可分開開發驗證，但使用者切換入口須一起啟用，避免 UI 與 Agent 使用不同身分。出現 backlog 時可停用新入口並保留相容管理與修復；不得直接把已切換區標回 v1 ready。若需要完整回舊 Worker，先以舊契約重建該區 v1 衍生索引並驗證，舊規則可能為純筆記 hashtag 建立一般定義，須明確核准；不做破壞性 down migration。
- 後續另案：多字／階層 hashtag、清理早期 `tags` 或 v1 表、改造 Wiki 反向連結與 Agent Wiki resolver、自動合併或轉換既有標籤頁。以上都不是首輪上線前提。

## 5. 驗證與主要風險

| 風險 | 驗證 |
| --- | --- |
| Markdown 誤判或新舊計數分歧 | 擴充 `shared/note-markdown.test.ts`：ATX 標題、一般與 reference links、URL、HTML、Wiki、code、圖片、跳脫、YAML、BOM、CRLF、NFC、中文、大小寫及重複。驗證既有 link label 定義保留，但非一般文字不再形成新版引用。 |
| 同名、別名或刪除造成靜默改指 | 擴充 `worker/tag-index.test.mjs`／`tag-management-api.test.mjs`：同篇多鍵／自身引用、同 key 多 ID、標題碰別名、未匹配、重命名、別名移除、刪除後轉一般、新建筆記反向吸收、兩種 ID 空間不混用、舊正名與別名各指不同筆記、跨 owner/workspace、批次改寫 impact。確認 Wiki 規則及舊管理頁不退化。 |
| D1 不一致、移動或匯入引入幽靈引用 | 擴充 `tag-migration.test.mjs`、move／transfer／ZIP tests：從 `0021` 升級與重入 backfill；實際 SQLite/D1 測複合 FK、版本競態、中途失敗、舊／新 scope、重複匯入、兩種匯入順序、修復後相同結果，以及 0 token 版本水位。確認無正文／向量副作用。 |
| 查詢退化、準備中假報 0 | 大於現有 Wiki 快照上限的 fixture，驗證清單、精確篩選、筆記標籤反查及 Agent 用 token/key 索引，無正文 SELECT、無逐篇解析；只改同名別名時量測受影響鍵與查詢列數。測 pending、failed、修復後 ready。 |
| 桌面、手機或 Agent 相容性 | 擴充 `src/lib/useApp.test.ts` 與 Agent note/context tests：快速切工作區、過期回應、草稿、兩個去向、原筆記數、同名兩義、fallback 不混合、consent／scope 不變。本機瀏覽器手動確認手機／桌面、清單捲動、標籤與 Wiki 來回導覽、零引用舊頁及重新整理後結果。 |

實作階段用隔離的本機 D1（`npx wrangler d1 migrations apply workspace-notes --local --persist-to <隔離目錄>`），執行 `npm test`、`npm run build`、`git diff --check`。本計畫階段不執行 migration、部署或程式碼修改。
