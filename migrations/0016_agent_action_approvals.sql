CREATE TABLE agent_action_approvals (
  token TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(owner_id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  tool_call_id TEXT NOT NULL CHECK(length(tool_call_id) <= 100),
  tool_name TEXT NOT NULL CHECK(length(tool_name) <= 100),
  action_id TEXT NOT NULL CHECK(length(action_id) <= 100),
  label TEXT NOT NULL CHECK(length(label) <= 100),
  arguments_hash TEXT NOT NULL CHECK(length(arguments_hash) = 64),
  target TEXT NOT NULL CHECK(length(target) <= 15000),
  impact TEXT NOT NULL CHECK(length(impact) <= 1000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'denied', 'consumed', 'expired')),
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(owner_id, conversation_id, request_id, tool_call_id)
);

CREATE INDEX idx_agent_action_approvals_expiry ON agent_action_approvals(expires_at);
