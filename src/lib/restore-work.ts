// WebView coordination only. Native confirmation and GATE remain authoritative.
export function createRestoreWork() {
  let pending = 0;
  let frozen = false;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());

  async function run<T>(work: () => Promise<T>): Promise<T> {
    if (frozen) throw new Error("還原準備中，暫停本機工作。");
    if (++pending === 1) notify();
    try {
      return await work();
    } finally {
      if (--pending === 0) notify();
    }
  }

  // Never queue requests behind a replacement. Retry preparation once idle.
  async function prepare(blocked: () => boolean) {
    if (frozen || pending || blocked()) return null;
    frozen = true;
    notify();
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      frozen = false;
      notify();
    };
    try {
      // Let already dispatched input and React commits settle before rechecking.
      await new Promise(resolve => setTimeout(resolve, 0));
      if (!blocked()) return { release };
      release();
      return null;
    } catch (error) {
      release();
      throw error;
    }
  }

  return {
    run, prepare,
    busy: () => pending > 0,
    frozen: () => frozen,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }
  };
}

export const restoreWork = createRestoreWork();
