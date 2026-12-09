# Android 聊天介面程式實作計畫

## 目標與邊界

實作訊息正文／程式碼區塊的窄螢幕排版，以及 Android 聊天輸入行為與工具開關狀態確認。兩個工作包可分開提交；不修改四份 `plan/` 需求文件或階段索引。

## 工作包 10：訊息與程式碼排版

1. 在 `src/styles/views.css` 檢查 `.message-list`、`.msg`、`.msg-bubble` 的 flex/grid 縮放與寬度限制；必要時只在造成溢出的訊息容器鏈補上可縮小的寬度設定，普通訊息及長網址須在氣泡內換行。不要用頁面級 `overflow-x: hidden` 掩蓋內容或控制項裁切。
2. 在 `src/styles/base.css` 移除窄版 `.code-block pre` 的 `pre-wrap`／`overflow-wrap: anywhere` 行為，讓程式碼保留空白與長行，並限制程式碼區塊寬度、在 `<pre>` 內水平捲動。程式碼標頭與複製按鈕維持固定可見；不改變複製文字。
3. 保持 inline code 與普通文字的既有換行行為，避免全域 `.prose` 規則意外讓 fenced code 折行。

## 工作包 11：輸入提示與工具開關

1. 在 `src/views/workspace/ChatPanel.tsx` 將 Android 判斷（沿用專案現有 `/Android/i.test(navigator.userAgent)` 模式）與 940px `matchMedia` 狹窄版判斷合併為輸入模式：Android 不論手機、平板或視窗寬度皆以 Enter 換行、按送出按鈕傳送；其他窄版裝置維持現有手機行為；桌面仍是 Enter 傳送、Shift+Enter 換行。
2. 保留 `isComposing` 防護及 Shift+Enter 行為，避免輸入法組字期間誤送。提示文字須對應實際模式，Android 顯示 Enter 換行／按箭頭送出，不可只因 Android 視窗寬而顯示桌面提示。
3. 工具開關保留現有「筆記／網路」文字、功能圖示與配色狀態；不加勾號、禁止符號或圖示覆蓋。保留按鈕文字作可存取名稱及 `aria-pressed` 狀態，圖示維持 `aria-hidden`；不以 `title` 作為名稱或狀態的唯一來源。僅在無障礙驗證發現實際缺口時，才做最小必要修正。
4. 確認網路憑證缺失時控制項仍正確 disabled，既有對話與新對話兩種開關仍更新各自設定，並確認送出流程使用更新後狀態；不得只調整外觀。

## 驗證

- 執行 `npm test` 與 `npm run build`。
- 實機或瀏覽器裝置模擬測試 Android 窄螢幕和寬視窗：普通長網址換行、長程式碼行只在程式碼區塊內捲動、標頭複製按鈕可見且複製結果保留原始程式碼。
- 測試 Android Enter／Shift+Enter／IME 組字／送出按鈕；並確認桌面快捷鍵和非 Android 窄版行為沒有改變。
- 用 TalkBack 或瀏覽器無障礙樹確認筆記／網路控制項的名稱、pressed 狀態及 disabled 狀態；確認顏色沿用現有設計，且設定切換實際影響後續對話／工具流程。
- 測試不同窄螢幕寬度、直橫向及放大字體；確認對話頁沒有水平溢出，桌面程式碼排版與訊息操作不退化。

## 不在範圍

- 將工具開關改為純圖示或新增勾號／禁止狀態圖案。
- 重設非 Android 裝置既有手機鍵盤策略、改動 Agent 工具後端或對話資料模型。
- 修改規格文件、部署或操作遠端資料庫。
