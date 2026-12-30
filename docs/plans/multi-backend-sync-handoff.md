# Impeller AI 多後端統一手動同步架構與實作交接

更新於 2026-12-30。完整目標見[多後端統一同步架構實作計畫](multi-backend-sync-plan.md)。M1 `e4a80e1`、M2 `5ff6cdb` 為本機提交。M3-1 已本機提交 `083be5a`。M3-2 Windows 已本機提交 `1be472c`。本輪未推送、部署或連線真實 R2。下方保留各階段當時紀錄。

## 最新範圍決定

後續同步後端只保留 Cloudflare R2 與 Google Drive。取消 Android SAF、OneDrive、GitHub 同步／鏡像及 M4 全部實驗性後端，不再排期。Windows 本機資料夾退出後續開發與驗收範圍，同步設定已隱藏新增入口及既有資料夾連線，保留原生功能、手動同步清單與封存。本機 SQLite、離線操作與備份還原維持不變。下方歷史交接中的暫緩及後續評估安排已由本節取代。

## 第二輪增量查驗、快照記憶體與分塊清理

- Google Drive 的裝置端 SQLite 索引依服務、帳號、資料集、根標記及第一個位置隔離。至少 4 包後以每組 32 個名稱查詢 ID 與完整框架 SHA-256，再讀鏈尾。舊索引損壞、缺摘要時完整重讀。清單不完整、同名重複、摘要改變時停止。依然核對連續性、父版本及必要附件。
- 合成 32 包、每包 16 KiB 內容、模擬每次延遲 2 ms。首次 head 35 次請求、接收本文 533136 bytes、115 ms。重開 4 次、6953 bytes、24 ms。增加一包 5 次、23606 bytes、26 ms。SQLite 索引檔由 28672 增至 32768 bytes。實際服務延遲、流量、尖峰記憶體與大資料集仍需實機測量。
- 快照串流寫入 gzip、限量解壓讀取，初次上傳沿用已驗證快照，交易內分段比對暫存。保留舊版編碼與 128 MiB 上限，仍會在記憶體持有快照及壓縮結果。隔離跨站測試新增刪除證據與離線編輯，另有 IV01 → IVP1 → IV01 向量轉站與匯入。
- 手動清理僅限新版在本機重新準備時記下的同站摘要，須已從本機發布新快照。預覽與確認後都驗證清單、快照和候選內容，僅可清理未引用分塊。重試會略過已刪除項目。R2 容量協調器獨立查驗原始起始清單，已整併或封存時拒絕刪除。Drive 僅移除專用標記下核對過的物件。沒有通用任意路徑刪除、背景清理或回溯掃描其他裝置紀錄。實機與真實資料刪除未測。
- R2 需部署本版專用 Worker，保留原有容量協調器與綁定。不得直接以範例設定覆蓋實際站點。

## 共用物件與效能第一輪（2026-12-30，未提交、未部署）

- 在 I1～I8 工作樹接續，保留未追蹤的 `src-tauri/src/sync_bundle/bootstrap.rs`。原生 Provider 新增分塊批次查缺、內容大小與 SHA-256 驗證、不可變讀寫及錯誤分類。快照附件也共用內容驗證。向量與一般附件保留各自的批次、格式及授權。操作入口、手動觸發與 AI 代辦限制不變。
- R2 從原本的 head 同時協商 objects=1，沿用 bootstrap=1 與舊路徑。新入口 GET /objects/check 每批最多 32 個 snapshot/摘要，Worker 每次最多並行 4 個 R2 HEAD。GET／PUT /objects/content 共用舊物件位置、容量及完整資料集權限。首次寫入相容 200／201，仍回讀內容。續傳略過批次預查。多站附件沿用容量檢查清單，最後仍回讀。
- Google Drive 索引只屬於當輪已配對的 Drive 實例，保存位置、框架摘要與附件映射。重讀時比對已驗證框架，提交、套用及 head 仍全掃。提交前重驗此次上傳涉及的附件。沿用 SQLite 連續性紀錄偵測截短或改寫。沒有能證明舊前綴未變的遠端訊號，因此不跨輪跳過全掃。單筆修改仍隨歷史長度增加成本。
- 隔離請求數：32 包 Google 模擬歷史，head、逐包 fetch 和 before_apply 從 1,190 次降至 102 次（34 次全掃降至 2 次）。R2 模擬 HTTP 的 32 個新分塊從舊入口 96 次降至 65 次，僅計裝置到 Worker 的分塊階段。批次查缺仍需 32 次 R2 HEAD。加速開關兩種情況下，既有單站空上傳 5 次、新增一組工作區與筆記 7 次。與 45946da 比對程式路徑，未另建舊版量測。
- Rust sync_ 篩選 92 項通過（單執行緒，初次並行曾出現 Busy），Worker 與原生指引 15 項、TypeScript 通過。隔離 R2 A → Google Drive → R2 B 逐站關閉前站後再轉送，比對筆記、歷史、訊息、用量、偏好與附件。未在同一轉站案例涵蓋向量、刪除證據及未傳變更。
- 待驗證：固定延遲下的冷熱快取、單筆長歷史、大型初始化與中斷續傳時間、位元組、尖峰記憶體、暫存空間、Worker 到 R2 完整讀寫計量、舊版混用及雙平台實機。沒有使用真實服務。下方保留原驗收目標。

## 通用物件介面與後端效能（原驗收目標）

從下節 I1～I8 的未提交工作樹接續。先讀 AGENTS.md、[同步計畫](multi-backend-sync-plan.md) 及本文件，核對 Git 狀態。保留所有既有修改，尤其未追蹤的 src-tauri/src/sync_bundle/bootstrap.rs。前輪隔離結果為 Rust 103 通過、1 略過，Vitest 15 通過及 TypeScript 通過，未量測真實服務速度。

### 優先順序與驗收

1. **先量測再改介面。** 用相同合成資料、模擬延遲及隔離 Provider 固定目前工作樹基準。另以 45946da 比較既有 R2 日常同步，避免把本輪額外成本當成原有表現。分開測空同步、單筆修改、大量初始化、取消後續傳、回應遺失及長歷史，區分冷、熱快取及 R2 加速開關。記錄各階段請求數、收送位元組、全鏈掃描次數、耗時、尖峰記憶體及暫存空間。分列裝置到 Worker 的往返與 Worker 對 R2 的讀寫。使用者感受到 Drive 查驗慢，尚未證明各步驟的耗時占比。
2. **Rust 共用契約。** 從 src-tauri/src/sync_provider.rs 的 Provider、Objects、Vectors 和 bootstrap_part 著手。統一內容摘要、大小、批次查詢、不可變物件讀寫、驗證及能力協商。保留各站專用批次實作、條件提交與回執。明確區分不存在、無權限、查詢不完整及傳輸失敗。維持版本 3 起始清單、IBS1 基準、舊同步包及 IV01／IVP1 向量相容。SQLite 正本、原生授權及手動觸發不變。
3. **R2 保留快速路徑。** 目前 worker/manual-sync.ts 與原生端使用 bootstrap=1、/bootstrap/object，尚未部署。將專用分塊入口泛化，保留舊能力判斷及既有物件可讀性。沿用 Worker 索引、批次核對、容量控管、整併、基準及選配加速。限制資料集、物件類別、大小及摘要，禁止任意儲存路徑，附件限定憑證不得讀取整站快照。空同步及少量增量不得增加網路往返或改成逐包掃描。新分塊目前可能逐塊 GET、PUT、GET，100 塊約 300 次是估算。優先合併 head 能力查詢、批次查缺及有限並行。只有可驗證的持久化內容證明才能取代回讀，否則保留回讀。
4. **Google Drive 降低重複查驗。** src-tauri/src/personal_drive/mod.rs 的 head、fetch、receipt、提交及套用前會呼叫 scan。先共用單輪已驗證索引及附件清單，再接持久化前綴與增量查驗。依服務、帳號、資料集、位置和根標記隔離。保留登入、向量批次、連續分批上傳、進度與請求計量。換根、截短、改寫、同名重複、分頁不完整或競爭時失效重驗，無法證明一致就停止。提交前重新核對父版本及必要附件。若無法可靠偵測舊前綴異動，保留完整查驗並記錄代價。長歷史空同步應減少重複全掃，單筆修改比較隨歷史長度增加的請求量。
5. **雙後端交叉驗收。** 分別測 R2 → Google Drive 與 Google Drive → R2，再以兩個獨立 R2 站測 R2 A → Google Drive → R2 B，確認原站失效仍可遷移。比對業務內容、歷史、刪除證據、附件、選用向量及未傳變更，游標只在同站比較。涵蓋損壞、取消、重開、舊裝置、首次建立競爭、提交回應遺失和授權失效。報告改前改後數字及未驗證項目，若入口或限制有變，同步更新 AI 指引及驗收。

本輪只交接。後續僅用合成資料、隔離目錄與模擬 HTTP，不使用正式資料、真實雲端、模型或付費服務。不安裝相依、不提交、不推送、不部署。R2 維持現有 Worker 路徑，不另排直連方案。

## Local First 初始化 I1～I8（2026-12-30，工作樹）

本輪基準為 v0.4.1 的 45946da。下方 v0.4.0 後的 Drive 修正已納入 44d7c24。「必須從完整原站重建」為舊流程。未提交、未部署。

### 使用與相容性

