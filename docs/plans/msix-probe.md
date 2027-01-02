# Windows x64 MSIX 隔離測試

只在全新離線 Windows Sandbox 或可回復快照的隔離 VM 安裝。停用個人帳戶同步，僅映射唯讀測試輸入與空白結果目錄。Probe 套件身分獨立，原生程式仍使用 com.tinkerpump.impellerpages，啟動時也可能讀取 com.impellerai.localfirst。不可假定 Windows 會隔離資料。禁止在有正式資料的帳戶試開、重設或解除安裝。

本文件保留第 2.5 階段測試紀錄。自用版可選用 [Windows 自簽 MSIX](../releasing.md)，下列 Probe 指令僅供隔離測試。

## 本機建置

沿用 [Windows 建置環境](../releasing.md)，另需 Windows SDK x64 MakeAppx 與 scripts/prepare-ort.ps1 對應的本機 NuGet 快取。使用乾淨工作區，不放金鑰或含秘密的 Vite 環境檔。勿並行建置 NSIS 和 MSIX。

- 執行 `npm run package:msix:probe` 產生修訂號 0，再以 `npm run package:msix:probe -- 1` 產生升級樣本。第四段限 0 至 65535，只供側載測試，產品版本不變。相同程式的修訂號測試只涵蓋封裝更新，資料庫升級另需跨版本樣本。
- 每次輸出至 src-tauri/target/msix/ 下的新目錄。只採用成功結束且有 verification.json 的未簽章包。該檔記錄工具、套件及九個來源檔的 SHA-256。建置不讀取 desktopOAuth 的外部設定，Google 登入只做模擬。
- NSIS 繼續使用 `npm run package:windows`。package:all 和發布流程不包含 Probe。

## 隔離驗收順序

1. 只帶入未簽章包、驗證紀錄與測試用 NSIS。核對雜湊。僅在 VM 本機憑證存放區建立不可匯出的程式碼簽署私鑰，主體與清單 Publisher 完全相同。只在 VM 信任公開憑證。同一憑證用 SignTool SHA-256 簽署兩份副本，驗證簽章並另記簽後雜湊。禁止匯出私鑰。正式 Store 身分另定。
2. 空白 VM 先測全新安裝與離線啟動。另從快照建立 NSIS 基準，用合成工作區、繁中筆記、連結、歷史、對話、附件、未同步變更和衝突，記錄各類筆數、內容及附件雜湊。關閉程式後保存完整資料目錄快照與應用程式備份，先在另一乾淨環境確認可還原。
3. 安裝 Probe 後先查實際 SQLite、WAL、附件與 WebView 路徑及重新導向。若共用舊庫或無法判明，停止寫入測試並回復快照。不同路徑才用備份還原，核對舊目錄、資料完整性、檔案選取與匯出。用假憑證檢查備份不帶裝置秘密，逐項記錄 AI、Drive 和 R2 重新授權需求。模擬 OAuth 回呼和手動同步，不連正式服務。
4. 分別從快照測雙開鎖定、修訂號覆蓋更新、跨版本 schema 遷移、中斷還原、失敗重試及解除安裝。每次關閉後重比基準與舊庫雜湊，確認 NSIS 可獨立重開。任何舊庫異動或資料缺失都阻擋通路切換。保留失敗紀錄，回復 VM 快照，不以舊程式打開已升級的庫。

## 2027-01-02 Windows Sandbox 實測

使用 Windows Sandbox 0.8.114.0，停用網路與剪貼簿。只讀映射測試包及 SDK 工具，另映射空白可寫目錄接收純文字紀錄。私鑰在沙箱內以不可匯出模式建立，只有沙箱信任測試憑證。關閉後需重新簽署。

- SignTool 簽署及驗簽 0.5.0.0、0.5.0.1 成功。兩版均註冊為 TinkerPump.ImpellerPages.Probe_gm0wymdzv7h7j，視窗有回應。正常關閉第一版後覆蓋安裝第二版，LocalState 合成標記保留。
- 全新安裝後，資料位於 %LOCALAPPDATA%\Packages\<套件系列名稱>\LocalCache 下。Roaming\com.tinkerpump.impellerpages\impeller.sqlite 有 37 張表，Local\com.tinkerpump.impellerpages\ai-services.sqlite 有 3 張表。兩檔建立時間早於升級，升級後唯讀 PRAGMA integrity_check 均回傳 ok。
- 未驗證既有 NSIS 目錄存在時的路徑、筆記及附件逐筆延續、跨 schema 更新、備份還原、OAuth、解除安裝及失敗復原。勿將沙箱結果外推至正式帳戶。

