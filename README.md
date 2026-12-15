# Impeller AI

私人、多裝置同步的 Markdown 工作區與 AI 對話 PWA。名字取自葉輪：筆記與 AI 在同一個迴路裡持續推進——寫下、檢索、生成、檢視差異、再寫回。前端由 Vite、React、TypeScript 建置；Cloudflare Worker 提供 API 與靜態資產，D1 保存工作區、筆記和對話，Workers AI／Vectorize 提供可選的筆記檢索。

## 功能

- Cloudflare Access Email OTP 單一使用者保護，Worker 會自行驗證 Access JWT；所有資料查詢均以已驗證 owner 限制。
- 工作區、Markdown 頁面、版本衝突保護、原始碼／預覽、關鍵字搜尋、`[[wiki links]]` 與反向連結。
- Logseq Markdown ZIP 預覽與匯入、保留目錄結構的 ZIP 匯出、聊天 JSON 匯出。匯入只寫入 Markdown；其他附件會略過並提示。
- 可在 AI 設定頁管理 OpenRouter／Tavily Key、搜尋完整 OpenRouter 模型目錄，並設定新對話預設與全域聊天生成偏好。
- OpenRouter 串流聊天、逐對話筆記檢索／Tavily 開關與引用來源；使用者 Key 以 AES-GCM 加密後保存於 D1。
- AI 筆記修改以差異預覽和明確確認後套用，並使用版本 compare-and-swap。
- 可安裝 PWA；完整筆記清單會在瀏覽器 IndexedDB 暫存最多 5 分鐘，僅供已登入工作階段唯讀顯示，不支援離線登入或編輯；離線時需重新連線才能同步與儲存。

## 使用者操作指南

工作區、筆記編輯、AI 對話、標籤、搜尋、匯入匯出與手機版操作請參閱[使用者操作指南](USER_GUIDE.md)。

## 本機開發

需求：Node.js 22.12+、npm、Cloudflare Wrangler。複製 `.dev.vars.example` 為 `.dev.vars`，設定允許信箱、本機測試身份和專屬加密主金鑰，再執行：

```sh
npm install
npm run db:migrate:local
```

在一個終端執行 `npm run dev:worker`，另一個終端執行 `npm run dev`。Vite 會將 `/api` 代理到本機 Worker；Worker 使用 `.dev.vars` 中明確設定的 localhost 開發身份。

本機 Worker 只在 `APP_ENV=development`、請求 host 為 localhost，且 `DEV_AUTH_EMAIL` 與 `ACCESS_ALLOWED_EMAIL` 完全相同時使用開發身份。這不會放寬正式環境的 Access JWT 驗證。OpenRouter/Tavily/Workers AI/Vectorize 未設定前，相應功能無法使用。

先產生 32-byte Base64 加密主金鑰，將輸出加入 `.dev.vars` 的 `USER_SETTINGS_ENCRYPTION_KEY` 欄位：

```sh
openssl rand -base64 32
```

啟動本機 Worker 後，從網站的「AI 設定」頁輸入並測試 OpenRouter Key（必要）及 Tavily Key（選填）。Worker 不再讀取 `OPENROUTER_API_KEY`、`TAVILY_API_KEY` 或 `MODEL_ALLOWLIST`；若本機 D1 已存在舊版使用者資料，先執行下方 migrations，再重新輸入供應商 Key。

驗證：

```sh
npm test
npm run build
```

## Cloudflare 部署設定

建議先使用獨立的 `staging` Wrangler environment。它使用不同 Worker、D1 與 Vectorize index，不會碰預設環境的資料。測試可直接使用 Cloudflare 提供的免費 `workers.dev` 子網域，不必先購買自有網域；`workers.dev` 適合個人／測試用途，分享網址前要先用 Cloudflare Access 保護。

1. 執行 `npx wrangler login`。在 Cloudflare Workers & Pages 的 Domains 設定註冊一個 `workers.dev` 帳戶子網域；首次部署時 Wrangler 會提示此步驟尚未完成。再建立測試資源：

```sh
npx wrangler d1 create workspace-notes-staging
npx wrangler vectorize create workspace-note-embeddings-staging --dimensions=1024 --metric=cosine
```

2. 把 D1 回傳 ID 填入 `wrangler.toml` 的 `[env.staging.d1_databases]`。
3. 先執行 `npm run db:migrate:staging` 和 `npm run deploy:staging` 建立 Worker。此時 Access 範例值會讓 API 一律拒絕請求，先不要分享網址。
4. 到 **Zero Trust → Access controls → Applications → Add an application → Self-hosted**，建立 hostname-based Access application，hostname 填入 `workspace-notes-chat-staging.<你的帳戶子網域>.workers.dev`。建立只允許指定 Email 的 Allow policy，並選 Email OTP。這個 hostname-based policy 會優先於 Worker-level policy，並讓 Worker API 收到可驗證的 Access JWT；Static Assets 的內部 router 不會把 `ctx.access` 傳給應用 Worker。從 Zero Trust Settings 取得 team domain，從此應用程式 Additional settings 取得 AUD，填入 `[env.staging.vars]` 的 `ACCESS_TEAM_DOMAIN` 和 `ACCESS_AUD`，`ACCESS_ALLOWED_EMAIL` 必須與 policy 允許的信箱相同。為 staging 產生獨立且固定的 32-byte Base64 AES-GCM 主金鑰，安全保存於 Cloudflare secret manager：

```sh
npx wrangler secret put USER_SETTINGS_ENCRYPTION_KEY --env staging
```

5. 再執行 `npm run deploy:staging`，確認 Access 保護生效後，用 `https://workspace-notes-chat-staging.<你的帳戶子網域>.workers.dev` 登入，從網站 AI 設定頁重新輸入並測試 OpenRouter／Tavily Key。部署後舊 Worker provider secrets 不會作為 fallback，確認新設定完成後刪除舊的 `OPENROUTER_API_KEY`、`TAVILY_API_KEY` secrets。

預設環境仍使用另一組 `workspace-notes` D1 和 `workspace-note-embeddings` index；不要把 staging 的 ID 或加密主金鑰填到預設環境。正式環境需獨立產生另一組穩定金鑰，並以 `npx wrangler secret put USER_SETTINGS_ENCRYPTION_KEY` 設定。加密主金鑰必須在 Cloudflare 環境之外安全備份；遺失或變更會使既有供應商 Key 無法解密，使用者需重新輸入。確認當期 Workers、D1、Workers AI、Vectorize 與供應商額度／價格，費用依帳戶配額及用量而異，不保證零成本。

正式部署前必須替換所有 `REPLACE_WITH_*` 範例值。部署 smoke test 應確認未帶 Access JWT 的 API 回 401、允許信箱可用，以及拒絕信箱無法讀取 API；Access 頁面保護不能取代 Worker JWT 驗證。
