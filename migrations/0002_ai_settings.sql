CREATE TABLE ai_preferences (
  owner_id TEXT PRIMARY KEY REFERENCES users(owner_id) ON DELETE CASCADE,
  default_model TEXT NOT NULL DEFAULT 'openai/gpt-4o-mini',
  notes_enabled INTEGER NOT NULL DEFAULT 0 CHECK(notes_enabled IN (0, 1)),
  web_enabled INTEGER NOT NULL DEFAULT 0 CHECK(web_enabled IN (0, 1)),
  temperature REAL NOT NULL DEFAULT 0.4 CHECK(temperature >= 0 AND temperature <= 2),
  max_tokens INTEGER NOT NULL DEFAULT 2048 CHECK(max_tokens >= 1 AND max_tokens <= 8192),
  system_instructions TEXT NOT NULL DEFAULT '' CHECK(length(system_instructions) <= 4000),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE ai_credentials (
  owner_id TEXT NOT NULL REFERENCES users(owner_id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('openrouter', 'tavily')),
  active_ciphertext TEXT,
  active_nonce TEXT,
  pending_ciphertext TEXT,
  pending_nonce TEXT,
  format_version INTEGER NOT NULL DEFAULT 1 CHECK(format_version = 1),
  validated_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(owner_id, provider),
  CHECK((active_ciphertext IS NULL) = (active_nonce IS NULL)),
  CHECK((pending_ciphertext IS NULL) = (pending_nonce IS NULL))
);
