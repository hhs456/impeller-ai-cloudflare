use super::super::{create_note, create_workspace, delete_workspace, migrate};
use super::*;

fn prepare(
    db: &Connection,
    endpoint: &str,
    parent: Option<&str>,
) -> Result<Option<Vec<u8>>, Error> {
    Ok(super::prepare(db, endpoint, parent)?.map(|upload| upload.bytes))
}

fn fixture() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    migrate(&db).unwrap();
    assert!(prepare(&db, "local", None).unwrap().is_none());
    let ws = create_workspace(&db, Some(r#"{"name":"test"}"#)).unwrap();
    let id = ws["workspace"]["id"].as_str().unwrap();
    create_note(
        &db,
        Some(&json!({"workspaceId":id,"path":"example.md","body":"hello"}).to_string()),
    )
    .unwrap();
    db
}

fn ids(db: &Connection) -> (String, String) {
    db.query_row("SELECT workspace_id,id FROM notes", [], |r| {
        Ok((r.get(0)?, r.get(1)?))
    })
    .unwrap()
}

pub(in crate::local_db) fn history_fixture() -> (Connection, String) {
    use super::super::{ChatUsage, LocalStore, create_conversation, select_answer_variant};
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let c = {
        let db = store.connection.lock().unwrap();
        let ws = create_workspace(&db, Some(r#"{"name":"test"}"#)).unwrap();
        let w = &ws["workspace"]["id"];
        create_note(
            &db,
            Some(&json!({"workspaceId":w,"path":"test.md","body":"abc"}).to_string()),
        )
        .unwrap();
        super::super::create_workspace_tag(
            &db,
            w.as_str().unwrap(),
            Some(r#"{"name":"Topic"}"#),
        )
        .unwrap();
        super::super::update_settings(&db,Some(r#"{"defaultModel":"openai/test","notesEnabled":true,"webEnabled":false,"temperature":0.5,"maxTokens":400,"maxToolCalls":3,"systemInstructions":"test"}"#),false).unwrap();
        create_conversation(&db, Some(&json!({"workspaceId":w}).to_string()), false).unwrap()
            ["conversation"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let usage = ChatUsage {
        call_id: "evt".into(),
        input_tokens: Some(20),
        output_tokens: Some(10),
        cached_tokens: Some(3),
        cost_usd: Some(0.01),
        input_price_per_million: Some(2.5),
        output_price_per_million: Some(5.0),
        estimated_cost: true,
        ..Default::default()
    };
    for _ in 0..2 {
        store
            .record_openrouter_usage(
                None,
                "test/model",
                "embedding",
                &ChatUsage {
                    call_id: "global-event".into(),
                    ..Default::default()
                },
            )
            .unwrap();
    }
    assert_eq!(store.prepare_chat(&c, "u", "question", None).status, 200);
    store
        .record_chat_usage(&c, "test/model", "chat", &usage)
        .unwrap();
    let metadata = json!({"sources":[{"noteId":"n","token":"SECRET"}],
        "toolEvents":[{"id":"t","status":"完成","approval":"SECRET"}],
        "timeline":[{"type":"tool","toolId":"t"}],"proposal":{"body":"draft","key":"SECRET"}});
    assert_eq!(
        store
            .complete_chat(
                &c,
                "u",
                "a",
                "answer",
                "test/model",
                None,
                &["evt".into()],
                &metadata
            )
            .status,
        200
    );
    assert_eq!(
        store
            .complete_chat(
                &c,
                "u",
                "b",
                "alternative",
                "test/model",
                None,
                &[],
                &json!({})
            )
            .status,
        200
    );
    let db = store.connection.into_inner().unwrap();
    select_answer_variant(&db, &c, "u", Some(r#"{"answerId":"a"}"#)).unwrap();
    (db, c)
}

#[test]
fn four_c_frozen_history_and_retry() {
    let (db, c) = history_fixture();
    db.execute_batch("UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.reasoning','saved',
        '$.tool_events[0].approval','SECRET','$.tool_events[#]',json('{\"id\":\"pending\",\"status\":\"等待操作確認\",\"detail\":\"SECRET\"}'),
        '$.sources[0].token','SECRET','$.proposal.key','SECRET') WHERE resource_id='a';
        UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.credential','SECRET') WHERE resource_type='ai_call'").unwrap();
    let bytes = prepare(&db, "local", None).unwrap().unwrap();
    assert!(!std::str::from_utf8(&bytes).unwrap().contains("SECRET"));
    let b: Value = serde_json::from_slice(&bytes).unwrap();
    let ops = b["operations"].as_array().unwrap();
    assert_eq!(
        ops.iter()
            .map(|o| o["resourceType"].as_str().unwrap())
            .collect::<HashSet<_>>()
            .len(),
        7
    );
    let last = |id: &str| ops.iter().rev().find(|o| o["resourceId"] == id).unwrap();
    assert_eq!(
        ops.iter()
            .filter(|o| o["resourceId"] == "global-event")
            .count(),
        1
    );
    assert_eq!(last("global-event")["scopeId"], "global");
    assert_eq!(last("u")["change"]["upsert"]["selectedReplyId"], "a");
    let a = &last("a")["change"]["upsert"];
    assert_eq!(a["replyToMessageId"], "u");
    assert_eq!(a["reasoning"], "saved");
    assert_eq!(a["proposal"]["body"], "draft");
    assert_eq!(a["toolEvents"].as_array().unwrap().len(), 1);
    assert_eq!(a["timeline"][0]["toolId"], "t");
    assert_eq!(a["sources"][0]["noteId"], "n");
    let evt = &last("evt")["change"]["upsert"];
    assert_eq!(evt["messageId"], "a");
    assert_eq!(evt["costSource"], "estimated");
    assert_eq!(evt["cachedTokens"], 3);
    assert_eq!(evt["inputPricePerMillion"], 2.5);
    assert_eq!(last("evt")["groupId"], last("a")["groupId"]);
    super::super::rollback_user_message(&db, &c, "u").unwrap();
    assert_eq!(prepare(&db, "local", None).unwrap().unwrap(), bytes);
    let rollback: Value =
        serde_json::from_slice(&prepare(&db, "rollback", None).unwrap().unwrap()).unwrap();
    assert!(
        rollback["operations"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .find(|o| o["resourceId"] == "evt")
            .unwrap()["change"]["upsert"]["messageId"]
            .is_null()
    );
    super::super::delete_conversation(&db, &c).unwrap();
    let deleted: Value =
        serde_json::from_slice(&prepare(&db, "deleted", None).unwrap().unwrap()).unwrap();
    for id in ["evt", "a", "b", "u"] {
        assert!(
            deleted["operations"]
                .as_array()
                .unwrap()
                .iter()
                .any(|o| o["resourceId"] == id && o["change"] == "tombstone")
        );
    }
}

#[test]
fn four_c_group_forward_reference_and_previous_bundle() {
    let (db, _) = history_fixture();
    // Initial migration can emit the selected question before its answer.
    db.execute_batch("UPDATE sync_outbox SET group_id='migration' WHERE resource_type IN ('message','ai_call');
        UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.selected_reply_id','a')
        WHERE resource_id='u' AND base_revision_id IS NULL").unwrap();
    assert!(prepare(&db, "migration", None).unwrap().is_some());

    // Keep only the latest selection, as after acknowledgement of the prefix.
    db.execute_batch(
        "DELETE FROM sync_outbox WHERE rowid < (SELECT max(rowid) FROM sync_outbox)",
    )
    .unwrap();
    assert!(matches!(prepare(&db, "empty", None), Err(Error::Invalid)));
    let bytes = prepare(&db, "later", Some("prior")).unwrap().unwrap();
    let b: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        b["operations"][0]["change"]["upsert"]["selectedReplyId"],
        "a"
    );
}

#[test]
fn four_c_invalid_history_leaves_no_manifest() {
    for (id, path, value) in [
        ("a", "$.reply_to_message_id", "missing"),
        ("u", "$.selected_reply_id", "u"),
        ("a", "$.is_control", "1"),
        ("evt", "$.message_id", "u"),
        ("evt", "$.conversation_id", "wrong"),
        ("evt", "$.input_tokens", "-1"),
        ("evt", "$.cost_source", "unknown"),
        ("global-event", "$.message_id", "a"),
    ] {
        let (db, _) = history_fixture();
        db.execute("UPDATE sync_outbox SET payload_json=json_set(payload_json,?2,?3) WHERE resource_id=?1",params![id,path,value]).unwrap();
        assert!(
            matches!(prepare(&db, "local", None), Err(Error::Invalid)),
            "{id} {path}"
        );
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM local_meta WHERE key LIKE 'pending_upload:%'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
    }
}

#[test]
fn four_b_mixed_retry() {
    let db = fixture();
    let (w, n) = ids(&db);
    super::super::create_conversation(
        &db,
        Some(&json!({"workspaceId":w,"noteId":n}).to_string()),
        false,
    )
    .unwrap();
    super::super::update_settings(&db,Some(r#"{"defaultModel":"openai/test","notesEnabled":true,"webEnabled":false,"temperature":0.5,"maxTokens":400,"maxToolCalls":3,"systemInstructions":"test"}"#),false).unwrap();
    super::super::create_workspace_tag(&db, &w, Some(r#"{"name":"Topic"}"#)).unwrap();
    db.execute_batch("UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.credentials','SECRET','$.approval','SECRET','$.running',1,'$.use_count',7)").unwrap();
    let first = prepare(&db, "local", None).unwrap().unwrap();
    let b: Value = serde_json::from_slice(&first).unwrap();
    let ops = &b["operations"];
    assert_eq!(ops[2]["change"]["upsert"]["noteId"], n);
    assert_eq!(ops[3]["change"]["upsert"]["maxTokens"], 400);
    assert_eq!(ops[4]["change"]["upsert"]["name"], "Topic");
    for s in ["SECRET", "running", "use_count"] {
        assert!(!b.to_string().contains(s));
    }
    delete_workspace(&db, &w).unwrap();
    assert_eq!(prepare(&db, "local", None).unwrap().unwrap(), first);
    let cascade = prepare(&db, "other", None).unwrap().unwrap();
    let b: Value = serde_json::from_slice(&cascade).unwrap();
    assert_eq!(b["operations"].as_array().unwrap().len(), 9);
}

#[test]
fn four_b_invalid_references() {
    for sql in [
        "UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.note_id','missing') WHERE resource_type='conversation'",
        "UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.source_workspace_ids','[\"missing\"]') WHERE resource_type='conversation'",
        "UPDATE sync_outbox SET base_revision_id=(SELECT new_revision_id FROM sync_outbox WHERE resource_type='note') WHERE resource_type='conversation'",
        "UPDATE sync_outbox SET scope_id='wrong' WHERE resource_type='conversation'",
    ] {
        let db = fixture();
        let (w, n) = ids(&db);
        super::super::create_conversation(
            &db,
            Some(&json!({"workspaceId":w,"noteId":n}).to_string()),
            false,
        )
        .unwrap();

        db.execute_batch(sql).unwrap();
        assert!(matches!(prepare(&db, "local", None), Err(Error::Invalid)));
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM local_meta WHERE key LIKE 'pending_upload:%'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
    }
}

#[test]
fn four_b_native_merge_and_delete() {
    use super::super::{create_workspace_tag, delete_tag, merge_tags, update_tag_index};
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    migrate(&db).unwrap();
    let ws = create_workspace(&db, Some(r#"{"name":"Test"}"#)).unwrap();
    let w = ws["workspace"]["id"].as_str().unwrap();
    let create = |name: &str| {
        create_workspace_tag(&db, w, Some(&json!({"name":name}).to_string())).unwrap()["tag"]
            ["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let a = create("Alpha");
    let b = create("Beta");
    let c = create("Gamma");
    let index = |pages: Value| {
        update_tag_index(
            &db,
            w,
            Some(&json!({"notes":[],"tagPages":pages}).to_string()),
        )
        .unwrap()
    };
    index(
        json!([{"id":a,"version":1,"tags":[]},{"id":b,"version":1,"tags":[]},{"id":c,"version":1,"tags":[]}]),
    );
    merge_tags(&db,w,&a,Some(&json!({"targetId":b,"sourceVersion":1,"targetVersion":1,"sourceReferences":[],"targetReferences":[],"sourceTagPageReferences":[],"targetTagPageReferences":[]}).to_string())).unwrap();
    index(json!([{"id":b,"version":2,"tags":[]},{"id":c,"version":1,"tags":[]}]));
    delete_tag(&db, w, &c, Some(r#"{"version":1}"#)).unwrap();
    delete_workspace(&db, w).unwrap();
    let bytes = prepare(&db, "local", None).unwrap().unwrap();
    let data: Value = serde_json::from_slice(&bytes).unwrap();
    let ops = &data["operations"];
    assert!(ops[4]["groupId"].is_string());
    assert_eq!(ops[4]["groupId"], ops[5]["groupId"]);
    assert_eq!(ops[5]["change"]["upsert"]["mergedInto"], b);
    assert_eq!(ops[6]["change"], json!({"tagTombstone":{"version":2}}));
    assert_eq!(
        ops.as_array()
            .unwrap()
            .iter()
            .filter(|o| o["resourceId"] == c)
            .count(),
        2
    );
}

#[test]
fn four_b_merge_boundary() {
    let db = fixture();
    let (w, _) = ids(&db);
    let create = |name: &str| {
        super::super::create_workspace_tag(&db, &w, Some(&json!({"name":name}).to_string()))
            .unwrap()["tag"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let a = create("Alpha");
    let b = create("Beta");
    db.execute_batch("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<251)
        INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json)
        SELECT 'o'||i,'workspace','w'||i,'w'||i,'r'||i,json_object('id','w'||i,'name','test','description','') FROM n").unwrap();
    db.execute("INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,new_revision_id,payload_json)
        SELECT 'target','tag',id,workspace_id,revision_id,'rt',json_object('id',id,'name',name,'description_md','','aliases',json_array('Alpha'),'version',2) FROM tag_pages WHERE id=?1",[&b]).unwrap();
    db.execute("INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,new_revision_id,payload_json)
        SELECT 'source','tag',id,workspace_id,revision_id,'rs',json_object('id',id,'status','merged','merged_into',?2,'version',2) FROM tag_pages WHERE id=?1",params![a,b]).unwrap();
    let read = |endpoint| {
        serde_json::from_slice::<Value>(&prepare(&db, endpoint, None).unwrap().unwrap())
            .unwrap()
    };
    assert_eq!(read("local")["operations"].as_array().unwrap().len(), 255);
    db.execute_batch("DELETE FROM sync_outbox WHERE op_id='o1'")
        .unwrap();
    let full = read("full");
    let ops = &full["operations"];
    assert_eq!(ops[255]["change"]["upsert"]["mergedInto"], b);
    assert!(ops[254]["groupId"].is_string());
    assert_eq!(ops[255]["groupId"], ops[254]["groupId"]);
    db.execute_batch("UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.merged_into','wrong') WHERE op_id='source'").unwrap();
    assert!(matches!(prepare(&db, "bad", None), Err(Error::Invalid)));
}

#[test]
fn frozen_retry_and_projection() {
    let db = fixture();
    db.execute_batch("UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.token','SECRET','$.approved',1)").unwrap();
    let first = prepare(&db, "local", Some("cursor")).unwrap().unwrap();
    let b: Value = serde_json::from_slice(&first).unwrap();
    assert_eq!(b["formatVersion"], 1);
    assert_eq!(
        b["operations"][1]["change"]["upsert"]["workspaceId"],
        b["operations"][0]["resourceId"]
    );
    let text = std::str::from_utf8(&first).unwrap();
    for key in ["SECRET", "approved", "note_count", "embedding_status"] {
        assert!(!text.contains(key));
    }
    create_workspace(&db, Some(r#"{"name":"later"}"#)).unwrap();
    assert_eq!(
        prepare(&db, "local", Some("cursor")).unwrap().unwrap(),
        first
    );
    assert!(matches!(
        prepare(&db, "local", None),
        Err(Error::PendingMismatch)
    ));
    db.execute_batch(
        "UPDATE sync_outbox SET new_revision_id='changed' WHERE resource_type='note'",
    )
    .unwrap();
    assert!(matches!(
        prepare(&db, "local", Some("cursor")),
        Err(Error::PendingMismatch)
    ));
}

#[test]
fn cascade_and_broken_chain() {
    let db = fixture();
    let ws: String = db
        .query_row("SELECT id FROM workspaces", [], |r| r.get(0))
        .unwrap();
    delete_workspace(&db, &ws).unwrap();
    let raw = prepare(&db, "local", None).unwrap().unwrap();
    let b: Value = serde_json::from_slice(&raw).unwrap();
    let ops = &b["operations"];
    assert_eq!(ops[2]["change"], "tombstone");
    assert!(ops[2]["groupId"].is_string());
    assert_eq!(ops[2]["groupId"], ops[3]["groupId"]);
    assert_eq!(ops[2]["baseRevisionId"], ops[1]["newRevisionId"]);
    db.execute_batch(
        "UPDATE sync_outbox SET base_revision_id='broken' WHERE group_id IS NOT NULL",
    )
    .unwrap();
    assert!(matches!(prepare(&db, "other", None), Err(Error::Invalid)));
}

#[test]
fn interleaved_group_cannot_cross_limit() {
    let db = fixture();
    db.execute_batch("UPDATE sync_outbox SET group_id='g' WHERE resource_type='note';
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<255)
        INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json,group_id)
        SELECT 'o'||i,'workspace','w'||i,'w'||i,'r'||i,json_object('id','w'||i,'name','test','description',''),
            CASE WHEN i=255 THEN 'g' END FROM n").unwrap();
    let raw = prepare(&db, "local", None).unwrap().unwrap();
    let b: Value = serde_json::from_slice(&raw).unwrap();
    assert_eq!(b["operations"].as_array().unwrap().len(), 1);
    db.execute_batch("UPDATE sync_outbox SET resource_type='credentials' WHERE rowid=1")
        .unwrap();
    assert!(matches!(
        prepare(&db, "other", None),
        Err(Error::Unsupported)
    ));
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM local_meta WHERE key LIKE 'pending_upload:%'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
}
#[test]
fn invalid_scope_and_unknown_manifest_leave_queue_intact() {
    let db = fixture();
    db.execute_batch("UPDATE sync_outbox SET scope_id='wrong' WHERE resource_type='note'")
        .unwrap();
    assert!(matches!(prepare(&db, "local", None), Err(Error::Invalid)));
    db.execute_batch("UPDATE sync_outbox SET scope_id=json_extract(payload_json,'$.workspace_id') WHERE resource_type='note'").unwrap();
    prepare(&db, "local", None).unwrap();
    db.execute_batch("UPDATE local_meta SET value=json_set(value,'$.version',99) WHERE key LIKE 'pending_upload:%'").unwrap();
    assert!(matches!(
        prepare(&db, "local", None),
        Err(Error::PendingMismatch)
    ));
    assert_eq!(
        db.query_row("SELECT count(*) FROM sync_outbox", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        2
    );
}

#[test]
fn size_includes_operation_metadata() {
    let db = fixture();
    db.execute("UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.body',?1) WHERE resource_type='note'",["x".repeat(MAX_BYTES-512)]).unwrap();
    let raw = prepare(&db, "local", None).unwrap().unwrap();
    let b: Value = serde_json::from_slice(&raw).unwrap();
    assert_eq!(b["operations"].as_array().unwrap().len(), 1);
}
#[test]
fn four_d_history_cascade_and_restart() {
    let db = fixture();
    db.execute_batch("DELETE FROM sync_outbox;
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<513)
        INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json,group_id)
        SELECT 'o'||i,'message','m'||i,'c','r'||i,json_object('id','m'||i,'conversation_id','c',
        'reply_to_message_id',NULL,'selected_reply_id',NULL,'role','user','content','歷史','sources',json_array(),'created_at','1'),
        CASE WHEN i%2=1 THEN 'initial_messages_c' ELSE 'other' END FROM n;
        INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,new_revision_id,payload_json,group_id)
        SELECT 'del'||op_id,'message',resource_id,'c',new_revision_id,'d'||new_revision_id,
        json_object('deleted',json('true')),'cascade' FROM sync_outbox;").unwrap();
    let first = super::prepare(&db, "local", Some("prior"))
        .unwrap()
        .unwrap();
    assert_eq!(first.manifest.count, 513);
    assert_eq!(first.parts().count(), 3);
    assert!(first.manifest.assemble(first.parts().take(2)).is_err());
    assert!(first.manifest.assemble(first.parts().skip(1)).is_err());
    let path = std::env::temp_dir().join(format!("{}.sqlite", new_id("four_d")));
    db.execute("VACUUM INTO ?1", [path.to_str().unwrap()])
        .unwrap();
    drop(db);
    let db = Connection::open(&path).unwrap();
    migrate(&db).unwrap();
    let retry = super::prepare(&db, "local", Some("prior"))
        .unwrap()
        .unwrap();
    assert_eq!(first.manifest, retry.manifest);
    assert_eq!(retry.manifest.assemble(retry.parts()).unwrap(), first.bytes);
    // Simulate removal of the confirmed prefix in this isolated fixture.
    db.execute_batch("DELETE FROM sync_outbox WHERE rowid<=513")
        .unwrap();
    let cascade = super::prepare(&db, "next", Some("cursor"))
        .unwrap()
        .unwrap();
    assert_eq!(cascade.manifest.count, 513);
    let value: Value =
        serde_json::from_slice(&cascade.manifest.assemble(cascade.parts()).unwrap()).unwrap();
    assert_eq!(value["operations"][512]["change"], "tombstone");
    assert_eq!(value["operations"][512]["baseRevisionId"], "r513");
    drop(db);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn four_d_large_single_and_corruption() {
    let db = fixture();
    db.execute_batch("DELETE FROM sync_outbox WHERE resource_type='workspace'")
        .unwrap();
    db.execute(
        "UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.body',?1)",
        ["文".repeat(MAX_BYTES / 3 + 1)],
    )
    .unwrap();
    let mut upload = super::prepare(&db, "local", Some("p")).unwrap().unwrap();
    assert_eq!(upload.parts().count(), 2);
    assert!(upload.parts().all(|(_, p)| p.len() <= MAX_BYTES));
    assert_eq!(
        upload.manifest.assemble(upload.parts()).unwrap(),
        upload.bytes
    );
    upload.bytes[1] ^= 1;
    assert!(upload.manifest.assemble(upload.parts()).is_err());
}

#[test]
fn four_d_hard_limit_preserves_queue() {
    let db = fixture();
    db.execute_batch("DELETE FROM sync_outbox").unwrap();
    db.execute("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<=?1)
        INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json,group_id)
        SELECT 'o'||i,'workspace','w'||i,'w'||i,'r'||i,json_object('id','w'||i,'name','test','description',''),'g' FROM n",[HARD_OPS]).unwrap();
    assert!(matches!(prepare(&db, "local", None), Err(Error::Limit)));
    db.query_row(
        "SELECT 1 WHERE (SELECT count(*) FROM sync_outbox)=?1 AND NOT EXISTS
        (SELECT 1 FROM local_meta WHERE key LIKE 'pending_upload:%')",
        [HARD_OPS + 1],
        |_| Ok(()),
    )
    .unwrap();
    db.execute_batch("UPDATE sync_outbox SET group_id=NULL")
        .unwrap();
    assert_eq!(
        super::prepare(&db, "local", None)
            .unwrap()
            .unwrap()
            .manifest
            .count,
        MAX_OPS
    );
}
