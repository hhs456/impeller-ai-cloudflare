# Agent 移轉意圖閘門故障修正計畫

## 診斷結論

- 歷史紀錄沒有保留使用者當時 `transfer_notes` 失敗的精確提示詞、錯誤訊息或重現步驟，因此不能聲稱已逐字重現原始事故。
- 已用明確提到筆記的命令重現一類失敗路徑：`isExplicitAgentNoteIntent("transfer_notes", "將「研究/計畫.md」這篇筆記移動到「產品規劃」工作區")` 回傳 `false`。此輸入已滿足「筆記」對象判斷，失敗原因是 `transfer_notes` 動作詞漏掉「移動」。失敗測試位於 `worker/agent-actions.test.ts`。
- Worker 在兩處使用此判定：建立寫入確認卡前的 `pendingCalls` 掃描，以及實際工具 dispatch 前的意圖閘門。當模型依這類直接指令提出 `transfer_notes` 時，前者略過確認流程，後者以「沒有明確要求」拒絕執行，故不會呼叫 `prepareAgentTransfer` 或改動資料。
- `isExplicitAgentNoteIntent` 的 `transfer_notes` 動詞清單含「移轉／轉移／搬移／複製／搬到」，漏掉一般繁體中文常用的「移動」；`rename_note` 分支已有「移動」，造成兩個操作用語不一致。
- 同一個「筆記移動到工作區」命令在 capability-consent 偵測中也會被 `noteRename` 搶先分類成重新命名；雖仍落在 notes 授權範圍，確認卡目的不正確。詢問「如何／能否移動」也可能被該預檢當成直接意圖。
- 過去報告不夠具體，故以上是可重現且足以解釋此類失敗的根因，不保證涵蓋使用者當時所有遇到的移轉問題。`prepareAgentTransfer` 測試仍只覆蓋前置檢查，端到端核准續行及部分失敗狀態仍未驗證。

## 修正範圍

1. 將「移動」納入 `transfer_notes` 的明確動作動詞；跨工作區句子在 capability-consent 預檢中分類為移轉而非同工作區改名。補足常見「可以……嗎／能……嗎」問句辨識，避免「如何移動」或「能否移動」觸發授權卡。
2. 將測試擴充為：直接移動命令允許且 consent 目的正確；既有「複製／移轉」詞仍允許；「如何移動」「可以移動嗎」「能不能移動」等問句不觸發寫入或額外授權；同工作區 `rename_note` 用語保持既有行為。
3. 以現有逐次操作確認流程為唯一寫入授權，不因擴充意圖詞跳過確認。確認前後仍必須重新驗證來源／目標 owner、筆記版本、衝突與連結條件。
4. 修正後跑 intent tests、`agent-transfer-tools.test.ts`、完整 `npm test`、`npm run build`、Worker TypeScript 檢查及 `git diff --check`。

## 範圍界線

- 不在此修正新增筆記＋錨定對話成組移動、對話移動、UI 移轉或多選能力。
- 不放寬 `prepareAgentTransfer` 的來源／目標權限、版本、衝突、錨定、反向連結或 Wiki 連結檢查。
- 不把「如何／能否移動」等問題轉成操作指令。
- 不把此修正宣稱為端到端移轉完整驗收；完整 chat action-confirmation continuation 與部分失敗回復仍須另外規劃及測試。
- 不使用遠端 D1；不執行 migration。

## 執行結果

- 已修正：`transfer_notes` 明確意圖辨識接受「移動」；跨工作區移動在 capability consent 中分類為移轉；「如何／能否移動」不觸發該寫入意圖或額外授權。
- 已用 Vitest 重現修正前的直接命令判斷為 `false`，修正後相關意圖、consent 分類及 transfer preflight 測試通過。
- 驗證：`npm test` 通過（30 個測試檔、132 項）；`npm run build`、Worker TypeScript 檢查與 `git diff --check` 通過。
- 原始使用者回報未保存精確提示詞，因此只能確認修正了可重現的失敗類型，不能宣稱完整重現原始事故。Transfer action-confirmation 續行及部分失敗回復仍未做端到端驗收。
