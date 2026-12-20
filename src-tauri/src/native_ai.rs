use crate::local_db::ApiReply;
use crate::local_db::{ChatUsage, LocalStore};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, ipc::Channel};
use tauri_plugin_keyring_store::KeyringExt;
use tokio::sync::watch;

const OPENROUTER_URL: &str = "https://openrouter.ai/api/v1";
const PROVIDERS: [&str; 2] = ["openrouter", "tavily"];

#[derive(Default)]
pub struct ModelCatalogCache(Mutex<Option<(Instant, Vec<Value>)>>);

#[derive(Default)]
pub struct ChatCancellations(Mutex<ChatCancellationState>);

#[derive(Default)]
struct ChatCancellationState {
    running: HashMap<String, watch::Sender<bool>>,
    pending: HashSet<String>,
}

impl ModelCatalogCache {
    fn clear(&self) {
        if let Ok(mut cached) = self.0.lock() {
            *cached = None;
        }
    }
}

impl ChatCancellations {
    fn register(&self, request_id: &str) -> Result<watch::Receiver<bool>, String> {
        let mut running = self
            .0
            .lock()
            .map_err(|_| "聊天請求目前無法啟動。".to_string())?;
        if running.running.contains_key(request_id) {
            return Err("這筆聊天請求已在執行中。".to_string());
        }
        let (cancel, receiver) = watch::channel(false);
        if running.pending.remove(request_id) {
            let _ = cancel.send(true);
        }
        running.running.insert(request_id.to_string(), cancel);
        Ok(receiver)
    }

    fn cancel(&self, request_id: &str) {
        if let Ok(running) = self.0.lock() {
            if let Some(cancel) = running.running.get(request_id) {
                let _ = cancel.send(true);
            } else if running.pending.len() < 128 {
                running.pending.insert(request_id.to_string());
            }
        }
    }

    fn remove(&self, request_id: &str) {
        if let Ok(mut running) = self.0.lock() {
            running.running.remove(request_id);
            running.pending.remove(request_id);
        }
    }
}

pub fn cancel_chat(cancellations: &ChatCancellations, request_id: &str) {
    if !request_id.is_empty()
        && request_id.len() <= 100
        && !request_id.chars().any(char::is_control)
    {
        cancellations.cancel(request_id);
    }
}

pub async fn decorate_settings(body: &mut Value, app: &AppHandle, bootstrap: bool) {
    let settings = if bootstrap {
        &mut body["settings"]
    } else {
        body
    };
    settings["credentials"] = credential_statuses(app).await;
    settings["encryptionConfigured"] = Value::Bool(true);
}

async fn credential_statuses(app: &AppHandle) -> Value {
    let credentials = PROVIDERS
        .iter()
        .map(|provider| async move {
            let active = read_credential(app.clone(), format!("{provider}.active"))
                .await
                .ok()
                .flatten();
            let configured = active.is_some();
            let masked = active
                .as_deref()
                .map(|key| {
                    let suffix = key.chars().rev().take(4).collect::<String>();
                    format!("********{}", suffix.chars().rev().collect::<String>())
                })
                .unwrap_or_default();
            (
                (*provider).to_string(),
                json!({ "configured": configured, "valid": configured, "masked": masked }),
            )
        })
        .collect::<Vec<_>>();
    let mut values = Map::new();
    for entry in credentials {
        let (provider, status) = entry.await;
        values.insert(provider, status);
    }
    Value::Object(values)
}

async fn read_credential(app: AppHandle, account: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || app.keyring().store.get_password(&account))
        .await
        .map_err(|_| "作業系統安全憑證儲存區無法使用。".to_string())?
        .map_err(|_| "作業系統安全憑證儲存區無法使用。".to_string())
}

async fn write_credential(app: AppHandle, account: String, value: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || app.keyring().store.set_password(&account, &value))
        .await
        .map_err(|_| "無法將憑證寫入作業系統安全儲存區。".to_string())?
        .map_err(|_| "無法將憑證寫入作業系統安全儲存區。".to_string())
}

async fn delete_credential(app: AppHandle, account: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || app.keyring().store.delete(&account))
        .await
        .map_err(|_| "無法從作業系統安全儲存區刪除憑證。".to_string())?
        .map_err(|_| "無法從作業系統安全儲存區刪除憑證。".to_string())
}

