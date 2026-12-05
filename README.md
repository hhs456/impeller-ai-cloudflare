# Workspace Notes

私人、多裝置同步的 Markdown 工作區與 AI 對話 PWA。前端由 Vite、React、TypeScript 建置；Cloudflare Worker 提供 API 與靜態資產，D1 保存工作區、筆記和對話，Workers AI／Vectorize 提供可選的筆記檢索。

## 功能

- Cloudflare Access Email OTP 單一使用者保護，Worker 會自行驗證 Access JWT；所有資料查詢均以已驗證 owner 限制。
- 工作區、Markdown 頁面、版本衝突保護、原始碼／預覽、關鍵字搜尋、`[[wiki links]]` 與反向連結。
- Logseq Markdown ZIP 預覽與匯入、保留目錄結構的 ZIP 匯出、聊天 JSON 匯出。匯入只寫入 Markdown；其他附件會略過並提示。
- OpenRouter 串流聊天、伺服器端模型允許清單、逐對話筆記檢索／Tavily 開關與引用來源。
- AI 筆記修改以差異預覽和明確確認後套用，並使用版本 compare-and-swap。
- 可安裝 PWA；筆記內容不快取，離線時需重新連線才能讀取或編輯。

## 本機開發

需求：Node.js 22.12+、npm、Cloudflare Wrangler。複製 `.dev.vars.example` 為 `.dev.vars`，設定允許信箱及本機測試值，再執行：

```sh
npm install
npm run db:migrate:local
```

在一個終端執行 `npm run dev:worker`，另一個終端執行 `npm run dev`。Vite 會將 `/api` 代理到本機 Worker；Worker 使用 `.dev.vars` 中明確設定的 localhost 開發身份。

本機 Worker 只在 `APP_ENV=development`、請求 host 為 localhost，且 `DEV_AUTH_EMAIL` 與 `ACCESS_ALLOWED_EMAIL` 完全相同時使用開發身份。這不會放寬正式環境的 Access JWT 驗證。OpenRouter/Tavily/Workers AI/Vectorize 未設定前，相應功能無法使用。

驗證：

```sh
npm test
npm run build
```

## Cloudflare 部署設定

1. 在 Cloudflare 建立 D1 database `workspace-notes`，執行 `wrangler d1 create workspace-notes`，把回傳 ID 取代 `wrangler.toml` 中供本機使用的範例 `database_id`。
2. 建立 Vectorize index `workspace-note-embeddings`，維度設為 1024、距離度量設為 cosine；Wrangler AI 與 Vectorize binding 名稱需與 `wrangler.toml` 一致。
3. 將 `wrangler.toml` 中 Access team domain、Access application audience、唯一允許 Email 和自選模型清單改為實際值。先設定已接入 Cloudflare DNS 的網域，再建立 Access Email OTP application 與該信箱的 allow policy。
4. 執行 `npm run db:migrate:remote`，以 `wrangler secret put OPENROUTER_API_KEY` 設定 OpenRouter key；要使用網路搜尋時再設定 `TAVILY_API_KEY`。不可將供應商 key 放在前端環境變數。
5. 確認當期 Workers、D1、Workers AI、Vectorize 與供應商額度／價格，再執行 `npm run deploy`。費用依帳戶配額與實際使用量而異，不保證零成本。

正式部署前必須替換所有 `REPLACE_WITH_*` 範例值。部署 smoke test 應確認未帶 Access JWT 的 API 回 401、允許信箱可用，以及拒絕信箱無法讀取 API；Access 頁面保護不能取代 Worker JWT 驗證。
