use super::{invalidate_tag_page_index, tag_index_state, valid_tag_key};
use super::super::{database_error, failure_value, new_id, note_row, parse_body, workspace_exists};
use super::super::sync_outbox::{record_operation, record_tag_operation};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use uuid::Uuid;

pub(in crate::local_db) fn tag_pages_snapshot(connection: &Connection, workspace_id: &str) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let (count, bytes): (i64, i64) = connection.query_row(
        "SELECT count(*), coalesce(sum(length(CAST(description_md AS BLOB))), 0) FROM tag_pages WHERE workspace_id = ?1 AND status = 'active'",
        [workspace_id], |row| Ok((row.get(0)?, row.get(1)?)),
    ).map_err(database_error)?;
    if count > 500 || bytes > 1024 * 1024 {
        return Err(failure_value(
            503,
            "標籤頁超出關聯索引檢查上限（500 頁或說明合計 1 MiB）。",
        ));
    }
    let mut statement = connection.prepare("SELECT id, version, description_md FROM tag_pages WHERE workspace_id = ?1 AND status = 'active' ORDER BY id").map_err(database_error)?;
    let rows = statement.query_map([workspace_id], |row| Ok(json!({
        "id": row.get::<_, String>(0)?, "version": row.get::<_, i64>(1)?, "description_md": row.get::<_, String>(2)?
    }))).map_err(database_error)?;
    Ok(json!({ "tagPages": rows.collect::<Result<Vec<_>, _>>().map_err(database_error)? }))
}

