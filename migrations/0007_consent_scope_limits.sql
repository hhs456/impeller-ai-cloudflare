ALTER TABLE context_consents ADD COLUMN max_layers INTEGER NOT NULL DEFAULT 2 CHECK(max_layers BETWEEN 0 AND 2);
ALTER TABLE context_consents ADD COLUMN max_note_limit INTEGER NOT NULL DEFAULT 10 CHECK(max_note_limit BETWEEN 5 AND 10);