### 重跑本次固定版本測試

在專案根目錄執行 `powershell.exe -NoProfile -File scripts/prepare-msix-sandbox.ps1`。使用 SDK 10.0.26100.0 及兩個修訂號最新的已驗證建置。開啟輸出的 Verify.wsb，在新的空白沙箱內由登入指令執行 scripts/msix-sandbox-guest.ps1，查看同目錄 Results/status.txt。確認兩次安裝、視窗回應、標記與兩筆 Integrity OK。不要在主機執行 guest 腳本。首次實測以分段指令完成，整理後的整合腳本待全程重跑。

## 2027-01-02 NSIS 先安裝的共用資料庫風險

**暫停同識別碼的跨通路寫入及發行。** 套件名稱不同仍可能開啟同一實體資料庫。全新安裝的 LocalCache 結果不能推論到既有帳戶。

1. 全新離線 Windows Sandbox，先用現有 Impeller Pages 0.5.0 x64 NSIS 安裝包（SHA-256 為 78EACAACF33DBB553FA2EBABDAD41B3E4FAAB4A63363C2FBC2DFF34517662FF2）安裝並啟動，正常關閉。在沙箱的 SQLite 以交易插入合成工作區、繁中筆記、對話、訊息、附件記錄及本機狀態，按工作區雜湊及附件 UUID 建立文字檔。重新開啟 NSIS，關閉後記錄基準。此為資料層測試，未經 UI 建立或驗證同步佇列。
2. 僅在沙箱簽署及驗簽 Probe 0.5.0.0。首次啟動及關閉後比對 SHA-256。第二次啟動前，以 Open / Read / FileShare.None 可開啟 %APPDATA%\com.tinkerpump.impellerpages 下的 impeller.sqlite.lock、impeller.sqlite 與 impeller.sqlite-wal。啟動後三檔均回報分享衝突。唯一 ImpellerPages 行程來自 WindowsApps 下的 Probe，套件目錄未見獨立主庫。
3. 正常關閉後再次比對。兩次的主庫、WAL、ai-services.sqlite 和附件雜湊均與基準相符。唯讀 integrity_check 回傳 ok，foreign_key_check 零違規，關聯查詢命中一組預期工作區、筆記內容、對話標題、訊息與附件雜湊。只涵蓋同版無編輯啟動，未證明所有設定或憑證未變。
4. 另以隔離測試資料執行 local_db::backup::，15 項通過，預設略過的 windows_tauri_restore_exit_and_reopen 單獨補跑通過。尚未在兩種安裝版間完成備份匯入。

若選擇獨立資料庫，可讓封裝版在開庫、舊版搬移與復原檢查前選用獨立資料根目錄，涵蓋主庫、附件、裝置憑證與 WebView。以既有檔案鎖探測及雜湊重驗隔離，再測手動備份還原、重新授權、跨版本更新、移除及中斷復原。現有 prepare-msix-sandbox.ps1 預設只跑空白環境，不能直接用來重現 NSIS 先安裝案例。

## 2027-01-02 共用庫驗證

沿用前述 NSIS 先安裝的離線沙箱基準，兩版使用相同應用程式版本。未改正式資料路徑。

- 先啟動 NSIS 再啟動 Probe，反向再測一次。兩次皆看到第二個行程出現，六秒後只剩原行程且視窗有回應。正常關閉後四項基準雜湊相同。此結果僅涵蓋依序啟動且已共用同一庫，未測同時冷啟動。
- 關閉程式後，先移除當前沙箱帳戶的 MSIX，再重裝同一簽章包，接著以 uninstall.exe /S 移除 NSIS，再安裝及開啟 NSIS。兩次移除、NSIS 重裝及重開後均核對四項基準雜湊、完整性、外鍵及合成記錄，未見差異。未測重設或使用者主動清除資料。
- 原生測試重現資料庫版本高於 12 時，配置 WAL 先改寫 DELETE 模式主檔才拒絕開啟。LocalStore::open 已提前檢查版本。以無待復原操作的合成庫測試 DELETE 及 WAL，均拒絕開啟、釋放鎖且主檔逐位元相同。連同鎖定、重開與遷移共 7 項通過。修正尚未打包。相同 user_version 下的結構差異、待復原日誌、真實跨版降級另驗。

## 2027-01-02 先使用 MSIX，再安裝 NSIS

