import type { FileLimits } from "../lib/types";
import { Button, Field } from "../ui/primitives";

export const defaults: FileLimits = {
  maxDocumentSizeMb: 2, maxImageSizeMb: 10, maxImportFiles: 10,
  maxSourceTokens: 8000, maxSourceImages: 2, r2StorageLimitPercent: 80
};
const fields: [keyof FileLimits, string, number, number][] = [
  ["maxDocumentSizeMb", "文件單檔大小（MB）", 1, 20],
  ["maxImageSizeMb", "圖片單檔大小（MB）", 1, 30],
  ["maxImportFiles", "單次匯入數量", 1, 50],
  ["maxSourceTokens", "每回合來源內容（tokens）", 1000, 64000],
  ["maxSourceImages", "每回合圖片數量", 1, 10],
  ["r2StorageLimitPercent", "R2 免費儲存基準的百分比（%）", 1, 1000]
];
export function invalidLimits(v: FileLimits) {
  return fields.some(([key,, min, max]) => !Number.isInteger(v[key]) || v[key] < min || v[key] > max);
}
export function FileLimitsTab({ value, update, agreed, agree }: {
  value: FileLimits; update: (v: FileLimits) => void;
  agreed: boolean; agree: (v: boolean) => void;
}) {
  const percent = value.r2StorageLimitPercent;
  return <div className="settings-card" style={{ display: "grid", gap: 16 }}>
    <h2>檔案與引用</h2>
    <p className="card-desc">偏好會隨手動同步交換。調低上限不會刪除現有檔案。模型與裝置仍可能限制實際用量。</p>
    {fields.map(([key, label, min, max]) => <Field key={key} label={label} hint={min + " – " + max}>
      <input type="number" aria-label={label} min={min} max={max} step={1} value={value[key] || ""}
        onChange={e => update({ ...value, [key]: Number(e.target.value) })} />
    </Field>)}
    <p>以每月 10 GB-month 為基準，設定容量為 {(percent / 10).toFixed(2)} GB。此處儲存偏好，雲端須另行確認才可提高額度。</p>
    {percent > 80 && percent <= 100 && <p role="status">已接近免費儲存額度，指標延遲可能影響用量判斷。</p>}
    {percent > 100 && <div role="alert">
      <strong>超過免費儲存額度，可能產生費用</strong>
      <p>實際帳單依儲存量、時間、操作次數及 Cloudflare 最新定價計算。容量限制無法保證免費，請自行確認帳號計費與用量。<a href="https://developers.cloudflare.com/r2/pricing/" target="_blank" rel="noreferrer">查看 R2 官方定價</a></p>
      <label><input type="checkbox" checked={agreed} onChange={e => agree(e.target.checked)} />
        我已閱讀說明，同意超過 R2 免費儲存額度，並承擔可能產生的費用。</label>
    </div>}
    <Button onClick={() => update(defaults)}>恢復預設值</Button>
  </div>;
}
