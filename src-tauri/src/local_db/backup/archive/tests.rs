use super::*;
use crate::local_db::LocalStore;
use std::fs;
use uuid::Uuid;

#[test]
fn logical_archive_preserves_history_and_excludes_private_bytes() {
    let dir = std::env::temp_dir().join(format!("impeller-b2-{}", Uuid::new_v4()));
    fs::create_dir(&dir).unwrap();
    let path = dir.join("source.sqlite");
    let store = LocalStore::open(&path).unwrap();
    let db = store.connection.lock().unwrap();
    db.execute_batch(r#"
        PRAGMA secure_delete=OFF;
        PRAGMA wal_autocheckpoint=0;
        UPDATE local_meta SET value='set' WHERE key='dataset_id';
        INSERT INTO local_meta VALUES('api_key','SECRET-key');
        CREATE TABLE discarded(x);
        INSERT INTO discarded VALUES('SECRET-free'||zeroblob(30000));
        DROP TABLE discarded;
        INSERT INTO workspaces(id,name,revision_id) VALUES('w','test','w1');
        INSERT INTO notes(id,workspace_id,path,title,body,version,revision_id,embedding_status)
            VALUES('n','w','a.md','a','current',2,'n2','SECRET-index');
        INSERT INTO tag_pages(id,workspace_id,name,revision_id) VALUES('t','w','tag','t1');
        INSERT INTO tag_names VALUES('w','alias','t','alias',0);
        INSERT INTO conversations(id,workspace_id,model,revision_id) VALUES('c','w','test','c1');
        INSERT INTO messages(id,conversation_id,role,content,selected_reply_id,revision_id)
            VALUES('u','c','user','question','a','u1');
        INSERT INTO messages(id,conversation_id,role,content,reply_to_message_id,reasoning,sources,
            proposal_json,context_json,tool_events_json,revision_id)
            VALUES('a','c','assistant','answer','u','reason','[{"title":"cite","key":"SECRET-source"}]',
            '{"summary":"draft","claim":"SECRET-claim"}','SECRET-context',
            '[{"id":"ok","status":"\u5b8c\u6210","detail":"result","approval":"SECRET-approval"},{"id":"x","status":"SECRET-waiting","detail":"SECRET-detail"}]','a1');
        INSERT INTO messages(id,conversation_id,role,content,is_control) VALUES('ctrl','c','user','SECRET-control',1);
        INSERT INTO native_agent_runs(conversation_id,request_id,message_id,continuation_json)
            VALUES('c','req','a','SECRET-run');
        INSERT INTO native_agent_approvals(token,conversation_id,message_id,request_id,tool_call_id,
            approval_type,tool_name,arguments_hash,payload_json,status,expires_at)
            VALUES('SECRET-token','c','a','req','tool','action','tool',hex(zeroblob(32)),'SECRET-action','approved',9999999999);
        INSERT INTO ai_calls(id,conversation_id,message_id,call_type,provider,model,cost_usd,usage_status,revision_id)
            VALUES('call','c','a','chat','test','test',0.25,'actual','r');
        INSERT INTO ai_preferences(id,revision_id) VALUES(1,'p1');
        INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json,group_id)
            VALUES('op1','workspace','w','w','w1','{"id":"w","name":"test","description":"","apiKey":"SECRET-outbox"}','g'),
            ('op2','note','n','w','n1','{"id":"n","workspace_id":"w","path":"a.md","title":"a","body":"earlier","version":1}','g');
        INSERT INTO sync_progress VALUES('set','endpoint','cursor',NULL,NULL);
        INSERT INTO sync_processed VALUES('set','endpoint','seen',zeroblob(32));
    "#).unwrap();
    sync_bundle::prepare(&db, "endpoint", Some("cursor"))
        .unwrap()
        .unwrap();
    db.execute_batch("INSERT INTO local_meta SELECT 'pending_upload:3:set:legacy',value FROM local_meta WHERE key='pending_upload:3:set:endpoint'").unwrap();
    db.execute_batch(r#"INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,new_revision_id,payload_json)
        VALUES('op3','note','old','w','r1','r2','{"deleted":true}')"#).unwrap();
    assert!(
        db.pragma_query_value(None, "freelist_count", |r| r.get::<_, i64>(0))
            .unwrap()
            > 0
    );
    let wal = fs::read(path.with_extension("sqlite-wal")).unwrap();
    assert!(wal
        .windows(b"SECRET-free".len())
        .any(|w| w == b"SECRET-free"));
    let export = dir.join("output");
    fs::create_dir(&export).unwrap();
    let file = export.join("backup.jsonl");
    write_archive(&path, &mut fs::File::create_new(&file).unwrap()).unwrap();
    assert_eq!(fs::read_dir(&export).unwrap().count(), 1);
    let bytes = fs::read(&file).unwrap();
    fs::remove_file(file).unwrap();
    fs::remove_dir(export).unwrap();
    let text = String::from_utf8(bytes).unwrap();
    assert!(!text.contains("SECRET"));
    let mut records: Vec<Value> = text
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    let trailer = records.pop().unwrap();
    let signed = text.strip_suffix(&format!("{trailer}\n")).unwrap();
    assert_eq!(
        trailer["sha256"],
        format!("{:x}", Sha256::digest(signed.as_bytes()))
    );
    assert_eq!(records[0]["datasetId"], "set");
    assert_eq!(records[0]["schema"], 12);
    assert_eq!(records[0]["version"], 1);
    assert!(records[0]["createdAt"].as_str().unwrap().ends_with('Z'));
    let rows = |table: &str| {
        records
            .iter()
            .filter(|r| r["table"] == table)
            .map(|r| &r["data"])
            .collect::<Vec<_>>()
    };
    assert_eq!(rows("notes")[0]["revision_id"], "n2");
    assert_eq!(rows("tag_names")[0]["label"], "alias");
    let messages = rows("messages");
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0]["selected_reply_id"], "a");
    assert_eq!(messages[1]["sources"][0]["title"], "cite");
    assert_eq!(messages[1]["tool_events_json"][0]["detail"], "result");
    assert_eq!(messages[1]["reasoning"], "reason");
    assert_eq!(messages[1]["proposal_json"]["summary"], "draft");
    assert_eq!(rows("ai_calls")[0]["cost_usd"], 0.25);
    let ops = rows("sync_outbox");
    assert_eq!(ops[1]["change"]["upsert"]["body"], "earlier");
    assert_eq!(ops[1]["group_id"], "g");
    assert_eq!(ops[2]["change"], "tombstone");
    assert_eq!(ops[2]["base_revision_id"], "r1");
    assert_eq!(rows("sync_progress")[0]["cursor"], "cursor");
    assert_eq!(rows("sync_processed")[0]["digest"], "00".repeat(32));
    assert_eq!(rows("local_meta").len(), 2);
    let pending = rows("sync_pending")[0];
    assert_eq!(pending["op_ids"], json!(["op1", "op2"]));
    assert_eq!(
        pending["bundle_id"],
        rows("local_meta")
            .iter()
            .find(|r| r["key"] == "pending_upload:3:set:endpoint")
            .unwrap()["value"]["id"]
    );
    drop(db);
    drop(store);
    fs::remove_file(path).unwrap();
    fs::remove_dir(dir).unwrap();
}

#[test]
fn unknown_schema_or_payload_cannot_finish_archive() {
    let db = Connection::open_in_memory().unwrap();
    let mut bytes = Vec::new();
    assert!(encode(&db, &mut bytes).is_err());
    assert!(bytes.is_empty());
    crate::local_db::migrate(&db).unwrap();
    db.execute_batch("INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json)
        VALUES('op','unknown','id','scope','rev','SECRET')").unwrap();
    assert!(encode(&db, &mut bytes).is_err());
    let partial = String::from_utf8(bytes).unwrap();
    assert!(!partial.contains("SECRET") && !partial.contains("sha256"));
}
