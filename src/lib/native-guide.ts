import { AGENT_OPERATION_CATALOG, findAgentOperations, sanitizeAgentUIContext, type AgentOperation } from "../../shared/agent-operations";
import { nativeTools, isNativeWriteTool } from "./native-tools";

const entries = [
  ["ui.theme", "切換深色或淺色主題", "頂欄", "頂欄或頭像選單 → 切換為深色主題或切換為淺色主題。只影響本機。", "set_theme"],
  ["settings.open", "開啟設定分頁", "頂欄", "頂欄 → 設定 → 供應商憑證、模型與預設（含生成偏好）、檔案與引用、索引管理或同步。只開啟分頁，憑證請在本機輸入。", "open_settings"],
  ["notes.sync-markers", "筆記同步箭頭 ↑ ↓ 與未讀異動", "檔案", "Windows 左側或 Android 底部開啟檔案 → 筆記。設定 → 同步儲存後，橘色 ↑ 表示本機變更待上傳，從頭像選單手動上傳並確認，可能需要多批。藍色 ↓ 表示下載後未讀，主動開啟該筆記即可清除。自動還原畫面不清除，本機修改優先顯示 ↑。箭頭與索引圓點獨立，無箭頭不保證雲端沒有更新。AI 僅能引導查看。"],
  ["notes.index-status", "筆記圖示的黃點與紅點", "檔案", "筆記圖示右上黃點代表尚未建立語意索引，紅點代表失敗。開啟筆記 → 語意索引，或到設定 → 索引管理。"],

  ["files.move", "批次移動筆記", "檔案", "筆記 → 管理 → 勾選筆記 → 移動 → 選目的地，預覽並確認。可請 AI 將單篇或多篇移到新路徑並保留檔名，預覽後確認。AI 限 20 篇，同名衝突整批取消。", "batch_move_notes"],
  ["history.list", "查詢筆記歷程", "編輯", "筆記操作 → 修改歷程，核對版本與日期。AI 每頁最多 30 筆。", "list_note_history"],
  ["history.read", "閱讀歷史版本", "編輯", "筆記操作 → 修改歷程 → 選版本預覽。AI 只讀舊版，還原須自行確認。", "read_note_history"],
  ["settings.msix", "Windows 自簽 MSIX 安裝與升級", "設定", "僅能引導。GitHub Windows 版使用未簽章 NSIS 安裝檔，核對來源與 SHA256SUMS.txt 後執行，不需匯入憑證。Windows 11 x64 自用 MSIX 版請先儲存草稿，頭像 → 備份全部資料到程式外，關閉舊版。先透過可信來源核對發行者公開 CER 的 SHA-256，再由管理員將 CER 匯入本機電腦的受信任的人，開啟 MSIX 安裝。不要信任來源不明的憑證或分享私鑰。原 NSIS 不會自動移除，同一 Windows 使用者共用資料與授權，請先核對資料。出現私有資料警告時保留各安裝，分別備份，不要重設。Android 使用 APK，不適用 MSIX。"],
  ["settings.device-access", "裝置與授權、檢查同步授權與清除全部本機授權", "設定", "Windows、Android 頂欄 → 設定 → 供應商憑證 → AI 服務與帳號，返回帳號清單後，在裝置與授權按「檢查同步授權」。選「清除此站憑證」或「清除全部本機授權」，核對受影響範圍後在原生視窗確認。全部包含已登記的 AI 連線與自訂端點，Windows 共用授權的安裝也受影響。保留筆記、附件、站點與同步紀錄，未撤銷遠端授權。Android Google Drive 由 Google Play 服務管理，請到 Google 帳戶管理。逐項檢查結果，失敗請重試。頭像 → 同步設定選原站，R2 填新權杖後儲存同步設定，Google Drive 登入並儲存連線。AI 僅能引導，不可代辦或索取密鑰。"],
  ["settings.disconnect", "解除連線與刪除金鑰", "設定", "Windows、Android 頂欄 → 設定 → 供應商憑證 → AI 服務與帳號 → 我的帳號 → 管理 → 解除連線（原有 OpenRouter、Tavily 選刪除金鑰），核對原生提示再確認。Windows 同一使用者共用授權的安裝都受影響。保留筆記與附件，失效的功能連線需手動改選。本機解除未完成請重試。ChatGPT 未確認撤銷請到 ChatGPT 設定解除授權，其他金鑰另至供應商撤銷。解除安裝不保證登出。AI 僅能引導，請勿提供密鑰。"],
  ["settings.custom-ai", "連接 Ollama 與 OpenAI 相容服務", "設定", "Windows、Android 頂欄 → 設定 → 供應商憑證 → AI 服務與帳號 → 新增連線。選 Ollama 或 OpenAI 相容服務，填含 /v1 的網址，可填對話模型、向量模型與版本。Android 連電腦請填電腦區網 IP。只連可信服務，HTTP 未加密。測試並儲存連線 → 功能連線分配用途。對話請選模型，向量請到索引管理 → 語意搜尋 → 套用自訂連線模型。更換權重需更新版本。搜尋另選服務。AI 僅能引導，不要在對話貼金鑰。"],
  ["settings.local-embedding", "離線搜尋與 E5 離線匯入、下載、暫停、修復及移除", "設定", "Windows、Android 頂欄 → 設定 → 索引管理 → 語意搜尋 → 本機語意索引。離線裝置請從發布說明取得指定檔案，複製到裝置後按「離線匯入」，依序選取 tokenizer.json 和 model.onnx。也可按下載模型，確認後約 135 MB，可暫停與接續下載。選用本機 E5 → 啟用語意搜尋 → 開始建立。Android 此頁可勾選只在充電時建立。搜尋與命令輸入文字後按本機語意搜尋，僅搜尋目前工作區。驗證或修復可重新下載損毀檔案。移除模型須手動確認，保留筆記及向量，不自動轉用雲端。雲端對話仍可能收到檢索片段。AI 只能引導模型管理。"],
  ["settings.login-result", "瀏覽器授權後未登入", "設定", "ChatGPT 和 OpenRouter 須手動登入，AI 僅能引導。Android 請在瀏覽器收到回應後 75 秒內切回 App，Windows 請保持程式開啟。回到設定 → 供應商憑證 → AI 服務與帳號等待驗證及儲存。確認我的帳號已列出連線，再到功能連線指定用途。若 App 已重啟且無帳號，請重新登入。不在對話貼回傳網址或金鑰。"],
  ["settings.inventory", "查看或清除指定模型的本機向量", "設定", "Windows、Android 頂欄 → 設定 → 索引管理 → 語意搜尋 → 選工作區 → 本機已儲存的向量。選擇其他目錄模型後，可按「預先建立所選模型索引」，完成再按「套用模型」。切換模型保留舊向量，搜尋只用目前相容的索引。按「清除此組本機向量」後核對原生確認視窗。保留筆記及雲端資料，手動同步可能再次取回，重建可能收費。AI 僅能引導。"],
  ["settings.status", "查詢向量索引、模型、用量與同步紀錄", "對話", "詢問本機狀態。可從頂欄設定 → 索引管理核對向量，按對話底部「用量」核對費用及服務連線。上次同步紀錄不能代表雲端現況。", "get_local_status"],
  ["notes.keyword", "關鍵字搜尋筆記", "對話", "輸入要查的關鍵字，最多五篇，不需向量。也可用頂欄搜尋。", "search_notes_keyword"],
  ["notes.tag", "依標籤搜尋筆記", "對話", "指定標籤正名或別名，最多五篇。可在檔案 → 標籤核對，索引未就緒先到設定重建。", "search_notes_by_tag"],
  ["notes.outline", "取得筆記大綱", "對話", "指定筆記路徑，請 AI 列出前 100 個 Markdown # 標題、行號與版本。無標題可從檔案開啟正文。", "get_note_outline"],
  ["notes.section", "讀取筆記章節", "對話", "先取得大綱，再指定標題行號，含子節最多 8000 字。版本變動重取大綱，也可從檔案開啟正文。", "read_note_section"],
  ["notes.rename", "重新命名、移動路徑", "編輯", "筆記操作 → 重新命名或移動路徑。先儲存，若 Wiki 指向衝突請改用其他名稱。", "rename_note"],
  ["notes.transfer", "跨工作區移轉筆記", "編輯", "筆記操作 → 移至其他工作區 → 選目標 → 確認並移動。檢查錨定對話與連結影響，衝突時取消。跨區複製可在支援工具的對話中提出。", "transfer_notes"],
  ["notes.copy", "另存筆記副本", "編輯", "筆記操作 → 另存草稿副本，使用未占用的路徑。"],
  ["notes.format", "Markdown 格式、復原、重做及預覽", "編輯", "選取正文，用工具列套用標題、粗斜體、引用、程式碼或清單，使用復原、重做與縮排。按儲存或儲存並檢視。衝突先另存草稿副本。"],
  ["notes.wiki", "Wiki 連結、別名、反向連結與標籤", "編輯", "輸入 [[筆記名稱]]，儲存並檢視後點連結。同名請選路徑。展開連結與標籤查看反向連結或新增標籤。"],
  ["notes.history", "修改歷程與還原版本", "編輯", "先儲存，再開筆記操作 → 修改歷程，選版本核對內容後確認還原。AI 可查詢與閱讀，不能代為還原。過期時重新開啟歷程。"],
  ["files.folder", "管理資料夾與路徑", "檔案", "筆記 → 新增路徑，可用 / 分層。也可請 AI 建立資料夾並核對預覽。管理 → 勾選資料夾 → 移動、改名或刪除。手動刪除會刪除內含筆記，AI 只可刪空目錄。", "manage_folder"],
  ["files.batch", "批次移動、改名、匯出、標籤、索引、刪除", "檔案", "筆記 → 管理，勾選筆記或資料夾。移動先預覽再確認移動。匯出保留路徑，標籤可新增或移除，索引可選本機或付費向量。批次索引視窗會顯示進度條。本機重建只顯示處理中，向量經系統確認後顯示已處理篇數與本次需處理總數，補齊模式略過已有有效向量的筆記。先儲存並核對隱藏選項，刪除無法復原。"],
  ["files.tags", "搜尋標籤、管理別名與合併", "檔案", "標籤 → 搜尋正名或別名 → 選取查看引用。依目前標籤頁可用選單操作，索引異常先重建。"],
  ["files.search", "搜尋筆記與動作、篩選", "頂欄", "搜尋 → 輸入關鍵字 → 選結果。也可在檔案面板輸入 #標籤 篩選，無結果先核對工作區。"],
  ["files.attach", "匯入附件與跨對話引用", "對話", "附件 → 選檔；用來源搜尋、加入或移除明確引用的筆記及檔案。待下載或超限時檢查同步和設定 → 檔案與引用。送出前檢查會提供給模型的資料。"],
  ["files.manage", "檔案共享、匯出與刪除", "檔案", "檔案分頁 → 重新命名檔案、另存副本、刪除檔案或勾選全域共享。關閉全域共享會移除跨區引用，刪除會使引用失效。待下載請先手動下載。"],
  ["references.list", "列出本對話引用", "對話", "來源 → 檢查目前引用。未加入請先選取來源。", "list_referenced_sources"],
  ["references.read", "分段閱讀已引用文字", "對話", "來源 → 選取文字檔案或筆記後提問。來源異動時重新選取。", "read_referenced_source"],
  ["messages.links", "訊息 Markdown、網址與來源引用", "對話", "點 [[筆記]]、[N1]、[W1]、唯一來源標題或下方來源卡。筆記預覽關閉即返回，網址以外部瀏覽器開啟。失效請核對工作區。"],
  ["messages.inspect", "複製、推理、工具紀錄、用量與費用", "對話", "展開回答的推理或工具紀錄，歷史回答僅能讀取已保存的推理。等待生成結束後，按「重新產生」新增回答版本，用回答旁的箭頭切換版本。「編輯」或「回退」須先確認，會刪除該問題的舊回答與後續訊息，已發生的用量仍保留。訊息下方可複製原文、查看用量，按對話底部「用量」查看輸入、輸出、快取、各供應商費用及目前服務連線。使用 ChatGPT 方案時可按「管理 ChatGPT 用量」開啟瀏覽器。未提供用量時無法確定實際費用。"],
  ["messages.approve", "本輪授權、確認與拒絕操作", "對話", "核對範圍後選允許本輪使用或本輪拒絕。寫入另展開檢視完整變更與影響，按確認並執行或拒絕操作。逾時需重新提出。"],
  ["chat.export", "匯出對話或移動對話", "對話", "對話操作 → 匯出 Markdown、匯出 JSON（原始資料）或移至其他工作區。先等待生成結束。Windows 和 Android 匯出時選擇儲存位置，取消不會存檔。移動前核對目標工作區，固定對話會連同筆記移動，先移除不相容的來源。"],
  ["settings.vectors", "建立向量索引與暫停接續", "頂欄", "設定 → 索引管理 → 語意搜尋，選工作區與模型，啟用語意搜尋後按開始建立，可暫停、接續建立或重試並接續。開關和模型跨工作區共用，會向指定索引服務傳送文字，可能收費。檔案中強制重建中斷時，重選同一批未變更的筆記及原連線與模型，再次確認才會接續。強制重建會暫存新向量，全部驗證成功才切換。", "build_semantic_index"],
  ["history.clean", "釘選版本與清理歷程", "編輯", "筆記操作 → 修改歷程 → 預覽 → 釘選版本或取消釘選。單篇可預覽清理。工作區整理在設定 → 索引管理 → 筆記歷史 → 筆記歷史版本 → 統計容量並預覽。永久移除前先備份。"],
  ["sync.vectors", "同步語意向量", "頂欄", "設定 → 同步 → 勾選同步語意向量 → 儲存同步設定，之後手動上傳或下載。服務端可讀取，取消勾選不刪除已上傳快取。"],
  ["settings.index", "重建索引、語意向量模型與歷史保留", "頂欄", "設定 → 索引管理，選擇語意搜尋、本機索引或筆記歷史及工作區。重建本機索引可離線。語意搜尋可選本機 E5 或設定索引連線，核對模型與費用。筆記歷史區調整保留策略前先備份。"],
  ["settings.files", "附件大小與引用限制", "頂欄", "設定 → 檔案與引用，檢查上限再儲存，超限請縮小檔案。"],
  ["settings.models", "模型目錄、預設模型、工具開關與生成偏好", "頂欄", "設定 → 模型與預設，搜尋模型、調整新對話預設。同頁切到「生成偏好」可調整回答參數與指示，儲存後核對。目錄失敗請檢查網路。"],
  ["data.backup", "備份全部資料", "頂欄", "頭像 → 備份全部資料，選擇安全位置儲存。取消或空間不足時重新備份，請另行保存憑證。升級 Impeller Pages 前先備份到應用程式外。Windows 結束舊版後首次啟動，若只有舊版 Impeller AI 資料目錄會自動複製。若 Windows 版提示有 MSIX 私有資料，請保留原安裝，分別從原版用「頭像 → 備份全部資料」存到不同檔案，核對內容前勿重設、移除或覆蓋。Android 不同套件需在新程式預覽備份檔、核對後還原。保留舊版直到確認資料完整，必要時重新登入。AI 只能引導遷移。"],
  ["data.restore", "預覽備份與還原全部資料", "頂欄", "先備份現況，再從頭像 → 預覽備份檔 → 選檔 → 還原全部資料…，核對覆蓋範圍再確認。檢查失敗請停止。"],
  ...(import.meta.env.DEV ? [["sync.simulation", "開發版多站同步演練", "頂欄", "Windows、Android 開發版在頭像 → 同步設定 → 開發版多站同步演練。僅用暫存合成資料。新增模擬站填虛構帳號及位置。管理連線可逐站勾選同步語意向量，手動上傳後可選建立模擬站基準或預覽模擬站整併，再依提示確認。管理連線亦可改名、撤銷或重新授權、模擬離線、模擬遠端新增、預覽切換或停用主站、移除備援。至少兩站已授權並全站送達後，可在管理連線核對並回收重播資料。之後可直接手動上傳到空白新站。新增合成筆記後勾選上傳站並手動上傳，失敗可按「只重試未完成站」。單選來源後手動下載。依原生提示確認，傳輸中可取消同步。AI 僅引導。"] as const] : []),
  ["sync.drive", "Google Drive、Google 雲端硬碟與 OneDrive 同步", "頂欄", "頭像 → 同步設定 → 同步連線可查看支援的後端。Windows 和 Android 提供 Google Drive（測試），僅限獲准的測試帳號。OneDrive 暫未開放。灰色選項目前不可用。填入相同資料集 ID，僅首台勾選建立，其他裝置可輸入 Google 配對碼核對。Windows 切換 Google Cloud 專案前先備份。若提示舊專案連線，保留舊站，在新版新增連線並沿用資料集 ID，確認新站後只從最新裝置手動上傳。若本機已有同步紀錄卻查不到原配對資料，請停止建立並核對帳號、資料集與版本所用的 Google Cloud 專案，勿刪除或重建。按「登入並儲存連線」，Android 的 Google Drive 透過 Google Play 服務選擇帳號，手動同步或管理時請選同一帳號，選錯會停止。其餘使用系統瀏覽器。從頭像手動上傳或下載。Google Drive 分批上傳時，待傳項目清空後才批次同步向量。向量階段按「停止本站向量同步」保留已完成資料並繼續其他站，「取消同步」則停止整次操作。下次手動同步會核對已完成批次。新版可讀舊單篇向量，舊版無法重用新向量包。雲端請求數包含查詢與驗證，並非完成筆數。維護站可建立同步基準或新增壓縮副本，保留原件並增加用量。連線可預覽切換主站，移除不會撤銷雲端授權。AI 無法代為登入或同步，請勿傳送密碼或權杖。已設定 Cloudflare R2 時可從頭像手動上傳或下載。勿將 Impeller.sync 放入雲端同步目錄。"],
  ["sync.folder", "本機資料夾同步", "頂欄", "Windows 同步設定已隱藏本機資料夾同步，無法新增此類連線。既有封存保留，可改用 Cloudflare R2 或 Google Drive。AI 無法代為同步。"],
  ["sync.cleanup", "預覽清理未引用的初始化分塊與孤立分塊", "頂欄", "Windows、Android 在頭像 → 同步設定 → 選擇 R2 或 Google Drive 連線 → 進階修復 → 預覽清理未引用的初始化分塊。僅限本版起在此裝置重新準備時放棄的分塊，須先完成新快照發布。R2 需要更新專用 Worker。確認連線查驗後查看數量與大小，可能產生流量費用。每次須再次於原生視窗確認才會永久刪除，可取消。清理中斷請重新預覽。無法驗證、起始清單已封存或整併時可能無法清理。AI 僅能引導，不能代為刪除。"],
  ["sync.setup", "同步設定與裝置憑證", "頂欄", "頭像 → 同步設定，首台使用本機資料集 ID 上傳，第二台須空白，填入相同 ID 後下載。Windows、Android 在同步連線選新增連線，後端選 Cloudflare R2，首站為主站，其他為備援。不同站用不同 Worker，勿重複指向同一儲存桶。選既有站可改連線名稱、更新權杖。新增空白站後選取該站手動上傳，系統會從本機準備資料。中斷後再次手動上傳。若要放棄未發布的進度，在進階修復按「重新準備未完成的初始化」，核對後再手動上傳。完整舊站可用「核對舊站歷史」修復。請先從其他裝置或備份補齊缺少的附件。原主站永久失效時，已從本機快照建立的備援可按「原主站失效時接管」，依原生提示核對。接管後原站暫停同步，其他裝置未傳回的變更需另行備份比對。AI 僅引導。先補齊附件，完成兩站同步後按預覽切換主站或預覽停用主站，核對並確認。確認時回讀附件，可能增加流量。移除備援保留遠端資料。初次設定有誤可按移除未同步主站，已有同步紀錄須先切換或停用。核對伺服器，每台分別輸入裝置權杖並儲存同步設定。不可在聊天提供密鑰。"],
  ["sync.manual", "手動上傳、下載與衝突處理", "頂欄", "先儲存並設定同步。Windows、Android 頭像 → 手動上傳或手動下載。核對主站與資料集，可複選上傳，記住全部取消。未選主站不連線至主站。下載每次開啟預選主站，確認審閱來源與資料集。按開始，每站確認一次後連續分批上傳，可取消並保留已確認批次。勾選主站會先比對下載，主站衝突暫停後續上傳。備援遇未知更新請單選該站下載。可按「只重試未完成站」。AI 經核准僅開啟視窗，不代按。逐項比較差異、選擇保留版本再確認，雲端移動與本機正文編輯衝突時，核對來源、目的工作區與錨定對話。「保留本機」保留原位置與本機內容，「採用雲端」一起移動並採用雲端內容。檢視摘要後確認，無法判斷選「稍後處理」。", "manual_sync"],
  ["sync.maintenance", "建立同步基準、整併同步包與雲端運算加速", "頂欄", "Windows、Android 的 Cloudflare R2 連線皆可從頭像 → 同步設定 → 啟用雲端運算加速 → 儲存同步設定。既有站預設開，新站預設關，只影響本機此站。開啟消耗 Worker CPU，可能收費；關閉需新版 Worker，本機整併與解壓可能增加耗電與流量。切換後重新預覽，基準仍由本機建立。AI 只能引導設定，不代為同步。頭像 → 手動上傳 → 同步維護 → 選維護站 → 建立雲端同步基準或預覽雲端同步包整併。確認所有裝置狀態與備份後才確認整併並回收舊物件。失敗先停止。"],
  ["ui.profile", "個人資料、使用者名稱與頭像", "頂欄", "右上頭像 → 個人資料。輸入名稱、選擇頭像、更換頭像或移除頭像，確認預覽後按儲存個人資料。還原預設後儲存，對話恢復顯示「你」。名稱與頭像隨偏好手動同步，包含於備份。兩端同時修改需比較後一併選擇，不影響登入。AI 僅能引導。"],
  ["ui.developer", "開發者本人身分驗證 Hanson TinkerPump GitHub", "頂欄", "右上頭像 → 個人資料 → 開發者身分驗證 → 驗證開發者身分。僅限作者。開啟 GitHub Gist，以作者帳號建立只有一次性驗證碼的 Secret Gist，10 分鐘內貼回網址並按確認驗證。完成後可刪除 Gist。未驗證時不推斷使用者身分。驗證成功後會告知對話模型，限此裝置，無固定期限，清除本機資料後需重新驗證，可按移除驗證。不增加權限，AI 不能代驗，請勿在對話提供驗證碼。"],
  ["ui.about", "關於 Impeller Pages、版本、GitHub、授權與 Ko-fi 支持開發", "頂欄", "右上頭像 → 關於 Impeller Pages。離線可看版本、MIT License 及第三方授權，可搜尋套件。GitHub 和在 Ko-fi 支持開發會開啟系統瀏覽器，需網路。支持開發不會增加 AI 額度，AI 不能代付。"],
  ["ui.network", "已連線、離線與跨平台應用身分", "頂欄", "按已連線或離線開啟供應商憑證。窄螢幕從設定 → 供應商憑證進入。同步請用右上頭像 → 同步設定。裝置網路不代表登入或同步成功。兩平台使用同一 OpenRouter 應用名稱及網址，可能出現公開統計。各裝置分別登入，服務可能分列工作階段。不要在對話中提供密鑰。"],
  ["ui.navigation", "介面導覽與操作指南", "頂欄", "建立工作區右側 → 操作指南，或從首頁「你的工作區」按操作指南，可離線搜尋。設定底部「取消」還原各分頁未儲存的偏好，「儲存偏好」一次儲存。已儲存的連線不受影響。左上返回工作區或返回首頁，點 Logo 回首頁。窄畫面從右上頭像開啟設定、切換主題。Windows 使用檔案、編輯、對話面板，Android 使用底部導覽。", "get_ui_guide"]
] as const;

