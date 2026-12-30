# Impeller AI 原生操作覆蓋清單

2026-12-29，A5～A7 基準 aa1a5f7 加上本輪工作樹。共 70 個指南 ID。每列的兩端證據為 Windows 與 Android 共用的 src/views 或 src/views/workspace 元件靜態核對。兩端均未實機點驗。操作步驟相同時仍分列入口。「無對應目錄」只指網頁版共用目錄沒有同 ID。

## 工具路徑與判讀

- 網頁版從 worker/capabilities.ts 與 worker/agent-operations.ts 至 worker/index.ts 的工具分支。原生版由 useChatStream.ts 的模型目錄旗標及 native-api.ts 透過 native-tools.ts 提交 23 個共用及 9 個原生專用 schema，native_ai/references.rs 保留 rename_note 和 transfer_notes，無錨定去掉提案及套用。有引用才可能額外提供兩個引用工具，附圖回合停用工具。stream.rs 依 Tavily 設定及 ZIP 交接縮減。agent.rs 只在未停止且未達上限時把清單送給模型。
- 下表假定該列所需工具、模型、錨定、授權與設定均齊備。缺少工具、拒絕能力、缺必要憑證或交接時目前不可用。筆記或網路開關關閉且尚未同意時需確認後執行。寫入另需具體指令與單次確認。介面與指南不授權。讀取工作區筆記清單在原生端也需要筆記授權，工作區每頁最多 50 筆，依 nextCursor 續讀。
- tool_dispatch.rs 檢查本輪工具、拒絕及能力。search_notes 走 native_semantic.rs，A5 四項走 local_db/retrieval.rs，A6 五項走 local_db/agent_local.rs，引用清單及文字分段走 references.rs。其餘經 native_tool_call 至 src/lib/native-agent.ts 同名分支，查詢本機 API、發出確認卡或呼叫專用原生命令。search_web 經 native_tavily_search，propose_note_edit 經 native_note_proposal。匯出只準備下載。native_tool_result 回傳，apply_tool_result 加入工具訊息，agent.rs 續輪或停止。各項測試層級見文末 A4 紀錄。
- 改名、移轉與複製均須逐次確認。前端只提出預覽要求，Rust 從 SQLite 建立確認卡，核准後重驗再執行。無工具模型可讀本輪提供的片段，使用者可離線開啟設定 → 操作指南。

## 逐項核對