pub(in crate::local_db) fn commit_tag_rewrite(
    connection: &Connection,
    workspace_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    let tag_id = input.get("tagId").and_then(Value::as_str).unwrap_or("");
    let tag_version = input
        .get("version")
        .and_then(Value::as_i64)
        .ok_or_else(|| failure_value(400, "標籤批次改寫提交格式錯誤。"))?;
    let snapshot = input
        .get("snapshot")
        .and_then(Value::as_array)
        .ok_or_else(|| failure_value(400, "標籤批次改寫提交格式錯誤。"))?;
    let changes = input
        .get("changes")
        .and_then(Value::as_array)
        .ok_or_else(|| failure_value(400, "標籤批次改寫提交格式錯誤。"))?;
    if snapshot.len() > 500 || changes.len() > 20 || tag_id.is_empty() {
        return Err(failure_value(409, "標籤索引或安全限制已變更，請重新預覽。"));
    }
    let active_tag: bool = transaction.query_row("SELECT EXISTS(SELECT 1 FROM tag_pages WHERE workspace_id = ?1 AND id = ?2 AND version = ?3 AND status = 'active')",
        params![workspace_id, tag_id, tag_version], |row| row.get(0)).map_err(database_error)?;
    if !active_tag {
        return Err(failure_value(409, "標籤版本或索引狀態已變更，請重新預覽。"));
    }
    let total: i64 = transaction
        .query_row(
            "SELECT count(*) FROM notes WHERE workspace_id = ?1",
            [workspace_id],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    if total != snapshot.len() as i64 {
        return Err(failure_value(409, "工作區筆記已變更，請重新預覽。"));
    }
    let mut seen = std::collections::HashSet::new();
    for row in snapshot {
        let id = row.get("id").and_then(Value::as_str).unwrap_or("");
        let version = row.get("version").and_then(Value::as_i64).unwrap_or(0);
        if id.is_empty() || version < 1 || !seen.insert(id.to_owned()) {
            return Err(failure_value(400, "標籤批次改寫提交格式錯誤。"));
        }
        let current: Option<i64> = transaction
            .query_row(
                "SELECT version FROM notes WHERE workspace_id = ?1 AND id = ?2",
                params![workspace_id, id],
                |row| row.get(0),
            )
            .optional()
            .map_err(database_error)?;
        if current != Some(version) {
            return Err(failure_value(409, "工作區筆記已變更，請重新預覽。"));
        }
    }
    let mut changed = std::collections::HashSet::new();
    let mut payload_bytes = 0usize;
    for row in changes {
        let id = row.get("id").and_then(Value::as_str).unwrap_or("");
        let version = row.get("version").and_then(Value::as_i64).unwrap_or(0);
        let before = row.get("before").and_then(Value::as_str).unwrap_or("");
        let after = row
            .get("after")
            .and_then(Value::as_str)
            .ok_or_else(|| failure_value(400, "標籤批次改寫提交格式錯誤。"))?;
        payload_bytes = payload_bytes
            .saturating_add(before.len())
            .saturating_add(after.len());
        let in_snapshot = snapshot
            .iter()
            .any(|item| item["id"] == id && item["version"].as_i64() == Some(version));
        let current: Option<String> = transaction
            .query_row(
                "SELECT body FROM notes WHERE workspace_id = ?1 AND id = ?2 AND version = ?3",
                params![workspace_id, id, version],
                |row| row.get(0),
            )
            .optional()
            .map_err(database_error)?;
        if id.is_empty()
            || !changed.insert(id.to_owned())
            || !in_snapshot
            || current.as_deref() != Some(before)
        {
            return Err(failure_value(409, "工作區筆記在預覽後已變更，請重新預覽。"));
        }
    }
    if payload_bytes > 2 * 1024 * 1024 {
        return Err(failure_value(409, "改寫內容超出安全上限。"));
    }
    let group = new_id("group");
    let mut updated_notes = Vec::new();
    for change in changes {
        let id = change["id"].as_str().unwrap_or_default();
        let version = change["version"].as_i64().unwrap_or_default();
        let after = change["after"].as_str().unwrap_or_default();
        let revision = new_id("rev");
        let base: String = transaction.query_row(
            "SELECT revision_id FROM notes WHERE id = ?1", [id], |row| row.get(0),
        ).map_err(database_error)?;
        let rows = transaction
            .execute(
                "UPDATE notes SET body = ?1, version = version + 1, embedding_status = 'pending',
            revision_id = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            WHERE workspace_id = ?3 AND id = ?4 AND version = ?5 AND body = ?6",
                params![
                    after,
                    revision,
                    workspace_id,
                    id,
                    version,
                    change["before"].as_str().unwrap_or_default()
                ],
            )
            .map_err(database_error)?;
        if rows != 1 {
            return Err(failure_value(409, "工作區筆記在改寫期間已變更。"));
        }
        let updated = note_row(&transaction, id)?
            .ok_or_else(|| failure_value(409, "工作區筆記在改寫期間已變更。"))?;
        record_operation(
            &transaction,
            "note",
            id,
            workspace_id,
            Some(&base),
            &revision,
            &updated.value,
            Some(&group),
        )?;
        updated_notes.push(json!({ "id": updated.id, "version": updated.version }));
    }
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "ok": true, "rewritten": updated_notes.len(), "notes": updated_notes }))
}

pub(in crate::local_db) fn update_tag_index(
    connection: &Connection,
    workspace_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    write_index(connection, workspace_id, parse_body(body)?, IndexMode::EditTags)
}

#[derive(Clone, Copy, PartialEq)]
pub(in crate::local_db) enum IndexMode<'a> {
    Repair,
    Rebuild,
    EditNote(&'a str),
    Selected(&'a std::collections::HashSet<&'a str>),
    EditTags,
}

