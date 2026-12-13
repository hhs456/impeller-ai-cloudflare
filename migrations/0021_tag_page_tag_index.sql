CREATE TABLE tag_page_tag_tokens (
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  source_tag_id TEXT NOT NULL,
  target_tag_id TEXT NOT NULL,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  occurrences INTEGER NOT NULL CHECK (occurrences > 0),
  PRIMARY KEY (owner_id, workspace_id, source_tag_id, target_tag_id, key),
  FOREIGN KEY (owner_id, workspace_id, source_tag_id) REFERENCES tag_pages(owner_id, workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, workspace_id, target_tag_id) REFERENCES tag_pages(owner_id, workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_tag_page_tag_tokens_target
  ON tag_page_tag_tokens(owner_id, workspace_id, target_tag_id, source_tag_id);

CREATE TABLE tag_page_tag_index (
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  source_tag_id TEXT NOT NULL,
  indexed_version INTEGER NOT NULL,
  PRIMARY KEY (owner_id, workspace_id, source_tag_id),
  FOREIGN KEY (owner_id, workspace_id, source_tag_id) REFERENCES tag_pages(owner_id, workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE tag_page_tag_index_state (
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed')),
  cursor_tag_id TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (owner_id, workspace_id),
  FOREIGN KEY (workspace_id, owner_id) REFERENCES workspaces(id, owner_id) ON DELETE CASCADE
);
