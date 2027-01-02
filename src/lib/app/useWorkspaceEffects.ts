import { useEffect } from "react";
import { api } from "../api";
import { noteTagKey } from "../../../shared/note-markdown";
import type { TagIndexStatus, TagTarget, TagTargetNotesPage, TagTargetResolution, TagTargetsPage, WorkspaceTag,
    WorkspaceTagNote } from "../types";
import { historyWorkspaceIndex, parseWorkspacePath, writeWorkspacePath } from "../workspace-route";
import type { useAppState } from "./useAppState";
import { retryAndroidStartup } from "./retryAndroidStartup";
import { INDEX_RETRY_MS } from "./shared";

export function useWorkspaceEffects(appState: Pick<ReturnType<typeof useAppState>,
    "setOnline" | "loadBootstrap" | "initialRouteResolvedRef" | "setWorkspaceId" |
    "restoreWorkspaceView" | "historyIndexRef" | "refreshModelCatalog" | "setStartupFailed" | "toast" |
    "setLoading" | "workspaceId" | "setWorkspaceTags" | "setTagIndexStatus" | "workspaceIdRef" |
    "setTagLoading" | "tagNoteFingerprint" | "tagRefresh" | "setTagTargets" | "setTagTargetsStatus" |
    "setTagTargetsLoading" | "tagTargetsDisabledWorkspaceRef" | "setTagTargetsEnabled" |
    "setTagTargetNotes" | "setTagTargetNotesStatus" | "setTagTargetNotesHasMore" |
    "setTagTargetNotesCursor" | "tagTargetsEnabled" | "tagTargetsStatus" | "selectedTagTarget" |
    "setSelectedTagTarget" | "setTagTab" | "workspaceTags" | "syncTagDraft" | "setSelectedTagId" |
    "selectedTagId" | "tagDraftTagIdRef" | "selectedTag" | "tagEditVersionRef" | "tagDraftRef" |
    "tagSavedDescriptionRef" | "setTagEditConflict" | "setTagNotes" | "setTagNotesHasMore" |
    "setTagNotesCursor" | "setTagNotesLoading" | "fail" | "tagIndexStatus" | "query" |
    "setTagFilterResult" | "tagChildRecheckRef" | "setTagRefresh" | "setTagTargetNotesLoading" |
    "tagDetailRefresh">) {
  const { setOnline, loadBootstrap, initialRouteResolvedRef, setWorkspaceId, restoreWorkspaceView,
    historyIndexRef, refreshModelCatalog, setStartupFailed, toast, setLoading, workspaceId,
    setWorkspaceTags, setTagIndexStatus, workspaceIdRef, setTagLoading, tagNoteFingerprint, tagRefresh,
    setTagTargets, setTagTargetsStatus, setTagTargetsLoading, tagTargetsDisabledWorkspaceRef,
    setTagTargetsEnabled, setTagTargetNotes, setTagTargetNotesStatus, setTagTargetNotesHasMore,
    setTagTargetNotesCursor, tagTargetsEnabled, tagTargetsStatus, selectedTagTarget,
    setSelectedTagTarget, setTagTab, workspaceTags, syncTagDraft, setSelectedTagId, selectedTagId,
    tagDraftTagIdRef, selectedTag, tagEditVersionRef, tagDraftRef, tagSavedDescriptionRef,
    setTagEditConflict, setTagNotes, setTagNotesHasMore, setTagNotesCursor, setTagNotesLoading, fail,
    tagIndexStatus, query, setTagFilterResult, tagChildRecheckRef, setTagRefresh,
    setTagTargetNotesLoading, tagDetailRefresh } = appState;

  useEffect(() => {
    const updateOnline = () => setOnline(navigator.onLine);
    window.addEventListener("online", updateOnline);
    window.addEventListener("offline", updateOnline);
    let reloading = false;
    void loadBootstrap()
      .then((data) => {
        if (!initialRouteResolvedRef.current) {
          const route = parseWorkspacePath(window.location.pathname);
          const workspace = route.valid && route.workspaceId
            ? data.workspaces.find((item) => item.id === route.workspaceId) : undefined;
          if (workspace) {
            setWorkspaceId(workspace.id);
            restoreWorkspaceView(data, workspace.id);
            historyIndexRef.current = historyWorkspaceIndex(window.history.state) ?? 0;
            writeWorkspacePath(workspace.id, "replace");
          } else {
            setWorkspaceId("");
            historyIndexRef.current = writeWorkspacePath(null, "replace");
          }
          initialRouteResolvedRef.current = true;
        }
        if ((data.settings.credentials.openrouter.available || data.settings.credentials.openrouter.configured)) void refreshModelCatalog();
      })
      .catch((cause: unknown) => {
        reloading = !initialRouteResolvedRef.current && retryAndroidStartup();
        if (reloading) return;
        const message = cause instanceof Error ? cause.message : "載入工作區失敗";
        setStartupFailed(true);
        toast({ tone: "error", title: "載入工作區失敗", detail: message });
      })
      .finally(() => { if (!reloading) setLoading(false); });
    return () => {
      window.removeEventListener("online", updateOnline);
      window.removeEventListener("offline", updateOnline);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!workspaceId) {
      setWorkspaceTags([]);
      setTagIndexStatus({ status: "ready", indexed: 0, total: 0 });
      return;
    }
    if (document.visibilityState !== "visible") return;
    const requestedWorkspaceId = workspaceId;
    let active = true;
    let timer = 0;
    let attempt = 0;
    let firstLoad = true;
    const load = async () => {
      try {
        const result = await api<{ tags: WorkspaceTag[]; index: TagIndexStatus }>(
          `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags`);
        if (!active || workspaceIdRef.current !== requestedWorkspaceId) return;
        setWorkspaceTags(result.tags);
        setTagIndexStatus(result.index);
        if (firstLoad) { firstLoad = false; setTagLoading(false); }
        if (result.index.status !== "ready" && document.visibilityState === "visible") {
          timer = window.setTimeout(() => { if (document.visibilityState === "visible") void load(); }, INDEX_RETRY_MS[Math.min(attempt++, INDEX_RETRY_MS.length - 1)]!);
        }
      } catch {
        if (active && workspaceIdRef.current === requestedWorkspaceId) {
          setTagIndexStatus((current) => ({ ...current, status: "failed" }));
          setTagLoading(false);
          if (document.visibilityState === "visible") {
            timer = window.setTimeout(() => { if (document.visibilityState === "visible") void load(); }, INDEX_RETRY_MS[Math.min(attempt++, INDEX_RETRY_MS.length - 1)]!);
          }
        }
      }
    };
    setTagLoading(true);
    void load();
    return () => { active = false; window.clearTimeout(timer); };
  }, [tagNoteFingerprint, tagRefresh, workspaceId]);

  useEffect(() => {
    if (!workspaceId) {
      setTagTargets([]);
      setTagTargetsStatus({ status: "ready", indexed: 0, total: 0 });
      setTagTargetsLoading(false);
      return;
    }
    if (document.visibilityState !== "visible") return;
    if (tagTargetsDisabledWorkspaceRef.current === workspaceId) {
      setTagTargetsLoading(false);
      return;
    }
    const requestedWorkspaceId = workspaceId;
    let active = true;
    let timer = 0;
    let attempt = 0;
    const load = async () => {
      setTagTargetsLoading(true);
      const collected: TagTarget[] = [];
      let progress = { indexed: 0, total: 0 };
      let cursor = "";
      try {
        do {
          const params = new URLSearchParams({ limit: "100" });
          if (cursor) params.set("cursor", cursor);
          const result = await api<TagTargetsPage>(
            `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tag-targets?${params}`);
          if (!active || workspaceIdRef.current !== requestedWorkspaceId) return;
          if (tagTargetsDisabledWorkspaceRef.current === requestedWorkspaceId) return;
          setTagTargetsEnabled(result.enabled);
          progress = { indexed: result.indexed, total: result.total };
          if (!result.enabled) {
            setTagTargetsStatus({ status: result.status, ...progress });
            tagTargetsDisabledWorkspaceRef.current = requestedWorkspaceId;
            setTagTargets([]);
            setTagTargetNotes([]);
            setTagTargetNotesStatus("pending");
            setTagTargetNotesHasMore(false);
            setTagTargetNotesCursor(null);
            setTagTargetsLoading(false);
            return;
          }
          if (result.status !== "ready") {
            setTagTargetsStatus({ status: result.status, ...progress });
            setTagTargets([]);
            setTagTargetsLoading(false);
            if (document.visibilityState === "visible") timer = window.setTimeout(() => { if (document.visibilityState === "visible") void load(); }, INDEX_RETRY_MS[Math.min(attempt++, INDEX_RETRY_MS.length - 1)]!);
            return;
          }
          collected.push(...result.targets);
          cursor = result.next_cursor ?? "";
        } while (cursor);
        if (!active || workspaceIdRef.current !== requestedWorkspaceId) return;
        setTagTargetsStatus({ status: "ready", ...progress });
        const unique = collected.filter((target, index) => collected.findIndex((item) => item.kind === target.kind && item.id === target.id) === index);
        const noteTargets = unique.filter((target) => target.kind === "note");
        const mergedTagIds = new Set<string>();
        const mergedNotes = noteTargets.map((noteTarget) => {
          const relatedTags = unique.filter((target) => target.kind === "tag" && (
            (noteTarget.admin_tag_ids ?? []).includes(target.id)
            || (target.admin_tag_ids ?? []).some((id) => (noteTarget.admin_tag_ids ?? []).includes(id))));
          relatedTags.forEach((target) => mergedTagIds.add(target.id));
          return { ...noteTarget, admin_tag_ids: [...new Set([...(noteTarget.admin_tag_ids ?? []), ...relatedTags.flatMap((target) => target.admin_tag_ids ?? [])])] };
        });
        const remainingTags = unique.filter((target) => target.kind === "tag" && !mergedTagIds.has(target.id));
        setTagTargets([...mergedNotes, ...remainingTags]);
      } catch {
        if (active && workspaceIdRef.current === requestedWorkspaceId) {
          setTagTargets([]);
          setTagTargetsStatus((current) => ({ ...current, status: "failed" }));
          if (document.visibilityState === "visible") timer = window.setTimeout(() => { if (document.visibilityState === "visible") void load(); }, INDEX_RETRY_MS[Math.min(attempt++, INDEX_RETRY_MS.length - 1)]!);
        }
      } finally {
        if (active && workspaceIdRef.current === requestedWorkspaceId) setTagTargetsLoading(false);
      }
    };
    void load();
    return () => { active = false; window.clearTimeout(timer); };
  }, [tagNoteFingerprint, tagRefresh, workspaceId]);

  useEffect(() => {
    if ((tagTargetsEnabled && tagTargetsStatus.status === "ready") || !selectedTagTarget) return;
    const target = selectedTagTarget;
    setSelectedTagTarget(null);
    if (target.kind === "note") {
      setTagTab("notes");
      return;
    }
    const adminTag = workspaceTags.find((tag) => tag.id === target.id
      || (target.admin_tag_ids ?? []).includes(tag.id));
    if (adminTag) {
      syncTagDraft(adminTag);
      setSelectedTagId(adminTag.id);
    } else {
      setSelectedTagId("");
    }
    setTagTab("tags");
  }, [selectedTagTarget, syncTagDraft, tagTargetsEnabled, tagTargetsStatus.status, workspaceTags]);

  useEffect(() => {
    if (!selectedTagId) {
      if (tagDraftTagIdRef.current) syncTagDraft();
      return;
    }
    if (!selectedTag || selectedTag.id !== selectedTagId) return;
    if (tagDraftTagIdRef.current !== selectedTag.id
      || tagEditVersionRef.current !== selectedTag.version && tagDraftRef.current === tagSavedDescriptionRef.current) {
      syncTagDraft(selectedTag);
    } else if (tagEditVersionRef.current !== selectedTag.version) {
      setTagEditConflict(true);
    }
  }, [selectedTag?.description_md, selectedTag?.id, selectedTag?.version, selectedTagId, syncTagDraft]);

  useEffect(() => {
    if (!workspaceId || !selectedTagId) {
      setTagNotes([]);
      setTagNotesHasMore(false);
      setTagNotesCursor(null);
      return;
    }
    const requestedWorkspaceId = workspaceId;
    const requestedTagId = selectedTagId;
    let active = true;
    setTagNotesLoading(true);
    void api<{ notes: WorkspaceTagNote[]; hasMore: boolean; nextCursor: string | null }>(
      `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(requestedTagId)}/notes`)
      .then((result) => {
        if (!active || workspaceIdRef.current !== requestedWorkspaceId || selectedTagId !== requestedTagId) return;
        setTagNotes(result.notes);
        setTagNotesHasMore(result.hasMore);
        setTagNotesCursor(result.nextCursor);
      })
      .catch((cause) => { if (active) void fail(cause, "載入標籤使用筆記失敗"); })
      .finally(() => { if (active) setTagNotesLoading(false); });
    return () => { active = false; };
  }, [fail, selectedTagId, tagIndexStatus.status, tagRefresh, workspaceId]);

  useEffect(() => {
    const raw = /^#([^\s#]+)$/.exec(query.trim())?.[1];
    const key = raw ? noteTagKey(raw) : null;
    if (!key || !workspaceId || document.visibilityState !== "visible") { setTagFilterResult(null); return; }
    const requestedWorkspaceId = workspaceId;
    let active = true;
    if (!tagTargetsEnabled || tagTargetsStatus.status !== "ready"
      || tagTargetsDisabledWorkspaceRef.current === requestedWorkspaceId) {
      const match = tagIndexStatus.status === "ready" ? workspaceTags.find((tag) =>
        [tag.name, ...tag.aliases].some((name) => noteTagKey(name) === key)) : undefined;
      if (!match) { setTagFilterResult(null); return () => { active = false; }; }
      const requestedTagId = match.id;
      setTagFilterResult({ key, tagId: requestedTagId, status: "pending", ids: null });
      const loadLegacyReferences = async () => {
        const ids = new Set<string>();
        let cursor = "";
        try {
          do {
            const params = new URLSearchParams({ limit: "100" });
            if (cursor) params.set("cursor", cursor);
            const result = await api<{ notes: WorkspaceTagNote[]; hasMore: boolean; nextCursor: string | null }>(
              `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(requestedTagId)}/notes?${params}`);
            if (!active || workspaceIdRef.current !== requestedWorkspaceId) return;
            result.notes.forEach((note) => ids.add(note.id));
            cursor = result.nextCursor ?? "";
            if (!result.hasMore) break;
          } while (cursor);
          if (active && workspaceIdRef.current === requestedWorkspaceId) setTagFilterResult({ key, tagId: requestedTagId, status: "ready", ids });
        } catch {
          if (active && workspaceIdRef.current === requestedWorkspaceId) setTagFilterResult({ key, tagId: requestedTagId, status: "failed", ids: null });
        }
      };
      void loadLegacyReferences();
      return () => { active = false; };
    }
    setTagFilterResult({ key, status: "pending", ids: null });
    const resolve = async () => {
      try {
        const params = new URLSearchParams({ key });
        const result = await api<TagTargetResolution>(
          `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tag-targets/resolve?${params}`);
        if (!active || workspaceIdRef.current !== requestedWorkspaceId) return;
        if (!result.enabled) {
          tagTargetsDisabledWorkspaceRef.current = requestedWorkspaceId;
          setTagTargetsEnabled(false);
          setTagTargets([]);
          setTagTargetNotes([]);
          setTagTargetNotesStatus("pending");
          setTagTargetNotesHasMore(false);
          setTagTargetNotesCursor(null);
          setTagFilterResult(null);
          return;
        }
        if (result.status !== "ready") {
          setTagFilterResult({ key, status: result.status, resolution: result, ids: null });
          const recheckKey = `${requestedWorkspaceId}:${key}:${result.status}`;
          if (tagChildRecheckRef.current !== recheckKey) { tagChildRecheckRef.current = recheckKey; setTagRefresh((value) => value + 1); }
          return;
        }
        const sourceTarget = result.resolution === "note" && result.note
          ? { kind: "note" as const, id: result.note.id }
          : (result.resolution === "tag" || result.resolution === "ambiguous") && result.tag
            ? { kind: "tag" as const, id: result.tag.id } : null;
        if (sourceTarget) {
          const ids = new Set<string>();
          let cursor = "";
          do {
            const page = new URLSearchParams({ limit: "100" });
            if (cursor) page.set("cursor", cursor);
            const references = await api<TagTargetNotesPage>(
              `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tag-targets/${sourceTarget.kind}/${encodeURIComponent(sourceTarget.id)}/notes?${page}`);
            if (!active || workspaceIdRef.current !== requestedWorkspaceId) return;
            if (!references.enabled) {
              tagTargetsDisabledWorkspaceRef.current = requestedWorkspaceId;
              setTagTargetsEnabled(false);
              setTagTargets([]);
              setTagTargetNotes([]);
              setTagTargetNotesStatus("pending");
              setTagTargetNotesHasMore(false);
              setTagTargetNotesCursor(null);
              setTagFilterResult(null);
              return;
            }
            if (references.status !== "ready") {
              setTagFilterResult({ key, status: references.status, resolution: result, ids: null });
              const recheckKey = `${requestedWorkspaceId}:${key}:${references.status}`;
              if (tagChildRecheckRef.current !== recheckKey) { tagChildRecheckRef.current = recheckKey; setTagRefresh((value) => value + 1); }
              return;
            }
            for (const note of references.notes) ids.add(note.id);
            cursor = references.next_cursor ?? "";
          } while (cursor);
          if (active && workspaceIdRef.current === requestedWorkspaceId) setTagFilterResult({ key, status: "ready", resolution: result, ids });
          return;
        }
        if (active && workspaceIdRef.current === requestedWorkspaceId) {
          setTagFilterResult({ key, status: "ready", resolution: result, ids: new Set<string>() });
        }
      } catch {
        if (active && workspaceIdRef.current === requestedWorkspaceId) {
          setTagFilterResult({ key, status: "failed", ids: null });
          const recheckKey = `${requestedWorkspaceId}:${key}:failed`;
          if (tagChildRecheckRef.current !== recheckKey) { tagChildRecheckRef.current = recheckKey; setTagRefresh((value) => value + 1); }
        }
      }
    };
    void resolve();
    return () => { active = false; };
  }, [query, tagIndexStatus.status, tagRefresh, tagTargetsEnabled, tagTargetsStatus.status, workspaceId, workspaceTags]);

  useEffect(() => {
    const target = selectedTagTarget;
    if (!workspaceId || document.visibilityState !== "visible" || !tagTargetsEnabled || tagTargetsStatus.status !== "ready"
      || tagTargetsDisabledWorkspaceRef.current === workspaceId || !target) {
      setTagTargetNotes([]);
      setTagTargetNotesHasMore(false);
      setTagTargetNotesCursor(null);
      setTagTargetNotesStatus("pending");
      setTagTargetNotesLoading(false);
      return;
    }
    const requestedWorkspaceId = workspaceId;
    const requestedTargetKind = target.kind;
    const requestedTargetId = target.id;
    let active = true;
    const load = async () => {
      setTagTargetNotesLoading(true);
      setTagTargetNotes([]);
      setTagTargetNotesStatus("pending");
      setTagTargetNotesHasMore(false);
      setTagTargetNotesCursor(null);
      try {
        const params = new URLSearchParams({ limit: "100" });
        const result = await api<TagTargetNotesPage>(
          `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tag-targets/${requestedTargetKind}/${encodeURIComponent(requestedTargetId)}/notes?${params}`);
        if (!active || workspaceIdRef.current !== requestedWorkspaceId
          || selectedTagTarget?.kind !== requestedTargetKind || selectedTagTarget.id !== requestedTargetId) return;
        if (!result.enabled) {
          tagTargetsDisabledWorkspaceRef.current = requestedWorkspaceId;
          setTagTargetsEnabled(false);
          setTagTargets([]);
          setTagTargetNotes([]);
          setTagTargetNotesStatus("pending");
          setTagTargetNotesHasMore(false);
          setTagTargetNotesCursor(null);
          return;
        }
        setTagTargetNotesStatus(result.status);
        if (result.status !== "ready") {
          setTagTargetNotes([]);
          setTagTargetNotesHasMore(false);
          setTagTargetNotesCursor(null);
          const recheckKey = `usage:${requestedWorkspaceId}:${requestedTargetKind}:${requestedTargetId}:${result.status}`;
          if (tagChildRecheckRef.current !== recheckKey) { tagChildRecheckRef.current = recheckKey; setTagRefresh((value) => value + 1); }
          return;
        }
        setTagTargetNotes(result.notes);
        setTagTargetNotesHasMore(Boolean(result.next_cursor));
        setTagTargetNotesCursor(result.next_cursor);
      } catch {
        if (active && workspaceIdRef.current === requestedWorkspaceId) {
          setTagTargetNotes([]);
          setTagTargetNotesStatus("failed");
          setTagTargetNotesHasMore(false);
          setTagTargetNotesCursor(null);
          const recheckKey = `usage:${requestedWorkspaceId}:${requestedTargetKind}:${requestedTargetId}:failed`;
          if (tagChildRecheckRef.current !== recheckKey) { tagChildRecheckRef.current = recheckKey; setTagRefresh((value) => value + 1); }
        }
      } finally {
        if (active && workspaceIdRef.current === requestedWorkspaceId) setTagTargetNotesLoading(false);
      }
    };
    void load();
    return () => { active = false; };
  }, [selectedTagTarget, tagDetailRefresh, tagTargetsEnabled, tagTargetsStatus.status, workspaceId]);
}
