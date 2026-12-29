use super::*;

pub(super) fn read(db: &Connection, input: Value) -> Result<Value, (u16, Value)> {
    let bad = || failure_value(400, "缺少筆記版本");
    let id = input["id"].as_str().ok_or_else(bad)?;
    let revision = input["revision"].as_str().ok_or_else(bad)?;
    let changed = db
        .execute(
            "DELETE FROM local_meta WHERE key='unread_note:' || ?1 AND value=?2
             AND EXISTS(SELECT 1 FROM notes WHERE id=?1 AND revision_id=?2 AND version=?3)",
            params![id, revision, input["version"].as_i64().ok_or_else(bad)?],
        )
        .map_err(database_error)?;
    Ok(json!({"read":changed == 1}))
}

pub(super) fn list(db: &Connection, scope: &str) -> Result<Value, (u16, Value)> {
    let mut result = json!({});
    if !db
        .prepare("SELECT 1 FROM local_meta WHERE key='sync_settings'
            UNION ALL SELECT 1 FROM sync_connections WHERE is_primary=1")
        .and_then(|mut s| s.exists([]))
        .map_err(database_error)?
    {
        return Ok(result);
    }
    let mut stmt = db
        .prepare(
            "SELECT n.id,n.version,CASE WHEN pending.resource_id IS NOT NULL THEN 'upload'
           ELSE 'download' END,n.revision_id FROM notes n
         LEFT JOIN (SELECT DISTINCT resource_id FROM sync_outbox WHERE resource_type='note'
           UNION SELECT json_extract(r.operation,'$.resourceId') FROM sync_replay r
           JOIN sync_connections c ON c.dataset=r.dataset AND c.is_primary=1
           WHERE json_extract(r.operation,'$.resourceType')='note' AND NOT EXISTS(
             SELECT 1 FROM sync_processed p WHERE p.dataset_id=c.dataset AND p.endpoint_id=c.endpoint AND p.op_id=r.op_id))
           pending ON pending.resource_id=n.id
         LEFT JOIN local_meta m ON m.key='unread_note:' || n.id AND m.value=n.revision_id
         WHERE n.workspace_id=?1 AND (pending.resource_id IS NOT NULL OR m.key IS NOT NULL)",
        )
        .map_err(database_error)?;
    let mut rows = stmt.query([scope]).map_err(database_error)?;
    while let Some(row) = rows.next().map_err(database_error)? {
        let id: String = row.get(0).map_err(database_error)?;
        result[id] = json!({
            "version":row.get::<_,i64>(1).map_err(database_error)?,
            "direction":row.get::<_,String>(2).map_err(database_error)?,
            "revision":row.get::<_,String>(3).map_err(database_error)?
        });
    }
    Ok(result)
}
