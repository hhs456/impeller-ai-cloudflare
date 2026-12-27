CREATE TABLE IF NOT EXISTS shared_files(
 file_id TEXT PRIMARY KEY REFERENCES workspace_files(id) ON DELETE CASCADE
);
DROP TRIGGER IF EXISTS restrict_sources;
CREATE TRIGGER restrict_sources AFTER UPDATE OF workspace_id ON conversations BEGIN
 DELETE FROM conversation_note_sources WHERE conversation_id=NEW.id
 AND note_id NOT IN (SELECT id FROM notes WHERE workspace_id=NEW.workspace_id);
 DELETE FROM conversation_file_sources WHERE conversation_id=NEW.id
 AND file_id NOT IN (SELECT id FROM workspace_files WHERE workspace_id=NEW.workspace_id)
 AND file_id NOT IN (SELECT file_id FROM shared_files);
END;
CREATE TRIGGER IF NOT EXISTS restrict_moved_note AFTER UPDATE OF workspace_id ON notes BEGIN
 DELETE FROM conversation_note_sources WHERE note_id=NEW.id
 AND conversation_id IN (SELECT id FROM conversations WHERE workspace_id<>NEW.workspace_id);
END;
CREATE TRIGGER IF NOT EXISTS revoke_shared_file AFTER DELETE ON shared_files BEGIN
 DELETE FROM conversation_file_sources WHERE file_id=OLD.file_id AND conversation_id IN
 (SELECT c.id FROM conversations c JOIN workspace_files f ON f.id=OLD.file_id WHERE c.workspace_id<>f.workspace_id);
END;
CREATE TRIGGER IF NOT EXISTS unshare_deleted_file AFTER UPDATE OF deleted_at ON workspace_files
 WHEN NEW.deleted_at IS NOT NULL BEGIN
 DELETE FROM shared_files WHERE file_id=NEW.id;
END;