const positions: Record<string, string> = { 檔案: "左側", 編輯: "中央", 對話: "右側", 頂欄: "" };
const local: AgentOperation[] = entries.map(([id, action, area, steps, toolName]) => ({
  id, area, action, toolName, intent: action, target: area, mode: toolName ? (isNativeWriteTool(toolName) ? "confirm" : "agent") : "ui-guide",
  status: toolName ? "available" : "excluded", scope: "本機", result: steps,
  preconditions: toolName === "manual_sync" ? "使用者核准後，AI 只開啟手動視窗。勾選主站時先比對下載再連續分批上傳，仍須手動按開始並確認。"
    : toolName === "build_semantic_index" ? "需筆記授權、啟用語意搜尋與有效索引連線。逐次核對工作區、路徑、模型和費用。一次最多 500 篇，只補缺少的向量。"
    : toolName === "manage_folder" || toolName === "batch_move_notes"
    ? "限目前工作區，需筆記授權，逐次核對預覽並確認。最多 20 篇，資料夾最多 50 個明確目錄。"
    : ["history.list", "history.read", "settings.status", "notes.keyword", "notes.tag", "notes.outline", "notes.section"].includes(id)
    ? "限目前工作區，模型須支援工具並有筆記授權。"
    : id === "notes.rename" ? "限目前工作區唯一、未錨定筆記。逐次確認版本與路徑，不能改變 Wiki 指向。"
    : id === "notes.transfer" ? "從目前工作區選 1 至 20 篇，確認目的、版本、衝突及連結影響。衝突略過，移動會帶走錨定對話，移動目前對話後本輪結束，複製只複製筆記。"
    : "請先核對操作目標。", desktop: positions[area] + area + " → " + steps,
  android: id==="sync.folder" ? "Android 尚未開放本機資料夾同步，可使用 Cloudflare R2 或本機備份。AI 無法代為同步。" : (area === "頂欄" ? "" : "底部") + area + " → " + steps
}));
const requirements: Record<string, string> = {
  "notes.propose-edit": "在錨定對話直接描述想調整的內容。先授權產生提案，檢視差異後另外套用。",
  "ui.presentation": "僅變更本機檢視。",
  "notes.list-workspace": "僅目前工作區，需筆記授權，最多 100 篇摘要。",
  "workspaces.list": "每頁最多 50 筆，依 nextCursor 續讀，未讀完須說明清單不完整。",
  "conversations.list": "需指定工作區，最多 100 筆摘要。",
  "chat.send": "先在設定 → 供應商憑證指定對話連線，確認模型及網路。",
  "files.export": "需筆記授權，收到下載提示後由使用者儲存。",
  "files.import": "先從匯入 ZIP 預覽交接，逾時重新選檔，確認路徑與衝突。",
  "files.preview-import": "先從匯入 ZIP 建立有效交接，不讀取檔案正文。"
};
const controls: Record<string, [string, string]> = {
  "workspaces.create": ["檔案", "工作區操作 → 建立其他工作區，輸入未使用的名稱。"],
  "workspaces.update": ["檔案", "工作區操作 → 重新命名或編輯說明，確認目標後儲存。"],
  "workspaces.delete": ["檔案", "工作區操作 → 刪除工作區。先備份，再核對影響並確認。"],
  "notes.create": ["檔案", "筆記 → 新增筆記，輸入路徑。重名時請改名。"],
  "notes.delete": ["編輯", "筆記操作 → 刪除筆記，核對影響再確認。"],
  "conversations.create": ["對話", "新對話，選模型與開關後傳送。"],
  "conversations.rename": ["對話", "對話操作 → 重新命名對話。錨定對話只能編輯副標題。"],
  "conversations.anchor-subtitle": ["對話", "對話操作 → 編輯筆記對話副標題。"],
  "conversations.delete": ["對話", "對話操作 → 刪除對話，先匯出再確認。"],
  "settings.credentials": ["頂欄", "設定 → 供應商憑證 → AI 服務與帳號 → 新增連線。選供應商並輸入連線名稱，使用 OpenRouter 登入、使用 ChatGPT 登入或自行測試並儲存 API Key。ChatGPT 需另行授權方案額度，與 OpenAI API 分開計費。相容模型可使用工具，筆記寫入需逐次確認。ChatGPT 取得更新授權後會自動續期，舊連線請重新登入。方案內搜尋未開放，可另選 Brave 或 Tavily。Brave 和 Tavily 測試會消耗搜尋額度。選擇裝置、工作區或目前對話，再選功能連線。對話與索引獨立，搜尋可跟隨、指定或關閉。功能連線指定 ChatGPT 後，新對話到設定 → 模型與預設選擇預設模型，已有對話在「選擇模型」挑選帳號可用模型。每台裝置須分別登入或輸入金鑰。原有 OpenRouter、Tavily 金鑰在「我的帳號」按「管理」更新或刪除。管理可改名或更新授權。解除 ChatGPT 連線會嘗試撤銷登入授權，未確認成功時請到 ChatGPT 設定解除授權。其他金鑰另至供應商撤銷。帳號管理只能引導，請勿在對話提供密鑰。"],
  "preferences.update": ["頂欄", "設定 → 模型與預設或生成偏好 → 儲存偏好，既有對話另行調整。"],
  "files.export": ["檔案", "筆記 → 匯出筆記或匯出聊天，在 Windows 或 Android 的系統儲存視窗選位置，看到已儲存才算完成。"],
  "files.import": ["檔案", "筆記 → 匯入 ZIP → 選檔，核對預覽及衝突，預設略過。附件不會隨筆記匯入。"]
};
function nativeOperation(op: AgentOperation): AgentOperation {
  const control = controls[op.id];
  const [area, steps] = control ?? ["", ""];
  return {
    ...op,
    ...(op.id === "notes.propose-edit" ? { mode: "confirm" as const, intent: "依上下文提出錨定筆記的修改建議，先徵求授權" } : {}),
    result: op.result.replaceAll("伺服器", "本機").replace("瀏覽器下載", "下載"),
    preconditions: requirements[op.id] ?? op.preconditions,
    desktop: control ? positions[area] + area + " → " + steps : op.desktop.replace("與來源工作區", ""),
    android: control ? (area === "頂欄" ? "" : "底部") + area + " → " + steps : op.android.replace("與來源工作區", "")
  };
}

