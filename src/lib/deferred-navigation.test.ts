import { afterEach, describe, expect, it, vi } from "vitest";
import { clearQueuedNavigation, DOUBLE_CLICK_NAVIGATION_DELAY, queueNavigation } from "./deferred-navigation";
import type { DeferredNavigation } from "./deferred-navigation";

describe("deferred link navigation", () => {
  afterEach(() => vi.useRealTimers());

  it("waits for a finite double-click window before navigating", () => {
    vi.useFakeTimers();
    const pending: { current: DeferredNavigation | null } = { current: null };
    const navigate = vi.fn();
    queueNavigation(pending, "https://example.org/", 1, navigate);

    vi.advanceTimersByTime(DOUBLE_CLICK_NAVIGATION_DELAY - 1);
    expect(navigate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(navigate).toHaveBeenCalledOnce();
    expect(pending.current).toBeNull();
  });

  it("cancels a same-target second click but flushes a different target", () => {
    vi.useFakeTimers();
    const pending: { current: DeferredNavigation | null } = { current: null };
    const first = vi.fn();
    const second = vi.fn();
    queueNavigation(pending, "wiki:Target", 1, first);
    expect(queueNavigation(pending, "wiki:Target", 2, first)).toBe("cancelled");
    vi.advanceTimersByTime(DOUBLE_CLICK_NAVIGATION_DELAY);
    expect(first).not.toHaveBeenCalled();

    queueNavigation(pending, "https://example.org/one", 1, first);
    queueNavigation(pending, "https://example.org/two", 1, second);
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DOUBLE_CLICK_NAVIGATION_DELAY);
    expect(second).toHaveBeenCalledOnce();
  });

  it("clears pending navigation when the editor context changes", () => {
    vi.useFakeTimers();
    const pending: { current: DeferredNavigation | null } = { current: null };
    const navigate = vi.fn();
    queueNavigation(pending, "wiki:Target", 1, navigate);
    clearQueuedNavigation(pending);
    vi.advanceTimersByTime(DOUBLE_CLICK_NAVIGATION_DELAY);

    expect(navigate).not.toHaveBeenCalled();
    expect(pending.current).toBeNull();
  });
});
