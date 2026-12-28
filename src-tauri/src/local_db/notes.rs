use super::wiki::{validate_wiki_change, wiki_frontmatter, wiki_membership, wiki_snapshot};
use super::{
    conversation_by_id, conversation_for_note, conversation_revision, database_error, failure_value,
    new_id, parse_body, record_operation, workspace_exists,
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};

pub(super) fn create_note(connection: &Connection, body: Option<&str>) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let workspace_id = input
        .get("workspaceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let path = input
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("");
    let content = input.get("body").and_then(Value::as_str).unwrap_or("");
    let normalized = normalize_note_path(path)?;
    let path = normalized.as_str();
    workspace_exists(connection, workspace_id)?;
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    let result = insert_note(&transaction, workspace_id, path, content, None)?;
    transaction.commit().map_err(database_error)?;
    Ok(result)
}

pub(super) fn insert_note(
    transaction: &Transaction<'_>,
    workspace_id: &str,
    path: &str,
    content: &str,
    group: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let id = new_id("note");
    let revision = new_id("rev");
    let note = insert_note_row(transaction, &id, workspace_id, path, content, &revision)?;
    record_operation(
        transaction,
        "note",
        &id,
        workspace_id,
        None,
        &revision,
        &note,
        group,
    )?;

    Ok(json!({ "note": note }))
}

// Row writes accept an explicit revision and never echo changes to the outbox.
// Only the local wrapper allocates IDs and records an operation.
pub(super) fn insert_note_row(
    transaction: &Transaction<'_>,
    id: &str,
    workspace_id: &str,
    path: &str,
    content: &str,
    revision: &str,
) -> Result<Value, (u16, Value)> {
    let note = json!({ "id": id, "workspace_id": workspace_id, "path": path,
        "title": title_from_path(path), "body": content, "version": 1,
        "embedding_status": "pending" });

    transaction.execute(
        "INSERT INTO notes(id, workspace_id, path, title, body, version, revision_id) VALUES(?1, ?2, ?3, ?4, ?5, 1, ?6)",
        params![id, workspace_id, path, title_from_path(path), content, revision],
    ).map_err(|error| note_insert_error(error))?;
    Ok(note)
}

// Match shared/note-markdown.ts delimiters. Changed YAML can contain escaped alias keys.
pub(super) fn update_note(
    connection: &Connection,
    note_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let tx = connection.unchecked_transaction().map_err(database_error)?;
    let result = update_in(&tx,note_id,input,false)?;
    tx.commit().map_err(database_error)?;
    Ok(result)
}

pub(super) fn update_in(transaction:&Transaction<'_>,note_id:&str,input:Value,restore:bool)->Result<Value,(u16,Value)> {
    update_inner(transaction,note_id,&input,restore,None)
}

pub(super) fn update_group(tx:&Transaction<'_>,id:&str,input:&Value,group:&str)->Result<Value,(u16,Value)>{
    update_inner(tx,id,input,false,Some(group))
}

fn update_inner(transaction:&Transaction<'_>,note_id:&str,input:&Value,restore:bool,group:Option<&str>)->Result<Value,(u16,Value)>{
    let content = input.get("body").and_then(Value::as_str).unwrap_or("");
    let expected_version = input
        .get("version")
        .and_then(Value::as_i64)
        .ok_or_else(|| failure_value(400, "筆記版本格式無效。"))?;
    let existing =
        note_row(&transaction, note_id)?.ok_or_else(|| failure_value(404, "找不到筆記。"))?;
    let path = input
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or(&existing.path);
    let normalized;
    let path = if path == existing.path {
        path
    } else {
        normalized = normalize_note_path(path)?;
        normalized.as_str()
    };
    if expected_version != existing.version {
        return Err((
            409,
            json!({ "error": "筆記已在其他位置更新。", "code": "note_version_conflict", "current": existing.value }),
        ));
    }
    let revision = new_id("rev");
    let next_version = existing.version + 1;
    let note = json!({ "id": existing.id, "workspace_id": existing.workspace_id, "path": path,
        "title": title_from_path(path), "body": content, "version": next_version,
        "embedding_status": "pending" });
    let needs_snapshot = path != existing.path
        || wiki_frontmatter(existing.value["body"].as_str().unwrap_or_default())
            != wiki_frontmatter(content);
    // Match the exact ordered membership read by wiki_snapshot before committing the edit.
    if input
        .get("workspaceId")
        .is_some_and(|id| id != existing.workspace_id.as_str())
        || (group.is_none() && !restore && (needs_snapshot || input.get("wikiMembership").is_some())
            && input["wikiMembership"] != wiki_membership(&transaction, &existing.workspace_id)?)
    {
        return Err((
            409,
            json!({ "error": "工作區筆記在 Wiki 連結檢查期間已變更，請重新載入後再試。",
                "code": "wiki_snapshot_changed", "current": existing.value }),
        ));
    }
    if group.is_none() && needs_snapshot {
        validate_wiki_change(&transaction, &existing.workspace_id, &note, false)?;
    }
    let changed = transaction.execute(
        "UPDATE notes SET path = ?1, title = ?2, body = ?3, version = ?4, embedding_status = 'pending',
         revision_id = ?5, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?6 AND version = ?7",
        params![path, title_from_path(path), content, next_version, revision, note_id, expected_version],
    ).map_err(|error| note_update_error(error))?;
    if changed != 1 {
        return Err(failure_value(
            409,
            "筆記在儲存期間已更新，請重新載入後再試。",
        ));
    }
    record_operation(
        &transaction,
        "note",
        note_id,
        &existing.workspace_id,
        Some(&existing.revision_id),
        &revision,
        &note,
        group,
    )?;
    super::history::saved(transaction,note_id,&existing.revision_id,content,restore).map_err(database_error)?;
    transaction.execute("UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.noteHistory.savedAt',?1,'$.noteHistory.restored',?2)
        WHERE new_revision_id=?3 AND json_type(payload_json,'$.noteHistory')='object'",
        params![existing.value["updated_at"].as_str(),restore,revision]).map_err(database_error)?;
    Ok(json!({ "note": note }))
}

