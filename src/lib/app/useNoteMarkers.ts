import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { Note } from "../types";

type Markers = Record<string, { direction: "upload" | "download"; revision: string; version: number }>;

export function useNoteMarkers(workspace: string, notes: Note[]) {
  const [markers, setMarkers] = useState<Markers>({});
  const current = useRef<Promise<Markers> | null>(null);
  useEffect(() => {
    if (import.meta.env.MODE !== "native" || !workspace) return;
    const refresh = () => {
      const request = api<Markers>("/api/workspaces/" + encodeURIComponent(workspace) + "/note-markers")
        .catch(() => ({} as Markers));
      current.current = request;
      void request.then(result => { if (current.current === request) setMarkers(result); });
    };
    refresh();
    window.addEventListener("note-markers-changed", refresh);
    return () => {
      current.current = null;
      window.removeEventListener("note-markers-changed", refresh);
    };
  }, [workspace, notes]);

  const markOpened = useCallback(async (note: Note) => {
    const marker = (await current.current)?.[note.id];
    if (marker?.direction !== "download" || marker.version !== note.version) return;
    const result = await api<{read:boolean}>("/api/note-markers", {
      method: "POST", body: JSON.stringify({id:note.id, version:note.version, revision:marker.revision})
    }).catch(() => null);
    if (result?.read) window.dispatchEvent(new Event("note-markers-changed"));
  }, []);
  return { markers, markOpened };
}
