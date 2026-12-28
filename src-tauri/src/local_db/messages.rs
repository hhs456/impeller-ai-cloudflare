use super::*;

pub(super) fn select_answer_variant(
    connection: &Connection,
    conversation_id: &str,
    user_message_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let answer_id = input.get("answerId").or_else(|| input.get("replyId")).and_then(Value::as_str).unwrap_or("");
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    let valid: bool = transaction
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM messages a JOIN messages u
            ON u.id = a.reply_to_message_id AND u.role = 'user'
         WHERE a.id = ?1 AND a.conversation_id = ?2 AND a.role = 'assistant' AND a.is_control = 0
            AND u.id = ?3 AND u.conversation_id = ?2 AND u.is_control = 0)",
            params![answer_id, conversation_id, user_message_id],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    if !valid {
        return Err(failure_value(404, "回答版本不屬於指定訊息。"));
    }
    transaction.execute(
        "UPDATE messages SET selected_reply_id = ?1 WHERE id = ?2 AND conversation_id = ?3 AND role = 'user'",
        params![answer_id, user_message_id, conversation_id],
    ).map_err(database_error)?;
    record_message(&transaction, user_message_id, &new_id("group"))?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "selected": true, "answerId": answer_id }))
}

pub(super) fn edit_user_message(
    connection: &Connection,
    conversation_id: &str,
    message_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let content = input.get("content").and_then(Value::as_str).unwrap_or("");
    if content.trim().is_empty() || content.chars().count() > 20_000 {
        return Err(failure_value(
            400,
            "訊息內容不可空白且不得超過 20,000 字元。",
        ));
    }
    mutate_user_message(connection, conversation_id, message_id, Some(content))
}

pub(super) fn rollback_user_message(
    connection: &Connection,
    conversation_id: &str,
    message_id: &str,
) -> Result<Value, (u16, Value)> {
    mutate_user_message(connection, conversation_id, message_id, None)
}

pub(super) fn mutate_user_message(
    connection: &Connection,
    conversation_id: &str,
    message_id: &str,
    content: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    let timestamp = transaction.query_row(
        "SELECT created_at FROM messages WHERE id = ?1 AND conversation_id = ?2 AND role = 'user' AND is_control = 0",
        params![message_id, conversation_id], |row| row.get::<_, String>(0),
    ).optional().map_err(database_error)?.ok_or_else(|| failure_value(404, "找不到可編輯的使用者訊息。"))?;
    let group = new_id("group");
    record_message_deletions(&transaction, conversation_id, Some((message_id, &timestamp)), &group)?;
    // Capture the links before ON DELETE SET NULL loses the affected event IDs.
    let unlinked = transaction.prepare("SELECT id FROM ai_calls WHERE conversation_id=?1
        AND message_id IN (SELECT resource_id FROM sync_outbox WHERE group_id=?2 AND resource_type='message')")
        .map_err(database_error)?.query_map(params![conversation_id, group], |r| r.get::<_, String>(0))
        .map_err(database_error)?.collect::<Result<Vec<_>, _>>().map_err(database_error)?;
    transaction
        .execute(
            "DELETE FROM messages WHERE conversation_id = ?1 AND id != ?2 AND
            (reply_to_message_id = ?2 OR (created_at, id) > (?3, ?2))",
            params![conversation_id, message_id, timestamp],
        )
        .map_err(database_error)?;
    for id in unlinked {
        record_usage(&transaction, &id, &group)?;
    }
    if let Some(content) = content {
        transaction.execute(
            "UPDATE messages SET content = ?1, selected_reply_id = NULL WHERE id = ?2 AND conversation_id = ?3",
            params![content, message_id, conversation_id],
        ).map_err(database_error)?;
    } else {
        transaction.execute(
            "UPDATE messages SET selected_reply_id = NULL WHERE id = ?1 AND conversation_id = ?2",
            params![message_id, conversation_id],
        ).map_err(database_error)?;
    }
    record_message(&transaction, message_id, &group)?;
    transaction.execute(
        "UPDATE conversations SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1",
        [conversation_id],
    ).map_err(database_error)?;
    transaction.commit().map_err(database_error)?;
    Ok(
        json!({ "updated": true, "content": content, "messageId": message_id, "requiresRegeneration": content.is_some() }),
    )
}
