use super::*;

pub(super) fn cached_model(app: &AppHandle, model: &str) -> Option<Value> {
    use tauri::Manager;
    let cache = app.state::<ModelCatalogCache>();
    let guard = cache.0.lock().ok()?;
    guard.as_ref()?.1.iter().find(|m| m["id"] == model).cloned()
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