指南 ID | 操作 | Windows | Android | 網頁工具或入口 | 原生工具與參與方式 | 條件、結果與影響 | 兩端靜態證據與缺口
--- | --- | --- | --- | --- | --- | --- | ---
notes.keyword | 關鍵字搜尋 | 右側對話 → 輸入關鍵字 | 底部對話 → 輸入關鍵字 | 無對應目錄 | search_notes_keyword 可直接執行 | 目前工作區，標題、路徑及正文，最多五篇 | 模擬回合
notes.tag | 標籤搜尋 | 右側對話 → 指定標籤 | 底部對話 → 指定標籤 | 無對應目錄 | search_notes_by_tag 可直接執行 | 同工作區正名或別名，需索引，最多五篇 | SQLite
notes.outline | 取得大綱 | 右側對話 → 指定筆記 | 底部對話 → 指定筆記 | 無對應目錄 | get_note_outline 可直接執行 | 同工作區前 100 個標題及版本 | 模擬回合
notes.section | 讀取章節 | 右側對話 → 指定大綱行號 | 底部對話 → 指定大綱行號 | 無對應目錄 | read_note_section 可直接執行 | 同工作區同版本含子節，最多 8000 字 | 模擬回合
notes.rename | 重新命名、移動路徑 | 中央編輯 → 筆記操作 → 重新命名或移動路徑。先儲存，若 Wiki 指向衝突請改用其他名稱。 | 底部編輯 → 筆記操作 → 重新命名或移動路徑。先儲存，若 Wiki 指向衝突請改用其他名稱。 | rename_note | rename_note · 需確認後執行 | 目前工作區唯一未錨定目標，檢查路徑、版本與 Wiki 指向 | EditorPanel／ChatPanel · A4 原生交易及模擬續行
notes.transfer | 跨工作區移轉筆記 | 中央編輯 → 筆記操作 → 移至其他工作區 → 選目標 → 確認並移動。檢查錨定對話與連結影響，衝突時取消。跨區複製可在支援工具的對話中提出。 | 底部編輯 → 筆記操作 → 移至其他工作區 → 選目標 → 確認並移動。檢查錨定對話與連結影響，衝突時取消。跨區複製可在支援工具的對話中提出。 | transfer_notes | transfer_notes · 需確認後執行 | 目前工作區 1 至 20 篇，衝突略過，移動帶走錨定對話，移動目前對話後本輪結束，複製只複製筆記 | EditorPanel／ChatPanel · A4 原生交易及模擬續行
notes.copy | 另存筆記副本 | 中央編輯 → 筆記操作 → 另存草稿副本，使用未占用的路徑。 | 底部編輯 → 筆記操作 → 另存草稿副本，使用未占用的路徑。 | 介面 | 手動 · 僅能引導 | 依左列步驟手動操作 | EditorPanel／ChatPanel · A7 實機
notes.format | Markdown 格式、復原、重做及預覽 | 中央編輯 → 選取正文，用工具列套用標題、粗斜體、引用、程式碼或清單，使用復原、重做與縮排。按儲存或儲存並檢視。衝突先另存草稿副本。 | 底部編輯 → 選取正文，用工具列套用標題、粗斜體、引用、程式碼或清單，使用復原、重做與縮排。按儲存或儲存並檢視。衝突先另存草稿副本。 | 無對應目錄 | 手動 · 僅能引導 | 按儲存或儲存並檢視。衝突先另存草稿副本 | EditorPanel／ChatPanel · A6／A7 實機
notes.wiki | Wiki 連結、別名、反向連結與標籤 | 中央編輯 → 輸入 [[筆記名稱]]，儲存並檢視後點連結。同名請選路徑。展開連結與標籤查看反向連結或新增標籤。 | 底部編輯 → 輸入 [[筆記名稱]]，儲存並檢視後點連結。同名請選路徑。展開連結與標籤查看反向連結或新增標籤。 | 無對應目錄 | 手動 · 僅能引導 | 同名請選路徑。展開連結與標籤查看反向連結或新增標籤 | EditorPanel／ChatPanel · A6／A7 實機
notes.history | 修改歷程與還原版本 | 中央編輯 → 先儲存，再開筆記操作 → 修改歷程，選版本核對內容後確認還原。過期時重新開啟歷程。 | 底部編輯 → 先儲存，再開筆記操作 → 修改歷程，選版本核對內容後確認還原。過期時重新開啟歷程。 | 無對應目錄 | 手動 · 僅能引導 | 過期時重新開啟歷程 | NoteHistoryDialog · A6／A7 實機
files.folder | 管理資料夾與路徑 | 左側檔案 → 筆記 → 新增路徑或管理 → 勾選 → 移動、改名或刪除 | 底部檔案 → 筆記 → 新增路徑或管理 → 勾選 → 移動、改名或刪除 | 無對應目錄 | manage_folder · 需確認後執行 | AI 可預覽新增分層路徑，只刪空目錄，手動刪除包含筆記 | FilesPanel、BatchMove，SQLite
files.move | 批次移動筆記 | 左側檔案 → 筆記 → 管理 → 勾選 → 移動 | 底部檔案 → 筆記 → 管理 → 勾選 → 移動 | 無對應目錄 | batch_move_notes · 需確認後執行 | 可將 1 至 20 篇移入新目錄並保留檔名，衝突取消 | FilesPanel、BatchMove，固定模型
history.list | 查詢筆記歷程 | 中央編輯 → 筆記操作 → 修改歷程 | 底部編輯 → 筆記操作 → 修改歷程 | 無對應目錄 | list_note_history · 可直接執行 | 每頁 30 筆，同工作區 | NoteHistoryDialog，SQLite
history.read | 閱讀歷史版本 | 中央編輯 → 筆記操作 → 修改歷程 → 預覽 | 底部編輯 → 筆記操作 → 修改歷程 → 預覽 | 無對應目錄 | read_note_history · 可直接執行 | 每段 8000 bytes，還原手動 | NoteHistoryDialog，SQLite
ui.theme | 切換主題 | 頂欄切換 | 頭像選單切換 | 無對應目錄 | set_theme · 可直接執行 | 僅本機 | Topbar、模擬介面
settings.open | 開啟設定分頁 | 頂欄設定 | 頂欄設定 | 無對應目錄 | open_settings · 可直接執行 | 不讀取密鑰、不儲存 | Topbar、模擬介面
notes.sync-markers | 筆記同步箭頭 | 左側檔案 → 筆記 | 底部檔案 → 筆記 | 無對應目錄 | 手動 · 僅能引導 | 設定同步後顯示 ↑ 待上傳、↓ 下載後未讀 | FilesPanel
notes.index-status | 筆記索引標示 | 左側檔案 → 筆記 | 底部檔案 → 筆記 | 無對應目錄 | 手動 · 僅能引導 | 黃點待建、紅點失敗 | FilesPanel
settings.status | 查詢本機狀態 | 右側對話 → 詢問狀態 | 底部對話 → 詢問狀態 | 無對應目錄 | get_local_status · 可直接執行 | 對話用量及設定模型、工作區向量、裝置同步紀錄 | ChatPanel，SQLite
files.batch | 批次管理（移動代辦見 files.move） | 左側檔案 → 筆記 → 管理，勾選筆記或資料夾。移動先預覽再確認移動。匯出保留路徑，標籤可新增或移除，索引可選本機或付費向量。先儲存並核對隱藏選項，刪除無法復原。 | 底部檔案 → 筆記 → 管理，勾選筆記或資料夾。移動先預覽再確認移動。匯出保留路徑，標籤可新增或移除，索引可選本機或付費向量。先儲存並核對隱藏選項，刪除無法復原。 | 無對應目錄 | 手動 · 僅能引導 | 移動先預覽再確認移動。匯出保留路徑，標籤可新增或移除，索引可選本機或付費向量。先儲存並核對隱藏選項，刪除無法復原 | FilesPanel · A6／A7 實機
files.tags | 搜尋標籤、管理別名與合併 | 左側檔案 → 標籤 → 搜尋正名或別名 → 選取查看引用。依目前標籤頁可用選單操作，索引異常先重建。 | 底部檔案 → 標籤 → 搜尋正名或別名 → 選取查看引用。依目前標籤頁可用選單操作，索引異常先重建。 | 無對應目錄 | 手動 · 僅能引導 | 依目前標籤頁可用選單操作，索引異常先重建 | FilesPanel · A6／A7 實機
files.search | 搜尋筆記與動作、篩選 | 頂欄 → 搜尋 → 輸入關鍵字 → 選結果。也可在檔案面板輸入 #標籤 篩選，無結果先核對工作區。 | 頂欄 → 搜尋 → 輸入關鍵字 → 選結果。也可在檔案面板輸入 #標籤 篩選，無結果先核對工作區。 | 無對應目錄 | 手動 · 僅能引導 | 也可在檔案面板輸入 #標籤 篩選，無結果先核對工作區 | FilesPanel · A6／A7 實機
files.attach | 匯入附件與跨對話引用 | 右側對話 → 附件 → 選檔；用來源搜尋、加入或移除明確引用的筆記及檔案。待下載或超限時檢查同步和設定 → 檔案與引用。送出前檢查會提供給模型的資料。 | 底部對話 → 附件 → 選檔；用來源搜尋、加入或移除明確引用的筆記及檔案。待下載或超限時檢查同步和設定 → 檔案與引用。送出前檢查會提供給模型的資料。 | 無對應目錄 | 手動 · 僅能引導 | 待下載或超限時檢查同步和設定 → 檔案與引用。送出前檢查會提供給模型的資料 | Attachments · A6／A7 實機
files.manage | 檔案共享、匯出與刪除 | 左側檔案 → 檔案分頁 → 重新命名檔案、另存副本、刪除檔案或勾選全域共享。關閉全域共享會移除跨區引用，刪除會使引用失效。待下載請先手動下載。 | 底部檔案 → 檔案分頁 → 重新命名檔案、另存副本、刪除檔案或勾選全域共享。關閉全域共享會移除跨區引用，刪除會使引用失效。待下載請先手動下載。 | 無對應目錄 | 手動 · 僅能引導 | 關閉全域共享會移除跨區引用，刪除會使引用失效。待下載請先手動下載 | Attachments · A6／A7 實機
references.list | 列出本對話引用 | 右側對話 → 來源 → 檢查目前引用。未加入請先選取來源。 | 底部對話 → 來源 → 檢查目前引用。未加入請先選取來源。 | 無對應目錄 | list_referenced_sources · 可直接執行 | 未加入請先選取來源 | Attachments · A6 核對來源權限
references.read | 分段閱讀已引用文字 | 右側對話 → 來源 → 選取文字檔案或筆記後提問。來源異動時重新選取。 | 底部對話 → 來源 → 選取文字檔案或筆記後提問。來源異動時重新選取。 | 無對應目錄 | read_referenced_source · 可直接執行 | 來源異動時重新選取 | Attachments · A6 核對來源權限
messages.links | 訊息 Markdown、網址與來源引用 | 右側對話 → 點 [[筆記]]、[N1]、[W1]、唯一來源標題或下方來源卡。筆記預覽關閉即返回，網址以外部瀏覽器開啟。失效請核對工作區。 | 底部對話 → 點 [[筆記]]、[N1]、[W1]、唯一來源標題或下方來源卡。筆記預覽關閉即返回，網址以外部瀏覽器開啟。失效請核對工作區。 | 無對應目錄 | 手動 · 僅能引導 | 筆記預覽關閉即返回，網址以外部瀏覽器開啟。失效請核對工作區 | ChatPanel · A6／A7 實機
messages.inspect | 複製、推理、工具紀錄、用量與費用 | 右側對話 → 展開回答的推理或工具紀錄，訊息下方可複製原文、查看用量，底部顯示合計。未提供用量時無法確定實際費用。 | 底部對話 → 展開回答的推理或工具紀錄，訊息下方可複製原文、查看用量，底部顯示合計。未提供用量時無法確定實際費用。 | 無對應目錄 | 手動 · 僅能引導 | 未提供用量時無法確定實際費用 | ChatPanel · A6／A7 實機
messages.approve | 本輪授權、確認與拒絕操作 | 右側對話 → 核對範圍後選允許本輪使用或本輪拒絕。寫入另展開檢視完整變更與影響，按確認並執行或拒絕操作。逾時需重新提出。 | 底部對話 → 核對範圍後選允許本輪使用或本輪拒絕。寫入另展開檢視完整變更與影響，按確認並執行或拒絕操作。逾時需重新提出。 | 無對應目錄 | 手動 · 僅能引導 | 寫入另展開檢視完整變更與影響，按確認並執行或拒絕操作。逾時需重新提出 | ChatPanel · A6／A7 實機
chat.export | 匯出對話或移動對話 | 右側對話 → 對話操作 → 匯出 Markdown、匯出 JSON（原始資料）或移至其他工作區。先等待生成結束並核對目的地。 | 底部對話 → 對話操作 → 匯出 Markdown、匯出 JSON（原始資料）或移至其他工作區。先等待生成結束並核對目的地。 | 無對應目錄 | 手動 · 僅能引導 | 先等待生成結束並核對目的地 | ChatPanel · A6／A7 實機
settings.vectors | 建立向量索引與暫停接續 | 頂欄 → 設定 → 索引管理，選工作區與模型，啟用語意搜尋後按開始建立，可暫停、接續建立或重試並接續。AI 一次補齊最多 500 篇，開關和模型跨工作區共用，會向 OpenRouter 傳送文字，可能收費。 | 頂欄 → 設定 → 索引管理，選工作區與模型，啟用語意搜尋後按開始建立，可暫停、接續建立或重試並接續。AI 一次補齊最多 500 篇，開關和模型跨工作區共用，會向 OpenRouter 傳送文字，可能收費。 | 無對應目錄 | build_semantic_index · 需確認後執行 | AI 一次補齊最多 500 篇，開關和模型跨工作區共用，會向 OpenRouter 傳送文字，可能收費 | SettingsView／IndexSettings · A6／A7 實機
history.clean | 釘選版本與清理歷程 | 中央編輯 → 筆記操作 → 修改歷程 → 預覽 → 釘選版本或取消釘選。單篇可預覽清理。工作區整理在設定 → 索引管理 → 筆記歷史版本 → 統計容量並預覽。永久移除前先備份。 | 底部編輯 → 筆記操作 → 修改歷程 → 預覽 → 釘選版本或取消釘選。單篇可預覽清理。工作區整理在設定 → 索引管理 → 筆記歷史版本 → 統計容量並預覽。永久移除前先備份。 | 無對應目錄 | 手動 · 僅能引導 | 單篇可預覽清理。工作區整理在設定 → 索引管理 → 筆記歷史版本 → 統計容量並預覽。永久移除前先備份 | NoteHistoryDialog · A6／A7 實機
sync.vectors | 同步語意向量 | 頂欄 → 設定 → 同步 → 勾選同步語意向量 → 儲存同步設定，之後手動上傳或下載。服務端可讀取，取消勾選不刪除已上傳快取。 | 頂欄 → 設定 → 同步 → 勾選同步語意向量 → 儲存同步設定，之後手動上傳或下載。服務端可讀取，取消勾選不刪除已上傳快取。 | 無對應目錄 | 手動 · 僅能引導 | 服務端可讀取，取消勾選不刪除已上傳快取 | SyncSettings／ManualSync · A6／A7 實機
settings.index | 重建索引、語意向量模型與歷史保留 | 頂欄 → 設定 → 索引管理 → 選工作區。重建本機索引可離線。啟用語意搜尋前先設定 OpenRouter，核對模型與費用。筆記歷史版本區調整保留策略前先備份。 | 頂欄 → 設定 → 索引管理 → 選工作區。重建本機索引可離線。啟用語意搜尋前先設定 OpenRouter，核對模型與費用。筆記歷史版本區調整保留策略前先備份。 | 無對應目錄 | 手動 · 僅能引導 | 重建本機索引可離線。啟用語意搜尋前先設定 OpenRouter，核對模型與費用。筆記歷史版本區調整保留策略前先備份 | SettingsView／IndexSettings · A6／A7 實機
settings.files | 附件大小與引用限制 | 頂欄 → 設定 → 檔案與引用，檢查上限再儲存，超限請縮小檔案。 | 頂欄 → 設定 → 檔案與引用，檢查上限再儲存，超限請縮小檔案。 | 無對應目錄 | 手動 · 僅能引導 | 依左列步驟手動操作 | SettingsView／IndexSettings · A6／A7 實機
settings.models | 模型目錄、預設模型、工具開關與生成偏好 | 頂欄 → 設定 → 模型與預設，搜尋模型、調整新對話預設。生成偏好可調整回答參數與指示，儲存後核對。目錄失敗請檢查網路。 | 頂欄 → 設定 → 模型與預設，搜尋模型、調整新對話預設。生成偏好可調整回答參數與指示，儲存後核對。目錄失敗請檢查網路。 | 無對應目錄 | 手動 · 僅能引導 | 生成偏好可調整回答參數與指示，儲存後核對。目錄失敗請檢查網路 | SettingsView／IndexSettings · A6／A7 實機
data.backup | 備份全部資料 | 頂欄 → 頭像 → 備份全部資料，選擇安全位置儲存。取消或空間不足時重新備份，請另行保存憑證。 | 頂欄 → 頭像 → 備份全部資料，選擇安全位置儲存。取消或空間不足時重新備份，請另行保存憑證。 | 無對應目錄 | 手動 · 僅能引導 | 取消或空間不足時重新備份，請另行保存憑證 | Topbar／BackupPreview · A6／A7 實機
data.restore | 預覽備份與還原全部資料 | 頂欄 → 先備份現況，再從頭像 → 預覽備份檔 → 選檔 → 還原全部資料…，核對覆蓋範圍再確認。檢查失敗請停止。 | 頂欄 → 先備份現況，再從頭像 → 預覽備份檔 → 選檔 → 還原全部資料…，核對覆蓋範圍再確認。檢查失敗請停止。 | 無對應目錄 | 手動 · 僅能引導 | 檢查失敗請停止 | Topbar／BackupPreview · A6／A7 實機
sync.drive | Google Drive 測試同步 | 頭像 → 同步設定 → Google Drive（測試）→ 登入並儲存連線，在系統瀏覽器選帳號。 | 頭像 → 同步設定 → Google Drive（測試）→ 登入並儲存連線，透過 Google Play 服務選同一帳號。 | 無對應目錄 | 手動 · 僅能引導 | 僅限測試帳號，只有首台勾選建立，其他裝置核對資料集 ID 與配對碼。整併僅新增副本。OneDrive 暫未開放 | SyncSettings／ManualSync · 未實機
sync.folder | 本機資料夾同步 | 頭像 → 同步設定 → 新增連線 → 本機資料夾，填 NTFS 專用資料夾完整路徑和資料集 ID，儲存後手動同步。 | 尚未開放，可使用本機備份。 | 無對應目錄 | 手動 · 僅能引導 | 封存未加密，勿放入雲端同步目錄，同碟副本不算異地備份 | SyncSettings／ManualSync · 未實機
sync.setup | 同步設定與裝置憑證 | 頂欄 → 頭像 → 同步設定，首台使用本機資料集 ID 上傳，第二台須空白，填入相同 ID 後下載。核對伺服器，每台分別輸入裝置權杖並儲存同步設定。不可在聊天提供密鑰。 | 頂欄 → 頭像 → 同步設定，首台使用本機資料集 ID 上傳，第二台須空白，填入相同 ID 後下載。核對伺服器，每台分別輸入裝置權杖並儲存同步設定。不可在聊天提供密鑰。 | 無對應目錄 | 手動 · 僅能引導 | 核對伺服器，每台分別輸入裝置權杖並儲存同步設定。不可在聊天提供密鑰 | SyncSettings／ManualSync · A6／A7 實機
sync.manual | 手動上傳、下載與衝突處理 | 頂欄 → 先儲存並設定同步。頭像 → 手動上傳或手動下載 → 開始並確認。上傳會先下載。逐項比較差異、選擇保留版本再確認，無法判斷請取消。 | 頂欄 → 先儲存並設定同步。頭像 → 手動上傳或手動下載 → 開始並確認。上傳會先下載。逐項比較差異、選擇保留版本再確認，無法判斷請取消。 | 無對應目錄 | manual_sync · 需確認後執行 | 只開啟流程，仍須使用者手動開始。頭像 → 手動上傳或手動下載 → 開始並確認。上傳會先下載。逐項比較差異、選擇保留版本再確認，無法判斷請取消 | SyncSettings／ManualSync · A6／A7 實機
sync.simulation | 開發版多站同步演練 | 頭像 → 同步設定 → 開發版多站同步演練 | 頭像 → 同步設定 → 開發版多站同步演練 | 無對應目錄 | 手動 · 僅能引導 | 僅開發版合成資料，使用虛構帳號，傳輸與切換需原生確認 | SyncSimulation／simulate_sync · 未實機
sync.maintenance | 建立同步基準與整併同步包 | 頂欄 → 頭像 → 手動上傳 → 建立雲端同步基準或預覽雲端同步包整併。確認所有裝置狀態與備份後才整併，Google Drive 保留原件。失敗先停止。 | 頂欄 → 頭像 → 手動上傳 → 建立雲端同步基準或預覽雲端同步包整併。確認所有裝置狀態與備份後才整併，Google Drive 保留原件。失敗先停止。 | 無對應目錄 | 手動 · 僅能引導 | 確認所有裝置狀態與備份後才整併，Google Drive 保留原件。失敗先停止 | SyncSettings／ManualSync · A6／A7 實機
ui.navigation | 介面導覽與操作指南 | 頂欄 → 設定 → 操作指南，可離線搜尋。Windows 使用檔案、編輯、對話面板，Android 使用底部導覽。 | 頂欄 → 設定 → 操作指南，可離線搜尋。Windows 使用檔案、編輯、對話面板，Android 使用底部導覽。 | get_ui_guide | get_ui_guide · 可直接執行 | Windows 使用檔案、編輯、對話面板，Android 使用底部導覽 | Topbar／SettingsView · A4 逐工具模擬
notes.search | 搜尋筆記 | 工作區的對話面板；可先在對話控制列確認筆記開關。 | 切換底部「對話」面板；對話控制列可查看筆記開關。 | search_notes | search_notes · 可直接執行 | 筆記開關已啟用，或本輪已取得筆記工具同意；檢索最多 2 層、10 篇。 回傳命中筆記與引用片段；沒有結果或檢索不可用時明確回報。 | EditorPanel／ChatPanel · A4 逐工具模擬
notes.read | 讀取筆記 | 工作區的檔案面板可選取筆記，中央編輯面板顯示內容。 | 底部「檔案」選取筆記，再切換「編輯」面板查看內容。 | read_note | read_note · 可直接執行 | 筆記開關已啟用，或本輪已取得筆記工具同意；多筆匹配時先請使用者選擇。 回傳實際讀取內容及是否已完整讀完。 | EditorPanel／ChatPanel · A4 逐工具模擬
notes.list-workspace | 列出工作區筆記 | 左側檔案面板的工作區與筆記樹。 | 底部「檔案」面板的工作區與筆記樹。 | list_workspace_notes | list_workspace_notes · 可直接執行 | 僅目前工作區，需筆記授權，最多 100 篇摘要。 受 100 篇上限限制時以 hasMore 明確標示，不虛構續頁。 | EditorPanel／ChatPanel · A4 逐工具模擬
notes.propose-edit | 提出筆記修改 | 錨定筆記的對話面板提出提案後，在提案檢視視窗檢查差異。 | 錨定筆記的「對話」面板提出提案；在提案檢視視窗檢查差異。 | propose_note_edit | propose_note_edit · 需確認後執行 | 筆記開關已啟用，或本輪已取得筆記工具同意；對話必須錨定筆記，可用自然語句描述修改需求，先授權產生差異提案；套用仍需另外確認。 | EditorPanel／ChatPanel · A4 逐工具模擬
web.search | 搜尋網路 | 工作區的對話面板；對話控制列可查看網路開關。 | 切換底部「對話」面板；對話控制列可查看網路開關。 | search_web | search_web · 可直接執行 | 網路開關已啟用，或本輪已取得網路搜尋同意；須有可用 Tavily 憑證。 回傳搜尋來源；沒有結果或失敗時不得宣稱已查證。 | ChatPanel · A4 逐工具模擬
notes.apply-edit | 套用筆記提案 | 提案檢視視窗的差異與套用控制。 | 提案檢視視窗的差異與套用控制。 | apply_note_edit | apply_note_edit · 需確認後執行 | 逐次確認卡明列提案、筆記與版本；批准後重新驗證所有權及版本。 回報實際套用版本；衝突時不寫入並回報。 | EditorPanel／ChatPanel · A4 逐工具模擬
notes.create | 建立筆記 | 左側檔案 → 筆記 → 新增筆記，輸入路徑。重名時請改名。 | 底部檔案 → 筆記 → 新增筆記，輸入路徑。重名時請改名。 | create_note | create_note · 需確認後執行 | 使用者明確指定目標；路徑有效且不存在同名筆記。高度相似候選或索引檢查不完整時須逐次確認。內容限本輪可用來源，不得補造事實。新筆記預設不錨定對話，只有明確要求才錨定目前一般對話。 回報建立後的筆記識別碼、路徑、版本、錨定狀態及相似檢查結果。 | EditorPanel／ChatPanel · A4 逐工具模擬
notes.edit-body | 直接編輯筆記正文 | 中央編輯面板的 Markdown 編輯器。 | 底部「編輯」面板的 Markdown 編輯器。 | 介面 | 手動 · 僅能引導 | Agent 不可略過提案流程直接寫入正文。 Agent 僅可建立提案，不得聲稱已直接修改筆記。 | EditorPanel／ChatPanel · A7 實機
notes.delete | 永久刪除筆記 | 中央編輯 → 筆記操作 → 刪除筆記，核對影響再確認。 | 底部編輯 → 筆記操作 → 刪除筆記，核對影響再確認。 | 介面 | 手動 · 僅能引導 | 此操作不提供 Agent 執行工具。 由使用者在 UI 確認；Agent 不得聲稱已刪除。 | EditorPanel／ChatPanel · A7 實機
workspaces.list | 列出工作區 | 左側檔案面板頂端的工作區選擇器。 | 底部「檔案」面板頂端的工作區選擇器。 | list_workspaces | list_workspaces · 可直接執行 | 每頁最多 50 筆，依 nextCursor 續讀，未讀完須說明清單不完整。 回傳工作區識別碼、名稱、說明、筆記數及續讀狀態；多頁時 Agent 應合併至完整或明確標示部分清單。 | FilesPanel · A4 逐工具模擬
workspaces.create | 建立工作區 | 左側檔案 → 工作區操作 → 建立其他工作區，輸入未使用的名稱。 | 底部檔案 → 工作區操作 → 建立其他工作區，輸入未使用的名稱。 | create_workspace | create_workspace · 需確認後執行 | 使用者明確指定名稱；名稱唯一且符合長度限制。 回報新工作區識別碼與名稱。 | FilesPanel · A4 逐工具模擬
workspaces.update | 編輯工作區 | 左側檔案 → 工作區操作 → 重新命名或編輯說明，確認目標後儲存。 | 底部檔案 → 工作區操作 → 重新命名或編輯說明，確認目標後儲存。 | update_workspace | update_workspace · 需確認後執行 | 使用者明確指定唯一工作區與變更內容。 回報本機儲存後的工作區資料。 | FilesPanel · A4 逐工具模擬
workspaces.delete | 永久刪除工作區 | 左側檔案 → 工作區操作 → 刪除工作區。先備份，再核對影響並確認。 | 底部檔案 → 工作區操作 → 刪除工作區。先備份，再核對影響並確認。 | 介面 | 手動 · 僅能引導 | 此操作不提供 Agent 執行工具。 由使用者在 UI 確認；Agent 不得聲稱已刪除。 | FilesPanel · A7 實機
chat.send | 傳送訊息與取得回答 | 右側對話面板底部的訊息輸入框與傳送控制。 | 底部「對話」面板的訊息輸入框與傳送控制。 | 介面 | 手動 · 僅能引導 | 先在設定 → 供應商憑證設定 OpenRouter，確認模型及網路。 只有實際串流完成才回報回答；拒絕或錯誤會保留訊息並呈現狀態。 | ChatPanel · A7 實機
conversations.list | 列出對話 | 右側對話面板頂端的對話選擇器。 | 底部「對話」面板頂端的對話選擇器。 | list_conversations | list_conversations · 可直接執行 | 需指定工作區，最多 100 筆摘要。 最多回傳 100 個對話摘要並以 hasMore 說明是否受限；不讀取訊息正文。 | ChatPanel · A4 逐工具模擬
conversations.create | 建立對話 | 右側對話 → 新對話，選模型與開關後傳送。 | 底部對話 → 新對話，選模型與開關後傳送。 | create_conversation | create_conversation · 需確認後執行 | 使用者明確指定工作區；不得因建立新筆記而自動錨定。 回報新對話識別碼及實際設定。 | ChatPanel · A4 逐工具模擬
conversations.rename | 重新命名對話 | 右側對話 → 對話操作 → 重新命名對話。錨定對話只能編輯副標題。 | 底部對話 → 對話操作 → 重新命名對話。錨定對話只能編輯副標題。 | update_conversation | update_conversation · 需確認後執行 | 使用者明確指定唯一對話與新標題。 回報本機儲存後的標題。 | ChatPanel · A4 逐工具模擬
conversations.delete | 永久刪除對話 | 右側對話 → 對話操作 → 刪除對話，先匯出再確認。 | 底部對話 → 對話操作 → 刪除對話，先匯出再確認。 | 介面 | 手動 · 僅能引導 | 此操作不提供 Agent 執行工具。 由使用者在 UI 確認；Agent 不得聲稱已刪除。 | ChatPanel · A7 實機
conversations.anchor-subtitle | 編輯錨定筆記副標題 | 右側對話 → 對話操作 → 編輯筆記對話副標題。 | 底部對話 → 對話操作 → 編輯筆記對話副標題。 | update_conversation | update_conversation · 需確認後執行 | 對話必須錨定筆記；副標題欄位與筆記主名稱分離。 回報儲存後的副標題。 | ChatPanel · A4 逐工具模擬
conversations.settings | 設定對話模型與工具 | 右側對話面板的對話控制列與模型選擇器。 | 底部「對話」面板的對話控制列與模型選擇器。 | update_conversation | update_conversation · 需確認後執行 | 使用者明確指定對話及欄位；網路搜尋需有可用憑證。 回報本機儲存的對話設定。 | ChatPanel · A4 逐工具模擬
messages.edit | 編輯使用者訊息 | 對話訊息下方的「編輯」操作與確認視窗。 | 底部「對話」面板中訊息下方的「編輯」操作與確認視窗。 | edit_user_message | edit_user_message · 需確認後執行 | 逐次確認卡列明訊息與影響；批准後重新驗證所有權並檢查處理中請求。 回報儲存結果與重新產生回答的可用狀態。 | ChatPanel · A4 逐工具模擬
messages.rollback | 回退訊息及後續內容 | 對話訊息下方的「回退」操作與確認視窗。 | 底部「對話」面板中訊息下方的「回退」操作與確認視窗。 | rollback_user_message | rollback_user_message · 需確認後執行 | 逐次確認卡列明保留與移除範圍；批准後重新驗證所有權並檢查處理中請求。 回報實際移除範圍；未確認或衝突時不執行。 | ChatPanel · A4 逐工具模擬
messages.retry | 重新產生回答 | 對話回答下方的重新產生控制。 | 底部「對話」面板中回答下方的重新產生控制。 | 介面 | 手動 · 僅能引導 | 訊息屬於指定對話且沒有衝突中的執行請求。 依工具事件與最終訊息回報成功、失敗或未完成。 | ChatPanel · A7 實機
messages.select-variant | 選取回答版本 | 對話回答下方的版本切換控制。 | 底部「對話」面板中回答下方的版本切換控制。 | select_answer_variant | select_answer_variant · 需確認後執行 | 回答版本必須屬於指定訊息與對話，且無生成中的請求。 回報本機確認的選取版本。 | ChatPanel · A4 逐工具模擬
preferences.update | 更新非秘密全域偏好 | 頂欄 → 設定 → 模型與預設或生成偏好 → 儲存偏好，既有對話另行調整。 | 頂欄 → 設定 → 模型與預設或生成偏好 → 儲存偏好，既有對話另行調整。 | update_ai_preferences | update_ai_preferences · 需確認後執行 | 逐次確認卡必須列出每項變更及影響；批准後重新驗證設定。 只在本機成功儲存後回報完成，並列明實際差異。 | SettingsView／IndexSettings · A4 逐工具模擬
settings.credentials | 管理 API 憑證 | 頂欄 → 設定 → 供應商憑證，選 OpenRouter 或 Tavily，在此輸入並按儲存並測試，或刪除已儲存的 Key。測試會連網，Tavily 可能計費。失敗檢查連線和憑證庫。 | 頂欄 → 設定 → 供應商憑證，選 OpenRouter 或 Tavily，在此輸入並按儲存並測試，或刪除已儲存的 Key。測試會連網，Tavily 可能計費。失敗檢查連線和憑證庫。 | 介面 | 手動 · 僅能引導 | 憑證是秘密資料；Agent 不讀取、不輸入、不測試、不刪除。 Agent 只提供導航說明，不宣稱憑證已變更。 | SettingsView／IndexSettings · A7 實機
files.import | 匯入 ZIP | 左側檔案 → 筆記 → 匯入 ZIP → 選檔，核對預覽及衝突，預設略過。附件不會隨筆記匯入。 | 底部檔案 → 筆記 → 匯入 ZIP → 選檔，核對預覽及衝突，預設略過。附件不會隨筆記匯入。 | import_notes | import_notes · 需確認後執行 | 先從匯入 ZIP 預覽交接，逾時重新選檔，確認路徑與衝突。 回報實際新增、略過及失敗數量。 | FilesPanel · A4 逐工具模擬
files.preview-import | 預覽 ZIP 衝突 | 檔案面板的匯入預覽視窗。 | 底部「檔案」面板的匯入預覽視窗。 | preview_import | preview_import · 可直接執行 | 先從匯入 ZIP 建立有效交接，不讀取檔案正文。 回傳實際預覽項目；交接逾時時明確失敗。 | FilesPanel · A4 逐工具模擬
files.import-overwrite | 匯入時覆寫衝突筆記 | 匯入預覽視窗中的衝突清單與取代選項。 | 匯入預覽視窗中的衝突清單與取代選項。 | import_notes | import_notes · 需確認後執行 | 逐次確認卡列明每個將被覆寫的目標與版本；批准後重新驗證工作區及版本。 回報各筆記新增、覆寫、略過或衝突結果。 | FilesPanel · A4 逐工具模擬
files.export | 匯出資料 | 左側檔案 → 筆記 → 匯出筆記或匯出聊天，核對儲存位置。 | 底部檔案 → 筆記 → 匯出筆記或匯出聊天，核對儲存位置。 | export_workspace | export_workspace · 可直接執行 | 需筆記授權，收到下載提示後由使用者儲存。 提供下載動作，不宣稱使用者已點擊或下載完成；模型不取得檔案內容。 | FilesPanel · A4 逐工具模擬
ui.presentation | 調整檢視與本機介面偏好 | 頂欄切換主題；拖曳面板分隔線；編輯面板切換編輯／分割／預覽；面板內使用搜尋與篩選。 | 使用底部「檔案／編輯／對話」導覽；主題位於頂欄／帳戶選單；桌面面板寬度控制不適用。 | 介面 | 手動 · 僅能引導 | 僅變更本機檢視。 提供相應控制位置；不宣稱已替使用者操作介面。 | Topbar／SettingsView · A7 實機
chat.stop | 停止進行中的生成 | 右側對話面板輸入區旁的停止控制。 | 底部「對話」面板輸入區旁的停止控制。 | 介面 | 手動 · 僅能引導 | 停止請求不會回退已保存的訊息或 AI 用量紀錄。 只有 UI 確認停止後才能回報中止；不得推斷資料已回滾。 | ChatPanel · A7 實機

