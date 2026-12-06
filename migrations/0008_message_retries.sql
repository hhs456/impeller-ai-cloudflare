ALTER TABLE messages ADD COLUMN reply_to_message_id TEXT REFERENCES messages(id) ON DELETE CASCADE;

CREATE INDEX idx_messages_reply_to
  ON messages(owner_id, conversation_id, reply_to_message_id);
