import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { restoreDraftBlockers } from "./restore-drafts";
import { restoreWork } from "./restore-work";
import type { AppController } from "./useApp";

function hasActiveWork(app: AppController) {
  return Boolean(app.loading || app.accessBlocked || app.chatLoading || app.chatRequestOwner
    || app.importBusy || app.importPreview || app.tagImportPreview.length || app.agentImportHandoff
    || app.manualMove || app.proposalBusy || app.proposal || app.switchingVariant
    || app.loadingOlder || app.modelLoading || app.searchBusy || app.indexStatusRefreshing || app.exportingConversationIds.size
    || app.tagLoading || app.tagNotesLoading || app.tagTargetsLoading || app.tagTargetNotesLoading);
}

export function useRestorePreparation(app: AppController, preview: object | null, unavailable: boolean) {
  const latest = useRef<((expected: object) => boolean) | null>(null);
  useLayoutEffect(() => {
    latest.current = expected => expected !== preview || unavailable || hasActiveWork(app) || app.hasPendingEdits()
      || restoreDraftBlockers(app, app.bootstrap?.settings.preferences).length > 0;
    return () => { latest.current = null; };
  });
  const frozen = useSyncExternalStore(restoreWork.subscribe, restoreWork.frozen);
  return {
    frozen,
    workPending: hasActiveWork(app),
    // No UI or IPC consumer until process restart is verified. Never release
    // after success or an unknown outcome, even if the preview unmounts.
    prepareRestore: () => restoreWork.prepare(() =>
      !preview || (latest.current?.(preview) ?? true))
  };
}
