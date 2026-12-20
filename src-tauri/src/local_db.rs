use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::Serialize;
use serde_json::{Value, json};
use std::path::Path;
use uuid::Uuid;

#[derive(Serialize)]
pub struct ApiReply {
    status: u16,
    body: Value,
}

pub struct LocalStore {
    connection: std::sync::Mutex<Connection>,
}

impl LocalStore {
    pub fn open(path: &Path) -> Result<Self, rusqlite::Error> {
        let connection = Connection::open(path)?;
        configure(&connection)?;
        migrate(&connection)?;
        Ok(Self {
            connection: std::sync::Mutex::new(connection),
        })
    }

    pub fn request(&self, path: &str, method: &str, body: Option<&str>) -> ApiReply {
        let connection = match self.connection.lock() {
            Ok(connection) => connection,
            Err(_) => return failure(500, "本機資料庫目前無法使用。"),
        };
        match route(&connection, path, method, body) {
            Ok(body) => ApiReply { status: 200, body },
            Err((status, body)) => ApiReply { status, body },
        }
    }
}

fn configure(connection: &Connection) -> Result<(), rusqlite::Error> {
    connection.pragma_update(None, "foreign_keys", "ON")?;
    connection.pragma_update(None, "journal_mode", "WAL")?;
    connection.pragma_update(None, "busy_timeout", 5000)?;
    Ok(())
}

