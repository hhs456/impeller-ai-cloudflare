import type { AppController } from "./useApp";
import type { Preferences } from "./types";

export function preferencesChanged(draft: Preferences, saved: Preferences) {
  return (Object.keys(draft) as (keyof Preferences)[]).some(key => key === "fileLimits"
    ? JSON.stringify(draft.fileLimits) !== JSON.stringify(saved.fileLimits)
    : draft[key] !== saved[key]);
}

type DraftState = Pick<AppController,
  "dirty" | "saveState" | "tagDirty" | "tagSaving" | "tagEditConflict" |
  "settingsDraft" | "settingsBusy" | "credentialKeys" | "credentialBusy" | "chatInput"
>;

// Preview only. An empty list cannot authorize replacement or guarantee idle work.
export function restoreDraftBlockers(app: DraftState, saved?: Preferences) {
  const blockers: string[] = [];
  if (app.dirty || app.saveState !== "saved") blockers.push("筆記");
  if (app.tagDirty || app.tagSaving || app.tagEditConflict) blockers.push("標籤");
  if (!saved || !app.settingsDraft || preferencesChanged(app.settingsDraft, saved)
    || app.settingsBusy || app.credentialBusy || Object.values(app.credentialKeys).some(Boolean)) {
    blockers.push("設定");
  }
  if (app.chatInput.length) blockers.push("聊天");
  return blockers;
}
