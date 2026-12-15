export const DOUBLE_CLICK_NAVIGATION_DELAY = 350;

export type DeferredNavigation = {
  timer: number | ReturnType<typeof setTimeout>;
  target: string;
  navigate: () => void;
};

type PendingNavigation = { current: DeferredNavigation | null };

export function queueNavigation(
  pending: PendingNavigation,
  target: string,
  clickDetail: number,
  navigate: () => void
) {
  const previous = pending.current;
  if (previous?.target === target && clickDetail > 1) {
    clearTimeout(previous.timer);
    pending.current = null;
    return "cancelled" as const;
  }
  if (previous) {
    clearTimeout(previous.timer);
    pending.current = null;
    previous.navigate();
  }

  const next: DeferredNavigation = { timer: 0, target, navigate };
  next.timer = setTimeout(() => {
    if (pending.current !== next) return;
    pending.current = null;
    next.navigate();
  }, DOUBLE_CLICK_NAVIGATION_DELAY);
  pending.current = next;
  return "deferred" as const;
}

export function clearQueuedNavigation(pending: PendingNavigation, cancel = clearTimeout) {
  if (pending.current) cancel(pending.current.timer);
  pending.current = null;
}
