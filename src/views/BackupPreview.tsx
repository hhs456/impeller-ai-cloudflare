import type { useBackupRestore } from "../lib/useBackupRestore";
import { Dialog } from "../ui/overlay";
import { Button } from "../ui/primitives";

export function BackupPreview({ data, blockers, close }: {
  data: NonNullable<ReturnType<typeof useBackupRestore>["preview"]>;
  blockers: string[];
  close: () => void;
}) {
  return (
    <Dialog
      eyebrow="備份預檢通過"
      title="備份檔預覽"
      description={`建立時間 ${new Date(data.createdAt).toLocaleString()} · ${data.bytes.toLocaleString()} 位元組 · Schema ${data.schema}`}
      onClose={close}
      footer={<Button onClick={close} data-autofocus>關閉預覽</Button>}
    >
      <p>{data.workspaces} 個工作區、{data.notes} 篇筆記、{data.conversations} 段對話、{data.messages} 則訊息。</p>
      <p>待確認清單 {data.pending} 筆，其中舊版清單 {data.legacyPending} 筆。</p>
      <p style={{ overflowWrap: "anywhere" }}>SHA-256 <code>{data.sha256}</code></p>
      {blockers.length > 0 && <p role="status">還原前請先確認{blockers.join("、")}的儲存狀態，並另存要保留的草稿。關閉預覽不會清除草稿。</p>}
      <p className="dialog-note">僅檢查格式與資料完整性，無法證明檔案來源。本機資料未變更。</p>
    </Dialog>
  );
}
