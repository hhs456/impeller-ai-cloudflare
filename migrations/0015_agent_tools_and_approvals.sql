ALTER TABLE ai_preferences
  ADD COLUMN max_tool_calls INTEGER NOT NULL DEFAULT 7 CHECK(max_tool_calls >= 1 AND max_tool_calls <= 10);

ALTER TABLE messages ADD COLUMN tool_events_json TEXT;

CREATE TABLE agent_tool_approvals (
  token TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(owner_id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  capability TEXT NOT NULL CHECK(capability IN ('notes', 'web')),
  sequence INTEGER NOT NULL CHECK(sequence >= 1),
  total INTEGER NOT NULL CHECK(total >= sequence),
  purpose TEXT NOT NULL CHECK(length(purpose) <= 300),
  target TEXT NOT NULL DEFAULT '' CHECK(length(target) <= 300),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'denied')),
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(owner_id, conversation_id, request_id, capability)
);

CREATE INDEX idx_agent_tool_approvals_expiry ON agent_tool_approvals(expires_at);

CREATE TABLE agent_tool_runs (
  owner_id TEXT NOT NULL REFERENCES users(owner_id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'processing' CHECK(state IN ('processing', 'waiting', 'complete', 'cancelled')),
  tool_count INTEGER NOT NULL DEFAULT 0 CHECK(tool_count >= 0 AND tool_count <= 10),
  continuation_json TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(owner_id, conversation_id, request_id)
);

CREATE INDEX idx_agent_tool_runs_updated ON agent_tool_runs(updated_at);
