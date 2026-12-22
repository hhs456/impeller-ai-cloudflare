use super::*;

pub(super) fn conversation_list(connection: &Connection) -> Result<Vec<Value>, (u16, Value)> {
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

pub(super) fn conversation_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>(0)?, "workspace_id": row.get::<_, String>(1)?,
        "note_id": row.get::<_, Option<String>>(2)?, "title": row.get::<_, String>(3)?,
        "subtitle": row.get::<_, String>(4)?, "model": row.get::<_, String>(5)?,
        "notes_enabled": row.get::<_, i64>(6)?, "web_enabled": row.get::<_, i64>(7)?,
        "source_workspace_ids": row.get::<_, String>(8)?, "created_at": row.get::<_, String>(9)?,
        "updated_at": row.get::<_, String>(10)?
    }))
}

pub(super) fn create_conversation(
    connection: &Connection,
    body: Option<&str>,
    web_available: bool,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    let workspace_id = input
        .get("workspaceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    workspace_exists(&transaction, workspace_id)?;
    let note_id = input.get("noteId").and_then(Value::as_str);
    if let Some(note_id) = note_id {
        let note_workspace: Option<String> = transaction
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
        if let Some(existing) = conversation_for_note(&transaction, note_id)? {
            return Ok(json!({ "conversation": existing }));
        }
    }
    let preferences = read_preferences(&transaction)?;
    let notes_enabled = input
        .get("notesEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(note_id.is_some() || preferences["notesEnabled"].as_bool().unwrap_or(false));
    let web_enabled = input
        .get("webEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(preferences["webEnabled"].as_bool().unwrap_or(false));
    if web_enabled && !web_available {
        return Err(failure_value(
            503,
            "尚未設定網路搜尋服務；本機對話仍可使用。",
        ));
    }
    let model = input
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_else(|| {
            preferences["defaultModel"]
                .as_str()
                .unwrap_or("openai/gpt-4o-mini")
        });
    if !valid_model_id(model) {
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
    transaction.execute(
        "INSERT INTO conversations(id, workspace_id, note_id, title, model, notes_enabled, web_enabled,
         source_workspace_ids, revision_id) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, '[]', ?8)",
        params![id, workspace_id, note_id, title, model, if notes_enabled { 1_i64 } else { 0_i64 },
            if web_enabled { 1_i64 } else { 0_i64 }, revision],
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
        None,
    )?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "conversation": conversation }))
}

