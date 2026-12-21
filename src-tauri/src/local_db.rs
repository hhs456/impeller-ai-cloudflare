use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use uuid::Uuid;

#[path = "native_semantic.rs"]
pub(crate) mod semantic;

// Consumed by the manual sync engine in the next checkpoint.
#[allow(dead_code)]
#[path = "sync_bundle.rs"]
pub(crate) mod sync_bundle;

#[derive(Serialize)]
pub struct ApiReply {
    pub status: u16,
    pub body: Value,
}

pub struct LocalStore {
    connection: std::sync::Mutex<Connection>,
    semantic_index: tokio::sync::Mutex<()>,
}

#[derive(Clone, Deserialize, Default, Serialize)]
pub struct ChatUsage {
    pub call_id: String,
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub cached_tokens: Option<i64>,
    pub cost_usd: Option<f64>,
    pub input_price_per_million: Option<f64>,
    pub output_price_per_million: Option<f64>,
    pub usage_status: Option<UsageStatus>,
    #[serde(default)]
    pub estimated_cost: bool,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UsageStatus {
    Actual,
    Estimated,
    Unavailable,
}

impl ChatUsage {
    fn sources(&self) -> (&'static str, &'static str) {
        let tokens = match self.usage_status {
            Some(UsageStatus::Estimated) => "estimated",
            Some(UsageStatus::Unavailable) => "unavailable",
            Some(UsageStatus::Actual) => "actual",
            None if self.input_tokens.is_some() || self.output_tokens.is_some() => "actual",
            None => "unavailable",
        };
        let cost = if self.estimated_cost {
            "estimated"
        } else if self.cost_usd.is_some() {
            "actual"
        } else {
            "unavailable"
        };
        (tokens, cost)
    }
}

#[derive(Clone)]
pub struct SemanticNote {
    pub id: String,
    pub workspace_id: String,
    pub path: String,
    pub title: String,
    pub body: String,
    pub version: i64,
    pub revision_id: String,
}

impl LocalStore {
    pub fn open(path: &Path) -> Result<Self, rusqlite::Error> {
        let connection = Connection::open(path)?;
        configure(&connection)?;
        migrate(&connection)?;
        Ok(Self {
            connection: std::sync::Mutex::new(connection),
            semantic_index: tokio::sync::Mutex::new(()),
        })
    }

    pub fn request(&self, path: &str, method: &str, body: Option<&str>) -> ApiReply {
        self.request_with_web(path, method, body, false)
    }

    pub fn request_with_web(
        &self,
        path: &str,
        method: &str,
        body: Option<&str>,
        web_available: bool,
    ) -> ApiReply {
        let connection = match self.connection.lock() {
            Ok(connection) => connection,
            Err(_) => return failure(500, "本機資料庫目前無法使用。"),
        };
        match route(&connection, path, method, body, web_available) {
            Ok(body) => ApiReply { status: 200, body },
            Err((status, body)) => ApiReply { status, body },
        }
    }

    pub(crate) fn agent_transfer(&self, args: &Value, approved_plan: Option<&Value>) -> ApiReply {
        let connection = match self.connection.lock() {
            Ok(connection) => connection,
            Err(_) => return failure(500, "本機資料庫目前無法使用。"),
        };
        let source_id = args["sourceWorkspaceId"].as_str().unwrap_or_default();
        let result = match approved_plan {
            Some(plan) => execute_agent_transfer(&connection, source_id, args, plan),
            None => agent_transfer_plan(&connection, source_id, args)
                .map(|plan| json!({ "plan": plan })),
        };
        match result {
            Ok(body) => ApiReply { status: 200, body },
            Err((status, body)) => ApiReply { status, body },
        }
    }

    #[cfg(test)]
    pub fn prepare_chat(
        &self,
        conversation_id: &str,
        request_id: &str,
        content: &str,
        reply_to_message_id: Option<&str>,
    ) -> ApiReply {
        self.prepare_chat_with_web(conversation_id, request_id, content, reply_to_message_id, false)
    }

    pub fn permits_web_query(&self, conversation: &str, message: &str, content: &str, model: &str) -> bool {
        self.connection.lock().ok().and_then(|db| {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM conversations c JOIN messages m ON m.conversation_id = c.id
                 WHERE c.id = ?1 AND c.web_enabled = 1 AND c.model = ?2 AND m.id = ?3
                 AND m.role = 'user' AND m.is_control = 0 AND m.content = ?4)",
                params![conversation, model, message, content],
                |row| row.get::<_, bool>(0),
            ).ok()
        }).unwrap_or(false)
    }

    pub fn prepare_chat_with_web(
        &self,
        conversation_id: &str,
        request_id: &str,
        content: &str,
        reply_to_message_id: Option<&str>,
        web_available: bool,
    ) -> ApiReply {
        let mut connection = match self.connection.lock() {
            Ok(connection) => connection,
            Err(_) => return failure(500, "本機資料庫目前無法使用。"),
        };
        match prepare_chat(
            &mut connection,
            conversation_id,
            request_id,
            content,
            reply_to_message_id,
            web_available,
        ) {
            Ok(body) => ApiReply { status: 200, body },
            Err((status, body)) => ApiReply { status, body },
        }
    }

    pub fn complete_chat(
        &self,
        conversation_id: &str,
        target_message_id: &str,
        assistant_message_id: &str,
        content: &str,
        model: &str,
        usage: Option<&ChatUsage>,
        usage_ids: &[String],
        metadata: &Value,
    ) -> ApiReply {
        let mut connection = match self.connection.lock() {
            Ok(connection) => connection,
            Err(_) => return failure(500, "本機資料庫目前無法使用。"),
        };
        match complete_chat(
            &mut connection,
            conversation_id,
            target_message_id,
            assistant_message_id,
            content,
            model,
            usage,
            usage_ids,
            metadata,
        ) {
            Ok(body) => ApiReply { status: 200, body },
            Err((status, body)) => ApiReply { status, body },
        }
    }

    pub fn record_chat_usage(
        &self,
        conversation_id: &str,
        model: &str,
        call_type: &str,
        usage: &ChatUsage,
    ) -> Result<Value, String> {
        self.record_openrouter_usage(Some(conversation_id), model, call_type, usage)
    }

    fn record_openrouter_usage(
        &self,
        conversation_id: Option<&str>,
        model: &str,
        call_type: &str,
        usage: &ChatUsage,
    ) -> Result<Value, String> {
        if usage.call_id.is_empty()
            || usage.call_id.len() > 100
            || model.is_empty()
            || model.len() > 200
        {
            return Err("AI 用量資料格式無效。".to_string());
        }
        if !matches!(call_type, "chat" | "proposal" | "embedding") {
            return Err("AI 用量類型無效。".to_string());
        }
        let connection = self
            .connection
            .lock()
            .map_err(|_| "本機資料庫目前無法使用。".to_string())?;
        let (usage_status, cost_source) = usage.sources();
        let tx = connection.unchecked_transaction().map_err(|_| "無法開始用量交易。")?;
        let inserted = tx
            .execute(
                "INSERT INTO ai_calls(id, conversation_id, message_id, call_type, provider, model,
                input_tokens, output_tokens, cached_tokens, cost_usd, usage_status, cost_source,
                input_price_per_million, output_price_per_million)
                 VALUES(?1, ?2, NULL, ?3, 'openrouter', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(id) DO NOTHING",
                params![
                    usage.call_id,
                    conversation_id,
                    call_type,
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
            .map_err(|_| "無法保存 AI 用量。".to_string())?;
        if inserted == 1 {
            record_usage(&tx, &usage.call_id, &new_id("group")).map_err(|_| "無法記錄用量異動。")?;
        }
        // Replays return the settled snapshot, including any later message link.
        let snapshot: String = tx.query_row(
            "SELECT s.payload FROM sync_usage s JOIN ai_calls a USING(id)
             WHERE id=?1 AND a.conversation_id IS ?2 AND a.call_type=?3 AND a.model=?4",
            params![usage.call_id, conversation_id, call_type, model], |row| row.get(0),
        ).map_err(|_| "無法讀取 AI 用量。")?;
        let mut value: Value = serde_json::from_str(&snapshot).map_err(|_| "用量格式無效。")?;
        value.as_object_mut().unwrap().remove("conversation_id");
        tx.commit().map_err(|_| "無法提交用量交易。")?;
        Ok(value)
    }

    pub fn load_agent_run(
        &self,
        conversation_id: &str,
        request_id: &str,
    ) -> Result<Option<Value>, String> {
        let connection = self
            .connection
            .lock()
            .map_err(|_| "本機資料庫目前無法使用。".to_string())?;
        connection
            .query_row(
                "SELECT continuation_json FROM native_agent_runs
                 WHERE conversation_id = ?1 AND request_id = ?2 AND state = 'waiting'",
                params![conversation_id, request_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|_| "無法載入暫停中的原生 Agent 請求。".to_string())?
            .map(|value| {
                serde_json::from_str(&value)
                    .map_err(|_| "暫停中的 Agent 狀態格式無效。".to_string())
            })
            .transpose()
    }

    pub fn cancel_agent_runs(
        &self,
        conversation_id: &str,
        keep_request_id: &str,
    ) -> Result<(), String> {
        let connection = self
            .connection
            .lock()
            .map_err(|_| "本機資料庫目前無法使用。".to_string())?;
        connection.execute(
            "UPDATE native_agent_runs SET state = 'cancelled', continuation_json = '{}',
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE conversation_id = ?1 AND request_id != ?2 AND state IN ('processing', 'waiting')",
            params![conversation_id, keep_request_id],
        ).map_err(|_| "無法撤銷舊的 Agent 請求。".to_string())?;
        connection
            .execute(
                "UPDATE native_agent_approvals SET status = 'expired'
             WHERE conversation_id = ?1 AND request_id != ?2 AND status IN ('pending', 'approved')",
                params![conversation_id, keep_request_id],
            )
            .map_err(|_| "無法撤銷舊的 Agent 核准。".to_string())?;
        Ok(())
    }

    pub fn pause_agent_run(
        &self,
        conversation_id: &str,
        request_id: &str,
        message_id: &str,
        tool_count: i64,
        continuation: &Value,
        approval_type: &str,
        tool_call_id: &str,
        tool_name: &str,
        capability: Option<&str>,
        arguments_hash: &str,
        payload: &Value,
        expires_at: i64,
    ) -> Result<Value, String> {
        if !matches!(approval_type, "capability" | "action")
            || !matches!(capability, None | Some("notes") | Some("web"))
            || tool_call_id.is_empty()
            || tool_call_id.len() > 100
            || tool_name.is_empty()
            || tool_name.len() > 100
            || arguments_hash.len() != 64
            || !(0..=10).contains(&tool_count)
        {
            return Err("核准狀態欄位無效。".to_string());
        }
        let token = new_id("approval");
        let mut connection = self
            .connection
            .lock()
            .map_err(|_| "本機資料庫目前無法使用。".to_string())?;
        let transaction = connection
            .transaction()
            .map_err(|_| "無法保存 Agent 核准狀態。".to_string())?;
        transaction
            .execute(
                "INSERT INTO native_agent_runs(conversation_id, request_id, message_id, state,
                    tool_count, continuation_json, updated_at)
                 VALUES(?1, ?2, ?3, 'waiting', ?4, ?5, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                 ON CONFLICT(conversation_id, request_id) DO UPDATE SET message_id = excluded.message_id,
                    state = 'waiting', tool_count = excluded.tool_count,
                    continuation_json = excluded.continuation_json,
                    updated_at = excluded.updated_at",
                params![
                    conversation_id,
                    request_id,
                    message_id,
                    tool_count,
                    continuation.to_string()
                ],
            )
            .map_err(|_| "無法保存 Agent 暫停狀態。".to_string())?;
        transaction
            .execute(
                "INSERT INTO native_agent_approvals(token, conversation_id, message_id, request_id,
                    tool_call_id, approval_type, capability, tool_name, arguments_hash, payload_json, expires_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    token,
                    conversation_id,
                    message_id,
                    request_id,
                    tool_call_id,
                    approval_type,
                    capability,
                    tool_name,
                    arguments_hash,
                    payload.to_string(),
                    expires_at
                ],
            )
            .map_err(|_| "無法建立一次性 Agent 核准。".to_string())?;
        transaction
            .commit()
            .map_err(|_| "無法提交 Agent 核准狀態。".to_string())?;
        Ok(json!({ "token": token, "expiresAt": expires_at }))
    }

    pub fn decide_agent_approval(
        &self,
        token: &str,
        conversation_id: &str,
        request_id: &str,
        message_id: &str,
        decision: &str,
        now: i64,
    ) -> Result<Option<Value>, String> {
        if !matches!(decision, "approved" | "denied") || token.len() > 120 {
            return Ok(None);
        }
        let mut connection = self
            .connection
            .lock()
            .map_err(|_| "本機資料庫目前無法使用。".to_string())?;
        let transaction = connection
            .transaction()
            .map_err(|_| "無法驗證 Agent 核准。".to_string())?;
        let approval = transaction
            .query_row(
                "SELECT a.approval_type, a.tool_call_id, a.tool_name, a.capability,
                    a.arguments_hash, a.payload_json
                 FROM native_agent_approvals a JOIN native_agent_runs r
                   ON r.conversation_id = a.conversation_id AND r.request_id = a.request_id
                 WHERE a.token = ?1 AND a.conversation_id = ?2 AND a.request_id = ?3
                    AND a.message_id = ?4 AND a.status = 'pending' AND a.expires_at > ?5
                    AND r.message_id = a.message_id AND r.state = 'waiting'",
                params![token, conversation_id, request_id, message_id, now],
                |row| {
                    Ok(json!({
                        "approvalType": row.get::<_, String>(0)?,
                        "toolCallId": row.get::<_, String>(1)?,
                        "toolName": row.get::<_, String>(2)?,
                        "capability": row.get::<_, Option<String>>(3)?,
                        "argumentsHash": row.get::<_, String>(4)?,
                        "payload": serde_json::from_str::<Value>(&row.get::<_, String>(5)?).unwrap_or(Value::Null)
                    }))
                },
            )
            .optional()
            .map_err(|_| "無法驗證 Agent 核准。".to_string())?;
        let Some(approval) = approval else {
            transaction
                .rollback()
                .map_err(|_| "無法回復失效核准。".to_string())?;
            return Ok(None);
        };
        let changed = transaction
            .execute(
                "UPDATE native_agent_approvals SET status = ?1
                 WHERE token = ?2 AND status = 'pending' AND expires_at > ?3",
                params![decision, token, now],
            )
            .map_err(|_| "無法更新 Agent 核准狀態。".to_string())?;
        if changed != 1 {
            transaction
                .rollback()
                .map_err(|_| "無法回復競爭核准。".to_string())?;
            return Ok(None);
        }
        transaction
            .commit()
            .map_err(|_| "無法提交 Agent 核准決定。".to_string())?;
        Ok(Some(approval))
    }

    pub fn consume_agent_approval(
        &self,
        token: &str,
        decision: &str,
        now: i64,
    ) -> Result<bool, String> {
        if !matches!(decision, "approved" | "denied") {
            return Ok(false);
        }
        let connection = self
            .connection
            .lock()
            .map_err(|_| "本機資料庫目前無法使用。".to_string())?;
        let changed = connection
            .execute(
                "UPDATE native_agent_approvals SET status = 'consumed'
                 WHERE token = ?1 AND status = ?2 AND expires_at > ?3",
                params![token, decision, now],
            )
            .map_err(|_| "無法消耗一次性 Agent 核准。".to_string())?;
        Ok(changed == 1)
    }

    pub fn complete_agent_run(
        &self,
        conversation_id: &str,
        request_id: &str,
    ) -> Result<(), String> {
        let connection = self
            .connection
            .lock()
            .map_err(|_| "本機資料庫目前無法使用。".to_string())?;
        connection
            .execute(
                "UPDATE native_agent_runs SET state = 'complete', continuation_json = '{}',
                    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE conversation_id = ?1 AND request_id = ?2",
                params![conversation_id, request_id],
            )
            .map_err(|_| "無法完成 Agent 狀態。".to_string())?;
        Ok(())
    }
}

fn prepare_chat(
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
            "此對話已開啟網路搜尋，請先設定 Tavily Key。",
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

fn complete_chat(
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

fn configure(connection: &Connection) -> Result<(), rusqlite::Error> {
    connection.pragma_update(None, "foreign_keys", "ON")?;
    connection.pragma_update(None, "journal_mode", "WAL")?;
    connection.pragma_update(None, "busy_timeout", 5000)?;
    Ok(())
}

fn migrate(connection: &Connection) -> Result<(), rusqlite::Error> {
    let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > 11 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    if version == 11 {
        return Ok(());
    }
    if version == 10 {
        let tx = connection.unchecked_transaction()?;
        tx.execute_batch(include_str!("sync_history.sql"))?;
        // Never silently skip a settlement with a dangling or cross-conversation link.
        if tx.query_row("SELECT count(*) != (SELECT count(*) FROM sync_usage) FROM ai_calls",
            [], |row| row.get::<_, bool>(0))? {
            return Err(rusqlite::Error::InvalidQuery);
        }
        // Preserve each historical body and revision. Finish each read before updating its row.
        {
            let mut next = tx.prepare("SELECT rowid,resource_id,payload_json FROM sync_outbox
                WHERE rowid>?1 AND resource_type='message'
                AND json_extract(payload_json,'$.deleted') IS NULL ORDER BY rowid LIMIT 1")?;
            let mut last = 0_i64;
            while let Some((seq, id, raw)) = next.query_row([last], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
            }).optional()? {
                let payload = portable_message(&tx, &id, raw)?;
                tx.execute("UPDATE sync_outbox SET payload_json=?1 WHERE rowid=?2", params![payload, seq])?;
                last = seq;
            }
        }
        return tx.commit();
    }
    if version == 9 {
        let tx = connection.unchecked_transaction()?;
        tx.execute_batch(
            "ALTER TABLE messages ADD COLUMN revision_id TEXT;
             ALTER TABLE sync_outbox ADD COLUMN group_id TEXT;
             CREATE VIEW sync_message_values AS
             SELECT id, conversation_id, revision_id,
                 json_object('id',id,'conversation_id',conversation_id,'role',role,
                     'content',content,'created_at',created_at,'sources',json(sources),
                     'reply_to_message_id',reply_to_message_id,'selected_reply_id',selected_reply_id) AS payload
             FROM messages WHERE is_control=0;
             UPDATE messages SET revision_id='rev_' || lower(hex(randomblob(16))) WHERE is_control=0;
             INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json,group_id)
             SELECT 'op_' || lower(hex(randomblob(16))), 'message', id, conversation_id,
                    revision_id, payload, 'initial_messages_' || conversation_id FROM sync_message_values;
             PRAGMA user_version = 10;",
        )?;
        tx.commit()?;
        return migrate(connection);
    }
    if version == 8 {
        let tx = connection.unchecked_transaction()?;
        // Before sync, the append-only outbox contains all explicit tag edits in rowid order.
        tx.execute_batch(
            "ALTER TABLE tag_pages ADD COLUMN revision_id TEXT;
             CREATE TEMP TABLE tag_history AS
             SELECT rowid AS seq, scope_id, resource_id, new_revision_id,
                    lag(new_revision_id) OVER (PARTITION BY scope_id, resource_id ORDER BY rowid) AS base
             FROM sync_outbox WHERE resource_type = 'tag';
             CREATE INDEX tag_history_latest ON tag_history(scope_id, resource_id, seq);
             UPDATE sync_outbox SET base_revision_id = h.base,
                 payload_json = json_remove(payload_json, '$.use_count',
                     CASE WHEN json_extract(payload_json, '$.status') = 'deleted' THEN '$.name' ELSE '$.use_count' END)
             FROM tag_history h WHERE sync_outbox.rowid = h.seq;
             UPDATE tag_pages SET revision_id = (
                 SELECT new_revision_id FROM tag_history WHERE scope_id = tag_pages.workspace_id
                 AND resource_id = tag_pages.id ORDER BY seq DESC LIMIT 1);

             -- Indexing could create persistent tag identities without any outbox entry.
             UPDATE tag_pages SET revision_id = 'rev_' || lower(hex(randomblob(16)))
               WHERE revision_id IS NULL AND status = 'active';
             INSERT INTO sync_outbox(op_id, resource_type, resource_id, scope_id, new_revision_id, payload_json)
             SELECT 'op_' || lower(hex(randomblob(16))), 'tag', p.id, p.workspace_id, p.revision_id,
                 json_object('id', p.id, 'name', p.name, 'description_md', p.description_md,
                     'version', p.version, 'aliases', json_array())
             FROM tag_pages p WHERE p.status = 'active' AND NOT EXISTS (
                 SELECT 1 FROM tag_history o WHERE o.scope_id = p.workspace_id AND o.resource_id = p.id);
             DROP TABLE temp.tag_history;
             PRAGMA user_version = 9;",
        )?;
        tx.commit()?;
        return migrate(connection);
    }
    if version == 7 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "ALTER TABLE ai_calls RENAME TO ai_calls_v7;
            DROP INDEX ai_calls_conversation;
            CREATE TABLE ai_calls (
                id TEXT PRIMARY KEY,
                conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
                message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
                call_type TEXT NOT NULL CHECK(call_type IN ('chat', 'proposal', 'embedding')),
                provider TEXT NOT NULL,
                model TEXT NOT NULL,
                input_tokens INTEGER,
                output_tokens INTEGER,
                cached_tokens INTEGER,
                cost_usd REAL,
                input_price_per_million REAL,
                output_price_per_million REAL,
                usage_status TEXT NOT NULL CHECK(usage_status IN ('actual', 'estimated', 'unavailable')),
                cost_source TEXT NOT NULL DEFAULT 'unavailable' CHECK(cost_source IN ('actual', 'estimated', 'unavailable')),
                created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            );
            INSERT INTO ai_calls SELECT * FROM ai_calls_v7;
            DROP TABLE ai_calls_v7;
            CREATE INDEX ai_calls_conversation ON ai_calls(conversation_id, created_at, id);
            CREATE TABLE semantic_preferences (
                id INTEGER PRIMARY KEY CHECK(id = 1),
                enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
                provider TEXT NOT NULL DEFAULT 'openrouter' CHECK(provider = 'openrouter'),
                model_id TEXT NOT NULL DEFAULT 'openai/text-embedding-3-small',
                dimensions INTEGER NOT NULL DEFAULT 1536 CHECK(dimensions BETWEEN 1 AND 4096),
                chunker_version INTEGER NOT NULL DEFAULT 1,
                updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            );
            INSERT INTO semantic_preferences(id) VALUES(1);
            CREATE TABLE note_embedding_chunks (
                id TEXT PRIMARY KEY,
                workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
                note_version INTEGER NOT NULL,
                revision_id TEXT NOT NULL,
                provider TEXT NOT NULL,
                model_id TEXT NOT NULL,
                dimensions INTEGER NOT NULL CHECK(dimensions BETWEEN 1 AND 4096),
                chunker_version INTEGER NOT NULL,
                chunk_index INTEGER NOT NULL CHECK(chunk_index >= 0),
                chunk_text TEXT NOT NULL,
                vector BLOB NOT NULL,
                created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
                UNIQUE(note_id, revision_id, provider, model_id, chunk_index)
            );
            CREATE INDEX note_embedding_workspace_model ON note_embedding_chunks(workspace_id, model_id, dimensions);
            PRAGMA user_version = 8;",
        )?;
        transaction.commit()?;
        return migrate(connection);
    }
    if version == 6 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE native_agent_runs (
                conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                request_id TEXT NOT NULL,
                message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                state TEXT NOT NULL DEFAULT 'processing' CHECK(state IN ('processing', 'waiting', 'complete', 'cancelled')),
                tool_count INTEGER NOT NULL DEFAULT 0 CHECK(tool_count >= 0 AND tool_count <= 10),
                continuation_json TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
                PRIMARY KEY(conversation_id, request_id)
            );
            CREATE INDEX native_agent_runs_updated ON native_agent_runs(updated_at);
            CREATE TABLE native_agent_approvals (
                token TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                request_id TEXT NOT NULL,
                tool_call_id TEXT NOT NULL CHECK(length(tool_call_id) <= 100),
                approval_type TEXT NOT NULL CHECK(approval_type IN ('capability', 'action')),
                capability TEXT CHECK(capability IN ('notes', 'web')),
                tool_name TEXT NOT NULL CHECK(length(tool_name) <= 100),
                arguments_hash TEXT NOT NULL CHECK(length(arguments_hash) = 64),
                payload_json TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'denied', 'consumed', 'expired')),
                expires_at INTEGER NOT NULL,
                created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
                UNIQUE(conversation_id, request_id, tool_call_id, approval_type)
            );
            CREATE INDEX native_agent_approvals_expiry ON native_agent_approvals(expires_at);
            PRAGMA user_version = 7;",
        )?;
        transaction.commit()?;
        return migrate(connection);
    }
    if version == 5 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE ai_preferences (
                id INTEGER PRIMARY KEY CHECK(id = 1),
                default_model TEXT NOT NULL DEFAULT 'openai/gpt-4o-mini',
                notes_enabled INTEGER NOT NULL DEFAULT 0 CHECK(notes_enabled IN (0, 1)),
                web_enabled INTEGER NOT NULL DEFAULT 0 CHECK(web_enabled IN (0, 1)),
                temperature REAL NOT NULL DEFAULT 0.4 CHECK(temperature >= 0 AND temperature <= 2),
                max_tokens INTEGER NOT NULL DEFAULT 2048 CHECK(max_tokens >= 1 AND max_tokens <= 8192),
                max_tool_calls INTEGER NOT NULL DEFAULT 7 CHECK(max_tool_calls >= 1 AND max_tool_calls <= 10),
                system_instructions TEXT NOT NULL DEFAULT '' CHECK(length(system_instructions) <= 4000),
                updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            );
            PRAGMA user_version = 6;",
        )?;
        transaction.commit()?;
        return migrate(connection);
    }
    if version == 4 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE messages (
                id TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
                content TEXT NOT NULL,
                sources TEXT NOT NULL DEFAULT '[]',
                proposal_json TEXT,
                context_json TEXT,
                tool_events_json TEXT,
                timeline_json TEXT,
                reasoning TEXT,
                reply_to_message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
                selected_reply_id TEXT,
                is_control INTEGER NOT NULL DEFAULT 0 CHECK(is_control IN (0, 1)),
                created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            );
            CREATE INDEX messages_user_cursor ON messages(conversation_id, created_at, id)
                WHERE role = 'user' AND is_control = 0;
            CREATE INDEX messages_reply_parent ON messages(conversation_id, reply_to_message_id, created_at, id)
                WHERE role = 'assistant' AND is_control = 0;
            CREATE TABLE ai_calls (
                id TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
                call_type TEXT NOT NULL CHECK(call_type IN ('chat', 'proposal')),
                provider TEXT NOT NULL,
                model TEXT NOT NULL,
                input_tokens INTEGER,
                output_tokens INTEGER,
                cached_tokens INTEGER,
                cost_usd REAL,
                input_price_per_million REAL,
                output_price_per_million REAL,
                usage_status TEXT NOT NULL CHECK(usage_status IN ('actual', 'estimated', 'unavailable')),
                cost_source TEXT NOT NULL DEFAULT 'unavailable' CHECK(cost_source IN ('actual', 'estimated', 'unavailable')),
                created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            );
            CREATE INDEX ai_calls_conversation ON ai_calls(conversation_id, created_at, id);
            PRAGMA user_version = 5;",
        )?;
        transaction.commit()?;
        return migrate(connection);
    }
    if version == 3 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE tag_page_tag_index (
                workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                source_tag_id TEXT NOT NULL REFERENCES tag_pages(id) ON DELETE CASCADE,
                indexed_version INTEGER NOT NULL,
                PRIMARY KEY(workspace_id, source_tag_id)
            );
            CREATE TABLE tag_page_tag_tokens (
                workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                source_tag_id TEXT NOT NULL REFERENCES tag_pages(id) ON DELETE CASCADE,
                target_tag_id TEXT NOT NULL REFERENCES tag_pages(id) ON DELETE CASCADE,
                key TEXT NOT NULL,
                label TEXT NOT NULL,
                occurrences INTEGER NOT NULL CHECK(occurrences > 0),
                PRIMARY KEY(workspace_id, source_tag_id, target_tag_id, key)
            );
            CREATE INDEX tag_page_tag_tokens_target ON tag_page_tag_tokens(workspace_id, target_tag_id, source_tag_id);
            PRAGMA user_version = 4;",
        )?;
        transaction.commit()?;
        return migrate(connection);
    }
    if version == 2 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE note_tag_names (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
            key TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY(workspace_id, note_id, key)
        ); CREATE INDEX note_tag_names_key ON note_tag_names(workspace_id, key, note_id);
        PRAGMA user_version = 3;",
        )?;
        transaction.commit()?;
        return migrate(connection);
    }

    if version == 0 {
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
        transaction.commit()?;
    }

    let transaction = connection.unchecked_transaction()?;
    transaction.execute_batch(
        "CREATE TABLE tag_pages (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            description_md TEXT NOT NULL DEFAULT '',
            version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'merged', 'deleted')),
            merged_into TEXT,
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE TABLE tag_names (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            key TEXT NOT NULL,
            tag_id TEXT NOT NULL REFERENCES tag_pages(id) ON DELETE CASCADE,
            label TEXT NOT NULL,
            is_primary INTEGER NOT NULL CHECK(is_primary IN (0, 1)),
            PRIMARY KEY(workspace_id, key),
            UNIQUE(workspace_id, tag_id, key)
        );
        CREATE TABLE note_tag_index (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
            indexed_version INTEGER NOT NULL,
            PRIMARY KEY(workspace_id, note_id)
        );
        CREATE TABLE note_tag_names (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
            key TEXT NOT NULL,
            label TEXT NOT NULL,
            PRIMARY KEY(workspace_id, note_id, key)
        );
        CREATE INDEX note_tag_names_key ON note_tag_names(workspace_id, key, note_id);
        CREATE TABLE note_tag_tokens (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
            key TEXT NOT NULL,
            label TEXT NOT NULL,
            occurrences INTEGER NOT NULL CHECK(occurrences > 0),
            PRIMARY KEY(workspace_id, note_id, key)
        );
        CREATE INDEX note_tag_tokens_key ON note_tag_tokens(workspace_id, key, note_id);
        PRAGMA user_version = 3;",
    )?;
    transaction.commit()?;
    migrate(connection)
}

