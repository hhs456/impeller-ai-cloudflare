UPDATE messages
SET is_control = 1
WHERE role = 'assistant' AND content IN (
  '筆記範圍授權已逾時；原問題未使用額外筆記脈絡。',
  '一次性筆記範圍授權已使用；若未收到回覆，請重新提出問題。',
  '已取消擴大筆記檢索；原問題未使用額外筆記脈絡。',
  '筆記範圍授權已送出，無法撤回此次請求。'
);

UPDATE messages AS answer
SET reply_to_message_id = (
  SELECT question.id
  FROM messages AS question
  WHERE question.owner_id = answer.owner_id
    AND question.conversation_id = answer.conversation_id
    AND question.role = 'user'
    AND question.is_control = 0
    AND (question.created_at < answer.created_at
      OR (question.created_at = answer.created_at AND question.id < answer.id))
  ORDER BY question.created_at DESC, question.id DESC
  LIMIT 1
)
WHERE answer.role = 'assistant'
  AND answer.is_control = 0
  AND answer.reply_to_message_id IS NULL
  AND answer.content NOT IN (
    '筆記範圍授權已逾時；原問題未使用額外筆記脈絡。',
    '一次性筆記範圍授權已使用；若未收到回覆，請重新提出問題。',
    '已取消擴大筆記檢索；原問題未使用額外筆記脈絡。',
    '筆記範圍授權已送出，無法撤回此次請求。'
  );

UPDATE messages AS question
SET selected_reply_id = (
  SELECT answer.id
  FROM messages AS answer
  WHERE answer.owner_id = question.owner_id
    AND answer.conversation_id = question.conversation_id
    AND answer.reply_to_message_id = question.id
    AND answer.role = 'assistant'
    AND answer.is_control = 0
  ORDER BY answer.created_at DESC, answer.id DESC
  LIMIT 1
)
WHERE question.role = 'user'
  AND question.is_control = 0
  AND question.selected_reply_id IS NULL;

DELETE FROM context_consents WHERE used_at IS NULL;

DROP INDEX IF EXISTS idx_messages_selected_reply;
DROP INDEX IF EXISTS idx_chat_request_claims_message;

CREATE INDEX IF NOT EXISTS idx_messages_user_cursor
  ON messages(owner_id, conversation_id, created_at, id)
  WHERE role = 'user' AND is_control = 0;
