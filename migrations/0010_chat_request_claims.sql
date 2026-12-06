CREATE TABLE chat_request_claims (
  attempt_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(owner_id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK(state IN ('processing', 'complete', 'failed')),
  lease_until INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_chat_request_claims_owner_conversation
  ON chat_request_claims(owner_id, conversation_id, updated_at DESC);