## Logseq 對照

相鄰 logseq-impeller-ai/src/tools.ts 的工具定義已靜態核對，未啟動外掛。下列差異同時適用 Windows 與 Android。

Logseq | 原生現況 | 缺口
--- | --- | ---
web_search | web.search 替代 | Tavily 真實服務未測
semantic_search | notes.search 部分移植 | 本機索引與選用語意檢索，真實向量未測
global_keyword_search | notes.keyword | 字面比對，不做語意擴展
graph_tag_search | notes.tag | 依本機標籤索引
get_page_outline | notes.outline | 支援 ATX 標題
read_target_block | notes.section | 使用版本及行號定位

## 驗收紀錄

- A1 合成混合來源、重載、相同標題、未完成標記、危險網址及 GFM 已測。待驗證窄螢幕捲動、系統瀏覽器、預覽返回、舊版同步與備份相容性。
- A2～A3 以「你能做什麼」「怎麼做」「幫我做」測試目錄查找、條件縮減及拒絕。僅驗證資料與模擬工具，不推論實際模型回答。進階選單與平台差異待 A7 逐按鈕核對。

### A4 逐工具驗證 · 2026-12-29

`native-api.test.ts` 核對 23 個 schema 及新增兩項寫入政策。`native-guide.test.ts` 核對「你能做什麼」「怎麼做」「幫我做」的目錄、平台步驟與不可用條件。`native-agent.test.ts` 模擬 IPC 和本機 API。下列結果區分原生測試與前端模擬，均未使用真實模型。

