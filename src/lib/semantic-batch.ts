export type SemanticStatus = { enabled: boolean; model: string; dimensions?: number | null; total: number; indexed: number };

// SQLite coverage is the cursor. Never retry a paid request automatically.
export async function runSemanticBatch(
  current: SemanticStatus,
  next: () => Promise<SemanticStatus>,
  progress: (status: SemanticStatus) => void,
  paused: () => boolean
) {
  const limit = current.total - current.indexed;
  for (let i = 0; i < limit && current.enabled && current.indexed < current.total && !paused(); i++) {
    const updated = await next();
    progress(updated);
    if (updated.model !== current.model || updated.total !== current.total || updated.indexed <= current.indexed) {
      throw new Error("筆記或模型狀態有變，已停止批次。請檢查進度後再接續。");
    }
    current = updated;
  }
}