pub async fn credential_request(
    app: &AppHandle,
    path: &str,
    method: &str,
    body: Option<String>,
    model_cache: &ModelCatalogCache,
) -> ApiReply {
    let method = method.to_ascii_uppercase();
    if path == "/api/settings/credentials" && method == "GET" {
        return ApiReply {
            status: 200,
            body: json!({ "credentials": credential_statuses(app).await, "encryptionConfigured": true }),
        };
    }

    let Some(suffix) = path.strip_prefix("/api/settings/credentials/") else {
        return failure(404, "找不到憑證路由。");
    };
    let (provider, is_test) = suffix
        .strip_suffix("/test")
        .map_or((suffix, false), |provider| (provider, true));
    if !PROVIDERS.contains(&provider) {
        return failure(400, "不支援的憑證供應商。");
    }
    let active_account = format!("{provider}.active");
    let pending_account = format!("{provider}.pending");

    if method == "POST" && !is_test {
        let Some(body) = body else {
            return failure(400, "Key 不可空白且不得超過 4,096 字元。");
        };
        if body.len() > 8192 {
            return failure(400, "Key 不可空白且不得超過 4,096 字元。");
        }
        let input: Value = match serde_json::from_str(&body) {
            Ok(input) => input,
            Err(_) => return failure(400, "Key 不可空白且不得超過 4,096 字元。"),
        };
        let Some(key) = input.get("key").and_then(Value::as_str).map(str::trim) else {
            return failure(400, "Key 不可空白且不得超過 4,096 字元。");
        };
        if key.is_empty() || key.len() > 4096 || key.chars().any(char::is_control) {
            return failure(400, "Key 不可空白且不得超過 4,096 字元。");
        }
        return match write_credential(app.clone(), pending_account, key.to_string()).await {
            Ok(()) => ApiReply {
                status: 200,
                body: json!({ "ok": true }),
            },
            Err(message) => failure(503, &message),
        };
    }

    if method == "POST" && is_test {
        let candidate = match read_credential(app.clone(), pending_account.clone()).await {
            Ok(Some(candidate)) => candidate,
            Ok(None) => return failure(409, "沒有待測試的候選 Key。"),
            Err(message) => return failure(503, &message),
        };
        if !validate_credential(provider, &candidate).await {
            let _ = delete_credential(app.clone(), pending_account.clone()).await;
            return failure(
                422,
                "供應商未接受此 Key 或目前無法連線。原本有效的 Key 未變更，請檢查後重新輸入。",
            );
        }
        let pending = match read_credential(app.clone(), pending_account.clone()).await {
            Ok(pending) => pending,
            Err(message) => return failure(503, &message),
        };
        if pending.as_deref() != Some(candidate.as_str()) {
            return failure(409, "候選 Key 已更新，請重新執行測試。");
        }
        if let Err(message) = write_credential(app.clone(), active_account, candidate).await {
            return failure(503, &message);
        }
        let _ = delete_credential(app.clone(), pending_account).await;
        model_cache.clear();
        return ApiReply {
            status: 200,
            body: json!({ "ok": true, "credentials": credential_statuses(app).await }),
        };
    }

    if method == "DELETE" && !is_test {
        for account in [&pending_account, &active_account] {
            if let Err(message) = delete_credential(app.clone(), account.clone()).await {
                return failure(503, &message);
            }
        }
        model_cache.clear();
        return ApiReply {
            status: 200,
            body: json!({ "ok": true, "credentials": credential_statuses(app).await }),
        };
    }

    failure(404, "找不到憑證路由。")
}

async fn validate_credential(provider: &str, candidate: &str) -> bool {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
    {
        Ok(client) => client,
        Err(_) => return false,
    };
    let response = if provider == "openrouter" {
        client
            .get(format!("{OPENROUTER_URL}/key"))
            .bearer_auth(candidate)
            .send()
            .await
    } else {
        client
            .post("https://api.tavily.com/search")
            .json(&json!({
                "api_key": candidate,
                "query": "test",
                "max_results": 1,
                "include_answer": false
            }))
            .send()
            .await
    };
    response.is_ok_and(|response| response.status().is_success())
}

