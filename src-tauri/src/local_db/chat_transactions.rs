use super::*;

pub(super) fn prepare_chat(
    connection: &mut Connection,
    conversation_id: &str,
    request_id: &str,
    content: &str,
    reply_to_message_id: Option<&str>,
    web_available: bool,
) -> Result<Value, (u16, Value)> {
    if request_id.is_empty()
        || request_id.len() > 100
        || request_id.chars().any(char::is_control)
        || content.trim().is_empty()
        || content.chars().count() > 20_000
    {
        return Err(failure_value(400, "訊息內容或請求識別碼格式無效。"));
    }
    let conversation = conversation_by_id(connection, conversation_id)?
        .ok_or_else(|| failure_value(404, "找不到對話。"))?;
    if conversation["web_enabled"] == 1 && !web_available {
        return Err(failure_value(
            503,
            "此對話已開啟網路搜尋，請先設定可用的搜尋連線或關閉對話搜尋。",
        ));
    }

    let target_message_id = reply_to_message_id.unwrap_or(request_id);
    if let Some(reply_to) = reply_to_message_id {
        let parent_is_user = connection
            .query_row(
                "SELECT role = 'user' AND is_control = 0 FROM messages
                 WHERE id = ?1 AND conversation_id = ?2",
                params![reply_to, conversation_id],
                |row| row.get::<_, bool>(0),
            )
            .optional()
            .map_err(database_error)?
            .unwrap_or(false);
        if !parent_is_user {
            return Err(failure_value(404, "找不到要重試的使用者訊息。"));
        }
        let already_completed = connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM ai_calls WHERE id = ?1 AND conversation_id = ?2)",
                params![request_id, conversation_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(database_error)?;
        if already_completed {
            return Err(failure_value(
                409,
                "此聊天請求已完成，為避免重複生成未再次送出。",
            ));
        }
    } else {
        let already_exists = connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM messages WHERE id = ?1)",
                [request_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(database_error)?;
        if already_exists {
            return Err(failure_value(
                409,
                "此訊息請求已存在，為避免重複生成未再次送出。",
            ));
        }
        let transaction = connection.transaction().map_err(database_error)?;
        transaction
            .execute(
                "INSERT INTO messages(id, conversation_id, role, content)
                 VALUES(?1, ?2, 'user', ?3)",
                params![request_id, conversation_id, content],
            )
            .map_err(database_error)?;
        transaction
            .execute(
                "UPDATE conversations SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1",
                [conversation_id],
            )
            .map_err(database_error)?;
        record_message(&transaction, request_id, &new_id("group"))?;
        transaction.commit().map_err(database_error)?;
    }

    let history = get_conversation(
        connection,
        conversation_id,
        &format!("/api/conversations/{conversation_id}"),
    )?;
    let preferences = settings_payload(connection)?;
    Ok(json!({
        "conversation": conversation,
        "messages": history["messages"],
        "preferences": preferences["preferences"],
        "targetMessageId": target_message_id
    }))
}

pub(super) fn complete_chat(
    connection: &mut Connection,
    conversation_id: &str,
    target_message_id: &str,
    assistant_message_id: &str,
    content: &str,
    model: &str,
    usage: Option<&ChatUsage>,
    usage_ids: &[String],
    metadata: &Value,
) -> Result<Value, (u16, Value)> {
    if assistant_message_id.is_empty()
        || assistant_message_id.len() > 100
        || content.len() > 100_000
        || model.is_empty()
        || model.len() > 160
    {
        return Err(failure_value(400, "模型回覆欄位格式無效。"));
    }
    let transaction = connection.transaction().map_err(database_error)?;
    let sources = metadata["sources"]
        .as_array()
        .map(|sources| Value::Array(sources.clone()).to_string())
        .unwrap_or_else(|| "[]".to_string());
    let tool_events = metadata["toolEvents"]
        .as_array()
        .map(|events| Value::Array(events.clone()).to_string());
    let timeline = metadata["timeline"]
        .as_array()
        .map(|entries| Value::Array(entries.clone()).to_string());
    let proposal = metadata.get("proposal").map(Value::to_string);
    let valid_parent = transaction
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM messages WHERE id = ?1 AND conversation_id = ?2
             AND role = 'user' AND is_control = 0)",
            params![target_message_id, conversation_id],
            |row| row.get::<_, bool>(0),
        )
        .map_err(database_error)?;
    if !valid_parent {
        return Err(failure_value(404, "找不到對話中的使用者訊息。"));
    }
    transaction
        .execute(
            "INSERT INTO messages(id, conversation_id, role, content, reply_to_message_id,
                sources, proposal_json, tool_events_json, timeline_json)
             VALUES(?1, ?2, 'assistant', ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                assistant_message_id,
                conversation_id,
                content,
                target_message_id,
                sources,
                proposal,
                tool_events,
                timeline
            ],
        )
        .map_err(database_error)?;
    transaction
        .execute(
            "UPDATE messages SET selected_reply_id = ?1 WHERE id = ?2 AND conversation_id = ?3",
            params![assistant_message_id, target_message_id, conversation_id],
        )
        .map_err(database_error)?;
    let group = new_id("group");
    record_message(&transaction, assistant_message_id, &group)?;
    record_message(&transaction, target_message_id, &group)?;
    let mut usage_record = Value::Null;
    if let Some(usage) = usage {
        let (usage_status, cost_source) = usage.sources();
        let call_id = if usage.call_id.is_empty() {
            new_id("call")
        } else {
            usage.call_id.clone()
        };
        transaction
            .execute(
                "INSERT INTO ai_calls(id, conversation_id, message_id, call_type, provider, model,
                input_tokens, output_tokens, cached_tokens, cost_usd, usage_status, cost_source,
                input_price_per_million, output_price_per_million)
             VALUES(?1, ?2, ?3, 'chat', 'openrouter', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                params![
                    call_id,
                    conversation_id,
                    assistant_message_id,
                    model,
                    usage.input_tokens,
                    usage.output_tokens,
                    usage.cached_tokens,
                    usage.cost_usd,
                    usage_status,
                    cost_source,
                    usage.input_price_per_million,
                    usage.output_price_per_million
                ],
            )
            .map_err(database_error)?;
        record_usage(&transaction, &call_id, &group)?;
        usage_record = json!({
            "id": call_id, "message_id": assistant_message_id, "call_type": "chat", "provider": "openrouter",
            "model": model, "input_tokens": usage.input_tokens, "output_tokens": usage.output_tokens,
            "cached_tokens": usage.cached_tokens, "cost_usd": usage.cost_usd,
            "input_price_per_million": usage.input_price_per_million,
            "output_price_per_million": usage.output_price_per_million,
            "usage_status": usage_status, "cost_source": cost_source
        });
    }
    for call_id in usage_ids {
        let linked = transaction.execute(
            "UPDATE ai_calls SET message_id = ?1 WHERE id = ?2 AND conversation_id = ?3 AND message_id IS NULL AND call_type IN ('chat', 'proposal', 'embedding')",
            params![assistant_message_id, call_id, conversation_id],
        ).map_err(database_error)?;
        if linked != 1 {
            return Err(failure_value(409, "AI 用量與聊天回覆的關聯已變更。"));
        }
        record_usage(&transaction, call_id, &group)?;
    }
    transaction
        .execute(
            "UPDATE conversations SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1",
            [conversation_id],
        )
        .map_err(database_error)?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({
        "messageId": assistant_message_id,
        "usage": usage_record
    }))
}
