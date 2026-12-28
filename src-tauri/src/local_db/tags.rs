mod edit;
mod index;
mod lookup;
mod merge;

use super::{database_error, failure_value, query_parameter, workspace_exists};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};
pub(super) use index::{IndexMode, write_index, commit_tag_rewrite, tag_pages_snapshot, update_tag_index};
pub(super) use edit::{
    add_workspace_tag_alias, create_workspace_tag, preview_tag_alias_removal,
    preview_workspace_tag_rename, remove_tag_alias, rename_workspace_tag, update_workspace_tag,
};
pub(super) use merge::{delete_tag, merge_tags, preview_tag_delete, preview_tag_merge};
pub(super) use lookup::{
    list_hashtag_sources, list_hashtag_targets, list_workspace_tag_notes, resolve_hashtag_key,
    resolve_hashtag_target,
};

pub(super) fn tag_index_state(connection: &Connection, workspace_id: &str) -> Result<Value, (u16, Value)> {
    let (note_total, note_indexed): (i64, i64) = connection
        .query_row(
            "SELECT count(*), sum(CASE WHEN i.indexed_version = n.version THEN 1 ELSE 0 END)
             FROM notes n LEFT JOIN note_tag_index i ON i.workspace_id = n.workspace_id AND i.note_id = n.id
             WHERE n.workspace_id = ?1",
            [workspace_id],
            |row| Ok((row.get(0)?, row.get::<_, Option<i64>>(1)?.unwrap_or(0))),
        )
        .map_err(database_error)?;
    let (page_total, page_indexed): (i64, i64) = connection.query_row(
        "SELECT count(*), coalesce(sum(CASE WHEN i.indexed_version = p.version THEN 1 ELSE 0 END), 0)
         FROM tag_pages p LEFT JOIN tag_page_tag_index i ON i.workspace_id = p.workspace_id AND i.source_tag_id = p.id
         WHERE p.workspace_id = ?1 AND p.status = 'active'",
        [workspace_id], |row| Ok((row.get(0)?, row.get(1)?)),
    ).map_err(database_error)?;
    let total = note_total + page_total;
    let indexed = note_indexed + page_indexed;
    Ok(
        json!({ "status": if indexed == total { "ready" } else { "pending" }, "indexed": indexed, "total": total, "notes": note_indexed, "noteTotal": note_total, "pages": page_indexed, "pageTotal": page_total }),
    )
}

pub(super) fn list_workspace_tags(
    connection: &Connection,
    workspace_id: &str,
    path: &str,
) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let state = tag_index_state(connection, workspace_id)?;
    let query = query_parameter(path, "q")
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let mut statement = connection.prepare(
        "SELECT p.id, p.name, p.description_md, p.version,
          (SELECT count(DISTINCT t.note_id) FROM note_tag_tokens t JOIN note_tag_index i
            ON i.workspace_id = t.workspace_id AND i.note_id = t.note_id
            JOIN notes n ON n.id = t.note_id AND n.workspace_id = t.workspace_id AND n.version = i.indexed_version
            WHERE t.workspace_id = p.workspace_id AND t.key IN
              (SELECT key FROM tag_names WHERE workspace_id = p.workspace_id AND tag_id = p.id))
         FROM tag_pages p WHERE p.workspace_id = ?1 AND p.status = 'active'
           AND (?2 = '' OR lower(p.name) LIKE ?3 OR EXISTS (SELECT 1 FROM tag_names n
             WHERE n.workspace_id = p.workspace_id AND n.tag_id = p.id AND lower(n.label) LIKE ?3))
         ORDER BY p.name COLLATE NOCASE, p.id"
    ).map_err(database_error)?;
    let rows = statement
        .query_map(params![workspace_id, query, format!("%{query}%")], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })
        .map_err(database_error)?;
    let mut tags = Vec::new();
    for row in rows {
        let (id, name, description, version, use_count) = row.map_err(database_error)?;
        tags.push(tag_value(
            connection,
            workspace_id,
            &id,
            name,
            description,
            version,
            if state["status"] == "ready" {
                Some(use_count)
            } else {
                None
            },
        )?);
    }
    Ok(json!({ "tags": tags, "index": state }))
}

