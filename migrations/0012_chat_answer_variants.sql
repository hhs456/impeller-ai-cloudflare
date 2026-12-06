ALTER TABLE messages ADD COLUMN selected_reply_id TEXT;

ALTER TABLE chat_request_claims ADD COLUMN message_id TEXT;
ALTER TABLE chat_request_claims ADD COLUMN response_message_id TEXT;

UPDATE messages
SET selected_reply_id = (
  SELECT reply.id FROM messages AS reply
  WHERE reply.reply_to_message_id = messages.id
    AND reply.role = 'assistant' AND reply.is_control = 0
  ORDER BY reply.created_at DESC, reply.id DESC
  LIMIT 1
)
WHERE role = 'user';

CREATE INDEX idx_messages_selected_reply
  ON messages(owner_id, conversation_id, selected_reply_id);

CREATE INDEX idx_chat_request_claims_message
  ON chat_request_claims(owner_id, conversation_id, message_id, state);
