import { Channel, invoke } from "@tauri-apps/api/core";
import { nativeTools, isNativeWriteTool } from "./native-tools";
import {
  handleNativeToolCall,
  clearNativeAgentRequest,
  nativeAgentImportHandoffResponse,
  nativeAgentImportMetadata,
  nativeImportPreviewResponse,
  nativeWorkspaceImportResponse
} from "./native-agent";
import { handleNativeWikiChange } from "./native-wiki-preview";
import { nativeWikiBacklinks, type NativeWikiNote } from "./native-wiki";
import { handleNativeTagRewrite, syncNativeTagIndex } from "./native-tags";
import { nativeConversationExportResponse } from "./native-conversation-export";
import { nativeWorkspaceExportResponse } from "./native-workspace-export";
import { noteTagKey } from "../../shared/note-markdown";
import { restoreWork } from "./restore-work";
import { setApiTransport, type ApiTransport } from "./api";

type NativeReply = { status: number; body: unknown };

function chatStreamRequest(init?: RequestInit) {
  if (typeof init?.body !== "string") {
    return Promise.resolve(Response.json({ error: "聊天請求格式無效。" }, { status: 400 }));
  }
  let requestId = "";
  let nativeInput: Record<string, unknown>;
  try {
    nativeInput = JSON.parse(init.body) as Record<string, unknown>;
    requestId = typeof nativeInput.requestId === "string" ? nativeInput.requestId : "";
  } catch {
    return Promise.resolve(Response.json({ error: "聊天請求格式無效。" }, { status: 400 }));
  }
  if (nativeInput.modelSupportsTools === true) {
    nativeInput.tools = Object.values(nativeTools).map(({ capability: _capability, label: _label, ...tool }) => ({
      ...tool, function: { ...tool.function, description: tool.function.description.replaceAll("Worker", "本機") }
    }));
    nativeInput.toolLabels = Object.fromEntries(Object.entries(nativeTools).map(([name, tool]) => [name, tool.label]));
    nativeInput.toolPolicies = Object.fromEntries(Object.entries(nativeTools).map(([name, tool]) => [name, {
      capability: tool.capability,
      label: tool.label,
      write: isNativeWriteTool(name)
    }]));
  }
  if (typeof nativeInput.agentFileHandoffId === "string") {
    nativeInput.agentFileHandoff = nativeAgentImportMetadata(nativeInput.agentFileHandoffId);
  }

  const encoder = new TextEncoder();
  const channel = new Channel<string>();
  const signal = init.signal;
  let abortStream = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let requestStarted = false;
      const close = () => {
        if (closed) return;
        closed = true;
        signal?.removeEventListener("abort", abort);
        controller.close();
      };
      // A reader cancellation already closes the stream before calling cancel().
      abortStream = () => {
        if (closed) return;
        closed = true;
        signal?.removeEventListener("abort", abort);
        if (requestStarted) void restoreWork.run(() => invoke("cancel_native_chat", { requestId })).catch(() => {});
      };
      const abort = () => {
        if (closed) return;
        abortStream();
        controller.close();
      };
      channel.onmessage = (event) => {
        if (closed) return;
        if (event.startsWith("event: native_tool_call\n")) {
          const data = event.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
          try {
            const toolCall = JSON.parse(data ?? "null");
            void restoreWork.run(() => handleNativeToolCall(toolCall).catch(() => invoke("native_tool_result", {
              requestId: toolCall?.requestId,
              toolCallId: toolCall?.toolCallId,
              result: { content: "本機工具通道失敗；未回報操作成功。" }
            }))).catch(() => {});
          } catch {
            controller.enqueue(encoder.encode("event: error\ndata: {\"error\":\"原生工具請求格式無效。\"}\n\n"));
          }
          return;
        }
        if (event.startsWith("event: complete\n")) clearNativeAgentRequest(requestId);
        controller.enqueue(encoder.encode(event));
      };
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener("abort", abort, { once: true });
      requestStarted = true;
      void restoreWork.run(() => invoke("native_chat_stream", { input: JSON.stringify(nativeInput), onEvent: channel })).then(close, () => {
        if (!closed) {
          controller.enqueue(encoder.encode("event: error\ndata: {\"error\":\"原生 AI 串流無法使用。\"}\n\ndata: [DONE]\n\n"));
          close();
        }
      });
    },
    cancel() {
      abortStream();
    }
  });
  return Promise.resolve(new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" }
  }));
}

