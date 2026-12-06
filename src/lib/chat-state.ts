import type { Message, MessageVariant } from "./types";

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
  await request(`${conversationPath}/messages/${encodeURIComponent(parentId)}/variant`, {
    method: "PATCH", body: JSON.stringify({ replyId: variant.id })
  });
  return message;
}
