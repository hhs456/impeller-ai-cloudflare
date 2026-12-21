use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use uuid::Uuid;

mod migration;
mod search;
mod settings;
mod tags;
mod workspace;

use migration::migrate;
use search::{keyword_notes, list_notes, search_notes};
use settings::{
    preferences_value, read_preferences, settings_payload, update_settings, valid_model_id,
};
use tags::{
    add_workspace_tag_alias, commit_tag_rewrite, create_workspace_tag, delete_tag,
    get_workspace_tag, invalidate_tag_page_index, list_hashtag_sources, list_hashtag_targets,
    list_workspace_tag_notes, list_workspace_tags, merge_tags, preview_tag_alias_removal,
    preview_tag_delete, preview_tag_merge, preview_workspace_tag_rename, remove_tag_alias,
    rename_workspace_tag, resolve_hashtag_key, resolve_hashtag_target, tag_index_state,
    tag_pages_snapshot, update_tag_index, update_workspace_tag,
};
use workspace::{
    create_workspace, delete_workspace, get_workspace, update_workspace, workspace_exists,
    workspace_list,
};

#[path = "native_semantic.rs"]
pub(crate) mod semantic;

// Consumed by the manual sync engine in the next checkpoint.
#[allow(dead_code)]
#[path = "sync_bundle.rs"]
pub(crate) mod sync_bundle;
#[allow(dead_code)]
#[path = "sync_provider.rs"]
pub(crate) mod sync_provider;
#[path = "sync_outbox.rs"]
mod sync_outbox;
#[allow(dead_code)]
#[path = "sync_store.rs"]
mod sync_store;
use sync_outbox::{record_message, record_message_deletions, record_operation, record_usage};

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
    sync_outbox::record_usage_deletions(&tx, id, &group)?;
    record_message_deletions(&tx, id, None, &group)?;
    tx.execute("DELETE FROM conversations WHERE id = ?1", [id]).map_err(database_error)?;
    record_operation(&tx, "conversation", id, workspace_id, Some(&base),
        &new_id("rev"), &json!({"deleted":true}), Some(&group))?;
    tx.commit().map_err(database_error)?;
    Ok(json!({ "ok": true }))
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
        .unwrap_or("");
    let content = input.get("body").and_then(Value::as_str).unwrap_or("");
    let normalized = normalize_note_path(path)?;
    let path = normalized.as_str();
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
    let note = insert_note_row(transaction, &id, workspace_id, path, content, &revision)?;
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

// Row writes accept an explicit revision and never echo changes to the outbox.
// Only the local wrapper allocates IDs and records an operation.
fn insert_note_row(
    transaction: &Transaction<'_>,
    id: &str,
    workspace_id: &str,
    path: &str,
    content: &str,
    revision: &str,
) -> Result<Value, (u16, Value)> {
    let note = json!({ "id": id, "workspace_id": workspace_id, "path": path,
        "title": title_from_path(path), "body": content, "version": 1,
        "embedding_status": "pending" });

    transaction.execute(
        "INSERT INTO notes(id, workspace_id, path, title, body, version, revision_id) VALUES(?1, ?2, ?3, ?4, ?5, 1, ?6)",
        params![id, workspace_id, path, title_from_path(path), content, revision],
    ).map_err(|error| note_insert_error(error))?;
    Ok(note)
}

#[cfg(test)]
#[test]
fn sync_note_paths() {
    let cases: Vec<(String, Option<String>)> =
        serde_json::from_str(include_str!("../../shared/note-paths.json")).unwrap();
    for (input, expected) in cases {
        assert_eq!(normalize_note_path(&input).ok(), expected, "{input:?}");
        if let Some(path) = expected {
            validate_snapshot_path(&path).unwrap();
        }
    }
    assert!(validate_snapshot_path(".legacy/a:b.md").is_ok());
    assert!(validate_snapshot_path("a\\b.md").is_err());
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
        .unwrap_or(&existing.path);
    let normalized;
    let path = if path == existing.path {
        path
    } else {
        normalized = normalize_note_path(path)?;
        normalized.as_str()
    };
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

struct StoredNote {
    id: String,
    workspace_id: String,
    path: String,
    version: i64,
    revision_id: String,
    value: Value,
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
        .unwrap_or("");
    let expected_version = input
        .get("expectedVersion")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let note = note_row(connection, note_id)?.ok_or_else(|| failure_value(404, "找不到筆記。"))?;
    if note.version != expected_version {
        return Err(failure_value(409, "筆記版本已變更；未重新命名。"));
    }
    let new_path = normalize_note_path(new_path)?;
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

fn parse_body(body: Option<&str>) -> Result<Value, (u16, Value)> {
    match body {
        Some(body) => {
            serde_json::from_str(body).map_err(|_| failure_value(400, "請求內容格式無效。"))
        }
        None => Ok(json!({})),
    }
}

// Match worker/domain.ts, including ECMAScript trim and UTF-16 segment lengths.
fn normalize_note_path(input: &str) -> Result<String, (u16, Value)> {
    let path = input
        .trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
        .replace('\\', "/");
    if path.contains([':', '\0'])
        || !path.to_ascii_lowercase().ends_with(".md")
        || path.split('/').enumerate().any(|(i, part)| {
            i >= 12 || part.is_empty() || part.starts_with('.') || part.encode_utf16().count() > 180
        })
    {
        return Err(failure_value(400, "筆記路徑格式無效。"));
    }
    Ok(path)
}

// Frozen pre-R1 snapshots retain the old acceptance rules and exact bytes.
fn validate_snapshot_path(path: &str) -> Result<(), (u16, Value)> {
    let invalid = path.is_empty()
        || path.len() > 300
        || !path.to_lowercase().ends_with(".md")
        || path.starts_with('/')
        || path.contains('\\')
        || path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        || path.chars().any(char::is_control);
    if invalid && !normalize_note_path(path).is_ok_and(|normalized| normalized == path) {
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
mod tests;