pub(super) fn get_workspace_tag(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let tag = load_tag_value(connection, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    let index = tag_index_state(connection, workspace_id)?;
    let tagged_tags = if index["status"] == "ready" {
        Value::Array(tagged_tag_rows(connection, workspace_id, tag_id)?)
    } else {
        Value::Null
    };
    Ok(json!({ "tag": tag, "index": index, "taggedTags": tagged_tags }))
}

fn tagged_tag_rows(
    connection: &Connection,
    workspace_id: &str,
    source_id: &str,
) -> Result<Vec<Value>, (u16, Value)> {
    let mut statement = connection.prepare("SELECT target.id, primary_name.label, sum(tokens.occurrences)
        FROM tag_page_tag_tokens tokens JOIN tag_pages target ON target.workspace_id = tokens.workspace_id AND target.id = tokens.target_tag_id AND target.status = 'active'
        JOIN tag_names primary_name ON primary_name.workspace_id = target.workspace_id AND primary_name.tag_id = target.id AND primary_name.is_primary = 1
        WHERE tokens.workspace_id = ?1 AND tokens.source_tag_id = ?2 GROUP BY target.id ORDER BY lower(primary_name.label), target.id").map_err(database_error)?;
    let rows = statement.query_map(params![workspace_id, source_id], |row| Ok(json!({
        "id": row.get::<_, String>(0)?, "name": row.get::<_, String>(1)?, "occurrences": row.get::<_, i64>(2)?
    }))).map_err(database_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(database_error)
}

fn tag_page_reference_rows(
    connection: &Connection,
    workspace_id: &str,
    target_id: &str,
    key: Option<&str>,
) -> Result<Vec<Value>, (u16, Value)> {
    let mut statement = connection.prepare("SELECT source.id,
        (SELECT n.label FROM tag_names n WHERE n.workspace_id = source.workspace_id AND n.tag_id = source.id AND n.is_primary = 1 LIMIT 1),
        source.version, sum(tokens.occurrences)
        FROM tag_page_tag_tokens tokens JOIN tag_pages source ON source.workspace_id = tokens.workspace_id
          AND source.id = tokens.source_tag_id AND source.status = 'active'
        JOIN tag_page_tag_index page_index ON page_index.workspace_id = source.workspace_id
          AND page_index.source_tag_id = source.id AND page_index.indexed_version = source.version
        WHERE tokens.workspace_id = ?1 AND tokens.target_tag_id = ?2 AND (?3 IS NULL OR tokens.key = ?3)
        GROUP BY source.id ORDER BY lower(source.name), source.id").map_err(database_error)?;
    let rows = statement
        .query_map(params![workspace_id, target_id, key], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?, "name": row.get::<_, String>(1)?,
                "version": row.get::<_, i64>(2)?, "occurrences": row.get::<_, i64>(3)?
            }))
        })
        .map_err(database_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(database_error)
}

pub(super) fn load_tag_value(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
) -> Result<Option<Value>, (u16, Value)> {
    let row = connection.query_row(
        "SELECT name, description_md, version FROM tag_pages WHERE workspace_id = ?1 AND id = ?2 AND status = 'active'",
        params![workspace_id, tag_id],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?)),
    ).optional().map_err(database_error)?;
    let Some((name, description, version)) = row else {
        return Ok(None);
    };
    let state = tag_index_state(connection, workspace_id)?;
    let use_count: i64 = connection.query_row(
        "SELECT count(DISTINCT t.note_id) FROM note_tag_tokens t JOIN tag_names names
           ON names.workspace_id = t.workspace_id AND names.key = t.key AND names.tag_id = ?3
         JOIN note_tag_index i ON i.workspace_id = t.workspace_id AND i.note_id = t.note_id
         JOIN notes n ON n.workspace_id = t.workspace_id AND n.id = t.note_id AND n.version = i.indexed_version
         WHERE t.workspace_id = ?1",
        params![workspace_id, tag_id, tag_id], |row| row.get(0)
    ).map_err(database_error)?;
    tag_value(
        connection,
        workspace_id,
        tag_id,
        name,
        description,
        version,
        if state["status"] == "ready" {
            Some(use_count)
        } else {
            None
        },
    )
    .map(Some)
}

fn tag_value(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    name: String,
    description: String,
    version: i64,
    use_count: Option<i64>,
) -> Result<Value, (u16, Value)> {
    let mut statement = connection.prepare(
        "SELECT label FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2 AND is_primary = 0 ORDER BY label COLLATE NOCASE"
    ).map_err(database_error)?;
    let rows = statement
        .query_map(params![workspace_id, tag_id], |row| row.get::<_, String>(0))
        .map_err(database_error)?;
    let aliases = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(database_error)?;
    Ok(
        json!({ "id": tag_id, "name": name, "description_md": description,
        "version": version, "aliases": aliases, "use_count": use_count }),
    )
}

