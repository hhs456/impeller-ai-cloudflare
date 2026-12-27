import type { EditorMode, MobilePanel } from "./types";

export type SavedScrollPosition = { top: number; bottom?: boolean; anchorId?: string; anchorOffset?: number };
export type WorkspaceViewState = {
  version: 1;
  cacheScope: string;
  workspaceId: string;
  noteId: string;
  conversationId: string;
  mobilePanel: MobilePanel;
  editorMode: EditorMode;
  tagTab: "notes" | "tags" | "files";
  collapsedFolders: string[];
  scroll: Record<string, SavedScrollPosition>;
};

const KEY_PREFIX = "impeller.workspace-view.v1";
const mobilePanels = new Set<MobilePanel>(["files", "edit", "chat"]);
const editorModes = new Set<EditorMode>(["edit", "preview", "split"]);

export function emptyWorkspaceViewState(cacheScope: string, workspaceId: string): WorkspaceViewState {
  return { version: 1, cacheScope, workspaceId, noteId: "", conversationId: "", mobilePanel: "edit",
    editorMode: "preview", tagTab: "notes", collapsedFolders: [], scroll: {} };
}

function storageKey(cacheScope: string, workspaceId: string) {
  return `${KEY_PREFIX}:${encodeURIComponent(cacheScope)}:${encodeURIComponent(workspaceId)}`;
}

export function readWorkspaceViewState(cacheScope: string, workspaceId: string): WorkspaceViewState {
  const fallback = emptyWorkspaceViewState(cacheScope, workspaceId);
  try {
    const raw = window.sessionStorage.getItem(storageKey(cacheScope, workspaceId));
    if (!raw) return fallback;
    const value = JSON.parse(raw) as Partial<WorkspaceViewState>;
    if (value.version !== 1 || value.cacheScope !== cacheScope || value.workspaceId !== workspaceId) return fallback;
    const scroll: WorkspaceViewState["scroll"] = {};
    if (value.scroll && typeof value.scroll === "object" && !Array.isArray(value.scroll)) {
      for (const [key, item] of Object.entries(value.scroll).slice(0, 32)) {
        if (!item || typeof item !== "object" || !Number.isFinite(item.top) || item.top < 0) continue;
        const position: SavedScrollPosition = { top: Math.min(item.top, 2_000_000) };
        if (typeof item.bottom === "boolean") position.bottom = item.bottom;
        if (typeof item.anchorId === "string" && item.anchorId.length <= 200) position.anchorId = item.anchorId;
        if (Number.isFinite(item.anchorOffset)) position.anchorOffset = Math.max(-2_000_000, Math.min(2_000_000, item.anchorOffset!));
        scroll[key.slice(0, 240)] = position;
      }
    }
    return {
      ...fallback,
      noteId: typeof value.noteId === "string" && value.noteId.length <= 200 ? value.noteId : "",
      conversationId: typeof value.conversationId === "string" && value.conversationId.length <= 200 ? value.conversationId : "",
      mobilePanel: mobilePanels.has(value.mobilePanel as MobilePanel) ? value.mobilePanel as MobilePanel : fallback.mobilePanel,
      editorMode: editorModes.has(value.editorMode as EditorMode) ? value.editorMode as EditorMode : fallback.editorMode,
      tagTab: value.tagTab === "files" || value.tagTab === "tags" ? value.tagTab : "notes",
      collapsedFolders: Array.isArray(value.collapsedFolders)
        ? value.collapsedFolders.filter((path): path is string => typeof path === "string" && path.length <= 300).slice(0, 300)
        : [],
      scroll
    };
  } catch {
    return fallback;
  }
}

export function writeWorkspaceViewState(state: WorkspaceViewState) {
  try { window.sessionStorage.setItem(storageKey(state.cacheScope, state.workspaceId), JSON.stringify(state)); }
  catch { /* Storage can be disabled or full; view restoration is optional. */ }
}
