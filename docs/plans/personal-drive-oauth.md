# Impeller AI 個人雲端 OAuth 註冊教學

以下由開發者一次性設定。一般使用者不必建立雲端專案。尚未使用真實帳號驗證，先用獨立測試帳號和合成資料。不要在對話提供密碼、權杖、簽章檔或用戶端密鑰。

## 成本與資料

App 直接存取個人雲端，不使用會員資料庫、Worker 或中繼站。儲存空間及網路由使用者負擔，未提供端對端加密。Google 保持 [Standard Tier](https://developers.google.com/workspace/drive/api/guides/limits)，不要開通 Scaled Tier 或付費擴額，額度耗盡可能被限流。Microsoft 只使用個人 OneDrive，不建立計費運算資源。租戶資格、驗證與配額仍須確認，不能保證永久免費。

## OneDrive

1. 登入 [Microsoft Entra 管理中心](https://entra.microsoft.com/)，確認目前目錄允許註冊應用。選 Entra ID → 應用程式註冊 → 新增註冊。沒有目錄或權限時先確認能否使用既有目錄，不必直接購買訂閱。
2. 名稱填 Impeller AI 測試版，帳戶類型選「僅限個人 Microsoft 帳戶」。程式使用 consumers 端點。註冊後複製「應用程式（用戶端）識別碼」，勿用物件 ID。Windows 和 Android 共用此註冊。參考[註冊說明](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app)。
3. 進入「驗證」→「新增平台」→「行動和桌面應用程式」。Windows 公開用戶端回呼使用 http://127.0.0.1/ ，執行時加臨時連接埠。若介面拒絕 HTTP IP，依[官方回呼規則](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url)改從「資訊清單」編輯公開用戶端的重新導向 URI 清單，保留其他 URI。遇 AADSTS50011 先核對完整路徑、平台類型和尾斜線。
4. 同一註冊再選「新增平台」→ Android，輸入正式套件名稱 com.impellerai.localfirst。使用實際發行簽章憑證的 SHA-1 原始位元組經 Base64 編碼的簽章雜湊。可用下列 PowerShell 範本取得，替換為本機路徑和別名，密碼只在本機輸入。

   ~~~powershell
   $pem = keytool -exportcert -rfc -keystore '<金鑰庫路徑>' -alias '<別名>'
   $body = ($pem | Where-Object { $_ -notmatch '^-----' }) -join ''
   $cert = [Convert]::FromBase64String($body)
   [Convert]::ToBase64String([Security.Cryptography.SHA1]::Create().ComputeHash($cert))
   ~~~

5. 儲存後複製入口網站產生的完整 msauth 回呼，保留百分比編碼。Debug 套件另有 .debug 後綴，本輪只配置正式套件回呼，Debug 編譯不代表登入成功。
6. 「API 權限」→「新增權限」→ Microsoft Graph → 委派權限。加入 Files.ReadWrite.AppFolder 和 offline_access，移除新測試註冊不需要的 User.Read 等權限。不建立 client secret，不使用應用程式權限。參考 [App Folder](https://learn.microsoft.com/en-us/graph/onedrive-sharepoint-appfolder) 和[授權碼流程](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)。確認測試帳號已啟用 OneDrive。

## Google Drive

1. 進入 [Google Cloud Console](https://console.cloud.google.com/)，建立專用測試專案並記下專案 ID。選「API 和服務」→「程式庫」，搜尋 Google Drive API 並啟用。
2. Google Auth Platform → Branding 填應用名稱、支援信箱及開發者聯絡信箱。Audience 選 External，維持 Testing，加入自己的測試帳號。測試階段刷新權杖可能較早失效。正式公開前另行完成品牌、隱私權說明、發布及適用審查。
3. Data Access → Add or remove scopes，只選 https://www.googleapis.com/auth/drive.appdata 。這是[隱藏應用程式資料夾](https://developers.google.com/workspace/drive/api/guides/appdata)，一般檔案清單看不到同步包。
4. Clients → Create client → Desktop app，命名 Impeller AI Windows，下載桌面 JSON，從 installed 欄位取得 client_id 和 client_secret。桌面應用屬公開用戶端，編入程式的值可被讀取，不得使用伺服器密鑰。參考[桌面授權](https://developers.google.com/identity/protocols/oauth2/native-app)。
5. Android 在同一 Google Cloud 專案建立 Android 用戶端，填正式套件名稱 com.impellerai.localfirst 和 keytool -list -v 顯示的簽章 SHA-1 冒號十六進位指紋。現有打包腳本使用本機 debug 金鑰簽署 release APK。更換簽章或使用 .debug 套件需另註冊對應組合。Android 使用 [AuthorizationClient](https://developers.google.com/android/reference/com/google/android/gms/auth/api/identity/AuthorizationClient)，無須下載或放置 Android JSON，也不讀取桌面密鑰。裝置須有可用的 Google Play 服務。

## 本機建置與隔離驗收

在本機 PowerShell 建置工作階段設定已註冊項目，替換範本，缺少的項目不要設定。Rust 在編譯時讀取，既有安裝檔不會自動更新。不要提交下載的 JSON 或本機環境變數檔。

~~~powershell
$env:IMPELLER_MS_CLIENT_ID = '<Microsoft 用戶端 ID>'
$env:IMPELLER_MS_ANDROID_REDIRECT = '<msauth://com.impellerai.localfirst/已編碼簽章>'
$env:IMPELLER_GOOGLE_DESKTOP_ID = '<桌面 client_id>'
$env:IMPELLER_GOOGLE_DESKTOP_SECRET = '<桌面 client_secret>'
~~~

1. 另行授權後依專案既有流程打包。從頭像 → 同步設定 → 同步連線新增站。首台保存資料集 ID，只有首台勾選建立。按「登入並儲存連線」，核對原生確認視窗，Android Google 請在系統選擇器選測試帳號並授權，每次開站請選同一帳號。其他平台於系統瀏覽器登入，五分鐘內返回。
2. Google 首台保存畫面顯示的配對碼。第二台用同帳號、同資料集 ID，保持建立選項關閉，填配對碼核對。未填時只能找回唯一既有標記。查無資料或重複時先停止，不要改勾建立。
3. 手動上傳合成筆記、聊天、附件，再從空白裝置單選下載，比對內容與歷史。分別測取消、錯帳號、錯碼、撤銷、斷線、雙寫、回應遺失及重啟。確認兩站完整再測主備切換。維護站建立基準與壓縮副本後，核對空白裝置還原及舊端追趕。
4. 移除連線會保留防回滾紀錄與雲端物件。另到 [Microsoft 授權管理](https://account.live.com/consent/Manage) 或 [Google 第三方連線](https://myaccount.google.com/connections) 撤銷授權，可能影響其他裝置。

Windows 打包優先使用完整的 ID 與 SECRET 環境變數。未設定時，從 IMPELLER_GOOGLE_DESKTOP_JSON 指定檔案或專案上兩層的 ImpellerAI-Secrets/google-desktop-pages.json 讀取。預設檔案不存在時維持停用，不自動改用舊專案。需要回復時可明確指定舊檔 google-desktop.json 後重新打包。只套用 Windows Tauri 打包。

## Windows 從 Impeller AI 轉至 Impeller Pages

使用預設 google-desktop-pages.json 的 Windows 打包會帶入 project_id。舊設定覆寫和 Android 不套用此桌面遷移分支。改變建置來源前須核對專案，勿任意替換 JSON。舊版與新版配對資料庫內同一端點的 marker 相符時，視為由舊目錄移入。只有能證明沿用舊配對的站點或已有新版配對的站點，才採用按專案分開的 drive-sites-<摘要>.sqlite 與本機同步端點。雲端檔案名稱沿用原協定，供 Android 辨識。舊站和新站不合併進度。

1. 先備份 Windows 最新資料到應用程式外，保留舊資料目錄、舊連線與舊雲端空間。若舊資料目錄已移除而無法核對，請勿刪除本機配對紀錄。
2. 在「同步設定」選「新增連線」，選 Google Drive，填不同的連線名稱和原資料集 ID。確認只有此 Windows 負責新站初始化，再勾選「僅首台裝置可勾選，找不到資料集時建立」，登入並儲存。若回報原標記、衝突或舊配對不可見，停止並保留完整錯誤訊息。
3. 確認授權的帳號及新站正確後，在「手動上傳」只勾選新站，核對原生確認內容。完成後才讓另一台空白裝置配對並下載。不要用已有資料的裝置首次下載，也不要先移除或切換主站。

僅以合成資料驗證。尚未驗證實際 Google 專案跨裝置配對與傳輸。