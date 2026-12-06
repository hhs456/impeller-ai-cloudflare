ALTER TABLE messages ADD COLUMN proposal_json TEXT;
ALTER TABLE messages ADD COLUMN is_control INTEGER NOT NULL DEFAULT 0 CHECK(is_control IN (0, 1));

ALTER TABLE ai_calls ADD COLUMN message_id TEXT REFERENCES messages(id) ON DELETE SET NULL;
ALTER TABLE ai_calls ADD COLUMN cost_source TEXT NOT NULL DEFAULT 'unavailable'
  CHECK(cost_source IN ('actual', 'estimated', 'unavailable'));

CREATE TABLE context_consents (
  token TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(owner_id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  used_at TEXT
);

CREATE INDEX idx_context_consents_owner_message
  ON context_consents(owner_id, message_id, expires_at);

CREATE INDEX idx_tags_owner_tag_note
  ON tags(owner_id, tag, note_id);
