use super::*;

pub(super) fn cached_model(app: &AppHandle, model: &str, account: &str) -> Option<Value> {
    use tauri::Manager;
    let cache = app.state::<ModelCatalogCache>();
    let guard = cache.0.lock().ok()?;
    let (expires, models, owner) = guard.as_ref()?;
    if owner != account || *expires <= Instant::now() {
        return None;
    }
    models.iter().find(|m| m["id"] == model).cloned()
}

pub async fn model_catalog_request(
    app: &AppHandle,
    cache: &ModelCatalogCache,
    w: &str,
    c: &str,
) -> ApiReply {
    let account = match services::selected(app, w, c, "chat") {
        Ok(id) => id,
        Err(e) => return failure(503, &e),
    };
    if let Ok(guard) = cache.0.lock() {
        if let Some((expires_at, models, owner)) = guard.as_ref() {
            if owner == &account && *expires_at > Instant::now() {
                return ApiReply {
                    status: 200,
                    body: json!({ "models": models }),
                };
            }
        }
    }
    let chat = match services::chat(app, w, c).await {
        Ok(chat) => chat,
        Err(message) => return failure(503, &message),
    };
    if account != chat.account {
        return failure(409, "對話連線已變更，請重試");
    };
    let router = chat.provider == "openrouter";
    let base = if router {
        OPENROUTER_URL
    } else {
        "https://api.openai.com/v1"
    };
    let response = match reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
    {
        Ok(client) => {
            client
                .get(format!("{base}/models"))
                .bearer_auth(chat.secret)
                .send()
                .await
        }
        Err(_) => return failure(502, "無法載入對話服務模型目錄，請稍後重試。"),
    };
    let payload: Value = match response {
        Ok(response) if response.status().is_success() => match response.json().await {
            Ok(payload) => payload,
            Err(_) => return failure(502, "無法載入對話服務模型目錄，請稍後重試。"),
        },
        _ => return failure(502, "無法載入對話服務模型目錄，請稍後重試。"),
    };
    let mut models = normalize_model_catalog(&payload);
    if !router {
        models.retain(|v| {
            v["id"].as_str().is_some_and(|id| {
                id.starts_with("gpt-") || id.starts_with("o3") || id.starts_with("o4")
            })
        });
        for model in &mut models {
            model["supportsTools"] = json!(direct_tools(model["id"].as_str().unwrap()));
            model["id"] = json!(format!("openai/{}", model["id"].as_str().unwrap()));
        }
    }
    if let Ok(mut guard) = cache.0.lock() {
        *guard = Some((
            Instant::now() + Duration::from_secs(120),
            models.clone(),
            account,
        ));
    }
    ApiReply {
        status: 200,
        body: json!({ "models": models }),
    }
}

pub(super) fn normalize_model_catalog(payload: &Value) -> Vec<Value> {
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
                "supportsTools": supports_tools,
                "supportsImages": model["architecture"]["input_modalities"].as_array().is_some_and(|a|a.iter().any(|v|v=="image"))
            }))
        })
        .collect()
}

pub(super) fn model_pricing_value(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::to_string)
        .or_else(|| value.as_number().map(ToString::to_string))
}
