use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use uuid::Uuid;

mod backup;
#[cfg(feature = "d1-import")]
pub use backup::archive::preflight::d1::run_d1_import;
mod restore_policy;
use restore_policy::restore_offline;
pub(crate) use backup::archive::{preflight, write_archive};
mod lifecycle;
mod indexes;
mod migration;
mod notes;
mod history;
mod batch_move;
pub(crate) mod agent_local;
mod batch_notes;
mod folders;
#[allow(dead_code)] // B5 replacement coordinator will consume this entry point.
mod recovery;
#[cfg(windows)]
pub(crate) fn move_without_replace(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    recovery::move_file(from, to, false)
}
mod search;
pub(crate) mod retrieval;
mod settings;
pub(crate) mod files;
pub(crate) mod profile;
pub(crate) mod developer;
mod file_events;
mod sync_settings;
mod note_markers;
pub(crate) use sync_settings::{SyncConnection, SyncSettings};
mod tags;
mod wiki;
mod workspace;

use migration::migrate;
#[cfg(test)]
use notes::insert_note_row;
use notes::{
    create_note, delete_note, get_note, insert_note, normalize_note_path, note_from_row,
    note_insert_error, note_row, note_update_error, rename_agent_note, title_from_path, update_note,
    validate_snapshot_path,
};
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
#[cfg(test)]
use wiki::WIKI_WORKLOAD;
use wiki::{
    extract_transfer_wiki_links, transfer_note_matches_target, transfer_target_without_extension,
    wiki_snapshot,
};
use workspace::{
    create_workspace, delete_workspace, get_workspace, update_workspace, workspace_exists,
    workspace_list,
};

#[path = "native_semantic.rs"]
pub(crate) mod semantic;

// Manual sync shares the backup projection and endpoint records.
#[allow(dead_code)]
#[path = "sync_bundle.rs"]
pub(crate) mod sync_bundle;
#[allow(dead_code)]
#[path = "sync_provider.rs"]
pub(crate) mod sync_provider;
#[allow(dead_code)]
#[path = "personal_drive/mod.rs"]
pub(crate) mod personal_drive;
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
    connection: lifecycle::LiveConnection,
    semantic_index: tokio::sync::Mutex<()>,
}

