export type Workspace = {
  id: string;
  name: string;
  description: string;
  note_count?: number;
};

export type Note = {
  id: string;
  workspace_id: string;
  path: string;
  title: string;
  body: string;
  version: number;
  embedding_status: string;
  updated_at?: string;
};

export type Conversation = {
  id: string;
  workspace_id: string;
  title: string;
  model: string;
  notes_enabled: number;
  web_enabled: number;
  source_workspace_ids?: string;
};

export type Source = {
  type: "note" | "web";
  title: string;
  path?: string;
  url?: string;
  excerpt?: string;
  noteId?: string;
};

export type Message = {
  id: string;
  role: "user" | "assistant";
  content: string;
  sources?: string | Source[];
  created_at?: string;
};

export type ImportItem = { path: string; content: string; conflict: boolean };

export type ImportSummary = {
  files: number;
  conflicts: number;
  skippedUnsupported?: number;
  totalBytes?: number;
};

export type Preferences = {
  defaultModel: string;
  notesEnabled: boolean;
  webEnabled: boolean;
  temperature: number;
  maxTokens: number;
  systemInstructions: string;
};

export type CredentialState = { configured: boolean; valid: boolean; masked: string };

export type SettingsPayload = {
  preferences: Preferences;
  credentials: { openrouter: CredentialState; tavily: CredentialState };
  encryptionConfigured: boolean;
};

export type ModelInfo = {
  id: string;
  name: string;
  contextLength: number | null;
  pricing: { input: string | null; output: string | null };
  maxCompletionTokens: number | null;
};

export type Bootstrap = {
  identity: { email: string };
  workspaces: Workspace[];
  conversations: Conversation[];
  settings: SettingsPayload;
};

export type SearchHit = { id: string; path: string; title: string; excerpt: string };

export type SaveState = "saved" | "saving" | "conflict" | "error";

export type EditorMode = "edit" | "split" | "preview";

export type MobilePanel = "files" | "edit" | "chat";

export type Provider = "openrouter" | "tavily";

export type DiffLine = { kind: "same" | "added" | "removed"; text: string };
