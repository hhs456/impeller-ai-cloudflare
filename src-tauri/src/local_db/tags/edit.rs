use super::{
    invalidate_tag_page_index, load_tag_value, require_ready_tag_index, supplied_tag_key,
    tag_index_state, tag_page_reference_rows, tag_reference_rows,
    tag_references_for_key, tagged_tag_rows,
};
use super::super::{database_error, failure_value, parse_body, workspace_exists};
use super::super::sync_outbox::record_tag_operation;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use uuid::Uuid;

pub(in crate::local_db) fn create_workspace_tag(
    connection: &Connection,
    workspace_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let input = parse_body(body)?;
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let description = input
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    let key = supplied_tag_key(&input, name).ok_or_else(|| {
        failure_value(
            400,
            "標籤名稱或說明格式錯誤；名稱最多 80 個字元，說明最多 128 KiB。",
        )
    })?;
    if name.chars().count() > 80 || description.len() > 128 * 1024 {
        return Err(failure_value(
            400,
            "標籤名稱或說明格式錯誤；名稱最多 80 個字元，說明最多 128 KiB。",
        ));
    }
    let import_id = input
        .get("importId")
        .map(|value| {
            let id = value.as_str()?;
            let uuid = Uuid::parse_str(id).ok()?;
            (uuid.to_string() == id
                && (1..=8).contains(&uuid.get_version_num())
                && uuid.get_variant() == uuid::Variant::RFC4122)
                .then_some(id)
        });
    if matches!(import_id, Some(None)) {
        return Err(failure_value(400, "匯入標籤 UUID 格式無效。"));
    }
    let import_id = import_id.flatten();
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    if let Some(id) = import_id {
        let occupied: bool = transaction
            .query_row("SELECT EXISTS(SELECT 1 FROM tag_pages WHERE id = ?1)", [id], |row| row.get(0))
            .map_err(database_error)?;
        if occupied {
            return Err(failure_value(409, "此標籤 UUID 不可用，未匯入標籤。"));
        }
    }
    let existing: Option<String> = transaction.query_row(
        "SELECT n.tag_id FROM tag_names n JOIN tag_pages p ON p.id = n.tag_id AND p.workspace_id = n.workspace_id
         WHERE n.workspace_id = ?1 AND n.key = ?2 AND p.status = 'active'",
        params![workspace_id, key], |row| row.get(0)
    ).optional().map_err(database_error)?;
    if let Some(id) = existing {
        if import_id.is_some() {
            return Err(failure_value(409, "此名稱已屬於其他標籤頁。"));
        }
        let tag = load_tag_value(&transaction, workspace_id, &id)?.unwrap();
        return Ok(json!({ "tag": tag, "existing": true }));
    }
    let id = import_id.map(str::to_owned).unwrap_or_else(|| Uuid::new_v4().to_string());
    transaction
        .execute(
            "INSERT INTO tag_pages(id, workspace_id, name, description_md) VALUES(?1, ?2, ?3, ?4)",
            params![id, workspace_id, name, description],
        )
        .map_err(database_error)?;
    transaction.execute(
        "INSERT INTO tag_names(workspace_id, key, tag_id, label, is_primary) VALUES(?1, ?2, ?3, ?4, 1)",
        params![workspace_id, key, id, name]
    ).map_err(database_error)?;
    invalidate_tag_page_index(&transaction, workspace_id)?;
    if description.is_empty() {
        transaction.execute("INSERT INTO tag_page_tag_index(workspace_id, source_tag_id, indexed_version) VALUES(?1, ?2, 1)",
            params![workspace_id, id]).map_err(database_error)?;
    }
    let value = json!({ "id": id, "name": name, "description_md": description,
        "version": 1, "aliases": [], "use_count": 0 });
    record_tag_operation(&transaction, &id, workspace_id, &value)?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "tag": value, "existing": false }))
}