async function localRequest(path: string, init?: RequestInit) {
  try {
    const request = invoke<NativeReply>("local_api_request", {
      path,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : null
    });
    // End the tracked credential wait if Android loses its IPC callback.
    // The native GATE still guards any unfinished operation.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reply: NativeReply;
    try {
      reply = path.startsWith("/api/settings/credentials/") && path.endsWith("/test")
        ? await Promise.race([request, new Promise<NativeReply>(resolve => {
          timer = setTimeout(() => resolve({
            status: 504, body: { error: "原生服務回應逾時，請重新啟動 App 確認憑證狀態。" }
          }), 30_000);
        })])
        : await request;
    } finally {
      clearTimeout(timer);
    }
    return Response.json(reply.body, { status: reply.status, headers: { "cache-control": "no-store" } });
  } catch (cause) {
    const isCredentialRequest = path.startsWith("/api/settings/credentials");
    const message = isCredentialRequest
      ? "原生安全憑證操作失敗。"
      : typeof cause === "string" && (path.startsWith("/api/settings/semantic/") || path==="/api/settings/local-embedding") ? cause
      : cause instanceof Error ? cause.message : "原生本機資料服務無法使用。";
    return Response.json({ error: message }, { status: 500, headers: { "cache-control": "no-store" } });
  }
}

async function loadBacklinks(path: string) {
  if (/^\/api\/notes\/[^/?]+\/backlinks(?:\?.*)?$/.test(path)) {
    const indexed = await localRequest(path);
    if (indexed.ok) return indexed;
  }
  const match = path.match(/^\/api\/notes\/([^/?]+)\/backlinks(?:\?.*)?$/);
  if (!match) return null;

  let noteId: string;
  try {
    noteId = decodeURIComponent(match[1]!);
  } catch {
    return Response.json({ error: "找不到筆記。" }, { status: 404 });
  }
  const noteResponse = await localRequest(`/api/notes/${encodeURIComponent(noteId)}`);
  if (!noteResponse.ok) return noteResponse;
  const note = await noteResponse.json() as { workspace_id: string };

  const notesResponse = await localRequest(`/api/workspaces/${encodeURIComponent(note.workspace_id)}/wiki-snapshot`);
  if (!notesResponse.ok) return notesResponse;
  const { notes } = await notesResponse.json() as { notes: NativeWikiNote[] };
  const result = nativeWikiBacklinks(notes, noteId);
  if (result.status === "limit") {
    return Response.json({ error: "工作區筆記超出 Wiki 連結檢查上限（500 篇或正文合計 1 MiB）。" }, { status: 503 });
  }
  if (result.status === "changed") {
    return Response.json({ error: "工作區筆記在 Wiki 連結檢查期間已變更，請重新載入後再試。" }, { status: 409 });
  }
  return Response.json({ backlinks: result.backlinks });
}

async function loadWorkspaceTags(path: string) {
  const match = path.match(/^\/api\/workspaces\/([^/?]+)\/(?:tags(?:\/[^?]*)?(?:\?.*)?|tag-targets(?:\/[^?]*)?(?:\?.*)?)$/);
  if (!match) return null;
  let workspaceId: string;
  try {
    workspaceId = decodeURIComponent(match[1]!);
  } catch {
    return Response.json({ error: "找不到工作區。" }, { status: 404 });
  }
  const indexed = await localRequest(`/api/workspaces/${encodeURIComponent(workspaceId)}/indexes`);
  if (!indexed.ok) return indexed;
  return null;
}

function normalizeTagNameKey(path: string, init?: RequestInit) {
  if (!/^\/api\/workspaces\/[^/]+\/tags(?:\/|$)/.test(path) || typeof init?.body !== "string") return init;
  try {
    const input = JSON.parse(init.body) as Record<string, unknown>;
    if (typeof input.name === "string") input.key = noteTagKey(input.name.trim());
    return { ...init, body: JSON.stringify(input) };
  } catch {
    return init;
  }
}