fn route(
    connection: &Connection,
    path: &str,
    method: &str,
    body: Option<&str>,
    web_available: bool,
) -> Result<Value, (u16, Value)> {
    let path_only = path.split('?').next().unwrap_or(path).trim_end_matches('/');
    let segments = path_only
        .trim_start_matches('/')
        .split('/')
        .collect::<Vec<_>>();

    if method == "GET" && path_only == "/api/bootstrap" {
        return bootstrap(connection);
    }
    if path_only == "/api/settings" {
        return match method {
            "GET" => settings_payload(connection),
            "PATCH" => update_settings(connection, body, web_available),
            _ => Err(unsupported()),
        };
    }
    if path_only == "/api/settings/credentials" && method == "GET" {
        let settings = settings_payload(connection)?;
        return Ok(
            json!({ "credentials": settings["credentials"], "encryptionConfigured": false }),
        );
    }
    if (path_only.starts_with("/api/settings/credentials/") && matches!(method, "POST" | "DELETE"))
        || (path_only.ends_with("/test") && path_only.starts_with("/api/settings/credentials/"))
    {
        return Err(failure_value(
            503,
            "原生安全憑證儲存尚未設定，未接受或保存此 API Key。",
        ));
    }
    if method == "GET" && path_only == "/api/settings/models" {
        return Err(failure_value(
            503,
            "尚未設定原生 OpenRouter 憑證，無法載入模型目錄。",
        ));
    }
    if method == "POST" && path_only == "/api/workspaces" {
        return create_workspace(connection, body);
    }
    if method == "POST" && path_only == "/api/notes" {
        return create_note(connection, body);
    }
    if method == "POST" && path_only == "/api/conversations" {
        return create_conversation(connection, body, web_available);
    }
    if segments.len() == 3 && segments[0] == "api" && segments[1] == "workspaces" {
        match method {
            "GET" => return get_workspace(connection, segments[2]),
            "DELETE" => return delete_workspace(connection, segments[2]),
            "PATCH" => return update_workspace(connection, segments[2], body),
            _ => {}
        }
    }
    if segments.len() == 3 && segments[0] == "api" && segments[1] == "conversations" {
        match method {
            "GET" => return get_conversation(connection, segments[2], path),
            "PATCH" => return update_conversation(connection, segments[2], body, web_available),
            "DELETE" => return delete_conversation(connection, segments[2]),
            _ => {}
        }
    }
    if segments.len() == 6
        && segments[0] == "api"
        && segments[1] == "conversations"
        && segments[3] == "messages"
    {
        match (method, segments[5]) {
            ("POST", "select") => {
                return select_answer_variant(connection, segments[2], segments[4], body);
            }
            ("POST", "edit") => {
                return edit_user_message(connection, segments[2], segments[4], body);
            }
            ("POST", "rollback") => {
                return rollback_user_message(connection, segments[2], segments[4]);
            }
            _ => {}
        }
    }
    if segments.len() == 4
        && segments[0] == "api"
        && segments[1] == "conversations"
        && segments[3] == "export"
        && method == "GET"
    {
        return export_conversation(connection, segments[2], path);
    }
    if segments.len() == 4
        && segments[0] == "api"
        && segments[1] == "workspaces"
        && segments[3] == "chats.json"
        && method == "GET"
    {
        return export_workspace_chats(connection, segments[2]);
    }
    if segments.len() == 4 && segments[0] == "api" && segments[1] == "workspaces" {
        let workspace_id = segments[2];
        if method == "GET" && segments[3] == "notes" {
            return list_notes(connection, workspace_id);
        }
        if method == "GET" && segments[3] == "wiki-snapshot" {
            return wiki_snapshot(connection, workspace_id);
        }
        if method == "GET" && segments[3] == "tag-pages-snapshot" {
            return tag_pages_snapshot(connection, workspace_id);
        }
        if method == "GET" && segments[3] == "search" {
            return search_notes(connection, workspace_id, path);
        }
        if method == "GET" && segments[3] == "tags" {
            return list_workspace_tags(connection, workspace_id, path);
        }
        if segments[3] == "tags" && method == "POST" {
            return create_workspace_tag(connection, workspace_id, body);
        }
        if segments[3] == "tag-index" && method == "POST" {
            return update_tag_index(connection, workspace_id, body);
        }
        if segments[3] == "tag-index-status" && method == "GET" {
            workspace_exists(connection, workspace_id)?;
            return tag_index_state(connection, workspace_id);
        }
        if segments[3] == "tag-rewrite" && method == "POST" {
            return commit_tag_rewrite(connection, workspace_id, body);
        }
        if method == "GET" && segments[3] == "tag-targets" {
            return list_hashtag_targets(connection, workspace_id, path);
        }
    }
    if segments.len() == 5
        && segments[0] == "api"
        && segments[1] == "workspaces"
        && segments[3] == "tag-targets"
        && segments[4] == "resolve"
        && method == "GET"
    {
        return resolve_hashtag_target(connection, segments[2], path);
    }
    if segments.len() == 7
        && segments[0] == "api"
        && segments[1] == "workspaces"
        && segments[3] == "tag-targets"
        && segments[4] == "note"
        && segments[6] == "notes"
        && method == "GET"
    {
        return list_hashtag_sources(connection, segments[2], segments[5], path, false);
    }
    if segments.len() == 7
        && segments[0] == "api"
        && segments[1] == "workspaces"
        && segments[3] == "tag-targets"
        && segments[4] == "tag"
        && segments[6] == "notes"
        && method == "GET"
    {
        return list_hashtag_sources(connection, segments[2], segments[5], path, true);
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
        let notes = semantic::note_index_status(connection, segments[2], &ids)
            .map_err(database_error)?;
        return Ok(json!({ "notes": notes }));
    }
    if let ("DELETE", ["api", "notes", id]) = (method, segments.as_slice()) {
        return delete_note(connection, id);
    }
    if segments.len() == 3 && segments[0] == "api" && segments[1] == "notes" && method == "PUT" {
        return update_note(connection, segments[2], body);
    }
    if segments.len() == 5
        && segments[0] == "api"
        && segments[1] == "workspaces"
        && segments[3] == "tags"
    {
        return match method {
            "GET" => get_workspace_tag(connection, segments[2], segments[4]),
            "PATCH" => update_workspace_tag(connection, segments[2], segments[4], body),
            _ => Err(unsupported()),
        };
    }
    if segments.len() == 6
        && segments[0] == "api"
        && segments[1] == "workspaces"
        && segments[3] == "tags"
        && method == "POST"
    {
        return match segments[5] {
            "aliases" => add_workspace_tag_alias(connection, segments[2], segments[4], body),
            "alias-remove-preview" => {
                preview_tag_alias_removal(connection, segments[2], segments[4], body)
            }
            "alias-remove" => remove_tag_alias(connection, segments[2], segments[4], body),
            "rename-preview" => {
                preview_workspace_tag_rename(connection, segments[2], segments[4], body)
            }
            "rename" => rename_workspace_tag(connection, segments[2], segments[4], body),
            "merge-preview" => preview_tag_merge(connection, segments[2], segments[4], body),
            "merge" => merge_tags(connection, segments[2], segments[4], body),
            "delete-preview" => preview_tag_delete(connection, segments[2], segments[4]),
            "delete" => delete_tag(connection, segments[2], segments[4], body),
            _ => Err(unsupported()),
        };
    }
    if segments.len() == 6
        && segments[0] == "api"
        && segments[1] == "workspaces"
        && segments[3] == "tags"
        && segments[5] == "notes"
        && method == "GET"
    {
        return list_workspace_tag_notes(connection, segments[2], segments[4], path);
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
    if segments.len() == 4
        && segments[0] == "api"
        && segments[1] == "notes"
        && segments[3] == "rename"
        && method == "POST"
    {
        return rename_agent_note(connection, segments[2], body);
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
        "settings": settings_payload(connection)?
    }))
}

fn preferences_value(connection: &Connection) -> Result<Value, (u16, Value)> {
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

fn read_preferences(connection: &Connection) -> Result<Value, (u16, Value)> {
    preferences_value(connection)
}

fn settings_payload(connection: &Connection) -> Result<Value, (u16, Value)> {
    Ok(json!({
        "preferences": preferences_value(connection)?,
        "credentials": {
            "openrouter": { "configured": false, "valid": false, "masked": "" },
            "tavily": { "configured": false, "valid": false, "masked": "" }
        },
        "encryptionConfigured": false
    }))
}

fn update_settings(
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
    let revision = new_id("rev");
    tx.execute("INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,
            base_revision_id,new_revision_id,payload_json)
        SELECT ?1,'ai_preferences','default','global',revision_id,?2,payload FROM sync_preferences",
        params![new_id("op"), revision]).map_err(database_error)?;
    tx.execute("UPDATE ai_preferences SET revision_id=?1", [revision]).map_err(database_error)?;
    tx.commit().map_err(database_error)?;
    settings_payload(connection)
}

