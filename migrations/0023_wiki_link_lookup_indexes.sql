CREATE INDEX idx_notes_workspace_title_lower
  ON notes(owner_id, workspace_id, lower(title));

CREATE INDEX idx_notes_workspace_path_lower
  ON notes(owner_id, workspace_id, lower(path));