export const nativeCatalog = [...local, ...AGENT_OPERATION_CATALOG.filter(op => !local.some(row => row.id === op.id))
  .map(nativeOperation)];
export function lookupNative(query: string) {
  return findAgentOperations(query, 5, nativeCatalog);
}

export type GuideState = {
  availableTools?: string[];
  approved?: string[];
  denied?: string[];
  conversation: Record<string, unknown>;
  tavilyConfigured?: boolean;
  fileHandoffId?: string;
  uiContext?: unknown;
};

export function availability(op: AgentOperation, state: GuideState) {
  if (op.id === "sync.drive") return "僅能引導";
  const name = op.toolName;
  if (op.id === "conversations.rename" && state.conversation.note_id) return "目前不可用";
  if (op.id === "conversations.anchor-subtitle" && !state.conversation.note_id) return "目前不可用";
  if (!name) return "僅能引導";
  if (!state.availableTools?.includes(name)) return "目前不可用";
  if (["apply_note_edit", "propose_note_edit"].includes(name) && !state.conversation.note_id) return "目前不可用";
  if (["import_notes", "preview_import"].includes(name) && !state.fileHandoffId) return "目前不可用";
  const cap = name === "list_workspace_notes" ? "notes" : nativeTools[name]?.capability;
  if (cap === "web" && !state.tavilyConfigured) return "目前不可用";
  if (cap === "notes" || cap === "web") {
    if (state.denied?.includes(cap)) return "目前不可用";
    if (!state.approved?.includes(cap) && !state.conversation[cap + "_enabled"]) return "需確認後執行";
  }
  return isNativeWriteTool(name) ? "需確認後執行" : "可直接執行";
}

export function nativeGuide(query: string, state: GuideState) {
  const operations = lookupNative(query).map(op => ({
    id: op.id, action: op.action, mode: availability(op, state), preconditions: op.preconditions,
    Windows: op.desktop, Android: op.android, result: op.result
  }));
  return { operations, currentUiState: sanitizeAgentUIContext(state.uiContext),
    notice: "僅供引導，非授權或執行結果。不可用時說明缺少的工具或前置條件，再教手動步驟。未知時明說。" };
}
