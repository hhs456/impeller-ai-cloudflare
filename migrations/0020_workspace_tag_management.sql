CREATE UNIQUE INDEX idx_workspaces_id_owner ON workspaces(id, owner_id);
CREATE UNIQUE INDEX idx_notes_scope_id ON notes(owner_id, workspace_id, id);

CREATE TABLE tag_pages (
  id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  description_md TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'merged', 'deleted')),
  merged_into TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (owner_id, workspace_id, id),
  FOREIGN KEY (workspace_id, owner_id) REFERENCES workspaces(id, owner_id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, workspace_id, merged_into) REFERENCES tag_pages(owner_id, workspace_id, id)
);

CREATE TABLE tag_names (
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  key TEXT NOT NULL,
  tag_id TEXT NOT NULL,
  label TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  PRIMARY KEY (owner_id, workspace_id, key),
  FOREIGN KEY (workspace_id, owner_id) REFERENCES workspaces(id, owner_id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, workspace_id, tag_id) REFERENCES tag_pages(owner_id, workspace_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_tag_names_one_primary
  ON tag_names(owner_id, workspace_id, tag_id) WHERE is_primary = 1;
CREATE INDEX idx_tag_names_tag ON tag_names(owner_id, workspace_id, tag_id);

CREATE TABLE note_tag_tokens (
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  note_id TEXT NOT NULL,
  tag_id TEXT NOT NULL,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  occurrences INTEGER NOT NULL CHECK (occurrences > 0),
  PRIMARY KEY (owner_id, workspace_id, note_id, tag_id, key),
  FOREIGN KEY (owner_id, workspace_id, note_id) REFERENCES notes(owner_id, workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, workspace_id, tag_id) REFERENCES tag_pages(owner_id, workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_note_tag_tokens_tag ON note_tag_tokens(owner_id, workspace_id, tag_id, note_id);

CREATE TABLE note_tag_index (
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  note_id TEXT NOT NULL,
  indexed_version INTEGER NOT NULL,
  PRIMARY KEY (owner_id, workspace_id, note_id),
  FOREIGN KEY (owner_id, workspace_id, note_id) REFERENCES notes(owner_id, workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE tag_index_state (
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed')),
  cursor_note_id TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (owner_id, workspace_id),
  FOREIGN KEY (workspace_id, owner_id) REFERENCES workspaces(id, owner_id) ON DELETE CASCADE
);

CREATE TABLE tag_write_assertions (
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  token TEXT NOT NULL,
  ok INTEGER NOT NULL CHECK (ok = 1),
  PRIMARY KEY (owner_id, workspace_id, token),
  FOREIGN KEY (workspace_id, owner_id) REFERENCES workspaces(id, owner_id) ON DELETE CASCADE
);
