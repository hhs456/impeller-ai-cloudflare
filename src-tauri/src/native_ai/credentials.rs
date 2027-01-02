use super::services;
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
            (
                (*provider).to_string(),
                credential_status(active.as_deref()),
            )
        })
        .collect::<Vec<_>>();
    let mut values = Map::new();
    for entry in credentials {
        let (provider, status) = entry.await;
        values.insert(provider, status);
    }
    for (provider, web) in [("openrouter", false), ("tavily", true)] {
        values.get_mut(provider).unwrap()["available"] = json!(services::available(app, web).await);
    }
    Value::Object(values)
}

pub(crate) async fn read_credential(
    app: AppHandle,
    account: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || app.keyring().store.get_password(&account))
        .await
        .map_err(|_| "作業系統安全憑證儲存區無法使用。".to_string())?
        .map_err(|_| "作業系統安全憑證儲存區無法使用。".to_string())
}

pub async fn credential_configured(app: &AppHandle, provider: &str) -> bool {
    services::available(app, provider == "tavily").await
}

// Keep the mutation lock until the OS write actually finishes, even after a timeout.
pub(super) static MUTATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) async fn delete_credential(app: AppHandle, account: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || app.keyring().store.delete(&account))
        .await
        .map_err(|_| "無法從作業系統安全儲存區刪除憑證。".to_string())?
        .map_err(|_| "無法從作業系統安全儲存區刪除憑證。".to_string())
}

pub(super) fn removal_prompt(provider: &str, name: &str, chatgpt: bool) -> String {
    let scope = if cfg!(windows) {
        "同一 Windows 使用者共用此授權的其他安裝也會受影響。"
    } else {
        "僅清除此安裝的本機連線。"
    };
    let remote = if chatgpt {
        "將嘗試撤銷此 ChatGPT 登入。即使撤銷失敗也會清除本機憑證。"
    } else {
        "不會撤銷遠端授權。如有金鑰，請另至供應商撤銷。"
    };
    format!("解除 {provider}「{name}」？\n{scope}使用此連線的功能將停止。保留筆記與附件。\n{remote}")
}

pub async fn credential_request(
    app: &AppHandle,
    window: tauri::WebviewWindow,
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
    let Ok(guard) = MUTATION.try_lock() else {
        return failure(409, "正在處理憑證，請稍後再試。");
    };

    if method == "POST" && is_test {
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
        // A failed validation never touches the active credential.
        match tokio::time::timeout(Duration::from_secs(16), validate_credential(provider, key))
            .await
        {
            Ok(Ok(())) => (),
            Ok(Err(message)) => return failure(422, message),
            Err(_) => return failure(504, "供應商驗證逾時，請檢查網路後重試。"),
        }
        let status = credential_status(Some(key));
        let app = app.clone();
        let candidate = key.to_owned();
        let write = tauri::async_runtime::spawn_blocking(move || {
            let _guard = guard;
            app.keyring()
                .store
                .set_password(&active_account, &candidate)
                .is_ok()
        });
        let result = tokio::time::timeout(Duration::from_secs(8), write).await;
        model_cache.clear();
        return match result {
            Ok(Ok(true)) => ApiReply {
                status: 200,
                body: json!({ "ok": true, "credential": status }),
            },
            Err(_) => failure(504, "系統憑證庫寫入逾時，請重新啟動 App 確認儲存狀態。"),
            _ => failure(503, "驗證已通過，但無法寫入系統憑證庫。"),
        };
    }

    if method == "DELETE" && !is_test {
        let prompt = removal_prompt(provider, "原有金鑰", false);
        match crate::backup_preview::confirm_operation(window, prompt, false).await {
            Ok(true) => (),
            Ok(false) => return failure(409, "已取消刪除金鑰。"),
            Err(_) => return failure(503, "無法開啟原生確認，未刪除金鑰。"),
        }
        let pending_account = format!("{provider}.pending");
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

pub(super) async fn validate_credential(
    provider: &str,
    candidate: &str,
) -> Result<(), &'static str> {
    let client = match reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(15))
        .build()
    {
        Ok(client) => client,
        Err(_) => return Err("無法初始化驗證連線。"),
    };
    let response = if provider == "openai" {
        client
            .get("https://api.openai.com/v1/models")
            .bearer_auth(candidate)
            .send()
            .await
    } else if provider == "brave" {
        client
            .get("https://api.search.brave.com/res/v1/web/search?q=test&count=1")
            .header("X-Subscription-Token", candidate)
            .send()
            .await
    } else if provider == "openrouter" {
        client
            .get(format!("{OPENROUTER_URL}/key"))
            .headers(super::attribution("openrouter"))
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
    match response {
        Ok(r) if r.status().is_success() => Ok(()),
        Ok(r) if matches!(r.status().as_u16(), 401 | 403) => {
            Err("供應商拒絕存取，請確認 Key 和權限。")
        }
        Ok(_) => Err("供應商暫時無法完成驗證，請稍後重試。"),
        Err(e) if e.is_timeout() => Err("供應商驗證逾時，請檢查網路後重試。"),
        Err(_) => Err("無法連線至供應商，請檢查網路。"),
    }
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
