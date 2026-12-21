use super::{database_error, failure_value, parse_body, sync_outbox};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

pub(super) fn preferences_value(connection: &Connection) -> Result<Value, (u16, Value)> {
    let preferences = connection.query_row(
        "SELECT default_model, notes_enabled, web_enabled, temperature, max_tokens, max_tool_calls, system_instructions
         FROM ai_preferences WHERE id = 1",
        [],
        |row| Ok(json!({
            "defaultModel": row.get::<_, String>(0)?,
            "notesEnabled": row.get::<_, bool>(1)?,
            "webEnabled": row.get::<_, bool>(2)?,
            "temperature": row.get::<_, f64>(3)?,
            "maxTokens": row.get::<_, i64>(4)?,
            "maxToolCalls": row.get::<_, i64>(5)?,
            "systemInstructions": row.get::<_, String>(6)?
        })),
    ).optional().map_err(database_error)?;
    Ok(preferences.unwrap_or_else(|| {
        json!({
            "defaultModel": "openai/gpt-4o-mini", "notesEnabled": false, "webEnabled": false,
            "temperature": 0.4, "maxTokens": 2048, "maxToolCalls": 7, "systemInstructions": ""
        })
    }))
}

pub(super) fn read_preferences(connection: &Connection) -> Result<Value, (u16, Value)> {
    preferences_value(connection)
}

pub(super) fn settings_payload(connection: &Connection) -> Result<Value, (u16, Value)> {
    Ok(json!({
        "preferences": preferences_value(connection)?,
        "credentials": {
            "openrouter": { "configured": false, "valid": false, "masked": "" },
            "tavily": { "configured": false, "valid": false, "masked": "" }
        },
        "encryptionConfigured": false
    }))
}

pub(super) fn update_settings(
    connection: &Connection,
    body: Option<&str>,
    web_available: bool,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let model = input
        .get("defaultModel")
        .and_then(Value::as_str)
        .unwrap_or("");
    let notes_enabled = input.get("notesEnabled").and_then(Value::as_bool);
    let web_enabled = input.get("webEnabled").and_then(Value::as_bool);
    let temperature = input.get("temperature").and_then(Value::as_f64);
    let max_tokens = input.get("maxTokens").and_then(Value::as_i64);
    let max_tool_calls = input.get("maxToolCalls").and_then(Value::as_i64);
    let system_instructions = input.get("systemInstructions").and_then(Value::as_str);
    if !valid_model_id(model)
        || notes_enabled.is_none()
        || web_enabled.is_none()
        || temperature.is_none_or(|value| !(0.0..=2.0).contains(&value))
        || max_tokens.is_none_or(|value| !(1..=8192).contains(&value))
        || max_tool_calls.is_none_or(|value| !(1..=10).contains(&value))
        || system_instructions.is_none_or(|value| value.encode_utf16().count() > 4000)
    {
        return Err(failure_value(400, "AI 偏好設定格式或範圍無效。"));
    }
    if web_enabled == Some(true) && !web_available {
        return Err(failure_value(
            503,
            "尚未設定並測試 Tavily Key，無法啟用網路搜尋。",
        ));
    }
    let tx = connection.unchecked_transaction().map_err(database_error)?;
    tx.execute(
        "INSERT INTO ai_preferences(id, default_model, notes_enabled, web_enabled, temperature, max_tokens, max_tool_calls, system_instructions)
         VALUES(1, ?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET default_model = excluded.default_model,
             notes_enabled = excluded.notes_enabled, web_enabled = excluded.web_enabled,
             temperature = excluded.temperature, max_tokens = excluded.max_tokens,
             max_tool_calls = excluded.max_tool_calls, system_instructions = excluded.system_instructions,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
        params![model, notes_enabled.unwrap(), web_enabled.unwrap(), temperature.unwrap(),
            max_tokens.unwrap(), max_tool_calls.unwrap(), system_instructions.unwrap()],
    ).map_err(database_error)?;
    sync_outbox::record_preferences(&tx)?;
    tx.commit().map_err(database_error)?;
    settings_payload(connection)
}

pub(super) fn valid_model_id(model: &str) -> bool {
    if model.is_empty() || model.len() > 200 {
        return false;
    }
    let Some((provider, name)) = model.split_once('/') else {
        return false;
    };
    !name.contains('/')
        && !provider.is_empty()
        && !name.is_empty()
        && provider
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
        && name.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'+' | b'-')
        })
}
