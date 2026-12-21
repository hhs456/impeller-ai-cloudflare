use super::{database_error, note_from_row, query_parameter, workspace::workspace_exists};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

pub(super) fn list_notes(connection: &Connection, workspace_id: &str) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let mut statement = connection
        .prepare(
            "SELECT id, workspace_id, path, title, body, version, embedding_status, updated_at
         FROM notes WHERE workspace_id = ?1 ORDER BY path COLLATE NOCASE, path, id",
        )
        .map_err(database_error)?;
    let rows = statement
        .query_map([workspace_id], note_from_row)
        .map_err(database_error)?;
    let notes = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(database_error)?;
    Ok(json!({ "notes": notes }))
}

pub(super) fn search_notes(
    connection: &Connection,
    workspace_id: &str,
    path: &str,
) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let term = query_parameter(path, "q").unwrap_or_default();
    let term = term.trim().chars().take(100).collect::<String>();
    Ok(json!({ "results": keyword_notes(connection, workspace_id, &term)? }))
}

pub(super) fn keyword_notes(
    connection: &Connection,
    workspace_id: &str,
    term: &str,
) -> Result<Vec<Value>, (u16, Value)> {
    if term.is_empty() {
        return Ok(Vec::new());
    }

    let pattern = format!("%{term}%");
    let mut statement = connection
        .prepare(
            "SELECT id, path, title,
             substr(body, max(1, instr(lower(body), lower(?1)) - 100), 240) AS excerpt
             FROM notes WHERE workspace_id = ?2
             AND (title LIKE ?3 OR path LIKE ?3 OR body LIKE ?3)
             ORDER BY updated_at DESC, id ASC LIMIT 30",
        )
        .map_err(database_error)?;
    let rows = statement
        .query_map(params![term, workspace_id, pattern], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "path": row.get::<_, String>(1)?,
                "title": row.get::<_, String>(2)?,
                "excerpt": row.get::<_, String>(3)?
            }))
        })
        .map_err(database_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(database_error)
}
