use super::*;

#[test]
fn mixed_citation_order_survives_reload() {
    let mut sources = Vec::new();
    for (kind, expected) in [("note","N1"), ("web","W1"), ("note","N2"), ("web","W2")] {
        append_source(&mut sources, json!({"type":kind}));
        assert_eq!(sources.last().unwrap()["citation"], expected);
        sources = serde_json::from_value(json!(sources)).unwrap();
    }
    for _ in 0..20 { append_source(&mut sources, json!({"type":"note"})); }
    assert_eq!(sources.len(), 20);
}

#[test]
fn citation_batch_limits() {
    let note = json!({"type":"note","noteId":"a"});
    assert!(valid_batch(18, &[note.clone(), note.clone()]));
    assert!(!valid_batch(19, &[note.clone(), note.clone()]));
    assert!(!valid_batch(0, &[json!({"type":"web","url":"file:///private"}), note]));
}

fn valid_batch(existing: usize, sources: &[Value]) -> bool {
    sources.len() + existing <= 20 && sources.iter().all(|s| match s["type"].as_str() {
        Some("note") => s["noteId"].as_str().is_some_and(|id| !id.is_empty()),
        Some("web") => s["url"].as_str().is_some_and(crate::valid_web_url),
        _ => false,
    })
}

fn count_sources(sources: &[Value], kind: &str) -> usize {
    sources.iter().filter(|s| s["type"] == kind).count()
}

pub(super) fn append_source(sources: &mut Vec<Value>, mut source: Value) {
    if sources.len() >= 20 { return; }
    let Some(kind @ ("note" | "web")) = source["type"].as_str() else { return; };
    let prefix = if kind == "note" { "N" } else { "W" };
    let number = count_sources(sources, kind) + 1;
    source["citation"] = json!(format!("{prefix}{number}"));
    sources.push(source);
}

pub(super) const NATIVE_TOOL_NAMES: [&str; 36] = [
    "set_theme", "open_settings", "manual_sync", "build_semantic_index",
    "batch_move_notes",
    "manage_folder",
    "list_note_history",
    "read_note_history",
    "get_local_status",
    "search_notes_keyword",
    "search_notes_by_tag",
    "get_note_outline",
    "read_note_section",
    "search_notes",
    "read_note",
    "search_web",
    "propose_note_edit",
    "create_note",
    "rename_note",
    "apply_note_edit",
    "get_ui_guide",
    "list_workspaces",
    "list_conversations",
    "create_workspace",
    "update_workspace",
    "create_conversation",
    "update_conversation",
    "update_ai_preferences",
    "list_workspace_notes",
    "select_answer_variant",
    "edit_user_message",
    "rollback_user_message",
    "import_notes",
    "preview_import",
    "export_workspace",
    "transfer_notes",
];

pub(super) fn allowed_tool_schemas(input: &Value) -> Vec<Value> {
    input["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|tool| {
            tool["type"] == "function"
                && tool["function"]["name"]
                    .as_str()
                    .is_some_and(|name| NATIVE_TOOL_NAMES.contains(&name))
                && tool.to_string().len() <= 12_000
        })
        .take(NATIVE_TOOL_NAMES.len())
        .cloned()
        .collect()
}

pub(super) fn tool_capability(name: &str) -> Option<&'static str> {
    match name {
        "search_notes_keyword" | "search_notes_by_tag" | "get_note_outline" | "read_note_section"
        | "search_notes" | "read_note" | "list_workspace_notes" | "propose_note_edit" | "create_note" | "rename_note"
        | "apply_note_edit" | "import_notes" | "preview_import" | "export_workspace"
        | "transfer_notes" | "manage_folder" | "batch_move_notes" | "build_semantic_index"
        | "list_note_history" | "read_note_history" | "get_local_status" => Some("notes"),
        "search_web" => Some("web"),
        _ => None,
    }
}

