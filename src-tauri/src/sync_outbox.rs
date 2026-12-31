//! Local mutations only. Remote apply preserves incoming revisions and uses
//! row writes directly, never these revision generators or outbox inserts.
use super::{database_error, failure_value, new_id, portable_metadata};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::{json, Value};

pub(super) fn portable_message(db: &Connection, id: &str, raw: String) -> rusqlite::Result<String> {
    let mut payload: Value =
        serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?;

    let detail = db
        .query_row(
            "SELECT reasoning,tool_events_json,timeline_json,proposal_json FROM messages
        WHERE id=?1 AND is_control=0",
            [id],
            |row| {
                let parse = |i: usize| -> rusqlite::Result<Value> {
                    Ok(row
                        .get::<_, Option<String>>(i)?
                        .and_then(|v| serde_json::from_str(&v).ok())
                        .unwrap_or(Value::Null))
                };
                payload["reasoning"] = json!(row.get::<_, Option<String>>(0)?);
                Ok((parse(1)?, parse(2)?, parse(3)?))
            },
        )
        .optional()?;
    let (events, timeline, proposal) = detail.unwrap_or_default();
    let metadata = portable_metadata(&payload["sources"], &events, &timeline, &proposal);
    if let Value::Object(fields) = metadata {
        payload
            .as_object_mut()
            .ok_or(rusqlite::Error::InvalidQuery)?
            .extend(fields);
    }
    Ok(payload.to_string())
}

pub(super) fn record_usage(
    tx: &Transaction<'_>,
    id: &str,
    group: &str,
) -> Result<(), (u16, Value)> {
    let revision = new_id("rev");
    let count = tx
        .execute(
            "INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,
             new_revision_id,payload_json,group_id)
         SELECT ?1,'ai_call',id,scope,revision_id,?2,payload,?3 FROM sync_usage WHERE id=?4",
            params![new_id("op"), revision, group, id],
        )
        .map_err(database_error)?;
    if count != 1 {
        return Err(failure_value(409, "用量事件或訊息關聯無效。"));
    }
    tx.execute(
        "UPDATE ai_calls SET revision_id=?1 WHERE id=?2",
        params![revision, id],
    )
    .map_err(database_error)?;
    Ok(())
}

pub(super) fn record_message(
    tx: &Transaction<'_>,
    id: &str,
    group: &str,
) -> Result<(), (u16, Value)> {
    let revision = new_id("rev");
    let raw = tx
        .query_row(
            "SELECT payload FROM sync_message_values WHERE id=?1",
            [id],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    let payload = portable_message(tx, id, raw).map_err(database_error)?;
    let count = tx
        .execute(
            "INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,
             new_revision_id,payload_json,group_id)
         SELECT ?1,'message',id,conversation_id,revision_id,?2,?5,?3
         FROM messages WHERE id=?4 AND is_control=0",
            params![new_id("op"), revision, group, id, payload],
        )
        .map_err(database_error)?;
    if count != 1 {
        return Err(failure_value(409, "訊息已變更或不存在。"));
    }
    tx.execute(
        "UPDATE messages SET revision_id=?1 WHERE id=?2",
        params![revision, id],
    )
    .map_err(database_error)?;
    Ok(())
}

// Snapshot descendants before SQLite cascades remove their revision IDs.
pub(super) fn record_message_deletions(
    tx: &Transaction<'_>,
    conversation: &str,
    after: Option<(&str, &str)>,
    group: &str,
) -> Result<(), (u16, Value)> {
    tx.execute(
        "WITH RECURSIVE removed(id) AS (
            SELECT id FROM messages WHERE conversation_id=?1 AND
                (?2 IS NULL OR (id != ?2 AND (reply_to_message_id=?2 OR (created_at,id)>(?3,?2))))
            UNION
            SELECT m.id FROM messages m JOIN removed r ON m.reply_to_message_id=r.id
        )
        INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,
            new_revision_id,payload_json,group_id)
        SELECT 'op_' || lower(hex(randomblob(16))), 'message', m.id, m.conversation_id,
            m.revision_id, 'rev_' || lower(hex(randomblob(16))), ?4, ?5
        FROM removed JOIN messages m ON m.id=removed.id WHERE m.is_control=0",
        params![
            conversation,
            after.map(|v| v.0),
            after.map(|v| v.1),
            json!({"deleted":true}).to_string(),
            group
        ],
    )
    .map_err(database_error)?;
    Ok(())
}

pub(super) fn record_tag_operation(
    tx: &Transaction<'_>,
    id: &str,
    workspace: &str,
    value: &Value,
) -> Result<(), (u16, Value)> {
    record_grouped_tag(tx, id, workspace, value, None)
}

