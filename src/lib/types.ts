export type Workspace = {
  id: string;
  name: string;
  description: string;
  note_count?: number;
};

export type TagIndexStatus = { status: "pending" | "ready" | "failed"; indexed: number; total: number };
export type TagTarget = {
  kind: "note" | "tag";
  id: string;
  name: string;
  aliases: string[];
  use_count: number;
  note?: { id: string; path: string; title: string };
  admin_tag_ids?: string[];
};
export type TagTargetsPage = TagIndexStatus & { enabled: boolean; targets: TagTarget[]; next_cursor: string | null };
export type TagTargetResolution = {
  enabled: boolean;
  status: "pending" | "failed" | "ready";
  resolution: "note" | "tag" | "missing" | "ambiguous";
  key: string;
  note?: { id: string; path: string; title: string };
  tag?: { id: string; name: string };
  candidates?: Array<{ id: string; path: string; title: string }>;
};
export type TagTargetNotesPage = {
  enabled: boolean;
  status: "pending" | "failed" | "ready";
  notes: TagTargetNote[];
  next_cursor: string | null;
};
export type WorkspaceTag = {
  id: string;
  name: string;
  description_md: string;
  version: number;
  aliases: string[];
  use_count: number | null;
};
export type WorkspaceTagNote = Pick<Note, "id" | "path" | "title" | "version"> & {
  matched_labels: string;
  occurrences: number;
};
export type TagTargetNote = WorkspaceTagNote;
export type TagRenamePreview = {
  tag: WorkspaceTag;
  name: { key: string; label: string };
  references: Array<WorkspaceTagNote>;
  useCount: number;
  totalOccurrences: number;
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
  note_id?: string | null;
  title: string;
  subtitle?: string;
  model: string;
  notes_enabled: number;
  web_enabled: number;
  source_workspace_ids?: string;
};

export type ManualMoveKind = "note" | "conversation";
export type ManualMoveLinkImpact =
  | { direction: "outgoing"; target: string }
  | { direction: "incoming"; target: string; noteId: string; path: string; title: string };
export type ManualMoveSnapshot = { version: number | null; conflicts: string[]; links: ManualMoveLinkImpact[] };
export type ManualMovePreview = {
  kind: ManualMoveKind;
  sourceWorkspace: Workspace;
  targetWorkspace: Workspace;
  note: Note | null;
  conversation: Conversation | null;
  snapshot: ManualMoveSnapshot;
  blocked: string[];
};
export type ManualMoveState = {
  kind: ManualMoveKind;
  itemId: string;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  preview: ManualMovePreview | null;
  loading: boolean;
  busy: boolean;
  error: string;
};

export type Source = {
  citation?: string;
  type: "note" | "web";
  title: string;
  path?: string;
  url?: string;
  excerpt?: string;
  noteId?: string;
  relation?: string;
};

export type ToolEvent = { id?: string; order?: number; name: string; label: string; status: string; detail?: string };
export type ChatTimelineEntry =
  | { type: "reasoning"; start: number; end: number }
  | { type: "tool"; toolId: string };
export type ToolConsent = {
  token: string;
  capability: "notes" | "web";
  label: string;
  purpose: string;
  target: string;
  sequence: number;
  total: number;
  requestId: string;
  targetMessageId: string;
  conversationId: string;
  agentFileHandoffId?: string;
};
export type AgentActionApproval = {
  token: string;
  actionId: string;
  label: string;
  target: string;
  impact: string;
  expiresAt: number;
  requestId: string;
  targetMessageId: string;
  conversationId: string;
};
export type BrowserDownloadAction = { url: string; fileName: string; format: "notes_zip" | "chats_json" };

export type MessageVariant = {
  id: string;
  created_at?: string;
  summary: string;
  length: number;
  has_reasoning: boolean;
  has_timeline?: boolean;
};

export type Message = {
  id: string;
  role: "user" | "assistant";
  content: string;
  sources?: string | Source[];
  proposal_json?: string | null;
  context_json?: string | null;
  tool_events_json?: string | null;
  timeline?: ChatTimelineEntry[];
  reply_to_message_id?: string | null;
  selected_reply_id?: string | null;
  variant_ids?: string[];
  variant_index?: number;
  variants?: MessageVariant[];
  activity?: string;
  reasoning?: string;
  has_reasoning?: boolean;
  tools?: ToolEvent[];
  pending_consent?: ToolConsent;
  pending_action_approval?: AgentActionApproval;
  pending_request_id?: string;
  download_action?: BrowserDownloadAction;
  is_control?: boolean;
  context_summary?: { graphLayers: number; graphNodes: number; excerptCount: number; omitted: number; retrievalUnavailable?: boolean };
  usage?: AiCallUsage[];
  created_at?: string;
};

export type ConversationPage = { hasOlder: boolean; olderCursor: string | null };

export type AiCallUsage = {
  id: string;
  message_id: string | null;
  call_type: "chat" | "proposal" | "embedding";
  provider: string;
  model: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_tokens: number | null;
  cost_usd: number | null;
  input_price_per_million: number | null;
  output_price_per_million: number | null;
  usage_status: "actual" | "estimated" | "unavailable";
  cost_source: "actual" | "estimated" | "unavailable";
  created_at: string;
};

export type ImportItem = {
  path: string;
  content: string;
  conflict: boolean;
  unchanged?: boolean;
  existingNoteId?: string;
  existingVersion?: number;
  blockedByTags?: string[];
};
export type ImportTagItem = {
  id: string;
  path: string;
  content: string;
  name: string;
  aliases: string[];
  description: string;
  conflict: "content" | "name" | "tombstone" | null;
  unchanged: boolean;
  existingVersion?: number;
  conflictingNames: string[];
  blockedNotes: string[];
};
export type AgentImportHandoff = {
  id: string;
  workspaceId: string;
  fileName: string;
  fileHash: string;
  requestId: string;
  expiresAt: number;
  summary: {
    fileCount: number;
    conflicts: number;
    skippedUnsupported: number;
    totalBytes: number;
    expectedConflicts: string[];
    hasMoreFiles?: boolean;
    hasMoreConflicts?: boolean;
    files: Array<{ path: string; conflict: boolean; existingVersion?: number }>;
  };
};

export type ImportSummary = {
  files: number;
  conflicts: number;
  skippedUnsupported?: number;
  totalBytes?: number;
};

export type FileLimits = {
  maxDocumentSizeMb: number;
  maxImageSizeMb: number;
  maxImportFiles: number;
  maxSourceTokens: number;
  maxSourceImages: number;
  r2StorageLimitPercent: number;
};

export type Preferences = {
  fileLimits?: FileLimits;
  defaultModel: string;
  notesEnabled: boolean;
  webEnabled: boolean;
  temperature: number;
  maxTokens: number;
  maxToolCalls: number;
  systemInstructions: string;
};

export type CredentialState = { available?: boolean; configured: boolean; valid: boolean; masked: string };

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
  supportsTools?: boolean;
};

export type Bootstrap = {
  identity: { email: string; cacheScope: string; datasetId?: string };
  workspaces: Workspace[];
  conversations: Conversation[];
  settings: SettingsPayload;
};

export type SearchHit = { id: string; path: string; title: string; excerpt: string };

export type SaveState = "saved" | "saving" | "conflict" | "blocked" | "error";

export type EditorMode = "edit" | "split" | "preview";

export type MobilePanel = "files" | "edit" | "chat";

export type Provider = "openrouter" | "tavily";

export type DiffLine = { kind: "same" | "added" | "removed"; text: string };
