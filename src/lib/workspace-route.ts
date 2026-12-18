export type WorkspaceRoute = { valid: true; workspaceId: string | null } | { valid: false };

export function workspacePath(workspaceId: string | null) {
  return workspaceId ? `/w/${encodeURIComponent(workspaceId)}` : "/";
}

export function parseWorkspacePath(pathname: string): WorkspaceRoute {
  if (pathname === "/") return { valid: true, workspaceId: null };
  const match = /^\/w\/([^/]+)$/.exec(pathname);
  if (!match) return { valid: false };
  try {
    const workspaceId = decodeURIComponent(match[1]!);
    return workspaceId && !workspaceId.includes("/") ? { valid: true, workspaceId } : { valid: false };
  } catch {
    return { valid: false };
  }
}

export function writeWorkspacePath(workspaceId: string | null, mode: "push" | "replace") {
  const history = window.history;
  const currentState = history.state && typeof history.state === "object" ? history.state as Record<string, unknown> : {};
  const index = Number.isSafeInteger(currentState.__impellerWorkspaceIndex)
    ? currentState.__impellerWorkspaceIndex as number : 0;
  const nextIndex = mode === "push" ? index + 1 : index;
  const state = { ...currentState, __impellerWorkspaceIndex: nextIndex };
  const path = workspacePath(workspaceId);
  const url = window.location.pathname === path ? `${path}${window.location.search}${window.location.hash}` : path;
  if (mode === "push") history.pushState(state, "", url);
  else history.replaceState(state, "", url);
  return nextIndex;
}

export function historyWorkspaceIndex(state: unknown) {
  if (!state || typeof state !== "object") return null;
  const index = (state as Record<string, unknown>).__impellerWorkspaceIndex;
  return Number.isSafeInteger(index) && (index as number) >= 0 ? index as number : null;
}
