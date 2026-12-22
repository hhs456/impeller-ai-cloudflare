import { useCallback, useEffect, useMemo, useState } from "react";
import { readStoredNumber, writeStoredNumber } from "../theme";
import { filterNotes } from "../utils";
import { noteTagKey } from "../../../shared/note-markdown";
import type { useAppState } from "./useAppState";
import { SIDEBAR_KEY, CHAT_KEY } from "./shared";

export function useAppView(appState: Pick<ReturnType<typeof useAppState>,
    "workspaceId" | "tagTargetsEnabled" | "tagTargetsStatus" | "workspaceTags" | "tagIndexStatus" |
    "query" | "conversations" | "noteId" | "notes" | "conversationId" | "pendingViewRestoreRef" |
    "editorMode" | "tagTargets" | "modelCatalog" | "mobilePanel" | "settingsDraft" | "tagFilterResult" |
    "tagTargetNotes" | "persistWorkspaceView" | "tagTab">) {
  const { workspaceId, tagTargetsEnabled, tagTargetsStatus, workspaceTags, tagIndexStatus, query,
    conversations, noteId, notes, conversationId, pendingViewRestoreRef, editorMode, tagTargets,
    modelCatalog, mobilePanel, settingsDraft, tagFilterResult, tagTargetNotes, persistWorkspaceView,
    tagTab } = appState;

  const tagTargetsAvailable = tagTargetsEnabled && tagTargetsStatus.status === "ready";

  const visibleNotes = useMemo(() => {
    const raw = /^#([^\s#]+)$/.exec(query.trim())?.[1];
    const key = raw ? noteTagKey(raw) : null;
    if (key && tagTargetsAvailable) return tagFilterResult?.key === key && tagFilterResult.status === "ready" && tagFilterResult.ids
      ? notes.filter((note) => tagFilterResult.ids!.has(note.id)) : [];
    if (key) {
      const match = tagIndexStatus.status === "ready" ? workspaceTags.find((tag) =>
        [tag.name, ...tag.aliases].some((name) => noteTagKey(name) === key)) : undefined;
      if (match) return tagFilterResult?.key === key && tagFilterResult.tagId === match.id
        && tagFilterResult.status === "ready" && tagFilterResult.ids
        ? notes.filter((note) => tagFilterResult.ids!.has(note.id)) : [];
    }
    return filterNotes(notes, query);
  }, [notes, query, tagFilterResult, tagIndexStatus.status, tagTargetsAvailable, workspaceTags]);

  const selectedTagTargetNotes = tagTargetNotes;

  const noteTargetIds = useMemo(() => new Set(tagTargetsAvailable ? tagTargets.filter((target) => target.kind === "note")
    .map((target) => target.note?.id ?? target.id) : []), [tagTargets, tagTargetsAvailable]);
  const tagResolveMessage = tagTargetsAvailable && /^#([^\s#]+)$/.test(query.trim()) ? tagFilterResult?.status === "pending" ? "正在解析標籤目標…"
    : tagFilterResult?.status === "failed" ? "標籤目標索引暫時不可用。"
      : tagFilterResult?.resolution?.resolution === "ambiguous" ? "名稱對應多篇筆記，請使用完整標題或路徑；不會自動開啟筆記。"
        : tagFilterResult?.resolution?.resolution === "missing" ? "沒有保存的筆記或標籤使用這個名稱。" : "" : "";

  const workspaceConversations = useMemo(
    () => conversations.filter((conversation) => conversation.workspace_id === workspaceId),
    [conversations, workspaceId]
  );

  const [modelQuery, setModelQuery] = useState("");

  const visibleModels = useMemo(() => {
    const term = modelQuery.trim().toLowerCase();
    const list = term
      ? modelCatalog.filter((model) => `${model.name} ${model.id}`.toLowerCase().includes(term))
      : modelCatalog;
    return [...list].sort((a, b) => {
      const aSelected = a.id === settingsDraft?.defaultModel ? 1 : 0;
      const bSelected = b.id === settingsDraft?.defaultModel ? 1 : 0;
      return bSelected - aSelected || a.name.localeCompare(b.name);
    });
  }, [modelCatalog, modelQuery, settingsDraft]);

  const [sidebarWidth, setSidebarWidth] = useState(() => readStoredNumber(SIDEBAR_KEY, 268, 224, 420));
  const [chatWidth, setChatWidth] = useState(() => readStoredNumber(CHAT_KEY, 396, 320, 580));

  const resizeSidebar = useCallback((value: number) => {
    const next = Math.min(420, Math.max(224, Math.round(value)));
    setSidebarWidth(next);
    writeStoredNumber(SIDEBAR_KEY, next);
  }, []);

  const resizeChat = useCallback((value: number) => {
    const next = Math.min(580, Math.max(320, Math.round(value)));
    setChatWidth(next);
    writeStoredNumber(CHAT_KEY, next);
  }, []);

  useEffect(() => {
    if (!workspaceId || pendingViewRestoreRef.current?.workspaceId === workspaceId) return;
    persistWorkspaceView({ noteId, conversationId, mobilePanel, editorMode, tagTab });
  }, [conversationId, editorMode, mobilePanel, noteId, persistWorkspaceView, tagTab, workspaceId]);

  return { visibleNotes, tagTargetsAvailable, noteTargetIds, selectedTagTargetNotes, tagResolveMessage,
    workspaceConversations, visibleModels, modelQuery, setModelQuery, sidebarWidth, chatWidth,
    resizeSidebar, resizeChat };
}
