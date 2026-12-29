use super::{
    LocalStore, ProviderToolCall, commit_approved_note_action, normalize_model_catalog,
    tool_arguments_hash,
};
use serde_json::json;

#[tokio::test]
async fn native_chat_web_fallback_only_for_enabled_non_tool_models() {
    for (enabled, tools) in [(false, false), (false, true), (true, true)] {
        let result = super::chat_web_context(enabled, tools, "question", async |_| {
            panic!("unexpected automatic search")
        }).await;
        assert_eq!(result, Default::default());
    }
    let (text, sources) = super::chat_web_context(true, false, &"問".repeat(501), async |q| {
        assert_eq!(q, "問".repeat(500));
        Ok(vec![json!({"title":"來源","url":"https://example.test","excerpt":"文".repeat(700)}); 4])
    }).await;
    assert!(text.contains("[W1] 來源"));
    assert_eq!(sources.len(), 3);
    assert_eq!(sources[0]["excerpt"], "文".repeat(600));
    let (text, sources) = super::chat_web_context(true, false, "filtered", async |_| {
        Ok(vec![json!({"url":"javascript:alert(1)"}), json!({"url":"https://example.test","title":"安全"})])
    }).await;
    assert!(text.contains("[W1] 安全") && sources.len() == 1);
    let (text, sources) = super::chat_web_context(true, false, "question", async |_| {
        Err("offline".into())
    }).await;
    assert!(text.contains("失敗") && sources.is_empty());
}

#[tokio::test]
async fn native_chat_web_round_trip() {
    use super::*;
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let ws = store.request("/api/workspaces", "POST", Some(r#"{"name":"Web"}"#));
    let body = json!({
        "workspaceId":ws.body["workspace"]["id"], "webEnabled":true, "notesEnabled":false
    });
    let chat = store.request_with_web("/api/conversations", "POST", Some(&body.to_string()), true);
    let id = chat.body["conversation"]["id"].as_str().unwrap();
    let source = json!({"type":"web","url":"https://example.test/","title":"來源","excerpt":"資料"});
    for tools in [false, true] {
        let request = if tools { "tool" } else { "fallback" };
        let prepared = store.prepare_chat_with_web(id, request, "查詢", None, true);
        assert_eq!(prepared.status, 200);
        let model = prepared.body["conversation"]["model"].as_str().unwrap();
        let enabled = prepared.body["conversation"]["web_enabled"] == 1;
        let (text, sources) = chat_web_context(enabled, tools, "查詢", async |query| {
            assert!(!tools && store.permits_web_query(id, request, &query, model));
            Ok(vec![source.clone()])
        }).await;
        let mut labeled = Vec::new();
        for item in sources { super::tool_dispatch::append_source(&mut labeled, item); }
        let mut expected = source.clone();
        expected["citation"] = json!("W1");
        let prompt = json!({"role":"user","content":"查詢"});
        let ctx = semantic::chat::prepare(&store, id, std::slice::from_ref(&prompt), "")
            .await.unwrap();
        let mut run = ChatContinuation {
            conversation_id: id.into(),
            request_id: request.into(),
            target_message_id: request.into(),
            model: model.into(),
            max_tool_calls: 1,
            tavily_configured: true,
            context_scope: ctx.scope,
            sources: labeled,
            ..Default::default()
        };
        if tools {
            run.tools = allowed_tool_schemas(&json!({"tools":[
                {"type":"function","function":{"name":"search_web"}}
            ]}));
        } else {
            assert!(text.contains("[W1] 來源"));
            run.messages.push(json!({"role":"system","content":text}));
        }
        run.messages.push(prompt);
        let pending = std::sync::Arc::new(ChatCancellations::default());
        let bridge = pending.clone();
        let result = json!({"content":"[W1] 來源","sources":[source]});
        let channel = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(data) = body {
                let event = serde_json::from_str::<String>(&data).unwrap();
                if event.starts_with("event: native_tool_call") {
                    assert!(tools && bridge.authorize_tool_operation(request, "web", "search_web"));
                    submit_tool_result(&bridge, request, "web", result.clone()).unwrap();
                    assert!(!bridge.authorize_tool_operation(request, "web", "search_web"));
                }
            }
            Ok(())
        });
        let (_tx, mut cancel) = watch::channel(false);
        let mut rounds = 0;
        let mut provider = |state: &ChatContinuation, schemas: &[Value]| {
            rounds += 1;
            let mut round = ProviderStream::default();
            if tools && rounds == 1 {
                assert_eq!(schemas.len(), 1);
                assert!(state.sources.is_empty());
                round.tool_calls.insert(0, ProviderToolCall {
                    id: "web".into(), name: "search_web".into(),
                    arguments: json!({"query":"查詢"}).to_string(),
                });
            } else {
                assert!(schemas.is_empty());
                assert_eq!(state.sources, vec![expected.clone()]);
                round.answer = "回答 [W1]".into();
            }
            round
        };
        assert!(drive_agent(&store, &pending, &mut cancel, &channel, "", &mut run,
            RoundProvider::Fixed(&mut provider)).await.unwrap());
        assert_eq!(rounds, if tools { 2 } else { 1 });
        let usage = run.usages.iter().map(|u| u.call_id.clone()).collect::<Vec<_>>();
        assert_eq!(usage.len(), rounds);
        let reply = store.complete_chat(id, request, &format!("{request}-answer"),
            &run.answer, model, None, &usage, &json!({"sources":run.sources}));
        assert_eq!(reply.status, 200);
        let history = store.request(&format!("/api/conversations/{id}"), "GET", None);
        let answer = history.body["messages"].as_array().unwrap().last().unwrap();
        assert_eq!(answer["id"], format!("{request}-answer"));
        assert_eq!(answer["sources"], json!([expected]).to_string());
    }
}

