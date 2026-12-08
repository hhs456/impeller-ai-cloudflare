CREATE TABLE agent_file_handoffs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(owner_id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
  request_id TEXT,
  file_name TEXT NOT NULL CHECK(length(file_name) <= 180),
  file_hash TEXT NOT NULL CHECK(length(file_hash) = 64),
  payload_json TEXT NOT NULL CHECK(length(payload_json) <= 1000000),
  summary_json TEXT NOT NULL CHECK(length(summary_json) <= 100000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'bound', 'consumed', 'expired')),
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_agent_file_handoffs_expiry ON agent_file_handoffs(owner_id, expires_at, status);
