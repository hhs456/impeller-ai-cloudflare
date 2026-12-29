import { invoke } from "@tauri-apps/api/core";

export type SyncConfig = { origin: string; dataset: string; vectors: boolean; acceleration: boolean; lastSync: number | null };
export const loadSyncSettings = () => invoke<SyncConfig | null>("load_sync_settings");

export const errors: Record<string, string> = {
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
  download: "上傳期間雲端又有更新。請重試上傳以比較最新差異。",
  conflict: "版本或相依資料衝突，已停止套用。兩端資料均保留。",
  restore_offline: "還原後的資料集保持離線，目前無法同步。",
  limit: "變更超過單次接收上限，已停止套用。",
  busy: "其他工作正在執行，請稍後再試。"
};
