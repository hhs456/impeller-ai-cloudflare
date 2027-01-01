import { invoke } from "@tauri-apps/api/core";

export type SyncConfig = { origin: string; dataset: string; vectors: boolean; acceleration: boolean; lastSync: number | null };
export type CloudSite = { provider?: string; connectionId: string; primary: boolean; selected: boolean; name: string; dataset: string; endpoint: string; pending: number; config: SyncConfig };
export const loadCloudSites = () => invoke<CloudSite[]>("sync_connections");
export const loadSyncSettings = () => invoke<SyncConfig | null>("load_sync_settings");

export const errors: Record<string, string> = {
  googleAccount: "選到其他 Google 帳號，已停止操作。請重試並選擇此連線原本的帳號。",
  googleAuth: "Google 授權或帳號核對失敗。請檢查網路、Google Play 服務、授權及此版本的套件簽章。",
  driveDenied: "Google 未授予存取權。請重新登入並允許使用應用程式資料夾。",
  driveAccount: "登入帳號與此連線不同，請使用原本的帳號。",
  driveAccountRecord: "本機缺少此雲端連線的帳號紀錄，請保留資料並檢查原裝置。",
  driveVaultRead: "無法讀取系統憑證庫。請確認目前 Windows 使用者有權讀取已儲存的憑證。",
  driveVaultWrite: "已核對帳號，但無法寫入系統憑證庫。請檢查 Windows 認證管理員後重新登入。",
  driveNoRefresh: "缺少持續登入所需的憑證，請在同步設定選取連線並重新登入。",
  driveTokenNetwork: "已收到瀏覽器回呼，但無法連到 Google 授權伺服器。請檢查網路或代理設定。",
  driveTokenFormat: "Google 回傳的登入資料不完整，請重新登入。",
  driveTokenRejected: "Google 拒絕權杖請求。請確認此帳號已加入測試名單並重新登入。",
  driveClient: "Google 拒絕應用程式的 OAuth 用戶端設定，請由開發者核對桌面用戶端。",
  driveGrant: "Google 授權碼或登入憑證無效或已過期，請從同步設定重新登入，勿重新整理舊頁面。",
  driveRedirect: "Google 回呼網址與用戶端設定不符，請由開發者核對桌面用戶端。",
  driveRetry: "雲端服務忙碌或已達請求上限，請稍後再試。",
  driveIdentityNetwork: "已取得 Google 授權，但無法連到 Drive 核對帳號。請檢查網路。",
  driveUnauthorized: "Google Drive 未接受登入憑證（401）。請重新登入，若持續失敗請檢查網路代理設定。",
  driveApiDisabled: "Google Drive API 未啟用（SERVICE_DISABLED）。請在 OAuth 用戶端所屬專案啟用 Google Drive API，稍候再試。",
  driveScope: "Google 授權未包含應用程式資料夾（drive.appdata）。請重新登入並允許此權限。",
  drivePolicy: "Google 組織政策限制了 Drive 存取。請聯絡管理員。",
  driveQuota: "Google Drive API 用量已達配額，請待配額恢復後再試。",
  driveIdentityDenied: "Google Drive 拒絕帳號查詢（403），未辨識出具體原因。請核對專案及帳號的存取限制。",
  driveIdentity: "Google Drive 未回傳有效帳號識別碼，已停止連線。",
  driveConfig: "此版本尚未設定平台登入，請使用已配置的版本。",
  driveLegacyProject: "這是舊專案的連線，請保留原紀錄。切換至新專案請新增 Google Drive 連線，沿用原資料集 ID，先確認本機備份。",
  driveWrongProject: "目前授權仍指向原配對資料，已停止建立新站。請核對版本和 Google Cloud 專案。",
  driveRootMissing: "本機有此帳號與資料集的同步紀錄，但目前的 Google Drive 授權查不到原配對資料。若曾更換 Google Cloud 專案，請先確認原專案的存取權。已停止連線，請勿重建或刪除資料。",
  driveDiscovery: "Google Drive 配對資料查詢失敗或結果不唯一。請確認網路和授權，勿重建資料集。",
  driveReserve: "Google Drive 無法預留配對檔案 ID。請確認網路、授權及 API 配額後重試。",
  driveHistory: "Google Drive 無法核對雲端版本紀錄。已停止連線，請保留本機與雲端資料。",
  drive: "無法核對雲端內容。請檢查帳號、資料集、容量及網路，勿重建或刪除舊資料。",
  pair: "查無相符的 Google 配對資料。請核對首台配對碼、帳號與資料集，勿同時建立。",
  callback: "未收到有效的瀏覽器登入回呼，請重新登入。",
  folder: "無法讀寫 Impeller.sync。請檢查原磁碟、目錄權限、可用空間與資料集。請勿刪除或替換封存。",
  used: "此站已有同步紀錄。請先完成同步，再預覽切換或停用主站。",
  alias: "此遠端位置已綁定另一條連線，已停止傳輸。請核對資料夾或 Worker 與儲存桶。",
  location: "遠端位置識別已變更或消失，已停止傳輸。請核對原 Worker 設定，不要沿用舊進度。",
  frozen: "此站已由新主站接管，暫停同步以避免資料分歧。請保留舊站資料及其他裝置備份。",
  replay: "無法核對此站歷史。請先補齊附件，改選空白新站手動上傳，或在進階修復核對完整舊站歷史。",
  duplicate: "同一裝置的各站須使用相同資料集及不同位置。請編輯現有站或核對網址。",
  keyCleanup: "已移除連線，但系統憑證未能清除。請撤銷舊權杖。",
  missingFile: "本機缺少附件，請從有完整附件的站手動下載後重試。",
  storage: "無法讀寫本機同步設定。",
  configuration: "請填入 HTTPS 伺服器來源、資料集 ID 及有效的裝置權杖。",
  scope: "資料集或伺服器不符。只有空白裝置可下載另一個資料集。",
  credential: "無法存取裝置權杖，請到設定重新輸入。",
  cancelled: "已停止同步。本機資料保留，若曾送出上傳請再次同步核對結果。",
  policy: "本機與雲端容量設定不一致。請先下載最新偏好，再確認容量設定。",
  cleanupBlocked: "無法證明可安全清理。請先完成本站快照初始化，確認連線與授權後再預覽。",
  cleanupInterrupted: "清理未完成，部分分塊可能已刪除。請重新預覽剩餘項目。若 R2 起始清單已整併或封存，將保留分塊。",
  bootstrapUpgrade: "此同步站尚未支援從本機初始化。請更新該站的專用 Worker，或使用其他空白同步站。",
  upgrade: "目前同步服務尚未支援容量檢查。請更新專用同步 Worker 後再上傳。",
  capacity: "超過雲端容量上限。請在「檔案」清理大型檔案，或前往「設定 → 檔案與引用」調整上限。本機資料仍保留。",
  packs: "此 Worker 不支援本機整併與解壓。請更新 Worker，或在同步設定手動啟用雲端運算加速。",
  stalePack: "同步包或設定已變更，請重新預覽整併。",
  metrics: "無法確認雲端容量，已暫停新增寫入。請稍後重試。",
  timeout: "連續 60 秒沒有傳輸進度。請確認網路後重試。若整併逾時，可更新 Worker 並關閉雲端運算加速。",
  transport: "連線或驗證失敗。請確認網址、權杖及資料集設定。",
  pending: "尚未取得上傳確認。請再按上傳以對帳。",
  download: "此站有未知變更。請先單選該站手動下載並比較差異。",
  conflict: "版本或相依資料衝突，已停止套用。兩端資料均保留。",
  restore_offline: "還原後的資料集保持離線，目前無法同步。",
  limit: "變更超過單次接收上限，已停止套用。",
  busy: "其他工作正在執行，請稍後再試。"
};

export function siteLocation(site: CloudSite) {
  if (site.provider !== "folder") return site.endpoint;
  try {
    const path = decodeURIComponent(new URL(site.endpoint).pathname);
    return path.slice(1, path.lastIndexOf("/")).replaceAll("/", "\\");
  } catch {
    return site.endpoint;
  }
}
