import { useEffect } from "react";
import { api } from "../api";
import { searchCompleteNotes } from "../note-search";
import type { SearchHit } from "../types";
import { NOTE_CACHE_TTL_MS } from "../note-cache";
import type { useAppState } from "./useAppState";
import type { useNoteCache } from "./useNoteCache";
import type { useNoteSaving } from "./useNoteSaving";

export function usePanelEffects(appState: Pick<ReturnType<typeof useAppState>,
    "workspaceId" | "workspaceIdRef" | "tagTargetsDisabledWorkspaceRef" | "setTagNotesLoading" |
    "setTagRefresh" | "setTagTargetNotesLoading" | "noteSyncedAtRef" | "selectedNote" |
    "noteCacheInvalidatedRef" | "invalidatedNoteWorkspacesRef" | "setPaletteOpen" | "paletteOpen" |
    "setSearchHits" | "paletteQuery" | "setSearchBusy" | "canonicalNotes" | "setTagDetailRefresh">,
  noteCache: Pick<ReturnType<typeof useNoteCache>,
    "loadCompleteNotes" | "ensureNotesFresh">,
  noteSaving: Pick<ReturnType<typeof useNoteSaving>,
    "saveNote" | "saveAndView">) {
  const { workspaceId, workspaceIdRef, tagTargetsDisabledWorkspaceRef, setTagNotesLoading, setTagRefresh,
    setTagTargetNotesLoading, noteSyncedAtRef, selectedNote, noteCacheInvalidatedRef,
    invalidatedNoteWorkspacesRef, setPaletteOpen, paletteOpen, setSearchHits, paletteQuery,
    setSearchBusy, canonicalNotes, setTagDetailRefresh } = appState;
  const { loadCompleteNotes, ensureNotesFresh } = noteCache;
  const { saveNote, saveAndView } = noteSaving;

  useEffect(() => {
    if (!paletteOpen || !workspaceId) { if (!paletteOpen) { setSearchHits([]); } return; }
    const term = paletteQuery.trim();
    if (!term) { setSearchHits([]); return; }
    setSearchBusy(true);
    let active = true;
    const timer = window.setTimeout(() => {
      const search = async () => {
        try {
          let complete = canonicalNotes;
          const age = Date.now() - noteSyncedAtRef.current;
          const fresh = Boolean(complete && workspaceIdRef.current === workspaceId
            && !invalidatedNoteWorkspacesRef.current.has(workspaceId) && !noteCacheInvalidatedRef.current
            && age >= 0 && age < NOTE_CACHE_TTL_MS);
          if (complete && !fresh) {
            try { complete = await ensureNotesFresh(workspaceId) ?? complete; }
            catch { /* Use the existing full snapshot and keep its stale/error indicator. */ }
          } else if (!complete) {
            try { complete = await loadCompleteNotes(workspaceId); } catch { /* Fall back to the existing server search. */ }
          }
          const local = complete ? searchCompleteNotes(complete, term) : null;
          if (local !== null) { if (active) setSearchHits(local); return; }
          if (!active || workspaceIdRef.current !== workspaceId) return;
          const result = await api<{ results: SearchHit[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/search?q=${encodeURIComponent(term.slice(0, 100))}`);
          if (active) setSearchHits(result.results);
        } catch {
          if (active) setSearchHits([]);
        } finally { if (active) setSearchBusy(false); }
      };
      void search();
    }, 220);
    return () => { active = false; window.clearTimeout(timer); setSearchBusy(false); };
  }, [canonicalNotes, ensureNotesFresh, loadCompleteNotes, paletteQuery, paletteOpen, workspaceId]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        setTagRefresh((current) => current + 1);
        setTagDetailRefresh((current) => current + 1);
        setTagNotesLoading(false);
        setTagTargetNotesLoading(false);
        return;
      }
      if (workspaceIdRef.current) {
        if (tagTargetsDisabledWorkspaceRef.current === workspaceIdRef.current) tagTargetsDisabledWorkspaceRef.current = "";
        void ensureNotesFresh(workspaceIdRef.current).catch(() => {});
        setTagRefresh((current) => current + 1);
        setTagDetailRefresh((current) => current + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [ensureNotesFresh]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector(".dialog-scrim")) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (workspaceId) setPaletteOpen((current) => !current);
        return;
      }
      const focused = document.activeElement as HTMLElement | null;
      const editor = focused?.closest(".note-editor-panel");
      const center = editor?.closest(".workspace-col-mid");
      if (!center || window.matchMedia?.("(max-width: 940px)").matches && !center.classList.contains("mobile-active")) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        if (!selectedNote) return;
        event.preventDefault();
        if (!event.repeat) void saveNote();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        if (!selectedNote) return;
        event.preventDefault();
        if (!event.repeat) void saveAndView();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [saveAndView, saveNote, selectedNote, workspaceId]);
}
