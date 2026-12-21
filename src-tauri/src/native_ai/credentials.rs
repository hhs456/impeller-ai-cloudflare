use super::{ModelCatalogCache, OPENROUTER_URL, failure};
use crate::local_db::ApiReply;
use serde_json::{Map, Value, json};
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_keyring_store::KeyringExt;

const PROVIDERS: [&str; 2] = ["openrouter", "tavily"];

pub async fn decorate_settings(body: &mut Value, app: &AppHandle, bootstrap: bool) {
    let settings = if bootstrap {
        &mut body["settings"]
    } else {
        body
    };
    settings["credentials"] = credential_statuses(app).await;
    settings["encryptionConfigured"] = Value::Bool(true);
}

fn credential_status(active: Option<&str>) -> Value {
    let configured = active.is_some();
    let masked = active
        .map(|key| {
            let suffix = key.chars().rev().take(4).collect::<String>();
            format!("********{}", suffix.chars().rev().collect::<String>())
        })
        .unwrap_or_default();
    json!({ "configured": configured, "valid": configured, "masked": masked })
}

async fn credential_statuses(app: &AppHandle) -> Value {
    let credentials = PROVIDERS
        .iter()
        .map(|provider| async move {
            let active = read_credential(app.clone(), format!("{provider}.active"))
                .await
                .ok()
                .flatten();
            ((*provider).to_string(), credential_status(active.as_deref()))
        })
        .collect::<Vec<_>>();
    let mut values = Map::new();
    for entry in credentials {
        let (provider, status) = entry.await;
        values.insert(provider, status);
    }
    Value::Object(values)
}

pub(crate) async fn read_credential(app: AppHandle, account: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || app.keyring().store.get_password(&account))
        .await
        .map_err(|_| "作業系統安全憑證儲存區無法使用。".to_string())?
        .map_err(|_| "作業系統安全憑證儲存區無法使用。".to_string())
}

pub async fn credential_configured(app: &AppHandle, provider: &str) -> bool {
    read_credential(app.clone(), format!("{provider}.active"))
        .await
        .is_ok_and(|credential| credential.is_some())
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_status_exposes_only_flags_and_masked_suffix() {
        assert_eq!(
            credential_status(Some("synthetic-secret-1234")),
            json!({ "configured": true, "valid": true, "masked": "********1234" })
        );
        assert_eq!(
            credential_status(None),
            json!({ "configured": false, "valid": false, "masked": "" })
        );
    }
}
