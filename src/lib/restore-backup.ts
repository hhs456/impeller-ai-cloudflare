import type { restoreWork } from "./restore-work";

type Prepare = () => ReturnType<typeof restoreWork.prepare>;

// Only a native cancellation or a known pre-commit failure permits more work.
export async function runRestore(prepare: Prepare, restore: () => Promise<unknown>) {
  const hold = await prepare();
  if (!hold) return "blocked";
  try {
    const result = await restore();
    if (result === "restart_required") return "restart";
    if (result !== "cancelled") return "unknown";
    hold.release();
    return "cancelled";
  } catch (error) {
    switch (error) {
      case "preview_expired":
      case "database_busy":
      case "restore_failed":
      case "dialog":
      case "window":
      case "worker":
      case "preview":
      case "busy":
        hold.release();
        return error;
      default:
        return "unknown";
    }
  }
}