工具 | 已驗證 | 限制及後續
--- | --- | ---
get_ui_guide | 指南查詢與橋接回傳 | 實機按鈕待核
list_workspaces | 51 筆分兩頁，游標續讀 | 清單異動後可能需重讀
list_conversations、list_workspace_notes | 工作區摘要、筆記清單排除正文 | 超過 100 筆只有 hasMore
read_note | 模擬指定筆記讀取 | 長文續讀待實機
search_notes | Rust 離線範圍、優先序、工具上限與續行 | 未測真實向量
search_web | 模擬原生搜尋、來源與下一輪回答 | 未連 Tavily
create_note | 前端不能直接建立，原生相似度、索引缺漏與確認測試 | 實際模型未測
rename_note | 模擬查找、原生卡、批准或拒絕、回傳與防重送。SQLite 驗證授權、跨區、同名、占用、錨定、Wiki 變更、歷史與待同步 | Wiki 快照限 500 篇及 1 MiB，超限停止
transfer_notes | 模擬複製、取消與重送。SQLite 驗證版本、連結變動、衝突略過、錨定移動與複製、索引 pending、歷史、同步分組及注入錯誤回滾 | 連結影響超過 20 項停止。標題與路徑比對可能漏掉別名或同名改指，未驗證同步往返
propose_note_edit、apply_note_edit | 模擬提案、核准、套用及過期版本拒絕，Rust 核對錨定讀取 | 未生成真實提案
create_workspace、update_workspace、create_conversation、update_conversation、update_ai_preferences | 逐項模擬確認卡與寫入回傳 | 未逐項驗證原生落盤
edit_user_message、rollback_user_message、select_answer_variant | 逐項模擬確認與回傳 | 進行中請求及實機歷史切換待測
preview_import、import_notes | 合成 ZIP 交接、衝突版本、隱藏正文、略過與新增確認、模擬匯入 | 原有 ZIP 逐筆寫入，途中失敗可能部分完成，重新預覽後再試
export_workspace | 模擬產生下載動作 | 未驗證檔案實際儲存

