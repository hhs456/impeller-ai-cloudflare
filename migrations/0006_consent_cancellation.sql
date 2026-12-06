ALTER TABLE context_consents ADD COLUMN assistant_message_id TEXT REFERENCES messages(id) ON DELETE CASCADE;
