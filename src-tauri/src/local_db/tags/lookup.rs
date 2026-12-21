use super::{load_tag_value, tag_index_state, valid_tag_key};
use super::super::{database_error, failure_value, query_parameter, workspace_exists};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};

pub(in crate::local_db) fn resolve_hashtag_target(
    connection: &Connection,
    workspace_id: &str,
    path: &str,
) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let index = tag_index_state(connection, workspace_id)?;
    if index["status"] != "ready" {
        return Ok(
            json!({ "status": index["status"], "enabled": true, "indexed": index["indexed"], "total": index["total"] }),
        );
    }
    let key = query_parameter(path, "key").unwrap_or_default();
    let target = resolve_hashtag_key(connection, workspace_id, &key)?;
    let mut response = json!({ "status": "ready", "enabled": true, "key": key });
    match target["type"].as_str().unwrap_or("missing") {
        "note" => {
            response["resolution"] = json!("note");
            response["note"] =
                json!({ "id": target["id"], "title": target["name"], "path": target["path"] });
        }
        "tag" => {
            response["resolution"] = json!("tag");
            response["tag"] = json!({ "id": target["id"], "name": target["name"] });
        }
        "ambiguous" => {
            response["resolution"] = json!("ambiguous");
            response["candidates"] = target["candidates"].clone();
        }
        _ => response["resolution"] = json!("missing"),
    }
    Ok(response)
}