pub(super) fn get_conversation(connection: &Connection, id: &str, path: &str) -> Result<Value, (u16, Value)> {
    let conversation =
        conversation_by_id(connection, id)?.ok_or_else(|| failure_value(404, "找不到對話。"))?;
    let before_present = path.split_once('?').is_some_and(|(_, query)| {
        query.split('&').any(|part| {
            let (name, _) = part.split_once('=').unwrap_or((part, ""));
            decode_query_component(name).as_deref() == Some("before")
        })
    });
    let cursor = match query_parameter(path, "before") {
        Some(value) => Some(
            decode_message_cursor(&value)
                .ok_or_else(|| failure_value(400, "對話歷史游標格式無效。"))?,
        ),
        None if before_present => {
            return Err(failure_value(400, "對話歷史游標格式無效。"));
        }
        None => None,
    };
    let mut statement = connection
        .prepare(
            "SELECT id, content, created_at, selected_reply_id FROM messages
         WHERE conversation_id = ?1 AND role = 'user' AND is_control = 0
           AND (?2 IS NULL OR (created_at, id) < (?2, ?3))
         ORDER BY created_at DESC, id DESC LIMIT 21",
        )
        .map_err(database_error)?;
    let turns = statement
        .query_map(
            params![
                id,
                cursor.as_ref().map(|cursor| cursor.0.as_str()),
                cursor.as_ref().map(|cursor| cursor.1.as_str())
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .map_err(database_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(database_error)?;
    let has_older = turns.len() > 20;
    let mut turns = turns.into_iter().take(20).collect::<Vec<_>>();
    turns.reverse();

    let mut variants_by_user: HashMap<String, Vec<Value>> = HashMap::new();
    for (user_id, _, _, _) in &turns {
        let mut variants = connection
            .prepare(
                "SELECT id, created_at, length(content), substr(content, 1, 180),
                    reasoning IS NOT NULL, timeline_json IS NOT NULL
             FROM messages WHERE conversation_id = ?1 AND reply_to_message_id = ?2
               AND role = 'assistant' AND is_control = 0
               AND content NOT IN ('筆記範圍授權已逾時；原問題未使用額外筆記脈絡。',
                 '一次性筆記範圍授權已使用；若未收到回覆，請重新提出問題。',
                 '已取消擴大筆記檢索；原問題未使用額外筆記脈絡。',
                 '筆記範圍授權已送出，無法撤回此次請求。')
             ORDER BY created_at, id",
            )
            .map_err(database_error)?;
        let rows = variants
            .query_map(params![id, user_id], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?, "created_at": row.get::<_, String>(1)?,
                    "length": row.get::<_, i64>(2)?, "summary": row.get::<_, String>(3)?,
                    "has_reasoning": row.get::<_, bool>(4)?, "has_timeline": row.get::<_, bool>(5)?
                }))
            })
            .map_err(database_error)?;
        variants_by_user.insert(
            user_id.clone(),
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(database_error)?,
        );
    }

    let mut messages = Vec::new();
    for (user_id, content, created_at, selected_id) in &turns {
        let variants = variants_by_user.get(user_id).cloned().unwrap_or_default();
        let selected_index = selected_id.as_ref().and_then(|selected| {
            variants
                .iter()
                .position(|item| item["id"].as_str() == Some(selected.as_str()))
        });
        let selected = if let (Some(index), Some(reply_id)) = (selected_index, selected_id.as_ref())
        {
            connection.query_row(
                "SELECT id, content, sources, proposal_json, context_json, tool_events_json,
                        timeline_json, reply_to_message_id, created_at, reasoning IS NOT NULL
                 FROM messages WHERE id = ?1 AND conversation_id = ?2 AND role = 'assistant' AND is_control = 0",
                params![reply_id, id],
                |row| {
                    let timeline_json: Option<String> = row.get(6)?;
                    Ok((json!({
                        "id": row.get::<_, String>(0)?, "role": "assistant", "content": row.get::<_, String>(1)?,
                        "sources": row.get::<_, String>(2)?, "proposal_json": row.get::<_, Option<String>>(3)?,
                        "context_json": row.get::<_, Option<String>>(4)?, "tool_events_json": row.get::<_, Option<String>>(5)?,
                        "reply_to_message_id": row.get::<_, Option<String>>(7)?, "created_at": row.get::<_, String>(8)?,
                        "has_reasoning": row.get::<_, bool>(9)?,
                        "timeline": visible_timeline(timeline_json.as_deref())
                    }), index))
                },
            ).optional().map_err(database_error)?.map(|(message, _)| (message, index))
        } else {
            None
        };
        let selected_reply_id = selected.as_ref().map(|(message, _)| message["id"].clone());
        messages.push(json!({
            "id": user_id, "role": "user", "content": content, "created_at": created_at,
            "selected_reply_id": selected_reply_id
        }));
        if let Some((mut answer, index)) = selected {
            answer["variant_ids"] = json!(
                variants
                    .iter()
                    .filter_map(|item| item["id"].as_str())
                    .collect::<Vec<_>>()
            );
            answer["variant_index"] = json!(index);
            answer["variants"] = json!(variants);
            messages.push(answer);
        }
    }

    let usage = load_conversation_usage(connection, id)?;
    let oldest = turns.first();
    let older_cursor = if has_older {
        oldest.map(|turn| encode_message_cursor(&turn.2, &turn.0))
    } else {
        None
    };
    Ok(json!({
        "conversation": conversation, "messages": messages, "usage": usage,
        "page": { "hasOlder": has_older, "olderCursor": older_cursor }
    }))
}

pub(super) fn visible_timeline(value: Option<&str>) -> Value {
    let parsed = value.and_then(|value| serde_json::from_str::<Value>(value).ok());
    timeline_entries(parsed.as_ref().unwrap_or(&Value::Null))
}

pub(super) fn timeline_entries(value: &Value) -> Value {
    let entries = value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let kind = item.get("type")?.as_str()?;
            match kind {
                "reasoning" => {
                    let start = item.get("start")?.as_u64()?;
                    let end = item.get("end")?.as_u64()?;
                    (end > start)
                        .then(|| json!({ "type": "reasoning", "start": start, "end": end }))
                }
                "tool" => {
                    let tool_id = item.get("toolId")?.as_str()?;
                    (!tool_id.is_empty() && tool_id.len() <= 100)
                        .then(|| json!({ "type": "tool", "toolId": tool_id }))
                }
                _ => None,
            }
        })
        .collect::<Vec<_>>();
    json!(entries)
}