fn migrate(connection: &Connection) -> Result<(), rusqlite::Error> {
    let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > 1 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    if version == 1 {
        return Ok(());
    }

    let transaction = connection.unchecked_transaction()?;
    transaction.execute_batch(
        "CREATE TABLE local_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE workspaces (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80),
            description TEXT NOT NULL DEFAULT '',
            revision_id TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE TABLE notes (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            path TEXT NOT NULL,
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            version INTEGER NOT NULL CHECK(version > 0),
            embedding_status TEXT NOT NULL DEFAULT 'pending',
            revision_id TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            UNIQUE(workspace_id, path COLLATE NOCASE)
        );
        CREATE TABLE conversations (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
            title TEXT NOT NULL DEFAULT '新對話',
            subtitle TEXT NOT NULL DEFAULT '',
            model TEXT NOT NULL,
            notes_enabled INTEGER NOT NULL DEFAULT 0,
            web_enabled INTEGER NOT NULL DEFAULT 0,
            source_workspace_ids TEXT NOT NULL DEFAULT '[]',
            revision_id TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE TABLE sync_outbox (
            op_id TEXT PRIMARY KEY,
            resource_type TEXT NOT NULL,
            resource_id TEXT NOT NULL,
            scope_id TEXT NOT NULL,
            base_revision_id TEXT,
            new_revision_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE INDEX notes_workspace_path ON notes(workspace_id, path COLLATE NOCASE);
        CREATE INDEX conversations_workspace_updated ON conversations(workspace_id, updated_at DESC);
        CREATE UNIQUE INDEX conversations_note ON conversations(note_id) WHERE note_id IS NOT NULL;
        PRAGMA user_version = 1;",
    )?;
    transaction.execute(
        "INSERT INTO local_meta(key, value) VALUES('dataset_id', ?1)",
        [new_id("ds")],
    )?;
    transaction.execute(
        "INSERT INTO local_meta(key, value) VALUES('device_id', ?1)",
        [new_id("device")],
    )?;
    transaction.commit()
}

fn route(
    connection: &Connection,
    path: &str,
    method: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let path_only = path.split('?').next().unwrap_or(path).trim_end_matches('/');
    let segments = path_only
        .trim_start_matches('/')
        .split('/')
        .collect::<Vec<_>>();

    if method == "GET" && path_only == "/api/bootstrap" {
        return bootstrap(connection);
    }
    if method == "POST" && path_only == "/api/workspaces" {
        return create_workspace(connection, body);
    }
    if method == "POST" && path_only == "/api/notes" {
        return create_note(connection, body);
    }
    if method == "POST" && path_only == "/api/conversations" {
        return create_conversation(connection, body);
    }
    if segments.len() == 3 && segments[0] == "api" && segments[1] == "conversations" {
        match method {
            "GET" => return get_conversation(connection, segments[2]),
            "PATCH" => return update_conversation(connection, segments[2], body),
            "DELETE" => return delete_conversation(connection, segments[2]),
            _ => {}
        }
    }
    if segments.len() == 4 && segments[0] == "api" && segments[1] == "workspaces" {
        let workspace_id = segments[2];
        if method == "GET" && segments[3] == "notes" {
            return list_notes(connection, workspace_id);
        }
        if method == "GET" && segments[3] == "wiki-snapshot" {
            return wiki_snapshot(connection, workspace_id);
        }
        if method == "GET" && segments[3] == "search" {
            return search_notes(connection, workspace_id, path);
        }
        if method == "GET" && segments[3] == "tags" {
            return workspace_exists(connection, workspace_id).and_then(|_| {
                Ok(json!({
                    "tags": [], "index": { "status": "ready", "indexed": 0, "total": 0 }
                }))
            });
        }
        if method == "GET" && segments[3] == "tag-targets" {
            return workspace_exists(connection, workspace_id).and_then(|_| {
                Ok(json!({
                    "enabled": false, "status": "ready", "indexed": 0, "total": 0,
                    "targets": [], "next_cursor": null
                }))
            });
        }
    }
    if segments.len() == 5
        && segments[0] == "api"
        && segments[1] == "workspaces"
        && segments[3] == "notes"
        && segments[4] == "index-status"
        && method == "GET"
    {
        workspace_exists(connection, segments[2])?;
        let ids = path
            .split_once('?')
            .map(|(_, query)| query)
            .and_then(|query| query.split('&').find_map(|part| part.strip_prefix("ids=")))
            .unwrap_or("")
            .replace("%2C", ",")
            .replace("%2c", ",");
        let mut notes = Vec::new();
        for id in ids.split(',').filter(|id| !id.is_empty()) {
            if let Some(note) = note_row(connection, id)? {
                if note.workspace_id == segments[2] {
                    notes.push(json!({
                        "id": note.id, "version": note.version, "embedding_status": "pending"
                    }));
                }
            }
        }
        return Ok(json!({ "notes": notes }));
    }
    if segments.len() == 3 && segments[0] == "api" && segments[1] == "notes" && method == "PUT" {
        return update_note(connection, segments[2], body);
    }
    if segments.len() == 3 && segments[0] == "api" && segments[1] == "notes" && method == "GET" {
        return get_note(connection, segments[2]);
    }
    if segments.len() == 4 && segments[0] == "api" && segments[1] == "notes" && method == "GET" {
        return match segments[3] {
            "conversation" => get_note_conversation(connection, segments[2]),
            _ => Err(unsupported()),
        };
    }

    Err(unsupported())
}

fn bootstrap(connection: &Connection) -> Result<Value, (u16, Value)> {
    let workspaces = workspace_list(connection)?;
    let dataset_id: String = connection
        .query_row(
            "SELECT value FROM local_meta WHERE key = 'dataset_id'",
            [],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    let conversations = conversation_list(connection)?;
    Ok(json!({
        "identity": { "email": "本機裝置", "datasetId": dataset_id, "cacheScope": "" },
        "workspaces": workspaces,
        "conversations": conversations,
        "settings": {
            "preferences": {
                "defaultModel": "openai/gpt-4o-mini", "notesEnabled": false, "webEnabled": false,
                "temperature": 0.4, "maxTokens": 2048, "maxToolCalls": 7, "systemInstructions": ""
            },
            "credentials": {
                "openrouter": { "configured": false, "valid": false, "masked": "" },
                "tavily": { "configured": false, "valid": false, "masked": "" }
            },
            "encryptionConfigured": false
        }
    }))
}

fn workspace_list(connection: &Connection) -> Result<Vec<Value>, (u16, Value)> {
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

fn conversation_list(connection: &Connection) -> Result<Vec<Value>, (u16, Value)> {
    let mut statement = connection
        .prepare(
            "SELECT id, workspace_id, note_id, title, subtitle, model, notes_enabled, web_enabled,
         source_workspace_ids, created_at, updated_at FROM conversations
         ORDER BY updated_at DESC, id",
        )
        .map_err(database_error)?;
    let rows = statement
        .query_map([], conversation_from_row)
        .map_err(database_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(database_error)
}

fn conversation_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>(0)?, "workspace_id": row.get::<_, String>(1)?,
        "note_id": row.get::<_, Option<String>>(2)?, "title": row.get::<_, String>(3)?,
        "subtitle": row.get::<_, String>(4)?, "model": row.get::<_, String>(5)?,
        "notes_enabled": row.get::<_, i64>(6)?, "web_enabled": row.get::<_, i64>(7)?,
        "source_workspace_ids": row.get::<_, String>(8)?, "created_at": row.get::<_, String>(9)?,
        "updated_at": row.get::<_, String>(10)?
    }))
}

fn create_conversation(connection: &Connection, body: Option<&str>) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let workspace_id = input
        .get("workspaceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    workspace_exists(connection, workspace_id)?;
    let note_id = input.get("noteId").and_then(Value::as_str);
    if let Some(note_id) = note_id {
        let note_workspace: Option<String> = connection
            .query_row(
                "SELECT workspace_id FROM notes WHERE id = ?1",
                [note_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(database_error)?;
        if note_workspace.as_deref() != Some(workspace_id) {
            return Err(failure_value(404, "找不到此工作區中的筆記。"));
        }
        if let Some(existing) = conversation_for_note(connection, note_id)? {
            return Ok(json!({ "conversation": existing }));
        }
    }
    let notes_enabled = input
        .get("notesEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(note_id.is_some());
    if input.get("webEnabled").and_then(Value::as_bool) == Some(true) {
        return Err(failure_value(
            503,
            "尚未設定網路搜尋服務；本機對話仍可使用。",
        ));
    }
    let model = input
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("openai/gpt-4o-mini");
    if model.is_empty() || model.len() > 200 {
        return Err(failure_value(400, "模型 ID 格式無效。"));
    }
    let title = input
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or(if note_id.is_some() {
            "筆記對話"
        } else {
            "新對話"
        });
    if title.chars().count() > 100 {
        return Err(failure_value(400, "對話名稱不可超過 100 個字元。"));
    }
    let id = new_id("chat");
    let revision = new_id("rev");
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    transaction.execute(
        "INSERT INTO conversations(id, workspace_id, note_id, title, model, notes_enabled, web_enabled,
         source_workspace_ids, revision_id) VALUES(?1, ?2, ?3, ?4, ?5, ?6, 0, '[]', ?7)",
        params![id, workspace_id, note_id, title, model, if notes_enabled { 1_i64 } else { 0_i64 }, revision],
    ).map_err(database_error)?;
    let conversation = conversation_by_id(&transaction, &id)?
        .ok_or_else(|| failure_value(500, "建立對話後無法讀回資料。"))?;
    record_operation(
        &transaction,
        "conversation",
        &id,
        workspace_id,
        None,
        &revision,
        &conversation,
    )?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "conversation": conversation }))
}