fn tag_reference_rows(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
) -> Result<Vec<Value>, (u16, Value)> {
    let mut statement = connection.prepare(
        "SELECT n.id, n.path, n.title, n.version, group_concat(DISTINCT t.label), sum(t.occurrences)
         FROM note_tag_tokens t JOIN tag_names names ON names.workspace_id = t.workspace_id AND names.key = t.key AND names.tag_id = ?2
         JOIN note_tag_index i ON i.workspace_id = t.workspace_id AND i.note_id = t.note_id
         JOIN notes n ON n.workspace_id = t.workspace_id AND n.id = t.note_id AND n.version = i.indexed_version
         WHERE t.workspace_id = ?1 GROUP BY n.id ORDER BY n.id"
    ).map_err(database_error)?;
    let rows = statement
        .query_map(params![workspace_id, tag_id], |row| {
            Ok(
                json!({ "id": row.get::<_, String>(0)?, "path": row.get::<_, String>(1)?,
            "title": row.get::<_, String>(2)?, "version": row.get::<_, i64>(3)?,
            "matched_labels": row.get::<_, Option<String>>(4)?.unwrap_or_default(),
            "occurrences": row.get::<_, i64>(5)? }),
            )
        })
        .map_err(database_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(database_error)
}

fn tag_names(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
) -> Result<Vec<Value>, (u16, Value)> {
    let mut statement = connection.prepare("SELECT key, label, is_primary FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2 ORDER BY is_primary DESC, key").map_err(database_error)?;
    let rows = statement.query_map(params![workspace_id, tag_id], |row| Ok(json!({
        "key": row.get::<_, String>(0)?, "label": row.get::<_, String>(1)?, "is_primary": row.get::<_, i64>(2)?
    }))).map_err(database_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(database_error)
}

fn tag_references_for_key(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    key: &str,
) -> Result<Vec<Value>, (u16, Value)> {
    let mut statement = connection.prepare("SELECT n.id, n.path, n.title, n.version, t.label, t.occurrences
        FROM note_tag_tokens t JOIN notes n ON n.id = t.note_id AND n.workspace_id = t.workspace_id
        JOIN note_tag_index i ON i.workspace_id = n.workspace_id AND i.note_id = n.id AND i.indexed_version = n.version
        JOIN tag_names names ON names.workspace_id = t.workspace_id AND names.key = t.key AND names.tag_id = ?3
        WHERE t.workspace_id = ?1 AND t.key = ?2 ORDER BY n.path").map_err(database_error)?;
    let rows = statement.query_map(params![workspace_id, key, tag_id], |row| Ok(json!({
        "id": row.get::<_, String>(0)?, "path": row.get::<_, String>(1)?, "title": row.get::<_, String>(2)?,
        "version": row.get::<_, i64>(3)?, "matched_labels": row.get::<_, String>(4)?, "occurrences": row.get::<_, i64>(5)?
    }))).map_err(database_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(database_error)
}

fn expected_tag_refs_match(expected: Option<&Value>, actual: &[Value]) -> bool {
    let Some(expected) = expected.and_then(Value::as_array) else {
        return false;
    };
    if expected.len() != actual.len() {
        return false;
    }
    let mut left = expected
        .iter()
        .filter_map(|row| Some((row["id"].as_str()?.to_owned(), row["version"].as_i64()?)))
        .collect::<Vec<_>>();
    let mut right = actual
        .iter()
        .filter_map(|row| Some((row["id"].as_str()?.to_owned(), row["version"].as_i64()?)))
        .collect::<Vec<_>>();
    left.sort();
    right.sort();
    left == right
}

fn require_ready_tag_index(
    connection: &Connection,
    workspace_id: &str,
) -> Result<(), (u16, Value)> {
    let index = tag_index_state(connection, workspace_id)?;
    if index["status"] == "ready" {
        Ok(())
    } else {
        Err(failure_value(503, "標籤索引整理中，完成後才能檢查此操作。"))
    }
}

fn supplied_tag_key(input: &Value, label: &str) -> Option<String> {
    let key = input
        .get("key")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| tag_key(label));
    valid_tag_key(&key).then_some(key)
}

fn valid_tag_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .chars()
            .all(|ch| ch.is_alphanumeric() || ch == '_' || ch == '-')
        && tag_key(key) == key
}

pub(super) fn tag_key(label: &str) -> String {
    label.chars().flat_map(char::to_lowercase).collect()
}

pub(super) fn invalidate_tag_page_index(
    transaction: &Transaction<'_>,
    workspace_id: &str,
) -> Result<(), (u16, Value)> {
    let descriptions_present: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM tag_pages WHERE workspace_id = ?1 AND status = 'active' AND description_md <> '')",
        [workspace_id], |row| row.get(0)
    ).map_err(database_error)?;
    if !descriptions_present {
        transaction.execute("UPDATE tag_page_tag_index SET indexed_version = (SELECT p.version FROM tag_pages p
            WHERE p.workspace_id = tag_page_tag_index.workspace_id AND p.id = tag_page_tag_index.source_tag_id)
            WHERE workspace_id = ?1", [workspace_id]).map_err(database_error)?;
        return Ok(());
    }
    transaction
        .execute(
            "DELETE FROM tag_page_tag_tokens WHERE workspace_id = ?1",
            [workspace_id],
        )
        .map_err(database_error)?;
    transaction
        .execute(
            "DELETE FROM tag_page_tag_index WHERE workspace_id = ?1",
            [workspace_id],
        )
        .map_err(database_error)?;
    Ok(())
}