pub(super) fn load_conversation_usage(connection: &Connection, id: &str) -> Result<Vec<Value>, (u16, Value)> {
    let mut statement = connection.prepare(
        "SELECT id, message_id, call_type, provider, model, input_tokens, output_tokens, cached_tokens,
                cost_usd, input_price_per_million, output_price_per_million, usage_status, cost_source, created_at
         FROM ai_calls WHERE conversation_id = ?1 ORDER BY created_at, id",
    ).map_err(database_error)?;
    let rows = statement.query_map([id], |row| Ok(json!({
        "id": row.get::<_, String>(0)?, "message_id": row.get::<_, Option<String>>(1)?,
        "call_type": row.get::<_, String>(2)?, "provider": row.get::<_, String>(3)?, "model": row.get::<_, String>(4)?,
        "input_tokens": row.get::<_, Option<i64>>(5)?, "output_tokens": row.get::<_, Option<i64>>(6)?,
        "cached_tokens": row.get::<_, Option<i64>>(7)?, "cost_usd": row.get::<_, Option<f64>>(8)?,
        "input_price_per_million": row.get::<_, Option<f64>>(9)?, "output_price_per_million": row.get::<_, Option<f64>>(10)?,
        "usage_status": row.get::<_, String>(11)?, "cost_source": row.get::<_, String>(12)?,
        "created_at": row.get::<_, String>(13)?
    }))).map_err(database_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(database_error)
}

pub(super) fn encode_message_cursor(created_at: &str, id: &str) -> String {
    fn encode(value: &str) -> String {
        value
            .as_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }
    format!("{}.{}", encode(created_at), encode(id))
}

pub(super) fn decode_message_cursor(value: &str) -> Option<(String, String)> {
    fn decode(value: &str) -> Option<String> {
        if value.len() % 2 != 0 {
            return None;
        }
        let bytes = (0..value.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&value[index..index + 2], 16).ok())
            .collect::<Option<Vec<_>>>()?;
        String::from_utf8(bytes).ok()
    }
    let (created_at, id) = value.split_once('.')?;
    let created_at = decode(created_at)?;
    let id = decode(id)?;
    (!id.is_empty() && id.len() <= 100).then_some((created_at, id))
}

pub(super) fn export_conversation(
    connection: &Connection,
    id: &str,
    path: &str,
) -> Result<Value, (u16, Value)> {
    let format = query_parameter(path, "format").unwrap_or_default();
    if format != "json" {
        return Err(failure_value(400, "匯出格式無效。"));
    }
    let conversation =
        conversation_by_id(connection, id)?.ok_or_else(|| failure_value(404, "找不到對話。"))?;
    let mut messages_statement = connection.prepare(
        "SELECT id, conversation_id, role, content, sources, proposal_json, context_json, tool_events_json,
                timeline_json, reasoning, reply_to_message_id, selected_reply_id, is_control, created_at
         FROM messages WHERE conversation_id = ?1 ORDER BY created_at, id",
    ).map_err(database_error)?;
    let messages = messages_statement.query_map([id], |row| Ok(json!({
        "id": row.get::<_, String>(0)?, "conversation_id": row.get::<_, String>(1)?, "role": row.get::<_, String>(2)?,
        "content": row.get::<_, String>(3)?, "sources": row.get::<_, String>(4)?,
        "proposal_json": row.get::<_, Option<String>>(5)?, "context_json": row.get::<_, Option<String>>(6)?,
        "tool_events_json": row.get::<_, Option<String>>(7)?, "timeline_json": row.get::<_, Option<String>>(8)?,
        "reasoning": row.get::<_, Option<String>>(9)?, "reply_to_message_id": row.get::<_, Option<String>>(10)?,
        "selected_reply_id": row.get::<_, Option<String>>(11)?, "is_control": row.get::<_, i64>(12)?,
        "created_at": row.get::<_, String>(13)?
    }))).map_err(database_error)?.collect::<Result<Vec<_>, _>>().map_err(database_error)?;
    let ai_calls = load_conversation_usage(connection, id)?;
    Ok(json!({ "conversations": [conversation], "messages": messages, "aiCalls": ai_calls }))
}