fn get_conversation(connection: &Connection, id: &str) -> Result<Value, (u16, Value)> {
    let conversation =
        conversation_by_id(connection, id)?.ok_or_else(|| failure_value(404, "找不到對話。"))?;
    Ok(json!({
        "conversation": conversation, "messages": [], "usage": [],
        "page": { "hasOlder": false, "olderCursor": null }
    }))
}

fn get_note_conversation(connection: &Connection, note_id: &str) -> Result<Value, (u16, Value)> {
    get_note(connection, note_id)?;
    Ok(json!({ "conversation": conversation_for_note(connection, note_id)? }))
}

fn conversation_for_note(
    connection: &Connection,
    note_id: &str,
) -> Result<Option<Value>, (u16, Value)> {
    let id: Option<String> = connection
        .query_row(
            "SELECT id FROM conversations WHERE note_id = ?1",
            [note_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    match id {
        Some(id) => conversation_by_id(connection, &id),
        None => Ok(None),
    }
}

fn conversation_by_id(connection: &Connection, id: &str) -> Result<Option<Value>, (u16, Value)> {
    connection
        .query_row(
            "SELECT id, workspace_id, note_id, title, subtitle, model, notes_enabled, web_enabled,
         source_workspace_ids, created_at, updated_at FROM conversations WHERE id = ?1",
            [id],
            conversation_from_row,
        )
        .optional()
        .map_err(database_error)
}

fn conversation_revision(connection: &Connection, id: &str) -> Result<String, (u16, Value)> {
    connection
        .query_row(
            "SELECT revision_id FROM conversations WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .map_err(database_error)
}

fn update_conversation(
    connection: &Connection,
    id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let current =
        conversation_by_id(connection, id)?.ok_or_else(|| failure_value(404, "找不到對話。"))?;
    let workspace_id = current["workspace_id"].as_str().unwrap_or("");
    let title = input
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_else(|| current["title"].as_str().unwrap_or("新對話"));
    let subtitle = input
        .get("subtitle")
        .and_then(Value::as_str)
        .unwrap_or_else(|| current["subtitle"].as_str().unwrap_or(""));
    let model = input
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_else(|| current["model"].as_str().unwrap_or("openai/gpt-4o-mini"));
    if title.is_empty()
        || title.chars().count() > 100
        || subtitle.chars().count() > 120
        || model.is_empty()
        || model.len() > 200
    {
        return Err(failure_value(400, "對話設定格式無效。"));
    }
    if input.get("webEnabled").and_then(Value::as_bool) == Some(true) {
        return Err(failure_value(
            503,
            "尚未設定網路搜尋服務；本機對話仍可使用。",
        ));
    }
    let notes_enabled = input
        .get("notesEnabled")
        .and_then(Value::as_bool)
        .map(|enabled| if enabled { 1_i64 } else { 0_i64 })
        .unwrap_or_else(|| current["notes_enabled"].as_i64().unwrap_or(0));
    if input.get("sourceWorkspaceIds").is_some() && !input["sourceWorkspaceIds"].is_array() {
        return Err(failure_value(400, "來源工作區清單格式無效。"));
    }
    let sources = input
        .get("sourceWorkspaceIds")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if sources.len() > 20 || sources.iter().any(|value| !value.is_string()) {
        return Err(failure_value(400, "來源工作區清單格式無效。"));
    }
    let mut source_ids = Vec::new();
    for value in sources {
        let source_id = value.as_str().unwrap_or("");
        if source_id != workspace_id {
            workspace_exists(connection, source_id)
                .map_err(|_| failure_value(404, "找不到來源工作區。"))?;
        }
        if !source_ids
            .iter()
            .any(|current: &String| current == source_id)
        {
            source_ids.push(source_id.to_owned());
        }
    }
    let sources_json = serde_json::to_string(&source_ids)
        .map_err(|_| failure_value(400, "來源工作區清單格式無效。"))?;
    let revision = new_id("rev");
    let base_revision = conversation_revision(connection, id)?;
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    transaction.execute(
        "UPDATE conversations SET title = ?1, subtitle = ?2, model = ?3, notes_enabled = ?4,
         source_workspace_ids = ?5, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), revision_id = ?6
         WHERE id = ?7",
        params![title, subtitle, model, notes_enabled, sources_json, revision, id],
    ).map_err(database_error)?;
    let updated =
        conversation_by_id(&transaction, id)?.ok_or_else(|| failure_value(404, "找不到對話。"))?;
    record_operation(
        &transaction,
        "conversation",
        id,
        workspace_id,
        Some(&base_revision),
        &revision,
        &updated,
    )?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "conversation": updated }))
}