pub(super) fn get_note(connection: &Connection, id: &str) -> Result<Value, (u16, Value)> {
    note_row(connection, id)?
        .map(|note| note.value)
        .ok_or_else(|| failure_value(404, "找不到筆記。"))
}

pub(super) struct StoredNote {
    pub(super) id: String,
    pub(super) workspace_id: String,
    pub(super) path: String,
    pub(super) version: i64,
    pub(super) revision_id: String,
    pub(super) value: Value,
}

pub(super) fn delete_note(connection: &Connection, id: &str) -> Result<Value, (u16, Value)> {
    let tx = connection.unchecked_transaction().map_err(database_error)?;
    delete_in(&tx,id)?;
    tx.commit().map_err(database_error)?;
    Ok(json!({"ok":true}))
}

pub(super) fn delete_in(tx:&Transaction<'_>,id:&str)->Result<(),(u16,Value)>{
    let note = note_row(&tx, id)?.ok_or_else(|| failure_value(404, "找不到筆記。"))?;
    validate_wiki_change(&tx, &note.workspace_id, &json!({"id":id}), true)?;
    let group = new_id("group");
    if let Some(anchor) = conversation_for_note(&tx, id)? {
        let cid = anchor["id"].as_str().ok_or_else(|| failure_value(409, "錨定對話已變更。"))?;
        let base = conversation_revision(&tx, cid)?;
        let revision = new_id("rev");
        let changed = tx.execute(
            "UPDATE conversations SET note_id=NULL, revision_id=?1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
             WHERE id=?2 AND note_id=?3 AND workspace_id=?4",
            params![revision, cid, id, note.workspace_id],
        ).map_err(database_error)?;
        if changed != 1 {
            return Err(failure_value(409, "錨定對話已變更。"));
        }
        let updated = conversation_by_id(&tx, cid)?.ok_or_else(|| failure_value(404, "找不到對話。"))?;
        record_operation(&tx, "conversation", cid, &note.workspace_id, Some(&base),
            &revision, &updated, Some(&group))?;
    }
    tx.execute("DELETE FROM notes WHERE id=?1", [id]).map_err(database_error)?;
    record_operation(&tx, "note", id, &note.workspace_id, Some(&note.revision_id),
        &new_id("rev"), &json!({"deleted":true}), Some(&group))?;
    super::history::saved(&tx,id,&note.revision_id,"",false).map_err(database_error)?;
    Ok(())
}

pub(super) fn rename_agent_note(
    connection: &Connection,
    note_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let new_path = input
        .get("newPath")
        .and_then(Value::as_str)
        .unwrap_or("");
    let expected_version = input
        .get("expectedVersion")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let note = note_row(connection, note_id)?.ok_or_else(|| failure_value(404, "找不到筆記。"))?;
    if note.version != expected_version {
        return Err(failure_value(409, "筆記版本已變更；未重新命名。"));
    }
    let new_path = normalize_note_path(new_path)?;
    let snapshot = wiki_snapshot(connection, &note.workspace_id)?;
    let has_links = snapshot["notes"].as_array().is_some_and(|notes| {
        notes.iter().any(|other| {
            other["id"] != note_id
                && other["body"]
                    .as_str()
                    .is_some_and(|body| body.contains("[["))
        })
    });
    if has_links {
        return Err(failure_value(
            503,
            "此工作區含有 Wiki 連結；原生改名無法完整比對所有引用，因此未改名。",
        ));
    }
    let anchored: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM conversations WHERE note_id = ?1)",
            [note_id],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    if anchored {
        return Err(failure_value(
            409,
            "錨定筆記不可由 Agent 改名；請在編輯面板操作。",
        ));
    }
    let members: Vec<_> = snapshot["notes"].as_array().into_iter().flatten()
        .map(|n| json!([n["id"], n["version"]])).collect();
    let body = json!({ "body": note.value["body"], "path": new_path, "version": expected_version,
        "wikiMembership": members })
        .to_string();
    update_note(connection, note_id, Some(&body))
}

