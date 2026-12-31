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
    let router = chat.provider == "openrouter" || chat.endpoint.is_some();
    let base = if router {
        chat.base()
    } else {
        "https://api.openai.com/v1"
    };
    let payload = if let Some(ep)=chat.endpoint.as_ref().filter(|ep|!ep.chat.is_empty()){
        json!({"data":[{"id":ep.chat}]})
    }else{
        let response = match reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            .build()
        {
            Ok(client) => {
                chat.send(client.get(format!("{base}/models"))).await
            }
            Err(_) => return failure(502, "無法載入對話服務模型目錄，請稍後重試。"),
        };
        match response {
            Ok(response) if response.status().is_success() => match response.json().await {
                Ok(payload) => payload,
                Err(_) => return failure(502, "無法載入對話服務模型目錄，請稍後重試。"),
            },
            Err(message) => return failure(502,&message),
            _ => return failure(502, "無法載入對話服務模型目錄，請稍後重試。"),
        }
    };
    let payload = if chat.provider == "chatgpt" {
        plan_catalog(&payload)
    } else {
        payload
    };
    let mut models = normalize_model_catalog(&payload);
    if chat.endpoint.is_some(){
        models.retain_mut(|model|{
            let Some(id)=model["id"].as_str().and_then(endpoint::chat_id) else{return false};
            model["id"]=json!(id);
            true
        });
    }
    if !router {
        models.retain(|v| {
            v["id"].as_str().is_some_and(|id| {
                direct_text(id)
            })
        });
        for model in &mut models {
            let id = model["id"].as_str().unwrap();
            let listed = payload["data"].as_array().and_then(|rows| rows.iter().find(|row| row["id"] == id));
            let tools = listed.and_then(|row| row["capabilities"]["function_calling"].as_bool())
                .or_else(|| listed.and_then(|row| row["supported_parameters"].as_array()).map(|params| params.iter().any(|p| p == "tools"))).unwrap_or_else(|| direct_tools(id));
            model["supportsTools"] = json!(tools);
            model["id"] = json!(format!("openai/{}", model["id"].as_str().unwrap()));
        }
    }
    if models.is_empty() {
        return failure(422, "此連線未列出可用的對話模型，請確認帳號授權或改選連線。");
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

// Plan discovery uses a different envelope from API-key model lists.
fn plan_catalog(payload: &Value) -> Value {
    let Some(rows) = payload["models"].as_array() else { return payload.clone() };
    let data = rows.iter().filter(|row| row["visibility"] == "list").filter_map(|row| {
        let slug = row["slug"].as_str()?;
        let mut model = row.clone();
        model["id"] = json!(slug);
        model["name"] = json!(row["display_name"].as_str().filter(|v| !v.is_empty()).unwrap_or(slug));
        model["context_length"] = row["context_window"].clone();
        Some(model)
    }).collect::<Vec<_>>();
    json!({"data":data})
}

#[test]
fn plan_models_preserve_order_and_exclude_hidden_entries() {
    let catalog = plan_catalog(&json!({"models":[
        {"visibility":"list","slug":"gpt-5","display_name":"Plan Five","context_window":32000},
        {"visibility":"hide","slug":"gpt-hidden"},
        {"visibility":"list","slug":"gpt-4.1"},
        {"visibility":"list"}
    ]}));
    let models = normalize_model_catalog(&catalog);
    assert_eq!(models.len(),2);
    assert_eq!(models[0]["name"],"Plan Five");
    assert_eq!(models[0]["contextLength"],32000);
    assert_eq!(models[1]["id"],"gpt-4.1");
}
