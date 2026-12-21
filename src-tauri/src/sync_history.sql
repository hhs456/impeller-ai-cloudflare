-- Only explicitly saved preferences are portable. Index configuration stays local.
ALTER TABLE ai_preferences ADD COLUMN revision_id TEXT;
ALTER TABLE ai_calls ADD COLUMN revision_id TEXT;
CREATE VIEW sync_preferences AS
SELECT revision_id, json_object('default_model',default_model,'notes_enabled',notes_enabled,
    'web_enabled',web_enabled,'temperature',temperature,'max_tokens',max_tokens,
    'max_tool_calls',max_tool_calls,'system_instructions',system_instructions) AS payload
FROM ai_preferences WHERE id=1;

CREATE VIEW sync_usage AS
SELECT id, coalesce(conversation_id,'global') AS scope, revision_id,
    json_object('id',id,'conversation_id',conversation_id,'message_id',message_id,
        'call_type',call_type,'provider',provider,'model',model,'input_tokens',input_tokens,
        'output_tokens',output_tokens,'cached_tokens',cached_tokens,'cost_usd',cost_usd,
        'input_price_per_million',input_price_per_million,'output_price_per_million',output_price_per_million,
        'usage_status',usage_status,'cost_source',cost_source,'created_at',created_at) AS payload
FROM ai_calls WHERE message_id IS NULL OR EXISTS (
    SELECT 1 FROM messages m WHERE m.id=ai_calls.message_id
      AND m.conversation_id=ai_calls.conversation_id AND m.is_control=0
);

UPDATE ai_preferences SET revision_id='rev_'||lower(hex(randomblob(16)));
UPDATE ai_calls SET revision_id='rev_'||lower(hex(randomblob(16)));
INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json)
SELECT 'op_'||lower(hex(randomblob(16))), 'ai_preferences','default','global',revision_id,payload
FROM sync_preferences;
INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json,group_id)
SELECT 'op_'||lower(hex(randomblob(16))), 'ai_call',id,scope,revision_id,payload,
    'initial_messages_'||scope FROM sync_usage;
PRAGMA user_version=11;
