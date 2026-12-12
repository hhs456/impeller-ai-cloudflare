# Agent 跨工作區移轉端到端修正計畫

## 依據與目標

依 `.kilo/plans/1797049177955-ai-capability-awareness.md` 批次 3。手動 UI 移動已完成，Agent `transfer_notes` 仍只有前置檢查測試，未驗證實際核准續行、資料寫入或多筆部分失敗。本計畫讓 Agent 移轉符合已驗收的手動 UI 安全規則，並維持明確的 Agent 確認／回報流程。

已確認的複製語意：沿用 UI Editor「另存草稿副本」，複製 Markdown 筆記內容，不建立或複製對話。移動錨定筆記時，筆記與錨定對話必須成組移動。

## 現況差異

- `prepareAgentTransfer` 已檢查 owner、工作區、筆記路徑／版本、目標路徑衝突及部分 Wiki 連結，但有反向／出向連結影響時會直接回傳 `null`，沒有像手動 UI 一樣呈現影響後讓使用者確認。
- Agent `move` 會拒絕任何已錨定筆記；手動 UI 則將筆記及其錨定對話作為同一移動單位。
- Agent `copy` 只複製筆記，這與使用者確認的 UI 副本語意一致；來源筆記及其錨定對話須保持不變，目標副本不得自動錨定對話。
- Agent 執行逐筆更新資料列，之後才讀回及更新 `note_links`；後處理失敗可能留下資料已改動卻回報失敗的狀態。
- 手動 `handleManualWorkspaceMove` 已透過 D1 batch 原子更新筆記、錨定對話及連結索引；路徑衝突或版本／操作狀態改變時拒絕寫入。筆記連結影響會警告，但不自動改寫；使用者確認後仍可移動。
- 批次 2 已明確建立／更名連結規則；`transfer_notes` 只限 owner 自有工作區，單次最多 20 篇。

## 實作決策

1. 來源與目標每次預覽、確認及執行時都以目前登入 owner 重新查詢；不可信任模型提供的 workspace ID、note ID、路徑或版本。游標／選項或錯誤均不得洩漏其他 owner 資料。
2. Move 模式中，每個錨定筆記與其 conversation 視為一個不可拆分的移動單位。保留 note ID、conversation ID、訊息、模型／開關／來源設定、版本關係與用量紀錄。未錨定筆記只移動筆記。
3. Copy 模式只複製筆記 body／路徑到目標工作區，建立新 note ID 與初始版本；不建立或複製 conversation，也不更改來源 note／錨定 conversation。維持目前不覆寫及 `expectedConflicts` 回報；衝突項目略過，不另造替代路徑。
4. 路徑衝突與版本改變時，不寫入該項目；顯示明確衝突路徑及目前結果。連結影響照手動 UI 規則產生可讀清單，最多 20 項放入逐次 action confirmation；超過上限時拒絕 Agent 執行並引導使用者以 UI 檢視／分批處理。使用者確認後允許移動但不自動修改其他筆記。目標無法解析或權限／關聯狀態不確定時拒絕。
5. 每個 note（含其 anchored conversation）是不可拆分群組。一次 transfer 中所有非路徑衝突群組在同一 D1 batch 提交；任何版本、權限、路徑競態、待處理操作或 SQL 失敗都回復全部本次寫入。預先確認的路徑衝突群組略過且完全不動。這採明確全有或全無寫入，不留下多筆中的不明部分成功；`stateChanged` 只在整批成功且至少一項變更時設為 true。
6. Move 透過手動 UI 共用的單項移動交易規則，擴充為一次 D1 batch 更新所有 note workspace/version/status、錨定 conversation workspace，以及 source notes 的 `note_links.workspace_id`。Copy 時以 D1 batch 建立所有新 note 與它們的 links/tags；批次失敗不得留下半成品。embedding refresh 為提交後背景工作，不將索引失敗誤報為筆記未移動／未建立。
7. action confirmation 綁定來源／目標名稱、操作模式、筆記路徑／版本、錨定對話組合、目標衝突及 link impacts。使用者確認後完整重算；任何關鍵差異都要求重新確認，不能沿用舊核准。
8. 保持 Agent 一次只發出一個寫入工具呼叫。成功工具結果列出實際移動／複製的項目、錨定組合、略過衝突及背景索引狀態；錯誤時不能宣稱完成。

## 實作步驟與驗收

1. 讓手動 UI 與 Agent 共用已驗收的 D1 原子移動 helper；Agent 仍以獨立的多筆 preflight 計算衝突／link impact，因 UI 只預覽單一項目。兩者不可維護兩套較弱的移動 SQL。
2. 擴充 transfer preflight 結果以呈現錨定對話及 link impacts；只在 action confirmation 綁定完成後執行。
3. 加入 Agent chat 執行測試：直接「移動筆記」進入確認卡；拒絕不寫入；核准後完成 move/copy；確認前後 snapshot 變更時阻止執行。
4. 加入移動測試：anchored note+conversation 同批更新；unanchored note 單獨更新；連結警告確認後允許且不改寫來源文件；衝突、他人 workspace、版本過期、待處理 chat/Agent 操作均不移動。
5. 加入複製測試：新增不同 ID 的 note、正文與路徑正確；來源與來源 conversation 原封不動；目標不新增 conversation；同路徑衝突不覆寫。
6. 注入 D1 batch 與版本／目標衝突競態：note／conversation 不可拆開；交易失敗時所有非衝突群組均未移動／複製，預先衝突群組維持不變；`stateChanged` 與已提交結果一致；背景 embedding 失敗只反映索引狀態，不偽稱移動失敗。
7. 執行 transfer／action/consent targeted tests、完整 `npm test`、`npm run build`、Worker TypeScript 檢查及 `git diff --check`。不得對遠端 D1 執行 migration 或寫入測試。

## 範圍界線

- 不修改手動移動 UI、其既有衝突／連結政策或對話資料模型。
- 不複製對話、回答版本、推理或工具紀錄；copy 只複製 Markdown 筆記。
- 不新增 Agent 單獨移動 unanchored conversations 的工具；本次聚焦 `transfer_notes` 及錨定群組。
- 不覆寫、不自動改名目標、不自動改寫其他筆記連結、不新增跨工作區連結。
- 不新增 schema migration、不支援跨使用者移轉、不執行遠端 D1 測試。

## 執行結果

- 已完成：手動 UI 與 Agent move 共用 `moveManualWorkspaceNoteGroups` D1 原子交易；錨定筆記／對話不可拆開，owner、版本、目標路徑、連結索引及待處理操作都在寫入前／交易 guard 驗證。
- 已完成：Agent 多筆 preflight 對所有 selected notes 計算連結影響； action card 綁定筆記版本、錨定對話、衝突及連結警告。拒絕不寫入；核准後重算，快照變更會拒絕執行。
- 已完成：move 錨定筆記時保留並移動原對話；copy 只複製 note body、links/tags 至新 ID，不建立對話、不改來源錨定。Copy 使用 D1 batch 並處理失敗後回復。
- 已完成端到端驗收：Worker `/api/chat` 實際經過移動意圖、action approval card、拒絕不變更、再次核准、移動筆記與錨定對話。另有 D1 batch failure-injection 與手動 UI 回歸測試。
- 驗證：`npm test` 通過（30 個測試檔、141 項）；`npm run build`、Worker TypeScript 檢查與 `git diff --check` 通過。
- 未執行 staging／正式 D1 migration 或遠端寫入測試；未新增 Agent 單獨移動 unanchored conversation 的工具。