pub(in crate::local_db) fn update_workspace_tag(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let version = input
        .get("version")
        .and_then(Value::as_i64)
        .ok_or_else(|| failure_value(400, "標籤版本格式無效。"))?;
    let description = input
        .get("description")
        .and_then(Value::as_str)
        .ok_or_else(|| failure_value(400, "標籤說明格式錯誤。"))?;
    if description.len() > 128 * 1024 {
        return Err(failure_value(400, "標籤說明格式錯誤或超過 128 KiB。"));
    }
    let current = load_tag_value(connection, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    if current["version"].as_i64() != Some(version) {
        return Err(failure_value(409, "標籤版本或索引狀態已變更，請重新載入。"));
    }
    let next_version = version + 1;
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    transaction
        .execute(
            "UPDATE tag_pages SET description_md = ?1, version = ?2,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE workspace_id = ?3 AND id = ?4 AND version = ?5 AND status = 'active'",
            params![description, next_version, workspace_id, tag_id, version],
        )
        .map_err(database_error)?;
    let updated = json!({ "id": tag_id, "name": current["name"], "description_md": description,
        "version": next_version, "aliases": current["aliases"], "use_count": current["use_count"] });
    record_tag_operation(&transaction, tag_id, workspace_id, &updated)?;
    transaction.commit().map_err(database_error)?;
    let index = tag_index_state(connection, workspace_id)?;
    let tagged_tags = if index["status"] == "ready" {
        Value::Array(tagged_tag_rows(connection, workspace_id, tag_id)?)
    } else {
        Value::Null
    };
    Ok(json!({ "tag": updated, "index": index, "taggedTags": tagged_tags }))
}

pub(in crate::local_db) fn add_workspace_tag_alias(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let version = input
        .get("version")
        .and_then(Value::as_i64)
        .ok_or_else(|| failure_value(400, "標籤版本格式無效。"))?;
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let key = supplied_tag_key(&input, name)
        .ok_or_else(|| failure_value(400, "別名格式錯誤；名稱最多 80 個字元。"))?;
    if name.chars().count() > 80 {
        return Err(failure_value(400, "別名格式錯誤；名稱最多 80 個字元。"));
    }
    let current = load_tag_value(connection, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    if current["version"].as_i64() != Some(version) {
        return Err(failure_value(409, "標籤版本或索引狀態已變更，請重新載入。"));
    }
    let aliases = current["aliases"].as_array().cloned().unwrap_or_default();
    if aliases.len() >= 64 {
        return Err(failure_value(409, "每個標籤頁最多有 64 個別名。"));
    }
    let occupied: Option<String> = connection
        .query_row(
            "SELECT tag_id FROM tag_names WHERE workspace_id = ?1 AND key = ?2",
            params![workspace_id, key],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    if occupied.is_some() {
        return Err(failure_value(409, "此名稱已屬於其他標籤頁。"));
    }
    let next_version = version + 1;
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    transaction.execute(
        "INSERT INTO tag_names(workspace_id, key, tag_id, label, is_primary) VALUES(?1, ?2, ?3, ?4, 0)",
        params![workspace_id, key, tag_id, name]
    ).map_err(database_error)?;
    transaction.execute("UPDATE tag_pages SET version = ?1 WHERE workspace_id = ?2 AND id = ?3 AND version = ?4",
        params![next_version, workspace_id, tag_id, version]).map_err(database_error)?;
    invalidate_tag_page_index(&transaction, workspace_id)?;
    let mut aliases = aliases;
    aliases.push(json!(name));
    let updated = json!({ "id": tag_id, "name": current["name"], "description_md": current["description_md"],
        "version": next_version, "aliases": aliases, "use_count": current["use_count"] });
    record_tag_operation(&transaction, tag_id, workspace_id, &updated)?;
    transaction.commit().map_err(database_error)?;
    Ok(updated)
}

pub(in crate::local_db) fn preview_workspace_tag_rename(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let index = tag_index_state(connection, workspace_id)?;
    if index["status"] != "ready" {
        return Err(failure_value(503, "標籤索引整理中，完成後才能預覽改名。"));
    }
    let input = parse_body(body)?;
    let label = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let key =
        supplied_tag_key(&input, label).ok_or_else(|| failure_value(400, "標籤名稱格式錯誤。"))?;
    if label.chars().count() > 80 {
        return Err(failure_value(400, "標籤名稱格式錯誤。"));
    }
    let tag = load_tag_value(connection, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    let occupied: Option<(String, String)> = connection.query_row(
        "SELECT p.id, p.name FROM tag_names n JOIN tag_pages p ON p.id = n.tag_id AND p.workspace_id = n.workspace_id
         WHERE n.workspace_id = ?1 AND n.key = ?2 AND p.status = 'active'",
        params![workspace_id, key], |row| Ok((row.get(0)?, row.get(1)?))
    ).optional().map_err(database_error)?;
    if let Some((occupied_id, occupied_name)) = occupied {
        if occupied_id != tag_id {
            return Err((
                409,
                json!({ "error": format!("此名稱已屬於「{occupied_name}」標籤頁。"),
                "occupied": { "id": occupied_id, "primary_name": occupied_name } }),
            ));
        }
    }
    let references = tag_reference_rows(connection, workspace_id, tag_id)?;
    let use_count = references.len();
    let total_occurrences = references
        .iter()
        .map(|row| row["occurrences"].as_i64().unwrap_or(0))
        .sum::<i64>();
    Ok(
        json!({ "tag": tag, "name": { "key": key, "label": label }, "references": references,
        "useCount": use_count, "totalOccurrences": total_occurrences }),
    )
}

pub(in crate::local_db) fn rename_workspace_tag(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let index = tag_index_state(connection, workspace_id)?;
    if index["status"] != "ready" {
        return Err(failure_value(503, "標籤索引整理中，完成後才能改名。"));
    }
    let input = parse_body(body)?;
    let version = input
        .get("version")
        .and_then(Value::as_i64)
        .ok_or_else(|| failure_value(400, "標籤改名提交格式錯誤。"))?;
    let label = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let expected = input
        .get("expectedReferences")
        .and_then(Value::as_array)
        .ok_or_else(|| failure_value(400, "標籤改名提交格式錯誤。"))?;
    let new_key = supplied_tag_key(&input, label)
        .ok_or_else(|| failure_value(400, "標籤改名提交格式錯誤。"))?;
    if label.chars().count() > 80 || expected.len() > 500 {
        return Err(failure_value(400, "標籤改名提交格式錯誤。"));
    }
    let current = load_tag_value(connection, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    if current["version"].as_i64() != Some(version) {
        return Err(failure_value(409, "標籤、名稱或引用已變更，請重新預覽。"));
    }
    let references = tag_reference_rows(connection, workspace_id, tag_id)?;
    let mut current_versions = references
        .iter()
        .filter_map(|row| Some((row["id"].as_str()?.to_owned(), row["version"].as_i64()?)))
        .collect::<Vec<_>>();
    let mut expected_versions = expected
        .iter()
        .filter_map(|row| Some((row["id"].as_str()?.to_owned(), row["version"].as_i64()?)))
        .collect::<Vec<_>>();
    current_versions.sort();
    expected_versions.sort();
    if current_versions != expected_versions {
        return Err(failure_value(409, "標籤、名稱或引用已變更，請重新預覽。"));
    }
    let occupied: Option<String> = connection
        .query_row(
            "SELECT tag_id FROM tag_names WHERE workspace_id = ?1 AND key = ?2",
            params![workspace_id, new_key],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    if occupied.as_deref().is_some_and(|id| id != tag_id) {
        return Err(failure_value(409, "此名稱已屬於其他標籤頁。"));
    }
    let previous_key: String = connection
        .query_row(
            "SELECT key FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2 AND is_primary = 1",
            params![workspace_id, tag_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?
        .ok_or_else(|| failure_value(409, "標籤正名索引無效，請重新載入。"))?;
    let next_version = version + 1;
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    if new_key != previous_key {
        transaction.execute("UPDATE tag_names SET is_primary = 0 WHERE workspace_id = ?1 AND tag_id = ?2 AND key = ?3",
            params![workspace_id, tag_id, previous_key]).map_err(database_error)?;
        if occupied.as_deref() == Some(tag_id) {
            transaction.execute("UPDATE tag_names SET label = ?1, is_primary = 1 WHERE workspace_id = ?2 AND tag_id = ?3 AND key = ?4",
                params![label, workspace_id, tag_id, new_key]).map_err(database_error)?;
        } else {
            transaction.execute("INSERT INTO tag_names(workspace_id, key, tag_id, label, is_primary) VALUES(?1, ?2, ?3, ?4, 1)",
                params![workspace_id, new_key, tag_id, label]).map_err(database_error)?;
        }
    } else {
        transaction.execute("UPDATE tag_names SET label = ?1 WHERE workspace_id = ?2 AND tag_id = ?3 AND key = ?4",
            params![label, workspace_id, tag_id, new_key]).map_err(database_error)?;
    }
    transaction.execute("UPDATE tag_pages SET name = ?1, version = ?2,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE workspace_id = ?3 AND id = ?4 AND version = ?5",
        params![label, next_version, workspace_id, tag_id, version]).map_err(database_error)?;
    invalidate_tag_page_index(&transaction, workspace_id)?;
    let updated = load_tag_value(&transaction, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    record_tag_operation(&transaction, tag_id, workspace_id, &updated)?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "ok": true, "tag": updated }))
}

pub(in crate::local_db) fn preview_tag_alias_removal(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    require_ready_tag_index(connection, workspace_id)?;
    let input = parse_body(body)?;
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let key =
        supplied_tag_key(&input, name).ok_or_else(|| failure_value(400, "標籤名稱格式錯誤。"))?;
    let row: Option<(String, i64)> = connection.query_row(
        "SELECT label, is_primary FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2 AND key = ?3",
        params![workspace_id, tag_id, key], |row| Ok((row.get(0)?, row.get(1)?))
    ).optional().map_err(database_error)?;
    let Some((label, is_primary)) = row else {
        return Err(failure_value(404, "找不到此別名。"));
    };
    if is_primary == 1 {
        return Err(failure_value(409, "正名不可當作別名移除；請使用改名操作。"));
    }
    let references = tag_references_for_key(connection, workspace_id, tag_id, &key)?;
    let page_references = tag_page_reference_rows(connection, workspace_id, tag_id, Some(&key))?;
    Ok(json!({ "name": label, "references": references, "tagPageReferences": page_references }))
}

pub(in crate::local_db) fn remove_tag_alias(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    require_ready_tag_index(connection, workspace_id)?;
    let input = parse_body(body)?;
    let version = input
        .get("version")
        .and_then(Value::as_i64)
        .ok_or_else(|| failure_value(400, "標籤版本格式錯誤。"))?;
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let key =
        supplied_tag_key(&input, name).ok_or_else(|| failure_value(400, "標籤名稱格式錯誤。"))?;
    let current = load_tag_value(connection, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    if current["version"].as_i64() != Some(version) {
        return Err(failure_value(
            409,
            "別名仍有引用，或標籤版本／索引已變更；請重新預覽。",
        ));
    }
    let existing: Option<i64> = connection
        .query_row(
            "SELECT is_primary FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2 AND key = ?3",
            params![workspace_id, tag_id, key],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    if existing != Some(0)
        || !tag_references_for_key(connection, workspace_id, tag_id, &key)?.is_empty()
        || !tag_page_reference_rows(connection, workspace_id, tag_id, Some(&key))?.is_empty()
    {
        return Err(failure_value(
            409,
            "別名仍有引用，或標籤版本／索引已變更；請重新預覽。",
        ));
    }
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    transaction.execute("DELETE FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2 AND key = ?3 AND is_primary = 0",
        params![workspace_id, tag_id, key]).map_err(database_error)?;
    transaction.execute("UPDATE tag_pages SET version = version + 1 WHERE workspace_id = ?1 AND id = ?2 AND version = ?3",
        params![workspace_id, tag_id, version]).map_err(database_error)?;
    invalidate_tag_page_index(&transaction, workspace_id)?;
    let updated = load_tag_value(&transaction, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    record_tag_operation(&transaction, tag_id, workspace_id, &updated)?;
    transaction.commit().map_err(database_error)?;
    Ok(updated)
}