- 在頭像 → 同步設定新增連線，選取空白目的站並手動上傳。完整舊操作可沿用分批傳送。缺少原操作、從基準還原或已有快照世代時，原生端依本機資料判斷是否需要快照。新站確認顯示本機數量及附件容量。必要附件未驗證成功不得發布。向量仍依各站設定獨立傳輸，不呼叫模型。
- 取消、關閉及斷線後再次手動上傳。若要放棄尚未發布的工作，可在進階修復按「重新準備未完成的初始化」。核對回執後只解除本機暫存，保留遠端物件。已提交的工作應續傳補記。原始舊鏈修復在「核對舊站歷史」。
- 主站失效時，選本機已完成快照初始化的備援，按「原主站失效時接管」。原生端兩次確認，核對目標站、快照內容、有效附件和操作涵蓋範圍，不要求原站連線。接管後在此裝置暫停舊站同步。未傳回本機的變更仍需保留其他裝置備份並人工比對。
- R2 快照需要同時更新專用同步 Worker 才能使用。head 回傳 bootstrap=1，GET／PUT /bootstrap/object 只允許完整資料集權限，按摘要儲存並沿用容量控管。既有同步及完整舊鏈的傳輸仍相容。沒有部署。Windows 資料夾及 Google Drive 直接使用各自的物件及條件提交實作。未開放新後端。

### 實作與驗收邊界

- Rust sync_bundle/bootstrap.rs 從 SQLite 一致性讀取視圖匯出同步白名單，在隔離 SQLite 驗證。快照含修訂、已知刪除、操作 ID 及摘要、可同步設定與檔案引用，不複製憑證、裝置佇列或工作中的資料庫。舊資料已清除的歷史及從未取得的內容無法補造。
- Gzip 後每 2 MiB 一塊。local_meta 依資料集及目的地固定此次壓縮內容。續傳重新驗證分塊，確認後沿用 commit 與 receipt 發布版本 3 起始清單。舊讀取器無法解析此清單及 IBS1 加速基準。分站涵蓋記錄與進度在同一 SQLite 交易寫入，備援確認保留主站待傳操作。備份納入世代與刪除證據，不匯出暫存工作或連線授權。
- 現有裝置僅在操作摘要及內容完全相符時接回，忽略舊操作套用時重新產生的修訂列更新時間。有分歧、待傳編輯或世代不符時阻擋並保留本機，尚無自動三方合併或舊站解除隔離流程。舊程式混用仍需實際版本互通驗證。
- Rust 隔離案例涵蓋原站取回失敗、單站缺重播、從基準轉站、再次轉第三站、取消／失敗重試、重開、遺失回應、損壞分塊、刪除及離線編輯、主站接管、歷史聊天附件、Windows 暫存資料夾、模擬 HTTP 與 Google Drive。另有 Worker 分塊及原生引導測試。
- 剩餘限制包括快照整體在記憶體編解碼，未壓縮 JSON 和壓縮內容各限 128 MiB，加速基準仍限 32 MiB。重試會回讀已存在分塊，Drive 暫存附件可能重傳。未實作孤立分塊回收、跨機自動合併或估算完整傳輸量。需要大型資料壓測、真實服務成本量測、舊客戶端混用、Windows／Android 實機驗收。Android SAF、OneDrive、GitHub、M4 仍暫緩。

## v0.4.0 預發布後的 Google Drive 修正（未提交）

- Windows 回呼改為等候完整 HTTP 標頭，隔離測試涵蓋延遲及分段請求。OAuth 與 Drive 身分查詢分開回報錯誤，不回傳授權碼、原始回應或憑證。已收到使用者回報能進入同步階段，尚未完成雙向實測。
- Drive 進度顯示請求數、收送內容位元組與傳輸階段，計量從核對資料集開始，不含登入、TLS 與標頭。上傳附件時每站本輪讀一次清單，提交前重新核對版本鏈及暫存附件。一般資料每站手動確認一次後連續分批上傳，該站待傳操作歸零後才處理向量。原站歷史資料缺少重播內容時仍需重建，本機獨立初始化新站尚未實作。
- 連續上傳取代下方歷史紀錄中的一次一批。主站核對下載、備援核對進度後，各站以待傳操作 ID 限定本次範圍，逐包驗證回執與內容並提交本機進度。取消、衝突、無進展或未確認時停止該站，保留已確認批次，新增變更留待下次。不在背景自動同步。下載、衝突核准及重試仍須手動觸發。
- 隔離測試涵蓋 HTTP 模擬主站及備援各 2,100 項一次傳完、途中新增變更、Google Drive 模擬 540 項中斷續傳和遺失回應。41 項 Rust、8 項前端與 TypeScript 通過。實際傳輸時間、長時間登入到期及 Android 實機未驗證。
- Google 專用向量包位於 personal_drive/vector_pack.rs。按資料集與根標記隔離，使用 IVP1 封裝原 IV01 資料，每包至多 64 篇、4 MiB。Drive 檔案描述保存有序雜湊標籤，名稱綁定清單與內容摘要。分頁核對雲端清單時使用 sha256Checksum，缺少時下載核對。上傳後按 ID 讀回，下載每包只解包一次並交原有逐篇驗證與交易。向量包不改動一般資料游標。
- 新版可讀舊單篇向量，不移除舊檔。舊版看不到新包，混用可能重傳或另建索引。停止本站向量同步保留已完成操作，其他站可繼續。下次手動操作重新核對已發布批次，不提供包內位元組續傳。重試仍會讀本機候選及遠端清單，併發上傳可能產生重複包，尚未回收舊包。
- 隔離 Mock 測量 64 個合成物件，舊逐篇寫入 448 次請求，批次含查清單 8 次，單頁重查 3 次。另測遺失回應重試、舊檔相容、損毀、清單不全、向量匯入及單站停止。33 項 Rust、8 項前端、TypeScript 與 Android arm64 Rust 檢查通過。未驗證實際 Drive 分頁、配額、速度、跨裝置、Android UI 或真實向量費用。

## M3-3 第五輪（2026-12-30，Google Android 原生授權，未提交）

本段更新第四輪。使用者已完成 Google 用戶端註冊，授權加入 play-services-auth 22.0.0 及必要傳遞相依。Android 不讀取 JSON，Windows 打包的桌面設定另見[註冊教學](personal-drive-oauth.md)。

- GoogleDriveAuthorization.kt 透過 AuthorizationClient 要求 drive.appdata，選擇帳號並處理取消、失敗和 Activity 銷毀。原生確認後由 Rust 開站，每次向 Play 服務取得短期存取權杖，核對 permissionId 及站點摘要，不把權杖回傳給前端或寫入本機 keyring。選錯帳號停止，多站可能需逐站選帳號。移除連線不撤銷 Google 授權。
- 驗證通過 Kotlin Universal Debug、Release 編譯與 Release manifest 合併、Android ARM64 Rust cargo check、Windows 隔離 sync_drive_ 16 項、tsc -b 及 native-guide 6 項。設定頁和 AI 指引已更新，AI 只引導。未打包、登入、呼叫雲端、推送或部署。
- 尚待授權實機核對正式套件名稱及簽章、Play 服務選帳號與取消、到期重新授權、Windows 與 Android 同專案配對及主備還原。若操作期間權杖失效，停止後手動重試，不自動重播寫入。第四輪首建競爭、容量、整併與真實服務風險仍在。

## M3-3 第四輪（2026-12-30，未提交，尚未完成正式驗收）

本段更新第三輪進度。[OAuth 註冊與驗收教學](personal-drive-oauth.md)。未提供應用程式設定時登入選項停用。沒有會員系統、中繼站或新增相依。只由使用者手動操作，沒有真實服務存取。

- personal_drive/native.rs 接入公開用戶端 PKCE、Windows 系統瀏覽器與臨時 loopback、Android OneDrive 系統瀏覽器與 msauth 回呼。原生核對 state、期限、回呼及重登身分。登入後查驗站點才存入 keyring。手動開站刷新。Android Google 尚缺平台授權套件及短期存取權杖流程，禁止改套桌面授權。
- manual_sync/settings.rs 登錄 drive_options 與 connect_drive。沿用 sync_connections、sync_cloud、主備管理與單站進度。端點為服務名及帳號資料集摘要。應用資料目錄 drive-sites.sqlite 保存帳戶識別、Google 預留標記與防回滾摘要。移除後仍保留紀錄，憑證與主庫非同一交易，儲存失敗可能殘留憑證。未驗證重裝、備份還原後重新綁定。
- Google 首次建立先持久化預產 ID，重試沿用。其他裝置可輸入配對碼交叉核對唯一標記，仍需資料集 ID。查無標記時預設拒絕建立。兩台各自勾選首建仍有分叉風險，列表重複會停止。OneDrive 尚待確認 approot 身分、上傳 fail 競爭與預授權網址網域。
- Worker 將 Drive 交給共用 Provider、Objects、Vectors，停用 Worker 專屬 API。附件同操作可讀回，重試核對全部有效附件。Google 查 storageQuota，OneDrive 不擴權查容量，依服務回應判斷。基準供空白端還原，整併核對預覽再寫入並解壓驗證副本，不切換索引、不回收原件。5 MiB 物件、64 MiB 掃描限制、歷史重讀成本、重複衍生物件及附件刪除狀態仍需處理。
- SyncSettings、ManualSync 及 native-guide 已更新。AI 僅能引導，無憑證或同步代辦工具。實際開放依原生註冊值，模型未取得即時註冊狀態。
- 隔離驗證 Windows Rust 先跑 16 項，修正附件後 19 項通過，另測 loopback 解析通過，兩組有重疊。tsc -b、native-guide 6 項、Android ARM64 cargo check、Gradle 離線 compileUniversalDebugKotlin 通過。未跑實機登入、真實 keyring、服務、跨裝置競爭或完整 UI 主備流程。未打包。
- 下一步取得註冊與測試授權，另行確認 Google Android 依賴。用隔離帳號驗證登入、雙寫、回執、附件、恢復、主備及額度。SAF、M4 暫緩，GitHub 待 M3 完成後再評估。