function normalizeTagTargetQuery(path: string) {
  if (!path.includes("/tag-targets/resolve")) return path;
  const url = new URL(path, "http://native.local");
  const key = url.searchParams.get("key");
  if (key !== null) url.searchParams.set("key", noteTagKey(key) ?? key);
  return `${url.pathname}${url.search}`;
}

function tagMutationWorkspace(path: string, method: string) {
  if (method === "GET") return null;
  const match = path.match(/^\/api\/workspaces\/([^/?]+)\/tags(?:\/[^/]+(?:\/(?:aliases|alias-remove|rename|merge|delete))?)?$/);
  if (!match) return null;
  try { return decodeURIComponent(match[1]!); } catch { return null; }
}

async function handleConversationExport(path: string) {
  const match = path.match(/^\/api\/conversations\/([^/?]+)\/export(?:\?.*)?$/);
  if (!match) return null;
  const url = new URL(path, "http://native.local");
  const format = url.searchParams.get("format");
  if (format !== "markdown" && format !== "json") return localRequest(path);
  let conversationId: string;
  try { conversationId = decodeURIComponent(match[1]!); } catch {
    return Response.json({ error: "找不到對話。" }, { status: 404 });
  }
  const response = await localRequest(`/api/conversations/${encodeURIComponent(conversationId)}/export?format=json`);
  if (!response.ok) return response;
  const data = await response.json() as {
    conversations?: Array<{ note_id?: string | null }>;
  };
  const noteId = data.conversations?.[0]?.note_id;
  let noteTitle: string | undefined;
  if (noteId) {
    const noteResponse = await localRequest(`/api/notes/${encodeURIComponent(noteId)}`);
    if (noteResponse.ok) {
      const note = await noteResponse.json() as { note?: { title?: string } };
      noteTitle = note.note?.title;
    }
  }
  return nativeConversationExportResponse(data, format, noteTitle);
}

const nativeTransport: ApiTransport = {
  async request(path, init) {
    const normalizedPath = normalizeTagTargetQuery(path);
    const method = (init?.method ?? "GET").toUpperCase();
    const wiki = method === "PUT" ? normalizedPath.match(/^\/api\/notes\/([^/?]+)(?:\?.*)?$/)
      : method === "POST" && normalizedPath.match(/^\/api\/notes\/([^/?]+)\/wiki-impact(?:\?.*)?$/);
    if (wiki) return handleNativeWikiChange(wiki[1]!, typeof init?.body === "string" ? init.body : "", localRequest, method === "PUT");
    if (normalizedPath === "/api/chat" && method === "POST") return chatStreamRequest(init);
    if (method === "POST" && typeof File !== "undefined" && init?.body instanceof File) {
      const preview = await nativeImportPreviewResponse(normalizedPath, init.body);
      if (preview) return preview;
      const handoff = await nativeAgentImportHandoffResponse(normalizedPath, init.body);
      if (handoff) return handoff;
    }
    if (method === "GET") {
      const workspaceExport = await nativeWorkspaceExportResponse(normalizedPath);
      if (workspaceExport) return workspaceExport;
    }
    if (method === "POST" && typeof init?.body === "string") {
      const workspaceImport = await nativeWorkspaceImportResponse(normalizedPath, init.body);
      if (workspaceImport) return workspaceImport;
    }
    if ((init?.method ?? "GET").toUpperCase() === "GET") {
      const conversationExport = await handleConversationExport(normalizedPath);
      if (conversationExport) return conversationExport;
    }
    const tagRewrite = await handleNativeTagRewrite(normalizedPath, init, localRequest);
    if (tagRewrite) return tagRewrite;
    if ((init?.method ?? "GET").toUpperCase() === "GET") {
      const backlinks = await loadBacklinks(normalizedPath);
      if (backlinks) return backlinks;
      const tags = await loadWorkspaceTags(normalizedPath);
      if (tags) return tags;
    }
    const response = await localRequest(normalizedPath, normalizeTagNameKey(normalizedPath, init));
    const workspaceId = tagMutationWorkspace(normalizedPath, method);
    if (response.ok && workspaceId) await syncNativeTagIndex(workspaceId, localRequest);
    return response;
  }
};

setApiTransport({
  request: (path, init) => restoreWork.run(() => nativeTransport.request(path, init))
});