pub(super) fn note_row(connection: &Connection, id: &str) -> Result<Option<StoredNote>, (u16, Value)> {
    connection.query_row(
        "SELECT id, workspace_id, path, title, body, version, embedding_status, updated_at, revision_id
         FROM notes WHERE id = ?1", [id], |row| {
            let value = note_from_row(row)?;
            Ok(StoredNote {
                id: row.get(0)?, workspace_id: row.get(1)?, path: row.get(2)?,
                version: row.get(5)?, revision_id: row.get(8)?, value,
            })
        }
    ).optional().map_err(database_error)
}

pub(super) fn note_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({ "id": row.get::<_, String>(0)?, "workspace_id": row.get::<_, String>(1)?,
        "path": row.get::<_, String>(2)?, "title": row.get::<_, String>(3)?,
        "body": row.get::<_, String>(4)?, "version": row.get::<_, i64>(5)?,
        "embedding_status": row.get::<_, String>(6)?, "updated_at": row.get::<_, String>(7)? }),
    )
}

// Match worker/domain.ts, including ECMAScript trim and UTF-16 segment lengths.
pub(super) fn normalize_note_path(input: &str) -> Result<String, (u16, Value)> {
    let path = input
        .trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
        .replace('\\', "/");
    if path.contains([':', '\0'])
        || !path.to_ascii_lowercase().ends_with(".md")
        || path.split('/').enumerate().any(|(i, part)| {
            i >= 12 || part.is_empty() || part.starts_with('.') || part.encode_utf16().count() > 180
        })
    {
        return Err(failure_value(400, "筆記路徑格式無效。"));
    }
    Ok(path)
}

// Frozen pre-R1 snapshots retain the old acceptance rules and exact bytes.
pub(super) fn validate_snapshot_path(path: &str) -> Result<(), (u16, Value)> {
    let invalid = path.is_empty()
        || path.len() > 300
        || !path.to_lowercase().ends_with(".md")
        || path.starts_with('/')
        || path.contains('\\')
        || path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        || path.chars().any(char::is_control);
    if invalid && !normalize_note_path(path).is_ok_and(|normalized| normalized == path) {
        Err(failure_value(400, "筆記路徑格式無效。"))
    } else {
        Ok(())
    }
}

pub(super) fn title_from_path(path: &str) -> String {
    let filename = path.rsplit('/').next().unwrap_or(path);
    if filename.to_ascii_lowercase().ends_with(".md") {
        filename[..filename.len() - 3].to_owned()
    } else {
        filename.to_owned()
    }
}

pub(super) fn note_insert_error(error: rusqlite::Error) -> (u16, Value) {
    match error {
        rusqlite::Error::SqliteFailure(code, _)
            if code.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE =>
        {
            (
                409,
                json!({ "error": "此工作區已有相同路徑的筆記。", "code": "note_path_conflict" }),
            )
        }
        other => database_error(other),
    }
}

pub(super) fn note_update_error(error: rusqlite::Error) -> (u16, Value) {
    note_insert_error(error)
}

pub(super) fn history(db: &Connection, id: &str, before: i64) -> rusqlite::Result<Value> {
    // Use the local sequence for stable pagination even when device clocks differ.
    let mut stmt = db.prepare(
        "SELECT id, action, recorded_at, version, title, path, coalesce(pinned,0), important FROM note_history LEFT JOIN history_meta ON entry=id
         WHERE note_id = ?1 AND id < ?2 ORDER BY id DESC LIMIT 31",
    )?;
    let mut entries = stmt.query_map(params![id, before], |row| {
        Ok(json!({
            "id": row.get::<_, i64>(0)?.to_string(),
            "action": row.get::<_, String>(1)?,
            "recordedAt": row.get::<_, String>(2)?,
            "version": row.get::<_, i64>(3)?,
            "title": row.get::<_, String>(4)?,
            "path": row.get::<_, String>(5)?,
            "pinned": row.get::<_,bool>(6)?, "important":row.get::<_,Option<String>>(7)?,
        }))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    let more = entries.len() > 30;
    entries.truncate(30);
    Ok(json!({ "entries": entries, "hasMore": more }))
}
