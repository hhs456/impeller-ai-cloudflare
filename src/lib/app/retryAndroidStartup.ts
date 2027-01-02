// Standalone Android WebViews can fail the first bootstrap on cold start.
// Only retry before the workspace is interactive. Never replay a user action.
export function retryAndroidStartup(): boolean {
  try {
    if (!/Android/i.test(navigator.userAgent)) return false;
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (navigation?.type !== "navigate") return false;
    const key = "impeller.android.bootstrap-retried";
    if (sessionStorage.getItem(key)) return false;
    sessionStorage.setItem(key, "1");
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}
