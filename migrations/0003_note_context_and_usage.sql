ALTER TABLE conversations
  ADD COLUMN note_id TEXT REFERENCES notes(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX idx_conversations_note
  ON conversations(note_id)
  WHERE note_id IS NOT NULL;

CREATE TABLE ai_calls (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(owner_id) ON DELETE CASCADE,
  call_type TEXT NOT NULL CHECK(call_type IN ('chat', 'proposal')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cached_tokens INTEGER,
  cost_usd REAL,
  input_price_per_million REAL,
  output_price_per_million REAL,
  usage_status TEXT NOT NULL CHECK(usage_status IN ('actual', 'estimated', 'unavailable')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK(input_tokens IS NULL OR input_tokens >= 0),
  CHECK(output_tokens IS NULL OR output_tokens >= 0),
  CHECK(cached_tokens IS NULL OR cached_tokens >= 0),
  CHECK(cost_usd IS NULL OR cost_usd >= 0),
  CHECK(input_price_per_million IS NULL OR input_price_per_million >= 0),
  CHECK(output_price_per_million IS NULL OR output_price_per_million >= 0)
);

CREATE INDEX idx_ai_calls_conversation
  ON ai_calls(owner_id, conversation_id, created_at DESC);