fn delete_conversation(connection: &Connection, id: &str) -> Result<Value, (u16, Value)> {
    let current =
        conversation_by_id(connection, id)?.ok_or_else(|| failure_value(404, "找不到對話。"))?;
    let workspace_id = current["workspace_id"].as_str().unwrap_or("");
    let base_revision = conversation_revision(connection, id)?;
    let revision = new_id("rev");
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    transaction
        .execute("DELETE FROM conversations WHERE id = ?1", [id])
        .map_err(database_error)?;
    record_operation(
        &transaction,
        "conversation",
        id,
        workspace_id,
        Some(&base_revision),
        &revision,
        &json!({ "deleted": true }),
    )?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "ok": true }))
}

fn create_workspace(connection: &Connection, body: Option<&str>) -> Result<Value, (u16, Value)> {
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
    )?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "workspace": workspace }))
}

fn list_notes(connection: &Connection, workspace_id: &str) -> Result<Value, (u16, Value)> {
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

fn wiki_snapshot(connection: &Connection, workspace_id: &str) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let (count, body_bytes): (i64, i64) = connection
        .query_row(
            "SELECT count(*), coalesce(sum(length(CAST(body AS BLOB))), 0)
             FROM notes WHERE workspace_id = ?1",
            [workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(database_error)?;
    if count > 500 || body_bytes > 1024 * 1024 {
        return Err(failure_value(
            503,
            "工作區筆記超出 Wiki 連結檢查上限（500 篇或正文合計 1 MiB）。",
        ));
    }
    list_notes(connection, workspace_id)
}

fn search_notes(
    connection: &Connection,
    workspace_id: &str,
    path: &str,
) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let term = query_parameter(path, "q").unwrap_or_default();
    let term = term.trim().chars().take(100).collect::<String>();
    if term.is_empty() {
        return Ok(json!({ "results": [] }));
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
    let results = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(database_error)?;
    Ok(json!({ "results": results }))
}

fn query_parameter(path: &str, key: &str) -> Option<String> {
    path.split_once('?')?.1.split('&').find_map(|part| {
        let (name, value) = part.split_once('=').unwrap_or((part, ""));
        (decode_query_component(name).as_deref() == Some(key))
            .then(|| decode_query_component(value))
            .flatten()
    })
}

fn decode_query_component(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => decoded.push(b' '),
            b'%' if index + 2 < bytes.len() => {
                let high = (bytes[index + 1] as char).to_digit(16)? as u8;
                let low = (bytes[index + 2] as char).to_digit(16)? as u8;
                decoded.push((high << 4) | low);
                index += 2;
            }
            b'%' => return None,
            byte => decoded.push(byte),
        }
        index += 1;
    }
    String::from_utf8(decoded).ok()
}

