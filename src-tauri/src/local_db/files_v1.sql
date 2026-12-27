CREATE TABLE IF NOT EXISTS workspace_files (
 id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 display_name TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 1 AND 30000000),
 sha256 TEXT NOT NULL CHECK(length(sha256)=64), revision_id TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS files_by_date ON workspace_files(workspace_id,deleted_at,created_at,id);
CREATE INDEX IF NOT EXISTS files_by_name ON workspace_files(workspace_id,deleted_at,display_name COLLATE NOCASE,id);
CREATE INDEX IF NOT EXISTS files_by_size ON workspace_files(workspace_id,deleted_at,size_bytes,id);
CREATE TABLE IF NOT EXISTS local_file_state (
 file_id TEXT PRIMARY KEY REFERENCES workspace_files(id) ON DELETE CASCADE, state TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversation_file_sources (
 conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 file_id TEXT NOT NULL REFERENCES workspace_files(id) ON DELETE CASCADE,
 PRIMARY KEY(conversation_id,file_id)
);
CREATE INDEX IF NOT EXISTS files_references ON conversation_file_sources(file_id,conversation_id);
CREATE TABLE IF NOT EXISTS conversation_note_sources (
 conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
 PRIMARY KEY(conversation_id,note_id)
);
CREATE INDEX IF NOT EXISTS notes_references ON conversation_note_sources(note_id,conversation_id);
CREATE TABLE IF NOT EXISTS orphan_files(
 workspace_id TEXT NOT NULL, file_id TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY(workspace_id,file_id)
);
CREATE TRIGGER IF NOT EXISTS collect_workspace_files BEFORE DELETE ON workspace_files BEGIN
 INSERT OR IGNORE INTO orphan_files VALUES(OLD.workspace_id,OLD.id,OLD.sha256);
END;
CREATE TRIGGER IF NOT EXISTS restrict_sources AFTER UPDATE OF source_workspace_ids, workspace_id ON conversations BEGIN
 DELETE FROM conversation_note_sources WHERE conversation_id=NEW.id AND EXISTS
 (SELECT 1 FROM notes WHERE id=conversation_note_sources.note_id AND workspace_id<>NEW.workspace_id AND workspace_id NOT IN (SELECT value FROM json_each(NEW.source_workspace_ids)));
 DELETE FROM conversation_file_sources WHERE conversation_id=NEW.id AND EXISTS
 (SELECT 1 FROM workspace_files WHERE id=conversation_file_sources.file_id AND workspace_id<>NEW.workspace_id AND workspace_id NOT IN (SELECT value FROM json_each(NEW.source_workspace_ids)));
END;
CREATE TRIGGER IF NOT EXISTS invalidate_deleted_file AFTER UPDATE OF deleted_at ON workspace_files
 WHEN NEW.deleted_at IS NOT NULL BEGIN
 DELETE FROM conversation_file_sources WHERE file_id=NEW.id;
END;
DROP VIEW IF EXISTS sync_preferences;
CREATE VIEW sync_preferences AS
SELECT revision_id, json_patch(json_object('default_model',default_model,'notes_enabled',notes_enabled,
 'web_enabled',web_enabled,'temperature',temperature,'max_tokens',max_tokens,
 'max_tool_calls',max_tool_calls,'system_instructions',system_instructions),
 json_object('fileLimits',json((SELECT value FROM local_meta WHERE key='file_limits')))) AS payload
FROM ai_preferences WHERE id=1;