pub(in crate::local_db) fn resolve_hashtag_key(
    connection: &Connection,
    workspace_id: &str,
    key: &str,
) -> Result<Value, (u16, Value)> {
    if !valid_tag_key(key) {
        return Ok(json!({ "type": "missing", "key": key }));
    }
    let mut statement = connection.prepare("SELECT DISTINCT n.id, n.title, n.path FROM note_tag_names names
        JOIN notes n ON n.workspace_id = names.workspace_id AND n.id = names.note_id
        JOIN note_tag_index i ON i.workspace_id = n.workspace_id AND i.note_id = n.id AND i.indexed_version = n.version
        WHERE names.workspace_id = ?1 AND names.key = ?2 ORDER BY n.id").map_err(database_error)?;
    let rows = statement.query_map(params![workspace_id, key], |row| Ok(json!({ "id": row.get::<_, String>(0)?, "title": row.get::<_, String>(1)?, "path": row.get::<_, String>(2)? }))).map_err(database_error)?;
    let candidates = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(database_error)?;
    if candidates.len() == 1 {
        let item = &candidates[0];
        return Ok(
            json!({ "type": "note", "id": item["id"], "name": item["title"], "path": item["path"], "key": key }),
        );
    }
    if candidates.len() > 1 {
        return Ok(
            json!({ "type": "ambiguous", "key": key, "candidates": candidates.iter().map(|row| json!({ "id": row["id"], "title": row["title"], "path": row["path"] })).collect::<Vec<_>>() }),
        );
    }
    let tag: Option<(String, String)> = connection.query_row("SELECT p.id, primary_name.label FROM tag_names names
        JOIN tag_pages p ON p.workspace_id = names.workspace_id AND p.id = names.tag_id AND p.status = 'active'
        JOIN tag_names primary_name ON primary_name.workspace_id = p.workspace_id AND primary_name.tag_id = p.id AND primary_name.is_primary = 1
        WHERE names.workspace_id = ?1 AND names.key = ?2", params![workspace_id, key], |row| Ok((row.get(0)?, row.get(1)?))).optional().map_err(database_error)?;
    Ok(match tag {
        Some((id, name)) => json!({ "type": "tag", "id": id, "name": name, "key": key }),
        None => json!({ "type": "missing", "key": key }),
    })
}

pub(in crate::local_db) fn list_hashtag_targets(
    connection: &Connection,
    workspace_id: &str,
    path: &str,
) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let index = tag_index_state(connection, workspace_id)?;
    if index["status"] != "ready" {
        return Ok(
            json!({ "status": index["status"], "enabled": true, "indexed": index["indexed"], "total": index["total"], "targets": [], "next_cursor": null }),
        );
    }
    let raw = {
        let mut statement = connection.prepare("SELECT t.key, t.note_id FROM note_tag_tokens t
            JOIN note_tag_index i ON i.workspace_id = t.workspace_id AND i.note_id = t.note_id
            JOIN notes n ON n.workspace_id = t.workspace_id AND n.id = t.note_id AND n.version = i.indexed_version
            WHERE t.workspace_id = ?1 ORDER BY t.key, t.note_id").map_err(database_error)?;
        let rows = statement
            .query_map([workspace_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(database_error)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(database_error)?
    };
    let mut groups: BTreeMap<String, Value> = BTreeMap::new();
    let mut source_ids: HashMap<String, std::collections::HashSet<String>> = HashMap::new();
    let mut key_sets: HashMap<String, std::collections::BTreeSet<String>> = HashMap::new();
    for (key, source_id) in raw {
        let target = resolve_hashtag_key(connection, workspace_id, &key)?;
        let kind = target["type"].as_str().unwrap_or("missing");
        let identity = match kind {
            "note" => format!("note:{}", target["id"].as_str().unwrap_or_default()),
            "tag" => format!("tag:{}", target["id"].as_str().unwrap_or_default()),
            "ambiguous" => {
                let id: Option<String> = connection
                    .query_row(
                        "SELECT tag_id FROM tag_names WHERE workspace_id = ?1 AND key = ?2",
                        params![workspace_id, key],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(database_error)?;
                id.map(|id| format!("tag:{id}"))
                    .unwrap_or_else(|| format!("missing:{key}"))
            }
            _ => format!("missing:{key}"),
        };
        if !groups.contains_key(&identity) {
            let value = if identity.starts_with("note:") {
                json!({ "kind": "note", "id": target["id"], "name": target["name"], "note": { "id": target["id"], "title": target["name"], "path": target["path"] } })
            } else if identity.starts_with("tag:") {
                if kind == "tag" {
                    json!({ "kind": "tag", "id": target["id"], "name": target["name"] })
                } else {
                    let id = identity.strip_prefix("tag:").unwrap_or_default();
                    let name: String = connection.query_row("SELECT label FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2 AND is_primary = 1", params![workspace_id, id], |row| row.get(0)).optional().map_err(database_error)?.unwrap_or_default();
                    json!({ "kind": "tag", "id": id, "name": name })
                }
            } else {
                let key = identity.strip_prefix("missing:").unwrap_or_default();
                json!({ "kind": "tag", "id": key, "name": key })
            };
            groups.insert(identity.clone(), value);
        }
        source_ids
            .entry(identity.clone())
            .or_default()
            .insert(source_id);
        key_sets.entry(identity).or_default().insert(key);
    }
    let query = query_parameter(path, "q")
        .unwrap_or_default()
        .trim()
        .trim_start_matches('#')
        .to_lowercase();
    let mut targets = groups
        .into_iter()
        .filter_map(|(id, mut row)| {
            let aliases = key_sets
                .remove(&id)
                .unwrap_or_default()
                .into_iter()
                .collect::<Vec<_>>();
            if !query.is_empty()
                && !row["name"]
                    .as_str()
                    .unwrap_or_default()
                    .to_lowercase()
                    .contains(&query)
                && !aliases
                    .iter()
                    .any(|key| key.to_lowercase().contains(&query))
            {
                return None;
            }
            row["aliases"] = json!(aliases);
            row["use_count"] = json!(
                source_ids
                    .get(&id)
                    .map_or(0, std::collections::HashSet::len)
            );
            Some(row)
        })
        .collect::<Vec<_>>();
    targets.sort_by(|a, b| {
        a["name"]
            .as_str()
            .unwrap_or_default()
            .to_lowercase()
            .cmp(&b["name"].as_str().unwrap_or_default().to_lowercase())
    });
    let total = targets.len();
    let limit = query_parameter(path, "limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(50)
        .clamp(1, 100);
    let offset = query_parameter(path, "cursor")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    let page = targets
        .drain(offset.min(total)..)
        .take(limit)
        .collect::<Vec<_>>();
    let next_cursor = (offset + page.len() < total).then(|| (offset + page.len()).to_string());
    Ok(
        json!({ "status": "ready", "enabled": true, "indexed": index["indexed"], "total": total, "targets": page, "next_cursor": next_cursor }),
    )
}

pub(in crate::local_db) fn list_hashtag_sources(
    connection: &Connection,
    workspace_id: &str,
    target_id: &str,
    path: &str,
    target_is_tag: bool,
) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let index = tag_index_state(connection, workspace_id)?;
    if index["status"] != "ready" {
        return Ok(
            json!({ "status": index["status"], "enabled": true, "indexed": index["indexed"], "total": index["total"], "notes": [], "next_cursor": null }),
        );
    }
    let keys = if target_is_tag {
        let mut stmt = connection
            .prepare("SELECT key FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2")
            .map_err(database_error)?;
        let rows = stmt
            .query_map(params![workspace_id, target_id], |row| {
                row.get::<_, String>(0)
            })
            .map_err(database_error)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(database_error)?
    } else {
        let exists: bool = connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM notes WHERE workspace_id = ?1 AND id = ?2)",
                params![workspace_id, target_id],
                |row| row.get(0),
            )
            .map_err(database_error)?;
        if !exists {
            return Err(failure_value(404, "找不到筆記。"));
        }
        let mut stmt = connection
            .prepare("SELECT key FROM note_tag_names WHERE workspace_id = ?1 AND note_id = ?2")
            .map_err(database_error)?;
        let rows = stmt
            .query_map(params![workspace_id, target_id], |row| {
                row.get::<_, String>(0)
            })
            .map_err(database_error)?;
        let candidates = rows
            .collect::<Result<Vec<_>, _>>()
            .map_err(database_error)?;
        candidates.into_iter().filter_map(|key| {
            let count = connection.query_row("SELECT count(DISTINCT note_id) FROM note_tag_names WHERE workspace_id = ?1 AND key = ?2", params![workspace_id, key], |row| row.get::<_, i64>(0)).ok()?;
            (count == 1).then_some(key)
        }).collect()
    };
    let mut map: BTreeMap<String, Value> = BTreeMap::new();
    for key in keys {
        if target_is_tag {
            let count: i64 = connection.query_row("SELECT count(DISTINCT note_id) FROM note_tag_names WHERE workspace_id = ?1 AND key = ?2", params![workspace_id, key], |row| row.get(0)).map_err(database_error)?;
            if count == 1 {
                continue;
            }
        }
        let mut stmt = connection.prepare("SELECT n.id, n.title, n.path, n.version, t.label, t.occurrences FROM note_tag_tokens t
            JOIN note_tag_index i ON i.workspace_id = t.workspace_id AND i.note_id = t.note_id
            JOIN notes n ON n.workspace_id = t.workspace_id AND n.id = t.note_id AND n.version = i.indexed_version
            WHERE t.workspace_id = ?1 AND t.key = ?2 ORDER BY n.title COLLATE NOCASE, n.id").map_err(database_error)?;
        let rows = stmt
            .query_map(params![workspace_id, key], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                ))
            })
            .map_err(database_error)?;
        for row in rows {
            let (id, title, note_path, version, label, occurrences) =
                row.map_err(database_error)?;
            let entry = map.entry(id.clone()).or_insert_with(|| json!({ "id": id, "title": title, "path": note_path, "version": version, "matched_labels": [], "occurrences": 0 }));
            let labels = entry["matched_labels"].as_array_mut().unwrap();
            if !labels.iter().any(|v| v == &label) {
                labels.push(json!(label));
            }
            entry["occurrences"] = json!(entry["occurrences"].as_i64().unwrap_or(0) + occurrences);
        }
    }
    let mut notes = map.into_values().collect::<Vec<_>>();
    for note in &mut notes {
        note["matched_labels"] = json!(
            note["matched_labels"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        );
    }
    let total = notes.len();
    let offset = query_parameter(path, "cursor")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    let limit = query_parameter(path, "limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(50)
        .clamp(1, 100);
    let page = notes
        .drain(offset.min(total)..)
        .take(limit)
        .collect::<Vec<_>>();
    let next_cursor = (offset + page.len() < total).then(|| (offset + page.len()).to_string());
    Ok(
        json!({ "status": "ready", "enabled": true, "notes": page, "total": total, "next_cursor": next_cursor }),
    )
}

pub(in crate::local_db) fn list_workspace_tag_notes(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    path: &str,
) -> Result<Value, (u16, Value)> {
    if load_tag_value(connection, workspace_id, tag_id)?.is_none() {
        return Err(failure_value(404, "找不到標籤。"));
    }
    let cursor = query_parameter(path, "cursor").unwrap_or_default();
    let limit = query_parameter(path, "limit")
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(40)
        .clamp(1, 100);
    let index = tag_index_state(connection, workspace_id)?;
    if index["status"] != "ready" {
        return Ok(json!({ "index": index, "notes": [], "hasMore": false, "nextCursor": null }));
    }
    let mut statement = connection.prepare(
        "SELECT n.id, n.path, n.title, n.version, group_concat(DISTINCT t.label), sum(t.occurrences)
         FROM note_tag_tokens t JOIN tag_names names ON names.workspace_id = t.workspace_id AND names.key = t.key AND names.tag_id = ?2
         JOIN note_tag_index i ON i.workspace_id = t.workspace_id AND i.note_id = t.note_id
         JOIN notes n ON n.workspace_id = t.workspace_id AND n.id = t.note_id AND n.version = i.indexed_version
         WHERE t.workspace_id = ?1 AND n.id > ?3
         GROUP BY n.id ORDER BY n.id LIMIT ?4"
    ).map_err(database_error)?;
    let rows = statement
        .query_map(params![workspace_id, tag_id, cursor, limit + 1], |row| {
            Ok(
                json!({ "id": row.get::<_, String>(0)?, "path": row.get::<_, String>(1)?,
            "title": row.get::<_, String>(2)?, "version": row.get::<_, i64>(3)?,
            "matched_labels": row.get::<_, Option<String>>(4)?.unwrap_or_default(),
            "occurrences": row.get::<_, i64>(5)? }),
            )
        })
        .map_err(database_error)?;
    let mut notes = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(database_error)?;
    let has_more = notes.len() as i64 > limit;
    if has_more {
        notes.pop();
    }
    let next_cursor = if has_more {
        notes
            .last()
            .and_then(|note| note["id"].as_str())
            .map(str::to_owned)
    } else {
        None
    };
    Ok(json!({ "index": index, "notes": notes, "hasMore": has_more, "nextCursor": next_cursor }))
}
