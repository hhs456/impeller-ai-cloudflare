use super::{database_error, failure_value, new_id, parse_body, record_operation, sync_outbox};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

pub(super) fn workspace_list(connection: &Connection) -> Result<Vec<Value>, (u16, Value)> {
    let mut statement = connection.prepare(
        "SELECT w.id, w.name, w.description, count(n.id) FROM workspaces w
         LEFT JOIN notes n ON n.workspace_id = w.id GROUP BY w.id ORDER BY w.name COLLATE NOCASE, w.id"
    ).map_err(database_error)?;
    let rows = statement
        .query_map([], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?, "name": row.get::<_, String>(1)?,
                "description": row.get::<_, String>(2)?, "note_count": row.get::<_, i64>(3)?
            }))
        })
        .map_err(database_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(database_error)
}

pub(super) fn workspace_exists(connection: &Connection, id: &str) -> Result<(), (u16, Value)> {
    let found = connection
        .query_row("SELECT 1 FROM workspaces WHERE id = ?1", [id], |_| Ok(()))
        .optional()
        .map_err(database_error)?
        .is_some();
    if found {
        Ok(())
    } else {
        Err(failure_value(404, "找不到工作區。"))
    }
}

pub(super) fn get_workspace(connection: &Connection, id: &str) -> Result<Value, (u16, Value)> {
    let workspace = connection.query_row(
        "SELECT w.id, w.name, w.description, w.revision_id, w.updated_at,
            (SELECT count(*) FROM notes n WHERE n.workspace_id = w.id)
         FROM workspaces w WHERE w.id = ?1",
        [id],
        |row| Ok(json!({
            "id": row.get::<_, String>(0)?, "name": row.get::<_, String>(1)?,
            "description": row.get::<_, String>(2)?, "revision_id": row.get::<_, String>(3)?,
            "updated_at": row.get::<_, String>(4)?, "note_count": row.get::<_, i64>(5)?
        })),
    ).optional().map_err(database_error)?
      .ok_or_else(|| failure_value(404, "找不到工作區。"))?;
    Ok(json!({ "workspace": workspace }))
}

pub(super) fn create_workspace(connection: &Connection, body: Option<&str>) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if name.is_empty() || name.chars().count() > 80 {
        return Err(failure_value(400, "工作區名稱需為 1 到 80 個字元。"));
    }
    let description = input
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    let id = new_id("ws");
    let revision = new_id("rev");
    let workspace = json!({ "id": id, "name": name, "description": description, "note_count": 0 });
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    transaction
        .execute(
            "INSERT INTO workspaces(id, name, description, revision_id) VALUES(?1, ?2, ?3, ?4)",
            params![id, name, description, revision],
        )
        .map_err(database_error)?;
    record_operation(
        &transaction,
        "workspace",
        &id,
        &id,
        None,
        &revision,
        &workspace,
        None,
    )?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "workspace": workspace }))
}

pub(super) fn update_workspace(
    connection: &Connection,
    id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    let current = get_workspace(&transaction, id)?["workspace"].clone();
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_else(|| current["name"].as_str().unwrap_or(""));
    let description = input
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or_else(|| current["description"].as_str().unwrap_or(""));
    let name = name.trim();
    let description = description.trim();
    if !input.get("name").is_some() && !input.get("description").is_some() {
        return Err(failure_value(400, "未指定要更新的工作區欄位。"));
    }
    if name.is_empty() || name.chars().count() > 80 || description.chars().count() > 500 {
        return Err(failure_value(400, "工作區名稱或說明長度無效。"));
    }
    let collision: bool = transaction
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM workspaces WHERE lower(name) = lower(?1) AND id != ?2)",
            params![name, id],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    if collision {
        return Err(failure_value(409, "工作區名稱已存在；沒有更新任何欄位。"));
    }
    let base_revision = current["revision_id"].as_str().unwrap_or("").to_string();
    let revision = new_id("rev");
    transaction
        .execute(
            "UPDATE workspaces SET name = ?1, description = ?2, revision_id = ?3,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?4",
            params![name, description, revision, id],
        )
        .map_err(database_error)?;
    let workspace = get_workspace(&transaction, id)?["workspace"].clone();
    record_operation(
        &transaction,
        "workspace",
        id,
        id,
        Some(&base_revision),
        &revision,
        &workspace,
        None,
    )?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "workspace": workspace }))
}

pub(super) fn delete_workspace(connection: &Connection, id: &str) -> Result<Value, (u16, Value)> {
    let tx = connection.unchecked_transaction().map_err(database_error)?;
    workspace_exists(&tx, id)?;
    let group = new_id("group");
    sync_outbox::record_workspace_cascade(&tx, id, &group)?;
    let base: String = tx.query_row("DELETE FROM workspaces WHERE id=?1 RETURNING revision_id",
        [id], |row| row.get(0)).map_err(database_error)?;
    record_operation(&tx, "workspace", id, id, Some(&base), &new_id("rev"),
        &json!({"deleted":true}), Some(&group))?;
    tx.commit().map_err(database_error)?;
    Ok(json!({"ok":true}))
}