## M3-3 第三輪（2026-12-30，正式登入與同步仍停用）

本段取代下方前兩輪的進度描述。personal_drive 已納入非測試 Rust 編譯，仍為私有原型，沒有 Tauri 命令或正式主備連線註冊。SyncSettings 在 Windows、Android 顯示停用選項，R2 欄位提醒不得填入個人雲端憑證。沿用 native-guide 的目前不可用說明，沒有 AI 代辦或自動同步。

- wire.rs 將共用 API 請求轉為 reqwest，HTTPS、禁止自動轉址、限時限量讀取。Bearer 限各自 API，OneDrive 預授權網址限候選網域且不帶 Bearer，真實下載與上傳主機仍需確認。oauth.rs 串接授權碼交換、手動操作前刷新、身分比對及 Session 開站。credentials.rs 沿用 keyring，依服務、應用、帳號與資料集隔離刷新權杖。只以替身驗證，未讀寫系統憑證。忘記本機憑證不等於撤銷授權。
- OneDrive 身分暫以 [approot](https://learn.microsoft.com/en-us/graph/onedrive-sharepoint-appfolder) 的 driveId 和資料夾 ID 組合，Google 暫取 [about.user](https://developers.google.com/workspace/drive/api/reference/rest/v3/about) 的 permissionId。最小 scope 下的可讀性、刪除重建後身分變化、跨平台註冊共用位置未實證。
- Google open_root 在查無標記時禁止無配對建立，須指定同一個預產 ID，兩端獨立取得首包位置後競爭同一標記並重讀勝方。已存在時可依帳號與資料集找回，拒絕錯誤 ID、重複及不完整搜尋。仍須實作首台預留與持久化、配對傳遞，兩端取得不同 ID 仍有分叉風險。未證明僅登入即可首次定位。
- derived.rs 共用向量物件、基準與 Gzip 整併副本，綁定根與內容摘要，重新讀回。空白裝置可用當前鏈摘要定位基準，其他裝置保留逐包追趕。測試分別檢查逐包操作數及基準資料列數、游標與既有 fixture 投影。向量只測合成位元組。整併僅預覽、比對、寫入及解壓驗證，未切換索引或回收，會增加用量。Google 衍生物件同名競爭仍可能阻塞，單檔 5 MiB 限制及全鏈掃描成本仍在。
- Windows cargo check --offline --lib、tsc -b、rustfmt 檢查通過。cargo test --offline --lib -- sync_drive_ sync_competing_writers sync_folder_shared_writer --test-threads=1 共 14 項通過。Android x86_64 API 37 唯讀模擬器 sync_drive_ 12 項通過，已關閉。native-guide.test.ts 6 項通過。HTTP 使用 Wire 替身，沒有實際 TLS、OS 登入、實機 UI 或雲端驗證。
- 下一步先完成 OneDrive 原生註冊設定、系統瀏覽器及回呼、正式站點與主備管理、操作確認、容量及重試。專案未找到用戶端註冊值。Google Android 需平台授權。真實競爭、刪除復原、實際服務成本與限制均須另行授權驗收。未改正式資料庫或 R2 格式。SAF、M4 暫緩，GitHub 待 M3 後評估。

## M3-3 第二輪（2026-12-30，雙平台隔離原型）

仍由 local_db.rs 的 cfg(test) 隔離，尚不可當主站、備援或實際登入。下方為第一輪歷史。沒有新增服務、相依、正式資料庫欄位或變更既有站點格式。成本、權限與配額未實測。

- pairing.rs 的 connect 以後端、模擬穩定帳號、已知資料集 ID 推導位置，區分尋找與允許建立。OneDrive 以固定標記路徑、隨機首包及 fail 上傳競爭，讀回勝方。兩個獨立客戶端在替身上僅建立一份。Google appDataFolder 依名稱查詢並回讀 ID 和標記，遇到多筆、分頁或 incompleteSearch 就停止。兩端同時初建確實可建立兩份，後續可見兩份時均拒絕，未解決短暫只見一份的分叉。舊 reserve / initialize 只供共用 Binding 契約測試。禁止以列表選第一筆。優先評估單一建立者傳遞預產 marker ID，或具唯一建立保證的服務原語。兩者均未解決不知道資料集 ID 時的列舉。
- continuity.rs 使用獨立 SQLite 交易，按站記錄標記、首包、深度與累積 SHA-256。重開後拒絕已見前綴遭截短、換根或改寫。提交確認前重掃，套用前重驗鏈及附件，發布前檢查暫存附件。尚未接入正式裝置資料目錄。無本機紀錄的新裝置、首次讀取前的刪除、先前未觀察到的尾包、回應遺失後立即刪除、讀寫間競爭仍無完整保證。全鏈與歷史附件重讀開銷高，缺少增量索引、物件回收、向量、整併與基準。
- oauth.rs 只建構請求與驗證合成回呼，含 PKCE S256、一次性 state、五分鐘期限、精確回呼比對、刷新請求與同帳號權杖輪替。Windows loopback 和 Microsoft Android msauth 使用測試參數。Google Android 未接，需另接平台授權。參考 [Google 原生授權](https://developers.google.com/identity/protocols/oauth2/native-app)、[Microsoft 授權碼流程](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)、[Drive 列表](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list)。
- 待接原生應用註冊、瀏覽器與回呼、實際帳號驗證、安全儲存、重登入及撤銷、限制來源與串流大小的 HTTP 傳輸、容量與重試、主備管理及雙平台設定 UI。未呼叫真實服務。各家實際條件提交與跨機驗收需另行授權。原生 native-guide.ts 已標示雙平台目前不可用，無新增代辦工具。SAF、M4 暫緩，GitHub 待 M3 後評估。
- Windows 在 src-tauri 執行 cargo test --offline --lib -- sync_drive_ sync_competing_writers sync_folder_shared_writer --test-threads=1，11 項通過。Android x86_64 離線編譯後在 API 37 唯讀模擬器執行 sync_drive_，9 項通過。含兩家首次競爭、重裝定位、重開 SQLite、刪尾與改寫、缺少暫存附件、OAuth 合成測試及第一輪回歸。Vitest src/lib/native-guide.test.ts 6 項通過。未驗證 App UI、實機、真實模型或兩台裝置實際互通。

## M3-3 Google Drive 與 OneDrive 共用原型（2026-12-30，僅隔離測試）

本輪只在 `local_db.rs` 的 `cfg(test)` 下接入 `src-tauri/src/personal_drive/`。沒有真實網路傳輸、帳號、OAuth 或使用者入口，不得宣稱可用或擔任主站。未修改 App schema、正式同步包、R2、Windows 資料夾、AI 工具及備份。下方 M3-2 記錄保留需求背景。

### 實作與假設

- `mod.rs` 沿用 Provider 的 head、fetch、commit、receipt。原始同步包外加版本、位置、下一檔案識別與附件參照，以 SHA-256 檢查意外損毀，未加密、無防竄改保證。每次在前一版本指定的位置嘗試建立新檔。衝突後須讀回，驗證資料集、父版本、摘要及內容，孤立物件不算回執。此格式只供實驗。
- `pairing.rs` 假設首台預先取得兩個識別，分別指向位置標記及第一包。標記綁定服務、帳號摘要、資料集和位置。其他裝置必須取得同一份 Binding。共用 Binding 的競爭初始化只建一份，已綁定標記消失或不符時拒絕。**兩台獨立 reserve 仍可產生兩條鏈**。尚無持久化、重裝找回或跨機配對，不可按名稱任選第一個同名檔。
- `api.rs` 產生請求交由測試替身處理。Google 使用 [appDataFolder 預產 ID](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/generateIds) 與 [指定 ID 建檔](https://developers.google.com/workspace/drive/api/guides/create-file)，假設第二次建立回 409。OneDrive 使用 [上傳工作階段](https://learn.microsoft.com/en-us/graph/api/driveitem-createuploadsession?view=graph-rest-1.0) 的 fail，假設同名競爭在完成時拒絕。工作階段及[下載重新導向](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content?view=graph-rest-1.0) 不附帶 API Bearer。真實路徑、權限、跨裝置預產 ID 可用性及衝突行為均未證實。
- `attachments.rs` 透過 Objects 上傳小附件、驗證摘要並回讀，提交後才可依鏈查找。無單獨補傳發布、清理、向量、整併或基準。原型單檔 5 MiB、標頭小於 64 KiB、掃描 64 MiB / 16,384 包，逐包重掃有平方級請求成本，不適合正式同步。

### 隔離結果及下一步

- Windows 在 src-tauri 執行 `cargo test --offline --lib -- sync_drive_ sync_competing_writers sync_folder_shared_writer --test-threads=1`，6 項通過。Android x86_64 離線編譯 Rust lib 測試，在唯讀 API 37 模擬器執行 `sync_drive_ --test-threads=1`，4 項通過。無 App UI、實機或真實服務驗證。
- `tests.rs` 使用記憶體替身，兩家均測同父競爭、遺失回應、重開查回執、錯帳號與損毀拒絕、授權錯誤及限流分類。合成 SQLite 經既有 transfer / download 還原到空白庫，核對筆記、歷史、訊息、用量、AI 偏好與附件選定欄位，另核對附件位元組與回傳無新增操作。沒有逐欄比對整庫。
- 優先解決跨裝置唯一定位與鏈遭刪除問題。位置標記存在但下一檔回 404 仍可能是刪除、權限或暫時不可見，尤其 OneDrive 同名檔可被重建，需持久化已知進度並驗證鏈延續性。模擬成功不能取代兩家獨立的真實條件提交驗收。實際雲端操作待明確授權。
- 後續需原生 OAuth、憑證與重登入、受限傳輸及重新導向、容量及重試、維護能力、雙平台設定與 AI 指引。維持手動觸發。M4、GitHub 和 Android SAF 仍暫緩。

## M3-2 本機資料夾（Windows 隔離驗收，Android 暫緩）

### 2026-12-30 需求澄清

首要需求是讓使用者能選擇 Cloudflare 以外的跨裝置同步服務。一般備份從 SQLite 快照匯出邏輯記錄，供時間點還原。Windows 資料夾站的 `Impeller.sync` 則是獨立 SQLite 同步封存，用於條件提交、回執與增量追趕。兩者不可互換。手機專用目錄不能直接讓另一台裝置共同提交，把封存放入鏡像目錄也無法協調不同副本的寫入。

**最新執行順序優先於下方舊紀錄與原計畫的排程**。保留 Windows 資料夾站，暫緩 Android SAF，不作為個人雲端的前置條件。本輪 SAF 草稿已撤回，沒有完成目錄授權、重啟、撤權或跨程序復原驗收。Android 仍停用資料夾站。M3 尚未完成，M4 暫緩，GitHub 待 M3 完成後再評估。

1. M3 下一步並行評估 Google Drive 與 OneDrive，共用驗收、同步引擎與設定流程，各自判定能否上線。目標是使用者登入個人帳號後可在 Windows 與 Android 間手動同步，不需自行部署 Worker。兩者均尚未整合。
2. 先以最小原型確認同一帳號與資料集在兩台空白裝置上能找到唯一提交點。驗證首次建立競爭、同父條件寫入、回應遺失查回執、中斷重試及重裝找回，避免投入完整介面後才發現無法安全提交。無法保證時不得開放雙向同步或主站。
3. 沿用共用 Provider、主備與手動操作流程，核對雙平台原生 OAuth、權杖更新與撤銷、分帳隔離、附件與歷史逐站還原、AI 操作指引。先做隔離測試，實際服務需另行授權。

### M3 個人雲端共用驗收起點

- `src-tauri/src/sync_provider.rs` 的 `check_competing_writers` 接兩個指向同一空白測試資料集的客戶端與遺失回應模擬。核對首次及同父提交唯一成功、雙方讀回相同內容、失敗方無回執、版本推進後仍能查回執及內容。隔離執行 `cargo test --offline --lib -- sync_competing_writers sync_folder_shared_writer --test-threads=1` 兩項通過。記憶體模擬站注入回應遺失，Windows 兩個客戶端共用已建立的暫存封存並丟棄成功回執。未涵蓋遠端首次定位競爭或實際網路中斷。
- Google [appDataFolder](https://developers.google.com/workspace/drive/api/guides/appdata) 用 drive.appdata，Microsoft [approot](https://learn.microsoft.com/en-us/graph/onedrive-sharepoint-appfolder) 用委派 Files.ReadWrite.AppFolder。各自處理 OAuth 註冊、帳號與位置識別、檔案定位和條件寫入。Google [files.update](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update) 未明列相同條件保證，Microsoft [driveItem 更新](https://learn.microsoft.com/en-us/graph/api/driveitem-update?view=graph-rest-1.0) 的 If-Match 與 412 不足以證明內容上傳也具相同行為。須分別驗證具體提交端點，不能用先讀再無條件覆寫代替原子提交。

### 使用與限制

- Windows 頭像 → 同步設定 → 同步連線 → 新增連線 → 後端選「本機資料夾」。填入已存在、可信任的本機 NTFS 專用資料夾完整路徑，建議為每站命名。儲存時核對原生提示，確認會建立或開啟 `Impeller.sync`，不會自動傳送本機資料。首台用本機資料集 ID，空白裝置使用同一 ID、同一實體封存手動下載。資料夾不需權杖，向量逐站選配，不支援 Worker 加速。R2 入口改在同一後端選單。
- 沿用頭像 → 手動上傳、手動下載、維護站、重建重播資料、主備切換、移除流程。資料夾站維護按鈕為「建立資料夾同步基準」「預覽資料夾同步包整併」。舊單站要先在完整原站重建缺少的重播資料。移除連線保留封存。路徑變更不可直接改站，遺失或替換時停止，先接回原磁碟。不要在操作中拔除磁碟。
- 封存未加密，請勿使用網路磁碟、雲端鏡像目錄或多份各自寫入的複本。僅支援同一份實體檔案及本機可靠鎖定。未自動辨識所有同步軟體。相同磁碟失效時副本也可能遺失。同一封存的複本帶相同位置 ID，禁止在同一裝置重複登錄。外部複製後分叉、惡意置換與磁碟損壞沒有完整防護。請另外備份。
- Android 目前停用本機資料夾，原生端也拒絕，保留 R2 及備份。**尚未實作 SAF**。不可把 content URI 當 Windows 路徑或讓兩台裝置各自複製到暫存檔再覆蓋。若日後恢復 SAF，再於隔離目錄驗證目錄選擇、持久讀寫授權、重啟及失效，再驗證同一封存的跨程序鎖、交易復原與首次建立不覆寫。不能保證者不得開放完整同步與擔任主站。不可將本階段記為雙平台完成。

### 實作與相容性

- `src-tauri/src/manual_sync/folder.rs` 為獨立交換封存，採 SQLite rollback journal 保存版本鏈、物件與基準。沒有複製使用中的 App SQLite、WAL、SHM。初始化先提交暫存檔，再以不覆蓋的硬連結發布，要求檔案系統支援。中斷可能留下未引用暫存檔。透過 IMMEDIATE 交易比對父版本、提交與整併，回執只查已提交版本鏈。每次重開並核對資料集和位置 ID。檢查剩餘磁碟空間，仍可能因日誌或並行用量失敗。整併核對索引及解壓內容才在同一交易回收原物件，空頁由 SQLite 重用，檔案不一定縮小。
- 共用 `manual_sync/worker.rs` 的 Provider、Objects、Vectors 協定轉接，file 分支在 HTTP 前返回。沿用 Rust Gzip、歷史差異、基準、衝突、未決確認及附件流程。沿用本機 sync_connections、sync_cloud、sync_bindings 與位置對照，provider 為 folder，endpoint 為正規 file URL 加位置 ID。R2 原有 HTTPS、keyring、容量政策及遠端格式不變。無 App schema 版本調整。
- `src/lib/native-guide.ts` 新增 sync.folder，兩平台分別說明。已核對共用 capabilities、agent-operations、原生工具及指令入口。資料夾設定僅引導，manual_sync 工具仍只能核准後開啟視窗，不能代為開始同步。不新增 AI 寫入工具。

### 驗證紀錄

- Windows 暫存目錄與隔離資料庫，模擬 Worker 只使用 loopback。新增 sync_folder_competition_recovery_and_integrity、sync_folder_content_restore、sync_folder_mixed_reopen_retry_switch。涵蓋中文路徑、首次競爭、同父競爭、後續推進後查回執、孤立物件、回滾、損毀與過時整併、向量物件、錯資料集與替換拒絕、兩站基準逐站還原筆記歷史、聊天、用量、附件和 Wiki 索引狀態、離線重開補傳、未選站零請求、主備互換、移除保留封存。
- src-tauri 下 `cargo test --offline --lib -- sync_ manual_sync backup::archive history_roundtrip lost_reply attachment_round_trip --skip sync_pack_measurement --test-threads=1`，75 通過、1 略過。最後調整位置去重與顯示後，另複驗資料夾、模擬 Worker 及設定重開 7 項通過。TypeScript 建置檢查及 native-guide.test.ts 5 項通過。
- 未驗證 Windows 原生互動、實體外接碟、跨機及跨程序斷電、滿碟、Android 編譯與實機、真實 R2、系統憑證、模型或付費服務。競爭使用同程序不同執行緒與獨立 SQLite 連線。未逐欄比對整庫或在資料夾站跑完整向量索引復原。未安裝依賴、打包或發布。

## M3-1 Cloudflare R2 多連線（2026-12-30）

### 正式入口與操作

- Windows、Android 共用頭像 → 同步設定 → Cloudflare R2 連線 → 新增連線。每站一個 HTTPS Worker 來源，使用同一資料集 ID、各站自己的裝置權杖。第二台須為空白，先填相同 ID 再手動下載。儲存、勾選和開啟視窗不連線。首站為主站，其後為備援。選既有站可改名、換權杖及調整本機向量與加速偏好，改位置須另建。初次填錯可移除未同步主站。帳號撤權需由 Worker 管理者撤銷權杖，移除連線只刪本機設定及憑證，保留遠端。
- 頭像 → 手動上傳。勾選立即保存，可全取消。原生端固定選定 ID，每站各自原生確認、一次一批。主站若有勾選會優先比對、處理差異；衝突或取消會暫停後續站。未選主站不查主站。備援只查自己的進度與回執，未知更新請改用手動下載單選來源。一般網路失敗繼續其他站。可按「只重試未完成站」，每站仍有待傳數時再次手動上傳。結果於批次結束彙整，已套用本機資料時再重新載入。重試清單僅供本次介面使用，重啟以 SQLite 進度、未決封包及勾選為準。
- 頭像 → 手動下載。每次預選主站，無主站時明選，改選不切換主站。沿用來源綁定、逐項差異及原生確認。舊站缺重播內容時，先到同步設定選已確認的完整原站 → 重建重播資料，再手動補傳。只讀原站已接受的前綴，需保留舊鏈，沿用 64 MiB、16,384 包及待確認限制。無法核對時停止，不能把空白新站視作已有完整備援。
- 完成同步及附件補齊後，在同步設定選目標 → 預覽切換主站，或選現主站 → 預覽停用主站。先確認連線，再核對各站自己的 head、未決傳輸、操作與摘要。確認後複查位置、有效附件內容及版本，通過才交易切換。移除備援受未決及重建依據保護，不自動提升其他站。已失聯主站若無法核對，仍禁止直接切換。
- 頭像 → 手動上傳 → 維護站（獨立操作）可指定基準、整併。舊站加速預設開，新站預設關。尚未部署 M2、M3-1 Worker，關閉加速需支援 localPacks 的版本。Worker CPU、容量、請求與流量可能計費。多站上傳會檢查並回讀有效附件，切換主站亦回讀，資料量大時成本較高。備援按自己的 usage 檢查容量，不改其上限。設定中的容量快取及變更意圖只給主站，切換清除。多站或有重播資料時保守延後遠端附件回收。向量是逐站選配快取，不自動產生 embedding。

### 程式、相容性與邊界

- `local_db/connections.sql`、`sync_settings.rs` 新增裝置端 sync_cloud、sync_cloud_locations。覆蓋舊單站及已設 M2 mapping flag 的升級。保留 connection_id、原 origin/dataset 的 keyring 查找、游標、manifest、上傳選擇及 schema 12 備份白名單。sync_settings 保留主站投影供既有狀態查詢。未更動 R2 同步包、索引、基準或附件格式。維持還原離線保護。
- `manual_sync.rs` 負責正式批次、原生提示及傳輸結果。`manual_sync/settings.rs` 管理憑證與角色。`sync_bundle/manager.rs` 共用核對、重建、移除及切換。`delivery.rs` 在有備援或已有重播資料時啟用跨站重播及去重，原先只設單站的空白裝置仍可安裝基準。多站空白裝置走完整舊鏈。既已在其他站提交的同筆分歧仍可能保守阻擋。
- 新 Worker 在通過權杖、資料集及權限檢查的 /head 回傳 locationId。預設取 CAPACITY 協調器識別及資料集前綴的摘要，可識別同部署別名。若跨部署需辨認同桶，請在首次綁定前一致設定既有 R2_ACCOUNT_ID 和新增選配 R2_BUCKET_NAME，使用帳號、桶名及前綴的摘要。這依賴部署者正確設定，無法直接從 R2 binding 證明實體桶或擁有人。舊 Worker 只能按來源與資料集辨認。首次手動連線才可比對別名，已綁定後識別改變或消失會拒絕。勿在既有綁定任意變更識別來源。共用帳號可能同時失效。
- 核對 worker/capabilities.ts、worker/agent-operations.ts、native-guide、native-tools、native-app-actions 及 Rust tool_dispatch。AI 經核准只能開啟視窗，無工具時仍有操作指南。選站、設定、維護、同步與切換均由使用者操作，不向模型提供權杖。沒有背景同步。

### 隔離驗收及後續

- src-tauri 執行 `cargo test --offline --lib -- sync_ manual_sync backup::archive history_roundtrip lost_reply attachment_round_trip --skip sync_pack_measurement --test-threads=1`，71 通過、1 略過（需 Windows 桌面與 WebView2）。另增雙站內容復原測試通過。最後針對 sync_cloud、manual_sync::worker、sync_batch_roles、sync_conflict_stops 複核 7 項通過。涵蓋舊未決升級、M2 重開、全取消、去重、競爭與回執、演練衝突、舊 Worker、加速切換及備份預檢。
- `manual_sync/cloud_tests.rs` 以兩個 loopback HTTP 模擬站和正式 Worker adapter、transfer_site，驗證不同合成權杖、別名與位置變更拒絕、提交回應遺失、未選主站零請求、重播補傳、容量設定隔離、切換、刪除重加、備援未知變更與兩站分別復原。另以合成磁碟資料庫比對筆記、歷史、聊天訊息、AI 用量、可攜設定及檔案指定欄位，逐位元組比對附件，檢查 Wiki 索引狀態和涵蓋數量。未逐欄比較整庫。
- `tsc -b --pretty false` 通過。Vitest storage-budget、vector-cache、native-guide、native-coverage、native-agent 共 44 通過，最後調整 AI 文案後再核對其中三組原生測試共 34 通過。Worker 記憶體測試與 Rust HTTP 測試分開，向量內容沿用模擬 Provider 及 Worker 測試。
- 未安裝相依、打包或使用正式資料、真實 R2、付費服務、模型或系統 keyring。原生對話框與 React 操作、真實 TLS、Windows 和 Android 實機、實際撤權、跨裝置、正式 Worker 費用與資源限制未驗證。下次取得授權後用隔離 Worker 和測試桶驗收，勿以正式資料試跑。後續依計畫接本機資料夾、Google Drive、OneDrive。

## M2 共用維護與隔離驗收（2026-12-29）

### 操作及相容性

- Windows、Android 共用頭像 → 同步設定 → 啟用雲端運算加速 → 儲存同步設定。既有設定缺欄位視為開啟，新連線預設關閉。設定只存在裝置的 sync_settings，以目前 Cloudflare 站的 origin、dataset 綁定。儲存與手動操作互斥，設定變更會清除原生整併預覽。切換不改連線 ID、游標、未決 manifest 或基準。正式入口仍只有原 Cloudflare 單站，新增真實多站是 M3。
- **尚未部署新版 Worker**。加速開啟沿用 /compact、/fetch。關閉會先檢查 /head 的 localPacks=1，舊站提示升級或自行開啟加速，不自動切換。Worker CPU 可能計費。本機模式也有伺服器驗證成本，可能增加耗電與流量。每次只在使用者手動操作後連線。
- 頭像 → 手動上傳 → 預覽雲端同步包整併 → 確認整併並回收舊物件。也可獨立建立雲端同步基準。兩模式均用 Rust 隔離重播已提交內容，沿用 32 MiB 限制與舊鏈。未上傳修改不在基準內，附件另取。保留 schema 12，匯出白名單不含裝置偏好、連線、憑證或向量快取。
- 開發版多站同步演練 → 各站管理連線，可勾選同步語意向量、建立模擬站基準或預覽模擬站整併。模擬站使用獨立記憶體資料與原生確認，沒有真實帳號。附件與向量實際內容由合成測試覆蓋，介面樣本以筆記為主。
- 核對 worker/capabilities.ts、worker/agent-operations.ts、native-tools、native-app-actions 和 Rust tool_dispatch。原生指引 sync.maintenance、sync.simulation 已更新。AI 只能引導維護、設定及選站，manual_sync 核准後僅開啟視窗。無代按、無背景同步、無模型呼叫。

### 程式碼與復原

- sync_bundle/history_pack.rs、manual_sync/packs.rs 和 worker/history-pack.ts 沿用 Gzip、原始雜湊及 offset。/pack-plan 只傳選中列與來源 ETag。Rust 最多 24 包合計 4 MiB，重算索引增量及節省量，確認時重新取包。/raw 回傳原物件或整併包與 x-pack-entry，Rust 核對游標、整包與切片摘要，限制解壓大小。
- /pack-submit 只接收候選 Gzip 與來源版本。Worker 依現有完整索引自行選列、驗證切片、節省量、容量及物件回讀，保留 baseline。條件寫入並讀回索引後才透過原容量佇列核對引用、回收原物件。競爭須重新預覽。若本機提交回應遺失，依 /pack-receipt 核對各游標的 pack，再讀回首包，回收狀態另標未知。中斷可能留下未引用候選或未回收原件，占用容量，不主動清桶。
- sync_provider.rs 提供 Objects、Vectors 契約及模擬儲存。manager.rs 依站核對身分、授權、版本，逐站建立基準、處理附件與向量。先確認有效附件可回讀才送出中繼資料，下載缺件可重試。模擬站保留舊物件，不自動清除。正式單站附件新增回讀，未決傳輸、附件或工作區尚待傳、多站或重播尚存時保守延後回收。容量不足時不提前刪檔，可能需另行處理容量。向量是選配快取，缺件不自動產生 embedding。

### 已驗證

- src-tauri 下 cargo test --offline --lib -- sync_ manual_sync backup::archive history_roundtrip lost_reply attachment_round_trip --skip sync_pack_measurement --test-threads=1，67 通過，1 略過（桌面 WebView2）。另跑 sync_pack_measurement 及新增的 sync_local_pack_lost_response_and_mode_switch，各 1 通過。涵蓋舊設定及未決封包切換、舊 Worker 明確拒絕、本機 HTTP 開→關→開、遺失回應核對、預覽重用拒絕、損毀與解壓上限、舊裝置追趕、兩站附件失敗補傳及逐站空白基準還原、兩站向量與中斷續傳。沿用 M1 資料列和備份檢查，未逐欄比對整庫。
- tsc -b --pretty false 通過。Vitest storage-budget、native-guide、native-coverage、native-agent 共 42 通過。補充基準保留及兩平台指引斷言後複核 storage-budget、native-guide 與 TypeScript 通過。隔離 Worker 接收 Rust 產生的固定樣本，涵蓋過時來源、壞包、候選已寫但發布中斷、重試、舊版讀取及基準指標。Rust HTTP 測試與 Worker 記憶體測試分開執行。
- Windows debug 單次合成量測，兩組測試同程序取樣尖峰工作集 21,868,544 bytes（含測試框架）。重複文字 3,300,000 → 9,659 bytes，編碼含建列及校驗約 220 ms，往返約 333 ms。已 Gzip 的合成資料 1,048,764 → 1,048,952 bytes，約 296 / 366 ms，重壓無益。實際附件獨立傳送，不重壓。按協定估算文字例預覽及確認兩次取回原包共 6,600,000 bytes，再傳候選 9,659 bytes，未計標頭、索引、回執及底層傳輸壓縮。相同整併包的不同切片可能重複下載。非實網流量或手機效能數據。

### 未驗證與後續

- 未安裝相依、未接觸正式資料、真實 R2、模型、付費服務、keyring，未打包、部署或實機操作。Windows WebView、Android、跨裝置、正式 Worker CPU 與記憶體限制、實際費用與網路流量仍需授權後使用隔離站驗收。M3 再接入多條真實連線，驗證分站憑證、容量及權限、刪除與保留策略。不可將演練當成真實備援。

## M1 收尾與驗收（2026-12-29）

依完整計畫第七節，M1 的交付範圍是同類模擬 Provider 與既有單站 R2 相容。以下為 M1 驗收紀錄，第一輪及 060dfac 對照表保留作歷史參考。

### 操作入口與複驗方式

Windows、Android 開發模式（React DEV 和 Rust debug_assertions）從頭像 → 同步設定 → 開發版多站同步演練進入。正式版不登錄模擬 IPC。演練使用獨立記憶體 SQLite、虛構帳號和記憶體 Remote，不取得應用程式的資料庫、keyring 或網路用戶端。關閉應用程式會清除演練；跨程序選取及待傳驗證另用磁碟上的臨時 SQLite 自動測試。

1. 初始 A、B 和一份合成筆記。展開 B 的管理連線，按「模擬下次查詢離線」。勾選兩站，按「手動上傳」並確認。核對 A 成功、B 失敗。按「只重試失敗站」，核對 A 結果保留、B 待傳歸零。只有使用者明確操作才傳輸，進度視窗可取消後續傳輸。
2. 用 B「模擬遠端新增」建立未知遠端變更。單傳 B 應提示改下載，明選 B 手動下載。再次開啟演練預選主站。手動上傳 A 補傳後可預覽切換至 B，核對資料集、未決傳輸、待傳及分歧，原生確認後才切換。
3. 管理連線可改名、撤銷與重新授權、停用主站或移除備援。移除後模擬站資料留在此程序，同位置重加須相同帳號，使用新連線身分，重讀版本鏈。同帳號不同位置顯示共同故障風險。
4. 至少兩站已授權、所有站均已確認相同操作、沒有待傳及未決上傳時，從完整站選「核對並回收重播資料」。原生端讀回指定來源版本鏈、核對回執及全體操作摘要後才在交易中釋放重播列。保留各站摘要、遠端包及本機資料。新增 C 前可從完整站「重建重播資料」，未重建先傳 C 會阻擋。禁止未勾選時自動讀主站。
5. `manual_sync/simulation.rs`、`SyncSimulation.tsx` 將演練接到原生管理器。進度含操作與連線 ID，整批完成才更新清單。重試集合由原生端依結果保存，仍要核對選取。演練沒有 AI 代辦工具。能力表及開發版指引已同步。正式手動視窗仍使用既有逐項衝突審閱和原生核准流程。

### 程式碼與驗收邊界

- `local_db/sync_settings.rs` 和 `connections.sql` 在原 schema 12 交易內一次性映射舊設定。沿用原站的 origin、dataset、裝置憑證查找鍵、游標和待確認 manifest。一般重開不清除其他映射。舊單站設定入口變更位置時只移除原主站映射。
- `sync_bundle/manager.rs` 以原生 Site 取得帳號、位置和可用性。可註冊、改名、撤銷、重新授權、移除備援和停用主站。移除保留遠端，重新註冊需重讀鏈。切換預覽逐站比對自己的 head 和 cursor，核對待確認傳輸、本機待傳及已處理操作摘要，確認後複驗。沒有主站時可明選下載，已送達候選站的本機操作於升主交易內結清。
- 原生批次先固定勾選清單，主站優先，每站一批。回傳各站 id、已下載數與結果，可手動指定失敗站重試。離線不自動切站，主站衝突暫停後續站，備援有未知進度需明選下載。取消在站間及送出前檢查。審閱證明包含資料集、來源及該站進度。已在其他站提交的分歧無法安全合併時拒絕套用。
- `sync_bundle/delivery.rs`、`recovery.rs` 依原始操作及摘要重播，分站重建封包。缺少舊資料時需明確指定已確認的來源執行 initialize，核對原游標之前的版本鏈及回執，成功才在交易內補入操作。不讀正式帳號，不修改 Worker、R2 格式或 schema 版本。基準裝置仍依賴原站保留舊包。單次回補限制為 64 MiB 輸入及 16,384 包，缺件、超限或待確認上傳會中止。
- `local_db/backup/archive*` 加入重播紀錄、摘要與待確認封包預檢。舊檔可沒有重播列。連線、帳號和勾選偏好不匯出。沿用還原後離線限制。筆記 ↑ 計入主站未收到的重播操作。
- Windows 和 Android 共用 `ManualSync.tsx` 清單、上傳複選和下載單選，審閱顯示站名及資料集。正式 IPC 只提供目前可執行的單站 Cloudflare，仍走原生確認及既有傳輸。多站管理器的 Site 由模擬 Provider 實作，開發版演練與正式資料完全分開。核對共用目錄、原生工具、審批與 app action。AI 只可引導或經核准開啟手動視窗。

### 已驗證

- 在 src-tauri 執行 `cargo test --offline --lib -- sync_ manual_sync backup::archive history_roundtrip lost_reply --test-threads=1`，61 通過、0 失敗、1 略過（Windows 桌面 WebView2），另有 93 項未選取。
- 合成資料涵蓋舊設定與待確認 manifest 一起遷移、失敗回滾、選取重啟、帳號不符與撤銷、刪除重加、拒絕及過時切換、無主站、未選主站零請求、離線備援先傳、取消、重啟補傳、備份預檢、主站衝突阻斷及選擇後由備援還原。兩執行緒測首次與同父提交競爭、遺失回應後版本推進仍查到回執。
- 僅有基準的合成裝置遇原站取包失敗先阻擋，重新核對後可送到新站。由空白庫下載比對工作區、筆記、歷史、聊天、用量、偏好及標籤資料列數。另有筆記正文、未讀、移動、歷史和刪除測試，未逐欄比較整份資料庫。
- `tsc -b --pretty false` 通過。Vitest 的 native-guide、native-agent、native-coverage 共 34 項通過，最後調整介面及指引後另複核 TypeScript 與 native-guide、native-coverage 共 6 項。包含 AI 可用、拒絕及介面不可用。已追蹤差異通過 `git diff --check`。

- 新增的兩項演練測試直接執行原生 Session，涵蓋只重試失敗站、遠端未知變更、單選下載、重新接回及拒絕錯帳號、落後站和取包失敗阻止回收、回收後 C 站補傳與空白還原。測試未操作 WebView 或原生確認對話框。

### 剩餘限制與接續

- 正式 `manual_sync.rs` 只接受一個 Cloudflare 目標。不將演練連線當成可保存真實資料的後端。後續實際 Provider 開放前仍須驗證真實身分、憑證隔離、操作能力、授權撤銷及實機操作。正式 AI 僅開啟手動視窗，沒有自動同步。
- 手動回收依賴完整舊鏈。已有多站同筆分歧且有已提交分支時採保守阻擋。舊鏈遺失或超過回補上限不猜測缺少的操作。沒有自動清除離線站依據。演練介面的模擬遠端新增只建立獨立筆記，同筆衝突另由原生測試驗證。
- 按原計畫接續 M2。模擬上傳遇附件會拒絕，避免只傳中繼資料即報成功。附件物件、向量分站、整併與加速協定仍在 M2。未實測 Windows 或 Android 介面、真實帳號與 keyring、跨裝置、真實模型、R2 或部署。本輪未安裝相依。

## M1 第一輪交接

### 已實作

- `local_db/connections.sql`、`migration.rs`、`sync_settings.rs` 在 schema 12 既有遷移交易內建立連線表及重播表。舊單站設定沿用 origin、dataset、lastSync、vectors、原生 keyring 查找鍵、分站游標及 pending manifest。相同位置保留 connection_id。selected 未設定視為勾選，明確取消會存入 SQLite。
- `ManualSync.tsx`、`manual_sync.rs`、`manual_sync/settings.rs` 與 `progress.rs` 接上連線清單、勾選記憶、原生目標重驗與進度、結果識別。正式入口仍限定一個 Cloudflare 主站。上傳未勾選不能開始，下載與維護獨立指定該站。未變更 Worker 或 R2 格式。
- `sync_bundle/delivery.rs`、`sync_bundle.rs`、`transfer.rs`、`download.rs` 在模擬多站資料集保留操作內容，依目的站重建封包及核對回執。備援上傳不自動下載。跨站相同操作在衝突和未讀處理前核對摘要，異內容拒絕。
- Windows、Android 共用 `Topbar`、`ManualSync`、`SyncReview`。更新 `src/lib/native-guide.ts`。核對共用目錄及原生 `native-tools.ts`、`native-app-actions.ts`、`native_ai/tool_dispatch.rs`，AI 核准後仍只開手動視窗，不觸發傳輸。

### 本輪驗證

- `tsc -b --pretty false` 通過。在 src-tauri 執行 `cargo test --offline --lib -- sync_ manual_sync backup::archive --test-threads=1`，51 通過、0 失敗、1 略過（Windows 桌面 WebView2）。已修正舊版測試資料缺 local_meta 時的遷移失敗。
- 合成資料涵蓋 A/B/C/D 勾選與重啟、重複或空選擇拒絕、A 成功後 B 提交失敗重啟補傳、A 下載轉傳 B 與去重、未讀不重標、空站 C 從完整重播紀錄追趕、備援未知變更需手動下載。另跑既有單站衝突、移動、回執、基準與備份預檢。多站測試直接在隔離資料庫登錄模擬站，未走正式 UI 或憑證。
- 自動審核額度不足，未執行原生 AI 前端 Vitest 與 git diff --check。未實測 Windows 或 Android 操作、真實帳號、模型、R2、跨裝置或部署。

第一輪待辦已由文件開頭的第二輪狀態及剩餘限制取代。

## 060dfac 實作前對照與最小改動

以下路徑以 `src-tauri/src/` 為原生端根目錄。兩平台共用 React 與 Rust 流程，平台特有的憑證、目錄授權、登入回呼及復原行為仍需各自驗證。

| 項目 | 原始碼狀態及依據 | 缺口與處理 |
|---|---|---|
| 設定、IPC、進度 | 部分實作。SyncSettings、ManualSync、SyncReview、src/lib/sync-settings.ts 使用單一 SyncConfig，manual_sync/settings.rs 與 local_db/sync_settings.rs 負責讀寫 | 遷移舊設定、憑證參照及 lastSync，將操作、審閱、取消、進度與結果綁定連線 |
| 站點限制 | 單站。manual_sync.rs 直接建立 Worker，local_db.rs 的 endpoint_allowed 排除其他站，傳輸前再檢查 | 改成原生核對指定連線、資料集、授權與能力，保留交易前複驗 |
| Provider | 部分實作。sync_provider.rs 已有 head、fetch、commit、receipt、window、before_apply 及 fake::Remote，manual_sync/worker.rs 覆寫後兩者 | 保留既有契約與舊端相容，補物件、維護與能力查詢 |
| 分站進度 | 已有。local_db/migration.rs 套用 sync_store.sql，schema 12 的 sync_progress、sync_pending、sync_processed 依 dataset_id、endpoint_id 隔離 | 保留 sync_store.rs 的 manifest_key 與舊 pending_upload 身分，補跨站去重 |
| 分站送達 | 缺少。sync_outbox.rs 寫共用佇列，sync_bundle/transfer.rs 確認後刪除操作，conflicts、metadata、deletions 也會清理 | 一併檢查選包、確認、衝突、歷史清理及附件回收，避免 A 成功使 B 漏傳 |
| 上下載與標記 | 部分實作。reconcile_before_upload 可先套用遠端資料，download.rs 寫 unread_note，SyncReview 提供差異與逐項決定 | 只允許勾選的主站在上傳前合併。依修訂去重，區分主站待傳與備援落後 |
| R2 提交 | 已有。worker/manual-sync.ts 經 storage-budget.ts 的 Durable Object 預留容量及條件寫入，receipt 查版本鏈 | 保留首次建立與 ETag 競爭保護。其他平台須有等效保證 |
| 附件、語意向量 | 部分實作。manual_sync/attachments.rs、vectors.rs 直接使用 Worker | 分站核對物件、缺件、刪除及向量偏好，不把單站結果當全站成功 |
| 備份還原 | 已有單站路徑。local_db/backup/archive.rs 限 schema 12，匯出 outbox、進度、pending、processed 及部分 local_meta | 遷移時同步調整匯出、preflight、restore 與待確認裝置身分。舊備份仍可讀，排除密鑰及裝置偏好 |
| 新平台與加速開關 | 尚未確認有可直接沿用的完整連接器。現有 /fetch 遇整併包會由 Worker 解壓 | 先補 Rust 能力及相容協定，再開放切換 |

## 已確認的操作規則

SQLite 維持本機正本，離線基本操作不依賴雲端。所有連線共用一套 Rust 增量同步引擎與資料格式。主備代表操作角色，備援也要能補傳與手動下載。不另建只供備援的快照引擎。獨立時間點備份及 GitHub Markdown 鏡像另案評估。

### 連線與主備

- 每份本機資料集有一個主站及任意數量備援，不限制同種類連線數。未設定或停用主要同步時允許無主站。第一個具完整同步能力的連線預設為主站，其後新增預設為備援。
- 以穩定 connection_id 管理自訂名稱、類型、帳號和實際位置、資料集、角色、能力、憑證參照、向量偏好、上傳選擇、加速設定、時間、錯誤及重試。遊標、回執、基準與整併按站隔離。原生安全儲存憑證，前端只取可顯示資訊。
- 改名、同帳號重新授權、暫時離線保留身分。換帳號、換位置、換資料集或刪除重加視為新連線，接回已有內容須先核對資料集與鏈。依可取得的遠端識別或實體路徑阻止重複指向同一位置。相同帳號或磁碟須提醒共同故障風險。
- 變更主站先預覽未完成傳輸、待傳操作、資料集及共同修訂與分歧，未核清前不得切換。不同站游標不可比較大小。移除主站需指定合格替代站或停用主要同步。移除設定預設保留遠端資料，不自動故障切換。

### 上傳複選，下載單選

- 上傳首次勾選所有設定完成的連線。未設定者不列入全選。依連線即時記住選取、取消及從未出現三種情形，關閉對話框或重啟仍保留全部取消。新站預設勾選，不重設其他站。空選擇禁止開始。勾選、登入、開啟視窗均不觸發同步。
- 原生端固定本次選擇，逐站執行。若勾選主站，先沿用主站上傳前比對與審閱。未解衝突暫停後續傳送，已套用下載但上傳失敗須明示。未選主站不得連線。備援只核對遠端進度與回執，發現未知變更就跳過並提示單選下載，不反向修改本機。一般離線或個別失敗不阻塞其他可執行站。
- 顯示每站進度、成功、略過、待核對或失敗，支援只重試失敗站。重試仍須手動觸發。取消後保留已提交結果，回應遺失先核對回執。批次結束再重新載入，避免中途遺失結果。
- 下載每次開啟預選主站，允許當次改選一個備援，不記住上次改選、不變更角色。無主站時需明選。顯示來源、資料集、差異與刪除衝突，沿用逐項選擇、最後確認、原生驗證及交易。拒絕跨資料集混入或無法判定的分歧。來源與本機狀態變更使舊審閱失效。
- 筆記待上傳標記以主站為準，備援落後另顯示。下載同一修訂不得重複標未讀。基準與整併為獨立、單站、明確觸發的維護操作。

## 共用引擎與相容性

### M1 資料流與介面

- React 負責操作與顯示。設定 IPC 從單一 SyncConfig 擴充為連線清單、主要 ID、可用能力與偏好。上傳傳入連線 ID 清單，下載及維護只接受單一 ID。進度和結果帶 operationId 與連線 ID。原生端解析實際位置，複驗角色、授權、選擇及審閱證明，不接受 WebView 自行核准。
- 在交易內建立舊 endpoint 與新連線的穩定映射，沿用舊游標、憑證、回執及未決 manifest。保留舊 R2 線上格式。遷移可重入，失敗回滾，不將已確認資料全量重送。若升 schema，連同備份版本判斷、檢查點與還原驗證一起改。
- 分離本機未合併修改與各站送達紀錄，避免 B 落後讓 A 誤判衝突。保留不可變操作、修訂、群組及必要歷史，依站選包及確認。從 A 下載的操作保留原始識別與內容摘要，交易內記錄來源已知及其他站可補傳。相同操作同內容略過套用，同 ID 不同內容拒絕。不得直接複用另一站的父游標或整包。
- 新站不能只讀剩餘 outbox。對空站用一致性資料切點建立可重播的初始化資料及必要附件，再接續新增變更。既有遠端先核對鏈與分歧。長期落後站在可安全重新建立前保留補傳依據，能以基準接續後才釋放舊操作。不得無限阻塞本機歷史清理或擅自清空遠端。
- 原生 Provider 共用錯誤分類、取消與回執復原，平台內部處理 OAuth、裝置 token、HTTP 狀態碼、雜湊標頭和配額。附件依站確認完整後才標成功，回收前核對保留版本與待傳引用。向量依站選用，缺快取不自動呼叫付費模型。

### 壓縮、歷史及復原範圍

| 資料 | 目前路徑 | 保留與擴充 |
|---|---|---|
| 筆記歷史 | local_db/history.rs 的 encode、read、maintain 儲存完整正文或較小的反向差異，重建核對校驗值 | 保留釘選、重要、月度、待傳版本、預覽清理及差異還原 |
| 增量包 | sync_bundle.rs 序列化 JSON，部分 noteHistory 使用 reverse，decode_history 重建 | 保留舊格式與雜湊，不能假設整包已有 Gzip |
| 整併包 | worker/history-pack.ts 將最多 24 包、合計最多 4 MiB 整併為 Gzip，以 pack、offset、size 還原 | 保留預覽、節省空間判斷、確認、解壓上限及校驗。條件更新索引成功後才回收無引用原物件，記錄未回收量與暫存容量 |
| 雲端同步基準 | download::build_checkpoint 在隔離資料庫重播已提交遠端操作，以 limit 30 整理投影歷史，編碼 JSON，Worker 發布 | 保留 32 MiB 限制及舊裝置追趕路徑。空白裝置才安裝基準，附件另取。未上傳修改不在基準內，保留舊包可能增加用量 |
| 附件及向量 | 獨立檔案物件及二進位向量快取 | 分別驗證缺件、損毀與可選向量，未確認有通用壓縮 |
| 匯出快照 | write_archive 從私有快照輸出逐行 JSON，含 Base64 檔案、歷史及同步狀態，單行 64 MiB、總計 512 MiB | 測舊檔及新檔復原，逐項列出可攜設定、附件、歷史及不含的快取。不得直接同步使用中的 SQLite、WAL、SHM |

同步副本可能一起傳播誤刪。同步基準不保證可回到任意時間點。獨立版本快照、保留週期及共用附件回收另案設計，不阻塞 M1。

### M2 Cloudflare 選配加速

- Rust 提供完整標準路徑。每裝置每條 Cloudflare 連線獨立設定「啟用雲端運算加速」，不跨裝置同步。既有站升級保留開啟，新站預設關閉。說明 Worker CPU、裝置耗電與傳輸量的取捨，不保證免費。
- 開啟沿用 Worker 的 /compact 與 /fetch 解壓。關閉須新增能力協商、取得原始整併包及索引片段、Rust 有界解壓和產生整併包、提交候選包及條件更新索引。伺服器保留授權、容量、必要內容驗證、原子提交、回執與安全回收。不得信任客戶端提供的索引及刪除清單。兩種模式的基準內容都由 Rust 建立。
- 模式僅改運算位置，共用格式與鏈。切換不重設進度、不重傳、不重建基準。執行中沿用當次設定，下次生效。切換使未確認整併預覽失效。不同 Gzip 編碼允許位元組不同，核對各自物件雜湊及還原內容。舊 Worker 無新能力時明示更新要求，不暗中啟用加速。
- Worker 超時提示改用本機；索引競爭重新預覽。上傳後中斷先確認有效索引與回執，保留被引用資料。新舊裝置須互讀。不得因修改客戶端就假定 Worker 已部署。


## 里程碑及驗收順序

| 階段 | 交付與通過條件 |
|---|---|
| M1 共用核心 | 兩個同類模擬站、設定遷移、主備與複選、分站確認、補傳、初始化、跨站去重及衝突。沿用現有單站 R2，不改遠端格式。先驗收此階段 |
| M2 共用維護 | Rust 整併及解壓、分站基準、附件與向量、R2 選配加速及協定相容。部署另行授權 |
| M3 實際平台 | 原訂依序驗收 R2、本機資料夾、Google Drive、OneDrive，最新排程見頁首。Windows 使用本機檔案系統，Android 驗證 SAF 授權持久性與目錄失效。兩種 Drive 驗證雙平台 OAuth 回呼、更新、撤銷、帳號隔離及重裝找回。每站通過相同契約才開放完整同步與擔任主站 |
| M4 實驗平台 | AWS S3 與相容服務、Oracle Object Storage、WebDAV／NAS、Supabase 以模擬和契約測試提供實驗性支援，標示限制。未證明安全提交者禁用完整雙向同步，不以備份成功代替驗收 |
| 後續獨立評估 | GitHub 優先研究私人儲存庫單向 Markdown 鏡像，Git 歷史會保留已刪物件，完整同步暫不承諾。端對端加密與獨立時間點復原另案 |

實機範圍僅本機資料夾、Google Drive、OneDrive 及現有 R2，仍須授權及隔離測試位置。其餘無帳號或無可用額度，特別是 Supabase 不消耗現有額度。不得將其他平台列為已實測，亦不以取得這些帳號作為前期交付條件。

### 必測案例

1. A、B 首次全選 → 取消 B → 重開只選 A → 新增 C 選 A、C → 取消 C 重開只選 A → 全取消重開仍空 → 新增 D 只選 D。取消對話框仍記憶。下載改選 B 後下次仍預選主站。
2. 同類不同帳號、同帳號不同位置、重複指向、改名、換帳號、撤銷、刪除重加及主站切換。測未選主站零請求、無主站、離線不自動切換、備援有新資料不自動套用。
3. A 成功、B 離線或未勾選，重啟後只補 B。A 下載後轉傳 B 再回 A 不重複套用、標未讀或循環。已清歷史後新增 C 仍可取得完整現況。測同筆分歧、刪除、聊天群組、跨工作區移動、釘選及附件依賴。
4. 兩台裝置首次建立和同父版本提交均只能一方成功。提交成功但遺失回應，其他裝置推進後仍能核對鏈上回執。孤立物件不得視為已提交。驗證取消、重啟、損毀、錯資料集及過時審閱均不誤清佇列。
5. 開啟→關閉→再開啟、桌機與手機混用、舊 Worker、整併中斷與競爭、解壓超限、舊裝置從基準前追趕。量測合成文字及已壓縮附件的大小、耗時、尖峰記憶體和流量。
6. 以隔離空白資料庫逐站復原，核對筆記、歷史、Wiki、聊天、用量、可攜設定、附件與向量涵蓋範圍。測舊資料庫、舊備份及尚未收到回執的升級復原。憑證不可出現在匯出或日誌。

優先擴充既有 sync_settings_survive_reopen、lost_reply_and_later_edit、note_sync_markers_follow_revisions、history_roundtrip_cleanup_restore、sync_bundle/tests.rs 與備份 preflight 測試。實際執行範圍見本輪驗證。

### 每階段操作指引與交接

每次有使用者操作變更就同步更新指引，M4 再做全流程複核。遵守最新專案指引。同步核對 worker/capabilities.ts、worker/agent-operations.ts、原生工具與結果回傳，補齊 Windows、Android 操作指引。以「你能做什麼」「怎麼做」「幫我做」驗證成功、拒絕及不可用情境。AI 可引導使用者選站與手動同步，不代為觸發同步，不索取密鑰。只用合成或隔離資料，未授權不連真實服務。交接列出已驗證、未驗證與剩餘風險。

## 各平台實作前的技術查核表

先前討論的方向是保留本機 SQLite、筆記、聊天、Wiki、AI 用量與本機搜尋。雲端主要保存可交換的同步包、版本索引與相關物件，無須每個平台都建一套業務資料表或執行 AI。不要將正在使用的 SQLite、WAL、SHM 交給雲端硬碟直接同步。評估由共用同步引擎負責增量、衝突、驗證與格式，各連線的 Provider 負責認證、傳輸和版本提交。先確認哪些責任已分離。

| 前次討論 | 060dfac 可查線索與接手驗證 |
|---|---|
| head 查最新版本、fetch 取包 | 核對游標是否限於單一連線，下載時驗證內容、順序與資料集。不同站的游標不可直接比較新舊。 |
| commit 按預期版本提交 | 同一父版本的兩台裝置同時提交，只能有一方推進版本，另一方須能偵測衝突。也要測兩端同時首次建立索引。 |
| receipt 確認上傳結果 | 模擬寫入成功但回應遺失，待其他裝置推進版本後再查。僅存在檔案不能證明已加入版本鏈，重試不得重複套用。 |
| 先前只提四個操作 | src-tauri/src/sync_provider.rs 已另有 window 與 before_apply 預設實作。核對實際覆寫、歷史截斷、檢查點、套用前檢查及舊端相容性。 |
| 先前描述 Worker 直接寫 R2 | worker/manual-sync.ts 的一般 commit 已轉交 worker/storage-budget.ts，後者有 R2 條件寫入。追查容量預留、索引 ETag、封包合併讀取及失敗復原，辨別哪些由其他後端提供、哪些須自行補足。 |
| 新平台只需替換 Provider 的假設 | 追查 Worker 專屬 URL、裝置 token、HTTP 狀態碼、雜湊標頭、附件與向量 API、設定儲存和進度 UI。核對既有假後端能否重用。分開評估「新增平台」和「同一資料集同時管理多條同步進度」。 |

### 後端選項與適用條件

下表是候選方案。接手時先找專案內既有實作，再按所選服務的最新官方文件核對。不要把有上傳 API 等同於具備安全雙向同步。若無法保證條件提交與結果查詢，先評估僅提供獨立版本備份與還原，清楚區分可用功能。

| 候選 | 前次討論的接法 | 要驗證的關鍵 |
|---|---|---|
| Cloudflare Worker + R2 | 既有參照，保留單站相容性 | 新增第二組同類連線時，憑證、資料集與進度是否隔離 |
| [AWS S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)、S3 相容服務、Oracle Cloud Object Storage | 同步包存物件，索引以條件寫入更新 | 逐家核對簽章、最小權限、首次建立、條件覆寫和衝突回應。不能假定相容服務行為一致 |
| Supabase Storage + PostgreSQL | 物件存包，資料庫交易管理版本與收據 | 權限隔離、物件成功但交易失敗的復原、用戶端認證 |
| PostgreSQL、Oracle Database | 經受控 API 以交易提交 | 與 Oracle 雲端物件儲存分開評估，避免在 App 內放管理員憑證 |
| [Google Drive](https://developers.google.com/workspace/drive/api/guides/appdata) | OAuth 登入個人空間，評估 appDataFolder | 隱藏資料夾、檔案 ID、重名、版本條件與重裝後找回 |
| [OneDrive](https://learn.microsoft.com/en-us/graph/onedrive-sharepoint-appfolder) | Microsoft Graph App Folder | 帳號類型、應用程式資料夾權限、條件更新與檔案被移動或刪除 |
| WebDAV、NAS、本機資料夾 | 檔案式同步，NAS 也可走 S3 | 鎖定與原子更新、Android 目錄授權、離線及外部同步延遲。本機同碟副本不算異地備份 |

Drive 類方案的目標是讓一般人登入自己的帳號即可使用，免自建 Worker 或資料庫。仍要查開發者端 OAuth 註冊、雙平台回呼、權杖更新與撤銷、配額及費用。另核對實際儲存區域與帳號故障範圍，避免把多個連線當成已達成異地復原。

### 後續加密評估

HTTPS、雜湊、差異編碼及 Gzip 都不能證明已端對端加密。HTTP 傳輸壓縮與物件實際儲存編碼須分別量測。

若尚未實作，可評估共用流程「版本化序列化 → 選擇性 Gzip → 具驗證的端對端加密 → 對傳輸內容計算雜湊 → 各後端」。先用合成文字與已壓縮附件量測大小、耗時和記憶體。檢查舊包讀取、新舊裝置混用、解壓上限、損毀拒絕、重試識別與跨裝置金鑰復原。確認雲端檢查點及歷史整理是否依賴明文。不要預設壓縮率或把加密列為已完成。