pub async fn model_catalog_request(app: &AppHandle, cache: &ModelCatalogCache) -> ApiReply {
    if let Ok(guard) = cache.0.lock() {
        if let Some((expires_at, models)) = guard.as_ref() {
            if *expires_at > Instant::now() {
                return ApiReply {
                    status: 200,
                    body: json!({ "models": models }),
                };
            }
        }
    }
    let key = match read_credential(app.clone(), "openrouter.active".to_string()).await {
        Ok(Some(key)) => key,
        Ok(None) => return failure(503, "尚未設定 OpenRouter API key。"),
        Err(message) => return failure(503, &message),
    };
    let response = match reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
    {
        Ok(client) => {
            client
                .get(format!("{OPENROUTER_URL}/models"))
                .bearer_auth(key)
                .send()
                .await
        }
        Err(_) => return failure(502, "無法載入 OpenRouter 模型目錄，請稍後重試。"),
    };
    let payload: Value = match response {
        Ok(response) if response.status().is_success() => match response.json().await {
            Ok(payload) => payload,
            Err(_) => return failure(502, "無法載入 OpenRouter 模型目錄，請稍後重試。"),
        },
        _ => return failure(502, "無法載入 OpenRouter 模型目錄，請稍後重試。"),
    };
    let models = normalize_model_catalog(&payload);
    if let Ok(mut guard) = cache.0.lock() {
        *guard = Some((Instant::now() + Duration::from_secs(120), models.clone()));
    }
    ApiReply {
        status: 200,
        body: json!({ "models": models }),
    }
}

