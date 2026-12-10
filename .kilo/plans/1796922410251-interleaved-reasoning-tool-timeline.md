# 思考與工具交錯時間線

## 目標與決策

- 新訊息在最終回答前依實際串流順序呈現思考片段與工具事件，例如「思考 → 工具 → 思考 → 工具」。最終回答與引用來源仍維持在時間線之後。
- 連續 reasoning deltas 合併成一個思考片段；每遇到工具事件就結束目前片段。傳輸 chunk 不視為獨立想法。
- 時間線即時更新並保存，重整或重開對話仍能檢視。思考片段預設收合，展開後才按需載入內容；工具狀態與摘要直接顯示。
- 舊訊息沒有思考片段與工具的共同時序，不推測、不回填，沿用現有工具、回答、思考分區。
- 不更動 Agent 工具、授權語義、引用資料、推理文字內容或 reasoning 的按需讀取保護邊界。

## 現況與差異

- `src/views/workspace/ChatPanel.tsx` 目前依序渲染工具清單、回答、單一收合思考區及引用；這是分區設計，不是排序錯誤。
- Worker 以 SSE 分別傳送 `reasoning`、`tool` 事件；前端將 reasoning 合併為一段文字，工具事件則用 ID 更新狀態並依 `order` 排序，兩者沒有共同順序。
- `messages.reasoning` 與 `messages.tool_events_json` 分開保存。歷史 API 只提供 `has_reasoning`，展開後才呼叫 reasoning endpoint 讀取正文。
- 工具授權續傳會保存 reasoning 與工具事件，但目前沒有它們之間的順序資料。歷史載入只重建待確認卡片，不讀取 continuation；待確認 continuation 尚無 `messages` 助手列，不能直接使用現有 reasoning endpoint。

## 實作步驟

1. **定義並持久化時間線格式**：新增 nullable 訊息時間線欄位及 migration，保存有序的 tagged entries。思考 entry 以範圍參照既有 reasoning 文字，工具 entry 以穩定 tool event ID 參照 `tool_events_json`；不要在一般訊息列表 API 重複暴露 reasoning 正文。確保範圍索引、reasoning 長度上限截斷與 UTF-16 字串索引一致；舊資料欄位為 null。
2. **串流中建構時間線**：Worker 收到連續 reasoning deltas 時累積為目前思考 entry；產生工具事件時先結束該段，再建立一次工具 entry。相同 ID 的執行中、完成、失敗、等待確認等更新只更新該時間線位置，不重複插入。時間線事件以 SSE 傳到前端，並與工具及 reasoning 狀態在同一批次畫面更新。
3. **保存、重播與續傳**：成功完成訊息時，將時間線與回答、reasoning、工具事件一併保存。將時間線加入 Agent continuation，批准後續跑時恢復原順序並接續新事件，避免重複條目或把已保存回答提前送出。更新初始請求重播及歷史訊息／版本讀取路徑，使新訊息刷新後順序一致、舊訊息仍走舊版顯示。
4. **恢復待確認時間線**：歷史載入建立待確認卡片時，依擁有者、對話、session key 及有效授權／確認狀態讀取對應 waiting continuation，附上時間線參照和工具事件；不得將 continuation 的 reasoning 正文放入一般歷史回應。思考片段展開時新增按需讀取路徑，必須驗證同一使用者、對話、session key、未逾期授權／操作確認及 waiting continuation，且只讀取該 continuation。批准續跑後將已載入暫存訊息與 continuation 時間線合併，不重複工具事件。
5. **呈現與一般按需讀取**：新增共用時間線 UI，位於最終回答前；依 entry 順序渲染思考區段與工具狀態。思考 entry 預設收合，首次展開時依訊息是否完成，分別使用既有 reasoning endpoint 或上述待確認 continuation endpoint 載入全文，再按已保存範圍切出對應片段；保留載入錯誤及重試。當訊息沒有時間線資料時，完整沿用目前分區 UI。
6. **處理中斷**：串流取消或錯誤時，保留已收到的時間線於本輪畫面並準確標示中斷，不偽稱成功；沿用目前不建立持久化半成品助手訊息的行為。重載後不恢復取消／錯誤時間線；有效等待授權／確認的 continuation 則依上一步恢復。

## 驗收與測試

- Worker 測試：reasoning/tool 交替順序、連續 reasoning 合併、同一工具 ID 狀態更新不重複、reasoning 截斷後範圍有效、完成時持久化、回應重播與續傳順序及去重；待確認 continuation 重載可取回順序 metadata，逾期／已拒絕／錯誤 session 不可讀取正文或工具細節。
- 前端純狀態/UI 測試：依時間線順序呈現；思考預設收合、展開按需載入並切出正確片段；工具更新不移動或複製 entry；無時間線舊訊息維持舊版；中斷後不誤報完成。
- API 測試：新時間線欄位可讀取且不直接包含 reasoning 正文；已完成回答 reasoning 仍經既有擁有權驗證 endpoint 按需讀取；待確認 continuation reasoning 僅能透過有效授權的專用讀取路徑取得；分頁、回答版本及待確認請求不會混用時間線。
- 本機手動驗收至少涵蓋多工具交替、無工具回答、工具失敗、等待確認後重載／展開思考／批准續傳、刷新後重開新訊息、取消後重載不出現半成品，以及舊訊息顯示。
- 執行 `npm test`、`npm run build` 與 `git diff --check`。migration 僅以本機 D1 驗證；不得對遠端 staging／正式 D1 執行 migration 或部署。

## 預期範圍與風險

- 預期修改 `worker/index.ts`、Worker SSE／對話 API 測試、`src/lib/types.ts`、`src/lib/useApp.ts`、`src/lib/chat-state.ts` 與測試、`src/views/workspace/ChatPanel.tsx`、必要的 `src/styles/views.css`，以及新增 migration。
- 時間線需與既有 reasoning 20,000 字元截斷同步裁切，否則保存範圍可能指向錯誤文字；必須以測試覆蓋截斷邊界。
- 串流分塊不是語意邊界；時間線只表示 reasoning 與工具事件的到達順序，不宣稱每個思考片段是模型明確劃分的完整步驟。
- 本次工作只讓新訊息可恢復精確順序；既有資料不具備重建依據，不執行推測性回填。等待確認的順序資料來自 waiting continuation；取消／錯誤仍只保留目前畫面，不寫入半成品助手訊息。
- 相關但獨立的控制列與手機提示調整另列於 `.kilo/plans/1796922918251-chat-controls-mobile-labels.md`，不併入本計畫實作範圍。
