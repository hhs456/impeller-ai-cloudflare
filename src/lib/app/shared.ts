import { ApiError } from "../api";
import type { Message, Note } from "../types";
import type { useDialogs } from "../useDialogs";

export type SettingsTab = "providers" | "models" | "generation" | "sync" | "indexes" | "files";
export type DialogActions = Pick<ReturnType<typeof useDialogs>, "prompt" | "confirm" | "choose">;
export type Backlink = Pick<Note, "id" | "path" | "title">;
export type WikiImpact = { status: "checking" | "clear" } | { status: "blocked"; error: ApiError };
export type NoteCandidate = { body: string; version: number; path?: string };
export const SIDEBAR_KEY = "impeller.sidebarWidth";
export const CHAT_KEY = "impeller.chatWidth";
export const INDEX_RETRY_MS = [2_000, 4_000, 8_000, 16_000, 30_000, 60_000];
export type ActiveChatContext = {
  requestId: string;
  conversationId: string | null;
  workspaceId: string;
  noteId: string | null;
  loginGeneration: number;
  cacheScope: string;
  message: Message;
  previousSelectedReplyId: string | null;
};
export type ChatTransientMessage = { message: Message; previousSelectedReplyId: string | null };