#[tokio::test]
async fn agent_batch_resumes_without_resending_or_exceeding_budget() {
    use super::*;
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Batch"}"#));
    let home = &workspace.body["workspace"]["id"];
    let conversation = store.request(
        "/api/conversations",
        "POST",
        Some(&json!({"workspaceId":home,"notesEnabled":false}).to_string()),
    );
    let id = conversation.body["conversation"]["id"].as_str().unwrap();
    assert_eq!(
        store.prepare_chat(id, "batch", "question", None).status,
        200
    );
    let prompt = json!({"role":"user","content":"question"});
    let context = semantic::chat::prepare(&store, id, std::slice::from_ref(&prompt), "")
        .await
        .unwrap();
    assert!(context.sources.is_empty());
    let mut run = ChatContinuation {
        conversation_id: id.into(),
        request_id: "batch".into(),
        target_message_id: "batch".into(),
        model: "test/model".into(),
        max_tool_calls: 2,
        tools: vec![json!({"function":{"name":"search_notes"}})],
        messages: vec![prompt.clone()],
        context_scope: context.scope,
        ..Default::default()
    };
    let cancellations = ChatCancellations::default();
    let (_tx, mut cancel) = watch::channel(false);
    let (send, events) = std::sync::mpsc::channel();
    let channel = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(data) = body {
            send.send(serde_json::from_str::<String>(&data).unwrap())
                .unwrap();
        }
        Ok(())
    });
    let mut rounds = 0;
    let mut provider = |state: &ChatContinuation, tools: &[Value]| {
        rounds += 1;
        assert_eq!(state.messages[0], prompt);
        if rounds == 1 {
            assert_eq!(tools.len(), 1);
            let tool_calls = (0..3)
                .map(|i| {
                    (
                        i,
                        ProviderToolCall {
                            id: format!("call{i}"),
                            name: "search_notes".into(),
                            arguments: json!({"query":format!("測試{i}")}).to_string(),
                        },
                    )
                })
                .collect();
            ProviderStream {
                tool_calls,
                ..Default::default()
            }
        } else {
            assert_eq!(rounds, 2);
            assert!(tools.is_empty());
            assert_eq!(state.messages.len(), 5);
            assert_eq!(state.messages[1]["tool_calls"].as_array().unwrap().len(), 3);
            for i in 0..3 {
                assert_eq!(state.messages[i + 2]["tool_call_id"], format!("call{i}"));
            }
            assert!(
                state.messages[4]["content"]
                    .as_str()
                    .unwrap()
                    .contains("上限")
            );
            ProviderStream {
                answer: "完成".into(),
                ..Default::default()
            }
        }
    };
    assert!(
        !drive_agent(
            &store,
            &cancellations,
            &mut cancel,
            &channel,
            "",
            &mut run,
            RoundProvider::Fixed(&mut provider)
        )
        .await
        .unwrap()
    );
    assert_eq!(run.tool_count, 0);
    let consent = events
        .try_iter()
        .find(|e| e.starts_with("event: consent"))
        .unwrap();
    let data: Value = serde_json::from_str(consent.split_once("data: ").unwrap().1).unwrap();
    let input = json!({"approvalToken":data["token"],"approvalDecision":"approved"});
    let path = format!("/api/conversations/{id}");
    for enabled in [true, false] {
        assert_eq!(
            store
                .request(
                    &path,
                    "PATCH",
                    Some(&json!({"notesEnabled":enabled}).to_string())
                )
                .status,
            200
        );
        if enabled {
            let denied = ChatContinuation::resume(
                &store,
                &cancellations,
                &mut cancel,
                &channel,
                "",
                &input,
                id,
                "batch",
                "batch",
            )
            .await;
            assert!(matches!(denied, Err(e) if e.contains("來源")));
        }
    }
    let mut resumed = ChatContinuation::resume(
        &store,
        &cancellations,
        &mut cancel,
        &channel,
        "",
        &input,
        id,
        "batch",
        "batch",
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(resumed.tool_count, 1);
    assert_eq!(resumed.queued_calls.len(), 2);
    assert!(
        drive_agent(
            &store,
            &cancellations,
            &mut cancel,
            &channel,
            "",
            &mut resumed,
            RoundProvider::Fixed(&mut provider)
        )
        .await
        .unwrap()
    );
    assert_eq!(rounds, 2);
    assert_eq!(resumed.tool_count, 2);
    assert_eq!(resumed.usages.len(), 2);
    assert_eq!(
        store.request(&path, "GET", None).body["usage"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(
        ChatContinuation::resume(
            &store,
            &cancellations,
            &mut cancel,
            &channel,
            "",
            &input,
            id,
            "batch",
            "batch"
        )
        .await
        .is_err()
    );
}

#[tokio::test]
async fn agent_batch_blocks_multiple_writes_without_extra_round() {
    use super::*;
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Writes"}"#));
    let home = &workspace.body["workspace"]["id"];
    let conversation = store.request(
        "/api/conversations",
        "POST",
        Some(&json!({"workspaceId":home,"notesEnabled":false}).to_string()),
    );
    let id = conversation.body["conversation"]["id"].as_str().unwrap();
    let mut run = ChatContinuation {
        conversation_id: id.into(),
        request_id: "writes".into(),
        target_message_id: "writes".into(),
        model: "test/model".into(),
        max_tool_calls: 3,
        tools: vec![json!({"function":{"name":"create_workspace"}})],
        context_scope: json!([false, null, [home]]),
        ..Default::default()
    };
    let (_tx, mut cancel) = watch::channel(false);
    let mut rounds = 0;
    let mut next = |_: &ChatContinuation, _: &[Value]| {
        rounds += 1;
        assert_eq!(rounds, 1);
        let tool_calls = (0..2)
            .map(|i| {
                (
                    i,
                    ProviderToolCall {
                        id: format!("write{i}"),
                        name: "create_workspace".into(),
                        arguments: json!({"name":format!("測試{i}")}).to_string(),
                    },
                )
            })
            .collect();
        ProviderStream {
            tool_calls,
            ..Default::default()
        }
    };
    let provider = RoundProvider::Fixed(&mut next);
    assert!(
        drive_agent(
            &store,
            &ChatCancellations::default(),
            &mut cancel,
            &Channel::new(|_| Ok(())),
            "",
            &mut run,
            provider
        )
        .await
        .unwrap()
    );
    assert_eq!(run.tool_count, 0);
    assert_eq!(run.usages.len(), 1);
    assert_eq!(run.tool_events.len(), 2);
    assert!(run.answer.contains("整批均未執行"));
}

#[test]
fn native_usage_estimates_and_snapshots_prices() {
    use super::{estimate_usage, provider_usage};
    let prices = json!({"input":"0.000001","output":"0.000002"});
    let mut usage = estimate_usage(Default::default(), "輸入", "回覆", &prices);
    usage.call_id = "synthetic".into();
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Usage"}"#));
    let conversation = store.request(
        "/api/conversations",
        "POST",
        Some(&json!({"workspaceId":workspace.body["workspace"]["id"]}).to_string()),
    );
    let id = conversation.body["conversation"]["id"].as_str().unwrap();
    let event = store
        .record_chat_usage(id, "test/model", "chat", &usage)
        .unwrap();
    let history = store.request(&format!("/api/conversations/{id}"), "GET", None);
    for row in [&event, &history.body["usage"][0]] {
        assert_eq!(row["input_tokens"], 2);
        assert_eq!(row["output_tokens"], 2);
        assert_eq!(row["usage_status"], "estimated");
        assert_eq!(row["cost_source"], "estimated");
        assert_eq!(row["input_price_per_million"], 1.0);
        assert_eq!(row["output_price_per_million"], 2.0);
        assert_eq!(row["cost_usd"], 0.000006);
    }
    let partial = provider_usage(&json!({"prompt_tokens":-1,"input_tokens":120,
        "input_tokens_details":{"cached_tokens":50},"total_cost":0}));
    let mixed = estimate_usage(partial, "abc", "abcd", &prices);
    assert_eq!(mixed.input_tokens, Some(120));
    assert_eq!(mixed.output_tokens, Some(2));
    assert_eq!(mixed.cached_tokens, Some(50));
    assert_eq!(mixed.cost_usd, Some(0.0));
    assert_eq!(json!(mixed)["usage_status"], "estimated");
    assert!(!mixed.estimated_cost);
    let actual =
        provider_usage(&json!({"prompt_tokens":120,"completion_tokens":30,"cost":0.0004}));
    let exact = estimate_usage(actual, "", "", &prices);
    assert_eq!(json!(exact)["usage_status"], "actual");
    assert_eq!(exact.cost_usd, Some(0.0004));
    let missing = estimate_usage(Default::default(), "", "", &json!({"input":"-1"}));
    assert_eq!(json!(missing)["usage_status"], "unavailable");
    assert!(missing.cost_usd.is_none());
}

#[test]
fn chat_retry_with_embedding_rejects_replay_and_duplicate_settlement() {
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Retry"}"#));
    let conversation = store.request(
        "/api/conversations",
        "POST",
        Some(&json!({"workspaceId":workspace.body["workspace"]["id"]}).to_string()),
    );
    let id = conversation.body["conversation"]["id"].as_str().unwrap();
    assert_eq!(store.prepare_chat(id, "parent", "question", None).status, 200);
    let retry = || store.prepare_chat(id, "retry", "question", Some("parent"));
    assert_eq!(retry().status, 200);
    let mut usages = Vec::new();
    for kind in ["embedding", "chat", "chat"] {
        let usage = super::ChatUsage {
            call_id: if kind == "embedding" {
                "embedding-id".into()
            } else {
                super::chat_call_id("retry", &usages)
            },
            input_tokens: Some(10),
            ..Default::default()
        };
        store.record_chat_usage(id, "test/model", kind, &usage).unwrap();
        usages.push(usage);
        if kind == "chat" {
            assert_eq!(retry().status, 409);
        }
    }
    let ids: Vec<_> = usages.into_iter().map(|usage| usage.call_id).collect();
    let settle = |answer| {
        store.complete_chat(id, "parent", answer, "done", "test/model", None, &ids, &json!({}))
    };
    assert_eq!(settle("answer").status, 200);
    assert_eq!(settle("duplicate").status, 409);
    let history = store.request(&format!("/api/conversations/{id}"), "GET", None);
    assert_eq!(history.body["messages"].as_array().unwrap().len(), 2);
    let usage = history.body["usage"].as_array().unwrap();
    assert_eq!(usage.len(), 3);
    assert!(usage.iter().all(|item| item["message_id"] == "answer"));
}

#[test]
fn proposal_anchor_reads_sqlite_body_and_version_before_generation() {
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"研究"}"#));
    let note = store.request(
        "/api/notes",
        "POST",
        Some(&json!({
            "workspaceId": workspace.body["workspace"]["id"],
            "path": "資料/會議.md", "body": ""
        }).to_string()),
    );
    let id = note.body["note"]["id"].as_str().unwrap();
    let path = format!("/api/notes/{id}");
    assert_eq!(super::proposal_anchor(&store, id).unwrap().body, "");
    let text = "# 會議\n\n保留 [[專案]] 與待辦。";
    let save = |version: i64, body: &str| {
        let input = json!({"version": version, "body": body});
        assert_eq!(store.request(&path, "PUT", Some(&input.to_string())).status, 200);
    };
    save(1, text);
    let anchor = super::proposal_anchor(&store, id).unwrap();
    assert_eq!(anchor.body, text);
    assert_eq!(anchor.version, 2);
    assert_eq!(anchor.path, "資料/會議.md");
    assert_eq!(anchor.title, "會議");
    assert!(super::proposal_anchor(&store, "missing").is_err());
    assert!(serde_json::from_value::<super::ProposalAnchor>(note.body.clone()).is_err());
    save(2, &"文".repeat(24_001));
    assert!(super::proposal_anchor(&store, id).is_err());
}

#[test]
fn native_agent_approval_commits_only_the_saved_transfer_once() {
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let source = store.request("/api/workspaces", "POST", Some(r#"{"name":"Source"}"#));
    let target = store.request("/api/workspaces", "POST", Some(r#"{"name":"Target"}"#));
    let source_id = source.body["workspace"]["id"].as_str().unwrap();
    let target_id = target.body["workspace"]["id"].as_str().unwrap();
    let conversation = store.request(
        "/api/conversations",
        "POST",
        Some(&json!({ "workspaceId": source_id }).to_string()),
    );
    let conversation_id = conversation.body["conversation"]["id"].as_str().unwrap();
    let note = store.request(
        "/api/notes",
        "POST",
        Some(
            &json!({ "workspaceId": source_id, "path": "Plan.md", "body": "Plan" }).to_string(),
        ),
    );
    let args = json!({ "sourceWorkspaceId": source_id, "targetWorkspaceId": target_id,
        "noteIds": [note.body["note"]["id"]], "notePaths": ["Plan.md"], "expectedVersions": [1],
        "mode": "copy", "expectedConflicts": [] });
    let preview = store.agent_transfer(&args, None);
    assert_eq!(preview.status, 200);
    let call = ProviderToolCall {
        id: "transfer-call".into(),
        name: "transfer_notes".into(),
        arguments: args.to_string(),
    };
    let request_id = "transfer-request";
    assert_eq!(
        store
            .prepare_chat(conversation_id, request_id, "copy Plan.md", None)
            .status,
        200
    );
    let approval = store
        .pause_agent_run(
            conversation_id,
            request_id,
            request_id,
            0,
            &json!({}),
            "action",
            &call.id,
            &call.name,
            None,
            &tool_arguments_hash(&call.arguments),
            &json!({ "nativeTransferPlan": preview.body["plan"] }),
            100,
        )
        .unwrap();
    let token = approval["token"].as_str().unwrap();
    let approved = || {
        store
            .decide_agent_approval(
                token,
                conversation_id,
                request_id,
                request_id,
                "approved",
                10,
            )
            .unwrap()
    };
    assert_eq!(
        commit_approved_note_action(&store, &call, token, &json!({}), conversation_id, true, 10).unwrap()["toolEvent"]["status"],
        "未執行移轉"
    );
    let approval = approved().unwrap();
    assert_eq!(
        commit_approved_note_action(&store, &call, token, &approval, conversation_id, true, 10).unwrap()["stateChanged"],
        true
    );
    let replay = commit_approved_note_action(&store, &call, token, &approval, conversation_id, true, 10).unwrap();
    assert!(replay["content"].as_str().unwrap().contains("已被使用"));
    assert!(approved().is_none());
    assert_eq!(
        store
            .request(&format!("/api/workspaces/{target_id}/notes"), "GET", None)
            .body["notes"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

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

#[tokio::test]
async fn agent_retrieval_round_trip() {
    use super::*;
    use crate::local_db::retrieval::execute;
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let post = |path: &str, args: Value| store.request(path, "POST", Some(&args.to_string())).body;
    let home = post("/api/workspaces", json!({"name":"Home"}))["workspace"]["id"].clone();
    let other = post("/api/workspaces", json!({"name":"Else"}))["workspace"]["id"].clone();
    let body = "# 同名\n~~~rs\n# 假\n~~~\n# 同名\n## 子節\n目標%\n```\n# 假\n```\n# 結束";
    let add = |ws: &Value, path: &str, text: &str| {
        post(
            "/api/notes",
            json!({"workspaceId":ws,"path":path,"body":text}),
        )["note"]["id"]
            .clone()
    };
    let note = add(&home, "A.md", body);
    let foreign = add(&other, "A.md", body);
    let empty = add(&home, "B.md", "目標X\n    # code");
    let chat = post(
        "/api/conversations",
        json!({"workspaceId":home,"notesEnabled":false}),
    );
    let id = chat["conversation"]["id"].as_str().unwrap();
    let outline = json!({"noteId":note});
    let section = json!({"noteId":note,"version":1,"line":5});
    let keyword = json!({"query":"目標%"});
    for (name, args) in [
        ("search_notes_keyword", &keyword),
        ("search_notes_by_tag", &json!({"tag":"Rust"})),
        ("get_note_outline", &outline),
        ("read_note_section", &section),
    ] {
        assert_eq!(tool_dispatch::tool_capability(name), Some("notes"));
        assert!(!tool_dispatch::is_write_tool(name));
        assert!(
            execute(&store, id, false, name, &args.to_string(), 0)["content"]
                .as_str()
                .unwrap()
                .contains("未授權")
        );
    }
    let read = |name: &str, a: Value| {
        execute(&store, id, true, name, &a.to_string(), 0)["content"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    assert!(read("get_note_outline", json!({"noteId":empty})).contains("\"outline\":[]"));
    assert!(read("get_note_outline", json!({"noteId":foreign})).contains("找不到"));
    assert!(read(
        "read_note_section",
        json!({"noteId":foreign,"version":1,"line":5})
    )
    .contains("找不到"));
    assert!(read(
        "read_note_section",
        json!({"noteId":note,"version":2,"line":5})
    )
    .contains("重新取得"));
    assert!(read(
        "read_note_section",
        json!({"noteId":note,"version":1,"line":3})
    )
    .contains("不存在"));
    let text = "查找目標";
    assert_eq!(store.prepare_chat(id, "req", text, None).status, 200);
    let prompt = json!({"role":"user","content":text});
    let mut context = semantic::chat::prepare(&store, id, std::slice::from_ref(&prompt), "")
        .await
        .unwrap();
    let input = json!({"tools":tool_dispatch::NATIVE_TOOL_NAMES.iter().map(|name|
        json!({"type":"function","function":{"name":name}})).collect::<Vec<_>>()});
    let tools = references::configure(
        &store,
        id,
        &mut context,
        &json!({}),
        &[],
        &mut [],
        text,
        100,
        true,
        &input,
    )
    .unwrap();
    let mut run = ChatContinuation {
        conversation_id: id.into(),
        request_id: "req".into(),
        target_message_id: "req".into(),
        user_content: text.into(),
        model: "test/model".into(),
        max_tool_calls: 4,
        approved_capabilities: vec!["notes".into()],
        context_scope: context.scope,
        tools,
        messages: vec![prompt],
        ..Default::default()
    };
    let channel = Channel::new(|_| Ok(()));
    let (_tx, mut cancel) = watch::channel(false);
    let mut round = 0;
    let mut provider = |state: &ChatContinuation, _: &[Value]| {
        let mut result = ProviderStream::default();
        round += 1;
        let last = || {
            serde_json::from_str::<Value>(
                state.messages.last().unwrap()["content"].as_str().unwrap(),
            )
            .unwrap()
        };
        let (name, args) = match round {
            1 => ("search_notes_keyword", keyword.clone()),
            2 => {
                let hits = last();
                assert_eq!(hits["results"].as_array().unwrap().len(), 1);
                (
                    "get_note_outline",
                    json!({"noteId":hits["results"][0]["id"]}),
                )
            }
            3 => {
                let hit = &last()["results"][0];
                assert_eq!(hit["outline"].as_array().unwrap().len(), 4);
                (
                    "read_note_section",
                    json!({"noteId":hit["id"],"version":hit["version"],"line":hit["outline"][1]["line"]}),
                )
            }
            _ => {
                let hit = &last()["results"][0];
                assert_eq!(hit["section"], "# 同名\n## 子節\n目標%\n```\n# 假\n```\n");
                assert_eq!(hit["citation"], "[N3]");
                assert_eq!(state.sources[2]["noteId"], note);
                result.answer = "子節含目標% [N3]".into();
                return result;
            }
        };
        assert!(state.tools.iter().any(|t| t["function"]["name"] == name));
        result.tool_calls.insert(
            0,
            ProviderToolCall {
                id: format!("call{round}"),
                name: name.into(),
                arguments: args.to_string(),
            },
        );
        result
    };
    assert!(drive_agent(
        &store,
        &ChatCancellations::default(),
        &mut cancel,
        &channel,
        "",
        &mut run,
        RoundProvider::Fixed(&mut provider)
    )
    .await
    .unwrap());
    assert_eq!(round, 4);
}

#[tokio::test]
async fn agent_note_review_round_trip() {
    use super::*;
    for (name, decision) in [
        ("manual_sync", "approved"),
        ("manual_sync", "denied"),
        ("build_semantic_index", "denied"),
        ("rename_note", "approved"),
        ("transfer_notes", "approved"),
        ("transfer_notes", "anchored"),
        ("batch_move_notes", "anchored"),
        ("rename_note", "denied"),
        ("transfer_notes", "cancel"),
        ("batch_move_notes", "approved"),
        ("batch_move_notes", "denied"),
        ("manage_folder", "approved"),
        ("manage_folder", "denied"),
    ] {
        let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let post = |path, args: Value| store.request(path, "POST", Some(&args.to_string())).body;
        let home = post("/api/workspaces", json!({"name":"Home"}))["workspace"]["id"].clone();
        let dest = post("/api/workspaces", json!({"name":"Dest"}))["workspace"]["id"].clone();
        let note = post(
            "/api/notes",
            json!({"workspaceId":home,"path":"A.md","body":"private"}),
        )["note"]["id"]
            .clone();
        let anchored = decision == "anchored";
        let chat = post(
            "/api/conversations",
            json!({"workspaceId":home,"notesEnabled":false,"noteId":if anchored {note.clone()} else {Value::Null}}),
        );
        let id = chat["conversation"]["id"].as_str().unwrap();
        let text = if name == "manual_sync" {
            "幫我同步"
        } else if name == "build_semantic_index" {
            semantic::settings_request(&store,home.as_str().unwrap(),Some(true));
            "補齊缺少的語意索引"
        } else if name == "rename_note" {
            "筆記 A 改名 B"
        } else if name == "batch_move_notes" {
            "可以把這篇放進 B 嗎？"
        } else if name == "manage_folder" {
            "幫我開一個 Archive 路徑"
        } else {
            if anchored { "請把這篇放到 Dest 工作區" } else { "請複製到 Dest" }
        };
        assert_eq!(store.prepare_chat(id, "req", text, None).status, 200);
        let prompt = json!({"role":"user","content":text});
        let mut context = semantic::chat::prepare(&store, id, std::slice::from_ref(&prompt), "")
            .await
            .unwrap();
        let input = json!({"tools":tool_dispatch::NATIVE_TOOL_NAMES.iter().map(|name|
            json!({"type":"function","function":{"name":name}})).collect::<Vec<_>>()});
        let schemas = references::configure(
            &store,
            id,
            &mut context,
            &json!({}),
            &[],
            &mut [],
            text,
            100,
            true,
            &input,
        )
        .unwrap();
        for tool in ["propose_note_edit","apply_note_edit"] {
            assert_eq!(schemas.iter().any(|s| s["function"]["name"] == tool), anchored);
        }
        assert!(schemas.iter().any(|s| s["function"]["name"] == name));
        let mut run = ChatContinuation {
            conversation_id: id.into(),
            request_id: "req".into(),
            target_message_id: "req".into(),
            user_content: text.into(),
            model: "test/model".into(),
            max_tool_calls: 2,
            approved_capabilities: vec!["notes".into()],
            context_scope: context.scope,
            tools: schemas,
            messages: vec![prompt],
            ..Default::default()
        };
        let pending = std::sync::Arc::new(ChatCancellations::default());
        let bridge = pending.clone();
        let (send, events) = std::sync::mpsc::channel();
        let channel = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(data) = body {
                let event = serde_json::from_str::<String>(&data).unwrap();
                if event.starts_with("event: native_tool_call") {
                    let data: Value =
                        serde_json::from_str(event.split_once("data: ").unwrap().1).unwrap();
                    let call = data["toolCallId"].as_str().unwrap();
                    let result = if data["toolCall"]["name"] == "manual_sync" {
                        assert_eq!(data["actionApproved"],true);
                        json!({"content":"等待手動開始"})
                    } else if call == "list" {
                        json!({"content":"A.md V1"})
                    } else {
                        json!({"pause":{"kind":"action","payload":{"target":"forged"}}})
                    };
                    submit_tool_result(&bridge, "req", call, result).unwrap();
                } else if event.starts_with("event: action_approval") {
                    send.send(event).unwrap();
                }
            }
            Ok(())
        });
        let (tx, mut cancel) = watch::channel(false);
        let mut round = 0;
        let mut provider = |state: &ChatContinuation, _: &[Value]| {
            round += 1;
            let mut result = ProviderStream::default();
            if round == 1 {
                result.tool_calls.insert(
                    0,
                    ProviderToolCall {
                        id: "list".into(),
                        name: "list_workspace_notes".into(),
                        arguments: json!({"workspaceId":home}).to_string(),
                    },
                );
            } else if round == 2 {
                assert_eq!(state.messages.last().unwrap()["content"], "A.md V1");
                let args = if name == "manual_sync" {
                    json!({"mode":"sync"})
                } else if name == "build_semantic_index" {
                    json!({"allPending":true})
                } else if name == "rename_note" {
                    json!({"workspaceId":home,"note":note,"newPath":"B.md"})
                } else if name == "batch_move_notes" {
                    json!({"items":[{"id":note,"version":1}],"destination":"B"})
                } else if name == "manage_folder" {
                    json!({"action":"Create","path":"Archive"})
                } else {
                    json!({"sourceWorkspaceId":home,"targetWorkspaceId":dest,"noteIds":[note],"notePaths":["A.md"],
                        "expectedVersions":[1],"mode":if anchored {"move"} else {"copy"},"expectedConflicts":[]})
                };
                result.tool_calls.insert(
                    0,
                    ProviderToolCall {
                        id: "write".into(),
                        name: name.into(),
                        arguments: args.to_string(),
                    },
                );
            } else {
                let content = state.messages.last().unwrap()["content"].as_str().unwrap();
                assert!(
                    content.contains(if decision == "denied" {
                        "拒絕"
                    } else if name == "manual_sync" {
                        "等待手動開始"
                    } else if name == "rename_note" {
                        "B.md"
                    } else if name == "batch_move_notes" {
                        "B/A.md"
                    } else if name == "manage_folder" {
                        "Archive"
                    } else {
                        "copied"
                    }),
                    "{content}"
                );
                result.answer = "已核對結果".into();
            }
            result
        };
        assert!(
            !drive_agent(
                &store,
                &pending,
                &mut cancel,
                &channel,
                "",
                &mut run,
                RoundProvider::Fixed(&mut provider)
            )
            .await
            .unwrap()
        );
        let event = events.try_recv().unwrap();
        assert!(!event.contains("nativeIndexPlan"));
        assert!(event.contains(if name == "manual_sync" { "手動同步" } else if name == "manage_folder" { "Archive" } else { "A.md" }));
        assert!(!event.contains("forged") && !event.contains("private") && !event.contains("nativeLocalPlan"));
        let data: Value = serde_json::from_str(event.split_once("data: ").unwrap().1).unwrap();
        if decision == "cancel" {
            tx.send(true).unwrap();
        }
        let input = json!({"actionApprovalToken":data["token"],"actionApprovalDecision":if decision=="cancel" || anchored {"approved"} else {decision}});
        let resumed = ChatContinuation::resume(
            &store,
            &pending,
            &mut cancel,
            &channel,
            "",
            &input,
            id,
            "req",
            "req",
        )
        .await;
        if decision == "cancel" {
            assert!(matches!(resumed,Err(e) if e.contains("取消")));
        } else {
            let mut resumed = resumed.unwrap().unwrap();
            assert!(
                drive_agent(
                    &store,
                    &pending,
                    &mut cancel,
                    &channel,
                    "",
                    &mut resumed,
                    RoundProvider::Fixed(&mut provider)
                )
                .await
                .unwrap()
            );
            assert_eq!(round, if anchored {2} else {3});
            if anchored {assert!(resumed.answer.contains("本輪已結束"));}
            assert!(
                ChatContinuation::resume(
                    &store,
                    &pending,
                    &mut cancel,
                    &channel,
                    "",
                    &input,
                    id,
                    "req",
                    "req"
                )
                .await
                .is_err()
            );
        }
        let list = |ws: &Value| {
            store
                .request(
                    &format!("/api/workspaces/{}/notes", ws.as_str().unwrap()),
                    "GET",
                    None,
                )
                .body
        };
        assert_eq!(
            list(&dest)["notes"].as_array().unwrap().len(),
            usize::from(name == "transfer_notes" && (decision == "approved" || anchored))
        );
        if anchored && name == "transfer_notes" {
            assert_eq!(store.request(&format!("/api/conversations/{id}"),"GET",None).body["conversation"]["workspace_id"],dest);
            assert_eq!(list(&home)["notes"],json!([]));
            continue;
        }
        assert_eq!(
            list(&home)["notes"][0]["path"],
            if name == "rename_note" && decision == "approved" {
                "B.md"
            } else if name == "batch_move_notes" && (decision == "approved" || anchored) {
                "B/A.md"
            } else {
                "A.md"
            }
        );
    }
}
