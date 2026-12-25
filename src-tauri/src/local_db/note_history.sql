-- Snapshots travel with their originating operation. No foreign key to live notes.
-- No foreign key: the previous state must survive deletion of the live row.
CREATE TABLE IF NOT EXISTS note_history (
    id INTEGER PRIMARY KEY,
    note_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('update', 'delete')),
    recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    workspace_id TEXT NOT NULL,
    path TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    version INTEGER NOT NULL,
    revision_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS note_history_by_note ON note_history(note_id, id);

CREATE TRIGGER IF NOT EXISTS note_history_update
AFTER UPDATE OF workspace_id, path, title, body ON notes
WHEN OLD.workspace_id IS NOT NEW.workspace_id OR OLD.path IS NOT NEW.path
  OR OLD.title IS NOT NEW.title OR OLD.body IS NOT NEW.body
BEGIN
    INSERT INTO note_history(note_id, action, workspace_id, path, title, body, version, revision_id)
    VALUES (OLD.id, 'update', OLD.workspace_id, OLD.path, OLD.title, OLD.body, OLD.version, OLD.revision_id);
END;

CREATE TRIGGER IF NOT EXISTS note_history_delete
AFTER DELETE ON notes
BEGIN
    INSERT INTO note_history(note_id, action, workspace_id, path, title, body, version, revision_id)
    VALUES (OLD.id, 'delete', OLD.workspace_id, OLD.path, OLD.title, OLD.body, OLD.version, OLD.revision_id);
END;

-- Freeze the snapshot before upload, including during pending-bundle retries.
CREATE TRIGGER IF NOT EXISTS note_history_enqueue
AFTER INSERT ON sync_outbox
WHEN NEW.resource_type = 'note' AND NEW.base_revision_id IS NOT NULL
  AND json_type(NEW.payload_json, '$.noteHistory') IS NULL
BEGIN
    UPDATE sync_outbox SET payload_json = json_set(NEW.payload_json, '$.noteHistory',
        json_object('recordedAt', h.recorded_at, 'workspaceId', h.workspace_id,
                    'path', h.path, 'title', h.title, 'body', h.body, 'version', h.version))
    FROM note_history AS h
    WHERE sync_outbox.op_id = NEW.op_id
      AND h.id = (SELECT max(id) FROM note_history WHERE note_id = NEW.resource_id)
      AND h.revision_id = NEW.base_revision_id
      AND h.action = CASE WHEN json_extract(NEW.payload_json,'$.deleted') THEN 'delete' ELSE 'update' END;
END;
