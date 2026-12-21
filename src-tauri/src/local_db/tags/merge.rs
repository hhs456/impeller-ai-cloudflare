use super::{
    expected_tag_refs_match, invalidate_tag_page_index, load_tag_value, require_ready_tag_index,
    tag_names, tag_page_reference_rows, tag_reference_rows,
};
use super::super::{database_error, failure_value, new_id, parse_body};
use super::super::sync_outbox::{record_grouped_tag, record_tag_operation};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

pub(in crate::local_db) fn preview_tag_delete(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
) -> Result<Value, (u16, Value)> {
    require_ready_tag_index(connection, workspace_id)?;
    let tag = load_tag_value(connection, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    let references = tag_reference_rows(connection, workspace_id, tag_id)?;
    let page_references = tag_page_reference_rows(connection, workspace_id, tag_id, None)?;
    let total_occurrences = references
        .iter()
        .map(|row| row["occurrences"].as_i64().unwrap_or(0))
        .sum::<i64>();
    Ok(
        json!({ "status": "ready", "tag": tag, "references": references, "tagPageReferences": page_references,
        "useCount": references.len(), "totalOccurrences": total_occurrences,
        "deletable": references.is_empty() && page_references.is_empty() }),
    )
}

pub(in crate::local_db) fn delete_tag(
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
    let current = load_tag_value(connection, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    if current["version"].as_i64() != Some(version)
        || !tag_reference_rows(connection, workspace_id, tag_id)?.is_empty()
        || !tag_page_reference_rows(connection, workspace_id, tag_id, None)?.is_empty()
    {
        return Err(failure_value(
            409,
            "標籤仍有引用，或版本／索引已變更；請重新預覽。",
        ));
    }
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    transaction
        .execute(
            "DELETE FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2",
            params![workspace_id, tag_id],
        )
        .map_err(database_error)?;
    transaction.execute("UPDATE tag_pages SET status = 'deleted', version = version + 1,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE workspace_id = ?1 AND id = ?2 AND version = ?3 AND status = 'active'",
        params![workspace_id, tag_id, version]).map_err(database_error)?;
    invalidate_tag_page_index(&transaction, workspace_id)?;
    let tombstone = json!({ "id": tag_id, "status": "deleted", "version": version + 1 });
    record_tag_operation(&transaction, tag_id, workspace_id, &tombstone)?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "ok": true }))
}

pub(in crate::local_db) fn preview_tag_merge(
    connection: &Connection,
    workspace_id: &str,
    source_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    require_ready_tag_index(connection, workspace_id)?;
    let input = parse_body(body)?;
    let target_id = input.get("targetId").and_then(Value::as_str).unwrap_or("");
    if target_id.is_empty() || target_id == source_id {
        return Err(failure_value(400, "合併目標無效。"));
    }
    let source = load_tag_value(connection, workspace_id, source_id)?
        .ok_or_else(|| failure_value(404, "找不到來源標籤。"))?;
    let target = load_tag_value(connection, workspace_id, target_id)?
        .ok_or_else(|| failure_value(404, "找不到目標標籤。"))?;
    let source_names = tag_names(connection, workspace_id, source_id)?;
    let target_names = tag_names(connection, workspace_id, target_id)?;
    let alias_count = source_names.len() + target_names.len();
    if alias_count > 65 {
        return Err(failure_value(409, "合併後別名數超過 64 個。"));
    }
    let source_refs = tag_reference_rows(connection, workspace_id, source_id)?;
    let target_refs = tag_reference_rows(connection, workspace_id, target_id)?;
    let source_page_refs = tag_page_reference_rows(connection, workspace_id, source_id, None)?;
    let target_page_refs = tag_page_reference_rows(connection, workspace_id, target_id, None)?;
    let resulting_use_count = source_refs
        .iter()
        .chain(&target_refs)
        .filter_map(|row| row["id"].as_str())
        .collect::<std::collections::HashSet<_>>()
        .len();
    let append = input
        .get("appendSourceDescription")
        .and_then(Value::as_bool)
        == Some(true);
    let description = if append {
        [
            target["description_md"].as_str().unwrap_or(""),
            source["description_md"].as_str().unwrap_or(""),
        ]
        .into_iter()
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
    } else {
        target["description_md"].as_str().unwrap_or("").to_owned()
    };
    Ok(
        json!({ "source": source, "target": target, "sourceNames": source_names, "targetNames": target_names,
        "sourceReferences": source_refs, "targetReferences": target_refs, "sourceTagPageReferences": source_page_refs,
        "targetTagPageReferences": target_page_refs, "resultingUseCount": resulting_use_count,
        "appendSourceDescription": append, "description": description }),
    )
}

