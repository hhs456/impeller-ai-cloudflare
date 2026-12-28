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
    INSERT INTO history_meta(entry,saved) VALUES(last_insert_rowid(),OLD.updated_at);
END;

CREATE TRIGGER IF NOT EXISTS note_history_delete
AFTER DELETE ON notes
BEGIN
    INSERT INTO note_history(note_id, action, workspace_id, path, title, body, version, revision_id)
    VALUES (OLD.id, 'delete', OLD.workspace_id, OLD.path, OLD.title, OLD.body, OLD.version, OLD.revision_id);
    INSERT INTO history_meta(entry,saved) VALUES(last_insert_rowid(),OLD.updated_at);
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

CREATE TABLE IF NOT EXISTS note_folders (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    PRIMARY KEY(workspace_id,path)
);

-- Metadata is separate so existing v12 snapshots and frozen outbox rows remain readable.
CREATE TABLE IF NOT EXISTS history_meta (
    entry INTEGER PRIMARY KEY REFERENCES note_history(id) ON DELETE CASCADE,
    saved TEXT, important TEXT, pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
    checksum TEXT, base INTEGER REFERENCES note_history(id), patch TEXT,
    CHECK ((base IS NULL AND patch IS NULL) OR
           (base IS NOT NULL AND base > entry AND patch IS NOT NULL AND checksum IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS history_base ON history_meta(base);
