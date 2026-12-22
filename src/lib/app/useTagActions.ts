import { useCallback } from "react";
import { ApiError, api } from "../api";
import { noteTagKey, parseNoteMarkdown } from "../../../shared/note-markdown";
import type { TagRenamePreview, TagTarget, TagTargetNotesPage, TagTargetResolution, WorkspaceTag, WorkspaceTagNote } from "../types";
import type { useAppState } from "./useAppState";
import type { useNoteCache } from "./useNoteCache";
import type { useNoteSaving } from "./useNoteSaving";
import type { useNavigation } from "./useNavigation";

export function useTagActions(appState: Pick<ReturnType<typeof useAppState>,
    "toast" | "workspaceId" | "workspaceIdRef" | "setTagTargets" | "tagTargetsDisabledWorkspaceRef" |
    "setTagTargetsEnabled" | "setTagTargetNotes" | "setTagTargetNotesStatus" |
    "setTagTargetNotesHasMore" | "setTagTargetNotesCursor" | "tagTargetsEnabled" | "tagTargetsStatus" |
    "selectedTagTarget" | "setSelectedTagTarget" | "setTagTab" | "workspaceTags" | "syncTagDraft" |
    "setSelectedTagId" | "selectedTagId" | "tagDraftTagIdRef" | "tagEditVersionRef" |
    "setTagEditConflict" | "setTagNotes" | "setTagNotesHasMore" | "setTagNotesCursor" |
    "setTagNotesLoading" | "fail" | "setTagRefresh" | "setTagTargetNotesLoading" | "noteIdRef" |
    "noteId" | "notes" | "draftRef" | "dialogs" | "tagDirty" | "setMobilePanel" | "setQuery" |
    "setDraft" | "tagEditConflict" | "setTagSaving" | "setTagSearch" | "tagTargets" | "tagNotesHasMore" |
    "tagNotesCursor" | "tagNotesLoading" | "tagTargetNotesHasMore" | "tagTargetNotesCursor" |
    "tagTargetNotesLoading">,
  noteCache: Pick<ReturnType<typeof useNoteCache>,
    "mutateNotes">,
  noteSaving: Pick<ReturnType<typeof useNoteSaving>,
    "guardDraft" | "guardTagDraft" | "requireSaved">,
  navigation: Pick<ReturnType<typeof useNavigation>,
    "selectNote">) {
  const { toast, workspaceId, workspaceIdRef, setTagTargets, tagTargetsDisabledWorkspaceRef,
    setTagTargetsEnabled, setTagTargetNotes, setTagTargetNotesStatus, setTagTargetNotesHasMore,
    setTagTargetNotesCursor, tagTargetsEnabled, tagTargetsStatus, selectedTagTarget,
    setSelectedTagTarget, setTagTab, workspaceTags, syncTagDraft, setSelectedTagId, selectedTagId,
    tagDraftTagIdRef, tagEditVersionRef, setTagEditConflict, setTagNotes, setTagNotesHasMore,
    setTagNotesCursor, setTagNotesLoading, fail, setTagRefresh, setTagTargetNotesLoading, noteIdRef,
    noteId, notes, draftRef, dialogs, tagDirty, setMobilePanel, setQuery, setDraft, tagEditConflict,
    setTagSaving, setTagSearch, tagTargets, tagNotesHasMore, tagNotesCursor, tagNotesLoading,
    tagTargetNotesHasMore, tagTargetNotesCursor, tagTargetNotesLoading } = appState;
  const { mutateNotes } = noteCache;
  const { guardDraft, guardTagDraft, requireSaved } = noteSaving;
  const { selectNote } = navigation;

  const addNoteTag = useCallback(async () => {
    if (!noteId) return;
    const value = await dialogs.prompt({
      title: "新增標籤", label: "標籤名稱", placeholder: "研究", hint: "可使用字母、數字、底線和連字號。"
    });
    if (!value || noteIdRef.current !== noteId) return;
    const label = value.replace(/^#/, "");
    const key = noteTagKey(label);
    if (!key) { toast({ tone: "warning", title: "標籤格式無效" }); return; }
    const body = draftRef.current;
    if (parseNoteMarkdown(body).tags.some((tag) => tag.key === key)) {
      toast({ tone: "warning", title: "這篇筆記已有此標籤" }); return;
    }
    const eol = body.includes("\r\n") ? "\r\n" : "\n";
    const next = `${body}${body ? eol.repeat(/(?:\r?\n){2}$/.test(body) ? 0 : /\n$/.test(body) ? 1 : 2) : ""}#${label}${eol}`;
    if (!parseNoteMarkdown(next).tags.some((tag) => tag.key === key)) {
      toast({ tone: "warning", title: "無法在正文末尾新增標籤", detail: "請先關閉尚未結束的 Markdown 區塊。" }); return;
    }
    setDraft(next);
  }, [dialogs, noteId, setDraft, toast]);

  const createWorkspaceTag = useCallback(async (name: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    if (!requestedWorkspaceId || workspaceIdRef.current !== requestedWorkspaceId) return;
    const noteProceed = await guardDraft();
    if (!noteProceed?.() || !await guardTagDraft() || !noteProceed()) return;
    try {
      const result = await api<{ tag: WorkspaceTag; existing: boolean }>(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags`, {
        method: "POST", body: JSON.stringify({ name })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId || !result.tag) return;
      if (!noteProceed() || !await guardTagDraft() || !noteProceed()) { setTagRefresh((value) => value + 1); return; }
      syncTagDraft(result.tag);
      setTagTab("tags"); setSelectedTagId(result.tag.id); setTagRefresh((value) => value + 1);
      toast({ tone: result.existing ? "info" : "success", title: result.existing ? "名稱已存在" : "標籤頁已建立",
        detail: result.existing ? `已開啟「${result.tag.name}」的既有標籤頁。` : `「${result.tag.name}」目前有 0 篇使用筆記。` });
    } catch (cause) { void fail(cause, "新增標籤頁失敗"); throw cause; }
  }, [fail, guardDraft, guardTagDraft, syncTagDraft, toast]);

  const saveWorkspaceTagDescription = useCallback(async (tagId: string, description: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const tag = workspaceTags.find((item) => item.id === tagId);
    if (!tag) return;
    if (tagEditConflict || tagDraftTagIdRef.current === tagId && tagEditVersionRef.current !== tag.version) {
      setTagEditConflict(true);
      throw new ApiError("標籤頁在編輯期間已更新，請重新載入內容後再儲存。", 409);
    }
    const version = tagDraftTagIdRef.current === tagId ? tagEditVersionRef.current : tag.version;
    setTagSaving(true);
    try {
      await api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}`, {
        method: "PATCH", body: JSON.stringify({ version, description })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId || document.visibilityState !== "visible") return;
      syncTagDraft({ ...tag, description_md: description, version: version + 1 });
      setTagRefresh((value) => value + 1);
      toast({ tone: "success", title: "標籤說明已儲存" });
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) setTagEditConflict(true);
      void fail(cause, "儲存標籤說明失敗"); throw cause;
    } finally { setTagSaving(false); }
  }, [fail, syncTagDraft, tagEditConflict, toast, workspaceTags]);

  const reloadWorkspaceTagDescription = useCallback(async (tagId: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    try {
      const result = await api<{ tag: WorkspaceTag }>(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}`);
      if (workspaceIdRef.current !== requestedWorkspaceId || selectedTagId !== tagId) return;
      syncTagDraft(result.tag);
      setTagRefresh((value) => value + 1);
    } catch (cause) { void fail(cause, "重新載入標籤說明失敗"); }
  }, [fail, selectedTagId, syncTagDraft]);

  const renameWorkspaceTag = useCallback(async (tagId: string, name: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const tag = workspaceTags.find((item) => item.id === tagId);
    if (!tag || !name.trim() || workspaceIdRef.current !== requestedWorkspaceId) return;
    if (tagDirty) { toast({ tone: "warning", title: "請先儲存標籤說明" }); return; }
    name = name.trim();
    try {
      const preview = await api<TagRenamePreview>(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tag.id)}/rename-preview`, {
        method: "POST", body: JSON.stringify({ name })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      const examples = preview.references.slice(0, 8).map((row) => `${row.path}（${row.matched_labels}，${row.occurrences} 次）`).join("\n");
      const confirmed = await dialogs.confirm({ title: `將「${tag.name}」改為「${preview.name.label}」？`,
        description: `會將 ${preview.useCount} 篇筆記映射至相同標籤頁，合計 ${preview.totalOccurrences} 次命中。正文與向量不變；舊名保留為別名。${examples ? `\n\n${examples}${preview.references.length > 8 ? `\n另有 ${preview.references.length - 8} 篇。` : ""}` : "\n目前沒有引用筆記。"}`,
        confirmLabel: "確認改名" });
      if (!confirmed || workspaceIdRef.current !== requestedWorkspaceId) return;
      await api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tag.id)}/rename`, {
        method: "POST", body: JSON.stringify({ version: tag.version, name: preview.name.label,
          expectedReferences: preview.references.map(({ id, version }) => ({ id, version })) })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      setTagRefresh((value) => value + 1);
      toast({ tone: "success", title: "標籤已重新命名", detail: `#${tag.name} 仍可作為別名使用。` });
    } catch (cause) { void fail(cause, "標籤改名失敗"); throw cause; }
  }, [dialogs, fail, tagDirty, toast, workspaceTags]);

  const addWorkspaceTagAlias = useCallback(async (tagId: string, name: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const tag = workspaceTags.find((item) => item.id === tagId);
    if (!tag || !name.trim() || workspaceIdRef.current !== requestedWorkspaceId) return;
    if (tagDirty) { toast({ tone: "warning", title: "請先儲存標籤說明" }); return; }
    try {
      await api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/aliases`, {
        method: "POST", body: JSON.stringify({ version: tag.version, name: name.trim() })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      setTagRefresh((value) => value + 1);
      toast({ tone: "success", title: "標籤別名已儲存" });
    } catch (cause) { void fail(cause, "新增標籤別名失敗"); throw cause; }
  }, [fail, tagDirty, toast, workspaceTags]);

  const removeWorkspaceTagAlias = useCallback(async (tagId: string, name: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const tag = workspaceTags.find((item) => item.id === tagId);
    if (!tag) return;
    if (tagDirty) { toast({ tone: "warning", title: "請先儲存標籤說明" }); return; }
    try {
      const preview = await api<{ references: WorkspaceTagNote[]; tagPageReferences: Array<{ id: string; name: string; occurrences: number }> }>(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/alias-remove-preview`, {
        method: "POST", body: JSON.stringify({ name })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      if (preview.references.length || preview.tagPageReferences.length) {
        const affected = preview.references.slice(0, 6).map((row) => row.path).join("、");
        const taggedBy = preview.tagPageReferences.slice(0, 4).map((row) => `#${row.name}`).join("、");
        toast({ tone: "warning", title: `#${name} 仍有引用`,
          detail: `${preview.references.length} 篇筆記${affected ? `（${affected}${preview.references.length > 6 ? " 等" : ""}）` : ""}；${preview.tagPageReferences.length} 個標籤頁${taggedBy ? `（${taggedBy}${preview.tagPageReferences.length > 4 ? " 等" : ""}）` : ""}。請先移除正文關係或保留別名。` });
        return;
      }
      if (!await dialogs.confirm({ title: `移除別名 #${name}？`, description: "此名稱目前沒有任何筆記引用。移除後不會再映射至此標籤頁。", confirmLabel: "移除別名", tone: "danger" })
        || workspaceIdRef.current !== requestedWorkspaceId) return;
      await api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/alias-remove`, {
        method: "POST", body: JSON.stringify({ version: tag.version, name })
      });
      if (workspaceIdRef.current === requestedWorkspaceId) setTagRefresh((value) => value + 1);
    } catch (cause) { void fail(cause, "移除標籤別名失敗"); throw cause; }
  }, [dialogs, fail, tagDirty, toast, workspaceTags]);

  const rewriteWorkspaceTagAlias = useCallback(async (tagId: string, aliasName: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const tag = workspaceTags.find((item) => item.id === tagId);
    if (!tag || !requireSaved()) return;
    try {
      const preview = await api<{ status: string; tag: WorkspaceTag; alias: string; primary: string; useCount: number;
        totalOccurrences: number; fingerprint: string; changes: Array<{ id: string; path: string; version: number; occurrences: number; diffs: Array<{ before: string; after: string }> }>; unsafe?: Array<{ path: string; occurrences: number }>;
        count?: number }>(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/rewrite-preview`, {
        method: "POST", body: JSON.stringify({ alias: aliasName })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      if (preview.status === "unsafe") {
        const samples = preview.unsafe?.slice(0, 8).map((row) => `${row.path}（${row.occurrences} 次）`).join("、");
        toast({ tone: "warning", title: "有無法安全改寫的位置", detail: `${samples ?? "部分引用"}。不會部分改寫；請保留別名或手動處理。` });
        return;
      }
      if (["limit", "rewrite-limit", "payload-limit"].includes(preview.status)) {
        toast({ tone: "warning", title: "批次改寫超出安全限制", detail: `最多 20 篇、完整快照 500 篇或正文 1 MiB；目前影響 ${preview.count ?? 0} 篇。可保留別名或手動處理。` });
        return;
      }
      if (!preview.useCount) { toast({ tone: "info", title: `沒有需要改寫的 #${aliasName} 引用` }); return; }
      const diff = preview.changes.map((change) => `${change.path}\n${change.diffs.map((row) => `- ${row.before}\n+ ${row.after}`).join("\n")}`).join("\n\n").slice(0, 9000);
      const confirmed = await dialogs.confirm({ title: `將 ${preview.useCount} 篇筆記中的 #${aliasName} 改為 #${preview.primary}？`,
        description: `會改寫 ${preview.totalOccurrences} 個安全命中，並遞增受影響筆記版本與重新排程向量索引。別名會保留。\n\n${diff}${preview.changes.length > 20 ? "\n\n另有未顯示的差異。" : ""}`,
        confirmLabel: "批次改寫" });
      if (!confirmed || workspaceIdRef.current !== requestedWorkspaceId || !requireSaved()) return;
      await mutateNotes([requestedWorkspaceId], () => api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/rewrite`, {
        method: "POST", body: JSON.stringify({ version: tag.version, alias: aliasName, fingerprint: preview.fingerprint })
      }));
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      if (workspaceIdRef.current === requestedWorkspaceId) {
        setTagRefresh((value) => value + 1);
        toast({ tone: "success", title: "標籤引用已改寫", detail: `更新 ${preview.useCount} 篇筆記；#${aliasName} 仍保留為別名。` });
      }
    } catch (cause) { void fail(cause, "批次改寫標籤引用失敗"); throw cause; }
  }, [dialogs, fail, mutateNotes, requireSaved, toast, workspaceTags]);

  const mergeWorkspaceTag = useCallback(async (sourceId: string, targetId: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const source = workspaceTags.find((tag) => tag.id === sourceId);
    const target = workspaceTags.find((tag) => tag.id === targetId);
    if (!source || !target || sourceId === targetId) return;
    if (tagDirty) { toast({ tone: "warning", title: "請先儲存標籤說明" }); return; }
    const descriptionChoice = await dialogs.choose({ eyebrow: "標籤說明", title: "如何處理來源說明？",
      description: "來源頁會保留在合併紀錄中。", options: [
        { id: "keep", path: "保留目標說明" }, { id: "append", path: "將來源說明附加到目標" }
      ] });
    if (!descriptionChoice || workspaceIdRef.current !== requestedWorkspaceId) return;
    try {
      const preview = await api<{ source: WorkspaceTag; target: WorkspaceTag; sourceNames: Array<{ label: string; is_primary: number }>;
        sourceReferences: WorkspaceTagNote[]; targetReferences: WorkspaceTagNote[];
        sourceTagPageReferences: Array<{ id: string; name: string; occurrences: number }>;
        targetTagPageReferences: Array<{ id: string; name: string; occurrences: number }>;
        resultingUseCount: number }>(
        `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(sourceId)}/merge-preview`, {
          method: "POST", body: JSON.stringify({ targetId, appendSourceDescription: descriptionChoice === "append" })
        });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      const confirmed = await dialogs.confirm({ title: `合併「${source.name}」至「${target.name}」？`,
        description: `正名與 ${preview.sourceNames.length - 1} 個別名會保留為目標別名；${preview.resultingUseCount} 篇筆記與 ${preview.sourceTagPageReferences.length} 個標籤頁會連至合併後的標籤。一般筆記正文不會被改寫。`,
        confirmLabel: "合併標籤", tone: "danger" });
      if (!confirmed || workspaceIdRef.current !== requestedWorkspaceId) return;
      await api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(sourceId)}/merge`, {
        method: "POST", body: JSON.stringify({ targetId, sourceVersion: preview.source.version, targetVersion: preview.target.version,
          appendSourceDescription: descriptionChoice === "append",
          sourceReferences: preview.sourceReferences.map(({ id, version }) => ({ id, version })),
          targetReferences: preview.targetReferences.map(({ id, version }) => ({ id, version })) })
      });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      setSelectedTagId(target.id); setTagRefresh((value) => value + 1);
      toast({ tone: "success", title: "標籤已合併", detail: `「${target.name}」的標籤 ID 已保留。` });
    } catch (cause) { void fail(cause, "合併標籤失敗"); throw cause; }
  }, [dialogs, fail, tagDirty, toast, workspaceTags]);

  const deleteWorkspaceTag = useCallback(async (tagId: string) => {
    const requestedWorkspaceId = workspaceIdRef.current;
    const tag = workspaceTags.find((item) => item.id === tagId);
    if (!tag) return;
    if (tagDirty) { toast({ tone: "warning", title: "請先儲存標籤說明" }); return; }
    try {
      const preview = await api<{ references: WorkspaceTagNote[]; tagPageReferences: Array<{ id: string; name: string }>;
        useCount: number; totalOccurrences: number }>(
        `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/delete-preview`, { method: "POST", body: "{}" });
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      if (preview.useCount || preview.tagPageReferences.length) {
        toast({ tone: "warning", title: `「${tag.name}」仍有 ${preview.useCount} 篇使用筆記`,
          detail: `另有 ${preview.tagPageReferences.length} 個標籤頁以此標籤為標籤。先合併或移除關係；刪除不會自動改寫內容。` });
        return;
      }
      if (!await dialogs.confirm({ title: `刪除零引用標籤「${tag.name}」？`, description: "正名與所有別名將移除，標籤 ID 留作刪除紀錄。此操作無法復原。", confirmLabel: "刪除標籤", tone: "danger" })
        || workspaceIdRef.current !== requestedWorkspaceId) return;
      await api(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(tagId)}/delete`, {
        method: "POST", body: JSON.stringify({ version: tag.version })
      });
      if (workspaceIdRef.current === requestedWorkspaceId) {
        setSelectedTagId(""); setTagRefresh((value) => value + 1);
        toast({ tone: "success", title: "標籤頁已刪除" });
      }
    } catch (cause) { void fail(cause, "刪除標籤失敗"); throw cause; }
  }, [dialogs, fail, tagDirty, toast, workspaceTags]);

  const selectTagTarget = useCallback((target: TagTarget) => {
    if (!tagTargetsEnabled || tagTargetsStatus.status !== "ready"
      || tagTargetsDisabledWorkspaceRef.current === workspaceIdRef.current) return;
    void (async () => {
      if (selectedTagTarget?.kind === target.kind && selectedTagTarget.id === target.id) {
        setTagTab(target.kind === "note" ? "notes" : "tags"); setMobilePanel("edit"); return;
      }
      const noteProceed = await guardDraft();
      if (!noteProceed?.() || !await guardTagDraft() || !noteProceed()) return;
      setSelectedTagId("");
      if (target.kind === "note") {
        const note = notes.find((item) => item.id === (target.note?.id ?? target.id));
        if (note && (!await selectNote(note, true) || !noteProceed())) return;
        setSelectedTagTarget(target);
        setTagTab("notes"); setMobilePanel("edit");
        return;
      }
      setSelectedTagTarget(target);
      setTagTab("tags"); setMobilePanel("edit");
    })();
  }, [guardDraft, guardTagDraft, notes, selectNote, selectedTagTarget, tagTargetsEnabled, tagTargetsStatus.status]);

  const selectWorkspaceTag = useCallback((tagId: string) => {
    void (async () => {
      if (tagId === selectedTagId && !selectedTagTarget) { setTagTab("tags"); setMobilePanel("edit"); return; }
      const noteProceed = await guardDraft();
      if (!noteProceed?.() || !await guardTagDraft() || !noteProceed()) return;
      const tag = workspaceTags.find((item) => item.id === tagId);
      if (!tag) return;
      syncTagDraft(tag);
      setSelectedTagTarget(null); setTagTab("tags"); setSelectedTagId(tagId); setMobilePanel("edit");
    })();
  }, [guardDraft, guardTagDraft, selectedTagId, selectedTagTarget, syncTagDraft, workspaceTags]);

  const openLegacyTagByName = useCallback((rawName: string) => {
    const key = noteTagKey(rawName);
    const tag = key && workspaceTags.find((item) => [item.name, ...item.aliases].some((name) => noteTagKey(name) === key));
    if (tag) selectWorkspaceTag(tag.id);
    else {
      setTagTab("tags"); setTagSearch(rawName); setMobilePanel("files");
      toast({ tone: "info", title: `正在尋找標籤 #${rawName}` });
    }
  }, [selectWorkspaceTag, toast, workspaceTags]);

  const openTagByName = useCallback(async (rawName: string) => {
    if (!tagTargetsEnabled || tagTargetsStatus.status !== "ready"
      || tagTargetsDisabledWorkspaceRef.current === workspaceIdRef.current) { openLegacyTagByName(rawName); return; }
    const key = noteTagKey(rawName);
    const requestedWorkspaceId = workspaceIdRef.current;
    if (!key || !requestedWorkspaceId) return;
    try {
      const result = await api<TagTargetResolution>(
        `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tag-targets/resolve?${new URLSearchParams({ key })}`);
      if (workspaceIdRef.current !== requestedWorkspaceId || document.visibilityState !== "visible") return;
      if (!result.enabled) {
        tagTargetsDisabledWorkspaceRef.current = requestedWorkspaceId;
        setTagTargetsEnabled(false);
        setTagTargets([]);
        setTagTargetNotes([]);
        setTagTargetNotesStatus("pending");
        setTagTargetNotesHasMore(false);
        setTagTargetNotesCursor(null);
        openLegacyTagByName(rawName);
        return;
      }
      if (result.status !== "ready") {
        toast({ tone: "info", title: `正在解析 #${rawName}` });
        setTagRefresh((value) => value + 1);
        return;
      }
      if (result.resolution === "note" && result.note) {
        const note = notes.find((item) => item.id === result.note!.id);
        const target = tagTargets.find((item) => item.kind === "note" && item.id === result.note!.id);
        if (target) selectTagTarget(target);
        else if (note) await selectNote(note);
        else {
          setTagTab("notes"); setQuery(`#${rawName}`); setMobilePanel("files");
        }
        return;
      }
      if (result.resolution === "ambiguous") {
        toast({ tone: "warning", title: `#${rawName} 有多個筆記候選`, detail: "不會自動開啟候選筆記；改顯示一般標籤目標。" });
      }
      if ((result.resolution === "tag" || result.resolution === "ambiguous") && result.tag) {
        const target = tagTargets.find((item) => item.kind === "tag" && item.id === result.tag!.id);
        if (target) { selectTagTarget(target); return; }
        const adminTag = workspaceTags.find((item) => item.id === result.tag!.id
          || [item.name, ...item.aliases].some((name) => noteTagKey(name) === key));
        if (adminTag) { selectWorkspaceTag(adminTag.id); return; }
      }
      if (result.resolution === "ambiguous") {
        setTagTab("tags"); setTagSearch(rawName); setMobilePanel("files");
        return;
      }
      setTagTab("tags"); setTagSearch(rawName); setMobilePanel("files");
      toast({ tone: "info", title: `找不到 #${rawName} 的有效目標` });
    } catch (cause) {
      if (document.visibilityState === "visible") { setTagRefresh((value) => value + 1); void fail(cause, `解析 #${rawName} 失敗`); }
    }
  }, [fail, notes, openLegacyTagByName, selectNote, selectTagTarget, selectWorkspaceTag, tagTargets, tagTargetsEnabled,
    tagTargetsStatus.status, toast, workspaceTags]);

  const loadMoreTagNotes = useCallback(async () => {
    if (!workspaceId || !selectedTagId || !tagNotesHasMore || !tagNotesCursor || tagNotesLoading) return;
    const requestedWorkspaceId = workspaceId, requestedTagId = selectedTagId, cursor = tagNotesCursor;
    setTagNotesLoading(true);
    try {
      const params = new URLSearchParams({ cursor });
      const result = await api<{ notes: WorkspaceTagNote[]; hasMore: boolean; nextCursor: string | null }>(
        `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tags/${encodeURIComponent(requestedTagId)}/notes?${params}`);
      if (workspaceIdRef.current !== requestedWorkspaceId || document.visibilityState !== "visible" || selectedTagId !== requestedTagId) return;
      setTagNotes((current) => [...current, ...result.notes.filter((row) => !current.some((item) => item.id === row.id))]);
      setTagNotesHasMore(result.hasMore); setTagNotesCursor(result.nextCursor);
     } catch (cause) { if (workspaceIdRef.current === requestedWorkspaceId && document.visibilityState === "visible") void fail(cause, "載入更多標籤筆記失敗"); }
     finally { if (workspaceIdRef.current === requestedWorkspaceId && document.visibilityState === "visible" && selectedTagId === requestedTagId) setTagNotesLoading(false); }
  }, [fail, selectedTagId, tagNotesCursor, tagNotesHasMore, tagNotesLoading, workspaceId]);

  const openTagNote = useCallback(async (id: string) => {
    const note = notes.find((item) => item.id === id);
    if (note) await selectNote(note);
  }, [notes, selectNote]);

  const loadMoreTagTargetNotes = useCallback(async () => {
    const target = selectedTagTarget;
    if (!workspaceId || !tagTargetsEnabled || tagTargetsStatus.status !== "ready"
      || tagTargetsDisabledWorkspaceRef.current === workspaceId || !target
      || !tagTargetNotesHasMore || !tagTargetNotesCursor || tagTargetNotesLoading) return;
    const requestedWorkspaceId = workspaceId, requestedTargetId = target.id, requestedTargetKind = target.kind, cursor = tagTargetNotesCursor;
    setTagTargetNotesLoading(true);
    try {
      const params = new URLSearchParams({ cursor, limit: "100" });
      const result = await api<TagTargetNotesPage>(
        `/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/tag-targets/${requestedTargetKind}/${encodeURIComponent(requestedTargetId)}/notes?${params}`);
      if (workspaceIdRef.current !== requestedWorkspaceId || document.visibilityState !== "visible" || selectedTagTarget?.kind !== requestedTargetKind
        || selectedTagTarget.id !== requestedTargetId) return;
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
        setTagRefresh((value) => value + 1);
        return;
      }
      setTagTargetNotes((current) => [...current, ...result.notes.filter((row) => !current.some((item) => item.id === row.id))]);
      setTagTargetNotesHasMore(Boolean(result.next_cursor)); setTagTargetNotesCursor(result.next_cursor);
     } catch (cause) { if (workspaceIdRef.current === requestedWorkspaceId && document.visibilityState === "visible") { setTagRefresh((value) => value + 1); void fail(cause, "載入更多使用筆記失敗"); } }
     finally { if (workspaceIdRef.current === requestedWorkspaceId && document.visibilityState === "visible" && selectedTagTarget?.kind === requestedTargetKind
      && selectedTagTarget.id === requestedTargetId) setTagTargetNotesLoading(false); }
  }, [fail, selectedTagTarget, tagTargetNotesCursor, tagTargetNotesHasMore, tagTargetNotesLoading, tagTargetsEnabled,
    tagTargetsStatus.status, workspaceId]);

  return { loadMoreTagTargetNotes, reloadWorkspaceTagDescription, createWorkspaceTag,
    saveWorkspaceTagDescription, renameWorkspaceTag, addWorkspaceTagAlias, removeWorkspaceTagAlias,
    mergeWorkspaceTag, deleteWorkspaceTag, rewriteWorkspaceTagAlias, selectTagTarget, selectWorkspaceTag,
    openTagByName, openLegacyTagByName, openTagNote, loadMoreTagNotes, addNoteTag };
}