pub(super) fn is_write_tool(name: &str) -> bool {
    matches!(
        name,
        "create_workspace"
            | "update_workspace"
            | "create_conversation"
            | "update_conversation"
            | "update_ai_preferences"
            | "create_note"
            | "rename_note"
            | "propose_note_edit"
            | "apply_note_edit"
            | "import_notes"
            | "transfer_notes"
            | "manual_sync"
            | "build_semantic_index"
            | "manage_folder"
            | "batch_move_notes"
            | "edit_user_message"
            | "rollback_user_message"
            | "select_answer_variant"
    )
}

pub(super) fn tool_arguments_hash(arguments: &str) -> String {
    let hash = sha2::Sha256::digest(arguments.as_bytes());
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(super) fn provider_tool_json(call: &ProviderToolCall) -> Value {
    json!({
        "id": call.id,
        "type": "function",
        "function": { "name": call.name, "arguments": call.arguments }
    })
}

pub(super) fn event_tool(run: &ChatContinuation, call: &ProviderToolCall, result: &Value) -> Value {
    let details = run
        .tool_labels
        .get(&call.name)
        .and_then(Value::as_str)
        .unwrap_or(&call.name);
    json!({
        "id": call.id,
        "order": run.tool_events.iter().position(|e| e["id"] == call.id).unwrap_or(run.tool_events.len()) + 1,
        "name": call.name,
        "label": details,
        "status": result["toolEvent"]["status"].as_str().unwrap_or("完成"),
        "detail": result["toolEvent"]["detail"].as_str().unwrap_or("")
    })
}

pub(super) fn count_dispatched_tool(run: &mut ChatContinuation, result: &Value) {
    match result["toolEvent"]["status"].as_str() {
        Some("參數無效" | "工具格式無效" | "缺少明確指令，未執行" | "未授權") =>
        {
            run.tools_stopped = true;
        }
        _ => run.tool_count += 1,
    }
}

pub(super) fn apply_tool_result(
    store: &LocalStore,
    run: &mut ChatContinuation,
    call: &ProviderToolCall,
    result: &Value,
    channel: &Channel<String>,
) -> Result<(), String> {
    let mut content = result["content"]
        .as_str()
        .unwrap_or("工具未回傳結果。")
        .to_string();
    if content.len() > 60_000 {
        content.truncate(content.floor_char_boundary(59_900));
        content.push_str("\n[本機安全限制：工具結果已截斷]");
    }
    let tool_event = event_tool(run, call, result);
    if let Some(existing) = run
        .tool_events
        .iter_mut()
        .find(|item| item["id"] == call.id)
    {
        *existing = tool_event.clone();
    } else {
        run.tool_events.push(tool_event.clone());
        run.timeline
            .push(json!({ "type": "tool", "toolId": call.id }));
    }
    if result["toolEvent"]["status"] == "失敗"
        || (result["stateChanged"] == true && matches!(call.name.as_str(),
            "edit_user_message" | "rollback_user_message" | "select_answer_variant" | "import_notes"))
    {
        run.tools_stopped = true;
    }

    if let Some(usage_value) = result.get("usage").filter(|value| value.is_object()) {
        let usage: ChatUsage = serde_json::from_value(usage_value.clone())
            .map_err(|_| "原生工具用量格式無效。".to_string())?;
        if !usage.call_id.is_empty()
            && !run
                .usages
                .iter()
                .any(|current| current.call_id == usage.call_id)
        {
            let model = if call.name == "search_notes" {
                result["usage"]["model"].as_str().unwrap_or(&run.model)
            } else {
                &run.model
            };
            let kind = result["usage"]["call_type"].as_str().unwrap_or("chat");
            let mut usage_event = if call.name == "propose_note_edit" {
                store.record_provider_usage(Some(&run.conversation_id), model, "proposal", &usage, &run.chat_provider)?
            } else {
                store.record_chat_usage(&run.conversation_id, model, kind, &usage)?
            };
            usage_event["message_id"] = json!(run.target_message_id);
            send_event(channel, &format!("event: usage\ndata: {usage_event}\n\n"))?;
            run.usages.push(usage);
        }
    }

    if let Some(sources) = result["sources"].as_array() {
        // Keep repeated results in order. Reject a whole batch if dropping a row
        // would make a later marker point at a different result.
        if valid_batch(run.sources.len(), sources) {
            for source in sources {
                let mut row = source.clone();
                for key in ["title", "path", "excerpt", "relation"] {
                    if let Some(value) = source[key].as_str() {
                        row[key] = json!(value.chars().take(1000).collect::<String>());
                    }
                }
                append_source(&mut run.sources, row);
            }
            if call.name == "read_note" && !sources.is_empty() {
                content.insert_str(0, &format!("[N{}] ", count_sources(&run.sources, "note")));
            }
        } else {
            content = "來源無效或超過 20 筆上限，未提供本批內容，請勿引用。".into();
        }
        send_event(
            channel,
            &format!(
                "event: sources\ndata: {}\n\n",
                Value::Array(run.sources.clone())
            ),
        )?;
    }
    run.messages.push(json!({ "role": "tool", "tool_call_id": call.id, "content": content }));
    send_event(channel, &format!("event: tool\ndata: {tool_event}\n\n"))?;
    send_event(
        channel,
        &format!(
            "event: timeline\ndata: {}\n\n",
            json!({ "entries": run.timeline, "tools": run.tool_events })
        ),
    )?;
    if let Some(download) = result.get("downloadAction") {
        send_event(channel, &format!("event: download\ndata: {download}\n\n"))?;
    }
    if result["stateChanged"] == true {
        send_event(
            channel,
            &format!(
                "event: state_changed\ndata: {}\n\n",
                json!({ "conversationId": run.conversation_id })
            ),
        )?;
    }
    if let Some(proposal) = result.get("proposal") {
        run.proposal = Some(proposal.clone());
        send_event(channel, &format!("event: proposal\ndata: {proposal}\n\n"))?;
    }
    Ok(())
}

pub(super) fn handle_tool_pause(
    store: &LocalStore,
    run: &mut ChatContinuation,
    call: &ProviderToolCall,
    result: &Value,
    channel: &Channel<String>,
) -> Result<bool, String> {
    let Some(pause) = result.get("pause") else {
        return Ok(false);
    };
    let approval_type = pause["kind"].as_str().unwrap_or_default();
    let capability = pause["capability"].as_str();
    if !matches!(approval_type, "capability" | "action")
        || (approval_type == "capability" && !matches!(capability, Some("notes") | Some("web")))
    {
        return Err("工具核准卡格式無效；未執行操作。".to_string());
    }
    let payload = pause.get("payload").cloned().unwrap_or(Value::Null);
    let mut payload = payload;
    if approval_type == "action" {
        let action_id = payload["actionId"].as_str().unwrap_or_default();
        let label = payload["label"].as_str().unwrap_or_default();
        let target = payload["target"].as_str().unwrap_or_default();
        let impact = payload["impact"].as_str().unwrap_or_default();
        if action_id.is_empty()
            || label.is_empty()
            || target.is_empty()
            || impact.is_empty()
            || target.chars().count() > 100_000
            || impact.chars().count() > 1_000
        {
            return Err("操作確認卡缺少完整目標或影響說明；未執行。".to_string());
        }
        payload["expiresAt"] = json!(now_ms() + 300_000);
        payload["requestId"] = json!(run.request_id);
        payload["targetMessageId"] = json!(run.target_message_id);
        payload["conversationId"] = json!(run.conversation_id);
    }
    if let Some(event) = result.get("embeddingUsage").filter(|v| v.is_object()) {
        let usage = serde_json::from_value(event.clone()).map_err(|_| "相似查詢用量格式無效。".to_string())?;
        run.usages.push(usage);
        let mut event = event.clone();
        event["message_id"] = json!(run.target_message_id);
        send_event(channel, &format!("event: usage\ndata: {event}\n\n"))?;
    }
    run.pending_tool_call = call.clone();
    run.pending_approval_token = None;
    run.pending_approval_decision = None;
    let waiting_event = event_tool(run, call, result);
    if let Some(existing) = run
        .tool_events
        .iter_mut()
        .find(|item| item["id"] == call.id)
    {
        *existing = waiting_event.clone();
    } else {
        run.tool_events.push(waiting_event.clone());
        run.timeline
            .push(json!({ "type": "tool", "toolId": call.id }));
    }
    send_event(channel, &format!("event: tool\ndata: {waiting_event}\n\n"))?;
    send_event(
        channel,
        &format!(
            "event: timeline\ndata: {}\n\n",
            json!({ "entries": run.timeline, "tools": run.tool_events })
        ),
    )?;
    let serialized =
        serde_json::to_value(&*run).map_err(|_| "無法保存原生 Agent 繼續狀態。".to_string())?;
    let approval = store.pause_agent_run(
        &run.conversation_id,
        &run.request_id,
        &run.target_message_id,
        run.tool_count,
        &serialized,
        approval_type,
        &call.id,
        &call.name,
        capability,
        &tool_arguments_hash(&call.arguments),
        &payload,
        now_ms() + 300_000,
    )?;
    let mut event = payload;
    if let Some(object) = event.as_object_mut() {
        object.remove("nativeIndexPlan");
        object.remove("nativeLocalPlan");
        object.remove("nativeTransferPlan");
        object.remove("nativeRenamePlan");
        object.remove("nativeCreateReview");
    }
    event["token"] = approval["token"].clone();
    if approval_type == "capability" {
        send_event(channel, &format!("event: consent\ndata: {event}\n\n"))?;
    } else {
        event["expiresAt"] = approval["expiresAt"].clone();
        send_event(
            channel,
            &format!("event: action_approval\ndata: {event}\n\n"),
        )?;
    }
    send_event(channel, "data: [DONE]\n\n")?;
    Ok(true)
}

pub(super) async fn dispatch_tool_call(
    run: &ChatContinuation,
    call: &ProviderToolCall,
    capability_approved: bool,
    action_approved: bool,
    cancellations: &ChatCancellations,
    cancellation: &mut watch::Receiver<bool>,
    channel: &Channel<String>,
    store: &LocalStore,
    key: &str,
) -> Result<Value, String> {
    if !NATIVE_TOOL_NAMES.contains(&call.name.as_str())
        || call.id.is_empty()
        || call.id.len() > 100
        || call.arguments.len() > 16_000
    {
        return Ok(
            json!({ "content": "工具名稱或參數不受支援；未執行。", "toolEvent": { "name": call.name, "status": "工具格式無效" } }),
        );
    }
    if call.name == "manual_sync" && !action_approved {
        let args:Value=serde_json::from_str(&call.arguments).unwrap_or_default();
        let label = match args["mode"].as_str() {
            Some("upload") => "手動上傳",
            Some("download") => "手動下載",
            Some("sync") => "同步（開啟複選上傳，勾選主站時先比對下載）",
            _ => return Ok(note_action_failed(call,"請指定上傳、下載或同步。")),
        };
        if args.as_object().is_none_or(|a|a.len()!=1) || *cancellation.borrow() {
            return Ok(note_action_failed(call,"參數無效或已取消。"));
        }
        return Ok(json!({"pause":{"kind":"action","payload":{
            "actionId":"sync.manual","label":"開啟手動同步","target":label,
            "impact":"適用整份本機資料集。核准只開啟視窗，仍需手動按開始並確認。上傳會先下載，伺服器可讀取內容。"
        }},"toolEvent":{"status":"等待操作確認"}}));
    }
    if call.name == "build_semantic_index" {
        if !capability_approved || *cancellation.borrow() { return Ok(note_action_failed(call,"未授權或已取消。")); }
        let once = run.approved_capabilities.iter().any(|s|s=="notes");
        return Ok(semantic::selection::agent_index(store,&run.conversation_id,once,&call.arguments,key,None,cancellation).await);
    }
    if matches!(call.name.as_str(), "batch_move_notes" | "manage_folder" | "list_note_history" | "read_note_history" | "get_local_status") {
        if *cancellation.borrow() { return Err("聊天請求已取消。".into()); }
        if !capability_approved {
            return Ok(json!({"content":"本輪未授權筆記。","toolEvent":{"status":"未授權"}}));
        }
        if is_write_tool(&call.name) {
            let args: Value = serde_json::from_str(&call.arguments).unwrap_or_default();
            let text = run.user_content.to_lowercase();
            // Deletion still requires a direct request. Other operations only build a preview.
            let remove = args["action"] == "RemoveEmpty";
            if text.trim().is_empty() || (remove && !["刪除","移除","delete","remove"].iter().any(|w| text.contains(w))) {
                return Ok(json!({"content":"請先明確指定操作與目標。","toolEvent":{"status":"缺少明確指令，未執行"}}));
            }
        }
        return Ok(crate::local_db::agent_local::execute(store, &run.conversation_id,
            run.approved_capabilities.iter().any(|s| s == "notes"), &call.name, &call.arguments, None));
    }
    if crate::local_db::retrieval::supports(&call.name) {
        if *cancellation.borrow() { return Err("聊天請求已取消。".into()); }
        if !capability_approved {
            return Ok(json!({"content":"本輪未授權筆記。","toolEvent":{"status":"未授權"}}));
        }
        return Ok(crate::local_db::retrieval::execute(store, &run.conversation_id,
            run.approved_capabilities.iter().any(|s| s == "notes"), &call.name,
            &call.arguments, count_sources(&run.sources, "note")));
    }
    if call.name == "search_notes" {
        if !capability_approved {
            return Ok(json!({ "content": "本輪未授權搜尋筆記。", "toolEvent": { "status": "未授權" } }));
        }
        let arguments = serde_json::from_str::<Value>(&call.arguments).unwrap_or_default();
        let query = arguments["query"].as_str().unwrap_or_default().trim();
        if query.is_empty() || query.encode_utf16().count() > 500 || query.contains('\0') {
            return Ok(json!({ "content": "筆記搜尋字詞無效。", "toolEvent": { "status": "工具格式無效" } }));
        }
        if *cancellation.borrow() {
            return Err("聊天請求已取消。".to_string());
        }
        let approved_once = run.approved_capabilities.iter().any(|item| item == "notes");
        return tokio::select! {
            biased;
            _ = cancellation.changed() => Err("聊天請求已取消。".to_string()),
            result = semantic::search_tool(store, key, &run.conversation_id, approved_once, query, count_sources(&run.sources, "note")) => Ok(result),
        };
    }
    let waiter = cancellations.register_tool_waiter(
        &run.request_id,
        &call.id,
        &call.name,
        capability_approved,
        action_approved,
    )?;
    let conversation_reply = store.request(
        &format!("/api/conversations/{}", run.conversation_id),
        "GET",
        None,
    );
    if conversation_reply.status != 200 {
        return Err("找不到目前對話；未執行工具。".to_string());
    }
    if call.name == "list_workspace_notes" {
        let args: Value = serde_json::from_str(&call.arguments).unwrap_or_default();
        if args["workspaceId"] != conversation_reply.body["conversation"]["workspace_id"] {
            return Err("僅可列出目前工作區的筆記".into());
        }
    }
    let event = json!({
        "requestId": run.request_id,
        "toolCallId": call.id,
        "conversationId": run.conversation_id,
        "targetMessageId": run.target_message_id,
        "userContent": run.user_content,
        "fileHandoffId": run.agent_file_handoff_id,
        "fileHandoff": run.agent_file_handoff,
        "toolCall": { "id": call.id, "name": call.name, "arguments": call.arguments },
        "conversation": conversation_reply.body["conversation"],
        "uiContext": run.ui_context,
        "availableTools": run.tools.iter().filter_map(|t| t["function"]["name"].as_str()).collect::<Vec<_>>(),
        "approved": run.approved_capabilities,
        "denied": run.denied_capabilities,
        "capabilityApproved": capability_approved,
        "actionApproved": action_approved,
        "tavilyConfigured": run.tavily_configured,
        "sourceOffset": count_sources(&run.sources, "web")
    });
    send_event(
        channel,
        &format!("event: native_tool_call\ndata: {event}\n\n"),
    )?;
    let mut result = tokio::select! {
        result = waiter => result.map_err(|_| "本機工具結果通道已關閉。".to_string()),
        changed = cancellation.changed() => {
            let _ = changed;
            Err("聊天請求已取消。".to_string())
        }
    }?;
    if call.name == "create_note" && result["pause"]["kind"] == "action" {
        if !capability_approved || action_approved || *cancellation.borrow() {
            return Ok(create_failed("沒有有效的建立授權。"));
        }
        let once = run.approved_capabilities.iter().any(|item| item == "notes");
        return tokio::select! {
            biased;
            _ = cancellation.changed() => Err("聊天請求已取消。".to_string()),
            preview = semantic::similarity::preview(store, &call.arguments, &run.conversation_id, once, key) =>
                Ok(preview.unwrap_or_else(create_failed)),
        };
    }
    if matches!(call.name.as_str(), "rename_note" | "transfer_notes") {
        let rename = call.name == "rename_note";
        if !capability_approved
            || action_approved
            || *cancellation.borrow()
            || result["pause"]["kind"] != "action"
        {
            return Ok(note_action_failed(call, "未取得有效筆記操作要求或授權。"));
        }
        let args = serde_json::from_str::<Value>(&call.arguments).unwrap_or(Value::Null);
        let once = run.approved_capabilities.iter().any(|item| item == "notes");
        let preview = store.agent_note_action(&run.conversation_id, &run.request_id, once, rename, &args, None);
        if preview.status != 200 {
            return Ok(note_action_failed(
                call,
                preview.body["error"]
                    .as_str()
                    .unwrap_or("無法預覽筆記操作。"),
            ));
        }
        let plan = &preview.body["plan"];
        result = json!({"content":"","pause":{"kind":"action"},"toolEvent":{"name":call.name,"status":"等待操作確認"}});
        if rename {
            result["pause"]["payload"] = json!({
                "actionId":"notes.rename","label":"重新命名筆記",
                "target":format!("{}：{} V{} → {}", plan["workspace"],plan["path"],plan["version"],plan["newPath"]),
                "impact":"只改路徑與標題，不改寫正文。版本、錨定或 Wiki 檢查失敗時取消。",
                "nativeRenamePlan": plan
            });
            return Ok(result);
        }
        if plan["blocked"]
            .as_array()
            .is_some_and(|items| !items.is_empty())
        {
            return Ok(note_action_failed(
                call,
                &plan["blocked"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("；"),
            ));
        }
        let lines = |key: &str, render: fn(&Value) -> String| {
            plan[key]
                .as_array()
                .into_iter()
                .flatten()
                .map(render)
                .collect::<Vec<_>>()
                .join("；")
        };
        let notes = lines("notes", |note| {
            let anchor = &note["anchor"];
            let conversation = if anchor.is_object() {
                format!(" ＋錨定對話 {}", anchor["title"])
            } else {
                String::new()
            };
            format!("{} V{}{conversation}", note["path"], note["version"])
        });
        let conflicts = lines("conflictVersions", Value::to_string);
        let impacts = lines("linkImpacts", |link| {
            let direction = if link["direction"] == "incoming" {
                "入向"
            } else {
                "出向"
            };
            let source = link
                .get("sourcePath")
                .map(|path| format!("（來源 {path}）"))
                .unwrap_or_default();
            format!(
                "{} {direction}影響 {}{source}",
                link["notePath"], link["target"]
            )
        });
        let move_notes = plan["mode"] == "move";
        let target = format!(
            "來源 {} → 目標 {}；{}：{notes}；路徑衝突（略過）：{}；可能失效的 Wiki 連結（{}）：{}",
            plan["source"]["name"],
            plan["target"]["name"],
            if move_notes {
                "移動筆記"
            } else {
                "複製筆記"
            },
            if conflicts.is_empty() {
                "無"
            } else {
                &conflicts
            },
            plan["linkImpactCount"],
            if impacts.is_empty() { "無" } else { &impacts }
        );
        let impact = if move_notes {
            "錨定筆記與對話成組移動；不改寫 Wiki 連結。衝突項目略過；提交前若版本或影響已變更，整批不寫入。"
        } else {
            "只複製筆記，不複製對話或改寫 Wiki 連結。衝突項目略過；提交前若版本或影響已變更，整批不寫入。"
        };
        result["pause"]["payload"] = json!({
            "actionId": "notes.transfer", "label": "跨工作區移轉或複製筆記", "target": target, "impact": impact,
            "nativeTransferPlan": plan
        });
    }

    Ok(result)
}

pub(super) fn create_failed(message: &str) -> Value {
    json!({ "content": message, "toolEvent": { "name": "create_note", "status": "未建立筆記" } })
}

pub(super) fn note_action_failed(call: &ProviderToolCall, message: &str) -> Value {
    json!({ "content": message, "toolEvent": { "name": call.name, "status": match call.name.as_str() { "rename_note" => "未重新命名", "transfer_notes" => "未執行移轉", _ => "未執行操作" } } })
}

pub(super) fn commit_approved_note_action(
    store: &LocalStore,
    call: &ProviderToolCall,
    token: &str,
    approval: &Value,
    conversation: &str,
    once: bool,
    now: i64,
) -> Result<Value, String> {
    if !store.consume_agent_approval(token, "approved", now)? {
        return Ok(note_action_failed(
            call,
            "一次性操作核准已被使用或逾時；未執行操作。",
        ));
    }
    if matches!(call.name.as_str(), "manage_folder" | "batch_move_notes") {
        return Ok(crate::local_db::agent_local::execute(store, conversation, once,
            &call.name, &call.arguments, Some(&approval["payload"]["nativeLocalPlan"])));
    }
    let Some(plan) = approval["payload"]
        .get(if call.name == "rename_note" {
            "nativeRenamePlan"
        } else {
            "nativeTransferPlan"
        })
        .filter(|plan| plan.is_object())
    else {
        return Ok(note_action_failed(
            call,
            "找不到與此核准綁定的原生操作預覽；請重新預覽。",
        ));
    };
    let args = serde_json::from_str::<Value>(&call.arguments).unwrap_or(Value::Null);
    let reply = store.agent_note_action(
        conversation,
        approval["requestId"].as_str().unwrap_or_default(),
        once,
        call.name == "rename_note",
        &args,
        Some(plan),
    );
    if reply.status != 200 {
        return Ok(note_action_failed(
            call,
            reply.body["error"].as_str().unwrap_or("筆記操作未完成。"),
        ));
    }
    if call.name == "rename_note" {
        return Ok(json!({"content":reply.body.to_string(),"stateChanged":true,
            "toolEvent":{"name":call.name,"status":"已重新命名","detail":reply.body["path"]}}));
    }
    let count = |key: &str| reply.body[key].as_array().map_or(0, Vec::len);
    let (moved, copied, skipped) = (count("moved"), count("copied"), count("skippedConflicts"));
    Ok(
        json!({ "content": reply.body.to_string(), "stateChanged": moved + copied > 0,
        "toolEvent": { "name": call.name, "status": if moved + copied > 0 {"移轉／複製完成"} else {"全數衝突，未變更"}, "detail": format!("{moved} 移動、{copied} 複製、{skipped} 衝突略過") } }),
    )
}

// prepare_chat uses the first model call ID to reject duplicate retries.
// Embedding usage may already exist before that call.
pub(super) async fn dispatch_queued(
    store: &LocalStore,
    cancellations: &ChatCancellations,
    cancellation: &mut watch::Receiver<bool>,
    channel: &Channel<String>,
    key: &str,
    run: &mut ChatContinuation,
    call: ProviderToolCall,
) -> Result<bool, String> {
    if run.tools_stopped || run.tool_count >= run.max_tool_calls {
        let status = if run.tools_stopped {
            "工具鏈已停止，未執行"
        } else {
            "達到工具上限，未執行"
        };
        apply_tool_result(
            store,
            run,
            &call,
            &json!({"content":status,"toolEvent":{"status":status}}),
            channel,
        )?;
        return Ok(true);
    }
    if !run
        .tools
        .iter()
        .any(|tool| tool["function"]["name"] == call.name)
    {
        let result = json!({ "content": "模型呼叫了未提供的工具；未執行。", "toolEvent": { "name": call.name, "status": "工具未提供" } });
        apply_tool_result(store, run, &call, &result, channel)?;
        run.tools_stopped = true;
        return Ok(true);
    }
    if matches!(call.name.as_str(),"read_referenced_source"|"list_referenced_sources"){
        let result=super::references::dispatch(store,run,&call)?;
        count_dispatched_tool(run,&result);
        apply_tool_result(store,run,&call,&result,channel)?;
        return Ok(true);
    }
    if call.name=="apply_note_edit"{
        let args:Value=serde_json::from_str(&call.arguments).unwrap_or_default();
        if !run.context_scope[1].is_string() || args["noteId"]!=run.context_scope[1]{
            return Err("提案目標不在目前對話的主筆記範圍。".into())
        }
    }
    let args_hash = tool_arguments_hash(&call.arguments);
    if run.denied_actions.contains(&args_hash) {
        let result = json!({ "content": "使用者已拒絕此操作；沒有再次詢問，也沒有執行。", "toolEvent": { "name": call.name, "status": "先前已拒絕，未執行" } });
        apply_tool_result(store, run, &call, &result, channel)?;
        run.tools_stopped = true;
        return Ok(true);
    }
    let capability = tool_capability(&call.name);
    let mut capability_authorized = capability.is_none();
    if let Some(capability) = capability {
        if capability == "web" && !run.tavily_configured {
            let result = json!({ "content": "沒有可用的搜尋連線；沒有執行網路搜尋。", "toolEvent": { "name": call.name, "status": "網路憑證未設定" } });
            apply_tool_result(store, run, &call, &result, channel)?;
            run.tools_stopped = true;
            return Ok(true);
        }
        if run
            .denied_capabilities
            .iter()
            .any(|denied| denied == capability)
        {
            let result = json!({ "content": "使用者已拒絕此能力；沒有存取資料，也沒有再次詢問。", "toolEvent": { "name": call.name, "status": "本輪能力已拒絕" } });
            apply_tool_result(store, run, &call, &result, channel)?;
            run.tools_stopped = true;
            return Ok(true);
        }
        let conversation = store
            .request(
                &format!("/api/conversations/{}", run.conversation_id),
                "GET",
                None,
            )
            .body["conversation"]
            .clone();
        let enabled = if capability == "notes" {
            conversation["notes_enabled"].as_i64() == Some(1)
        } else {
            !run.ask_search && conversation["web_enabled"].as_i64() == Some(1)
        };
        let approved = run
            .approved_capabilities
            .iter()
            .any(|value| value == capability);
        capability_authorized = enabled || approved;
        if !enabled && !approved {
            let purpose = if capability == "notes" {
                "依你的要求存取目前對話範圍內的私人筆記"
            } else {
                "依你的要求搜尋公開網頁"
            };
            let target = if capability == "web" {
                serde_json::from_str::<Value>(&call.arguments)
                    .ok()
                    .and_then(|args| args["query"].as_str().map(str::to_string))
                    .unwrap_or_else(|| run.user_content.clone())
            } else {
                run.user_content.clone()
            };
            let pause = json!({ "pause": { "kind": "capability", "capability": capability,
                "payload": { "capability": capability, "label": if capability == "notes" { "筆記" } else { "網路搜尋" },
                    "purpose": purpose, "target": target.chars().take(300).collect::<String>(), "sequence": 1, "total": 1 } },
                "toolEvent": { "name": call.name, "status": "等待本輪授權", "detail": target.chars().take(120).collect::<String>() } });
            if handle_tool_pause(store, run, &call, &pause, channel)? {
                return Ok(false);
            }
        }
    }
    let result = dispatch_tool_call(
        run,
        &call,
        capability_authorized,
        false,
        cancellations,
        cancellation,
        channel,
        store,
        key,
    )
    .await?;
    if handle_tool_pause(store, run, &call, &result, channel)? {
        return Ok(false);
    }
    if is_write_tool(&call.name)
        && result["toolEvent"]["status"]
            .as_str()
            .is_some_and(|status| {
                ["已建立", "已更新", "已套用", "已重新命名"]
                    .iter()
                    .any(|word| status.contains(word))
            })
    {
        return Err("原生工具預檢回傳成功但未提供確認卡；為避免未核准寫入已中止請求。".into());
    }
    count_dispatched_tool(run, &result);
    apply_tool_result(store, run, &call, &result, channel)?;
    Ok(true)
}