pub(super) fn export_workspace_chats(
    connection: &Connection,
    workspace_id: &str,
) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let conversations = conversation_list(connection)?
        .into_iter()
        .filter(|conversation| conversation["workspace_id"].as_str() == Some(workspace_id))
        .collect::<Vec<_>>();
    let messages = connection.prepare(
        "SELECT id, conversation_id, role, content, sources, proposal_json, context_json,
            tool_events_json, timeline_json, reasoning, reply_to_message_id, selected_reply_id,
            is_control, created_at FROM messages
         WHERE conversation_id IN (SELECT id FROM conversations WHERE workspace_id = ?1)
         ORDER BY created_at, id"
    ).map_err(database_error)?
        .query_map([workspace_id], |row| Ok(json!({
            "id": row.get::<_, String>(0)?, "conversation_id": row.get::<_, String>(1)?,
            "role": row.get::<_, String>(2)?, "content": row.get::<_, String>(3)?,
            "sources": row.get::<_, String>(4)?, "proposal_json": row.get::<_, Option<String>>(5)?,
            "context_json": row.get::<_, Option<String>>(6)?, "tool_events_json": row.get::<_, Option<String>>(7)?,
            "timeline_json": row.get::<_, Option<String>>(8)?, "reasoning": row.get::<_, Option<String>>(9)?,
            "reply_to_message_id": row.get::<_, Option<String>>(10)?, "selected_reply_id": row.get::<_, Option<String>>(11)?,
            "is_control": row.get::<_, i64>(12)?, "created_at": row.get::<_, String>(13)?
        }))).map_err(database_error)?
        .collect::<Result<Vec<_>, _>>().map_err(database_error)?;
    let ai_calls = connection.prepare(
        "SELECT id, conversation_id, message_id, call_type, provider, model, input_tokens, output_tokens,
            cached_tokens, cost_usd, input_price_per_million, output_price_per_million, usage_status,
            cost_source, created_at FROM ai_calls
         WHERE conversation_id IN (SELECT id FROM conversations WHERE workspace_id = ?1)
         ORDER BY created_at, id"
    ).map_err(database_error)?
        .query_map([workspace_id], |row| Ok(json!({
            "id": row.get::<_, String>(0)?, "conversation_id": row.get::<_, String>(1)?,
            "message_id": row.get::<_, Option<String>>(2)?, "call_type": row.get::<_, String>(3)?,
            "provider": row.get::<_, String>(4)?, "model": row.get::<_, String>(5)?,
            "input_tokens": row.get::<_, Option<i64>>(6)?, "output_tokens": row.get::<_, Option<i64>>(7)?,
            "cached_tokens": row.get::<_, Option<i64>>(8)?, "cost_usd": row.get::<_, Option<f64>>(9)?,
            "input_price_per_million": row.get::<_, Option<f64>>(10)?, "output_price_per_million": row.get::<_, Option<f64>>(11)?,
            "usage_status": row.get::<_, String>(12)?, "cost_source": row.get::<_, String>(13)?,
            "created_at": row.get::<_, String>(14)?
        }))).map_err(database_error)?
        .collect::<Result<Vec<_>, _>>().map_err(database_error)?;
    Ok(json!({ "conversations": conversations, "messages": messages, "aiCalls": ai_calls }))
}

pub(super) fn get_note_conversation(connection: &Connection, note_id: &str) -> Result<Value, (u16, Value)> {
    get_note(connection, note_id)?;
    Ok(json!({ "conversation": conversation_for_note(connection, note_id)? }))
}

pub(super) fn conversation_for_note(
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

pub(super) fn conversation_by_id(connection: &Connection, id: &str) -> Result<Option<Value>, (u16, Value)> {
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

pub(super) fn conversation_revision(connection: &Connection, id: &str) -> Result<String, (u16, Value)> {
    connection
        .query_row(
            "SELECT revision_id FROM conversations WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .map_err(database_error)
}

pub(super) fn update_conversation(
    connection: &Connection,
    id: &str,
    body: Option<&str>,
    web_available: bool,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    let current =
        conversation_by_id(&transaction, id)?.ok_or_else(|| failure_value(404, "找不到對話。"))?;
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
    if input.get("webEnabled").and_then(Value::as_bool) == Some(true) && !web_available {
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
            workspace_exists(&transaction, source_id)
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
    let base_revision = conversation_revision(&transaction, id)?;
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
        None,
    )?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "conversation": updated }))
}

pub(super) fn delete_conversation(connection: &Connection, id: &str) -> Result<Value, (u16, Value)> {
    let tx = connection.unchecked_transaction().map_err(database_error)?;
    let current =
        conversation_by_id(&tx, id)?.ok_or_else(|| failure_value(404, "找不到對話。"))?;
    let workspace_id = current["workspace_id"].as_str().unwrap_or("");
    let base = conversation_revision(&tx, id)?;
    let group = new_id("group");
    sync_outbox::record_usage_deletions(&tx, id, &group)?;
    record_message_deletions(&tx, id, None, &group)?;
    tx.execute("DELETE FROM conversations WHERE id = ?1", [id]).map_err(database_error)?;
    record_operation(&tx, "conversation", id, workspace_id, Some(&base),
        &new_id("rev"), &json!({"deleted":true}), Some(&group))?;
    tx.commit().map_err(database_error)?;
    Ok(json!({ "ok": true }))
}
