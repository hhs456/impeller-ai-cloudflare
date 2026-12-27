DELETE FROM conversation_note_sources WHERE EXISTS (
 SELECT 1 FROM conversations c JOIN notes n ON n.id=conversation_note_sources.note_id
 WHERE c.id=conversation_id AND c.workspace_id<>n.workspace_id
);
DELETE FROM conversation_file_sources WHERE EXISTS (
 SELECT 1 FROM conversations c JOIN workspace_files f ON f.id=conversation_file_sources.file_id
 WHERE c.id=conversation_id AND c.workspace_id<>f.workspace_id
 AND NOT EXISTS (SELECT 1 FROM shared_files WHERE file_id=f.id)
);
