use super::*;

pub(super) async fn continue_agent_run(
    store: &LocalStore,
    cancellations: &ChatCancellations,
    cancellation: &mut watch::Receiver<bool>,
    channel: &Channel<String>,
    chat_key: &services::Chat,
    key: &str,
    run: &mut ChatContinuation,
) -> Result<bool, String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|_| "無法初始化對話服務連線。".to_string())?;
    drive_agent(
        store,
        cancellations,
        cancellation,
        channel,
        key,
        run,
        RoundProvider::Remote(&client, chat_key),
    )
    .await
}

pub(super) enum RoundProvider<'a> {
    Remote(&'a reqwest::Client, &'a services::Chat),
    #[cfg(test)]
    Fixed(&'a mut (dyn FnMut(&ChatContinuation, &[Value]) -> ProviderStream + Send)),
}

pub(super) fn check_run_scope(store: &LocalStore, run: &ChatContinuation) -> Result<(), String> {
    if !semantic::chat::permitted(store, &run.conversation_id, &run.context_scope) {
        return Err("筆記來源權限已變更，請重新提出問題。".into());
    }
    Ok(())
}

pub(super) async fn drive_agent(
    store: &LocalStore,
    cancellations: &ChatCancellations,
    cancellation: &mut watch::Receiver<bool>,
    channel: &Channel<String>,
    key: &str,
    run: &mut ChatContinuation,
    mut provider: RoundProvider<'_>,
) -> Result<bool, String> {
    loop {
        if *cancellation.borrow() {
            return Err("聊天請求已取消。".into());
        }
        if run.finish_after_move {
            return Ok(true);
        }
        check_run_scope(store, run)?;
        if let Some(call) = run.queued_calls.pop_front() {
            if !dispatch_queued(store, cancellations, cancellation, channel, key, run, call).await?
            {
                return Ok(false);
            }
            continue;
        }
        let tools = if run.tool_count < run.max_tool_calls && !run.tools_stopped {
            run.tools.as_slice()
        } else {
            &[]
        };
        let round = match &mut provider {
            RoundProvider::Remote(client, chat_key) => {
                stream_provider_round(
                    client,
                    chat_key,
                    &run.model,
                    &run.messages,
                    tools,
                    run.max_tokens,
                    run.temperature,
                    cancellation,
                    channel,
                )
                .await?
            }
            #[cfg(test)]
            RoundProvider::Fixed(next) => next(run, tools),
        };
        let output = if round.tool_calls.is_empty() {
            round.answer.clone()
        } else {
            json!(round.tool_calls.values().collect::<Vec<_>>()).to_string()
        };
        let mut usage = estimate_usage(
            round.usage,
            &json!(run.messages).to_string(),
            &output,
            &run.pricing,
        );
        usage.call_id = chat_call_id(&run.request_id, &run.usages);
        let usage_event = store.record_provider_usage(
            Some(&run.conversation_id),
            &run.model,
            "chat",
            &usage,
            match &provider {
                RoundProvider::Remote(_, chat) => &chat.provider,
                #[cfg(test)]
                RoundProvider::Fixed(_) => "openrouter",
            },
        )?;
        let mut usage_event = usage_event;
        usage_event["message_id"] = json!(run.target_message_id);
        send_event(channel, &format!("event: usage\ndata: {usage_event}\n\n"))?;
        run.usages.push(usage);
        run.answer.push_str(&round.answer);

        if round.tool_calls.is_empty() {
            return Ok(true);
        }
        let calls = round.tool_calls.into_values().collect::<Vec<_>>();
        let mut assistant_call = json!({
            "role": "assistant",
            "content": if round.answer.is_empty() { Value::Null } else { json!(round.answer) },
            "tool_calls": calls.iter().map(provider_tool_json).collect::<Vec<_>>()
        });
        if let Some(output) = round.response_output { assistant_call["response_output"] = output; }
        run.messages.push(assistant_call);
        let stop = if run.tools_stopped {
            Some((
                "工具鏈已停止，未執行",
                "工具鏈已停止，未執行後續工具。".to_string(),
            ))
        } else if run.tool_count >= run.max_tool_calls {
            Some((
                "達到工具上限",
                format!(
                    "已達本輪工具呼叫上限 {}，已停止後續工具步驟。",
                    run.max_tool_calls
                ),
            ))
        } else if calls.iter().filter(|c| is_write_tool(&c.name)).count() > 1 {
            Some(("同批包含多項寫入，整批未執行", "同一批工具呼叫包含多項寫入；為避免逐張確認後連續變更，整批均未執行。請一次確認一項操作。".into()))
        } else {
            None
        };
        if let Some((status, text)) = stop {
            for call in calls {
                apply_tool_result(
                    store,
                    run,
                    &call,
                    &json!({"content":text,"toolEvent":{"status":status}}),
                    channel,
                )?;
            }
            let suffix = format!("{}{text}", if run.answer.is_empty() { "" } else { "\n\n" });
            run.answer.push_str(&suffix);
            let chunk = json!({"choices":[{"delta":{"content":suffix}}]});
            send_event(channel, &format!("data: {chunk}\n\n"))?;
            return Ok(true);
        }
        let mut ids = HashSet::new();
        if calls.iter().any(|c| {
            c.id.is_empty() || !ids.insert(&c.id) || run.tool_events.iter().any(|e| e["id"] == c.id)
        }) {
            return Err("工具呼叫識別碼缺漏或重複，已停止執行。".into());
        }
        run.queued_calls = calls.into();
    }
}