fn create_note(connection: &Connection, body: Option<&str>) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let workspace_id = input
        .get("workspaceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let path = input
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let content = input.get("body").and_then(Value::as_str).unwrap_or("");
    validate_path(path)?;
    workspace_exists(connection, workspace_id)?;
    let id = new_id("note");
    let revision = new_id("rev");
    let note = json!({ "id": id, "workspace_id": workspace_id, "path": path,
        "title": title_from_path(path), "body": content, "version": 1,
        "embedding_status": "pending" });
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    transaction.execute(
        "INSERT INTO notes(id, workspace_id, path, title, body, version, revision_id) VALUES(?1, ?2, ?3, ?4, ?5, 1, ?6)",
        params![id, workspace_id, path, title_from_path(path), content, revision],
    ).map_err(|error| note_insert_error(error))?;
    record_operation(
        &transaction,
        "note",
        &id,
        workspace_id,
        None,
        &revision,
        &note,
    )?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "note": note }))
}

fn update_note(
    connection: &Connection,
    note_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let content = input.get("body").and_then(Value::as_str).unwrap_or("");
    let expected_version = input
        .get("version")
        .and_then(Value::as_i64)
        .ok_or_else(|| failure_value(400, "筆記版本格式無效。"))?;
    let existing =
        note_row(connection, note_id)?.ok_or_else(|| failure_value(404, "找不到筆記。"))?;
    let path = input
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or(&existing.path)
        .trim();
    validate_path(path)?;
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
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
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
    )?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "note": note }))
}

fn get_note(connection: &Connection, id: &str) -> Result<Value, (u16, Value)> {
    note_row(connection, id)?
        .map(|note| note.value)
        .ok_or_else(|| failure_value(404, "找不到筆記。"))
}

fn workspace_exists(connection: &Connection, id: &str) -> Result<(), (u16, Value)> {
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

struct StoredNote {
    id: String,
    workspace_id: String,
    path: String,
    version: i64,
    revision_id: String,
    value: Value,
}

fn note_row(connection: &Connection, id: &str) -> Result<Option<StoredNote>, (u16, Value)> {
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

fn note_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({ "id": row.get::<_, String>(0)?, "workspace_id": row.get::<_, String>(1)?,
        "path": row.get::<_, String>(2)?, "title": row.get::<_, String>(3)?,
        "body": row.get::<_, String>(4)?, "version": row.get::<_, i64>(5)?,
        "embedding_status": row.get::<_, String>(6)?, "updated_at": row.get::<_, String>(7)? }),
    )
}

