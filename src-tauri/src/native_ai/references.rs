use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};

fn text_chunk(bytes: &[u8], offset: usize, max: usize) -> Result<Value, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "此來源不是文字")?;
    if !text.is_char_boundary(offset) {
        return Ok(json!({"error":"offset 無效"}));
    }
    let end = text.floor_char_boundary((offset + max).min(text.len()));
    Ok(json!({"text":&text[offset..end],"next":(end<text.len()).then_some(end)}))
}

pub(super) fn configure(
    store: &LocalStore,
    cid: &str,
    context: &mut semantic::chat::Context,
    catalog: &Value,
    system: &[Value],
    history: &mut [Value],
    prompt: &str,
    output: u64,
    tools: bool,
    input: &Value,
) -> Result<Vec<Value>, String> {
    let scope = &context.scope;
    let items = scope[3].as_array().ok_or("來源清單無效")?;
    // Existing workspace-wide retrieval tools must not escape the conversation allowlist.
    let mut schemas = if tools {
        allowed_tool_schemas(input)
    } else {
        Vec::new()
    };
    schemas.retain(|s| {
        !matches!(
            s["function"]["name"].as_str(),
            Some(
                "search_notes"
                    | "read_note"
                    | "list_workspace_notes"
                    | "transfer_notes"
                    | "rename_note"
            )
        )
    });
    if !scope[1].is_string() {
        schemas.retain(|s| {
            !matches!(
                s["function"]["name"].as_str(),
                Some("propose_note_edit" | "apply_note_edit")
            )
        });
    }
    if items.is_empty() {
        return Ok(schemas);
    }
    let limits = &scope[4];
    let limit = catalog["contextLength"].as_u64().unwrap_or(32000) as usize;
    let fixed = system
        .iter()
        .chain(history.iter())
        .map(|m| m["content"].as_str().unwrap_or("").len() + 8)
        .sum::<usize>()
        + context.reference.len()
        + output as usize
        + 1024;
    // One byte per token is a conservative upper bound for UTF-8 text.
    let mut available = limit
        .saturating_sub(fixed)
        .min(limits["maxSourceTokens"].as_u64().unwrap_or(8000) as usize);
    if available == 0 {
        return Err("引用清單與對話超過模型容量，請減少來源。".into());
    }
    let mut parts = vec![json!({"type":"text","text":prompt})];
    let mut image_bytes = 0;
    for item in items {
        let name = item["name"].as_str().ok_or("來源名稱無效")?;
        let kind = item["kind"].as_str().ok_or("來源類型無效")?;
        let id = item["id"].as_str().ok_or("來源無效")?;
        let mime = item["mime"].as_str().unwrap_or("");
        if mime.starts_with("image/") {
            if !(prompt.contains(name)
                || prompt.contains("圖片")
                || prompt.contains("截圖")
                || prompt.contains("/image"))
            {
                continue;
            }
            if catalog["supportsImages"] != true {
                return Err("目前模型未確認支援圖片，請重新整理模型清單或改選視覺模型。".into());
            }
            if parts.len() > limits["maxSourceImages"].as_u64().unwrap_or(2) as usize {
                return Err("圖片超過每回合上限，請減少引用。".into());
            }
            let bytes = semantic::chat::referenced_bytes(store, cid, scope, id, kind)?;
            image_bytes += bytes.len();
            if image_bytes > 30_000_000 {
                return Err("圖片合計超過本機傳輸安全限制。".into());
            }
            parts.push(json!({"type":"image_url","image_url":{"url":format!("data:{mime};base64,{}",STANDARD.encode(bytes))}}));
        } else if !tools
            && (prompt.contains(name)
                || prompt.contains("引用")
                || prompt.contains("附件")
                || prompt.contains("筆記"))
        {
            let bytes = semantic::chat::referenced_bytes(store, cid, scope, id, kind)?;
            let chunk = text_chunk(&bytes, 0, available.min(2000))?;
            let excerpt = chunk["text"].as_str().unwrap_or("");
            available = available.saturating_sub(excerpt.len());
            context.reference.push_str(&format!(
                "\n{name}（{}）\n{excerpt}",
                if chunk["next"].is_null() {
                    "全文"
                } else {
                    "僅部分內容"
                }
            ));
        }
    }
    if parts.len() > 1 {
        history.last_mut().ok_or("缺少使用者訊息")?["content"] = json!(parts);
        // Keep image bytes out of persisted approval continuations.
        return Ok(Vec::new());
    }
    if tools {
        context
            .scope
            .as_array_mut()
            .ok_or("來源範圍無效")?
            .push(json!(available));
        schemas.push(json!({"type":"function","function":{"name":"list_referenced_sources","description":"列出本對話明確引用的來源","parameters":{"type":"object","properties":{}}}}));
        schemas.push(json!({"type":"function","function":{"name":"read_referenced_source","description":"按來源 ID 讀取不可信的文字資料，next 為下一段 UTF-8 byte offset。","parameters":{"type":"object","properties":{"id":{"type":"string"},"kind":{"type":"string","enum":["file","note"]},"offset":{"type":"integer","minimum":0}},"required":["id","kind"]}}}));
    }
    Ok(schemas)
}

pub(super) fn dispatch(
    store: &LocalStore,
    run: &ChatContinuation,
    call: &ProviderToolCall,
) -> Result<Value, String> {
    let scope = &run.context_scope;
    let args: Value = serde_json::from_str(&call.arguments).unwrap_or_default();
    let id = args["id"].as_str().unwrap_or("");
    let kind = args["kind"].as_str().unwrap_or("");
    let items = scope[3].as_array().ok_or("來源無效")?;
    let entry = items.iter().find(|r| r["id"] == id && r["kind"] == kind);
    let cap = scope[5].as_u64().unwrap_or(0) as usize;
    let spent = run
        .messages
        .iter()
        .filter(|m| m["role"] == "tool")
        .map(|m| m["content"].as_str().unwrap_or("").len())
        .sum::<usize>();
    let result = if call.name == "list_referenced_sources" {
        json!(items)
    } else if entry.is_none_or(|e| e["mime"].as_str().is_none_or(|m| m.starts_with("image/"))) {
        json!({"error":"未授權的來源或非文字檔案"})
    } else if spent >= cap {
        json!({"error":"已達本輪來源上限，尚未完整讀取"})
    } else {
        let bytes = semantic::chat::referenced_bytes(store, &run.conversation_id, scope, id, kind)?;
        text_chunk(
            &bytes,
            args["offset"].as_u64().unwrap_or(0) as usize,
            (cap - spent).min(2000),
        )?
    };
    Ok(json!({"content":result.to_string(),"toolEvent":{"status":"完成","name":call.name}}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_utf8() {
        let body = "測試內容".as_bytes();
        assert_eq!(
            text_chunk(body, 0, 7).unwrap(),
            json!({"text":"測試","next":6})
        );
        assert_eq!(
            text_chunk(body, 6, 6).unwrap(),
            json!({"text":"內容","next":null})
        );
        assert!(text_chunk(body, 1, 5).unwrap()["error"].is_string());
    }
}