pub(in crate::local_db) fn write_index(
    connection: &Connection, workspace_id: &str, input: Value, mode: IndexMode<'_>,
) -> Result<Value, (u16, Value)> {
    let force = mode == IndexMode::Rebuild;
    let incoming = input
        .get("notes")
        .and_then(Value::as_array)
        .ok_or_else(|| failure_value(400, "標籤索引格式無效。"))?;
    let incoming_pages = input
        .get("tagPages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if incoming.len() > 500 {
        return Err(failure_value(503, "工作區筆記超出標籤檢查上限（500 篇）。"));
    }
    let (total, body_bytes): (i64, i64) = connection
        .query_row(
            "SELECT count(*), coalesce(sum(length(CAST(body AS BLOB))), 0) FROM notes WHERE workspace_id = ?1",
            [workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(database_error)?;
    if total > 500 || body_bytes > 1024 * 1024 {
        return Err(failure_value(
            503,
            "工作區筆記超出標籤檢查上限（500 篇或正文合計 1 MiB）。",
        ));
    }
    if incoming.len() != total as usize {
        return Err(failure_value(
            409,
            "工作區筆記在標籤檢查期間已變更，請重新載入後再試。",
        ));
    }
    let (page_total, page_bytes): (i64, i64) = connection.query_row(
        "SELECT count(*), coalesce(sum(length(CAST(description_md AS BLOB))), 0) FROM tag_pages WHERE workspace_id = ?1 AND status = 'active'",
        [workspace_id], |row| Ok((row.get(0)?, row.get(1)?)),
    ).map_err(database_error)?;
    if page_total > 500 || page_bytes > 1024 * 1024 || incoming_pages.len() != page_total as usize {
        return Err(failure_value(
            503,
            "標籤頁在索引期間已變更，或超出檢查上限。",
        ));
    }

    let mut parsed = Vec::with_capacity(incoming.len());
    let mut seen = std::collections::HashSet::new();
    for item in incoming {
        let id = item.get("id").and_then(Value::as_str).unwrap_or("");
        let version = item.get("version").and_then(Value::as_i64).unwrap_or(0);
        let tags = item
            .get("tags")
            .and_then(Value::as_array)
            .ok_or_else(|| failure_value(400, "標籤索引格式無效。"))?;
        let names = item
            .get("names")
            .and_then(Value::as_array)
            .ok_or_else(|| failure_value(400, "標籤索引格式無效。"))?;
        if id.is_empty() || version < 1 || !seen.insert(id.to_owned()) {
            return Err(failure_value(400, "標籤索引格式無效。"));
        }
        let current_version: Option<i64> = connection
            .query_row(
                "SELECT version FROM notes WHERE workspace_id = ?1 AND id = ?2",
                params![workspace_id, id],
                |row| row.get(0),
            )
            .optional()
            .map_err(database_error)?;
        if current_version != Some(version) {
            return Err(failure_value(
                409,
                "工作區筆記在標籤檢查期間已變更，請重新載入後再試。",
            ));
        }
        let mut grouped = Vec::with_capacity(tags.len());
        let mut tag_keys = std::collections::HashSet::new();
        for tag in tags {
            let key = tag.get("key").and_then(Value::as_str).unwrap_or("");
            let label = tag.get("label").and_then(Value::as_str).unwrap_or("");
            let occurrences = tag.get("occurrences").and_then(Value::as_i64).unwrap_or(0);
            if label.is_empty()
                || !valid_tag_key(key)
                || occurrences < 1
                || !tag_keys.insert(key.to_owned())
            {
                return Err(failure_value(400, "標籤索引格式無效。"));
            }
            grouped.push((key.to_owned(), label.to_owned(), occurrences));
        }
        let mut candidates = Vec::with_capacity(names.len());
        let mut name_keys = std::collections::HashSet::new();
        for name in names {
            let key = name.get("key").and_then(Value::as_str).unwrap_or("");
            let label = name.get("label").and_then(Value::as_str).unwrap_or("");
            if !valid_tag_key(key) || label.is_empty() || !name_keys.insert(key.to_owned()) {
                return Err(failure_value(400, "標籤索引格式無效。"));
            }
            candidates.push((key.to_owned(), label.to_owned()));
        }
        parsed.push((id.to_owned(), version, grouped, candidates));
    }

    let mut parsed_pages = Vec::with_capacity(incoming_pages.len());
    let mut seen_pages = std::collections::HashSet::new();
    for item in &incoming_pages {
        let id = item.get("id").and_then(Value::as_str).unwrap_or("");
        let version = item.get("version").and_then(Value::as_i64).unwrap_or(0);
        let tags = item
            .get("tags")
            .and_then(Value::as_array)
            .ok_or_else(|| failure_value(400, "標籤頁索引格式無效。"))?;
        if id.is_empty() || version < 1 || !seen_pages.insert(id.to_owned()) {
            return Err(failure_value(400, "標籤頁索引格式無效。"));
        }
        let current: Option<i64> = connection.query_row("SELECT version FROM tag_pages WHERE workspace_id = ?1 AND id = ?2 AND status = 'active'",
            params![workspace_id, id], |row| row.get(0)).optional().map_err(database_error)?;
        if current != Some(version) {
            return Err(failure_value(409, "標籤頁在索引期間已變更。"));
        }
        let mut groups = Vec::with_capacity(tags.len());
        let mut keys = std::collections::HashSet::new();
        for tag in tags {
            let key = tag.get("key").and_then(Value::as_str).unwrap_or("");
            let label = tag.get("label").and_then(Value::as_str).unwrap_or("");
            let count = tag.get("occurrences").and_then(Value::as_i64).unwrap_or(0);
            if !valid_tag_key(key) || label.is_empty() || count < 1 || !keys.insert(key.to_owned())
            {
                return Err(failure_value(400, "標籤頁索引格式無效。"));
            }
            groups.push((key.to_owned(), label.to_owned(), count));
        }
        parsed_pages.push((id.to_owned(), version, groups));
    }

    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    let mut definitions_changed = false;
    let mut new_empty_pages = Vec::new();
    for (note_id, version, tags, names) in parsed {
        let previous: Option<i64> = transaction
            .query_row(
                "SELECT indexed_version FROM note_tag_index WHERE workspace_id = ?1 AND note_id = ?2",
                params![workspace_id, note_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(database_error)?;
        if !force && previous == Some(version) && !matches!(mode, IndexMode::Selected(ids) if ids.contains(note_id.as_str())) {
            continue;
        }
        transaction
            .execute(
                "DELETE FROM note_tag_tokens WHERE workspace_id = ?1 AND note_id = ?2",
                params![workspace_id, note_id],
            )
            .map_err(database_error)?;
        transaction
            .execute(
                "DELETE FROM note_tag_names WHERE workspace_id = ?1 AND note_id = ?2",
                params![workspace_id, note_id],
            )
            .map_err(database_error)?;
        for (key, label) in names {
            transaction.execute("INSERT INTO note_tag_names(workspace_id, note_id, key, label) VALUES(?1, ?2, ?3, ?4)",
                params![workspace_id, note_id, key, label]).map_err(database_error)?;
        }
        for (key, label, occurrences) in tags {
            let existing: Option<String> = transaction
                .query_row(
                    "SELECT n.tag_id FROM tag_names n JOIN tag_pages p ON p.id = n.tag_id
                     WHERE n.workspace_id = ?1 AND n.key = ?2 AND p.status = 'active'",
                    params![workspace_id, key],
                    |row| row.get(0),
                )
                .optional()
                .map_err(database_error)?;
            if existing.is_none() && (mode == IndexMode::EditTags || mode == IndexMode::EditNote(&note_id)) {
                let tag_id = Uuid::new_v4().to_string();
                transaction
                    .execute(
                        "INSERT INTO tag_pages(id, workspace_id, name) VALUES(?1, ?2, ?3)",
                        params![tag_id, workspace_id, label],
                    )
                    .map_err(database_error)?;
                transaction.execute(
                    "INSERT INTO tag_names(workspace_id, key, tag_id, label, is_primary) VALUES(?1, ?2, ?3, ?4, 1)",
                    params![workspace_id, key, tag_id, label],
                ).map_err(database_error)?;
                definitions_changed = true;
                new_empty_pages.push(tag_id);
            }
            transaction
                .execute(
                    "INSERT INTO note_tag_tokens(workspace_id, note_id, key, label, occurrences)
                     VALUES(?1, ?2, ?3, ?4, ?5)",
                    params![workspace_id, note_id, key, label, occurrences],
                )
                .map_err(database_error)?;
        }
        transaction
            .execute(
                "INSERT INTO note_tag_index(workspace_id, note_id, indexed_version) VALUES(?1, ?2, ?3)
                 ON CONFLICT(workspace_id, note_id) DO UPDATE SET indexed_version = excluded.indexed_version",
                params![workspace_id, note_id, version],
            )
            .map_err(database_error)?;
    }
    for (_, _, tags) in &parsed_pages {
        for (key, label, _) in tags {
            let exists: bool = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM tag_names n JOIN tag_pages p ON p.workspace_id = n.workspace_id AND p.id = n.tag_id AND p.status = 'active' WHERE n.workspace_id = ?1 AND n.key = ?2)",
                params![workspace_id, key], |row| row.get(0)
            ).map_err(database_error)?;
            if mode == IndexMode::EditTags && !exists {
                let id = Uuid::new_v4().to_string();
                transaction
                    .execute(
                        "INSERT INTO tag_pages(id, workspace_id, name) VALUES(?1, ?2, ?3)",
                        params![id, workspace_id, label],
                    )
                    .map_err(database_error)?;
                transaction.execute("INSERT INTO tag_names(workspace_id, key, tag_id, label, is_primary) VALUES(?1, ?2, ?3, ?4, 1)",
                    params![workspace_id, key, id, label]).map_err(database_error)?;
                new_empty_pages.push(id);
                definitions_changed = true;
            }
        }
    }
    if definitions_changed {
        invalidate_tag_page_index(&transaction, workspace_id)?;
        for id in &new_empty_pages {
            let name: String = transaction.query_row(
                "SELECT name FROM tag_pages WHERE id = ?1", [id], |row| row.get(0),
            ).map_err(database_error)?;
            record_tag_operation(&transaction, id, workspace_id, &json!({
                "id": id, "name": name, "description_md": "", "version": 1, "aliases": []
            }))?;
            transaction.execute("INSERT INTO tag_page_tag_index(workspace_id, source_tag_id, indexed_version) VALUES(?1, ?2, 1)",
                params![workspace_id, id]).map_err(database_error)?;
        }
    }
    for (source_id, version, tags) in parsed_pages {
        let indexed_version: Option<i64> = transaction.query_row(
            "SELECT indexed_version FROM tag_page_tag_index WHERE workspace_id = ?1 AND source_tag_id = ?2",
            params![workspace_id, source_id], |row| row.get(0)
        ).optional().map_err(database_error)?;
        if !force && indexed_version == Some(version) {
            continue;
        }
        transaction
            .execute(
                "DELETE FROM tag_page_tag_tokens WHERE workspace_id = ?1 AND source_tag_id = ?2",
                params![workspace_id, source_id],
            )
            .map_err(database_error)?;
        for (key, label, occurrences) in tags {
            let target_id: Option<String> = transaction.query_row(
                "SELECT names.tag_id FROM tag_names names JOIN tag_pages p ON p.workspace_id = names.workspace_id AND p.id = names.tag_id AND p.status = 'active'
                 WHERE names.workspace_id = ?1 AND names.key = ?2",
                params![workspace_id, key], |row| row.get(0)
            ).optional().map_err(database_error)?;
            let Some(target_id) = target_id else { continue };
            transaction.execute("INSERT INTO tag_page_tag_tokens(workspace_id, source_tag_id, target_tag_id, key, label, occurrences)
                VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
                params![workspace_id, source_id, target_id, key, label, occurrences]).map_err(database_error)?;
        }
        transaction.execute("INSERT INTO tag_page_tag_index(workspace_id, source_tag_id, indexed_version) VALUES(?1, ?2, ?3)
            ON CONFLICT(workspace_id, source_tag_id) DO UPDATE SET indexed_version = excluded.indexed_version",
            params![workspace_id, source_id, version]).map_err(database_error)?;
    }
    transaction.commit().map_err(database_error)?;
    tag_index_state(connection, workspace_id)
}