Rust `agent_note_review_round_trip` 使用固定模型回合與模擬橋接，核對無錨定時保留 21 項、原生卡取代偽造目標、核准後工具結果送回下一輪。另測同批多寫入拒絕、工具上限、授權過期與一次性消耗。Windows 測試機未開啟實際介面，Android 未編譯或實機操作。A7 補兩端 UI、舊工具的原生寫入及跨裝置結果。

### A5 逐工具驗證 · 2026-12-29

- native-api.test.ts 核對 27 個 schema 與新增四項唯讀政策。native-guide.test.ts 核對兩端指南、直接使用、需確認、拒絕、無工具。兩檔共 25 項通過，tsc -b 通過。
- Rust agent_retrieval_round_trip 以隔離 SQLite 及固定模型驗證四項未授權拒絕。search_notes_keyword 字面比對含 %，排除跨工作區同文。get_note_outline 排除反引號、波浪號圍欄及縮排程式碼，驗證空大綱、同名與越界。read_note_section 讀取第二個同名標題及子節，截止於同級標題，拒絕錯版、錯行和越界。模擬下一輪收到 [N3] 並引用。
- native_tag_index_tracks_versions_and_keeps_tag_pages 核對 search_notes_by_tag 正名、舊名及大小寫別名。標籤成功查詢測到 SQLite 層，未走完整模型回合。agent_note_review_round_trip 回歸通過。
- 大綱支援行首 1～6 個 # 的 ATX 標題，未涵蓋 Setext 或完整巢狀 Markdown。搜尋、大綱、章節達上限以 truncated 提醒，尚無專用分頁。版本不符需重取大綱。Windows、Android 均未實機操作，未測 Android 編譯或真實模型。

