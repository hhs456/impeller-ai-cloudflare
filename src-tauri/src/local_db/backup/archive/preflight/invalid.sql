-- Return one row on any invalid relationship. Foreign keys alone do not
-- enforce same-workspace anchors, conversation branches or revision chains.
WITH RECURSIVE resolved(id) AS (
  SELECT id FROM tag_pages WHERE status<>'merged'
  UNION SELECT t.id FROM tag_pages t JOIN resolved r ON t.merged_into=r.id
), live(kind,id,scope,rev) AS (
  SELECT 'workspace',id,id,revision_id FROM workspaces
  UNION ALL SELECT 'note',id,workspace_id,revision_id FROM notes
  UNION ALL SELECT 'tag',id,workspace_id,revision_id FROM tag_pages
  UNION ALL SELECT 'conversation',id,workspace_id,revision_id FROM conversations
  UNION ALL SELECT 'message',id,conversation_id,revision_id FROM messages
  UNION ALL SELECT 'ai_call',id,coalesce(conversation_id,'global'),revision_id FROM ai_calls
  UNION ALL SELECT 'ai_preferences','default','global',revision_id FROM ai_preferences
), history AS (
  SELECT resource_type kind,resource_id id,scope_id scope,base_revision_id base,
    new_revision_id rev,group_id, rowid seq,
    coalesce(json_extract(payload_json,'$.deleted'),0) removed,
    json_extract(payload_json,'$.status') IS 'deleted' tag_deleted,
    lag(new_revision_id) OVER resource prior,
    lag(scope_id) OVER resource prior_scope,
    lead(rowid) OVER resource successor
  FROM sync_outbox
  WINDOW resource AS (PARTITION BY resource_type,resource_id ORDER BY rowid)
)
SELECT 1 FROM conversations c JOIN notes n ON n.id=c.note_id WHERE c.workspace_id<>n.workspace_id
UNION ALL SELECT 1 FROM conversations WHERE json_type(source_workspace_ids)<>'array'
  OR json_array_length(source_workspace_ids)>20 OR notes_enabled NOT IN (0,1) OR web_enabled NOT IN (0,1)
UNION ALL SELECT 1 FROM conversations c, json_each(c.source_workspace_ids) s
  LEFT JOIN workspaces w ON w.id=s.value WHERE s.type<>'text' OR w.id IS NULL
UNION ALL SELECT 1 FROM tag_pages WHERE id NOT IN (SELECT id FROM resolved)
UNION ALL SELECT 1 FROM tag_names n JOIN tag_pages t ON n.tag_id=t.id WHERE n.workspace_id<>t.workspace_id
UNION ALL SELECT 1 FROM tag_pages t LEFT JOIN tag_pages target ON target.id=t.merged_into
  WHERE (t.status='merged' AND (target.workspace_id IS NOT t.workspace_id OR target.id=t.id))
    OR (t.status<>'merged' AND t.merged_into IS NOT NULL)
UNION ALL SELECT 1 FROM messages m LEFT JOIN messages p ON p.id=m.reply_to_message_id
  LEFT JOIN messages a ON a.id=m.selected_reply_id
  WHERE (m.role='assistant' AND (p.role IS NOT 'user' OR p.conversation_id<>m.conversation_id OR m.selected_reply_id IS NOT NULL))
     OR (m.role='user' AND (m.reply_to_message_id IS NOT NULL OR
       (m.selected_reply_id IS NOT NULL AND a.reply_to_message_id IS NOT m.id)))
UNION ALL SELECT 1 FROM ai_calls c JOIN messages m ON c.message_id=m.id WHERE c.conversation_id IS NOT m.conversation_id
UNION ALL SELECT 1 FROM live GROUP BY rev HAVING rev IS NULL OR count(*)>1
UNION ALL SELECT 1 FROM history GROUP BY rev HAVING count(*)>1
UNION ALL SELECT 1 FROM history WHERE base IS NOT NULL GROUP BY base HAVING count(*)>1
UNION ALL SELECT 1 FROM history h LEFT JOIN history b ON b.rev=h.base
  WHERE (h.prior IS NOT NULL AND h.prior IS NOT h.base)
     OR (h.prior IS NULL AND b.rev IS NOT NULL)
     OR (h.prior_scope IS NOT NULL AND h.scope<>h.prior_scope AND
        (h.group_id IS NULL OR h.kind IN ('message','tag','ai_call') OR h.removed))
     OR (h.removed AND (h.base IS NULL OR h.successor IS NOT NULL))
     OR (h.tag_deleted AND h.base IS NULL)
     OR (b.tag_deleted AND (NOT h.removed OR h.group_id IS NULL))
UNION ALL SELECT 1 FROM history h JOIN live l ON h.rev=l.rev
  WHERE h.id<>l.id OR h.kind<>l.kind OR h.successor IS NOT NULL
UNION ALL SELECT 1 FROM history h JOIN sync_outbox o ON o.rowid=h.seq JOIN notes n ON h.id=n.id
  WHERE h.kind='note' AND h.successor IS NULL AND
    (n.body IS NOT json_extract(o.payload_json,'$.body') OR n.path IS NOT json_extract(o.payload_json,'$.path')
     OR n.version IS NOT json_extract(o.payload_json,'$.version'))
UNION ALL SELECT 1 FROM history h LEFT JOIN live l ON l.kind=h.kind AND l.id=h.id
  WHERE h.kind NOT IN ('attachment_event','history_pin','folder_event') AND h.successor IS NULL AND (
    (h.removed AND l.id IS NOT NULL) OR
    (NOT h.removed AND (l.rev IS NOT h.rev OR l.scope IS NOT h.scope)))
UNION ALL SELECT 1 FROM conversation_file_sources s JOIN workspace_files f ON f.id=s.file_id JOIN conversations c ON c.id=s.conversation_id
 WHERE f.deleted_at IS NOT NULL OR (c.workspace_id<>f.workspace_id AND NOT EXISTS (SELECT 1 FROM shared_files WHERE file_id=f.id))
UNION ALL SELECT 1 FROM conversation_note_sources s JOIN notes n ON n.id=s.note_id JOIN conversations c ON c.id=s.conversation_id
 WHERE c.workspace_id<>n.workspace_id
UNION ALL SELECT 1 FROM shared_files s JOIN workspace_files f ON s.file_id=f.id WHERE f.deleted_at IS NOT NULL
UNION ALL SELECT 1 FROM sync_processed WHERE trim(op_id)=''
UNION ALL SELECT 1 FROM sync_progress WHERE trim(cursor)=''
UNION ALL SELECT 1 FROM local_meta m WHERE m.key GLOB 'pending_upload:*' AND
  (json_extract(value,'$.version') NOT IN (1,2) OR json_extract(value,'$.count') NOT BETWEEN 1 AND (SELECT count(*) FROM sync_outbox)+(SELECT count(*) FROM sync_replay)
   OR length(json_extract(value,'$.digest'))<>64 OR json_extract(value,'$.digest') GLOB '*[^0-9a-f]*'
   OR trim(json_extract(value,'$.id'))='')
LIMIT 1
