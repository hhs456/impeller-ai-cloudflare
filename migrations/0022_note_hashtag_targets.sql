CREATE TABLE note_hashtag_names (
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  key TEXT NOT NULL,
  note_id TEXT NOT NULL,
  PRIMARY KEY (owner_id, workspace_id, key, note_id),
  FOREIGN KEY (owner_id, workspace_id, note_id) REFERENCES notes(owner_id, workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_note_hashtag_names_note
  ON note_hashtag_names(owner_id, workspace_id, note_id, key);

CREATE TABLE note_hashtag_tokens (
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  source_note_id TEXT NOT NULL,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  occurrences INTEGER NOT NULL CHECK (occurrences > 0),
  PRIMARY KEY (owner_id, workspace_id, source_note_id, key),
  FOREIGN KEY (owner_id, workspace_id, source_note_id) REFERENCES notes(owner_id, workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_note_hashtag_tokens_key
  ON note_hashtag_tokens(owner_id, workspace_id, key, source_note_id);

CREATE TABLE note_hashtag_index (
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  note_id TEXT NOT NULL,
  indexed_version INTEGER NOT NULL,
  PRIMARY KEY (owner_id, workspace_id, note_id),
  FOREIGN KEY (owner_id, workspace_id, note_id) REFERENCES notes(owner_id, workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE note_hashtag_index_state (
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed')),
  cursor_note_id TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (owner_id, workspace_id),
  FOREIGN KEY (workspace_id, owner_id) REFERENCES workspaces(id, owner_id) ON DELETE CASCADE
);