#[derive(Clone, Deserialize, Default, Serialize)]
pub struct ChatUsage {
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub embedding_service: Option<String>,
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
    pub(crate) fn sync_identity(&self) -> Result<String, &'static str> {
        let db = self.connection.lock().map_err(|_| "busy")?;
        db.query_row("SELECT value FROM local_meta WHERE key='dataset_id'", [], |row| row.get(0))
            .map_err(|_| "scope")
    }

    pub fn open(path: &Path) -> Result<Self, rusqlite::Error> {
        let connection = Connection::open(path)?;
        // Switching journal mode can rewrite a database owned by a newer build.
        migration::supported_version(&connection)?;
        configure(&connection)?;
        migrate(&connection)?;
        Ok(Self {
            connection: lifecycle::LiveConnection::new(path, connection),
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
        self.dispatch(path, method, body, web_available, false)
    }

    pub(crate) fn ui_request(&self, path: &str, method: &str, body: Option<&str>, web: bool) -> ApiReply {
        self.dispatch(path, method, body, web, true)
    }

    fn dispatch(&self, path: &str, method: &str, body: Option<&str>, web_available: bool, ui: bool) -> ApiReply {
        let connection = match self.connection.lock() {
            Ok(connection) => connection,
            Err(_) => return failure(500, "本機資料庫目前無法使用。"),
        };
        let result = if ui && path == "/api/note-markers" && method == "POST" {
            parse_body(body).and_then(|input| note_markers::read(&connection, input))
        } else if ui && method == "POST" && matches!(path, "/api/workspace-moves/preview" | "/api/workspace-moves") {
            parse_body(body).and_then(|input| manual_move::run(&connection, input, path.ends_with("/preview")))
        } else {
            route(&connection, path, method, body, web_available)
        };
        match result {
            Ok(body) => {
                // Only explicit local edits can materialize new hashtag definitions.
                // The note is committed already, so a cache failure must not fail the save.
                if ui && path.starts_with("/api/notes") && matches!(method, "POST" | "PUT")
                    && let (Some(scope), Some(id)) = (body["note"]["workspace_id"].as_str(), body["note"]["id"].as_str())
                {
                    let _ = indexes::update(&connection, scope, tags::IndexMode::EditNote(id));
                }
                ApiReply { status: 200, body }
            },
            Err((status, body)) => ApiReply { status, body },
        }
    }

    pub(crate) fn agent_note_action(
        &self,
        conversation: &str,
        request_id: &str,
        once: bool,
        rename: bool,
        args: &Value,
        approved_plan: Option<&Value>,
    ) -> ApiReply {
        let connection = match self.connection.lock() {
            Ok(connection) => connection,
            Err(_) => return failure(500, "本機資料庫目前無法使用。"),
        };
        let Ok(Some(chat)) = conversation_by_id(&connection, conversation) else {
            return failure(403, "找不到授權對話。");
        };
        let source = if rename {
            "workspaceId"
        } else {
            "sourceWorkspaceId"
        };
        if chat["workspace_id"] != args[source] || (!once && chat["notes_enabled"] != 1) {
            return failure(403, "僅可操作已授權的目前工作區筆記。");
        }
        if rename {
            return match rename_agent_note(&connection, args, approved_plan) {
                Ok(body) => ApiReply { status: 200, body },
                Err((status, body)) => ApiReply { status, body },
            };
        }
        Self::transfer_reply(&connection, args, approved_plan, Some((conversation,request_id)))
    }

    #[cfg(test)]
    pub(crate) fn agent_transfer(&self, args: &Value, approved_plan: Option<&Value>) -> ApiReply {
        let connection = match self.connection.lock() {
            Ok(connection) => connection,
            Err(_) => return failure(500, "本機資料庫目前無法使用。"),
        };
        Self::transfer_reply(&connection,args,approved_plan,None)
    }

    fn transfer_reply(connection: &Connection, args: &Value, approved_plan: Option<&Value>, caller: Option<(&str,&str)>) -> ApiReply {
        let source_id = args["sourceWorkspaceId"].as_str().unwrap_or_default();
        let result = match approved_plan {
            Some(plan) => execute_agent_transfer(connection, source_id, args, plan,caller),
            None => transfer_plan_for_run(connection, source_id, args, caller)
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
        self.record_provider_usage(conversation_id,model,call_type,usage,if call_type=="embedding"{usage.embedding_service.as_deref().unwrap_or("openrouter")}else{"openrouter"})
    }

    pub(crate) fn record_provider_usage(&self,conversation_id:Option<&str>,model:&str,call_type:&str,usage:&ChatUsage,provider:&str)->Result<Value,String>{
        if !matches!(provider,"openrouter"|"openai"|"chatgpt"|"ollama"|"compatible"|"builtin"){return Err("無效的用量來源".into())}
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
                 VALUES(?1, ?2, NULL, ?3, ?13, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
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
                    usage.output_price_per_million,provider
                ],
            )
            .map_err(|_| "無法保存 AI 用量。".to_string())?;
        if inserted == 1 {
            record_usage(&tx, &usage.call_id, &new_id("group")).map_err(|_| "無法記錄用量異動。")?;
        }
        // Replays return the settled snapshot, including any later message link.
        let snapshot: String = tx.query_row(
            "SELECT s.payload FROM sync_usage s JOIN ai_calls a USING(id)
             WHERE id=?1 AND a.conversation_id IS ?2 AND a.call_type=?3 AND a.model=?4 AND a.provider=?5",
            params![usage.call_id, conversation_id, call_type, model,provider], |row| row.get(0),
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
                        "requestId": request_id,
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

mod chat_transactions;
use chat_transactions::*;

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
    if let ["api", "conversations", cid, "messages", mid] = segments.as_slice()
        && method == "GET"
    {
        return connection.query_row(
            "SELECT content,sources,proposal_json,context_json,tool_events_json,timeline_json,
                    reply_to_message_id,created_at,reasoning IS NOT NULL
             FROM messages WHERE conversation_id=?1 AND id=?2 AND role='assistant' AND is_control=0",
            params![cid,mid], |r| {
                let timeline: Option<String> = r.get(5)?;
                Ok(json!({"message":{
                    "id":mid,"role":"assistant","content":r.get::<_,String>(0)?,
                    "sources":r.get::<_,String>(1)?,"proposal_json":r.get::<_,Option<String>>(2)?,
                    "context_json":r.get::<_,Option<String>>(3)?,"tool_events_json":r.get::<_,Option<String>>(4)?,
                    "timeline":visible_timeline(timeline.as_deref()),"reply_to_message_id":r.get::<_,Option<String>>(6)?,
                    "created_at":r.get::<_,String>(7)?,"has_reasoning":r.get::<_,bool>(8)?
                }}))
            }
        ).optional().map_err(database_error)?.ok_or_else(||failure_value(404,"找不到回答版本。"));
    }
    if segments.len() == 6
        && segments[0] == "api"
        && segments[1] == "conversations"
        && segments[3] == "messages"
    {
        if method == "GET" && segments[5] == "reasoning" {
            return connection.query_row(
                "SELECT reasoning FROM messages WHERE conversation_id=?1 AND id=?2 AND role='assistant' AND is_control=0 AND reasoning IS NOT NULL",
                params![segments[2],segments[4]], |row| row.get::<_,String>(0)
            ).optional().map_err(database_error)?.map(|reasoning| json!({"reasoning":reasoning}))
                .ok_or_else(||failure_value(404,"找不到這則回答的思考內容。"));
        }
        match (method, segments[5]) {
            ("POST", "select") | ("PATCH", "variant") => {
                return select_answer_variant(connection, segments[2], segments[4], body);
            }
            ("POST" | "PATCH", "edit") => {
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
        if method == "GET" && segments[3] == "note-markers" {
            return note_markers::list(connection, workspace_id);
        }
        if method == "GET" && segments[3] == "notes" {
            let mut list = list_notes(connection, workspace_id)?;
            if let Some(notes) = list["notes"].as_array_mut() {
                semantic::refresh_list_status(connection,workspace_id,notes).map_err(database_error)?;
            }
            return Ok(list);
        }
        if segments[3] == "indexes" && matches!(method, "GET" | "POST") {
            return indexes::maintain(connection, workspace_id, method == "POST");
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
    if let ("POST",["api","workspaces",scope,"history"])=(method,segments.as_slice()){
        return history::workspace(connection,scope,parse_body(body)?);
    }
    if let ["api","workspaces",scope,"folders"]=segments.as_slice() {
        workspace_exists(connection,scope)?;
        if method=="GET" {return Ok(json!({"folders":folders::list(connection,scope)?}))}
        if method=="POST" {return folders::create(connection,scope,parse_body(body)?)}
    }
    if method=="POST" && path=="/api/batch-notes" {
        return batch_notes::run(connection,parse_body(body)?);
    }
    if method=="POST" && path=="/api/batch-move" {
        return batch_move::run(connection,parse_body(body)?);
    }
    if let ("POST", ["api", "notes", id, "history"]) = (method, segments.as_slice()) {
        return history::action(connection, id, parse_body(body)?);
    }
    if let ("GET", ["api", "notes", id, "history"]) = (method, segments.as_slice()) {
        let before = query_parameter(path, "before")
            .map(|s| s.parse::<i64>().ok().filter(|n| *n > 0)
                .ok_or_else(|| failure_value(400, "無效的歷程位置")))
            .transpose()?.unwrap_or(i64::MAX);
        return notes::history(connection, id, before).map_err(database_error);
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
            "backlinks" => indexes::backlinks(connection, segments[2]),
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
        "settings": settings_payload(connection)?
    }))
}

mod conversations;
use conversations::*;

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
            &["type", "title", "path", "noteId", "workspaceId", "excerpt", "url", "relation", "citation"])).collect())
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

mod messages;
use messages::*;

mod manual_move;
mod agent_transfer;
use agent_transfer::*;

fn parse_body(body: Option<&str>) -> Result<Value, (u16, Value)> {
    match body {
        Some(body) => {
            serde_json::from_str(body).map_err(|_| failure_value(400, "請求內容格式無效。"))
        }
        None => Ok(json!({})),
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
