import { useSyncExternalStore } from "react";
import { restoreWork } from "../lib/restore-work";
import type { useBackupRestore } from "../lib/useBackupRestore";
import { Dialog } from "../ui/overlay";
import { Button } from "../ui/primitives";

export function BackupPreview({ data, blockers, workPending, frozen, close, restore, message }: {
  data: NonNullable<ReturnType<typeof useBackupRestore>["preview"]>;
  blockers: string[];
  workPending: boolean;
  frozen: boolean;
  close: () => void;
  restore?: () => Promise<void>;
  message: string;
}) {
  const busy = useSyncExternalStore(restoreWork.subscribe, restoreWork.busy);
  return (
    <Dialog
      eyebrow="備份預檢通過"
      title="備份檔預覽"
      description={`建立時間 ${new Date(data.createdAt).toLocaleString()} · ${data.bytes.toLocaleString()} 位元組 · Schema ${data.schema}`}
      onClose={close}
      footer={<>
        <Button onClick={close} disabled={frozen} data-autofocus>關閉預覽</Button>
        {restore && <Button variant="danger" disabled={frozen || busy || workPending || blockers.length > 0}
          onClick={() => void restore()}>還原全部資料…</Button>}
      </>}
    >
      <p>{data.workspaces} 個工作區、{data.notes} 篇筆記、{data.conversations} 段對話、{data.messages} 則訊息。</p>
      <p>待確認清單 {data.pending} 筆，其中舊版清單 {data.legacyPending} 筆。</p>
      <p style={{ overflowWrap: "anywhere" }}>SHA-256 <code>{data.sha256}</code></p>
      {message ? <p role="alert">{message}</p>
        : frozen ? <p role="status">等待系統確認或還原中，請勿關閉程式。</p>
        : (busy || workPending) && <p role="status">本機工作尚未結束，請先完成或取消工作。</p>}
      {blockers.length > 0 && <p role="status">還原前請先確認{blockers.join("、")}的儲存狀態，並另存要保留的草稿。關閉預覽不會清除草稿。</p>}
      {!frozen && <p className="dialog-note">檢查通過無法證明檔案來源。{restore
        ? "請只使用可信的備份。系統確認後將取代所有工作區，並先建立本機回復點。完成後須退出並手動重開，資料將保持離線。"
        : "此平台目前僅提供預覽，本機資料未變更。"}</p>}
    </Dialog>
  );
}