fn valid_model_id(model: &str) -> bool {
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

fn create_conversation(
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

fn get_conversation(connection: &Connection, id: &str, path: &str) -> Result<Value, (u16, Value)> {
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

fn visible_timeline(value: Option<&str>) -> Value {
    let parsed = value.and_then(|value| serde_json::from_str::<Value>(value).ok());
    timeline_entries(parsed.as_ref().unwrap_or(&Value::Null))
}

fn timeline_entries(value: &Value) -> Value {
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

fn load_conversation_usage(connection: &Connection, id: &str) -> Result<Vec<Value>, (u16, Value)> {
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

fn encode_message_cursor(created_at: &str, id: &str) -> String {
    fn encode(value: &str) -> String {
        value
            .as_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }
    format!("{}.{}", encode(created_at), encode(id))
}

fn decode_message_cursor(value: &str) -> Option<(String, String)> {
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

fn export_conversation(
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

fn export_workspace_chats(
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

fn delete_conversation(connection: &Connection, id: &str) -> Result<Value, (u16, Value)> {
    let tx = connection.unchecked_transaction().map_err(database_error)?;
    let current =
        conversation_by_id(&tx, id)?.ok_or_else(|| failure_value(404, "找不到對話。"))?;
    let workspace_id = current["workspace_id"].as_str().unwrap_or("");
    let base = conversation_revision(&tx, id)?;
    let group = new_id("group");
    tx.execute("INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,
            new_revision_id,payload_json,group_id)
        SELECT 'op_'||lower(hex(randomblob(16))), 'ai_call',id,conversation_id,revision_id,
            'rev_'||lower(hex(randomblob(16))),?2,?3 FROM ai_calls WHERE conversation_id=?1",
        params![id, json!({"deleted":true}).to_string(), group]).map_err(database_error)?;
    record_message_deletions(&tx, id, None, &group)?;
    tx.execute("DELETE FROM conversations WHERE id = ?1", [id]).map_err(database_error)?;
    tx.execute(
        "INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,
            new_revision_id,payload_json,group_id) VALUES(?1,'conversation',?2,?3,?4,?5,?6,?7)",
        params![new_id("op"), id, workspace_id, base, new_id("rev"),
            json!({"deleted":true}).to_string(), group],
    ).map_err(database_error)?;
    tx.commit().map_err(database_error)?;
    Ok(json!({ "ok": true }))
}

fn delete_workspace(connection: &Connection, id: &str) -> Result<Value, (u16, Value)> {
    let tx = connection.unchecked_transaction().map_err(database_error)?;
    workspace_exists(&tx, id)?;
    let group = new_id("group");
    // Capture the entire cascade before foreign keys remove its revision history.
    tx.execute(
        "WITH removed(kind, id, scope, base) AS (
            SELECT 'message', m.id, m.conversation_id, m.revision_id
            FROM messages m JOIN conversations c ON c.id=m.conversation_id
            WHERE c.workspace_id=?1 AND m.is_control=0
            UNION ALL SELECT 'ai_call', a.id, a.conversation_id, a.revision_id
            FROM ai_calls a JOIN conversations c ON c.id=a.conversation_id WHERE c.workspace_id=?1
            UNION ALL SELECT 'conversation', id, workspace_id, revision_id FROM conversations WHERE workspace_id=?1
            UNION ALL SELECT 'note', id, workspace_id, revision_id FROM notes WHERE workspace_id=?1
            UNION ALL SELECT 'tag', id, workspace_id, revision_id FROM tag_pages WHERE workspace_id=?1 AND status!='deleted'
        )
        INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,
            new_revision_id,payload_json,group_id)
        SELECT 'op_' || lower(hex(randomblob(16))), kind, id, scope, base,
            'rev_' || lower(hex(randomblob(16))), ?2, ?3 FROM removed",
        params![id, json!({"deleted":true}).to_string(), group],
    ).map_err(database_error)?;
    let base: String = tx.query_row("DELETE FROM workspaces WHERE id=?1 RETURNING revision_id",
        [id], |row| row.get(0)).map_err(database_error)?;
    record_operation(&tx, "workspace", id, id, Some(&base), &new_id("rev"),
        &json!({"deleted":true}), Some(&group))?;
    tx.commit().map_err(database_error)?;
    Ok(json!({"ok":true}))
}

fn delete_note(connection: &Connection, id: &str) -> Result<Value, (u16, Value)> {
    let tx = connection.unchecked_transaction().map_err(database_error)?;
    let note = note_row(&tx, id)?.ok_or_else(|| failure_value(404, "找不到筆記。"))?;
    validate_wiki_change(&tx, &note.workspace_id, &json!({"id":id}), true)?;
    let group = new_id("group");
    if let Some(anchor) = conversation_for_note(&tx, id)? {
        let cid = anchor["id"].as_str().ok_or_else(|| failure_value(409, "錨定對話已變更。"))?;
        let base = conversation_revision(&tx, cid)?;
        let revision = new_id("rev");
        let changed = tx.execute(
            "UPDATE conversations SET note_id=NULL, revision_id=?1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
             WHERE id=?2 AND note_id=?3 AND workspace_id=?4",
            params![revision, cid, id, note.workspace_id],
        ).map_err(database_error)?;
        if changed != 1 {
            return Err(failure_value(409, "錨定對話已變更。"));
        }
        let updated = conversation_by_id(&tx, cid)?.ok_or_else(|| failure_value(404, "找不到對話。"))?;
        record_operation(&tx, "conversation", cid, &note.workspace_id, Some(&base),
            &revision, &updated, Some(&group))?;
    }
    tx.execute("DELETE FROM notes WHERE id=?1", [id]).map_err(database_error)?;
    record_operation(&tx, "note", id, &note.workspace_id, Some(&note.revision_id),
        &new_id("rev"), &json!({"deleted":true}), Some(&group))?;
    tx.commit().map_err(database_error)?;
    Ok(json!({"ok":true}))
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
        None,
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

fn tag_pages_snapshot(connection: &Connection, workspace_id: &str) -> Result<Value, (u16, Value)> {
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

fn search_notes(
    connection: &Connection,
    workspace_id: &str,
    path: &str,
) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let term = query_parameter(path, "q").unwrap_or_default();
    let term = term.trim().chars().take(100).collect::<String>();
    Ok(json!({ "results": keyword_notes(connection, workspace_id, &term)? }))
}

fn keyword_notes(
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

fn commit_tag_rewrite(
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

fn update_tag_index(
    connection: &Connection,
    workspace_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let input = parse_body(body)?;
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
        if previous == Some(version) {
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
            if existing.is_none() {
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
            if !exists {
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
        if indexed_version == Some(version) {
            continue;
        }
        transaction
            .execute(
                "DELETE FROM tag_page_tag_tokens WHERE workspace_id = ?1 AND source_tag_id = ?2",
                params![workspace_id, source_id],
            )
            .map_err(database_error)?;
        for (key, label, occurrences) in tags {
            let target_id: String = transaction.query_row(
                "SELECT names.tag_id FROM tag_names names JOIN tag_pages p ON p.workspace_id = names.workspace_id AND p.id = names.tag_id AND p.status = 'active'
                 WHERE names.workspace_id = ?1 AND names.key = ?2",
                params![workspace_id, key], |row| row.get(0)
            ).map_err(database_error)?;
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

fn tag_index_state(connection: &Connection, workspace_id: &str) -> Result<Value, (u16, Value)> {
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
        json!({ "status": if indexed == total { "ready" } else { "pending" }, "indexed": indexed, "total": total }),
    )
}

fn list_workspace_tags(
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

fn get_workspace_tag(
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

fn load_tag_value(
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

fn create_workspace_tag(
    connection: &Connection,
    workspace_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let input = parse_body(body)?;
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let description = input
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    let key = supplied_tag_key(&input, name).ok_or_else(|| {
        failure_value(
            400,
            "標籤名稱或說明格式錯誤；名稱最多 80 個字元，說明最多 128 KiB。",
        )
    })?;
    if name.chars().count() > 80 || description.len() > 128 * 1024 {
        return Err(failure_value(
            400,
            "標籤名稱或說明格式錯誤；名稱最多 80 個字元，說明最多 128 KiB。",
        ));
    }
    let import_id = input
        .get("importId")
        .map(|value| {
            let id = value.as_str()?;
            let uuid = Uuid::parse_str(id).ok()?;
            (uuid.to_string() == id
                && (1..=8).contains(&uuid.get_version_num())
                && uuid.get_variant() == uuid::Variant::RFC4122)
                .then_some(id)
        });
    if matches!(import_id, Some(None)) {
        return Err(failure_value(400, "匯入標籤 UUID 格式無效。"));
    }
    let import_id = import_id.flatten();
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    if let Some(id) = import_id {
        let occupied: bool = transaction
            .query_row("SELECT EXISTS(SELECT 1 FROM tag_pages WHERE id = ?1)", [id], |row| row.get(0))
            .map_err(database_error)?;
        if occupied {
            return Err(failure_value(409, "此標籤 UUID 不可用，未匯入標籤。"));
        }
    }
    let existing: Option<String> = transaction.query_row(
        "SELECT n.tag_id FROM tag_names n JOIN tag_pages p ON p.id = n.tag_id AND p.workspace_id = n.workspace_id
         WHERE n.workspace_id = ?1 AND n.key = ?2 AND p.status = 'active'",
        params![workspace_id, key], |row| row.get(0)
    ).optional().map_err(database_error)?;
    if let Some(id) = existing {
        if import_id.is_some() {
            return Err(failure_value(409, "此名稱已屬於其他標籤頁。"));
        }
        let tag = load_tag_value(&transaction, workspace_id, &id)?.unwrap();
        return Ok(json!({ "tag": tag, "existing": true }));
    }
    let id = import_id.map(str::to_owned).unwrap_or_else(|| Uuid::new_v4().to_string());
    transaction
        .execute(
            "INSERT INTO tag_pages(id, workspace_id, name, description_md) VALUES(?1, ?2, ?3, ?4)",
            params![id, workspace_id, name, description],
        )
        .map_err(database_error)?;
    transaction.execute(
        "INSERT INTO tag_names(workspace_id, key, tag_id, label, is_primary) VALUES(?1, ?2, ?3, ?4, 1)",
        params![workspace_id, key, id, name]
    ).map_err(database_error)?;
    invalidate_tag_page_index(&transaction, workspace_id)?;
    if description.is_empty() {
        transaction.execute("INSERT INTO tag_page_tag_index(workspace_id, source_tag_id, indexed_version) VALUES(?1, ?2, 1)",
            params![workspace_id, id]).map_err(database_error)?;
    }
    let value = json!({ "id": id, "name": name, "description_md": description,
        "version": 1, "aliases": [], "use_count": 0 });
    record_tag_operation(&transaction, &id, workspace_id, &value)?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "tag": value, "existing": false }))
}

fn update_workspace_tag(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let version = input
        .get("version")
        .and_then(Value::as_i64)
        .ok_or_else(|| failure_value(400, "標籤版本格式無效。"))?;
    let description = input
        .get("description")
        .and_then(Value::as_str)
        .ok_or_else(|| failure_value(400, "標籤說明格式錯誤。"))?;
    if description.len() > 128 * 1024 {
        return Err(failure_value(400, "標籤說明格式錯誤或超過 128 KiB。"));
    }
    let current = load_tag_value(connection, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    if current["version"].as_i64() != Some(version) {
        return Err(failure_value(409, "標籤版本或索引狀態已變更，請重新載入。"));
    }
    let next_version = version + 1;
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    transaction
        .execute(
            "UPDATE tag_pages SET description_md = ?1, version = ?2,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE workspace_id = ?3 AND id = ?4 AND version = ?5 AND status = 'active'",
            params![description, next_version, workspace_id, tag_id, version],
        )
        .map_err(database_error)?;
    let updated = json!({ "id": tag_id, "name": current["name"], "description_md": description,
        "version": next_version, "aliases": current["aliases"], "use_count": current["use_count"] });
    record_tag_operation(&transaction, tag_id, workspace_id, &updated)?;
    transaction.commit().map_err(database_error)?;
    let index = tag_index_state(connection, workspace_id)?;
    let tagged_tags = if index["status"] == "ready" {
        Value::Array(tagged_tag_rows(connection, workspace_id, tag_id)?)
    } else {
        Value::Null
    };
    Ok(json!({ "tag": updated, "index": index, "taggedTags": tagged_tags }))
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

fn add_workspace_tag_alias(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let version = input
        .get("version")
        .and_then(Value::as_i64)
        .ok_or_else(|| failure_value(400, "標籤版本格式無效。"))?;
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let key = supplied_tag_key(&input, name)
        .ok_or_else(|| failure_value(400, "別名格式錯誤；名稱最多 80 個字元。"))?;
    if name.chars().count() > 80 {
        return Err(failure_value(400, "別名格式錯誤；名稱最多 80 個字元。"));
    }
    let current = load_tag_value(connection, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    if current["version"].as_i64() != Some(version) {
        return Err(failure_value(409, "標籤版本或索引狀態已變更，請重新載入。"));
    }
    let aliases = current["aliases"].as_array().cloned().unwrap_or_default();
    if aliases.len() >= 64 {
        return Err(failure_value(409, "每個標籤頁最多有 64 個別名。"));
    }
    let occupied: Option<String> = connection
        .query_row(
            "SELECT tag_id FROM tag_names WHERE workspace_id = ?1 AND key = ?2",
            params![workspace_id, key],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    if occupied.is_some() {
        return Err(failure_value(409, "此名稱已屬於其他標籤頁。"));
    }
    let next_version = version + 1;
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    transaction.execute(
        "INSERT INTO tag_names(workspace_id, key, tag_id, label, is_primary) VALUES(?1, ?2, ?3, ?4, 0)",
        params![workspace_id, key, tag_id, name]
    ).map_err(database_error)?;
    transaction.execute("UPDATE tag_pages SET version = ?1 WHERE workspace_id = ?2 AND id = ?3 AND version = ?4",
        params![next_version, workspace_id, tag_id, version]).map_err(database_error)?;
    invalidate_tag_page_index(&transaction, workspace_id)?;
    let mut aliases = aliases;
    aliases.push(json!(name));
    let updated = json!({ "id": tag_id, "name": current["name"], "description_md": current["description_md"],
        "version": next_version, "aliases": aliases, "use_count": current["use_count"] });
    record_tag_operation(&transaction, tag_id, workspace_id, &updated)?;
    transaction.commit().map_err(database_error)?;
    Ok(updated)
}

fn preview_workspace_tag_rename(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let index = tag_index_state(connection, workspace_id)?;
    if index["status"] != "ready" {
        return Err(failure_value(503, "標籤索引整理中，完成後才能預覽改名。"));
    }
    let input = parse_body(body)?;
    let label = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let key =
        supplied_tag_key(&input, label).ok_or_else(|| failure_value(400, "標籤名稱格式錯誤。"))?;
    if label.chars().count() > 80 {
        return Err(failure_value(400, "標籤名稱格式錯誤。"));
    }
    let tag = load_tag_value(connection, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    let occupied: Option<(String, String)> = connection.query_row(
        "SELECT p.id, p.name FROM tag_names n JOIN tag_pages p ON p.id = n.tag_id AND p.workspace_id = n.workspace_id
         WHERE n.workspace_id = ?1 AND n.key = ?2 AND p.status = 'active'",
        params![workspace_id, key], |row| Ok((row.get(0)?, row.get(1)?))
    ).optional().map_err(database_error)?;
    if let Some((occupied_id, occupied_name)) = occupied {
        if occupied_id != tag_id {
            return Err((
                409,
                json!({ "error": format!("此名稱已屬於「{occupied_name}」標籤頁。"),
                "occupied": { "id": occupied_id, "primary_name": occupied_name } }),
            ));
        }
    }
    let references = tag_reference_rows(connection, workspace_id, tag_id)?;
    let use_count = references.len();
    let total_occurrences = references
        .iter()
        .map(|row| row["occurrences"].as_i64().unwrap_or(0))
        .sum::<i64>();
    Ok(
        json!({ "tag": tag, "name": { "key": key, "label": label }, "references": references,
        "useCount": use_count, "totalOccurrences": total_occurrences }),
    )
}

fn rename_workspace_tag(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let index = tag_index_state(connection, workspace_id)?;
    if index["status"] != "ready" {
        return Err(failure_value(503, "標籤索引整理中，完成後才能改名。"));
    }
    let input = parse_body(body)?;
    let version = input
        .get("version")
        .and_then(Value::as_i64)
        .ok_or_else(|| failure_value(400, "標籤改名提交格式錯誤。"))?;
    let label = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let expected = input
        .get("expectedReferences")
        .and_then(Value::as_array)
        .ok_or_else(|| failure_value(400, "標籤改名提交格式錯誤。"))?;
    let new_key = supplied_tag_key(&input, label)
        .ok_or_else(|| failure_value(400, "標籤改名提交格式錯誤。"))?;
    if label.chars().count() > 80 || expected.len() > 500 {
        return Err(failure_value(400, "標籤改名提交格式錯誤。"));
    }
    let current = load_tag_value(connection, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    if current["version"].as_i64() != Some(version) {
        return Err(failure_value(409, "標籤、名稱或引用已變更，請重新預覽。"));
    }
    let references = tag_reference_rows(connection, workspace_id, tag_id)?;
    let mut current_versions = references
        .iter()
        .filter_map(|row| Some((row["id"].as_str()?.to_owned(), row["version"].as_i64()?)))
        .collect::<Vec<_>>();
    let mut expected_versions = expected
        .iter()
        .filter_map(|row| Some((row["id"].as_str()?.to_owned(), row["version"].as_i64()?)))
        .collect::<Vec<_>>();
    current_versions.sort();
    expected_versions.sort();
    if current_versions != expected_versions {
        return Err(failure_value(409, "標籤、名稱或引用已變更，請重新預覽。"));
    }
    let occupied: Option<String> = connection
        .query_row(
            "SELECT tag_id FROM tag_names WHERE workspace_id = ?1 AND key = ?2",
            params![workspace_id, new_key],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    if occupied.as_deref().is_some_and(|id| id != tag_id) {
        return Err(failure_value(409, "此名稱已屬於其他標籤頁。"));
    }
    let previous_key: String = connection
        .query_row(
            "SELECT key FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2 AND is_primary = 1",
            params![workspace_id, tag_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?
        .ok_or_else(|| failure_value(409, "標籤正名索引無效，請重新載入。"))?;
    let next_version = version + 1;
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    if new_key != previous_key {
        transaction.execute("UPDATE tag_names SET is_primary = 0 WHERE workspace_id = ?1 AND tag_id = ?2 AND key = ?3",
            params![workspace_id, tag_id, previous_key]).map_err(database_error)?;
        if occupied.as_deref() == Some(tag_id) {
            transaction.execute("UPDATE tag_names SET label = ?1, is_primary = 1 WHERE workspace_id = ?2 AND tag_id = ?3 AND key = ?4",
                params![label, workspace_id, tag_id, new_key]).map_err(database_error)?;
        } else {
            transaction.execute("INSERT INTO tag_names(workspace_id, key, tag_id, label, is_primary) VALUES(?1, ?2, ?3, ?4, 1)",
                params![workspace_id, new_key, tag_id, label]).map_err(database_error)?;
        }
    } else {
        transaction.execute("UPDATE tag_names SET label = ?1 WHERE workspace_id = ?2 AND tag_id = ?3 AND key = ?4",
            params![label, workspace_id, tag_id, new_key]).map_err(database_error)?;
    }
    transaction.execute("UPDATE tag_pages SET name = ?1, version = ?2,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE workspace_id = ?3 AND id = ?4 AND version = ?5",
        params![label, next_version, workspace_id, tag_id, version]).map_err(database_error)?;
    invalidate_tag_page_index(&transaction, workspace_id)?;
    let updated = load_tag_value(&transaction, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    record_tag_operation(&transaction, tag_id, workspace_id, &updated)?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "ok": true, "tag": updated }))
}

fn preview_tag_alias_removal(
    connection: &Connection,
    workspace_id: &str,
    tag_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    require_ready_tag_index(connection, workspace_id)?;
    let input = parse_body(body)?;
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let key =
        supplied_tag_key(&input, name).ok_or_else(|| failure_value(400, "標籤名稱格式錯誤。"))?;
    let row: Option<(String, i64)> = connection.query_row(
        "SELECT label, is_primary FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2 AND key = ?3",
        params![workspace_id, tag_id, key], |row| Ok((row.get(0)?, row.get(1)?))
    ).optional().map_err(database_error)?;
    let Some((label, is_primary)) = row else {
        return Err(failure_value(404, "找不到此別名。"));
    };
    if is_primary == 1 {
        return Err(failure_value(409, "正名不可當作別名移除；請使用改名操作。"));
    }
    let references = tag_references_for_key(connection, workspace_id, tag_id, &key)?;
    let page_references = tag_page_reference_rows(connection, workspace_id, tag_id, Some(&key))?;
    Ok(json!({ "name": label, "references": references, "tagPageReferences": page_references }))
}

fn remove_tag_alias(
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
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let key =
        supplied_tag_key(&input, name).ok_or_else(|| failure_value(400, "標籤名稱格式錯誤。"))?;
    let current = load_tag_value(connection, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    if current["version"].as_i64() != Some(version) {
        return Err(failure_value(
            409,
            "別名仍有引用，或標籤版本／索引已變更；請重新預覽。",
        ));
    }
    let existing: Option<i64> = connection
        .query_row(
            "SELECT is_primary FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2 AND key = ?3",
            params![workspace_id, tag_id, key],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    if existing != Some(0)
        || !tag_references_for_key(connection, workspace_id, tag_id, &key)?.is_empty()
        || !tag_page_reference_rows(connection, workspace_id, tag_id, Some(&key))?.is_empty()
    {
        return Err(failure_value(
            409,
            "別名仍有引用，或標籤版本／索引已變更；請重新預覽。",
        ));
    }
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    transaction.execute("DELETE FROM tag_names WHERE workspace_id = ?1 AND tag_id = ?2 AND key = ?3 AND is_primary = 0",
        params![workspace_id, tag_id, key]).map_err(database_error)?;
    transaction.execute("UPDATE tag_pages SET version = version + 1 WHERE workspace_id = ?1 AND id = ?2 AND version = ?3",
        params![workspace_id, tag_id, version]).map_err(database_error)?;
    invalidate_tag_page_index(&transaction, workspace_id)?;
    let updated = load_tag_value(&transaction, workspace_id, tag_id)?
        .ok_or_else(|| failure_value(404, "找不到標籤。"))?;
    record_tag_operation(&transaction, tag_id, workspace_id, &updated)?;
    transaction.commit().map_err(database_error)?;
    Ok(updated)
}

fn preview_tag_delete(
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

fn delete_tag(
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

fn preview_tag_merge(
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

fn merge_tags(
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

fn resolve_hashtag_target(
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

fn resolve_hashtag_key(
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

fn list_hashtag_targets(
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

fn list_hashtag_sources(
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

fn list_workspace_tag_notes(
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

fn tag_key(label: &str) -> String {
    label.chars().flat_map(char::to_lowercase).collect()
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
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    let result = insert_note(&transaction, workspace_id, path, content, None)?;
    transaction.commit().map_err(database_error)?;
    Ok(result)
}

fn insert_note(
    transaction: &Transaction<'_>,
    workspace_id: &str,
    path: &str,
    content: &str,
    group: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let id = new_id("note");
    let revision = new_id("rev");
    let note = json!({ "id": id, "workspace_id": workspace_id, "path": path,
        "title": title_from_path(path), "body": content, "version": 1,
        "embedding_status": "pending" });

    transaction.execute(
        "INSERT INTO notes(id, workspace_id, path, title, body, version, revision_id) VALUES(?1, ?2, ?3, ?4, ?5, 1, ?6)",
        params![id, workspace_id, path, title_from_path(path), content, revision],
    ).map_err(|error| note_insert_error(error))?;
    record_operation(
        transaction,
        "note",
        &id,
        workspace_id,
        None,
        &revision,
        &note,
        group,
    )?;

    Ok(json!({ "note": note }))
}

// Match shared/note-markdown.ts delimiters. Changed YAML can contain escaped alias keys.
fn wiki_frontmatter(body: &str) -> Option<&str> {
    let rest = body.strip_prefix('\u{feff}').unwrap_or(body)
        .strip_prefix("---")?.trim_start_matches([' ', '\t']);
    let source = rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix(['\r', '\n']))?;
    for (i, _) in source.match_indices("---") {
        if i != 0 && !source[..i].ends_with(['\r', '\n', '\u{2028}', '\u{2029}']) {
            continue;
        }
        let tail = source[i + 3..].trim_start_matches([' ', '\t']);
        if tail.is_empty() || tail.starts_with(['\r', '\n', '\u{2028}', '\u{2029}']) {
            return Some(&source[..i]);
        }
    }
    None
}

// One-shot synthetic workloads on the calling test thread only.
#[cfg(test)]
thread_local! {
    static WIKI_WORKLOAD: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) };
}

fn validate_wiki_change(
    transaction: &Transaction<'_>,
    workspace_id: &str,
    candidate: &Value,
    deleting: bool,
) -> Result<(), (u16, Value)> {
    use rquickjs::{Context, Function, Runtime};
    let mut snapshot = wiki_snapshot(transaction, workspace_id)?;
    snapshot["deleting"] = json!(deleting);
    snapshot["candidate"] = candidate.clone();
    let unavailable = || failure_value(503, "無法完整檢查 Wiki 連結，請稍後再試。");
    // Only bundled code runs here. Note contents are passed as data, never evaluated.
    let runtime = Runtime::new().map_err(|_| unavailable())?;
    runtime.set_memory_limit(128 * 1024 * 1024);
    let start = std::time::Instant::now();
    runtime.set_interrupt_handler(Some(Box::new(move || start.elapsed().as_secs() >= 5)));
    let context = Context::full(&runtime).map_err(|_| unavailable())?;
    let result = context.with(|ctx| -> rquickjs::Result<String> {
        ctx.eval::<(), _>(include_str!(concat!(env!("OUT_DIR"), "/wiki-check.js")))?;
        #[cfg(test)]
        if let Some(workload) = WIKI_WORKLOAD.take() {
            ctx.eval::<(), _>(workload)?;
        }
        let check: Function = ctx.eval("wiki.validate")?;
        let bytes = Function::new(ctx.clone(), |text: String| text.len())?;
        check.call((snapshot.to_string(), bytes))
    }).map_err(|_| unavailable())?;
    if result == "clear" {
        return Ok(());
    }
    let error: Value = serde_json::from_str(&result).map_err(|_| unavailable())?;
    let status = if error["code"] == "wiki_snapshot_limit" { 503 } else { 409 };
    Err((status, error))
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
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    let existing =
        note_row(&transaction, note_id)?.ok_or_else(|| failure_value(404, "找不到筆記。"))?;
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
    let needs_snapshot = path != existing.path
        || wiki_frontmatter(existing.value["body"].as_str().unwrap_or_default())
            != wiki_frontmatter(content);
    // Match the exact ordered membership read by wiki_snapshot before committing the edit.
    if input
        .get("workspaceId")
        .is_some_and(|id| id != existing.workspace_id.as_str())
        || ((needs_snapshot || input.get("wikiMembership").is_some())
            && input["wikiMembership"] != wiki_membership(&transaction, &existing.workspace_id)?)
    {
        return Err((
            409,
            json!({ "error": "工作區筆記在 Wiki 連結檢查期間已變更，請重新載入後再試。",
                "code": "wiki_snapshot_changed", "current": existing.value }),
        ));
    }
    if needs_snapshot {
        validate_wiki_change(&transaction, &existing.workspace_id, &note, false)?;
    }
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
        None,
    )?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "note": note }))
}

fn wiki_membership(connection: &Connection, workspace_id: &str) -> Result<Value, (u16, Value)> {
    let mut statement = connection
        .prepare("SELECT id, version FROM notes WHERE workspace_id = ?1 ORDER BY path COLLATE NOCASE, path, id LIMIT 501")
        .map_err(database_error)?;
    let rows = statement
        .query_map([workspace_id], |row| {
            Ok(json!([row.get::<_, String>(0)?, row.get::<_, i64>(1)?]))
        })
        .map_err(database_error)?;
    Ok(Value::Array(
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(database_error)?,
    ))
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

fn get_workspace(connection: &Connection, id: &str) -> Result<Value, (u16, Value)> {
    let workspace = connection.query_row(
        "SELECT w.id, w.name, w.description, w.revision_id, w.updated_at,
            (SELECT count(*) FROM notes n WHERE n.workspace_id = w.id)
         FROM workspaces w WHERE w.id = ?1",
        [id],
        |row| Ok(json!({
            "id": row.get::<_, String>(0)?, "name": row.get::<_, String>(1)?,
            "description": row.get::<_, String>(2)?, "revision_id": row.get::<_, String>(3)?,
            "updated_at": row.get::<_, String>(4)?, "note_count": row.get::<_, i64>(5)?
        })),
    ).optional().map_err(database_error)?
      .ok_or_else(|| failure_value(404, "找不到工作區。"))?;
    Ok(json!({ "workspace": workspace }))
}

fn update_workspace(
    connection: &Connection,
    id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    let current = get_workspace(&transaction, id)?["workspace"].clone();
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_else(|| current["name"].as_str().unwrap_or(""));
    let description = input
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or_else(|| current["description"].as_str().unwrap_or(""));
    let name = name.trim();
    let description = description.trim();
    if !input.get("name").is_some() && !input.get("description").is_some() {
        return Err(failure_value(400, "未指定要更新的工作區欄位。"));
    }
    if name.is_empty() || name.chars().count() > 80 || description.chars().count() > 500 {
        return Err(failure_value(400, "工作區名稱或說明長度無效。"));
    }
    let collision: bool = transaction
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM workspaces WHERE lower(name) = lower(?1) AND id != ?2)",
            params![name, id],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    if collision {
        return Err(failure_value(409, "工作區名稱已存在；沒有更新任何欄位。"));
    }
    let base_revision = current["revision_id"].as_str().unwrap_or("").to_string();
    let revision = new_id("rev");
    transaction
        .execute(
            "UPDATE workspaces SET name = ?1, description = ?2, revision_id = ?3,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?4",
            params![name, description, revision, id],
        )
        .map_err(database_error)?;
    let workspace = get_workspace(&transaction, id)?["workspace"].clone();
    record_operation(
        &transaction,
        "workspace",
        id,
        id,
        Some(&base_revision),
        &revision,
        &workspace,
        None,
    )?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({ "workspace": workspace }))
}

// Message scope follows the conversation even when its workspace changes.
// Only display fields cross devices. Never serialize the continuation or approval objects.
// Apply the same allowlist to live history and to frozen outbox snapshots.
fn portable_metadata(
    sources_raw: &Value,
    events: &Value,
    timeline: &Value,
    proposal: &Value,
) -> Value {
    fn fields(value: &Value, keys: &[&str]) -> Value {
        let mut out = json!({});
        for key in keys {
            let v = &value[*key];
            if v.is_string() || v.is_number() {
                out[*key] = v.clone();
            }
        }
        out
    }
    fn sources(value: &Value) -> Value {
        Value::Array(value.as_array().into_iter().flatten().map(|v| fields(v,
            &["type", "title", "path", "noteId", "workspaceId", "excerpt", "url", "relation"])).collect())
    }
    let mut payload = json!({"sources":sources(sources_raw)});
    let tools: Vec<_> = events.as_array().into_iter().flatten()
        .filter(|v| matches!(v["status"].as_str(), Some(
            "筆記已變更" | "已讀取全文" | "讀取部分" | "沒有結果" |
            "完成" | "失敗" | "未授權" | "參數無效" | "工具格式無效" | "已建立" | "已更新" |
            "已重新命名" | "已套用提案" | "已切換回答版本" | "已編輯訊息" | "已回退訊息" |
            "已建立提案" | "匯入完成" | "沒有找到" | "不支援" | "未建立" | "需要指定筆記" |
            "缺少明確指令，未執行" | "未要求錨定" | "提案或版本無效，未套用" | "沒有相關指引" |
            "目標不唯一，未執行" | "已提供瀏覽器下載" | "已預覽 ZIP 路徑與衝突")))
        .map(|v| fields(v, &["id", "order", "name", "label", "status", "detail"])).collect();
    let mut timeline = timeline_entries(timeline);
    if let Some(entries) = timeline.as_array_mut() {
        entries.retain(|e| e["type"] == "reasoning" || tools.iter().any(|t| t["id"] == e["toolId"]));
    }
    payload["tool_events"] = Value::Array(tools);
    payload["timeline"] = timeline;
    if proposal.is_object() {
        payload["proposal"] = fields(proposal, &["proposalId", "noteId", "version", "base",
            "body", "instruction", "summary"]);
        payload["proposal"]["sources"] = sources(&proposal["sources"]);
    }
    payload
}

fn portable_message(db: &Connection, id: &str, raw: String) -> rusqlite::Result<String> {
    let mut payload: Value = serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?;

    let detail = db.query_row("SELECT reasoning,tool_events_json,timeline_json,proposal_json FROM messages
        WHERE id=?1 AND is_control=0", [id], |row| {
        let parse = |i: usize| -> rusqlite::Result<Value> {
            Ok(row.get::<_, Option<String>>(i)?.and_then(|v| serde_json::from_str(&v).ok())
                .unwrap_or(Value::Null))
        };
        payload["reasoning"] = json!(row.get::<_, Option<String>>(0)?);
        Ok((parse(1)?, parse(2)?, parse(3)?))
    }).optional()?;
    let (events, timeline, proposal) = detail.unwrap_or_default();
    let metadata = portable_metadata(&payload["sources"], &events, &timeline, &proposal);
    if let Value::Object(fields) = metadata {
        payload.as_object_mut().ok_or(rusqlite::Error::InvalidQuery)?.extend(fields);
    }
    Ok(payload.to_string())
}

fn record_usage(tx: &Transaction<'_>, id: &str, group: &str) -> Result<(), (u16, Value)> {
    let revision = new_id("rev");
    let count = tx.execute(
        "INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,
             new_revision_id,payload_json,group_id)
         SELECT ?1,'ai_call',id,scope,revision_id,?2,payload,?3 FROM sync_usage WHERE id=?4",
        params![new_id("op"), revision, group, id],
    ).map_err(database_error)?;
    if count != 1 {
        return Err(failure_value(409, "用量事件或訊息關聯無效。"));
    }
    tx.execute("UPDATE ai_calls SET revision_id=?1 WHERE id=?2", params![revision, id])
        .map_err(database_error)?;
    Ok(())
}

fn record_message(tx: &Transaction<'_>, id: &str, group: &str) -> Result<(), (u16, Value)> {
    let revision = new_id("rev");
    let raw = tx.query_row("SELECT payload FROM sync_message_values WHERE id=?1", [id],
        |row| row.get(0)).map_err(database_error)?;
    let payload = portable_message(tx, id, raw).map_err(database_error)?;
    let count = tx.execute(
        "INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,
             new_revision_id,payload_json,group_id)
         SELECT ?1,'message',id,conversation_id,revision_id,?2,?5,?3
         FROM messages WHERE id=?4 AND is_control=0",
        params![new_id("op"), revision, group, id, payload],
    ).map_err(database_error)?;
    if count != 1 {
        return Err(failure_value(409, "訊息已變更或不存在。"));
    }
    tx.execute("UPDATE messages SET revision_id=?1 WHERE id=?2", params![revision, id])
        .map_err(database_error)?;
    Ok(())
}

// Snapshot descendants before SQLite cascades remove their revision IDs.
fn record_message_deletions(
    tx: &Transaction<'_>,
    conversation: &str,
    after: Option<(&str, &str)>,
    group: &str,
) -> Result<(), (u16, Value)> {
    tx.execute(
        "WITH RECURSIVE removed(id) AS (
            SELECT id FROM messages WHERE conversation_id=?1 AND
                (?2 IS NULL OR (id != ?2 AND (reply_to_message_id=?2 OR (created_at,id)>(?3,?2))))
            UNION
            SELECT m.id FROM messages m JOIN removed r ON m.reply_to_message_id=r.id
        )
        INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,
            new_revision_id,payload_json,group_id)
        SELECT 'op_' || lower(hex(randomblob(16))), 'message', m.id, m.conversation_id,
            m.revision_id, 'rev_' || lower(hex(randomblob(16))), ?4, ?5
        FROM removed JOIN messages m ON m.id=removed.id WHERE m.is_control=0",
        params![conversation, after.map(|v| v.0), after.map(|v| v.1),
            json!({"deleted":true}).to_string(), group],
    ).map_err(database_error)?;
    Ok(())
}

fn select_answer_variant(
    connection: &Connection,
    conversation_id: &str,
    user_message_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let answer_id = input.get("answerId").and_then(Value::as_str).unwrap_or("");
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

fn edit_user_message(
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

fn rollback_user_message(
    connection: &Connection,
    conversation_id: &str,
    message_id: &str,
) -> Result<Value, (u16, Value)> {
    mutate_user_message(connection, conversation_id, message_id, None)
}

fn mutate_user_message(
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
        json!({ "updated": true, "messageId": message_id, "requiresRegeneration": content.is_some() }),
    )
}

fn rename_agent_note(
    connection: &Connection,
    note_id: &str,
    body: Option<&str>,
) -> Result<Value, (u16, Value)> {
    let input = parse_body(body)?;
    let new_path = input
        .get("newPath")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let expected_version = input
        .get("expectedVersion")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let note = note_row(connection, note_id)?.ok_or_else(|| failure_value(404, "找不到筆記。"))?;
    if note.version != expected_version {
        return Err(failure_value(409, "筆記版本已變更；未重新命名。"));
    }
    validate_path(new_path)?;
    let snapshot = wiki_snapshot(connection, &note.workspace_id)?;
    let has_links = snapshot["notes"].as_array().is_some_and(|notes| {
        notes.iter().any(|other| {
            other["id"] != note_id
                && other["body"]
                    .as_str()
                    .is_some_and(|body| body.contains("[["))
        })
    });
    if has_links {
        return Err(failure_value(
            503,
            "此工作區含有 Wiki 連結；原生改名無法完整比對所有引用，因此未改名。",
        ));
    }
    let anchored: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM conversations WHERE note_id = ?1)",
            [note_id],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    if anchored {
        return Err(failure_value(
            409,
            "錨定筆記不可由 Agent 改名；請在編輯面板操作。",
        ));
    }
    let members: Vec<_> = snapshot["notes"].as_array().into_iter().flatten()
        .map(|n| json!([n["id"], n["version"]])).collect();
    let body = json!({ "body": note.value["body"], "path": new_path, "version": expected_version,
        "wikiMembership": members })
        .to_string();
    update_note(connection, note_id, Some(&body))
}

fn transfer_path_without_extension(value: &str) -> &str {
    if value
        .as_bytes()
        .last_chunk::<3>()
        .is_some_and(|suffix| suffix.eq_ignore_ascii_case(b".md"))
    {
        &value[..value.len() - 3]
    } else {
        value
    }
}

fn transfer_target_without_extension(value: &str) -> String {
    transfer_path_without_extension(value).to_lowercase()
}

fn transfer_note_matches_target(note: &Value, target: &str) -> bool {
    let path = note["path"].as_str().unwrap_or_default();
    let target = target.to_lowercase();
    [
        note["title"].as_str().unwrap_or_default(),
        path,
        transfer_path_without_extension(path),
    ]
    .iter()
    .any(|candidate| candidate.to_lowercase() == target)
}

fn extract_transfer_wiki_links(markdown: &str) -> Vec<String> {
    let mut links = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut remaining = markdown;
    while let Some(start) = remaining.find("[[") {
        let candidate = &remaining[start + 2..];
        let Some(end) = candidate.find(']') else {
            break;
        };
        let content = &candidate[..end];
        let (reference, has_valid_label) = content
            .split_once('|')
            .map_or((content, true), |(reference, label)| {
                (reference, !label.is_empty())
            });
        let (target, has_valid_fragment) = reference
            .split_once('#')
            .map_or((reference, true), |(target, fragment)| {
                (target, !fragment.is_empty())
            });
        // Match the Worker pattern: optional fragments and labels cannot be empty.
        if !candidate[end..].starts_with("]]")
            || target.is_empty()
            || !has_valid_fragment
            || !has_valid_label
        {
            remaining = &remaining[start + 1..];
            continue;
        }
        let target = target.trim();
        if !target.is_empty() {
            let target = transfer_path_without_extension(target).to_string();
            if seen.insert(target.clone()) {
                links.push(target);
            }
        }
        remaining = &candidate[end + 2..];
    }
    links
}

fn agent_transfer_plan(
    connection: &Connection,
    source_workspace_id: &str,
    input: &Value,
) -> Result<Value, (u16, Value)> {
    let target_workspace_id = input["targetWorkspaceId"].as_str().unwrap_or("");
    let mode = input["mode"].as_str().unwrap_or("");
    let note_ids = input["noteIds"]
        .as_array()
        .ok_or_else(|| failure_value(400, "移轉筆記清單格式無效。"))?;
    let note_paths = input["notePaths"]
        .as_array()
        .ok_or_else(|| failure_value(400, "移轉路徑清單格式無效。"))?;
    let versions = input["expectedVersions"]
        .as_array()
        .ok_or_else(|| failure_value(400, "移轉版本清單格式無效。"))?;
    let expected_conflicts = input["expectedConflicts"]
        .as_array()
        .ok_or_else(|| failure_value(400, "移轉衝突清單格式無效。"))?;
    if target_workspace_id.is_empty()
        || target_workspace_id == source_workspace_id
        || !matches!(mode, "move" | "copy")
        || note_ids.is_empty()
        || note_ids.len() > 20
        || note_paths.len() != note_ids.len()
        || versions.len() != note_ids.len()
        || note_ids.iter().any(|id| id.as_str().is_none())
        || note_paths.iter().any(|path| path.as_str().is_none())
        || versions.iter().any(|version| version.as_i64().is_none())
    {
        return Err(failure_value(400, "移轉參數無效；沒有移動或複製筆記。"));
    }
    let source = get_workspace(connection, source_workspace_id)?["workspace"].clone();
    let target = get_workspace(connection, target_workspace_id)?["workspace"].clone();
    let source_notes = list_notes(connection, source_workspace_id)?["notes"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let target_notes = list_notes(connection, target_workspace_id)?["notes"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let mut selected = Vec::new();
    let mut conflicts = Vec::new();
    let mut conflict_paths = Vec::new();
    let mut blocked = Vec::new();
    for (index, id) in note_ids.iter().enumerate() {
        let id = id.as_str().unwrap_or_default();
        if note_ids
            .iter()
            .take(index)
            .any(|previous| previous.as_str() == Some(id))
        {
            return Err(failure_value(400, "移轉筆記清單含有重複 ID。"));
        }
        let note =
            note_row(connection, id)?.ok_or_else(|| failure_value(404, "找不到來源筆記。"))?;
        if note.workspace_id != source_workspace_id
            || note.path != note_paths[index].as_str().unwrap_or_default()
            || note.version != versions[index].as_i64().unwrap_or_default()
        {
            return Err(failure_value(409, "來源筆記路徑或版本已變更；請重新預覽。"));
        }
        if let Some(conflict) = target_notes.iter().find(|target_note| {
            target_note["path"]
                .as_str()
                .is_some_and(|path| path.eq_ignore_ascii_case(&note.path))
        }) {
            conflict_paths.push(note.path.clone());
            conflicts.push(format!(
                "{}@{}",
                note.path,
                conflict["version"].as_i64().unwrap_or_default()
            ));
        }
        let anchor = conversation_for_note(connection, id)?;
        if let Some(anchor) = anchor.as_ref() {
            let anchor_workspace = anchor["workspace_id"].as_str().unwrap_or("");
            if anchor_workspace != source_workspace_id {
                blocked.push(format!("{}：錨定對話工作區不一致。", note.path));
            }
            if mode == "move" {
                let pending: bool = connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM native_agent_runs WHERE conversation_id = ?1 AND state IN ('processing','waiting'))
                     OR EXISTS(SELECT 1 FROM native_agent_approvals WHERE conversation_id = ?1 AND status IN ('pending','approved'))",
                    [anchor["id"].as_str().unwrap_or("")], |row| row.get(0),
                ).map_err(database_error)?;
                if pending {
                    blocked.push(format!("{}：錨定對話有等待中的 Agent 核准。", note.path));
                }
            }
        }
        selected.push(json!({
            "id": note.id, "path": note.path, "title": note.value["title"], "version": note.version,
            "anchor": anchor.map(|conversation| json!({ "id": conversation["id"], "title": conversation["title"] }))
        }));
    }
    conflicts.sort();
    conflict_paths.sort();
    let expected = expected_conflicts
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect::<Vec<_>>();
    if conflicts != expected {
        return Err(failure_value(409, "目標路徑衝突已變更；請重新預覽。"));
    }
    let movable = selected
        .iter()
        .filter(|note| !conflict_paths.iter().any(|path| note["path"] == *path))
        .collect::<Vec<_>>();
    let movable_ids = movable
        .iter()
        .filter_map(|note| note["id"].as_str())
        .collect::<std::collections::HashSet<_>>();
    let mut link_impacts = Vec::new();
    let mut impact_keys = std::collections::HashSet::new();
    let mut target_references = std::collections::HashSet::new();
    for note in target_notes.iter().chain(movable.iter().map(|note| *note)) {
        target_references.insert(note["title"].as_str().unwrap_or_default().to_lowercase());
        target_references.insert(transfer_target_without_extension(
            note["path"].as_str().unwrap_or_default(),
        ));
    }
    for note in &movable {
        let source_note = source_notes
            .iter()
            .find(|source_note| source_note["id"] == note["id"]);
        let Some(source_note) = source_note else {
            continue;
        };
        for target in extract_transfer_wiki_links(source_note["body"].as_str().unwrap_or_default())
        {
            let was_resolved = source_notes
                .iter()
                .any(|candidate| transfer_note_matches_target(candidate, &target));
            if was_resolved
                && !target_references.contains(&transfer_target_without_extension(&target))
            {
                let note_path = note["path"].as_str().unwrap_or_default();
                let key = format!("{note_path}:outgoing:{target}:");
                if impact_keys.insert(key) {
                    link_impacts.push(json!({
                        "notePath": note_path,
                        "direction": "outgoing",
                        "target": target
                    }));
                }
            }
        }
    }
    if mode == "move" {
        for source_note in &source_notes {
            if movable_ids.contains(source_note["id"].as_str().unwrap_or_default()) {
                continue;
            }
            for target in
                extract_transfer_wiki_links(source_note["body"].as_str().unwrap_or_default())
            {
                let moved = movable
                    .iter()
                    .find(|note| transfer_note_matches_target(note, &target));
                let Some(moved) = moved else {
                    continue;
                };
                let remains_resolved = source_notes.iter().any(|candidate| {
                    !movable_ids.contains(candidate["id"].as_str().unwrap_or_default())
                        && transfer_note_matches_target(candidate, &target)
                });
                if !remains_resolved {
                    let note_path = moved["path"].as_str().unwrap_or_default();
                    let source_path = source_note["path"].as_str().unwrap_or_default();
                    let key = format!("{note_path}:incoming:{target}:{source_path}");
                    if impact_keys.insert(key) {
                        link_impacts.push(json!({
                            "notePath": note_path,
                            "direction": "incoming",
                            "target": target,
                            "sourcePath": source_path,
                            "sourceTitle": source_note["title"]
                        }));
                    }
                }
            }
        }
    }
    link_impacts.sort_by(|left, right| {
        (
            left["notePath"].as_str().unwrap_or_default(),
            left["direction"].as_str().unwrap_or_default(),
            left["sourcePath"].as_str().unwrap_or_default(),
            left["target"].as_str().unwrap_or_default(),
        )
            .cmp(&(
                right["notePath"].as_str().unwrap_or_default(),
                right["direction"].as_str().unwrap_or_default(),
                right["sourcePath"].as_str().unwrap_or_default(),
                right["target"].as_str().unwrap_or_default(),
            ))
    });
    let link_impact_count = link_impacts.len();
    if link_impact_count > 20 {
        blocked.push("連結影響超過單次確認上限 20 項，請縮小清單並先用 UI 檢視影響。".into());
    }
    link_impacts.truncate(20);
    Ok(json!({
        "source": source,
        "target": target,
        "mode": mode,
        "notes": selected,
        "conflicts": conflict_paths,
        "conflictVersions": conflicts,
        "blocked": blocked,
        "linkImpacts": link_impacts,
        "linkImpactCount": link_impact_count,
        "linkImpactsTruncated": link_impact_count > 20
    }))
}

fn execute_agent_transfer(
    connection: &Connection,
    source_workspace_id: &str,
    input: &Value,
    expected_plan: &Value,
) -> Result<Value, (u16, Value)> {
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    let plan = agent_transfer_plan(&transaction, source_workspace_id, input)?;
    if &plan != expected_plan {
        return Err(failure_value(
            409,
            "移轉清單、衝突或關聯在核准後已變更；沒有執行。",
        ));
    }
    if plan["blocked"]
        .as_array()
        .is_some_and(|blocked| !blocked.is_empty())
    {
        return Err(failure_value(
            409,
            "移轉有尚未解除的錨定／Wiki 限制；沒有執行。",
        ));
    }
    let mode = plan["mode"].as_str().unwrap_or("");
    let target_workspace_id = plan["target"]["id"].as_str().unwrap_or("");
    let conflicts = plan["conflicts"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|value| value.as_str().map(str::to_string))
        .collect::<std::collections::HashSet<_>>();
    let notes = plan["notes"].as_array().cloned().unwrap_or_default();
    let eligible = notes
        .iter()
        .filter(|note| !conflicts.contains(note["path"].as_str().unwrap_or("")))
        .collect::<Vec<_>>();
    let mut changed = Vec::new();
    let group = new_id("group");
    for note in &eligible {
        let note_id = note["id"].as_str().unwrap_or("");
        let expected_version = note["version"].as_i64().unwrap_or_default();
        let base_revision: String = transaction
            .query_row(
                "SELECT revision_id FROM notes WHERE id = ?1",
                [note_id],
                |row| row.get(0),
            )
            .map_err(database_error)?;
        if mode == "copy" {
            let current = note_row(&transaction, note_id)?
                .ok_or_else(|| failure_value(404, "來源筆記已不存在。"))?;
            let copy_id = new_id("note");
            let revision = new_id("rev");
            let copied = json!({ "id": copy_id, "workspace_id": target_workspace_id, "path": current.path,
                "title": current.value["title"], "body": current.value["body"], "version": 1, "embedding_status": "pending" });
            transaction.execute(
                "INSERT INTO notes(id,workspace_id,path,title,body,version,revision_id) VALUES(?1,?2,?3,?4,?5,1,?6)",
                params![copy_id, target_workspace_id, current.path, current.value["title"].as_str().unwrap_or(""), current.value["body"].as_str().unwrap_or(""), revision],
            ).map_err(note_insert_error)?;
            record_operation(
                &transaction,
                "note",
                &copy_id,
                target_workspace_id,
                None,
                &revision,
                &copied,
                Some(&group),
            )?;
            changed.push(json!({ "id": copy_id, "path": current.path, "mode": "copy" }));
        } else {
            let revision = new_id("rev");
            let next_version = expected_version + 1;
            transaction
                .execute(
                    "DELETE FROM note_tag_names WHERE workspace_id = ?1 AND note_id = ?2",
                    params![source_workspace_id, note_id],
                )
                .map_err(database_error)?;
            transaction
                .execute(
                    "DELETE FROM note_tag_tokens WHERE workspace_id = ?1 AND note_id = ?2",
                    params![source_workspace_id, note_id],
                )
                .map_err(database_error)?;
            transaction
                .execute(
                    "DELETE FROM note_tag_index WHERE workspace_id = ?1 AND note_id = ?2",
                    params![source_workspace_id, note_id],
                )
                .map_err(database_error)?;
            let rows = transaction.execute(
                "UPDATE notes SET workspace_id = ?1, version = ?2, revision_id = ?3, embedding_status = 'pending',
                    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?4 AND workspace_id = ?5 AND version = ?6",
                params![target_workspace_id, next_version, revision, note_id, source_workspace_id, expected_version],
            ).map_err(note_update_error)?;
            if rows != 1 {
                return Err(failure_value(409, "來源筆記版本已變更；移轉交易回復。"));
            }
            let updated = note_row(&transaction, note_id)?
                .ok_or_else(|| failure_value(404, "移轉後找不到筆記。"))?;
            record_operation(
                &transaction,
                "note",
                note_id,
                target_workspace_id,
                Some(&base_revision),
                &revision,
                &updated.value,
                Some(&group),
            )?;
            if let Some(anchor) = note["anchor"].as_object() {
                let conversation_id = anchor.get("id").and_then(Value::as_str).unwrap_or("");
                let base: String = transaction
                    .query_row(
                        "SELECT revision_id FROM conversations WHERE id = ?1",
                        [conversation_id],
                        |row| row.get(0),
                    )
                    .map_err(database_error)?;
                let conversation_revision = new_id("rev");
                let changed = transaction.execute(
                    "UPDATE conversations SET workspace_id = ?1, revision_id = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                     WHERE id = ?3 AND workspace_id = ?4 AND note_id = ?5",
                    params![target_workspace_id, conversation_revision, conversation_id, source_workspace_id, note_id],
                ).map_err(database_error)?;
                if changed != 1 {
                    return Err(failure_value(409, "錨定對話已變更；移轉交易回復。"));
                }
                let moved_conversation = conversation_by_id(&transaction, conversation_id)?
                    .ok_or_else(|| failure_value(404, "找不到錨定對話。"))?;
                record_operation(
                    &transaction,
                    "conversation",
                    conversation_id,
                    target_workspace_id,
                    Some(&base),
                    &conversation_revision,
                    &moved_conversation,
                    Some(&group),
                )?;
            }
            changed.push(json!({ "id": note_id, "path": note["path"], "mode": "move" }));
        }
    }
    invalidate_tag_page_index(&transaction, source_workspace_id)?;
    invalidate_tag_page_index(&transaction, target_workspace_id)?;
    transaction.commit().map_err(database_error)?;
    Ok(json!({
        "mode": mode,
        "moved": if mode == "move" { changed.clone() } else { Vec::new() },
        "copied": if mode == "copy" { changed } else { Vec::new() },
        "skippedConflicts": conflicts,
        "failedPaths": []
    }))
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

fn invalidate_tag_page_index(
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

fn record_tag_operation(
    tx: &Transaction<'_>,
    id: &str,
    workspace: &str,
    value: &Value,
) -> Result<(), (u16, Value)> {
    record_grouped_tag(tx, id, workspace, value, None)
}

fn record_grouped_tag(
    tx: &Transaction<'_>,
    id: &str,
    workspace: &str,
    value: &Value,
    group: Option<&str>,
) -> Result<(), (u16, Value)> {
    let base: Option<String> = tx.query_row(
        "SELECT revision_id FROM tag_pages WHERE workspace_id = ?1 AND id = ?2 AND version = ?3",
        params![workspace, id, value["version"].as_i64()],
        |row| row.get(0),
    ).map_err(database_error)?;
    let revision = new_id("rev");
    tx.execute(
        "UPDATE tag_pages SET revision_id = ?1 WHERE workspace_id = ?2 AND id = ?3",
        params![revision, workspace, id],
    ).map_err(database_error)?;
    let mut payload = value.clone();
    if let Some(fields) = payload.as_object_mut() {
        fields.remove("use_count");
    }
    record_operation(tx, "tag", id, workspace, base.as_deref(), &revision, &payload, group)
}

fn record_operation(
    transaction: &Transaction<'_>,
    resource_type: &str,
    resource_id: &str,
    scope_id: &str,
    base_revision_id: Option<&str>,
    revision_id: &str,
    payload: &Value,
    group: Option<&str>,
) -> Result<(), (u16, Value)> {
    let payload =
        serde_json::to_string(payload).map_err(|_| failure_value(500, "無法序列化本機資料。"))?;
    transaction.execute(
        "INSERT INTO sync_outbox(op_id, resource_type, resource_id, scope_id, base_revision_id, new_revision_id, payload_json, group_id)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![new_id("op"), resource_type, resource_id, scope_id, base_revision_id, revision_id, payload, group],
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
        let dataset_id;
        let assert_search = |store: &LocalStore, workspace: &str, note: &str| {
            let hits = store.request(
                &format!("/api/workspaces/{workspace}/search?q=offline%20marker"),
                "GET",
                None,
            );
            assert_eq!(hits.status, 200);
            assert_eq!(hits.body["results"].as_array().unwrap().len(), 1);
            assert_eq!(hits.body["results"][0]["id"], note);
            assert_eq!(
                hits.body["results"][0]["excerpt"],
                "# First\noffline marker"
            );
        };
        let workspace_id;
        let other_workspace_id;
        let note_id;
        let conversation_id;
        {
            let store = LocalStore::open(&path).unwrap();
            let initial = store.request("/api/bootstrap", "GET", None);
            assert_eq!(initial.status, 200);
            assert_eq!(initial.body["workspaces"], json!([]));
            dataset_id = initial.body["identity"]["datasetId"]
                .as_str()
                .unwrap()
                .to_owned();
            for provider in ["openrouter", "tavily"] {
                assert_eq!(
                    initial.body["settings"]["credentials"][provider]["configured"],
                    false
                );
            }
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
            let note_body = json!({ "workspaceId": workspace_id, "path": "ideas/first.md", "body": "# First\noffline marker" }).to_string();
            let note = store.request("/api/notes", "POST", Some(&note_body));
            assert_eq!(note.status, 200);
            note_id = note.body["note"]["id"].as_str().unwrap().to_owned();
            assert_search(&store, &workspace_id, &note_id);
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
            let restored = store.request("/api/bootstrap", "GET", None);
            assert_eq!(restored.status, 200);
            assert_eq!(restored.body["identity"]["datasetId"], dataset_id);
            assert!(
                restored.body["workspaces"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|workspace| workspace["id"] == workspace_id)
            );
            assert_search(&store, &workspace_id, &note_id);
            let notes = store.request(
                &format!("/api/workspaces/{workspace_id}/notes"),
                "GET",
                None,
            );
            assert_eq!(notes.status, 200);
            assert_eq!(notes.body["notes"][0]["id"], note_id);
            assert_eq!(notes.body["notes"][0]["body"], "# First\noffline marker");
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
    fn conversation_history_pages_selected_variants_and_exports_raw_data() {
        let path = std::env::temp_dir().join(format!("impeller-chat-{}.sqlite", Uuid::new_v4()));
        let store = LocalStore::open(&path).unwrap();
        let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Chats"}"#));
        let workspace_id = workspace.body["workspace"]["id"].as_str().unwrap();
        let conversation = store.request(
            "/api/conversations",
            "POST",
            Some(&json!({ "workspaceId": workspace_id }).to_string()),
        );
        let conversation_id = conversation.body["conversation"]["id"].as_str().unwrap();
        let other_workspace = store.request(
            "/api/workspaces",
            "POST",
            Some(r#"{"name":"Other chats"}"#),
        );
        let other_workspace_id = other_workspace.body["workspace"]["id"].as_str().unwrap();
        let other_conversation = store.request(
            "/api/conversations",
            "POST",
            Some(&json!({ "workspaceId": other_workspace_id }).to_string()),
        );
        let other_conversation_id = other_conversation.body["conversation"]["id"].as_str().unwrap();
        {
            let connection = store.connection.lock().unwrap();
            for index in 1..=21 {
                let user_id = format!("user-{index:03}");
                let answer_id = format!("answer-{index:03}");
                let created_at = format!("2026-01-01T00:{index:02}:00Z");
                connection.execute(
                    "INSERT INTO messages(id, conversation_id, role, content, selected_reply_id, created_at)
                     VALUES(?1, ?2, 'user', ?3, ?4, ?5)",
                    params![user_id, conversation_id, format!("question-{index}"), answer_id, created_at],
                ).unwrap();
                connection.execute(
                    "INSERT INTO messages(id, conversation_id, role, content, reasoning, reply_to_message_id, created_at)
                     VALUES(?1, ?2, 'assistant', ?3, 'hidden reasoning', ?4, ?5)",
                    params![answer_id, conversation_id, format!("answer-{index}"), user_id, created_at],
                ).unwrap();
            }
            connection.execute(
                "INSERT INTO messages(id, conversation_id, role, content, reply_to_message_id, created_at)
                 VALUES('answer-021-alt', ?1, 'assistant', 'alternate answer', 'user-021', '2026-01-01T00:21:01Z')",
                [conversation_id],
            ).unwrap();
            connection.execute(
                "INSERT INTO ai_calls(id, conversation_id, call_type, provider, model, usage_status, cost_source)
                 VALUES('call-1', ?1, 'chat', 'openrouter', 'test-model', 'unavailable', 'unavailable')",
                [conversation_id],
            ).unwrap();
            connection.execute(
                "INSERT INTO messages(id, conversation_id, role, content)
                 VALUES('other-message', ?1, 'user', 'other workspace')",
                [other_conversation_id],
            ).unwrap();
            connection.execute(
                "INSERT INTO ai_calls(id, conversation_id, call_type, provider, model, usage_status, cost_source)
                 VALUES('other-call', ?1, 'chat', 'openrouter', 'test-model', 'unavailable', 'unavailable')",
                [other_conversation_id],
            ).unwrap();
        }

        let latest = store.request(
            &format!("/api/conversations/{conversation_id}"),
            "GET",
            None,
        );
        assert_eq!(latest.status, 200);
        assert_eq!(latest.body["messages"].as_array().unwrap().len(), 40);
        assert_eq!(latest.body["messages"][0]["id"], "user-002");
        assert_eq!(
            latest.body["messages"].as_array().unwrap().last().unwrap()["id"],
            "answer-021"
        );
        assert_eq!(
            latest.body["messages"].as_array().unwrap().last().unwrap()["variants"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert!(
            latest.body["messages"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()
                .get("reasoning")
                .is_none()
        );
        assert_eq!(latest.body["page"]["hasOlder"], true);

        let cursor = latest.body["page"]["olderCursor"].as_str().unwrap();
        let older = store.request(
            &format!("/api/conversations/{conversation_id}?before={cursor}"),
            "GET",
            None,
        );
        assert_eq!(older.body["messages"].as_array().unwrap().len(), 2);
        assert_eq!(older.body["messages"][0]["id"], "user-001");
        assert_eq!(older.body["page"]["hasOlder"], false);
        assert_eq!(
            store
                .request(
                    &format!("/api/conversations/{conversation_id}?before=invalid"),
                    "GET",
                    None
                )
                .status,
            400
        );

        let exported = store.request(
            &format!("/api/conversations/{conversation_id}/export?format=json"),
            "GET",
            None,
        );
        assert_eq!(exported.status, 200);
        assert_eq!(exported.body["conversations"].as_array().unwrap().len(), 1);
        assert_eq!(exported.body["messages"].as_array().unwrap().len(), 43);
        assert_eq!(
            exported.body["messages"][0]["reasoning"],
            "hidden reasoning"
        );
        assert_eq!(exported.body["aiCalls"][0]["id"], "call-1");
        let workspace_export = store.request(
            &format!("/api/workspaces/{workspace_id}/chats.json"),
            "GET",
            None,
        );
        assert_eq!(workspace_export.status, 200);
        for key in ["conversations", "messages", "aiCalls"] {
            assert_eq!(
                workspace_export.body[key].as_array().unwrap().len(),
                exported.body[key].as_array().unwrap().len()
            );
        }
        assert_eq!(
            workspace_export.body["conversations"][0]["id"],
            conversation_id
        );
        assert_eq!(workspace_export.body["messages"], exported.body["messages"]);
        assert_eq!(workspace_export.body["aiCalls"][0]["id"], "call-1");
        assert_eq!(
            store
                .request(
                    &format!("/api/conversations/{conversation_id}/export?format=csv"),
                    "GET",
                    None
                )
                .status,
            400
        );

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(path.with_extension("sqlite-wal"));
        let _ = fs::remove_file(path.with_extension("sqlite-shm"));
    }

    #[test]
    fn ai_preferences_persist_validate_and_seed_new_conversations() {
        let path =
            std::env::temp_dir().join(format!("impeller-settings-{}.sqlite", Uuid::new_v4()));
        let store = LocalStore::open(&path).unwrap();
        let initial = store.request("/api/settings", "GET", None);
        assert_eq!(initial.status, 200);
        assert_eq!(
            initial.body["preferences"]["defaultModel"],
            "openai/gpt-4o-mini"
        );
        assert_eq!(
            initial.body["credentials"]["openrouter"]["configured"],
            false
        );

        let preferences = json!({
            "defaultModel": "provider/model:free", "notesEnabled": true, "webEnabled": false,
            "temperature": 0.8, "maxTokens": 4096, "maxToolCalls": 9,
            "systemInstructions": "先說明已知與未知。"
        });
        let saved = store.request("/api/settings", "PATCH", Some(&preferences.to_string()));
        assert_eq!(saved.status, 200);
        assert_eq!(saved.body["preferences"], preferences);
        assert_eq!(
            store.request("/api/bootstrap", "GET", None).body["settings"]["preferences"],
            preferences
        );

        let mut invalid = preferences.as_object().unwrap().clone();
        invalid.insert("maxToolCalls".into(), json!(11));
        assert_eq!(
            store
                .request(
                    "/api/settings",
                    "PATCH",
                    Some(&Value::Object(invalid).to_string())
                )
                .status,
            400
        );
        assert_eq!(
            store.request("/api/settings", "GET", None).body["preferences"],
            preferences
        );
        drop(store);
        let store = LocalStore::open(&path).unwrap();
        assert_eq!(
            store.request("/api/settings", "GET", None).body["preferences"],
            preferences
        );

        let rejected_secret = store.request(
            "/api/settings/credentials/openrouter",
            "POST",
            Some(r#"{"key":"never-store-this-key"}"#),
        );
        assert_eq!(rejected_secret.status, 503);
        assert!(
            !rejected_secret
                .body
                .to_string()
                .contains("never-store-this-key")
        );

        let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Preferences"}"#));
        let workspace_id = workspace.body["workspace"]["id"].as_str().unwrap();
        let conversation = store.request(
            "/api/conversations",
            "POST",
            Some(&json!({ "workspaceId": workspace_id }).to_string()),
        );
        assert_eq!(
            conversation.body["conversation"]["model"],
            "provider/model:free"
        );
        assert_eq!(conversation.body["conversation"]["notes_enabled"], 1);

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(path.with_extension("sqlite-wal"));
        let _ = fs::remove_file(path.with_extension("sqlite-shm"));
    }

    fn deletion_fixture() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
        migrate(&db).unwrap();
        db.execute_batch("INSERT INTO workspaces(id,name,revision_id) VALUES ('w','Test','rw'),('other','Keep','keep');
            INSERT INTO notes(id,workspace_id,path,title,body,version,revision_id) VALUES
              ('n','w','Target.md','Target','private',2,'rn'),
              ('s','w','Source.md','Source','[[Target]]',1,'rs');
            INSERT INTO conversations(id,workspace_id,note_id,model,revision_id) VALUES ('c','w','n','test','rc');
            INSERT INTO messages(id,conversation_id,role,content,is_control,revision_id) VALUES
              ('m','c','user','private',0,'rm'),('x','c','user','control',1,NULL);
            INSERT INTO tag_pages(id,workspace_id,name,revision_id) VALUES ('t','w','Test','rt');
            CREATE TEMP TRIGGER reject_delete BEFORE INSERT ON sync_outbox
              WHEN NEW.resource_type IN ('note','workspace') AND NEW.resource_id IN ('n','w')
                AND NOT EXISTS(SELECT 1 FROM notes WHERE id='n')
              BEGIN SELECT RAISE(ABORT,'reject tombstone'); END;").unwrap();
        db
    }

    #[test]
    fn sync_delete_note_checks_redirect_and_detaches_atomically() {
        let db = deletion_fixture();
        let delete = || route(&db, "/api/notes/n", "DELETE", Some(r#"{"approved":true}"#), false);
        db.execute("INSERT INTO notes(id,workspace_id,path,title,body,version,revision_id)
            VALUES ('r','w','Redirect.md','Redirect',?1,1,'rr')", ["---\naliases: [Target]\n---\n"]).unwrap();
        let (status, error) = delete().unwrap_err();
        assert_eq!(status, 409);
        assert_eq!(error["affectedLinks"][0]["status"], "redirected");
        db.execute("DELETE FROM notes WHERE id='r'", []).unwrap();
        assert_eq!(delete().unwrap_err().0, 500);
        assert_eq!(conversation_revision(&db, "c").unwrap(), "rc");
        assert!(conversation_for_note(&db, "n").unwrap().is_some());
        assert_eq!(db.query_row("SELECT count(*) FROM sync_outbox", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        db.execute_batch("DROP TRIGGER reject_delete").unwrap();
        assert_eq!(delete().unwrap(), json!({"ok":true}));
        assert_eq!(delete().unwrap_err().0, 404);
        db.query_row("SELECT 1 FROM sync_outbox n JOIN sync_outbox a USING(group_id)
            JOIN conversations c ON c.id=a.resource_id JOIN messages m ON m.conversation_id=c.id
            WHERE n.resource_id='n' AND n.base_revision_id='rn' AND n.payload_json='{\"deleted\":true}'
              AND a.base_revision_id='rc' AND a.new_revision_id=c.revision_id AND c.revision_id!='rc'
              AND c.note_id IS NULL AND json_type(a.payload_json,'$.note_id')='null' AND m.id='m'",
            [], |_| Ok(())).unwrap();
    }

    #[test]
    fn sync_delete_workspace_rolls_back_cascade_and_groups_revisions() {
        let db = deletion_fixture();
        let delete = || route(&db, "/api/workspaces/w", "DELETE", None, false);
        let count = |sql: &str| db.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(delete().unwrap_err().0, 500);
        assert_eq!(count("SELECT count(*) FROM messages"), 2);
        assert_eq!(count("SELECT count(*) FROM sync_outbox"), 0);
        db.execute_batch("DROP TRIGGER reject_delete").unwrap();
        assert_eq!(delete().unwrap(), json!({"ok":true}));
        assert_eq!(delete().unwrap_err().0, 404);
        workspace_exists(&db, "other").unwrap();
        for table in ["messages", "conversations", "notes", "tag_pages"] {
            assert_eq!(count(&format!("SELECT count(*) FROM {table}")), 0);
        }
        assert_eq!(count("SELECT count(*) FROM sync_outbox"), 6);
        assert_eq!(count("SELECT count(DISTINCT group_id) FROM sync_outbox"), 1);
        assert_eq!(count("SELECT count(DISTINCT new_revision_id) FROM sync_outbox
            WHERE group_id IS NOT NULL AND base_revision_id='r'||resource_id AND new_revision_id!=base_revision_id
              AND scope_id=CASE WHEN resource_type='message' THEN 'c' ELSE 'w' END
              AND payload_json='{\"deleted\":true}'"), 6);
    }

    #[test]
    fn sync_message_migration_preserves_links_and_excludes_control() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE messages(id TEXT PRIMARY KEY,conversation_id,role,content,created_at,
                sources,reply_to_message_id,selected_reply_id,is_control);
             CREATE TABLE sync_outbox(op_id TEXT PRIMARY KEY,resource_type,resource_id,scope_id,
                base_revision_id,new_revision_id,payload_json);
             INSERT INTO messages VALUES
                ('u','c','user','question','1','[]',NULL,'a',0),
                ('a','c','assistant','answer','2','[1]','u',NULL,0),
                ('x','c','user','internal','3','[]',NULL,NULL,1);
             ALTER TABLE messages ADD COLUMN reasoning;
             ALTER TABLE messages ADD COLUMN tool_events_json;
             ALTER TABLE messages ADD COLUMN timeline_json;
             ALTER TABLE messages ADD COLUMN proposal_json;
             CREATE TABLE ai_preferences(id,default_model,notes_enabled,web_enabled,temperature,
                max_tokens,max_tool_calls,system_instructions);
             CREATE TABLE ai_calls(id,conversation_id,message_id,call_type,provider,model,input_tokens,
                output_tokens,cached_tokens,cost_usd,input_price_per_million,output_price_per_million,
                usage_status,cost_source,created_at);
             INSERT INTO ai_preferences(id,default_model) VALUES(1,'test/model');
             INSERT INTO ai_calls(id,conversation_id,message_id,cost_usd) VALUES('event','c','a',0.123);
             PRAGMA user_version=9;",
        ).unwrap();
        db.execute("UPDATE ai_calls SET conversation_id='wrong'", []).unwrap();
        assert!(migrate(&db).is_err());
        db.query_row("SELECT 1 FROM pragma_user_version WHERE user_version=10", [], |_| Ok(())).unwrap();
        db.execute("UPDATE ai_calls SET conversation_id='c'", []).unwrap();
        migrate(&db).unwrap();
        migrate(&db).unwrap();
        let counts: (i64,i64,i64) = db.query_row(
            "SELECT count(*),count(DISTINCT group_id),sum(m.revision_id=o.new_revision_id)
             FROM sync_outbox o JOIN messages m ON m.id=o.resource_id WHERE scope_id='c'",
            [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
        ).unwrap();
        assert_eq!(counts, (2,1,2));
        let selected: String = db.query_row(
            "SELECT json_extract(payload_json,'$.selected_reply_id') FROM sync_outbox WHERE resource_id='u'",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(selected, "a");
        db.query_row("SELECT 1 FROM sync_outbox o JOIN ai_calls a ON o.new_revision_id=a.revision_id
            WHERE o.resource_id='event' AND json_extract(payload_json,'$.cost_usd')=0.123
            AND (SELECT count(*) FROM sync_outbox)=4", [], |_| Ok(())).unwrap();
    }

    #[test]
    fn sync_history_preferences_and_usage_are_atomic() {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let usage = ChatUsage { call_id: "event".into(), input_tokens: Some(12), ..Default::default() };
        let mut prefs = store.request("/api/settings", "GET", None).body["preferences"].clone();
        prefs["apiKey"] = json!("SENSITIVE");
        store.connection.lock().unwrap().execute_batch(
            "CREATE TEMP TRIGGER reject_history BEFORE INSERT ON sync_outbox
                BEGIN SELECT RAISE(ABORT,'reject'); END;").unwrap();
        assert_ne!(store.request("/api/settings", "PATCH", Some(&prefs.to_string())).status, 200);
        assert!(store.record_openrouter_usage(None, "test/model", "embedding", &usage).is_err());
        {
            let db = store.connection.lock().unwrap();
            db.query_row("SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM ai_preferences)
                AND NOT EXISTS(SELECT 1 FROM ai_calls)", [], |_| Ok(())).unwrap();
            db.execute_batch("DROP TRIGGER reject_history").unwrap();
        }
        for n in [100, 200] {
            prefs["maxTokens"] = json!(n);
            assert_eq!(store.request("/api/settings", "PATCH", Some(&prefs.to_string())).status, 200);
        }
        for _ in 0..2 {
            store.record_openrouter_usage(None, "test/model", "embedding", &usage).unwrap();
        }
        let db = store.connection.lock().unwrap();
        db.query_row("SELECT 1 FROM sync_outbox a JOIN sync_outbox b ON a.new_revision_id=b.base_revision_id
            JOIN ai_preferences p ON p.revision_id=b.new_revision_id
            WHERE json_extract(b.payload_json,'$.max_tokens')=200
            AND NOT EXISTS(SELECT 1 FROM sync_outbox WHERE payload_json LIKE '%SENSITIVE%')
            AND (SELECT count(*) FROM sync_outbox WHERE resource_type='ai_call')=1",
            [], |_| Ok(())).unwrap();
    }

    #[test]
    fn sync_history_links_unlinks_and_deletes() {
        for workspace in [true, false] {
            let store = LocalStore::open(Path::new(":memory:")).unwrap();
            let w = store.request("/api/workspaces", "POST", Some(r#"{"name":"Chat"}"#));
            let wid = w.body["workspace"]["id"].as_str().unwrap();
            let c = store.request("/api/conversations", "POST",
                Some(&json!({"workspaceId":wid}).to_string()));
            let cid = c.body["conversation"]["id"].as_str().unwrap();
            assert_eq!(store.prepare_chat(cid, "u", "question", None).status, 200);
            let usage = ChatUsage { call_id: "event".into(), ..Default::default() };
            store.record_chat_usage(cid, "test/model", "chat", &usage).unwrap();
            let metadata = json!({
                "sources":[{"noteId":"note","token":"SENSITIVE"}],
                "toolEvents":[{"id":"ok","status":"完成","approval":"SENSITIVE"},
                    {"id":"wait","status":"等待操作確認","detail":"SENSITIVE"}],
                "timeline":[{"type":"tool","toolId":"ok"},{"type":"tool","toolId":"wait"}],
                "proposal":{"body":"draft","apiKey":"SENSITIVE"}
            });
            assert_eq!(store.complete_chat(cid, "u", "a", "answer", "test/model", None,
                &["event".into()], &metadata).status, 200);
            let db = store.connection.lock().unwrap();
            db.query_row("SELECT 1 FROM sync_outbox a JOIN sync_outbox m USING(group_id)
                WHERE a.resource_id='event' AND json_extract(a.payload_json,'$.message_id')='a'
                AND m.resource_id='a' AND m.payload_json NOT LIKE '%SENSITIVE%'
                AND json_array_length(m.payload_json,'$.timeline')=1
                AND json_extract(m.payload_json,'$.proposal.body')='draft'
                AND json_extract(m.payload_json,'$.sources[0].noteId')='note'", [], |_| Ok(())).unwrap();
            rollback_user_message(&db, cid, "u").unwrap();
            db.query_row("SELECT 1 FROM ai_calls a JOIN sync_outbox o ON a.revision_id=o.new_revision_id
                WHERE a.message_id IS NULL AND json_type(o.payload_json,'$.message_id')='null'
                AND o.base_revision_id IS NOT NULL", [], |_| Ok(())).unwrap();
            if workspace {
                delete_workspace(&db, wid).unwrap();
            } else {
                delete_conversation(&db, cid).unwrap();
            }
            db.query_row("SELECT 1 FROM sync_outbox a JOIN sync_outbox c USING(group_id)
                WHERE a.resource_id='event' AND c.resource_type='conversation'
                AND json_extract(a.payload_json,'$.deleted')=1
                AND (SELECT count(*) FROM sync_outbox WHERE resource_id='event')=4
                AND NOT EXISTS(SELECT 1 FROM ai_calls)", [], |_| Ok(())).unwrap();
        }
    }

    #[test]
    fn sync_message_groups_revisions_and_rolls_back_failures() {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let w = store.request("/api/workspaces", "POST", Some(r#"{"name":"Chat"}"#));
        let c = store.request("/api/conversations", "POST",
            Some(&json!({"workspaceId":w.body["workspace"]["id"]}).to_string()));
        let cid = c.body["conversation"]["id"].as_str().unwrap();
        assert_eq!(store.prepare_chat(cid, "u1", "question", None).status, 200);
        for id in ["a1", "a2"] {
            let result = store.complete_chat(cid, "u1", id, "answer", "openai/test-model",
                None, &[], &json!({"sources":[{"path":"source.md"}],
                    "proposal":{"internal":true},"toolEvents":["internal"],"timeline":["internal"]}));
            assert_eq!(result.status, 200);
        }
        assert_eq!(store.prepare_chat(cid, "u2", "next", None).status, 200);
        assert_eq!(store.complete_chat(cid, "u2", "a3", "answer", "openai/test-model",
            None, &[], &Value::Null).status, 200);
        let db = store.connection.lock().unwrap();
        select_answer_variant(&db, cid, "u1", Some(r#"{"answerId":"a1"}"#)).unwrap();
        let count = |sql: &str| db.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(count("SELECT count(*) FROM sync_outbox WHERE resource_type='message'"), 9);
        assert_eq!(count("SELECT count(*) FROM sync_outbox WHERE payload_json LIKE '%internal%'"), 0);
        assert_eq!(count("SELECT count(*) FROM sync_outbox a JOIN sync_outbox u USING(group_id)
            WHERE a.resource_id='a1' AND u.resource_id='u1'
            AND json_extract(a.payload_json,'$.sources[0].path')='source.md'
            AND json_extract(u.payload_json,'$.selected_reply_id')='a1'"), 1);
        db.execute_batch("CREATE TEMP TRIGGER reject_edit BEFORE INSERT ON sync_outbox
            WHEN NEW.resource_id='u1' BEGIN SELECT RAISE(ABORT,'failure'); END;").unwrap();
        assert!(mutate_user_message(&db, cid, "u1", Some("edited")).is_err());
        assert_eq!(count("SELECT count(*) FROM messages"), 5);
        assert_eq!(count("SELECT count(*) FROM messages WHERE content='question' AND selected_reply_id='a1'"), 1);
        assert_eq!(count("SELECT count(*) FROM sync_outbox WHERE resource_type='message'"), 9);
        db.execute_batch("DROP TRIGGER reject_edit").unwrap();
        mutate_user_message(&db, cid, "u1", Some("edited")).unwrap();
        assert_eq!(count("SELECT count(*) FROM messages"), 1);
        assert_eq!(count("SELECT count(*) FROM sync_outbox WHERE group_id=(
            SELECT group_id FROM sync_outbox WHERE json_extract(payload_json,'$.content')='edited')
            AND payload_json='{\"deleted\":true}'"), 4);
        drop(db);
        assert_eq!(store.complete_chat(cid, "u1", "a4", "answer", "openai/test-model",
            None, &[], &Value::Null).status, 200);
        let db = store.connection.lock().unwrap();
        rollback_user_message(&db, cid, "u1").unwrap();
        assert!(db.query_row("SELECT content='edited' AND selected_reply_id IS NULL FROM messages WHERE id='u1'",
            [], |r| r.get::<_, bool>(0)).unwrap());
        delete_conversation(&db, cid).unwrap();
        let deleted: i64 = db.query_row("SELECT count(*) FROM sync_outbox WHERE group_id=(
            SELECT group_id FROM sync_outbox WHERE resource_type='conversation'
            AND json_extract(payload_json,'$.deleted')=1) AND payload_json='{\"deleted\":true}'",
            [], |r| r.get(0)).unwrap();
        assert_eq!(deleted, 2);
        let broken: i64 = db.query_row("SELECT count(*) FROM (
            SELECT base_revision_id,lag(new_revision_id) OVER(PARTITION BY resource_id ORDER BY rowid) AS prev
            FROM sync_outbox WHERE resource_type='message') WHERE base_revision_id IS NOT prev",
            [], |r| r.get(0)).unwrap();
        assert_eq!(broken, 0);
    }

    #[test]
    fn native_chat_persists_selected_answers_and_checks_web_credentials() {
        let path = std::env::temp_dir().join(format!("impeller-chat-{}.sqlite", Uuid::new_v4()));
        let store = LocalStore::open(&path).unwrap();
        let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Chat"}"#));
        let workspace_id = workspace.body["workspace"]["id"].as_str().unwrap();
        let conversation = store.request(
            "/api/conversations",
            "POST",
            Some(&json!({ "workspaceId": workspace_id, "model": "openai/test-model" }).to_string()),
        );
        let conversation_id = conversation.body["conversation"]["id"].as_str().unwrap();

        let prepared = store.prepare_chat(conversation_id, "request-1", "first question", None);
        assert_eq!(prepared.status, 200);
        assert_eq!(prepared.body["messages"].as_array().unwrap().len(), 1);
        let first = store.complete_chat(
            conversation_id,
            "request-1",
            "answer-1",
            "first answer",
            "openai/test-model",
            Some(&ChatUsage {
                input_tokens: Some(10),
                output_tokens: Some(4),
                ..ChatUsage::default()
            }),
            &[],
            &Value::Null,
        );
        assert_eq!(first.status, 200);
        assert_eq!(first.body["usage"]["input_tokens"], 10);

        let retry = store.prepare_chat(
            conversation_id,
            "request-2",
            "first question",
            Some("request-1"),
        );
        assert_eq!(retry.status, 200);
        assert_eq!(retry.body["targetMessageId"], "request-1");
        let second = store.complete_chat(
            conversation_id,
            "request-1",
            "answer-2",
            "second answer",
            "openai/test-model",
            Some(&ChatUsage {
                call_id: "request-2".into(),
                ..ChatUsage::default()
            }),
            &[],
            &Value::Null,
        );
        assert_eq!(second.status, 200);
        let duplicate_retry = store.prepare_chat(
            conversation_id,
            "request-2",
            "first question",
            Some("request-1"),
        );
        assert_eq!(duplicate_retry.status, 409);
        let history = store.request(
            &format!("/api/conversations/{conversation_id}"),
            "GET",
            None,
        );
        assert_eq!(history.body["messages"].as_array().unwrap().len(), 2);
        assert_eq!(history.body["messages"][0]["selected_reply_id"], "answer-2");
        assert_eq!(history.body["usage"].as_array().unwrap().len(), 2);

        let tool_conversation = store.request_with_web(
            "/api/conversations",
            "POST",
            Some(&json!({ "workspaceId": workspace_id, "webEnabled": true }).to_string()),
            true,
        );
        let tool_conversation_id = tool_conversation.body["conversation"]["id"]
            .as_str()
            .unwrap();
        let blocked = store.prepare_chat(
            tool_conversation_id,
            "request-tool",
            "search my notes",
            None,
        );
        assert_eq!(blocked.status, 503);
        assert!(blocked.body["error"].as_str().unwrap().contains("Tavily"));
        let tool_history = store.request(
            &format!("/api/conversations/{tool_conversation_id}"),
            "GET",
            None,
        );
        assert!(tool_history.body["messages"].as_array().unwrap().is_empty());
        let ready = store.prepare_chat_with_web(
            tool_conversation_id, "request-tool", "search the web", None, true,
        );
        assert_eq!(ready.status, 200);
        assert_eq!(ready.body["conversation"]["web_enabled"], 1);
        let model = ready.body["conversation"]["model"].as_str().unwrap();
        assert!(store.permits_web_query(tool_conversation_id, "request-tool", "search the web", model));
        assert!(!store.permits_web_query(tool_conversation_id, "request-tool", "other", model));

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(path.with_extension("sqlite-wal"));
        let _ = fs::remove_file(path.with_extension("sqlite-shm"));
    }

    #[test]
    fn native_agent_approval_is_bound_expiring_and_single_use() {
        let path =
            std::env::temp_dir().join(format!("impeller-approval-{}.sqlite", Uuid::new_v4()));
        let store = LocalStore::open(&path).unwrap();
        let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Approval"}"#));
        let workspace_id = workspace.body["workspace"]["id"].as_str().unwrap();
        let conversation = store.request(
            "/api/conversations",
            "POST",
            Some(&json!({ "workspaceId": workspace_id }).to_string()),
        );
        let conversation_id = conversation.body["conversation"]["id"].as_str().unwrap();
        let prepared =
            store.prepare_chat(conversation_id, "request-approval", "create a note", None);
        assert_eq!(prepared.status, 200);
        let paused = store
            .pause_agent_run(
                conversation_id,
                "request-approval",
                "request-approval",
                0,
                &json!({ "toolCallId": "tool-1", "arguments": "{}" }),
                "action",
                "tool-1",
                "create_note",
                Some("notes"),
                &"a".repeat(64),
                &json!({ "actionId": "notes.create", "label": "建立筆記" }),
                2000,
            )
            .unwrap();
        let token = paused["token"].as_str().unwrap();
        assert!(
            store
                .decide_agent_approval(
                    token,
                    "other-conversation",
                    "request-approval",
                    "request-approval",
                    "approved",
                    1000
                )
                .unwrap()
                .is_none()
        );
        let decision = store
            .decide_agent_approval(
                token,
                conversation_id,
                "request-approval",
                "request-approval",
                "approved",
                1000,
            )
            .unwrap()
            .unwrap();
        assert_eq!(decision["payload"]["actionId"], "notes.create");
        assert!(
            store
                .consume_agent_approval(token, "approved", 1500)
                .unwrap()
        );
        assert!(
            !store
                .consume_agent_approval(token, "approved", 1500)
                .unwrap()
        );
        assert!(
            store
                .decide_agent_approval(
                    token,
                    conversation_id,
                    "request-approval",
                    "request-approval",
                    "approved",
                    1500
                )
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .decide_agent_approval(
                    token,
                    conversation_id,
                    "request-approval",
                    "request-approval",
                    "approved",
                    3000
                )
                .unwrap()
                .is_none()
        );

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(path.with_extension("sqlite-wal"));
        let _ = fs::remove_file(path.with_extension("sqlite-shm"));
    }

    #[test]
    fn wiki_save_rechecks_membership_inside_transaction() {
        let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Wiki"}"#));
        let id = &workspace.body["workspace"]["id"];
        let create = |path: &str| {
            let result = store.request(
                "/api/notes",
                "POST",
                Some(&json!({"workspaceId":id,"path":path,"body":"Original"}).to_string()),
            );
            assert_eq!(result.status, 200);
            result.body["note"].clone()
        };
        let target = create("A.md");
        let url = format!("/api/notes/{}", target["id"].as_str().unwrap());
        let save =
            |workspace: &Value, members: Value| {
                store.request(
                &url,
                "PUT",
                Some(&json!({"workspaceId":workspace,"version":target["version"],"path":"New.md",
                    "body":"Updated","wikiMembership":members}).to_string()),
            )
            };
        let source = create("B.md");
        let before = json!([
            [target["id"], target["version"]],
            [source["id"], source["version"]]
        ]);
        let changed = store.request(
            &format!("/api/notes/{}", source["id"].as_str().unwrap()),
            "PUT",
            Some(&json!({"body":"[[A]]","version":source["version"]}).to_string()),
        );
        assert_eq!(changed.status, 200);
        let pending = || -> i64 {
            store
                .connection
                .lock()
                .unwrap()
                .query_row("SELECT count(*) FROM sync_outbox", [], |row| row.get(0))
                .unwrap()
        };
        let count = pending();
        let current = json!([
            [target["id"], target["version"]],
            [source["id"], changed.body["note"]["version"]]
        ]);
        for mut input in [
            json!({"path":"New.md","body":"Original"}),
            json!({"body":"\u{feff}---\r\naliases: [B]\r\n---\r\nOriginal"}),
        ] {
            input["version"] = target["version"].clone();
            let refused = store.request(&url, "PUT", Some(&input.to_string()));
            assert_eq!(refused.status, 409);
            assert_eq!(refused.body["code"], "wiki_snapshot_changed");
        }
        let stale = save(id, before);
        assert_eq!(stale.status, 409);
        assert_eq!(stale.body["code"], "wiki_snapshot_changed");
        assert_eq!(
            save(id, json!([[target["id"], target["version"]]])).status,
            409
        );
        assert_eq!(save(&json!("other"), current.clone()).status, 409);
        let broken = save(id, current.clone());
        assert_eq!(broken.status, 409, "{}", broken.body);
        assert_eq!(broken.body["code"], "wiki_link_impact");
        assert_eq!(broken.body["affectedLinks"][0]["status"], "missing");
        let duplicate = store.request(
            &url,
            "PUT",
            Some(&json!({"version":target["version"],"body":"---\naliases: [B]\n---\nOriginal",
                "wikiMembership":current}).to_string()),
        );
        assert_eq!(duplicate.body["code"], "alias_name_conflict");
        let unchanged = store.request(&url, "GET", None);
        assert_eq!(unchanged.body["path"], "A.md");
        assert_eq!(unchanged.body["body"], "Original");
        assert_eq!(unchanged.body["version"], target["version"]);
        assert_eq!(pending(), count);
        let save_with_alias = || store.request(
            &url,
            "PUT",
            Some(
                &json!({"workspaceId":id,"version":target["version"],"path":"New.md",
                "body":"---\naliases: [A]\n---\nUpdated","wikiMembership":current})
                .to_string(),
            ),
        );
        // Exercise the real runtime limits before retrying the same valid rename.
        for (workload, timeout) in [
            ("void new ArrayBuffer(129 * 1024 * 1024)", false),
            // Bound the loop even if the interrupt handler is removed.
            ("for (let end = Date.now() + 10000; Date.now() < end;) {}", true),
        ] {
            WIKI_WORKLOAD.set(Some(workload));
            let start = std::time::Instant::now();
            let failed = save_with_alias();
            assert!(WIKI_WORKLOAD.take().is_none());
            assert_eq!(failed.status, 503);
            if timeout {
                assert!(start.elapsed().as_secs() >= 5);
            }
            assert!(store.connection.lock().unwrap().is_autocommit());
            assert_eq!(store.request(&url, "GET", None).body, unchanged.body);
            assert_eq!(pending(), count);
        }
        let safe = save_with_alias();
        assert_eq!(safe.status, 200);
        assert_eq!(pending(), count + 1);
    }

    #[test]
    fn workspace_transfer_preview_and_commit_revalidate_versions_and_links() {
        let path =
            std::env::temp_dir().join(format!("impeller-transfer-{}.sqlite", Uuid::new_v4()));
        let store = LocalStore::open(&path).unwrap();
        let source = store.request("/api/workspaces", "POST", Some(r#"{"name":"Source"}"#));
        let source_id = source.body["workspace"]["id"].as_str().unwrap();
        let target = store.request("/api/workspaces", "POST", Some(r#"{"name":"Target"}"#));
        let target_id = target.body["workspace"]["id"].as_str().unwrap();
        let note = store.request(
            "/api/notes",
            "POST",
            Some(
                &json!({ "workspaceId": source_id, "path": "Guide/首頁@更新.md", "body": "Plain content" })
                    .to_string(),
            ),
        );
        let note_id = note.body["note"]["id"].as_str().unwrap();
        let version = note.body["note"]["version"].as_i64().unwrap();
        let request = json!({
            "sourceWorkspaceId": source_id, "targetWorkspaceId": target_id,
            "noteIds": [note_id], "notePaths": ["Guide/首頁@更新.md"], "expectedVersions": [version],
            "mode": "copy", "expectedConflicts": []
        });
        let preview = store.agent_transfer(&request, None);
        assert_eq!(preview.status, 200);
        let mut untrusted = request.clone();
        untrusted["expectedPlan"] = preview.body["plan"].clone();
        let denied = store.request(
            &format!("/api/workspaces/{source_id}/notes/transfer"),
            "POST",
            Some(&untrusted.to_string()),
        );
        assert_ne!(denied.status, 200);
        let copied = store.agent_transfer(&request, Some(&preview.body["plan"]));
        assert_eq!(copied.status, 200);
        assert_eq!(copied.body["copied"].as_array().unwrap().len(), 1);
        assert_eq!(
            store
                .request(&format!("/api/workspaces/{source_id}/notes"), "GET", None)
                .body["notes"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            store
                .request(&format!("/api/workspaces/{target_id}/notes"), "GET", None)
                .body["notes"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        let linked_note = store.request(
            "/api/notes",
            "POST",
            Some(
                &json!({ "workspaceId": source_id, "path": "Linked.md",
                    "body": "[[Guide/首頁@更新.MD#setup|設定]] [[未建立]] [[Incoming#]]" })
                .to_string(),
            ),
        );
        let linked_id = linked_note.body["note"]["id"].as_str().unwrap();
        let incoming_note = store.request(
            "/api/notes",
            "POST",
            Some(
                &json!({ "workspaceId": source_id, "path": "Incoming.md", "body": "[[Linked]]" })
                    .to_string(),
            ),
        );
        let companion = store.request(
            "/api/notes",
            "POST",
            Some(
                &json!({ "workspaceId": source_id, "path": "Companion.md", "body": "[[Linked]]" })
                    .to_string(),
            ),
        );
        assert_eq!(companion.status, 200);
        let companion_id = companion.body["note"]["id"].as_str().unwrap();
        store.request(
            "/api/notes",
            "POST",
            Some(
                &json!({ "workspaceId": target_id, "path": "TargetLink.md", "body": "[[Unrelated]]" })
                    .to_string(),
            ),
        );
        let move_input = json!({
            "sourceWorkspaceId": source_id, "targetWorkspaceId": target_id,
            "noteIds": [linked_id, companion_id, note_id], "notePaths": ["Linked.md", "Companion.md", "Guide/首頁@更新.md"],
            "expectedVersions": [linked_note.body["note"]["version"], companion.body["note"]["version"], version],
            "mode": "move", "expectedConflicts": ["Guide/首頁@更新.md@1"]
        });
        let preview_move = |input: &Value| store.agent_transfer(input, None);
        let commit_move = |input: &Value, preview: &ApiReply| {
            store.agent_transfer(input, Some(&preview.body["plan"]))
        };
        let list = |workspace_id| {
            store
                .request(
                    &format!("/api/workspaces/{workspace_id}/notes"),
                    "GET",
                    None,
                )
                .body
        };
        let linked_plan = preview_move(&move_input);
        assert_eq!(linked_plan.status, 200);
        assert_eq!(linked_plan.body["plan"]["blocked"], json!([]));
        assert_eq!(linked_plan.body["plan"]["linkImpactCount"], 1);
        assert_eq!(
            linked_plan.body["plan"]["linkImpacts"][0],
            json!({
                "notePath": "Linked.md",
                "direction": "incoming",
                "target": "Linked",
                "sourcePath": "Incoming.md",
                "sourceTitle": "Incoming"
            })
        );
        assert_eq!(linked_plan.body["plan"]["linkImpactsTruncated"], false);

        let incoming_id = incoming_note.body["note"]["id"].as_str().unwrap();
        let changed_reference = store.request(
            &format!("/api/notes/{incoming_id}"),
            "PUT",
            Some(
                &json!({ "body": "Reference removed", "version": incoming_note.body["note"]["version"] })
                    .to_string(),
            ),
        );
        assert_eq!(changed_reference.status, 200);
        let before = (list(source_id), list(target_id));
        let stale_commit = commit_move(&move_input, &linked_plan);
        assert_eq!(stale_commit.status, 409);
        assert_eq!(
            stale_commit.body["error"],
            "移轉清單、衝突或關聯在核准後已變更；沒有執行。"
        );
        assert_eq!((list(source_id), list(target_id)), before);

        let refreshed_plan = preview_move(&move_input);
        assert_eq!(refreshed_plan.status, 200);
        assert_eq!(refreshed_plan.body["plan"]["linkImpacts"], json!([]));
        let updated_companion = store.request(
            &format!("/api/notes/{companion_id}"),
            "PUT",
            Some(&json!({ "body": "[[Linked]] updated", "version": companion.body["note"]["version"] }).to_string()),
        );
        assert_eq!(updated_companion.status, 200);
        let before = (list(source_id), list(target_id));
        assert_eq!(commit_move(&move_input, &refreshed_plan).status, 409);
        assert_eq!((list(source_id), list(target_id)), before);

        let mut refreshed_input = move_input;
        refreshed_input["expectedVersions"][1] = updated_companion.body["note"]["version"].clone();
        let chat = store.request("/api/conversations", "POST", Some(
            &json!({"workspaceId": source_id, "noteId": companion_id}).to_string(),
        ));
        assert_eq!(chat.status, 200);
        let final_plan = preview_move(&refreshed_input);
        assert_eq!(final_plan.status, 200);
        assert_eq!(final_plan.body["plan"]["linkImpacts"], json!([]));
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TRIGGER reject_anchor BEFORE INSERT ON sync_outbox
            WHEN NEW.resource_type='conversation' BEGIN SELECT RAISE(ABORT,'reject'); END;").unwrap();
        let count = || db.query_row("SELECT count(*) FROM sync_outbox", [], |r| r.get::<_, i64>(0)).unwrap();
        let prior = count();
        assert_ne!(commit_move(&refreshed_input, &final_plan).status, 200);
        assert_eq!(count(), prior);
        assert_eq!((list(source_id), list(target_id)), before);
        db.execute_batch("DROP TRIGGER reject_anchor").unwrap();
        let moved = commit_move(&refreshed_input, &final_plan);
        assert_eq!(moved.status, 200, "{:#?}", moved.body);
        assert_eq!(moved.body["moved"].as_array().unwrap().len(), 2);
        assert_eq!(
            moved.body["skippedConflicts"],
            json!(["Guide/首頁@更新.md"])
        );

        assert_eq!(count(), prior + 3);
        let grouped: i64 = db.query_row(
            "SELECT count(*) FROM sync_outbox o WHERE group_id=(
                SELECT group_id FROM sync_outbox ORDER BY rowid DESC LIMIT 1)
             AND scope_id=?1 AND resource_id IN (?2,?3,?4)
             AND base_revision_id=(SELECT new_revision_id FROM sync_outbox p
                WHERE p.resource_id=o.resource_id AND p.rowid<o.rowid ORDER BY p.rowid DESC LIMIT 1)
             AND new_revision_id=coalesce((SELECT revision_id FROM notes WHERE id=o.resource_id),
                (SELECT revision_id FROM conversations WHERE id=o.resource_id))",
            params![target_id, linked_id, companion_id, chat.body["conversation"]["id"].as_str()],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(grouped, 3);
        drop(db);
        drop(store);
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

    #[test]
    fn tag_index_records_new_identity_once() {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let w = store.request("/api/workspaces", "POST", Some(r#"{"name":"Test"}"#));
        let workspace = w.body["workspace"]["id"].as_str().unwrap();
        let note = store.request("/api/notes", "POST", Some(&json!({
            "workspaceId":workspace, "path":"auto.md", "body":"#Auto"
        }).to_string()));
        let db = store.connection.lock().unwrap();
        let mut batch = json!({"notes":[{
            "id":note.body["note"]["id"], "version":1,
            "tags":[{"key":"auto","label":"Auto","occurrences":1}],
            "names":[{"key":"auto","label":"Auto"}]
        }], "tagPages":[]});
        update_tag_index(&db, workspace, Some(&batch.to_string())).unwrap();
        let id: String = db.query_row("SELECT id FROM tag_pages WHERE name='Auto'", [], |r| r.get(0)).unwrap();
        batch["tagPages"] = json!([{"id":id, "version":1, "tags":[]}]);
        update_tag_index(&db, workspace, Some(&batch.to_string())).unwrap();
        let counts: (i64, i64) = db.query_row(
            "SELECT count(*),sum(o.new_revision_id=p.revision_id) FROM sync_outbox o
             JOIN tag_pages p ON p.id=o.resource_id AND p.workspace_id=o.scope_id
             WHERE o.resource_type='tag' AND p.name='Auto'",
            [], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        assert_eq!(counts, (1, 1));
    }

    #[test]
    fn tag_revision_chain_and_delete_rollback() {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let w = store.request("/api/workspaces", "POST", Some(r#"{"name":"Test"}"#));
        let workspace = w.body["workspace"]["id"].as_str().unwrap();
        let db = store.connection.lock().unwrap();
        let created = create_workspace_tag(&db, workspace, Some(r#"{"name":"Private"}"#)).unwrap();
        let id = created["tag"]["id"].as_str().unwrap();
        update_workspace_tag(&db, workspace, id, Some(r#"{"version":1,"description":"private"}"#)).unwrap();
        update_tag_index(&db, workspace, Some(&json!({
            "notes": [], "tagPages": [{"id": id, "version": 2, "tags": []}]
        }).to_string())).unwrap();
        db.execute_batch("CREATE TEMP TRIGGER reject_tag BEFORE INSERT ON sync_outbox
            BEGIN SELECT RAISE(ABORT,'test failure'); END;").unwrap();
        let delete = || delete_tag(&db, workspace, id, Some(r#"{"version":2}"#));
        assert!(delete().is_err());
        assert_eq!(load_tag_value(&db, workspace, id).unwrap().unwrap()["version"], 2);
        db.execute_batch("DROP TRIGGER reject_tag").unwrap();
        delete().unwrap();
        let mut stmt = db.prepare("SELECT base_revision_id,new_revision_id,payload_json
            FROM sync_outbox WHERE resource_type='tag' AND resource_id=?1 ORDER BY rowid").unwrap();
        let ops = stmt.query_map([id], |r| Ok((r.get::<_, Option<String>>(0)?,
            r.get::<_, String>(1)?, r.get::<_, String>(2)?))).unwrap()
            .collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(ops.len(), 3);
        assert!(ops[0].0.is_none());
        assert_eq!(ops[1].0.as_ref(), Some(&ops[0].1));
        assert_eq!(ops[2].0.as_ref(), Some(&ops[1].1));
        assert!(ops.iter().all(|op| !op.2.contains("use_count")));
        assert_eq!(serde_json::from_str::<Value>(&ops[2].2).unwrap(),
            json!({"id":id,"status":"deleted","version":3}));
        let head: String = db.query_row("SELECT revision_id FROM tag_pages WHERE id=?1 AND status='deleted'",
            [id], |r| r.get(0)).unwrap();
        assert_eq!(head, ops[2].1);
    }

    #[test]
    fn native_tag_import_preserves_uuid_and_rejects_other_workspace_collision() {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let source = store.request("/api/workspaces", "POST", Some(r#"{"name":"Source"}"#));
        let target = store.request("/api/workspaces", "POST", Some(r#"{"name":"Target"}"#));
        let source_id = source.body["workspace"]["id"].as_str().unwrap();
        let target_id = target.body["workspace"]["id"].as_str().unwrap();
        let id = "550e8400-e29b-41d4-a716-446655440000";
        let source_path = format!("/api/workspaces/{source_id}/tags");
        let target_path = format!("/api/workspaces/{target_id}/tags");
        let created = store.request(
            &source_path,
            "POST",
            Some(&json!({ "name": "team", "key": "team", "importId": id }).to_string()),
        );
        assert_eq!(created.status, 200);
        assert_eq!(created.body["tag"]["id"], id);
        let conflict = store.request(
            &target_path,
            "POST",
            Some(&json!({ "name": "different", "key": "different", "importId": id }).to_string()),
        );
        assert_eq!(conflict.status, 409);
        assert_eq!(store.request(&target_path, "GET", None).body["tags"], json!([]));
        let unchanged = store.request(&source_path, "GET", None);
        assert_eq!(unchanged.body["tags"][0]["id"], id);
        assert_eq!(unchanged.body["tags"][0]["name"], "team");
    }

    #[test]
    fn native_tag_index_tracks_versions_and_keeps_tag_pages() {
        let path = std::env::temp_dir().join(format!("impeller-tags-{}.sqlite", Uuid::new_v4()));
        let store = LocalStore::open(&path).unwrap();
        let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Research"}"#));
        let workspace_id = workspace.body["workspace"]["id"].as_str().unwrap();
        let note = store.request(
            "/api/notes",
            "POST",
            Some(
                &json!({
                    "workspaceId": workspace_id, "path": "notes/rust.md", "body": "#Rust #Rust"
                })
                .to_string(),
            ),
        );
        let note_id = note.body["note"]["id"].as_str().unwrap();
        let user_tag = store.request(
            &format!("/api/workspaces/{workspace_id}/tags"),
            "POST",
            Some(r#"{"name":"Rust"}"#),
        );
        assert_eq!(user_tag.status, 200);

        let index = store.request(
            &format!("/api/workspaces/{workspace_id}/tag-index"),
            "POST",
            Some(
                &json!({ "notes": [{ "id": note_id, "version": 1, "tags": [
                { "key": "rust", "label": "Rust", "occurrences": 2 }
            ], "names": [{ "key": "rust", "label": "rust" }] }], "tagPages": [
                { "id": user_tag.body["tag"]["id"], "version": 1, "tags": [] }
            ] })
                .to_string(),
            ),
        );
        assert_eq!(index.status, 200);
        assert_eq!(index.body["status"], "ready");
        assert_eq!(index.body["indexed"], 2);

        let tags = store.request(&format!("/api/workspaces/{workspace_id}/tags"), "GET", None);
        assert_eq!(tags.status, 200);
        assert_eq!(tags.body["tags"][0]["name"], "Rust");
        assert_eq!(tags.body["tags"][0]["use_count"], 1);
        let tag_id = tags.body["tags"][0]["id"].as_str().unwrap();
        let references = store.request(
            &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/notes?limit=10"),
            "GET",
            None,
        );
        assert_eq!(references.body["notes"].as_array().unwrap().len(), 1);
        assert_eq!(references.body["notes"][0]["occurrences"], 2);

        let preview = store.request(
            &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/rename-preview"),
            "POST",
            Some(r#"{"name":"Systems"}"#),
        );
        assert_eq!(preview.status, 200);
        assert_eq!(preview.body["useCount"], 1);
        let rename = store.request(
            &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/rename"),
            "POST",
            Some(
                &json!({ "version": 1, "name": "Systems", "expectedReferences": [
                { "id": note_id, "version": 1 }
            ] })
                .to_string(),
            ),
        );
        assert_eq!(rename.status, 200);
        assert_eq!(rename.body["tag"]["name"], "Systems");
        assert_eq!(rename.body["tag"]["aliases"][0], "Rust");

        let alias = store.request(
            &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/aliases"),
            "POST",
            Some(r#"{"version":2,"name":"OtherName","key":"othername"}"#),
        );
        assert_eq!(alias.status, 200);
        let alias_preview = store.request(
            &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/alias-remove-preview"),
            "POST",
            Some(r#"{"name":"OtherName","key":"othername"}"#),
        );
        let current_index = store.request(
            &format!("/api/workspaces/{workspace_id}/tag-index-status"),
            "GET",
            None,
        );
        let page_states = {
            let connection = store.connection.lock().unwrap();
            let mut statement = connection.prepare("SELECT p.name, p.version, i.indexed_version FROM tag_pages p LEFT JOIN tag_page_tag_index i
                ON i.workspace_id = p.workspace_id AND i.source_tag_id = p.id WHERE p.workspace_id = ?1 AND p.status = 'active'").unwrap();
            statement
                .query_map([workspace_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                    ))
                })
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(
            current_index.body["status"], "ready",
            "{:#?} {page_states:?}",
            current_index.body
        );
        assert_eq!(alias_preview.status, 200, "{:#?}", alias_preview.body);
        assert!(
            alias_preview.body["references"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        let alias_remove = store.request(
            &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/alias-remove"),
            "POST",
            Some(r#"{"version":3,"name":"OtherName","key":"othername"}"#),
        );
        assert_eq!(alias_remove.status, 200);

        let target = store.request(
            &format!("/api/workspaces/{workspace_id}/tags"),
            "POST",
            Some(r#"{"name":"Other"}"#),
        );
        let target_id = target.body["tag"]["id"].as_str().unwrap();
        let merge_preview = store.request(
            &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/merge-preview"),
            "POST",
            Some(&json!({ "targetId": target_id }).to_string()),
        );
        assert_eq!(merge_preview.status, 200);
        let merge = store.request(
            &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/merge"),
            "POST",
            Some(
                &json!({ "targetId": target_id, "sourceVersion": 4, "targetVersion": 1,
                "sourceReferences": [{ "id": note_id, "version": 1 }], "targetReferences": [],
                "sourceTagPageReferences": [], "targetTagPageReferences": [] })
                .to_string(),
            ),
        );
        assert_eq!(merge.status, 200);
        assert_eq!(merge.body["target"]["use_count"], 1);

        let delete_target = store.request(
            &format!("/api/workspaces/{workspace_id}/tags/{target_id}/delete-preview"),
            "POST",
            None,
        );
        assert_eq!(delete_target.status, 200);
        assert_eq!(delete_target.body["deletable"], false);

        let resolution = store.request(
            &format!("/api/workspaces/{workspace_id}/tag-targets/resolve?key=rust"),
            "GET",
            None,
        );
        assert_eq!(resolution.body["resolution"], "note");
        assert_eq!(resolution.body["note"]["id"], note_id);
        let targets = store.request(
            &format!("/api/workspaces/{workspace_id}/tag-targets"),
            "GET",
            None,
        );
        assert_eq!(targets.body["status"], "ready");
        assert_eq!(targets.body["targets"][0]["kind"], "note");
        let sources = store.request(
            &format!("/api/workspaces/{workspace_id}/tag-targets/note/{note_id}/notes"),
            "GET",
            None,
        );
        assert_eq!(sources.body["notes"].as_array().unwrap().len(), 1);
        assert_eq!(sources.body["notes"][0]["occurrences"], 2);

        let rewrite = store.request(
            &format!("/api/workspaces/{workspace_id}/tag-rewrite"),
            "POST",
            Some(
                &json!({ "tagId": target_id, "version": merge.body["target"]["version"],
                "snapshot": [{ "id": note_id, "version": 1 }], "changes": [{
                    "id": note_id, "version": 1, "before": "#Rust #Rust", "after": "#Other #Other"
                }] })
                .to_string(),
            ),
        );
        assert_eq!(rewrite.status, 200);
        assert_eq!(rewrite.body["rewritten"], 1);
        let chained: bool = store.connection.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_outbox o JOIN notes n ON n.revision_id=o.new_revision_id
             JOIN sync_outbox p ON p.new_revision_id=o.base_revision_id AND p.resource_id=n.id
             WHERE n.id=?1 AND o.group_id IS NOT NULL)", [note_id], |r| r.get(0),
        ).unwrap();
        assert!(chained);
        let stale = store.request(&format!("/api/workspaces/{workspace_id}/tags"), "GET", None);
        assert_eq!(stale.body["index"]["status"], "pending");
        assert_eq!(stale.body["tags"][0]["use_count"], Value::Null);

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(path.with_extension("sqlite-wal"));
        let _ = fs::remove_file(path.with_extension("sqlite-shm"));
    }

    #[test]
    fn upgrades_existing_v2_tag_database_to_note_name_index() {
        let path = std::env::temp_dir().join(format!("impeller-tags-v2-{}.sqlite", Uuid::new_v4()));
        {
            let connection = Connection::open(&path).unwrap();
            connection.execute_batch(
                "CREATE TABLE workspaces(id TEXT PRIMARY KEY);
                 CREATE TABLE conversations(id TEXT PRIMARY KEY);
                 CREATE TABLE notes(id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id));
                 CREATE TABLE tag_pages(id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id), name TEXT NOT NULL,
                   description_md TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'active', merged_into TEXT);
                 CREATE TABLE tag_names(workspace_id TEXT NOT NULL, key TEXT NOT NULL, tag_id TEXT NOT NULL,
                   label TEXT NOT NULL, is_primary INTEGER NOT NULL, PRIMARY KEY(workspace_id,key));
                 CREATE TABLE note_tag_index(workspace_id TEXT NOT NULL, note_id TEXT NOT NULL, indexed_version INTEGER NOT NULL,
                   PRIMARY KEY(workspace_id,note_id));
                 CREATE TABLE note_tag_tokens(workspace_id TEXT NOT NULL, note_id TEXT NOT NULL, key TEXT NOT NULL,
                   label TEXT NOT NULL, occurrences INTEGER NOT NULL, PRIMARY KEY(workspace_id,note_id,key));
                 CREATE TABLE sync_outbox(op_id TEXT PRIMARY KEY, resource_type TEXT, resource_id TEXT,
                     scope_id TEXT, base_revision_id TEXT, new_revision_id TEXT, payload_json TEXT);
                 INSERT INTO workspaces VALUES('w');
                 INSERT INTO tag_pages(id,workspace_id,name) VALUES('auto','w','Auto'),('t','w','Old');
                 INSERT INTO sync_outbox VALUES('a','tag','t','w',NULL,'r1','{}'),
                     ('b','tag','t','w',NULL,'r2','{}');
                 PRAGMA user_version = 2;",
            ).unwrap();
        }
        let store = LocalStore::open(&path).unwrap();
        let (version, table_exists): (i64, bool) = store.connection.lock().unwrap().query_row(
            "SELECT (SELECT user_version FROM pragma_user_version), EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'note_tag_names')",
            [], |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(version, 11);
        assert!(table_exists);
        let valid: i64 = store.connection.lock().unwrap().query_row(
            "SELECT count(*) FROM tag_pages p JOIN sync_outbox o ON p.id=o.resource_id
             AND p.revision_id=o.new_revision_id WHERE (p.id='auto' AND o.base_revision_id IS NULL)
             OR (p.id='t' AND o.base_revision_id='r1' AND p.revision_id='r2')",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(valid, 2);
        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(path.with_extension("sqlite-wal"));
        let _ = fs::remove_file(path.with_extension("sqlite-shm"));
    }

    #[test]
    fn tag_page_description_links_are_indexed_and_protect_target_deletion() {
        let path =
            std::env::temp_dir().join(format!("impeller-tag-links-{}.sqlite", Uuid::new_v4()));
        let store = LocalStore::open(&path).unwrap();
        let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Links"}"#));
        let workspace_id = workspace.body["workspace"]["id"].as_str().unwrap();
        let target = store.request(
            &format!("/api/workspaces/{workspace_id}/tags"),
            "POST",
            Some(r#"{"name":"Target"}"#),
        );
        let source = store.request(
            &format!("/api/workspaces/{workspace_id}/tags"),
            "POST",
            Some(r##"{"name":"Source","description":"#Target #target"}"##),
        );
        let target_id = target.body["tag"]["id"].as_str().unwrap();
        let source_id = source.body["tag"]["id"].as_str().unwrap();
        let indexed = store.request(&format!("/api/workspaces/{workspace_id}/tag-index"), "POST", Some(&json!({
            "notes": [], "tagPages": [
                { "id": target_id, "version": 1, "tags": [] },
                { "id": source_id, "version": 1, "tags": [{ "key": "target", "label": "Target", "occurrences": 2 }] }
            ]
        }).to_string()));
        assert_eq!(indexed.status, 200);
        assert_eq!(indexed.body["status"], "ready");
        let token_count: i64 = store
            .connection
            .lock()
            .unwrap()
            .query_row(
                "SELECT count(*) FROM tag_page_tag_tokens WHERE workspace_id = ?1",
                [workspace_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(token_count, 1, "{:#?}", indexed.body);

        let detail = store.request(
            &format!("/api/workspaces/{workspace_id}/tags/{source_id}"),
            "GET",
            None,
        );
        assert_eq!(
            detail.body["taggedTags"][0]["id"], target_id,
            "{:#?}",
            detail.body
        );
        assert_eq!(detail.body["taggedTags"][0]["occurrences"], 2);
        let preview = store.request(
            &format!("/api/workspaces/{workspace_id}/tags/{target_id}/delete-preview"),
            "POST",
            None,
        );
        assert_eq!(preview.status, 200, "{:#?}", preview.body);
        assert_eq!(preview.body["deletable"], false);
        assert_eq!(preview.body["tagPageReferences"][0]["id"], source_id);
        let merge_preview = store.request(
            &format!("/api/workspaces/{workspace_id}/tags/{source_id}/merge-preview"),
            "POST",
            Some(&json!({ "targetId": target_id }).to_string()),
        );
        assert_eq!(merge_preview.status, 200);
        assert_eq!(
            merge_preview.body["targetTagPageReferences"][0]["id"],
            source_id
        );

        drop(store);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(path.with_extension("sqlite-wal"));
        let _ = fs::remove_file(path.with_extension("sqlite-shm"));
    }
}