fn record_operation(
    transaction: &Transaction<'_>,
    resource_type: &str,
    resource_id: &str,
    scope_id: &str,
    base_revision_id: Option<&str>,
    revision_id: &str,
    payload: &Value,
) -> Result<(), (u16, Value)> {
    let payload =
        serde_json::to_string(payload).map_err(|_| failure_value(500, "無法序列化本機資料。"))?;
    transaction.execute(
        "INSERT INTO sync_outbox(op_id, resource_type, resource_id, scope_id, base_revision_id, new_revision_id, payload_json)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![new_id("op"), resource_type, resource_id, scope_id, base_revision_id, revision_id, payload],
    ).map_err(database_error)?;
    Ok(())
}

fn parse_body(body: Option<&str>) -> Result<Value, (u16, Value)> {
    match body {
        Some(body) => {
            serde_json::from_str(body).map_err(|_| failure_value(400, "請求內容格式無效。"))
        }
        None => Ok(json!({})),
    }
}

fn validate_path(path: &str) -> Result<(), (u16, Value)> {
    let invalid = path.is_empty()
        || path.len() > 300
        || !path.to_lowercase().ends_with(".md")
        || path.starts_with('/')
        || path.contains('\\')
        || path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        || path.chars().any(char::is_control);
    if invalid {
        Err(failure_value(400, "筆記路徑格式無效。"))
    } else {
        Ok(())
    }
}

fn title_from_path(path: &str) -> String {
    let filename = path.rsplit('/').next().unwrap_or(path);
    if filename.to_ascii_lowercase().ends_with(".md") {
        filename[..filename.len() - 3].to_owned()
    } else {
        filename.to_owned()
    }
}

fn new_id(prefix: &str) -> String {
    format!("{prefix}_{}", Uuid::new_v4().simple())
}

fn database_error(error: rusqlite::Error) -> (u16, Value) {
    (
        500,
        json!({ "error": format!("本機資料庫操作失敗：{error}") }),
    )
}

