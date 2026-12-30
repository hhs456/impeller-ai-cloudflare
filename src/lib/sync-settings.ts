import { invoke } from "@tauri-apps/api/core";

export type SyncConfig = { origin: string; dataset: string; vectors: boolean; acceleration: boolean; lastSync: number | null };
export type CloudSite = { provider?: string; connectionId: string; primary: boolean; selected: boolean; name: string; dataset: string; endpoint: string; pending: number; config: SyncConfig };
export const loadCloudSites = () => invoke<CloudSite[]>("sync_connections");
export const loadSyncSettings = () => invoke<SyncConfig | null>("load_sync_settings");

export const errors: Record<string, string> = {
  googleAccount: "選到其他 Google 帳號，已停止操作。請重試並選擇此連線原本的帳號。",
  googleAuth: "Google 授權或帳號核對失敗。請檢查網路、Google Play 服務、授權及此版本的套件簽章。",
  driveConfig: "此版本尚未設定平台登入，請使用已配置的版本。",
  drive: "無法核對雲端內容。請檢查帳號、資料集、容量及網路，勿重建或刪除舊資料。",
  pair: "查無相符的 Google 配對資料。請核對首台配對碼、帳號與資料集，勿同時建立。",
  callback: "未收到有效的瀏覽器登入回呼，請重新登入。",
  folder: "無法讀寫 Impeller.sync。請檢查原磁碟、目錄權限、可用空間與資料集。請勿刪除或替換封存。",
  used: "此站已有同步紀錄。請先完成同步，再預覽切換或停用主站。",
  alias: "此遠端位置已綁定另一條連線，已停止傳輸。請核對資料夾或 Worker 與儲存桶。",
  location: "遠端位置識別已變更或消失，已停止傳輸。請核對原 Worker 設定，不要沿用舊進度。",
  replay: "缺少已確認的舊操作。請到同步設定選完整原站，按「重建重播資料」後再上傳。",
  duplicate: "同一裝置的各站須使用相同資料集及不同位置。請編輯現有站或核對網址。",
  keyCleanup: "已移除連線，但系統憑證未能清除。請撤銷舊權杖。",
  missingFile: "本機缺少附件，請從有完整附件的站手動下載後重試。",
  storage: "無法讀寫本機同步設定。",
  configuration: "請填入 HTTPS 伺服器來源、資料集 ID 及有效的裝置權杖。",
  scope: "資料集或伺服器不符。只有空白裝置可下載另一個資料集。",
  credential: "無法存取裝置權杖，請到設定重新輸入。",
  cancelled: "已停止同步。本機資料保留，若曾送出上傳請再次同步核對結果。",
  policy: "本機與雲端容量設定不一致。請先下載最新偏好，再確認容量設定。",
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