**安裝與首次啟動順序會改變實際資料位置。現有設定無法保證兩通路共用或隔離。**

1. 重建離線 Windows Sandbox，先簽署並啟動 Probe 0.5.0.0。確認只有套件 LocalCache 的主庫，正常關閉後以 SQLite 交易及實體檔案植入合成工作區、筆記、對話、訊息和附件。再安裝及啟動相同應用版本的 NSIS 0.5.0。NSIS 在一般 Roaming 建立另一庫，測試筆記只在套件庫。
2. 關閉兩版後兩套主庫、WAL、鎖檔皆能獨占讀取。重啟 MSIX 後僅套件庫三檔出現分享衝突。再啟動 NSIS，兩組各三檔均出現分享衝突，兩個不同安裝路徑的程式視窗同時有回應。正常關閉後六檔皆釋放。這是兩份不同資料庫，各自的檔案鎖正常生效。
3. 兩庫 integrity_check 均為 ok，外鍵違規皆為零。筆記、對話、訊息及附件關聯僅在套件庫命中，附件實體檔僅存在套件目錄且 SHA-256 符合記錄。未驗證 UI 編輯、同步或此順序下的解除安裝。未移除持有唯一合成資料的套件。
4. 本輪使用原有安裝包，未包含上一輪原生版本檢查修正。此為分段驗證，預設沙箱腳本不含本案例。未驗證只安裝卻未首次啟動的情境。

下一步先決定資料根目錄策略。若要共用，必須明確選到同一實體位置並驗證兩種順序及解除安裝。若採隔離，必須避免讀寫既有 NSIS 目錄。已有雙庫時先保留兩份原始資料，避免自動覆蓋，先驗證各自匯出與還原。

## 2027-01-02 共用資料庫測試

