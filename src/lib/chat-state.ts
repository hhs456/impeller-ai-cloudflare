import type { Message, MessageVariant, ToolEvent } from "./types";

type JsonRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

export function mergeOlderMessages(current: Message[], older: Message[]) {
  const seen = new Set(current.map((message) => message.id));
  const uniqueOlder = older.filter((message) => {
    if (seen.has(message.id)) return false;
    seen.add(message.id);
    return true;
  });
  return [...uniqueOlder, ...current];
}

export function mergeToolEvent(current: ToolEvent[], incoming: ToolEvent) {
  const index = current.findIndex((item) => incoming.id ? item.id === incoming.id : item.name === incoming.name);
  if (index < 0) return [...current, incoming];
  const merged = { ...current[index], ...incoming };
  if (JSON.stringify(merged) === JSON.stringify(current[index])) return current;
  const next = current.slice();
  next[index] = merged;
  return next;
}

export function sortToolEvents(events: ToolEvent[]) {
  return events.map((event, index) => ({ event, index }))
    .sort((left, right) => {
      const leftOrder = Number.isFinite(left.event.order) ? left.event.order! : Number.POSITIVE_INFINITY;
      const rightOrder = Number.isFinite(right.event.order) ? right.event.order! : Number.POSITIVE_INFINITY;
      return leftOrder - rightOrder || left.index - right.index;
    })
    .map(({ event }) => event);
}

export function mergeInterruptedAssistant(messages: Message[], interrupted: Message, previousSelectedReplyId?: string | null) {
  if (!interrupted.content && !interrupted.tools?.length && !interrupted.timeline?.length) return messages;
  const anchor = messages.find((message) => message.id === interrupted.reply_to_message_id && message.role === "user");
  if (anchor?.selected_reply_id && anchor.selected_reply_id !== previousSelectedReplyId
    && messages.some((message) => message.id === anchor.selected_reply_id && message.role === "assistant")) {
    return interrupted.id === anchor.selected_reply_id ? messages : messages.filter((message) => message.id !== interrupted.id);
  }
  const index = messages.findIndex((message) => message.id === interrupted.id);
  if (index >= 0) {
    const current = messages[index]!;
    const tools = sortToolEvents((interrupted.tools ?? []).reduce(mergeToolEvent, current.tools ?? []));
    const next = messages.slice();
    next[index] = { ...current, ...interrupted, tools };
    return next;
  }
  const anchorIndex = messages.findIndex((message) => message.id === interrupted.reply_to_message_id);
  const next = messages.slice();
  next.splice(anchorIndex >= 0 ? anchorIndex + 1 : next.length, 0, { ...interrupted, tools: sortToolEvents(interrupted.tools ?? []) });
  return next;
}

export function resolveChatFollowState(currentlyFollowing: boolean, pausedByUser: boolean, userInitiated: boolean,
  scrollTop: number, previousScrollTop: number, distanceFromBottom: number) {
  if (userInitiated) {
    if (scrollTop < previousScrollTop) return { following: false, pausedByUser: true };
    if (distanceFromBottom <= 1) return { following: true, pausedByUser: false };
  }
  return { following: !pausedByUser && (currentlyFollowing || distanceFromBottom <= 36), pausedByUser };
}

export function mergeEmbeddingStatuses<T extends { id: string; version: number; embedding_status: string }>(
  current: T[], statuses: Array<{ id: string; version: number; embedding_status: string }>
) {
  const byId = new Map(statuses.map((status) => [status.id, status]));
  let changed = false;
  const next = current.map((note) => {
    const status = byId.get(note.id);
    if (!status || status.version !== note.version || status.embedding_status === note.embedding_status) return note;
    changed = true;
    return { ...note, embedding_status: status.embedding_status };
  });
  return changed ? next : current;
}

export function noteConversationPayload(workspaceId: string, noteId: string, notesEnabled: boolean, webEnabled: boolean) {
  return { workspaceId, noteId, notesEnabled, webEnabled };
}

export function noteProposalPayload(instruction: string, conversationId: string | undefined, version: number, webEnabled: boolean) {
  return { instruction, conversationId, version, webEnabled };
}

export function proposalApplicationState(
  target: { version: number; body: string } | undefined,
  proposal: { version: number; body: string }
) {
  if (!target || target.version <= proposal.version) return "current" as const;
  return target.body === proposal.body ? "applied" as const : "superseded" as const;
}

export function shouldLoadReasoning(open: boolean, hasReasoning: boolean, inlineReasoning: string | undefined, status?: string) {
  return open && hasReasoning && !inlineReasoning && status !== "loaded" && status !== "loading";
}

export function sliceReasoningSegment(reasoning: string, start: number, end: number) {
  return reasoning.slice(start, end);
}

export function createFrameBatcher(
  flush: () => void,
  requestFrame: (callback: FrameRequestCallback) => number = (callback) => requestAnimationFrame(callback),
  cancelFrame: (id: number) => void = (id) => cancelAnimationFrame(id)
) {
  let frame: number | null = null;
  let dirty = false;
  const run = () => {
    frame = null;
    if (!dirty) return;
    dirty = false;
    flush();
  };
  return {
    schedule() {
      dirty = true;
      if (frame === null) frame = requestFrame(run);
    },
    flush() {
      if (frame !== null) cancelFrame(frame);
      run();
    },
    cancel() {
      if (frame !== null) cancelFrame(frame);
      frame = null;
      dirty = false;
    }
  };
}

export async function loadAndSelectVariant(request: JsonRequest, conversationId: string, parentId: string, variant: MessageVariant) {
  const conversationPath = `/api/conversations/${encodeURIComponent(conversationId)}`;
  const { message } = await request<{ message: Message }>(`${conversationPath}/messages/${encodeURIComponent(variant.id)}`);
  let tools = message.tools;
  if (!tools?.length && typeof message.tool_events_json === "string") {
    try { tools = JSON.parse(message.tool_events_json) as ToolEvent[]; } catch { /* Ignore malformed saved tool metadata. */ }
  }
  await request(`${conversationPath}/messages/${encodeURIComponent(parentId)}/variant`, {
    method: "PATCH", body: JSON.stringify({ replyId: variant.id })
  });
  return { ...message, tools };
}