### A6 逐項驗證 · 2026-12-29

項目 | 本輪結果 | 邊界與缺口
--- | --- | ---
batch_move_notes | agent_note_review_round_trip 模擬清單、預覽、批准、拒絕、防重送及下一輪回答。另測過期版本與原生衝突 | 1 至 20 篇，同工作區保留檔名，影響 Wiki 的關聯筆記另列。未測實機大批次
manage_folder | 固定模型驗證建立資料夾的批准、拒絕及防重送。agent_local_constraints 測建立、改名、移動、刪除空目錄、預覽後新增內容拒絕 | 只允許刪空資料夾。非空目錄移動沿用 batch_move，未實機核對複雜目錄及 Wiki
list_note_history、read_note_history | 隔離 SQLite 驗證不同工作區舊版本排除、跨區閱讀拒絕、分頁及多位元文字續讀 | 讀取舊版不還原，未測真實模型選取版本
get_local_status | 驗證向量狀態與本機同步時間，不傳伺服器或資料集識別。五個新工具均測筆記未授權 | 對話用量為已記錄值，可能含估算或缺項。無從判定遠端狀態、備份有效性或衝突
附件及跨對話引用 | shared_file_requires_live_conversation_selection、source_scope_is_live、bounded_utf8 通過 | 限當前對話已選來源與有效共享。未授權查看其他對話訊息
備份、還原、同步、憑證 | 指南及工具邊界核對，未新增代辦。密鑰不在查詢結果 | 兩端手動操作與真實服務未測