pub async fn chat_stream(
    app: &AppHandle,
    store: &LocalStore,
    cancellations: &ChatCancellations,
    raw_input: &str,
    channel: Channel<String>,
) {
    let input: Value = match serde_json::from_str(raw_input) {
        Ok(input) => input,
        Err(_) => {
            send_stream_error(&channel, "聊天請求格式無效。".to_string());
            return;
        }
    };
    if ["approvalToken", "actionApprovalToken", "agentFileHandoffId"]
        .iter()
        .any(|key| input.get(key).is_some())
    {
        send_stream_error(
            &channel,
            "原生工具與核准流程尚未移植；此請求未執行任何操作。".to_string(),
        );
        return;
    }
    let conversation_id = input["conversationId"].as_str().unwrap_or_default();
    let request_id = input["requestId"].as_str().unwrap_or_default();
    let content = input["content"].as_str().unwrap_or_default();
    let reply_to = input["replyToMessageId"].as_str();
    if conversation_id.is_empty() || request_id.is_empty() || content.trim().is_empty() {
        send_stream_error(&channel, "聊天請求缺少必要欄位。".to_string());
        return;
    }
    if conversation_id.len() > 100
        || request_id.len() > 100
        || request_id.chars().any(char::is_control)
        || content.chars().count() > 20_000
    {
        send_stream_error(&channel, "訊息內容或請求識別碼超出限制。".to_string());
        return;
    }
    let mut cancellation = match cancellations.register(request_id) {
        Ok(cancellation) => cancellation,
        Err(message) => {
            send_stream_error(&channel, message);
            return;
        }
    };
    let result = run_chat_stream(
        app,
        store,
        &mut cancellation,
        &channel,
        &input,
        conversation_id,
        request_id,
        content,
        reply_to,
    )
    .await;
    cancellations.remove(request_id);
    if let Err(message) = result {
        send_stream_error(&channel, message);
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_chat_stream(
    app: &AppHandle,
    store: &LocalStore,
    cancellation: &mut watch::Receiver<bool>,
    channel: &Channel<String>,
    input: &Value,
    conversation_id: &str,
    request_id: &str,
    content: &str,
    reply_to: Option<&str>,
) -> Result<(), String> {
    let key = read_credential(app.clone(), "openrouter.active".to_string())
        .await?
        .ok_or_else(|| "尚未設定 OpenRouter API key。".to_string())?;
    let prepared = store.prepare_chat(conversation_id, request_id, content, reply_to);
    if prepared.status != 200 {
        return Err(prepared.body["error"]
            .as_str()
            .unwrap_or("無法準備此聊天請求。")
            .to_string());
    }
    let conversation = &prepared.body["conversation"];
    let model = conversation["model"]
        .as_str()
        .filter(|model| {
            !model.is_empty() && model.len() <= 160 && !model.chars().any(char::is_whitespace)
        })
        .ok_or_else(|| "對話模型識別碼無效。".to_string())?;
    let target_message_id = prepared.body["targetMessageId"]
        .as_str()
        .ok_or_else(|| "聊天請求未提供目標訊息。".to_string())?;
    let history = prepared.body["messages"]
        .as_array()
        .ok_or_else(|| "無法讀取本機對話歷史。".to_string())?;
    let mut prompt = Vec::new();
    let mut found_target = false;
    for message in history {
        if message["id"].as_str() == Some(target_message_id) {
            prompt.push(json!({ "role": "user", "content": content }));
            found_target = true;
            break;
        }
        let role = message["role"].as_str().unwrap_or_default();
        if matches!(role, "user" | "assistant") {
            if let Some(text) = message["content"].as_str() {
                prompt.push(json!({ "role": role, "content": text }));
            }
        }
    }
    if !found_target {
        return Err("目標訊息不在目前對話頁面，未送出模型請求。".to_string());
    }
    let mut bounded_prompt = Vec::new();
    let mut prompt_chars = 0usize;
    for message in prompt.into_iter().rev() {
        let chars = message["content"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .count();
        if !bounded_prompt.is_empty() && prompt_chars + chars > 24_000 {
            break;
        }
        prompt_chars += chars;
        bounded_prompt.push(message);
    }
    bounded_prompt.reverse();
    let mut messages = Vec::with_capacity(bounded_prompt.len() + 1);
    if let Some(instructions) = prepared.body["preferences"]["systemInstructions"]
        .as_str()
        .filter(|instructions| !instructions.trim().is_empty())
    {
        messages.push(json!({ "role": "system", "content": instructions }));
    }
    messages.extend(bounded_prompt);

    send_event(channel, "event: sources\ndata: []\n\n")?;
    send_event(
        channel,
        "event: activity\ndata: {\"status\":\"正在產生回答\"}\n\n",
    )?;
    let request_body = json!({
        "model": model,
        "messages": messages,
        "stream": true,
        "stream_options": { "include_usage": true },
        "max_tokens": prepared.body["preferences"]["maxTokens"].as_u64().unwrap_or(2048),
        "temperature": prepared.body["preferences"]["temperature"].as_f64().unwrap_or(0.4)
    });
    let response = reqwest::Client::builder()
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|_| "無法初始化 OpenRouter 連線。".to_string())?
        .post(format!("{OPENROUTER_URL}/chat/completions"))
        .bearer_auth(key)
        .header("X-OpenRouter-Title", "Impeller AI")
        .json(&request_body)
        .send()
        .await
        .map_err(|_| "無法連線至 OpenRouter，請重試這則訊息。".to_string())?;
    if !response.status().is_success() {
        return Err("OpenRouter 回覆失敗，請檢查模型與憑證後重試。".to_string());
    }

    let mut response = response;
    let mut buffer = Vec::new();
    let mut stream = ProviderStream::default();
    loop {
        let chunk = tokio::select! {
            result = response.chunk() => result.map_err(|_| "OpenRouter 串流連線中斷。".to_string())?,
            changed = cancellation.changed() => {
                if changed.is_ok() && *cancellation.borrow() {
                    return Err("聊天請求已取消。".to_string());
                }
                continue;
            }
        };
        let Some(chunk) = chunk else { break };
        buffer.extend_from_slice(&chunk);
        if buffer.len() > 1_048_576 {
            return Err("OpenRouter 串流資料超過單行大小限制。".to_string());
        }
        while let Some(newline) = buffer.iter().position(|byte| *byte == b'\n') {
            let mut line = buffer.drain(..=newline).collect::<Vec<_>>();
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            let line = String::from_utf8_lossy(&line);
            process_provider_line(&line, &mut stream, channel)?;
        }
        if stream.done {
            break;
        }
    }
    if !stream.done && !buffer.is_empty() {
        let line = String::from_utf8_lossy(&buffer);
        process_provider_line(&line, &mut stream, channel)?;
    }
    if !stream.done {
        return Err("OpenRouter 串流意外結束，未完成此回覆。".to_string());
    }
    stream.usage.call_id = request_id.to_string();
    let answer = if stream.answer.trim().is_empty() {
        "模型沒有產生文字回覆。".to_string()
    } else {
        stream.answer
    };
    let assistant_message_id = uuid::Uuid::new_v4().to_string();
    let completion = store.complete_chat(
        conversation_id,
        target_message_id,
        &assistant_message_id,
        &answer,
        model,
        &stream.usage,
    );
    if completion.status != 200 {
        return Err(completion.body["error"]
            .as_str()
            .unwrap_or("無法保存 AI 回覆。")
            .to_string());
    }
    send_event(
        channel,
        &format!("event: usage\ndata: {}\n\n", completion.body["usage"]),
    )?;
    send_event(
        channel,
        &format!(
            "event: complete\ndata: {}\n\n",
            json!({ "messageId": assistant_message_id })
        ),
    )?;
    send_event(channel, "data: [DONE]\n\n")
}

#[derive(Default)]
struct ProviderStream {
    answer: String,
    usage: ChatUsage,
    done: bool,
}

fn process_provider_line(
    line: &str,
    stream: &mut ProviderStream,
    channel: &Channel<String>,
) -> Result<(), String> {
    let Some(data) = line.strip_prefix("data: ") else {
        return Ok(());
    };
    if data == "[DONE]" {
        stream.done = true;
        return Ok(());
    }
    let value: Value =
        serde_json::from_str(data).map_err(|_| "OpenRouter 串流資料格式無效。".to_string())?;
    if value.get("error").is_some() {
        return Err("OpenRouter 串流回傳錯誤。".to_string());
    }
    if let Some(usage) = value.get("usage") {
        stream.usage.input_tokens = usage["prompt_tokens"].as_i64();
        stream.usage.output_tokens = usage["completion_tokens"].as_i64();
        stream.usage.cached_tokens = usage["prompt_tokens_details"]["cached_tokens"].as_i64();
        stream.usage.cost_usd = usage["cost"]
            .as_f64()
            .or_else(|| usage["cost"].as_str().and_then(|cost| cost.parse().ok()));
    }
    let delta = &value["choices"][0]["delta"];
    if delta["tool_calls"]
        .as_array()
        .is_some_and(|calls| !calls.is_empty())
    {
        return Err("模型回傳了尚未支援的工具呼叫；該工具未執行。".to_string());
    }
    if let Some(text) = delta["content"].as_str().filter(|text| !text.is_empty()) {
        if stream.answer.len() + text.len() > 100_000 {
            return Err("AI 回覆超過本機訊息大小限制。".to_string());
        }
        stream.answer.push_str(text);
        let chunk = json!({ "choices": [{ "delta": { "content": text } }] });
        send_event(channel, &format!("data: {chunk}\n\n"))?;
    }
    Ok(())
}

fn send_event(channel: &Channel<String>, event: &str) -> Result<(), String> {
    channel
        .send(event.to_string())
        .map_err(|_| "聊天視窗已關閉。".to_string())
}

fn send_stream_error(channel: &Channel<String>, message: String) {
    let _ = channel.send(format!(
        "event: error\ndata: {}\n\n",
        json!({ "error": message })
    ));
    let _ = channel.send("data: [DONE]\n\n".to_string());
}

fn normalize_model_catalog(payload: &Value) -> Vec<Value> {
    payload["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| {
            let id = model["id"].as_str()?;
            if id.is_empty() || id.len() > 160 || id.chars().any(char::is_whitespace) {
                return None;
            }
            let pricing = &model["pricing"];
            let supports_tools = model["supported_parameters"]
                .as_array()
                .is_some_and(|parameters| parameters.iter().any(|value| value == "tools"));
            Some(json!({
                "id": id,
                "name": model["name"].as_str().unwrap_or(id),
                "contextLength": model["context_length"].as_u64(),
                "pricing": {
                    "input": model_pricing_value(&pricing["prompt"]),
                    "output": model_pricing_value(&pricing["completion"])
                },
                "maxCompletionTokens": model["top_provider"]["max_completion_tokens"].as_u64(),
                "supportsTools": supports_tools
            }))
        })
        .collect()
}

fn model_pricing_value(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::to_string)
        .or_else(|| value.as_number().map(ToString::to_string))
}

fn failure(status: u16, message: &str) -> ApiReply {
    ApiReply {
        status,
        body: json!({ "error": message }),
    }
}

#[cfg(test)]
mod tests {
    use super::normalize_model_catalog;
    use serde_json::json;

    #[test]
    fn model_catalog_normalizes_metadata_without_invalid_ids() {
        let models = normalize_model_catalog(&json!({
            "data": [
                { "id": "openai/gpt-test", "name": "Test model", "context_length": 8192,
                  "pricing": { "prompt": "0.0001", "completion": "0.0002" },
                  "top_provider": { "max_completion_tokens": 2048 }, "supported_parameters": ["tools"] },
                { "id": "bad id", "name": "Invalid" },
                { "name": "Missing identifier" }
            ]
        }));
        assert_eq!(models.len(), 1);
        assert_eq!(models[0]["id"], "openai/gpt-test");
        assert_eq!(models[0]["pricing"]["input"], "0.0001");
        assert_eq!(models[0]["supportsTools"], true);
    }
}