fn note_insert_error(error: rusqlite::Error) -> (u16, Value) {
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

fn note_update_error(error: rusqlite::Error) -> (u16, Value) {
    note_insert_error(error)
}

fn unsupported() -> (u16, Value) {
    failure_value(
        501,
        "此本機功能尚未移植完成，資料未變更，也未送出網路請求。",
    )
}

fn failure(status: u16, message: &str) -> ApiReply {
    ApiReply {
        status,
        body: json!({ "error": message }),
    }
}

fn failure_value(status: u16, message: &str) -> (u16, Value) {
    (status, json!({ "error": message }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn workspace_and_note_survive_reopening_the_database() {
        let path = std::env::temp_dir().join(format!("impeller-local-{}.sqlite", Uuid::new_v4()));
        let workspace_id;
        let other_workspace_id;
        let note_id;
        let conversation_id;
        {
            let store = LocalStore::open(&path).unwrap();
            let workspace =
                store.request("/api/workspaces", "POST", Some(r#"{"name":"Research"}"#));
            assert_eq!(workspace.status, 200);
            workspace_id = workspace.body["workspace"]["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let other_workspace =
                store.request("/api/workspaces", "POST", Some(r#"{"name":"Private"}"#));
            other_workspace_id = other_workspace.body["workspace"]["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let note_body = json!({ "workspaceId": workspace_id, "path": "ideas/first.md", "body": "# First\n" }).to_string();
            let note = store.request("/api/notes", "POST", Some(&note_body));
            assert_eq!(note.status, 200);
            note_id = note.body["note"]["id"].as_str().unwrap().to_owned();
            let conversation_body = json!({
                "workspaceId": workspace_id, "noteId": note_id, "notesEnabled": true
            })
            .to_string();
            let conversation =
                store.request("/api/conversations", "POST", Some(&conversation_body));
            assert_eq!(conversation.status, 200);
            conversation_id = conversation.body["conversation"]["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let update = store.request(
                &format!("/api/conversations/{conversation_id}"),
                "PATCH",
                Some(r#"{"title":"Follow-up","sourceWorkspaceIds":[]}"#),
            );
            assert_eq!(update.status, 200);
            let pending: i64 = store
                .connection
                .lock()
                .unwrap()
                .query_row("SELECT count(*) FROM sync_outbox", [], |row| row.get(0))
                .unwrap();
            assert_eq!(pending, 5);
        }
        {
            let store = LocalStore::open(&path).unwrap();
            let notes = store.request(
                &format!("/api/workspaces/{workspace_id}/notes"),
                "GET",
                None,
            );
            assert_eq!(notes.status, 200);
            assert_eq!(notes.body["notes"][0]["id"], note_id);
            assert_eq!(notes.body["notes"][0]["body"], "# First\n");
            let wiki_snapshot = store.request(
                &format!("/api/workspaces/{workspace_id}/wiki-snapshot"),
                "GET",
                None,
            );
            assert_eq!(wiki_snapshot.status, 200);
            assert_eq!(wiki_snapshot.body["notes"].as_array().unwrap().len(), 1);
            let isolated = store.request(
                &format!("/api/workspaces/{other_workspace_id}/notes"),
                "GET",
                None,
            );
            assert_eq!(isolated.status, 200);
            assert!(isolated.body["notes"].as_array().unwrap().is_empty());
            let conversation = store.request(
                &format!("/api/conversations/{conversation_id}"),
                "GET",
                None,
            );
            assert_eq!(conversation.status, 200);
            assert_eq!(conversation.body["conversation"]["title"], "Follow-up");
            assert_eq!(conversation.body["conversation"]["note_id"], note_id);
            assert_eq!(
                conversation.body["conversation"]["source_workspace_ids"],
                "[]"
            );
            let deleted = store.request(
                &format!("/api/conversations/{conversation_id}"),
                "DELETE",
                None,
            );
            assert_eq!(deleted.status, 200);
            let missing = store.request(
                &format!("/api/conversations/{conversation_id}"),
                "GET",
                None,
            );
            assert_eq!(missing.status, 404);
        }
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(path.with_extension("sqlite-wal"));
        let _ = fs::remove_file(path.with_extension("sqlite-shm"));
    }

    #[test]
    fn workspace_search_decodes_query_and_stays_in_scope() {
        let path = std::env::temp_dir().join(format!("impeller-search-{}.sqlite", Uuid::new_v4()));
        let store = LocalStore::open(&path).unwrap();
        let first = store.request("/api/workspaces", "POST", Some(r#"{"name":"Research"}"#));
        let first_id = first.body["workspace"]["id"].as_str().unwrap();
        let second = store.request("/api/workspaces", "POST", Some(r#"{"name":"Private"}"#));
        let second_id = second.body["workspace"]["id"].as_str().unwrap();
        for workspace_id in [first_id, second_id] {
            let body = json!({
                "workspaceId": workspace_id,
                "path": "notes/result.md",
                "body": "A needle in the haystack"
            })
            .to_string();
            assert_eq!(store.request("/api/notes", "POST", Some(&body)).status, 200);
        }

        let scoped = store.request(
            &format!("/api/workspaces/{first_id}/search?q=needle+in"),
            "GET",
            None,
        );
        assert_eq!(scoped.status, 200);
        assert_eq!(scoped.body["results"].as_array().unwrap().len(), 1);
        assert_eq!(
            scoped.body["results"][0]["excerpt"],
            "A needle in the haystack"
        );

        let wildcard = store.request(
            &format!("/api/workspaces/{first_id}/search?q=%25"),
            "GET",
            None,
        );
        assert_eq!(wildcard.body["results"].as_array().unwrap().len(), 1);

        let empty = store.request(
            &format!("/api/workspaces/{first_id}/search?q=+%20"),
            "GET",
            None,
        );
        assert!(empty.body["results"].as_array().unwrap().is_empty());

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(path.with_extension("sqlite-wal"));
        let _ = fs::remove_file(path.with_extension("sqlite-shm"));
    }
}