### A7 自動化驗收 · 2026-12-29

- native-coverage.test.ts 比對 70 個指南 ID、對應工具、32 個原生基本 schema 名稱、寫入政策及 2 個條件式引用工具。native-guide.test.ts、native-api.test.ts、native-agent.test.ts、markdown-source.test.ts、chat-state.test.ts 與上述測試共 70 項通過。tsc -b 通過。
- cargo test --offline --lib 篩選 native_ai、agent_local_constraints、兩個來源授權測試、歷史分頁、批次移動、空目錄及標籤索引，共 23 項通過。包含模擬回合、拒絕、取消、一次性核准、混合引用、工具預算與同批多寫入阻擋。
- Windows 僅執行主機自動化，未操作桌面程式。Android 未編譯、未上機。逐按鈕位置、核准卡與來源預覽、裝置還原及同步仍待兩端驗收。清單一致性不代表全部工具都已通過原生端到端或真實模型測試。

### 原生操作補充

原生基本工具增至 36 個。作者 Hanson (TinkerPump) 與 GitHub 網址由系統提示提供。主題與設定分頁在本機操作，設定變更仍依各自授權流程。手動上傳、下載和同步共用 manual_sync，核准只開啟視窗。build_semantic_index 在原生端預覽、逐次確認並核對版本與模型。索引點依目前模型及筆記版本判斷。尚未驗證真實模型、費用、雲端傳輸與兩平台實機。
