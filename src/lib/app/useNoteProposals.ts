import { useCallback } from "react";
import { api } from "../api";
import { noteProposalPayload } from "../chat-state";
import type { AiCallUsage, Conversation, Message, Source } from "../types";
import type { useAppState } from "./useAppState";
import type { useNoteSaving } from "./useNoteSaving";
import type { useNavigation } from "./useNavigation";

export function useNoteProposals(appState: Pick<ReturnType<typeof useAppState>,
    "toast" | "workspaceId" | "fail" | "noteIdRef" | "selectedNote" | "setConversationId" | "noteId" |
    "notes" | "setChatError" | "setConversationUsage" | "chatLoading" | "selectedConversation" |
    "versionRef" | "hasDirtyDraft" | "draftRef" | "savedBodyRef" | "draftHistory" | "saveStateRef" |
    "dialogs" | "setConversations" | "proposalWebEnabledRef" | "setProposalBusy" | "setProposal" |
    "proposal">,
  noteSaving: Pick<ReturnType<typeof useNoteSaving>,
    "guardDraft" | "requireSaved" | "submitNote">,
  navigation: Pick<ReturnType<typeof useNavigation>,
    "selectNote">) {
  const { toast, workspaceId, fail, noteIdRef, selectedNote, setConversationId, noteId, notes, setChatError,
    setConversationUsage, chatLoading, selectedConversation, versionRef, hasDirtyDraft, draftRef,
    savedBodyRef, draftHistory, saveStateRef, dialogs, setConversations, proposalWebEnabledRef,
    setProposalBusy, setProposal, proposal } = appState;
  const { guardDraft, requireSaved, submitNote } = noteSaving;
  const { selectNote } = navigation;

  const requestNoteProposal = useCallback(async () => {
    if (!selectedNote || chatLoading || !requireSaved()) return;
    const instruction = await dialogs.prompt({
      title: "AI 修改提案",
      description: "筆記正文會作為上下文送給所選模型；提案產生後需你先檢視差異。",
      label: "你想如何修改這一頁？",
      placeholder: "例如：把待辦事項整理成表格，並補上缺失的驗收條件。",
      multiline: true, maxLength: 4000
    });
    if (!instruction || selectedNote.id !== noteIdRef.current || !requireSaved()) return;
    const base = savedBodyRef.current;
    const baseVersion = versionRef.current;
    const webEnabled = proposalWebEnabledRef.current;
    let proposalConversationId = selectedConversation?.id;
    if (!proposalConversationId && workspaceId) {
      try {
        const result = await api<{ conversation: Conversation }>("/api/conversations", {
          method: "POST", body: JSON.stringify({ workspaceId, noteId: selectedNote.id, webEnabled })
        });
        proposalConversationId = result.conversation.id;
        setConversations((current) => current.some((item) => item.id === result.conversation.id)
          ? current : [result.conversation, ...current]);
        if (noteIdRef.current === selectedNote.id) setConversationId(result.conversation.id);
      } catch (cause) {
        void fail(cause, "建立筆記對話失敗");
        return;
      }
    }
    if (selectedNote.id !== noteIdRef.current || baseVersion !== versionRef.current || !requireSaved()) return;
    setProposalBusy(true);
    try {
      const result = await api<{ body: string; version: number; sources?: Source[]; usage?: AiCallUsage; conversation?: Conversation; retrievalUnavailable?: boolean; webSearchPerformed?: boolean }>(`/api/notes/${selectedNote.id}/proposal`, {
        method: "POST", body: JSON.stringify(noteProposalPayload(instruction, proposalConversationId, baseVersion, webEnabled))
      });
      if (noteIdRef.current === selectedNote.id) setProposal({ base, body: result.body, version: result.version,
        instruction, noteId: selectedNote.id, sources: result.sources, retrievalUnavailable: result.retrievalUnavailable,
        webSearchPerformed: result.webSearchPerformed });
      if (result.conversation) {
        setConversations((current) => current.some((item) => item.id === result.conversation!.id)
          ? current.map((item) => item.id === result.conversation!.id ? result.conversation! : item)
          : [result.conversation!, ...current]);
        if (noteIdRef.current === selectedNote.id) setConversationId(result.conversation.id);
      }
      if (result.usage) setConversationUsage((current) => [...current, result.usage!]);
    } catch (cause) { void fail(cause, "AI 提案失敗"); }
    finally { setProposalBusy(false); }
  }, [chatLoading, dialogs, fail, requireSaved, selectedConversation, selectedNote, workspaceId]);

  const openMessageProposal = useCallback(async (message: Message) => {
    try {
      if (!message.proposal_json) return;
      const stored = JSON.parse(message.proposal_json) as { base: string; body: string; version: number; instruction: string; noteId?: string; sources?: Source[]; retrievalUnavailable?: boolean; webSearchPerformed?: boolean };
      const target = notes.find((note) => note.id === stored.noteId);
      if (stored.noteId && !target) { setChatError("提案所屬筆記已不存在，無法檢視或套用。"); return; }
      if (target && target.id !== noteId) {
        if (!(await selectNote(target))) return;
      }
      setProposal(stored);
    } catch { setChatError("這則提案資料格式無效，無法開啟。"); }
  }, [noteId, notes, selectNote]);

  const applyNoteProposal = useCallback(async () => {
    if (!selectedNote || !proposal || (proposal.noteId && proposal.noteId !== selectedNote.id)) return;
    const proceed = await guardDraft();
    if (!proceed?.() || noteIdRef.current !== selectedNote.id) return;
    if (proposal.version !== versionRef.current || proposal.base !== savedBodyRef.current) {
      toast({ tone: "warning", title: "筆記已更新，請重新產生提案" });
      return;
    }
    const applied = await submitNote(selectedNote.id, { body: proposal.body, version: proposal.version },
      (error) => void fail(error, "套用提案失敗"));
    if (applied) {
      if (saveStateRef.current === "saved" && !hasDirtyDraft() && noteIdRef.current === selectedNote.id) {
        draftHistory.current.reset(selectedNote.id, draftRef.current);
      }
      setProposal((current) => current === proposal ? null : current);
      toast({ tone: "success", title: "提案已套用" });
    }
  }, [fail, guardDraft, hasDirtyDraft, proposal, selectedNote, submitNote, toast]);

  return { requestNoteProposal, applyNoteProposal, openMessageProposal };
}