pub(in crate::local_db) fn merge_tags(
    connection: &Connection,
    workspace_id: &str,
    source_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    require_ready_tag_index(connection, workspace_id)?;
    let input = parse_body(body)?;
    let target_id = input.get("targetId").and_then(Value::as_str).unwrap_or("");
    let source_version = input
        .get("sourceVersion")
        .and_then(Value::as_i64)
        .ok_or_else(|| failure_value(400, "標籤合併提交格式錯誤。"))?;
    let target_version = input
        .get("targetVersion")
        .and_then(Value::as_i64)
        .ok_or_else(|| failure_value(400, "標籤合併提交格式錯誤。"))?;
    if target_id.is_empty() || target_id == source_id {
        return Err(failure_value(400, "不能將標籤合併至自身。"));
    }
    let source = load_tag_value(connection, workspace_id, source_id)?
        .ok_or_else(|| failure_value(404, "找不到來源標籤。"))?;
    let target = load_tag_value(connection, workspace_id, target_id)?
        .ok_or_else(|| failure_value(404, "找不到目標標籤。"))?;
    if source["version"].as_i64() != Some(source_version)
        || target["version"].as_i64() != Some(target_version)
        || !expected_tag_refs_match(
            input.get("sourceReferences"),
            &tag_reference_rows(connection, workspace_id, source_id)?,
        )
        || !expected_tag_refs_match(
            input.get("targetReferences"),
            &tag_reference_rows(connection, workspace_id, target_id)?,
        )
        || !expected_tag_refs_match(
            input.get("sourceTagPageReferences"),
            &tag_page_reference_rows(connection, workspace_id, source_id, None)?,
        )
        || !expected_tag_refs_match(
            input.get("targetTagPageReferences"),
            &tag_page_reference_rows(connection, workspace_id, target_id, None)?,
        )
    {
        return Err(failure_value(
            409,
            "標籤、筆記引用或版本已變更，請重新預覽。",
        ));
    }
    let source_names = tag_names(connection, workspace_id, source_id)?;
    let target_names = tag_names(connection, workspace_id, target_id)?;
    if source_names.len() + target_names.len() > 65 {
        return Err(failure_value(409, "合併後別名數超出限制。"));
    }
    let description = if input
        .get("appendSourceDescription")
        .and_then(Value::as_bool)
        == Some(true)
    {
        [
            target["description_md"].as_str().unwrap_or(""),
            source["description_md"].as_str().unwrap_or(""),
        ]
        .into_iter()
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
    } else {
        target["description_md"].as_str().unwrap_or("").to_owned()
    };
    if description.len() > 128 * 1024 {
        return Err(failure_value(409, "合併後說明超出限制。"));
    }
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    for name in &source_names {
        let target_has_key: bool = transaction.query_row("SELECT EXISTS(SELECT 1 FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2 AND key = ?3)",
            params![workspace_id, target_id, name["key"].as_str().unwrap_or_default()], |row| row.get(0)).map_err(database_error)?;
        if target_has_key {
            transaction
                .execute(
                    "DELETE FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2 AND key = ?3",
                    params![
                        workspace_id,
                        source_id,
                        name["key"].as_str().unwrap_or_default()
                    ],
                )
                .map_err(database_error)?;
        } else {
            transaction.execute("UPDATE tag_names SET tag_id = ?1, is_primary = 0 WHERE workspace_id = ?2 AND tag_id = ?3 AND key = ?4",
                params![target_id, workspace_id, source_id, name["key"].as_str().unwrap_or_default()]).map_err(database_error)?;
        }
    }
    transaction.execute("UPDATE tag_pages SET description_md = ?1, version = version + 1,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE workspace_id = ?2 AND id = ?3 AND version = ?4",
        params![description, workspace_id, target_id, target_version]).map_err(database_error)?;
    transaction.execute("UPDATE tag_pages SET status = 'merged', merged_into = ?1, version = version + 1,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE workspace_id = ?2 AND id = ?3 AND version = ?4",
        params![target_id, workspace_id, source_id, source_version]).map_err(database_error)?;
    invalidate_tag_page_index(&transaction, workspace_id)?;
    let target_updated = load_tag_value(&transaction, workspace_id, target_id)?
        .ok_or_else(|| failure_value(404, "找不到目標標籤。"))?;
    let source_tombstone = json!({ "id": source_id, "status": "merged", "merged_into": target_id, "version": source_version + 1 });
    let group = new_id("group");
    record_grouped_tag(&transaction, target_id, workspace_id, &target_updated, Some(&group))?;
    record_grouped_tag(&transaction, source_id, workspace_id, &source_tombstone, Some(&group))?;
    transaction.commit().map_err(database_error)?;
    let source = load_tag_value(connection, workspace_id, source_id)?;
    Ok(
        json!({ "ok": true, "source": source.unwrap_or(source_tombstone), "target": target_updated }),
    )
}