決策為每位 Windows 使用者一份資料正本。正式 NSIS 維持 %APPDATA%\com.tinkerpump.impellerpages。獨立技術驗證身分 TinkerPump.ImpellerPages.SharedProbe 使用 Windows 11 [指定目錄排除虛擬化](https://learn.microsoft.com/en-us/windows/msix/desktop/flexible-virtualization)，0.5.0.2 至 0.5.0.3 只排除上述 Roaming 目錄，主庫、附件、鎖、復原資料及同目錄偏好會一起共用。0.5.0.4 的 LocalAppData 規則見下方收尾紀錄。須另驗證 unvirtualizedResources 商店審核，Windows 10 不適用此測試包。

1. 執行 `npm run package:msix:probe -- 5 --shared`，輸出至 src-tauri/target/msix/shared。保留原始 Probe 與 NSIS 指令。使用目前的 0.5.0 NSIS 安裝包，兩版都只在離線沙箱安裝。
2. 執行 `powershell.exe -NoProfile -File scripts/prepare-msix-sandbox.ps1 -Order MsixFirst`，在乾淨沙箱開啟輸出的 Verify.wsb。檢查 Results/status.txt，結束沙箱後以 NsisFirst 重跑。這兩種模式會在沙箱建立合成資料，並自動解除安裝兩個測試版。省略 Order 沿用原始 Probe 的覆蓋更新測試。
3. 判讀時以實際路徑與獨占開檔結果為準。應始終使用同一主庫及鎖檔，沒有套件專屬主庫。每次程式關閉核對 SQLite 完整性、外鍵、合成筆記與對話、附件雜湊。兩版依序解除安裝後確認主檔雜湊與資料保留。

兩輪在重新建立的 Windows Sandbox 均回報 PASS。首次驗收使用 SharedProbe 0.5.0.2 及既有 NSIS 0.5.0，只有前者包含提前檢查資料庫版本的修正。兩種安裝順序均鎖定同一 Roaming 主庫、WAL 與鎖檔，未找到 LocalCache 內的第二份主庫。各自先啟動再嘗試開啟另一版，六秒後只有原行程且視窗有回應。兩輪均先移除 MSIX，再靜默解除安裝 NSIS，兩步後主檔雜湊與合成資料檢查均通過。測試採資料層植入與查詢，未驗 UI 編輯、同時冷啟動或跨版本升降級。

保持 SharedProbe 與舊 Probe 身分分離。這項設定未遷移舊套件私有資料。若已存在雙庫，保留兩份原始檔，先驗證各自備份與還原，再由使用者選擇正本及處理差異。不可直接把新清單套用到已有私有資料的套件並假設會自動轉移。後續另驗證使用者選擇清除資料、反向解除安裝、更新中斷、裝置憑證與 OAuth。

## 2027-01-02 舊 MSIX 私有資料保護

SharedProbe 0.5.0.3 在原生端取得目前套件系列名稱，僅在已知的共用庫測試身分進行檢查。啟動時先檢查舊 Probe 與 SharedProbe 的 LocalCache\Roaming\com.tinkerpump.impellerpages，再決定是否執行舊 ID 搬移、開庫與復原。遇到私有主庫、WAL、回滾日誌、附件、復原資料或 Drive 資料庫時停止。路徑無法確認也停止。這項防護不會掃描其他使用者或所有套件。正式 Store 身分確定後必須另行對應並驗證。

先用原始 Probe 及共用庫測試包的指令建立 0.5.0.0 和 0.5.0.5，準備現有 NSIS 0.5.0。執行 `powershell.exe -NoProfile -File scripts/prepare-msix-sandbox.ps1 -Order DualGuard`，開啟輸出的 Verify.wsb。只在全新沙箱執行。檢查 Results/status.txt。腳本先建立私有庫，再建立具不同工作區名稱的 NSIS 主庫，分別核對提示、關閉及檔案雜湊（排除 SQLite 暫時共享記憶體 -shm）。

遇到提示請保留原安裝，從各自原版的「頭像 → 備份全部資料」分別儲存到不同檔案。保留原始資料及憑證，先在隔離環境驗證還原，再決定正本及處理差異。禁止把兩份全量備份依序覆蓋當成合併。AI 僅能提供指引，無法代選正本。

DualGuard 實測通過。舊 Probe 0.5.0.0 建立私有庫後，SharedProbe 0.5.0.3 顯示資料保護警告，按確定後退出，未建立共用主庫。再以 NSIS 0.5.0 建立另一份合成庫，重試後仍提示並退出。兩次比對資料目錄檔案雜湊一致（不含 -shm）。原版工作區名稱與共用庫合成資料仍可讀。警告背後可能短暫顯示工作區無法載入，這時應依資料保護提示處理。原生 identity 測試 5 項通過。尚未實測兩份備份分別還原或選擇正本。指引文字在此次打包後更新，另通過 TypeScript 檢查。

另在全新沙箱重跑 MsixFirst，0.5.0.3 無私有庫時啟動成功，NSIS 與 MSIX 共用同一主庫，雙向啟動與移除後資料保留均通過。此修訂未重跑 NsisFirst。


## 2027-01-02 兩份備份各自復原與衝突測試

使用 `powershell.exe -NoProfile -File scripts/prepare-msix-sandbox.ps1 -Order DualGuard -BackupRoundTrip`，在全新 Windows Sandbox 開啟輸出的 Verify.wsb。此選項額外用離線 Cargo 建立原生測試執行檔，僅供沙箱測試，不放入安裝包。確認 Results/status.txt 同時記錄 Both choices restored 及 PASS。測試用資料庫與備份留在沙箱內，關閉即消失。

- 已通過本機合成測試及沙箱測試。兩個安裝版關閉後，在沙箱內複製各自主庫、存在的 WAL 或日誌及附件，僅在副本建立相同 ID、不同內容的繁中筆記、訊息與附件。合成訊息必須有 revision_id，否則 SQLite 完整性雖正常，備份預檢仍拒絕。已修正合成資料，未放寬預檢。
- 用原生 write_archive、inspect、install 分別匯出並還原至兩個全新目錄，各自模擬選為正本。關閉重開後核對內容、附件、完整性與外鍵。兩份均換發裝置 ID 並維持離線，測試用 developer_statement 標記未帶入。這只驗證該標記，不代表已實測所有服務憑證。
- 截斷備份會被拒絕。兩方向嘗試以另一份覆蓋時，同 ID 附件內容衝突皆被拒絕，已選資料仍完整。原安裝資料雜湊未變，沿用 DualGuard 排除 -shm。若沒有附件衝突，全量還原仍可能取代現況，不能用來合併。未新增正本選擇介面，未透過 UI 操作檔案挑選器。
- 同一斷網沙箱另以原生測試執行檔跑 sync_drive_loopback_、sync_drive_oauth、manual_sync::simulation::，5 項通過，含錯誤 state、延遲標頭、失敗重試及重播。local_db::recovery::、restore_gate::tests::、windows_process_restart_preserves_restore_and_recovery_point、windows_tauri_restore_exit_and_reopen（含預設略過項）共 15 項通過。這些是另行執行的測試，未經正式瀏覽器登入、MSIX 套件內的真實 OAuth、遠端服務或安裝器更新中斷。

## 2027-01-02 Windows 裝置憑證與 AI 連線

使用 `powershell.exe -NoProfile -File scripts/prepare-msix-sandbox.ps1 -Order MsixFirst -Credentials`，另以 NsisFirst 在全新離線沙箱重跑。兩輪均使用 SharedProbe 0.5.0.3 和 NSIS 0.5.0。測試透過 Invoke-CommandInDesktopPackage 與一般桌面行程執行同一原生測試，逐次確認 Windows 套件身分、Tauri 識別碼及金鑰服務名稱。結果寫在 Results/status.txt，只記錄布林值。最後的 PASS 指安裝與資料測試完成，仍須核對各階段 account 和 host。

| 初始寫入環境 | 另一環境按相同鍵讀取四類合成憑證 | 另一環境讀到 AI 帳號與主機識別 | 移除 MSIX 再靜默移除 NSIS 後桌面讀取 |
|---|---|---|---|
| MSIX | 全部可讀 | 均不可見 | 憑證仍可讀，AI 帳號與主機識別不可見 |
| NSIS 桌面 | 全部可讀 | 均可見 | 憑證、AI 帳號與主機識別均可讀 |

- 兩版在同一 Windows 使用者下共用認證管理員服務 com.tinkerpump.impellerpages。測試使用專用假帳號、API Key、ChatGPT 分段儲存與讀回、Google Drive 及 R2 實際鍵名推導。不同資料集的 Drive 與 R2 查詢均未命中。未測跨 Windows 使用者。程式使用已知鍵讀取，並未經 UI 取得真實權杖。
- 兩輪各五階段的原生資料備份未包含測試明文、分段測試前綴、帳號標籤或主機識別標記。測試未經真實服務。解除安裝未清除上述憑證，不能當成登出或撤銷。若要停止授權，應在仍能管理該連線的原版先解除，必要時再到供應商端撤銷。共用鍵的移除可能影響另一版。
- API 類連線需有可用帳號對應，缺少時可能需重新設定。ChatGPT 的帳號與 ext_agent_host_id 來源在 LocalAppData 的 ai-services.sqlite。先用 MSIX 時桌面無法取得這份對應，不能保證免重新登入。Drive 仍需相同用戶端、帳號、資料集及有效授權，R2 仍需相同來源、資料集與有效權杖。換裝置或缺少對應時應重新授權或設定，勿在聊天貼出金鑰。
- 發行前需決定如何讓兩通路穩定找到同一份裝置端 AI 連線設定，避免遺失私有資料或留下無法管理的憑證。不要將權杖寫入共用主庫、備份或同步。尚未測真實登入、續期、撤銷、供應商授權顯示或先移除 NSIS 的情境。

## 2027-01-02 第 2.5 階段收尾驗證

本節更新先前 0.5.0.3 的 AI 帳號可見性結論。產品仍為 0.5.0，跨版初驗用 0.5.0.4，現有腳本使用後續的 0.5.0.5。建置與解包核對 9 個檔案成功。NSIS 與原始 Probe 的建置入口保留。

### 資料位置與安全界線

- 同一 Windows 使用者的兩版共用 Roaming 下的主庫、附件、鎖及復原資料。新增 LocalAppData 下 com.tinkerpump.impellerpages 目錄的排除規則，沿用 NSIS 的 ai-services.sqlite，保留帳號、路由及 ChatGPT 主機識別碼。排除範圍是整個應用程式目錄，其他本機快取也可能共用。MSIX 建置另外指定 WebView 目錄，沙箱確認套件 LocalCache\Local\main\com.tinkerpump.impellerpages.shared-webview\EBWebView 與桌面版 EBWebView 分開。
- AI 設定未搬入可攜主庫，秘密仍由 Windows 認證管理員管理。已知舊套件的私有 ai-services.sqlite 或其 WAL、回滾日誌存在時停止，避免靜默改用另一份設定。即使舊庫只有預設帳號也會停止。既有測試包不可直接套用更新規則後假設設定已轉移。保留原安裝，分別核對資料與授權，備份不含登入憑證。
- 原生測試 8 項通過，含舊資料保留、待復原狀態、WAL、私有 AI 檔案保護及超出支援版本時主檔不改寫。這些保護測試只涵蓋已知 Probe 身分，正式商店套件須另行核對。

### 兩種跨版順序

在專案根目錄使用 `npm run package:msix:probe -- 5 --shared`。下列兩條指令分別產生 Verify.wsb，逐輪使用全新離線沙箱。需要保留對應雜湊的舊安裝包。核對每輪 Results/status.txt。

```powershell
powershell.exe -NoProfile -File scripts/prepare-msix-sandbox.ps1 -Order MsixFirst -Credentials -PreviousPages
powershell.exe -NoProfile -File scripts/prepare-msix-sandbox.ps1 -Order NsisFirst -Credentials -PreviousPages
```

| 順序 | 結果 |
|---|---|
| Pages MSIX 0.5.0 → Pages NSIS 0.4.6 → MSIX | PASS |
| Pages NSIS 0.4.6 → Pages MSIX 0.5.0 → NSIS | PASS |

此處的 Impeller Pages 0.4.6 是更名後本機測試包（SHA-256 C3A69BEFBEBD6A93C8C0DF0CB88AB3A0E8D5AAA51A790B5FE9729C230A141140）。兩版實際執行檔版本不同，SQLite user_version 都為 12。覆蓋相容結構的新舊版交替開啟，不代表能降級不相容結構，也未使用正式商店更新。

兩輪均確認主庫、鎖與 WAL 共用，先開啟者保留，筆記、對話、附件、外鍵與完整性通過。先移除 MSIX 再靜默移除 NSIS，主檔雜湊及合成資料保留。每輪五次原生測試均能按相同識別碼取得合成 API Key、ChatGPT 分段資料、Drive、R2，以及帳號與主機識別標記。資料集隔離與備份標記排除均通過。測試在桌面與經確認的套件身分內執行原生測試程式，未使用實際登入或續期。移除程式後設定及憑證仍在，使用者需要獨立的解除授權流程。

0.5.0.5 另以 MsixFirst -Credentials -PreviousPages 重跑原先失敗的順序，兩版交替、五階段帳號與主機識別核對及移除後資料保留皆通過。NsisFirst 的完整跨版結果來自 0.5.0.4。

### 更名前相容性補驗

使用 `powershell.exe -NoProfile -File scripts/prepare-msix-sandbox.ps1 -Order Legacy`，開啟新產生的 Verify.wsb。此模式使用另一份 Impeller AI 0.4.6 NSIS（SHA-256 4B9F2C3BD5C3FD0B120B3FAB93D26CAB8602A9193CF2B7A84F9A34BFBD0AD3CE），舊資料目錄為 com.impellerai.localfirst。依使用者決定，此情境不列為第 2.5 階段阻擋條件。

- 0.5.0.4 初驗遇到已存在的空新版目錄，觸發原本拒絕缺少主庫的保護而無法啟動。0.5.0.5 僅對 SharedProbe 允許完全空白的目標目錄。取得兩側鎖後在目標內建立暫存副本，以不覆寫的方式發佈各檔，最後移入主庫。非空且缺主庫時仍停止，待復原標記優先。原 NSIS 的目錄搬移策略不變。
- 0.5.0.5 解包比對 9 檔成功，9 項原生測試通過。全新沙箱實測舊版建立合成資料，新版啟動後驗證工作區、筆記、對話、訊息、附件及完整性，原 Roaming 檔案雜湊一致（排除 -shm）。未驗證此更名情境的真實授權移轉。搬移若因中斷只留下部分檔案，保留兩端並先核對外部備份，不可為重試自行刪除目錄。

### 第 3 階段交接

- 先讀 [發行路線圖](distribution-roadmap.md)。資料正本、裝置授權與安裝生命週期分開。Windows 的同一個使用者可能有兩個共用授權的安裝，Android 仍獨立。不要把測試包身分或測試簽章當成正式商店配置。
- 從 src-tauri/src/native_ai/services.rs、native_ai/services/vault.rs、manual_sync/settings.rs 和 personal_drive/credentials.rs 盤點已存在的解除流程。核對供應商撤銷、本機刪除、ChatGPT 分段憑證、登入失效與重試。支援逐項解除與清除全部前，先定義哪些設定保留、如何提示跨通路影響、部分失敗如何呈現。原生逐次確認，AI 不可自行清除或要求使用者提供秘密。
- 正式上架前另驗證商店能力、正式身分、舊套件私有資料處理、未支援的 Windows 版本、跨結構實際更新、安裝中斷及重設。資料保護與復原不可依賴網路；不因升級自動發起同步。