pub(super) fn record_grouped_tag(
    tx: &Transaction<'_>,
    id: &str,
    workspace: &str,
    value: &Value,
    group: Option<&str>,
) -> Result<(), (u16, Value)> {
    let base: Option<String> = tx.query_row(
        "SELECT revision_id FROM tag_pages WHERE workspace_id = ?1 AND id = ?2 AND version = ?3",
        params![workspace, id, value["version"].as_i64()],
        |row| row.get(0),
    ).map_err(database_error)?;
    let revision = new_id("rev");
    tx.execute(
        "UPDATE tag_pages SET revision_id = ?1 WHERE workspace_id = ?2 AND id = ?3",
        params![revision, workspace, id],
    )
    .map_err(database_error)?;
    let mut payload = value.clone();
    if let Some(fields) = payload.as_object_mut() {
        fields.remove("use_count");
    }
    record_operation(
        tx,
        "tag",
        id,
        workspace,
        base.as_deref(),
        &revision,
        &payload,
        group,
    )
}

pub(super) fn record_operation(
    transaction: &Transaction<'_>,
    resource_type: &str,
    resource_id: &str,
    scope_id: &str,
    base_revision_id: Option<&str>,
    revision_id: &str,
    payload: &Value,
    group: Option<&str>,
) -> Result<(), (u16, Value)> {
    let payload =
        serde_json::to_string(payload).map_err(|_| failure_value(500, "無法序列化本機資料。"))?;
    transaction.execute(
        "INSERT INTO sync_outbox(op_id, resource_type, resource_id, scope_id, base_revision_id, new_revision_id, payload_json, group_id)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![new_id("op"), resource_type, resource_id, scope_id, base_revision_id, revision_id, payload, group],
    ).map_err(database_error)?;
    Ok(())
}

pub(super) fn record_preferences(tx: &Transaction<'_>) -> Result<(), (u16, Value)> {
    let revision = new_id("rev");
    tx.execute(
        "INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,
            base_revision_id,new_revision_id,payload_json)
        SELECT ?1,'ai_preferences','default','global',revision_id,?2,json_patch(payload,json_object('profile',json((SELECT value FROM local_meta WHERE key='shared_profile')))) FROM sync_preferences",
        params![new_id("op"), revision],
    )
    .map_err(database_error)?;
    tx.execute("UPDATE ai_preferences SET revision_id=?1", [revision])
        .map_err(database_error)?;
    Ok(())
}

pub(super) fn record_usage_deletions(
    tx: &Transaction<'_>,
    id: &str,
    group: &str,
) -> Result<(), (u16, Value)> {
    tx.execute(
        "INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,
            new_revision_id,payload_json,group_id)
        SELECT 'op_'||lower(hex(randomblob(16))), 'ai_call',id,conversation_id,revision_id,
            'rev_'||lower(hex(randomblob(16))),?2,?3 FROM ai_calls WHERE conversation_id=?1",
        params![id, json!({"deleted":true}).to_string(), group],
    )
    .map_err(database_error)?;
    Ok(())
}

pub(super) fn record_workspace_cascade(
    tx: &Transaction<'_>,
    id: &str,
    group: &str,
) -> Result<(), (u16, Value)> {
    // Capture the entire cascade before foreign keys remove its revision history.
    tx.execute(
        "WITH removed(kind, id, scope, base) AS (
            SELECT 'message', m.id, m.conversation_id, m.revision_id
            FROM messages m JOIN conversations c ON c.id=m.conversation_id
            WHERE c.workspace_id=?1 AND m.is_control=0
            UNION ALL SELECT 'ai_call', a.id, a.conversation_id, a.revision_id
            FROM ai_calls a JOIN conversations c ON c.id=a.conversation_id WHERE c.workspace_id=?1
            UNION ALL SELECT 'conversation', id, workspace_id, revision_id FROM conversations WHERE workspace_id=?1
            UNION ALL SELECT 'note', id, workspace_id, revision_id FROM notes WHERE workspace_id=?1
            UNION ALL SELECT 'tag', id, workspace_id, revision_id FROM tag_pages WHERE workspace_id=?1 AND status!='deleted'
        )
        INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,
            new_revision_id,payload_json,group_id)
        SELECT 'op_' || lower(hex(randomblob(16))), kind, id, scope, base,
            'rev_' || lower(hex(randomblob(16))), ?2, ?3 FROM removed",
        params![id, json!({"deleted":true}).to_string(), group],
    ).map_err(database_error)?;
    Ok(())
}
