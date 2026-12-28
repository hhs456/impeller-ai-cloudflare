import { useCallback } from "react";
import { ApiError, api, apiResponse, downloadFile, redirectToAccess } from "../api";
import type { AgentImportHandoff, ImportItem, ImportTagItem, Message } from "../types";
import type { useAppState } from "./useAppState";
import type { useNoteCache } from "./useNoteCache";
import type { useConversationActions } from "./useConversationActions";

export function useImportExport(appState: Pick<ReturnType<typeof useAppState>,
    "toast" | "workspaceId" | "workspaceIdRef" | "fail" | "setTagRefresh" | "conversations" |
    "setChatError" | "messagesReadyConversationId" | "chatLoading" | "selectedConversation" |
    "setMobilePanel" | "chatInput" | "setAgentImportHandoff" | "setChatInput" | "switchingVariant" |
    "setImportFile" | "setImportBusy" | "setImportName" | "setImportPreview" | "setTagImportPreview" |
    "setTagImportChoices" | "setImportSkipped" | "importFile" | "importPreview" | "tagImportPreview" |
    "importName" | "tagImportChoices" | "chatRequestOwner" | "exportingConversationIdsRef" |
    "setExportingConversationIds">,
  noteCache: Pick<ReturnType<typeof useNoteCache>,
    "mutateNotes">,
  conversationActions: Pick<ReturnType<typeof useConversationActions>,
    "newConversation">) {
  const { toast, workspaceId, workspaceIdRef, fail, setTagRefresh, conversations, setChatError,
    messagesReadyConversationId, chatLoading, selectedConversation, setMobilePanel, chatInput,
    setAgentImportHandoff, setChatInput, switchingVariant, setImportFile, setImportBusy, setImportName,
    setImportPreview, setTagImportPreview, setTagImportChoices, setImportSkipped, importFile,
    importPreview, tagImportPreview, importName, tagImportChoices, chatRequestOwner,
    exportingConversationIdsRef, setExportingConversationIds } = appState;
  const { mutateNotes } = noteCache;
  const { newConversation } = conversationActions;

  const handleImport = useCallback(async (file?: File) => {
    if (!file || !workspaceId) return;
    const requestedWorkspaceId = workspaceId;
    setImportFile(file); setAgentImportHandoff(null);
    setImportBusy(true); setImportName(file.name); setImportPreview(null); setTagImportPreview([]); setTagImportChoices({});
    try {
      const response = await apiResponse(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/import/preview`, {
        method: "POST", headers: { "content-type": "application/zip" }, body: file
      });
      if (response.status === 401 || response.type === "opaqueredirect" || response.headers.get("content-type")?.includes("text/html")) {
        redirectToAccess();
        throw new ApiError("Access 工作階段已過期，正在重新驗證。", response.status || undefined);
      }
      const result = await response.json() as { items?: ImportItem[]; tags?: ImportTagItem[]; summary?: { files: number; conflicts: number; skippedUnsupported?: number }; error?: string };
      if (!response.ok || !result.items) throw new ApiError(result.error ?? "匯入預覽失敗", response.status);
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      setImportPreview(result.items);
      setTagImportPreview(result.tags ?? []);
      setTagImportChoices(Object.fromEntries((result.tags ?? []).map((tag) => [tag.id, tag.conflict ? "skip" : "apply"])));
      setImportSkipped(result.summary?.skippedUnsupported ?? 0);
    } catch (cause) { void fail(cause, "匯入預覽失敗"); }
    finally { setImportBusy(false); }
  }, [fail, toast, workspaceId]);

  const createAgentImportHandoff = useCallback(async () => {
    if (!workspaceId || !importFile || !importPreview) return;
    if (tagImportPreview.length) {
      toast({ tone: "warning", title: "標籤頁僅能手動匯入", detail: "Agent 不會收到或寫入 ZIP 標籤定義；請在此確認後匯入。" });
      return;
    }
    setImportBusy(true);
    try {
      const result = await api<{ handoffId: string; workspaceId: string; fileName: string; fileHash: string;
        summary: AgentImportHandoff["summary"]; expiresAt: number }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/agent-import-handoffs`, {
        method: "POST", headers: { "content-type": "application/zip", "x-agent-import-file-name": encodeURIComponent(importName) }, body: importFile
      });
      setAgentImportHandoff({ id: result.handoffId, workspaceId: result.workspaceId, fileName: result.fileName,
        fileHash: result.fileHash, summary: result.summary, expiresAt: result.expiresAt, requestId: crypto.randomUUID() });
      if (!selectedConversation) await newConversation();
      setImportPreview(null); setImportFile(null); setMobilePanel("chat");
      setChatInput("請先預覽剛才選取的 ZIP，然後將筆記匯入目前工作區；遇到同路徑衝突先略過，不要覆寫。");
      toast({ tone: "success", title: "ZIP 已交給 Agent", detail: `${result.summary.fileCount} 個 Markdown 檔，5 分鐘內有效` });
    } catch (cause) { void fail(cause, "建立 Agent 匯入交接失敗"); }
    finally { setImportBusy(false); }
  }, [fail, importFile, importName, importPreview, newConversation, selectedConversation, tagImportPreview.length, toast, workspaceId]);

  const clearAgentImportHandoff = useCallback(() => {
    setAgentImportHandoff(null);
    if (chatInput.includes("剛才選取的 ZIP")) setChatInput("");
  }, [chatInput]);

  const closeImportPreview = useCallback(() => {
    setImportPreview(null); setTagImportPreview([]); setTagImportChoices({}); setImportFile(null);
  }, []);

  const runImport = useCallback(async (mode: "replace" | "skip") => {
    if (!workspaceId || !importPreview) return;
    const requestedWorkspaceId = workspaceId;
    const decision = Object.fromEntries(importPreview.filter((item) => item.conflict).map((item) => [item.path, mode])) as Record<string, "replace" | "skip">;
    setImportBusy(true);
    try {
      const result = await mutateNotes([requestedWorkspaceId], () => api<{ complete?: boolean; imported: number; skipped: number; unchanged?: number; blocked?: number; tagsImported?: number; tagsSkipped?: number;
        wikiBlocked?: Array<{ path: string }>; tagsBlocked?: string[]; preservedAliases?: string[]; error?: string; remainingPaths?: string[]; failedPath?: string }>(`/api/workspaces/${encodeURIComponent(requestedWorkspaceId)}/import`, {
        method: "POST", body: JSON.stringify({ items: importPreview, conflicts: decision, tags: tagImportPreview, tagDecisions: tagImportChoices })
      }));
      if (workspaceIdRef.current !== requestedWorkspaceId) return;
      if (result.complete === false) {
        setTagRefresh((value) => value + 1);
        const remainingCount = result.remainingPaths?.length ?? 0;
        const remaining = result.remainingPaths?.slice(0, 4).join("、");
        toast({ tone: "warning", title: "匯入部分完成，已安全重新預覽",
          detail: `${result.error ?? "匯入資料在套用期間變更。"} 已新增／更新筆記 ${result.imported} 頁、略過 ${result.skipped} 頁、標籤頁 ${result.tagsImported ?? 0} 個；剩餘 ${remainingCount} 項${remaining ? `：${remaining}` : ""}${remainingCount > 4 ? " 等" : ""}。` });
        if (importFile) await handleImport(importFile);
        return;
      }
      setImportPreview(null); setTagImportPreview([]); setImportFile(null);
      setTagRefresh((value) => value + 1);
      const wikiBlockedPaths = [...new Set((result.wikiBlocked ?? []).map(({ path }) => path))];
      const wikiBlockedDetail = wikiBlockedPaths.length
        ? ` ${wikiBlockedPaths.length} 頁因 Wiki 連結安全檢查略過：${wikiBlockedPaths.slice(0, 3).join("、")}${wikiBlockedPaths.length > 3 ? "等" : ""}。`
        : "";
      toast({ tone: "success", title: "匯入完成", detail: `筆記新增／更新 ${result.imported} 頁，略過 ${result.skipped} 頁，${result.unchanged ?? 0} 頁無變更；新增／更新 ${result.tagsImported ?? 0} 個標籤頁。${result.blocked ? ` ${result.blocked} 頁因標籤衝突略過。` : ""}${wikiBlockedDetail}${result.tagsBlocked?.length ? ` ${result.tagsBlocked.length} 個標籤頁因目標標籤被略過。` : ""}${result.preservedAliases?.length ? ` 保留 ${result.preservedAliases.length} 個仍有引用的舊別名。` : ""}` });
    } catch (cause) { void fail(cause, "匯入失敗"); }
    finally { setImportBusy(false); }
  }, [fail, handleImport, importFile, importPreview, mutateNotes, tagImportChoices, tagImportPreview, toast, workspaceId]);

  const exportNotes = useCallback(async () => {
    if (!workspaceId) return;
    try { toast({ tone: "info", title: await downloadFile(`/api/workspaces/${workspaceId}/export.zip`, "workspace-export.zip") }); }
    catch (cause) { void fail(cause, "匯出筆記失敗"); }
  }, [fail, toast, workspaceId]);

  const exportChats = useCallback(async () => {
    if (!workspaceId) return;
    try { toast({ tone: "info", title: await downloadFile(`/api/workspaces/${workspaceId}/chats.json`, "workspace-chats.json") }); }
    catch (cause) { void fail(cause, "匯出聊天失敗"); }
  }, [fail, toast, workspaceId]);

  const exportConversation = useCallback(async (targetConversationId: string, format: "markdown" | "json") => {
    const target = conversations.find((item) => item.id === targetConversationId);
    const generatingTarget = chatLoading && (!chatRequestOwner || chatRequestOwner.conversationId === targetConversationId
      || Boolean(target?.note_id && !chatRequestOwner.conversationId && chatRequestOwner.noteId === target.note_id));
    if (!workspaceId || messagesReadyConversationId !== targetConversationId || generatingTarget || switchingVariant
      || exportingConversationIdsRef.current.has(targetConversationId)) return;
    exportingConversationIdsRef.current.add(targetConversationId);
    setExportingConversationIds(new Set(exportingConversationIdsRef.current));
    const extension = format === "markdown" ? "md" : "json";
    try {
      toast({ tone: "info", title: await downloadFile(`/api/conversations/${encodeURIComponent(targetConversationId)}/export?format=${format}`,
        `conversation-${targetConversationId}.${extension}`) });
    } catch (cause) { void fail(cause, "匯出對話失敗"); }
    finally {
      exportingConversationIdsRef.current.delete(targetConversationId);
      setExportingConversationIds(new Set(exportingConversationIdsRef.current));
    }
  }, [chatLoading, chatRequestOwner, conversations, fail, messagesReadyConversationId, switchingVariant, toast, workspaceId]);

  const downloadAgentExport = useCallback(async (message: Message) => {
    if (!message.download_action) return;
    try {
      toast({ tone: "info", title: await downloadFile(message.download_action.url, message.download_action.fileName) });
    } catch (cause) { setChatError(cause instanceof Error ? cause.message : "下載失敗"); }
  }, [toast]);

  return { handleImport, runImport, closeImportPreview, createAgentImportHandoff, clearAgentImportHandoff,
    exportNotes, exportChats, exportConversation, downloadAgentExport };
}
