use super::*;
use std::fs;

#[test]
fn workspace_and_note_survive_reopening_the_database() {
    let path = std::env::temp_dir().join(format!("impeller-local-{}.sqlite", Uuid::new_v4()));
    let dataset_id;
    let assert_search = |store: &LocalStore, workspace: &str, note: &str| {
        let hits = store.request(
            &format!("/api/workspaces/{workspace}/search?q=offline%20marker"),
            "GET",
            None,
        );
        assert_eq!(hits.status, 200);
        assert_eq!(hits.body["results"].as_array().unwrap().len(), 1);
        assert_eq!(hits.body["results"][0]["id"], note);
        assert_eq!(
            hits.body["results"][0]["excerpt"],
            "# First\noffline marker"
        );
    };
    let workspace_id;
    let other_workspace_id;
    let note_id;
    let conversation_id;
    {
        let store = LocalStore::open(&path).unwrap();
        let initial = store.request("/api/bootstrap", "GET", None);
        assert_eq!(initial.status, 200);
        assert_eq!(initial.body["workspaces"], json!([]));
        dataset_id = initial.body["identity"]["datasetId"]
            .as_str()
            .unwrap()
            .to_owned();
        for provider in ["openrouter", "tavily"] {
            assert_eq!(
                initial.body["settings"]["credentials"][provider]["configured"],
                false
            );
        }
        let workspace =
            store.request("/api/workspaces", "POST", Some(r#"{"name":"Research"}"#));
        assert_eq!(workspace.status, 200);
        workspace_id = workspace.body["workspace"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let other_workspace =
            store.request("/api/workspaces", "POST", Some(r#"{"name":"Private"}"#));
        other_workspace_id = other_workspace.body["workspace"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let note_body = json!({ "workspaceId": workspace_id, "path": "ideas/first.md", "body": "# First\noffline marker" }).to_string();
        let note = store.request("/api/notes", "POST", Some(&note_body));
        assert_eq!(note.status, 200);
        note_id = note.body["note"]["id"].as_str().unwrap().to_owned();
        assert_search(&store, &workspace_id, &note_id);
        let conversation_body = json!({
            "workspaceId": workspace_id, "noteId": note_id, "notesEnabled": true
        })
        .to_string();
        let conversation =
            store.request("/api/conversations", "POST", Some(&conversation_body));
        assert_eq!(conversation.status, 200);
        conversation_id = conversation.body["conversation"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let update = store.request(
            &format!("/api/conversations/{conversation_id}"),
            "PATCH",
            Some(r#"{"title":"Follow-up","sourceWorkspaceIds":[]}"#),
        );
        assert_eq!(update.status, 200);
        let pending: i64 = store
            .connection
            .lock()
            .unwrap()
            .query_row("SELECT count(*) FROM sync_outbox", [], |row| row.get(0))
            .unwrap();
        assert_eq!(pending, 5);
    }
    {
        let store = LocalStore::open(&path).unwrap();
        let restored = store.request("/api/bootstrap", "GET", None);
        assert_eq!(restored.status, 200);
        assert_eq!(restored.body["identity"]["datasetId"], dataset_id);
        assert!(
            restored.body["workspaces"]
                .as_array()
                .unwrap()
                .iter()
                .any(|workspace| workspace["id"] == workspace_id)
        );
        assert_search(&store, &workspace_id, &note_id);
        let notes = store.request(
            &format!("/api/workspaces/{workspace_id}/notes"),
            "GET",
            None,
        );
        assert_eq!(notes.status, 200);
        assert_eq!(notes.body["notes"][0]["id"], note_id);
        assert_eq!(notes.body["notes"][0]["body"], "# First\noffline marker");
        let wiki_snapshot = store.request(
            &format!("/api/workspaces/{workspace_id}/wiki-snapshot"),
            "GET",
            None,
        );
        assert_eq!(wiki_snapshot.status, 200);
        assert_eq!(wiki_snapshot.body["notes"].as_array().unwrap().len(), 1);
        let isolated = store.request(
            &format!("/api/workspaces/{other_workspace_id}/notes"),
            "GET",
            None,
        );
        assert_eq!(isolated.status, 200);
        assert!(isolated.body["notes"].as_array().unwrap().is_empty());
        let conversation = store.request(
            &format!("/api/conversations/{conversation_id}"),
            "GET",
            None,
        );
        assert_eq!(conversation.status, 200);
        assert_eq!(conversation.body["conversation"]["title"], "Follow-up");
        assert_eq!(conversation.body["conversation"]["note_id"], note_id);
        assert_eq!(
            conversation.body["conversation"]["source_workspace_ids"],
            "[]"
        );
        let deleted = store.request(
            &format!("/api/conversations/{conversation_id}"),
            "DELETE",
            None,
        );
        assert_eq!(deleted.status, 200);
        let missing = store.request(
            &format!("/api/conversations/{conversation_id}"),
            "GET",
            None,
        );
        assert_eq!(missing.status, 404);
    }
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(path.with_extension("sqlite-wal"));
    let _ = fs::remove_file(path.with_extension("sqlite-shm"));
}

#[test]
fn conversation_history_pages_selected_variants_and_exports_raw_data() {
    let path = std::env::temp_dir().join(format!("impeller-chat-{}.sqlite", Uuid::new_v4()));
    let store = LocalStore::open(&path).unwrap();
    let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Chats"}"#));
    let workspace_id = workspace.body["workspace"]["id"].as_str().unwrap();
    let conversation = store.request(
        "/api/conversations",
        "POST",
        Some(&json!({ "workspaceId": workspace_id }).to_string()),
    );
    let conversation_id = conversation.body["conversation"]["id"].as_str().unwrap();
    let other_workspace = store.request(
        "/api/workspaces",
        "POST",
        Some(r#"{"name":"Other chats"}"#),
    );
    let other_workspace_id = other_workspace.body["workspace"]["id"].as_str().unwrap();
    let other_conversation = store.request(
        "/api/conversations",
        "POST",
        Some(&json!({ "workspaceId": other_workspace_id }).to_string()),
    );
    let other_conversation_id = other_conversation.body["conversation"]["id"].as_str().unwrap();
    {
        let connection = store.connection.lock().unwrap();
        for index in 1..=21 {
            let user_id = format!("user-{index:03}");
            let answer_id = format!("answer-{index:03}");
            let created_at = format!("2026-01-01T00:{index:02}:00Z");
            connection.execute(
                "INSERT INTO messages(id, conversation_id, role, content, selected_reply_id, created_at)
                     VALUES(?1, ?2, 'user', ?3, ?4, ?5)",
                params![user_id, conversation_id, format!("question-{index}"), answer_id, created_at],
            ).unwrap();
            connection.execute(
                "INSERT INTO messages(id, conversation_id, role, content, reasoning, reply_to_message_id, created_at)
                     VALUES(?1, ?2, 'assistant', ?3, 'hidden reasoning', ?4, ?5)",
                params![answer_id, conversation_id, format!("answer-{index}"), user_id, created_at],
            ).unwrap();
        }
        connection.execute(
            "INSERT INTO messages(id, conversation_id, role, content, reply_to_message_id, created_at)
                 VALUES('answer-021-alt', ?1, 'assistant', 'alternate answer', 'user-021', '2026-01-01T00:21:01Z')",
            [conversation_id],
        ).unwrap();
        connection.execute(
            "INSERT INTO ai_calls(id, conversation_id, call_type, provider, model, usage_status, cost_source)
                 VALUES('call-1', ?1, 'chat', 'openrouter', 'test-model', 'unavailable', 'unavailable')",
            [conversation_id],
        ).unwrap();
        connection.execute(
            "INSERT INTO messages(id, conversation_id, role, content)
                 VALUES('other-message', ?1, 'user', 'other workspace')",
            [other_conversation_id],
        ).unwrap();
        connection.execute(
            "INSERT INTO ai_calls(id, conversation_id, call_type, provider, model, usage_status, cost_source)
                 VALUES('other-call', ?1, 'chat', 'openrouter', 'test-model', 'unavailable', 'unavailable')",
            [other_conversation_id],
        ).unwrap();
    }

    let latest = store.request(
        &format!("/api/conversations/{conversation_id}"),
        "GET",
        None,
    );
    assert_eq!(latest.status, 200);
    assert_eq!(latest.body["messages"].as_array().unwrap().len(), 40);
    assert_eq!(latest.body["messages"][0]["id"], "user-002");
    assert_eq!(
        latest.body["messages"].as_array().unwrap().last().unwrap()["id"],
        "answer-021"
    );
    assert_eq!(
        latest.body["messages"].as_array().unwrap().last().unwrap()["variants"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(
        latest.body["messages"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()
            .get("reasoning")
            .is_none()
    );
    for (cid, status) in [(conversation_id, 200), ("wrong", 404)] {
        let reasoning = store.request(&format!("/api/conversations/{cid}/messages/answer-021/reasoning"), "GET", None);
        assert_eq!(reasoning.status, status);
        if status == 200 { assert_eq!(reasoning.body["reasoning"], "hidden reasoning"); }
    }
    assert_eq!(latest.body["page"]["hasOlder"], true);

    let cursor = latest.body["page"]["olderCursor"].as_str().unwrap();
    let older = store.request(
        &format!("/api/conversations/{conversation_id}?before={cursor}"),
        "GET",
        None,
    );
    assert_eq!(older.body["messages"].as_array().unwrap().len(), 2);
    assert_eq!(older.body["messages"][0]["id"], "user-001");
    assert_eq!(older.body["page"]["hasOlder"], false);
    assert_eq!(
        store
            .request(
                &format!("/api/conversations/{conversation_id}?before=invalid"),
                "GET",
                None
            )
            .status,
        400
    );

    let exported = store.request(
        &format!("/api/conversations/{conversation_id}/export?format=json"),
        "GET",
        None,
    );
    assert_eq!(exported.status, 200);
    assert_eq!(exported.body["conversations"].as_array().unwrap().len(), 1);
    assert_eq!(exported.body["messages"].as_array().unwrap().len(), 43);
    assert_eq!(
        exported.body["messages"][0]["reasoning"],
        "hidden reasoning"
    );
    assert_eq!(exported.body["aiCalls"][0]["id"], "call-1");
    let workspace_export = store.request(
        &format!("/api/workspaces/{workspace_id}/chats.json"),
        "GET",
        None,
    );
    assert_eq!(workspace_export.status, 200);
    for key in ["conversations", "messages", "aiCalls"] {
        assert_eq!(
            workspace_export.body[key].as_array().unwrap().len(),
            exported.body[key].as_array().unwrap().len()
        );
    }
    assert_eq!(
        workspace_export.body["conversations"][0]["id"],
        conversation_id
    );
    assert_eq!(workspace_export.body["messages"], exported.body["messages"]);
    assert_eq!(workspace_export.body["aiCalls"][0]["id"], "call-1");
    assert_eq!(
        store
            .request(
                &format!("/api/conversations/{conversation_id}/export?format=csv"),
                "GET",
                None
            )
            .status,
        400
    );

    drop(store);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(path.with_extension("sqlite-wal"));
    let _ = fs::remove_file(path.with_extension("sqlite-shm"));
}

#[test]
fn ai_preferences_persist_validate_and_seed_new_conversations() {
    let path =
        std::env::temp_dir().join(format!("impeller-settings-{}.sqlite", Uuid::new_v4()));
    let store = LocalStore::open(&path).unwrap();
    let initial = store.request("/api/settings", "GET", None);
    assert_eq!(initial.status, 200);
    assert_eq!(
        initial.body["preferences"]["defaultModel"],
        "openai/gpt-4o-mini"
    );
    assert_eq!(
        initial.body["credentials"]["openrouter"]["configured"],
        false
    );

    let preferences = json!({
        "defaultModel": "provider/model:free", "notesEnabled": true, "webEnabled": false,
        "temperature": 0.8, "maxTokens": 4096, "maxToolCalls": 9,
        "systemInstructions": "先說明已知與未知。"
    });
    let saved = store.request("/api/settings", "PATCH", Some(&preferences.to_string()));
    assert_eq!(saved.status, 200);
    assert_eq!(saved.body["preferences"], preferences);
    assert_eq!(
        store.request("/api/bootstrap", "GET", None).body["settings"]["preferences"],
        preferences
    );

    let mut invalid = preferences.as_object().unwrap().clone();
    invalid.insert("maxToolCalls".into(), json!(11));
    assert_eq!(
        store
            .request(
                "/api/settings",
                "PATCH",
                Some(&Value::Object(invalid).to_string())
            )
            .status,
        400
    );
    assert_eq!(
        store.request("/api/settings", "GET", None).body["preferences"],
        preferences
    );
    drop(store);
    let store = LocalStore::open(&path).unwrap();
    assert_eq!(
        store.request("/api/settings", "GET", None).body["preferences"],
        preferences
    );

    let rejected_secret = store.request(
        "/api/settings/credentials/openrouter",
        "POST",
        Some(r#"{"key":"never-store-this-key"}"#),
    );
    assert_eq!(rejected_secret.status, 503);
    assert!(
        !rejected_secret
            .body
            .to_string()
            .contains("never-store-this-key")
    );

    let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Preferences"}"#));
    let workspace_id = workspace.body["workspace"]["id"].as_str().unwrap();
    let conversation = store.request(
        "/api/conversations",
        "POST",
        Some(&json!({ "workspaceId": workspace_id }).to_string()),
    );
    assert_eq!(
        conversation.body["conversation"]["model"],
        "provider/model:free"
    );
    assert_eq!(conversation.body["conversation"]["notes_enabled"], 1);

    drop(store);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(path.with_extension("sqlite-wal"));
    let _ = fs::remove_file(path.with_extension("sqlite-shm"));
}

#[test]
fn duplicate_note_path_preserves_original_and_outbox() {
    let db = Connection::open_in_memory().unwrap();
    migrate(&db).unwrap();
    let ws = create_workspace(&db, Some(r#"{"name":"Test"}"#)).unwrap();
    let create = |body: &str| {
        let input = json!({"workspaceId": ws["workspace"]["id"], "path": "A.md", "body": body});
        create_note(&db, Some(&input.to_string()))
    };
    let first = create("original").unwrap();
    let id = first["note"]["id"].as_str().unwrap();
    let before = note_row(&db, id).unwrap().unwrap();
    let (status, error) = create("replacement").unwrap_err();
    assert_eq!(status, 409);
    assert_eq!(error["code"], "note_path_conflict");
    let after = note_row(&db, id).unwrap().unwrap();
    assert_eq!(after.value, before.value);
    assert_eq!(after.revision_id, before.revision_id);
    let count: i64 = db
        .query_row("SELECT count(*) FROM sync_outbox WHERE resource_type='note'", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
}

#[test]
fn sync_explicit_note_revision_does_not_enqueue() {
    let db = deletion_fixture();
    let tx = db.unchecked_transaction().unwrap();
    insert_note_row(&tx, "incoming", "w", "外部.md", "", "remote-rev").unwrap();
    assert_eq!(note_row(&tx, "incoming").unwrap().unwrap().revision_id, "remote-rev");
    let echoes: i64 = tx.query_row(
        "SELECT count(*) FROM sync_outbox WHERE resource_id='incoming'",
        [], |row| row.get(0),
    ).unwrap();
    assert_eq!(echoes, 0);
}

fn deletion_fixture() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    migrate(&db).unwrap();
    db.execute_batch("INSERT INTO workspaces(id,name,revision_id) VALUES ('w','Test','rw'),('other','Keep','keep');
            INSERT INTO notes(id,workspace_id,path,title,body,version,revision_id) VALUES
              ('n','w','Target.md','Target','private',2,'rn'),
              ('s','w','Source.md','Source','[[Target]]',1,'rs');
            INSERT INTO conversations(id,workspace_id,note_id,model,revision_id) VALUES ('c','w','n','test','rc');
            INSERT INTO messages(id,conversation_id,role,content,is_control,revision_id) VALUES
              ('m','c','user','private',0,'rm'),('x','c','user','control',1,NULL);
            INSERT INTO tag_pages(id,workspace_id,name,revision_id) VALUES ('t','w','Test','rt');
            CREATE TEMP TRIGGER reject_delete BEFORE INSERT ON sync_outbox
              WHEN NEW.resource_type IN ('note','workspace') AND NEW.resource_id IN ('n','w')
                AND NOT EXISTS(SELECT 1 FROM notes WHERE id='n')
              BEGIN SELECT RAISE(ABORT,'reject tombstone'); END;").unwrap();
    db
}

#[test]
fn sync_delete_note_checks_redirect_and_detaches_atomically() {
    let db = deletion_fixture();
    let delete = || route(&db, "/api/notes/n", "DELETE", Some(r#"{"approved":true}"#), false);
    db.execute("INSERT INTO notes(id,workspace_id,path,title,body,version,revision_id)
            VALUES ('r','w','Redirect.md','Redirect',?1,1,'rr')", ["---\naliases: [Target]\n---\n"]).unwrap();
    let (status, error) = delete().unwrap_err();
    assert_eq!(status, 409);
    assert_eq!(error["affectedLinks"][0]["status"], "redirected");
    db.execute("DELETE FROM notes WHERE id='r'", []).unwrap();
    assert_eq!(delete().unwrap_err().0, 500);
    assert_eq!(conversation_revision(&db, "c").unwrap(), "rc");
    assert!(conversation_for_note(&db, "n").unwrap().is_some());
    assert_eq!(db.query_row("SELECT count(*) FROM sync_outbox", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    db.execute_batch("DROP TRIGGER reject_delete").unwrap();
    assert_eq!(delete().unwrap(), json!({"ok":true}));
    assert_eq!(delete().unwrap_err().0, 404);
    db.query_row("SELECT 1 FROM sync_outbox n JOIN sync_outbox a USING(group_id)
            JOIN conversations c ON c.id=a.resource_id JOIN messages m ON m.conversation_id=c.id
            WHERE n.resource_id='n' AND n.base_revision_id='rn' AND json_extract(n.payload_json,'$.deleted')=1
              AND json_extract(n.payload_json,'$.noteHistory.body')='private'
              AND a.base_revision_id='rc' AND a.new_revision_id=c.revision_id AND c.revision_id!='rc'
              AND c.note_id IS NULL AND json_type(a.payload_json,'$.note_id')='null' AND m.id='m'",
        [], |_| Ok(())).unwrap();
}

#[test]
fn workspace_patch_preserves_revision_on_name_collision() {
    let db = Connection::open_in_memory().unwrap();
    migrate(&db).unwrap();
    let create = |name| {
        let body = json!({ "name": name }).to_string();
        route(&db, "/api/workspaces", "POST", Some(&body), false).unwrap()
    };
    let first = create("Alpha");
    create("Beta");
    let id = first["workspace"]["id"].as_str().unwrap();
    let path = format!("/api/workspaces/{id}");
    let read = || route(&db, &path, "GET", None, false).unwrap();
    let patch = |body| route(&db, &path, "PATCH", Some(body), false);
    let before = read();
    let updated = patch(r#"{"name":"Gamma","description":"local"}"#).unwrap();
    assert_eq!(updated["workspace"]["name"], "Gamma");
    assert_ne!(updated["workspace"]["revision_id"], before["workspace"]["revision_id"]);
    assert_eq!(patch(r#"{"name":"beta","description":"lost"}"#).unwrap_err().0, 409);
    assert_eq!(read(), updated);
    let changes: i64 = db
        .query_row("SELECT count(*) FROM sync_outbox WHERE resource_id=?1", [id], |row| row.get(0))
        .unwrap();
    assert_eq!(changes, 2);
}

#[test]
fn sync_delete_workspace_rolls_back_cascade_and_groups_revisions() {
    let db = deletion_fixture();
    let delete = || route(&db, "/api/workspaces/w", "DELETE", None, false);
    let count = |sql: &str| db.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
    assert_eq!(delete().unwrap_err().0, 500);
    assert_eq!(count("SELECT count(*) FROM messages"), 2);
    assert_eq!(count("SELECT count(*) FROM sync_outbox"), 0);
    db.execute_batch("DROP TRIGGER reject_delete").unwrap();
    assert_eq!(delete().unwrap(), json!({"ok":true}));
    assert_eq!(delete().unwrap_err().0, 404);
    workspace_exists(&db, "other").unwrap();
    for table in ["messages", "conversations", "notes", "tag_pages"] {
        assert_eq!(count(&format!("SELECT count(*) FROM {table}")), 0);
    }
    assert_eq!(count("SELECT count(*) FROM sync_outbox"), 6);
    assert_eq!(count("SELECT count(DISTINCT group_id) FROM sync_outbox"), 1);
    assert_eq!(count("SELECT count(DISTINCT new_revision_id) FROM sync_outbox
            WHERE group_id IS NOT NULL AND base_revision_id='r'||resource_id AND new_revision_id!=base_revision_id
              AND scope_id=CASE WHEN resource_type='message' THEN 'c' ELSE 'w' END
              AND payload_json='{\"deleted\":true}'"), 6);
}

#[test]
fn legacy_file_sources_are_private_after_upgrade() {
    let db = Connection::open_in_memory().unwrap();
    super::migration::migrate_to_v11(&db).unwrap();
    db.execute_batch(include_str!("../sync_store.sql")).unwrap();
    db.execute_batch(include_str!("files_v1.sql")).unwrap();
    db.execute_batch("INSERT INTO workspaces(id,name,revision_id) VALUES('w','Owner','a'),('x','Reader','b');
        INSERT INTO conversations(id,workspace_id,model,revision_id,source_workspace_ids)
        VALUES('c','w','t','a','[]'),('d','x','t','b','[\"w\"]');
        INSERT INTO workspace_files(id,workspace_id,display_name,mime_type,size_bytes,sha256,revision_id)
        VALUES('f','w','file.txt','text/plain',1,printf('%064d',0),'r');
        INSERT INTO conversation_file_sources VALUES('c','f'),('d','f');
        INSERT INTO notes(id,workspace_id,path,title,body,version,revision_id) VALUES('n','w','note.md','note','text',1,'z');
        INSERT INTO conversation_note_sources VALUES('c','n'),('d','n');").unwrap();
    migrate(&db).unwrap();
    for table in ["conversation_file_sources", "conversation_note_sources"] {
        let ids: String = db.query_row(&format!("SELECT group_concat(conversation_id) FROM {table}"), [], |r| r.get(0)).unwrap();
        assert_eq!(ids, "c");
    }
    assert!(!db.prepare("SELECT 1 FROM shared_files").unwrap().exists([]).unwrap());
}

#[test]
fn file_migration_from_v12() {
    let db=Connection::open_in_memory().unwrap();
    super::migration::migrate_to_v11(&db).unwrap();
    db.execute_batch(include_str!("../sync_store.sql")).unwrap();
    db.execute_batch(include_str!("note_history.sql")).unwrap();
    db.execute("INSERT INTO workspaces(id,name,revision_id) VALUES('w','Before','r')",[]).unwrap();
    migrate(&db).unwrap();
    migrate(&db).unwrap();
    assert!(db.prepare("SELECT 1 FROM workspaces WHERE id='w' AND name='Before' AND NOT EXISTS(SELECT 1 FROM workspace_files)").unwrap().exists([]).unwrap());
}

#[test]
fn sync_message_migration_preserves_links_and_excludes_control() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE messages(id TEXT PRIMARY KEY,conversation_id,role,content,created_at,
                sources,reply_to_message_id,selected_reply_id,is_control);
             CREATE TABLE sync_outbox(op_id TEXT PRIMARY KEY,resource_type,resource_id,scope_id,
                base_revision_id,new_revision_id,payload_json);
             INSERT INTO messages VALUES
                ('u','c','user','question','1','[]',NULL,'a',0),
                ('a','c','assistant','answer','2','[1]','u',NULL,0),
                ('x','c','user','internal','3','[]',NULL,NULL,1);
             ALTER TABLE messages ADD COLUMN reasoning;
             ALTER TABLE messages ADD COLUMN tool_events_json;
             ALTER TABLE messages ADD COLUMN timeline_json;
             ALTER TABLE messages ADD COLUMN proposal_json;
             CREATE TABLE ai_preferences(id,default_model,notes_enabled,web_enabled,temperature,
                max_tokens,max_tool_calls,system_instructions);
             CREATE TABLE ai_calls(id,conversation_id,message_id,call_type,provider,model,input_tokens,
                output_tokens,cached_tokens,cost_usd,input_price_per_million,output_price_per_million,
                usage_status,cost_source,created_at);
             INSERT INTO ai_preferences(id,default_model) VALUES(1,'test/model');
             INSERT INTO ai_calls(id,conversation_id,message_id,cost_usd) VALUES('event','c','a',0.123);
             CREATE TABLE notes(id TEXT PRIMARY KEY,workspace_id);
             CREATE TABLE conversations(id TEXT PRIMARY KEY,workspace_id,source_workspace_ids);
             PRAGMA user_version=9;",
    ).unwrap();
    db.execute("UPDATE ai_calls SET conversation_id='wrong'", []).unwrap();
    assert!(migrate(&db).is_err());
    db.query_row("SELECT 1 FROM pragma_user_version WHERE user_version=10", [], |_| Ok(())).unwrap();
    db.execute("UPDATE ai_calls SET conversation_id='c'", []).unwrap();
    migrate(&db).unwrap();
    migrate(&db).unwrap();
    let counts: (i64,i64,i64) = db.query_row(
        "SELECT count(*),count(DISTINCT group_id),sum(m.revision_id=o.new_revision_id)
             FROM sync_outbox o JOIN messages m ON m.id=o.resource_id WHERE scope_id='c'",
        [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
    ).unwrap();
    assert_eq!(counts, (2,1,2));
    let selected: String = db.query_row(
        "SELECT json_extract(payload_json,'$.selected_reply_id') FROM sync_outbox WHERE resource_id='u'",
        [], |r| r.get(0),
    ).unwrap();
    assert_eq!(selected, "a");
    db.query_row("SELECT 1 FROM sync_outbox o JOIN ai_calls a ON o.new_revision_id=a.revision_id
            WHERE o.resource_id='event' AND json_extract(payload_json,'$.cost_usd')=0.123
            AND (SELECT count(*) FROM sync_outbox)=4", [], |_| Ok(())).unwrap();
}

#[test]
fn service_usage_keeps_billing_identity() {
    let store=LocalStore::open(Path::new(":memory:")).unwrap();
    for service in ["openrouter","openai","chatgpt","ollama","compatible"] {
        let usage=ChatUsage{call_id:format!("mock-{service}"),input_tokens:Some(10),..Default::default()};
        let saved=store.record_provider_usage(None,"openai/gpt-test","chat",&usage,service).unwrap();
        assert_eq!(saved["provider"],service);
        if service!="openrouter" {
            assert!(store.record_provider_usage(None,"openai/gpt-test","chat",&usage,"openrouter").is_err());
        }
    }
}

#[test]
fn sync_history_preferences_and_usage_are_atomic() {
    let store = LocalStore::open(Path::new(":memory:")).unwrap();
    let usage = ChatUsage { call_id: "event".into(), input_tokens: Some(12), ..Default::default() };
    let mut prefs = store.request("/api/settings", "GET", None).body["preferences"].clone();
    prefs["apiKey"] = json!("SENSITIVE");
    store.connection.lock().unwrap().execute_batch(
        "CREATE TEMP TRIGGER reject_history BEFORE INSERT ON sync_outbox
                BEGIN SELECT RAISE(ABORT,'reject'); END;").unwrap();
    assert_ne!(store.request("/api/settings", "PATCH", Some(&prefs.to_string())).status, 200);
    assert!(store.record_openrouter_usage(None, "test/model", "embedding", &usage).is_err());
    {
        let db = store.connection.lock().unwrap();
        db.query_row("SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM ai_preferences)
                AND NOT EXISTS(SELECT 1 FROM ai_calls)", [], |_| Ok(())).unwrap();
        db.execute_batch("DROP TRIGGER reject_history").unwrap();
    }
    for n in [100, 200] {
        prefs["maxTokens"] = json!(n);
        assert_eq!(store.request("/api/settings", "PATCH", Some(&prefs.to_string())).status, 200);
    }
    for _ in 0..2 {
        store.record_openrouter_usage(None, "test/model", "embedding", &usage).unwrap();
    }
    let db = store.connection.lock().unwrap();
    db.query_row("SELECT 1 FROM sync_outbox a JOIN sync_outbox b ON a.new_revision_id=b.base_revision_id
            JOIN ai_preferences p ON p.revision_id=b.new_revision_id
            WHERE json_extract(b.payload_json,'$.max_tokens')=200
            AND NOT EXISTS(SELECT 1 FROM sync_outbox WHERE payload_json LIKE '%SENSITIVE%')
            AND (SELECT count(*) FROM sync_outbox WHERE resource_type='ai_call')=1",
        [], |_| Ok(())).unwrap();
}

#[test]
fn sync_history_links_unlinks_and_deletes() {
    for workspace in [true, false] {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let w = store.request("/api/workspaces", "POST", Some(r#"{"name":"Chat"}"#));
        let wid = w.body["workspace"]["id"].as_str().unwrap();
        let c = store.request("/api/conversations", "POST",
            Some(&json!({"workspaceId":wid}).to_string()));
        let cid = c.body["conversation"]["id"].as_str().unwrap();
        assert_eq!(store.prepare_chat(cid, "u", "question", None).status, 200);
        let usage = ChatUsage { call_id: "event".into(), ..Default::default() };
        store.record_chat_usage(cid, "test/model", "chat", &usage).unwrap();
        let metadata = json!({
            "sources":[{"noteId":"note","token":"SENSITIVE"}],
            "toolEvents":[{"id":"ok","status":"完成","approval":"SENSITIVE"},
                {"id":"wait","status":"等待操作確認","detail":"SENSITIVE"}],
            "timeline":[{"type":"tool","toolId":"ok"},{"type":"tool","toolId":"wait"}],
            "proposal":{"body":"draft","apiKey":"SENSITIVE"}
        });
        assert_eq!(store.complete_chat(cid, "u", "a", "answer", "test/model", None,
            &["event".into()], &metadata).status, 200);
        let db = store.connection.lock().unwrap();
        db.query_row("SELECT 1 FROM sync_outbox a JOIN sync_outbox m USING(group_id)
                WHERE a.resource_id='event' AND json_extract(a.payload_json,'$.message_id')='a'
                AND m.resource_id='a' AND m.payload_json NOT LIKE '%SENSITIVE%'
                AND json_array_length(m.payload_json,'$.timeline')=1
                AND json_extract(m.payload_json,'$.proposal.body')='draft'
                AND json_extract(m.payload_json,'$.sources[0].noteId')='note'", [], |_| Ok(())).unwrap();
        rollback_user_message(&db, cid, "u").unwrap();
        db.query_row("SELECT 1 FROM ai_calls a JOIN sync_outbox o ON a.revision_id=o.new_revision_id
                WHERE a.message_id IS NULL AND json_type(o.payload_json,'$.message_id')='null'
                AND o.base_revision_id IS NOT NULL", [], |_| Ok(())).unwrap();
        if workspace {
            delete_workspace(&db, wid).unwrap();
        } else {
            delete_conversation(&db, cid).unwrap();
        }
        db.query_row("SELECT 1 FROM sync_outbox a JOIN sync_outbox c USING(group_id)
                WHERE a.resource_id='event' AND c.resource_type='conversation'
                AND json_extract(a.payload_json,'$.deleted')=1
                AND (SELECT count(*) FROM sync_outbox WHERE resource_id='event')=4
                AND NOT EXISTS(SELECT 1 FROM ai_calls)", [], |_| Ok(())).unwrap();
    }
}

#[test]
fn sync_message_groups_revisions_and_rolls_back_failures() {
    let store = LocalStore::open(Path::new(":memory:")).unwrap();
    let w = store.request("/api/workspaces", "POST", Some(r#"{"name":"Chat"}"#));
    let c = store.request("/api/conversations", "POST",
        Some(&json!({"workspaceId":w.body["workspace"]["id"]}).to_string()));
    let cid = c.body["conversation"]["id"].as_str().unwrap();
    assert_eq!(store.prepare_chat(cid, "u1", "question", None).status, 200);
    for id in ["a1", "a2"] {
        let result = store.complete_chat(cid, "u1", id, "answer", "openai/test-model",
            None, &[], &json!({"sources":[{"path":"source.md"}],
                "proposal":{"internal":true},"toolEvents":["internal"],"timeline":["internal"]}));
        assert_eq!(result.status, 200);
    }
    assert_eq!(store.prepare_chat(cid, "u2", "next", None).status, 200);
    assert_eq!(store.complete_chat(cid, "u2", "a3", "answer", "openai/test-model",
        None, &[], &Value::Null).status, 200);
    let db = store.connection.lock().unwrap();
    select_answer_variant(&db, cid, "u1", Some(r#"{"answerId":"a1"}"#)).unwrap();
    let count = |sql: &str| db.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
    assert_eq!(count("SELECT count(*) FROM sync_outbox WHERE resource_type='message'"), 9);
    assert_eq!(count("SELECT count(*) FROM sync_outbox WHERE payload_json LIKE '%internal%'"), 0);
    assert_eq!(count("SELECT count(*) FROM sync_outbox a JOIN sync_outbox u USING(group_id)
            WHERE a.resource_id='a1' AND u.resource_id='u1'
            AND json_extract(a.payload_json,'$.sources[0].path')='source.md'
            AND json_extract(u.payload_json,'$.selected_reply_id')='a1'"), 1);
    db.execute_batch("CREATE TEMP TRIGGER reject_edit BEFORE INSERT ON sync_outbox
            WHEN NEW.resource_id='u1' BEGIN SELECT RAISE(ABORT,'failure'); END;").unwrap();
    assert!(mutate_user_message(&db, cid, "u1", Some("edited")).is_err());
    assert_eq!(count("SELECT count(*) FROM messages"), 5);
    assert_eq!(count("SELECT count(*) FROM messages WHERE content='question' AND selected_reply_id='a1'"), 1);
    assert_eq!(count("SELECT count(*) FROM sync_outbox WHERE resource_type='message'"), 9);
    db.execute_batch("DROP TRIGGER reject_edit").unwrap();
    mutate_user_message(&db, cid, "u1", Some("edited")).unwrap();
    assert_eq!(count("SELECT count(*) FROM messages"), 1);
    assert_eq!(count("SELECT count(*) FROM sync_outbox WHERE group_id=(
            SELECT group_id FROM sync_outbox WHERE json_extract(payload_json,'$.content')='edited')
            AND payload_json='{\"deleted\":true}'"), 4);
    drop(db);
    assert_eq!(store.complete_chat(cid, "u1", "a4", "answer", "openai/test-model",
        None, &[], &Value::Null).status, 200);
    let db = store.connection.lock().unwrap();
    rollback_user_message(&db, cid, "u1").unwrap();
    assert!(db.query_row("SELECT content='edited' AND selected_reply_id IS NULL FROM messages WHERE id='u1'",
        [], |r| r.get::<_, bool>(0)).unwrap());
    delete_conversation(&db, cid).unwrap();
    let deleted: i64 = db.query_row("SELECT count(*) FROM sync_outbox WHERE group_id=(
            SELECT group_id FROM sync_outbox WHERE resource_type='conversation'
            AND json_extract(payload_json,'$.deleted')=1) AND payload_json='{\"deleted\":true}'",
        [], |r| r.get(0)).unwrap();
    assert_eq!(deleted, 2);
    let broken: i64 = db.query_row("SELECT count(*) FROM (
            SELECT base_revision_id,lag(new_revision_id) OVER(PARTITION BY resource_id ORDER BY rowid) AS prev
            FROM sync_outbox WHERE resource_type='message') WHERE base_revision_id IS NOT prev",
        [], |r| r.get(0)).unwrap();
    assert_eq!(broken, 0);
}

#[test]
fn native_chat_persists_selected_answers_and_checks_web_credentials() {
    let path = std::env::temp_dir().join(format!("impeller-chat-{}.sqlite", Uuid::new_v4()));
    let store = LocalStore::open(&path).unwrap();
    let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Chat"}"#));
    let workspace_id = workspace.body["workspace"]["id"].as_str().unwrap();
    let conversation = store.request(
        "/api/conversations",
        "POST",
        Some(&json!({ "workspaceId": workspace_id, "model": "openai/test-model" }).to_string()),
    );
    let conversation_id = conversation.body["conversation"]["id"].as_str().unwrap();

    let prepared = store.prepare_chat(conversation_id, "request-1", "first question", None);
    assert_eq!(prepared.status, 200);
    assert_eq!(prepared.body["messages"].as_array().unwrap().len(), 1);
    let first = store.complete_chat(
        conversation_id,
        "request-1",
        "answer-1",
        "first answer",
        "openai/test-model",
        Some(&ChatUsage {
            input_tokens: Some(10),
            output_tokens: Some(4),
            ..ChatUsage::default()
        }),
        &[],
        &Value::Null,
    );
    assert_eq!(first.status, 200);
    assert_eq!(first.body["usage"]["input_tokens"], 10);

    let retry = store.prepare_chat(
        conversation_id,
        "request-2",
        "first question",
        Some("request-1"),
    );
    assert_eq!(retry.status, 200);
    assert_eq!(retry.body["targetMessageId"], "request-1");
    let second = store.complete_chat(
        conversation_id,
        "request-1",
        "answer-2",
        "second answer",
        "openai/test-model",
        Some(&ChatUsage {
            call_id: "request-2".into(),
            ..ChatUsage::default()
        }),
        &[],
        &Value::Null,
    );
    assert_eq!(second.status, 200);
    let duplicate_retry = store.prepare_chat(
        conversation_id,
        "request-2",
        "first question",
        Some("request-1"),
    );
    assert_eq!(duplicate_retry.status, 409);
    let history = store.request(
        &format!("/api/conversations/{conversation_id}"),
        "GET",
        None,
    );
    assert_eq!(history.body["messages"].as_array().unwrap().len(), 2);
    assert_eq!(history.body["messages"][0]["selected_reply_id"], "answer-2");
    assert_eq!(history.body["usage"].as_array().unwrap().len(), 2);

    let messages = format!("/api/conversations/{conversation_id}/messages");
    let variant = store.request(&format!("{messages}/answer-1"), "GET", None);
    assert_eq!(variant.body["message"]["reply_to_message_id"], "request-1");
    let user = format!("{messages}/request-1");
    assert_eq!(store.request(&format!("{user}/variant"), "PATCH", Some(r#"{"replyId":"answer-1"}"#)).status, 200);
    assert_eq!(store.request(&format!("{user}/variant"), "PATCH", Some(r#"{"replyId":"missing"}"#)).status, 404);
    assert_eq!(store.request(&format!("{user}/rollback"), "POST", None).status, 200);
    assert_eq!(store.request(&format!("{messages}/answer-1"), "GET", None).status, 404);
    let edit = store.request(&format!("{user}/edit"), "PATCH", Some(r#"{"content":"edited"}"#));
    assert_eq!(edit.body["content"], "edited");
    assert_eq!(store.prepare_chat(conversation_id,"request-3","edited",Some("request-1")).status, 200);

    let tool_conversation = store.request_with_web(
        "/api/conversations",
        "POST",
        Some(&json!({ "workspaceId": workspace_id, "webEnabled": true }).to_string()),
        true,
    );
    let tool_conversation_id = tool_conversation.body["conversation"]["id"]
        .as_str()
        .unwrap();
    let blocked = store.prepare_chat(
        tool_conversation_id,
        "request-tool",
        "search my notes",
        None,
    );
    assert_eq!(blocked.status, 503);
    assert_eq!(blocked.body["error"], "此對話已開啟網路搜尋，請先設定可用的搜尋連線或關閉對話搜尋。");
    let tool_history = store.request(
        &format!("/api/conversations/{tool_conversation_id}"),
        "GET",
        None,
    );
    assert!(tool_history.body["messages"].as_array().unwrap().is_empty());
    for enabled in [false, true] {
        let patched = store.request_with_web(
            &format!("/api/conversations/{tool_conversation_id}"),
            "PATCH",
            Some(&json!({"webEnabled":enabled}).to_string()),
            enabled,
        );
        assert_eq!(patched.body["conversation"]["web_enabled"], i64::from(enabled));
    }
    let ready = store.prepare_chat_with_web(
        tool_conversation_id, "request-tool", "search the web", None, true,
    );
    assert_eq!(ready.status, 200);
    assert_eq!(ready.body["conversation"]["web_enabled"], 1);
    let model = ready.body["conversation"]["model"].as_str().unwrap();
    assert!(store.permits_web_query(tool_conversation_id, "request-tool", "search the web", model));
    assert!(!store.permits_web_query(tool_conversation_id, "request-tool", "other", model));

    drop(store);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(path.with_extension("sqlite-wal"));
    let _ = fs::remove_file(path.with_extension("sqlite-shm"));
}

#[test]
fn native_agent_approval_is_bound_expiring_and_single_use() {
    let path =
        std::env::temp_dir().join(format!("impeller-approval-{}.sqlite", Uuid::new_v4()));
    let store = LocalStore::open(&path).unwrap();
    let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Approval"}"#));
    let workspace_id = workspace.body["workspace"]["id"].as_str().unwrap();
    let conversation = store.request(
        "/api/conversations",
        "POST",
        Some(&json!({ "workspaceId": workspace_id }).to_string()),
    );
    let conversation_id = conversation.body["conversation"]["id"].as_str().unwrap();
    let prepared =
        store.prepare_chat(conversation_id, "request-approval", "create a note", None);
    assert_eq!(prepared.status, 200);
    let paused = store
        .pause_agent_run(
            conversation_id,
            "request-approval",
            "request-approval",
            0,
            &json!({ "toolCallId": "tool-1", "arguments": "{}" }),
            "action",
            "tool-1",
            "create_note",
            Some("notes"),
            &"a".repeat(64),
            &json!({ "actionId": "notes.create", "label": "建立筆記" }),
            2000,
        )
        .unwrap();
    let token = paused["token"].as_str().unwrap();
    assert!(
        store
            .decide_agent_approval(
                token,
                "other-conversation",
                "request-approval",
                "request-approval",
                "approved",
                1000
            )
            .unwrap()
            .is_none()
    );
    let decision = store
        .decide_agent_approval(
            token,
            conversation_id,
            "request-approval",
            "request-approval",
            "approved",
            1000,
        )
        .unwrap()
        .unwrap();
    assert_eq!(decision["payload"]["actionId"], "notes.create");
    assert!(
        store
            .consume_agent_approval(token, "approved", 1500)
            .unwrap()
    );
    assert!(
        !store
            .consume_agent_approval(token, "approved", 1500)
            .unwrap()
    );
    assert!(
        store
            .decide_agent_approval(
                token,
                conversation_id,
                "request-approval",
                "request-approval",
                "approved",
                1500
            )
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .decide_agent_approval(
                token,
                conversation_id,
                "request-approval",
                "request-approval",
                "approved",
                3000
            )
            .unwrap()
            .is_none()
    );

    drop(store);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(path.with_extension("sqlite-wal"));
    let _ = fs::remove_file(path.with_extension("sqlite-shm"));
}

#[test]
fn wiki_save_rechecks_membership_inside_transaction() {
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Wiki"}"#));
    let id = &workspace.body["workspace"]["id"];
    let create = |path: &str| {
        let result = store.request(
            "/api/notes",
            "POST",
            Some(&json!({"workspaceId":id,"path":path,"body":"Original"}).to_string()),
        );
        assert_eq!(result.status, 200);
        result.body["note"].clone()
    };
    let target = create("A.md");
    let url = format!("/api/notes/{}", target["id"].as_str().unwrap());
    let save =
        |workspace: &Value, members: Value| {
            store.request(
            &url,
            "PUT",
            Some(&json!({"workspaceId":workspace,"version":target["version"],"path":"New.md",
                "body":"Updated","wikiMembership":members}).to_string()),
        )
        };
    let source = create("B.md");
    let before = json!([
        [target["id"], target["version"]],
        [source["id"], source["version"]]
    ]);
    let changed = store.request(
        &format!("/api/notes/{}", source["id"].as_str().unwrap()),
        "PUT",
        Some(&json!({"body":"[[A]]","version":source["version"]}).to_string()),
    );
    assert_eq!(changed.status, 200);
    let pending = || -> i64 {
        store
            .connection
            .lock()
            .unwrap()
            .query_row("SELECT count(*) FROM sync_outbox", [], |row| row.get(0))
            .unwrap()
    };
    let count = pending();
    let current = json!([
        [target["id"], target["version"]],
        [source["id"], changed.body["note"]["version"]]
    ]);
    for mut input in [
        json!({"path":"New.md","body":"Original"}),
        json!({"body":"\u{feff}---\r\naliases: [B]\r\n---\r\nOriginal"}),
    ] {
        input["version"] = target["version"].clone();
        let refused = store.request(&url, "PUT", Some(&input.to_string()));
        assert_eq!(refused.status, 409);
        assert_eq!(refused.body["code"], "wiki_snapshot_changed");
    }
    let stale = save(id, before);
    assert_eq!(stale.status, 409);
    assert_eq!(stale.body["code"], "wiki_snapshot_changed");
    assert_eq!(
        save(id, json!([[target["id"], target["version"]]])).status,
        409
    );
    assert_eq!(save(&json!("other"), current.clone()).status, 409);
    let broken = save(id, current.clone());
    assert_eq!(broken.status, 409, "{}", broken.body);
    assert_eq!(broken.body["code"], "wiki_link_impact");
    assert_eq!(broken.body["affectedLinks"][0]["status"], "missing");
    let duplicate = store.request(
        &url,
        "PUT",
        Some(&json!({"version":target["version"],"body":"---\naliases: [B]\n---\nOriginal",
            "wikiMembership":current}).to_string()),
    );
    assert_eq!(duplicate.body["code"], "alias_name_conflict");
    let unchanged = store.request(&url, "GET", None);
    assert_eq!(unchanged.body["path"], "A.md");
    assert_eq!(unchanged.body["body"], "Original");
    assert_eq!(unchanged.body["version"], target["version"]);
    assert_eq!(pending(), count);
    let save_with_alias = || store.request(
        &url,
        "PUT",
        Some(
            &json!({"workspaceId":id,"version":target["version"],"path":"New.md",
            "body":"---\naliases: [A]\n---\nUpdated","wikiMembership":current})
            .to_string(),
        ),
    );
    // Exercise the real runtime limits before retrying the same valid rename.
    for (workload, timeout) in [
        ("void new ArrayBuffer(129 * 1024 * 1024)", false),
        // Bound the loop even if the interrupt handler is removed.
        ("for (let end = Date.now() + 10000; Date.now() < end;) {}", true),
    ] {
        WIKI_WORKLOAD.set(Some(workload));
        let start = std::time::Instant::now();
        let failed = save_with_alias();
        assert!(WIKI_WORKLOAD.take().is_none());
        assert_eq!(failed.status, 503);
        if timeout {
            assert!(start.elapsed().as_secs() >= 5);
        }
        assert!(store.connection.lock().unwrap().is_autocommit());
        assert_eq!(store.request(&url, "GET", None).body, unchanged.body);
        assert_eq!(pending(), count);
    }
    let safe = save_with_alias();
    assert_eq!(safe.status, 200);
    assert_eq!(pending(), count + 1);
}

#[test]
fn workspace_transfer_preview_and_commit_revalidate_versions_and_links() {
    let path =
        std::env::temp_dir().join(format!("impeller-transfer-{}.sqlite", Uuid::new_v4()));
    let store = LocalStore::open(&path).unwrap();
    let source = store.request("/api/workspaces", "POST", Some(r#"{"name":"Source"}"#));
    let source_id = source.body["workspace"]["id"].as_str().unwrap();
    let target = store.request("/api/workspaces", "POST", Some(r#"{"name":"Target"}"#));
    let target_id = target.body["workspace"]["id"].as_str().unwrap();
    let note = store.request(
        "/api/notes",
        "POST",
        Some(
            &json!({ "workspaceId": source_id, "path": "Guide/首頁@更新.md", "body": "Plain content" })
                .to_string(),
        ),
    );
    let note_id = note.body["note"]["id"].as_str().unwrap();
    let version = note.body["note"]["version"].as_i64().unwrap();
    let request = json!({
        "sourceWorkspaceId": source_id, "targetWorkspaceId": target_id,
        "noteIds": [note_id], "notePaths": ["Guide/首頁@更新.md"], "expectedVersions": [version],
        "mode": "copy", "expectedConflicts": []
    });
    let anchored = store.request("/api/conversations","POST",
        Some(&json!({"workspaceId":source_id,"noteId":note_id}).to_string()));
    assert_eq!(anchored.status,200);
    let preview = store.agent_transfer(&request, None);
    assert_eq!(preview.status, 200);
    let mut untrusted = request.clone();
    untrusted["expectedPlan"] = preview.body["plan"].clone();
    let denied = store.request(
        &format!("/api/workspaces/{source_id}/notes/transfer"),
        "POST",
        Some(&untrusted.to_string()),
    );
    assert_ne!(denied.status, 200);
    let copied = store.agent_transfer(&request, Some(&preview.body["plan"]));
    assert_eq!(copied.status, 200);
    assert_eq!(copied.body["copied"].as_array().unwrap().len(), 1);
    assert_eq!(
        store
            .request(&format!("/api/workspaces/{source_id}/notes"), "GET", None)
            .body["notes"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        store
            .request(&format!("/api/workspaces/{target_id}/notes"), "GET", None)
            .body["notes"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let linked_note = store.request(
        "/api/notes",
        "POST",
        Some(
            &json!({ "workspaceId": source_id, "path": "Linked.md",
                "body": "[[Guide/首頁@更新.MD#setup|設定]] [[未建立]] [[Incoming#]]" })
            .to_string(),
        ),
    );
    let linked_id = linked_note.body["note"]["id"].as_str().unwrap();
    let incoming_note = store.request(
        "/api/notes",
        "POST",
        Some(
            &json!({ "workspaceId": source_id, "path": "Incoming.md", "body": "[[Linked]]" })
                .to_string(),
        ),
    );
    let companion = store.request(
        "/api/notes",
        "POST",
        Some(
            &json!({ "workspaceId": source_id, "path": "Companion.md", "body": "[[Linked]]" })
                .to_string(),
        ),
    );
    assert_eq!(companion.status, 200);
    let companion_id = companion.body["note"]["id"].as_str().unwrap();
    store.request(
        "/api/notes",
        "POST",
        Some(
            &json!({ "workspaceId": target_id, "path": "TargetLink.md", "body": "[[Unrelated]]" })
                .to_string(),
        ),
    );
    let move_input = json!({
        "sourceWorkspaceId": source_id, "targetWorkspaceId": target_id,
        "noteIds": [linked_id, companion_id, note_id], "notePaths": ["Linked.md", "Companion.md", "Guide/首頁@更新.md"],
        "expectedVersions": [linked_note.body["note"]["version"], companion.body["note"]["version"], version],
        "mode": "move", "expectedConflicts": ["Guide/首頁@更新.md@1"]
    });
    let preview_move = |input: &Value| store.agent_transfer(input, None);
    let commit_move = |input: &Value, preview: &ApiReply| {
        store.agent_transfer(input, Some(&preview.body["plan"]))
    };
    let list = |workspace_id| {
        store
            .request(
                &format!("/api/workspaces/{workspace_id}/notes"),
                "GET",
                None,
            )
            .body
    };
    let linked_plan = preview_move(&move_input);
    assert_eq!(linked_plan.status, 200);
    assert_eq!(linked_plan.body["plan"]["blocked"], json!([]));
    assert_eq!(linked_plan.body["plan"]["linkImpactCount"], 1);
    assert_eq!(
        linked_plan.body["plan"]["linkImpacts"][0],
        json!({
            "notePath": "Linked.md",
            "direction": "incoming",
            "target": "Linked",
            "sourcePath": "Incoming.md",
            "sourceTitle": "Incoming"
        })
    );
    assert_eq!(linked_plan.body["plan"]["linkImpactsTruncated"], false);

    let incoming_id = incoming_note.body["note"]["id"].as_str().unwrap();
    let changed_reference = store.request(
        &format!("/api/notes/{incoming_id}"),
        "PUT",
        Some(
            &json!({ "body": "Reference removed", "version": incoming_note.body["note"]["version"] })
                .to_string(),
        ),
    );
    assert_eq!(changed_reference.status, 200);
    let before = (list(source_id), list(target_id));
    let stale_commit = commit_move(&move_input, &linked_plan);
    assert_eq!(stale_commit.status, 409);
    assert_eq!(
        stale_commit.body["error"],
        "移轉清單、衝突或關聯在核准後已變更；沒有執行。"
    );
    assert_eq!((list(source_id), list(target_id)), before);

    let refreshed_plan = preview_move(&move_input);
    assert_eq!(refreshed_plan.status, 200);
    assert_eq!(refreshed_plan.body["plan"]["linkImpacts"], json!([]));
    let updated_companion = store.request(
        &format!("/api/notes/{companion_id}"),
        "PUT",
        Some(&json!({ "body": "[[Linked]] updated", "version": companion.body["note"]["version"] }).to_string()),
    );
    assert_eq!(updated_companion.status, 200);
    let before = (list(source_id), list(target_id));
    assert_eq!(commit_move(&move_input, &refreshed_plan).status, 409);
    assert_eq!((list(source_id), list(target_id)), before);

    let mut refreshed_input = move_input;
    refreshed_input["expectedVersions"][1] = updated_companion.body["note"]["version"].clone();
    let chat = store.request("/api/conversations", "POST", Some(
        &json!({"workspaceId": source_id, "noteId": companion_id}).to_string(),
    ));
    assert_eq!(chat.status, 200);
    let final_plan = preview_move(&refreshed_input);
    assert_eq!(final_plan.status, 200);
    assert_eq!(final_plan.body["plan"]["linkImpacts"], json!([]));
    let db = Connection::open(&path).unwrap();
    db.execute_batch("CREATE TRIGGER reject_anchor BEFORE INSERT ON sync_outbox
            WHEN NEW.resource_type='conversation' BEGIN SELECT RAISE(ABORT,'reject'); END;").unwrap();
    let count = || db.query_row("SELECT count(*) FROM sync_outbox", [], |r| r.get::<_, i64>(0)).unwrap();
    let prior = count();
    assert_ne!(commit_move(&refreshed_input, &final_plan).status, 200);
    assert_eq!(count(), prior);
    assert_eq!((list(source_id), list(target_id)), before);
    db.execute_batch("DROP TRIGGER reject_anchor").unwrap();
    let moved = commit_move(&refreshed_input, &final_plan);
    assert_eq!(moved.status, 200, "{:#?}", moved.body);
    assert_eq!(moved.body["moved"].as_array().unwrap().len(), 2);
    assert_eq!(
        moved.body["skippedConflicts"],
        json!(["Guide/首頁@更新.md"])
    );

    assert_eq!(count(), prior + 3);
    let grouped: i64 = db.query_row(
        "SELECT count(*) FROM sync_outbox o WHERE group_id=(
                SELECT group_id FROM sync_outbox ORDER BY rowid DESC LIMIT 1)
             AND scope_id=?1 AND resource_id IN (?2,?3,?4)
             AND base_revision_id=(SELECT new_revision_id FROM sync_outbox p
                WHERE p.resource_id=o.resource_id AND p.rowid<o.rowid ORDER BY p.rowid DESC LIMIT 1)
             AND new_revision_id=coalesce((SELECT revision_id FROM notes WHERE id=o.resource_id),
                (SELECT revision_id FROM conversations WHERE id=o.resource_id))",
        params![target_id, linked_id, companion_id, chat.body["conversation"]["id"].as_str()],
        |r| r.get(0),
    ).unwrap();
    assert_eq!(grouped, 3);
    let copy_id = copied.body["copied"][0]["id"].as_str().unwrap();
    assert!(conversation_for_note(&db,copy_id).unwrap().is_none());
    assert_eq!(conversation_for_note(&db,note_id).unwrap().unwrap()["workspace_id"],source_id);
    assert_eq!(conversation_for_note(&db,companion_id).unwrap().unwrap()["workspace_id"],target_id);
    for id in [linked_id,companion_id,copy_id] {
        let row = note_row(&db,id).unwrap().unwrap();
        assert_eq!(row.value["embedding_status"],"pending");
        assert_eq!(row.workspace_id,target_id);
        if id != copy_id {
            assert!(db.query_row("SELECT EXISTS(SELECT 1 FROM sync_outbox WHERE new_revision_id=?1
                AND json_extract(payload_json,'$.noteHistory.workspaceId')=?2)",
                params![row.revision_id,source_id],|r| r.get::<_,bool>(0)).unwrap());
        }
    }
    drop(db);
    drop(store);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(path.with_extension("sqlite-wal"));
    let _ = fs::remove_file(path.with_extension("sqlite-shm"));
}

#[test]
fn workspace_search_decodes_query_and_stays_in_scope() {
    let path = std::env::temp_dir().join(format!("impeller-search-{}.sqlite", Uuid::new_v4()));
    let store = LocalStore::open(&path).unwrap();
    let first = store.request("/api/workspaces", "POST", Some(r#"{"name":"Research"}"#));
    let first_id = first.body["workspace"]["id"].as_str().unwrap();
    let second = store.request("/api/workspaces", "POST", Some(r#"{"name":"Private"}"#));
    let second_id = second.body["workspace"]["id"].as_str().unwrap();
    for workspace_id in [first_id, second_id] {
        let body = json!({
            "workspaceId": workspace_id,
            "path": "notes/result.md",
            "body": "A needle in the haystack"
        })
        .to_string();
        assert_eq!(store.request("/api/notes", "POST", Some(&body)).status, 200);
    }

    let scoped = store.request(
        &format!("/api/workspaces/{first_id}/search?q=needle+in"),
        "GET",
        None,
    );
    assert_eq!(scoped.status, 200);
    assert_eq!(scoped.body["results"].as_array().unwrap().len(), 1);
    assert_eq!(
        scoped.body["results"][0]["excerpt"],
        "A needle in the haystack"
    );

    let wildcard = store.request(
        &format!("/api/workspaces/{first_id}/search?q=%25"),
        "GET",
        None,
    );
    assert_eq!(wildcard.body["results"].as_array().unwrap().len(), 1);

    let empty = store.request(
        &format!("/api/workspaces/{first_id}/search?q=+%20"),
        "GET",
        None,
    );
    assert!(empty.body["results"].as_array().unwrap().is_empty());

    drop(store);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(path.with_extension("sqlite-wal"));
    let _ = fs::remove_file(path.with_extension("sqlite-shm"));
}

#[test]
fn tag_index_records_new_identity_once() {
    let store = LocalStore::open(Path::new(":memory:")).unwrap();
    let w = store.request("/api/workspaces", "POST", Some(r#"{"name":"Test"}"#));
    let workspace = w.body["workspace"]["id"].as_str().unwrap();
    let note = store.request("/api/notes", "POST", Some(&json!({
        "workspaceId":workspace, "path":"auto.md", "body":"#Auto"
    }).to_string()));
    let db = store.connection.lock().unwrap();
    let mut batch = json!({"notes":[{
        "id":note.body["note"]["id"], "version":1,
        "tags":[{"key":"auto","label":"Auto","occurrences":1}],
        "names":[{"key":"auto","label":"Auto"}]
    }], "tagPages":[]});
    update_tag_index(&db, workspace, Some(&batch.to_string())).unwrap();
    let id: String = db.query_row("SELECT id FROM tag_pages WHERE name='Auto'", [], |r| r.get(0)).unwrap();
    batch["tagPages"] = json!([{"id":id, "version":1, "tags":[]}]);
    update_tag_index(&db, workspace, Some(&batch.to_string())).unwrap();
    let counts: (i64, i64) = db.query_row(
        "SELECT count(*),sum(o.new_revision_id=p.revision_id) FROM sync_outbox o
             JOIN tag_pages p ON p.id=o.resource_id AND p.workspace_id=o.scope_id
             WHERE o.resource_type='tag' AND p.name='Auto'",
        [], |r| Ok((r.get(0)?, r.get(1)?)),
    ).unwrap();
    assert_eq!(counts, (1, 1));
}

#[test]
fn tag_revision_chain_and_delete_rollback() {
    let store = LocalStore::open(Path::new(":memory:")).unwrap();
    let w = store.request("/api/workspaces", "POST", Some(r#"{"name":"Test"}"#));
    let workspace = w.body["workspace"]["id"].as_str().unwrap();
    let db = store.connection.lock().unwrap();
    let created = create_workspace_tag(&db, workspace, Some(r#"{"name":"Private"}"#)).unwrap();
    let id = created["tag"]["id"].as_str().unwrap();
    update_workspace_tag(&db, workspace, id, Some(r#"{"version":1,"description":"private"}"#)).unwrap();
    update_tag_index(&db, workspace, Some(&json!({
        "notes": [], "tagPages": [{"id": id, "version": 2, "tags": []}]
    }).to_string())).unwrap();
    db.execute_batch("CREATE TEMP TRIGGER reject_tag BEFORE INSERT ON sync_outbox
            BEGIN SELECT RAISE(ABORT,'test failure'); END;").unwrap();
    let delete = || delete_tag(&db, workspace, id, Some(r#"{"version":2}"#));
    assert!(delete().is_err());
    assert_eq!(tags::load_tag_value(&db, workspace, id).unwrap().unwrap()["version"], 2);
    db.execute_batch("DROP TRIGGER reject_tag").unwrap();
    delete().unwrap();
    let mut stmt = db.prepare("SELECT base_revision_id,new_revision_id,payload_json
            FROM sync_outbox WHERE resource_type='tag' AND resource_id=?1 ORDER BY rowid").unwrap();
    let ops = stmt.query_map([id], |r| Ok((r.get::<_, Option<String>>(0)?,
        r.get::<_, String>(1)?, r.get::<_, String>(2)?))).unwrap()
        .collect::<Result<Vec<_>, _>>().unwrap();
    assert_eq!(ops.len(), 3);
    assert!(ops[0].0.is_none());
    assert_eq!(ops[1].0.as_ref(), Some(&ops[0].1));
    assert_eq!(ops[2].0.as_ref(), Some(&ops[1].1));
    assert!(ops.iter().all(|op| !op.2.contains("use_count")));
    assert_eq!(serde_json::from_str::<Value>(&ops[2].2).unwrap(),
        json!({"id":id,"status":"deleted","version":3}));
    let head: String = db.query_row("SELECT revision_id FROM tag_pages WHERE id=?1 AND status='deleted'",
        [id], |r| r.get(0)).unwrap();
    assert_eq!(head, ops[2].1);
}

#[test]
fn native_tag_import_preserves_uuid_and_rejects_other_workspace_collision() {
    let store = LocalStore::open(Path::new(":memory:")).unwrap();
    let source = store.request("/api/workspaces", "POST", Some(r#"{"name":"Source"}"#));
    let target = store.request("/api/workspaces", "POST", Some(r#"{"name":"Target"}"#));
    let source_id = source.body["workspace"]["id"].as_str().unwrap();
    let target_id = target.body["workspace"]["id"].as_str().unwrap();
    let id = "550e8400-e29b-41d4-a716-446655440000";
    let source_path = format!("/api/workspaces/{source_id}/tags");
    let target_path = format!("/api/workspaces/{target_id}/tags");
    let created = store.request(
        &source_path,
        "POST",
        Some(&json!({ "name": "team", "key": "team", "importId": id }).to_string()),
    );
    assert_eq!(created.status, 200);
    assert_eq!(created.body["tag"]["id"], id);
    let conflict = store.request(
        &target_path,
        "POST",
        Some(&json!({ "name": "different", "key": "different", "importId": id }).to_string()),
    );
    assert_eq!(conflict.status, 409);
    assert_eq!(store.request(&target_path, "GET", None).body["tags"], json!([]));
    let unchanged = store.request(&source_path, "GET", None);
    assert_eq!(unchanged.body["tags"][0]["id"], id);
    assert_eq!(unchanged.body["tags"][0]["name"], "team");
}

#[test]
fn native_tag_index_tracks_versions_and_keeps_tag_pages() {
    let path = std::env::temp_dir().join(format!("impeller-tags-{}.sqlite", Uuid::new_v4()));
    let store = LocalStore::open(&path).unwrap();
    let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Research"}"#));
    let workspace_id = workspace.body["workspace"]["id"].as_str().unwrap();
    let note = store.request(
        "/api/notes",
        "POST",
        Some(
            &json!({
                "workspaceId": workspace_id, "path": "notes/rust.md", "body": "#Rust #Rust"
            })
            .to_string(),
        ),
    );
    let note_id = note.body["note"]["id"].as_str().unwrap();
    let user_tag = store.request(
        &format!("/api/workspaces/{workspace_id}/tags"),
        "POST",
        Some(r#"{"name":"Rust"}"#),
    );
    assert_eq!(user_tag.status, 200);

    let index = store.request(
        &format!("/api/workspaces/{workspace_id}/tag-index"),
        "POST",
        Some(
            &json!({ "notes": [{ "id": note_id, "version": 1, "tags": [
            { "key": "rust", "label": "Rust", "occurrences": 2 }
        ], "names": [{ "key": "rust", "label": "rust" }] }], "tagPages": [
            { "id": user_tag.body["tag"]["id"], "version": 1, "tags": [] }
        ] })
            .to_string(),
        ),
    );
    assert_eq!(index.status, 200);
    assert_eq!(index.body["status"], "ready");
    assert_eq!(index.body["indexed"], 2);

    let tags = store.request(&format!("/api/workspaces/{workspace_id}/tags"), "GET", None);
    assert_eq!(tags.status, 200);
    assert_eq!(tags.body["tags"][0]["name"], "Rust");
    assert_eq!(tags.body["tags"][0]["use_count"], 1);
    let tag_id = tags.body["tags"][0]["id"].as_str().unwrap();
    let references = store.request(
        &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/notes?limit=10"),
        "GET",
        None,
    );
    assert_eq!(references.body["notes"].as_array().unwrap().len(), 1);
    assert_eq!(references.body["notes"][0]["occurrences"], 2);

    let preview = store.request(
        &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/rename-preview"),
        "POST",
        Some(r#"{"name":"Systems"}"#),
    );
    assert_eq!(preview.status, 200);
    assert_eq!(preview.body["useCount"], 1);
    let rename = store.request(
        &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/rename"),
        "POST",
        Some(
            &json!({ "version": 1, "name": "Systems", "expectedReferences": [
            { "id": note_id, "version": 1 }
        ] })
            .to_string(),
        ),
    );
    assert_eq!(rename.status, 200);
    assert_eq!(rename.body["tag"]["name"], "Systems");
    assert_eq!(rename.body["tag"]["aliases"][0], "Rust");

    let alias = store.request(
        &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/aliases"),
        "POST",
        Some(r#"{"version":2,"name":"OtherName","key":"othername"}"#),
    );
    assert_eq!(alias.status, 200);
    for label in ["Systems", "Rust", "#OTHERNAME"] {
        let hits = super::retrieval::retrieve(
            &store.connection.lock().unwrap(), workspace_id, "search_notes_by_tag",
            &json!({"tag":label}), 0,
        ).unwrap();
        assert_eq!(hits["sources"][0]["noteId"], note_id);
    }
    let alias_preview = store.request(
        &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/alias-remove-preview"),
        "POST",
        Some(r#"{"name":"OtherName","key":"othername"}"#),
    );
    let current_index = store.request(
        &format!("/api/workspaces/{workspace_id}/tag-index-status"),
        "GET",
        None,
    );
    let page_states = {
        let connection = store.connection.lock().unwrap();
        let mut statement = connection.prepare("SELECT p.name, p.version, i.indexed_version FROM tag_pages p LEFT JOIN tag_page_tag_index i
                ON i.workspace_id = p.workspace_id AND i.source_tag_id = p.id WHERE p.workspace_id = ?1 AND p.status = 'active'").unwrap();
        statement
            .query_map([workspace_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                ))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(
        current_index.body["status"], "ready",
        "{:#?} {page_states:?}",
        current_index.body
    );
    assert_eq!(alias_preview.status, 200, "{:#?}", alias_preview.body);
    assert!(
        alias_preview.body["references"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let alias_remove = store.request(
        &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/alias-remove"),
        "POST",
        Some(r#"{"version":3,"name":"OtherName","key":"othername"}"#),
    );
    assert_eq!(alias_remove.status, 200);

    let target = store.request(
        &format!("/api/workspaces/{workspace_id}/tags"),
        "POST",
        Some(r#"{"name":"Other"}"#),
    );
    let target_id = target.body["tag"]["id"].as_str().unwrap();
    let merge_preview = store.request(
        &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/merge-preview"),
        "POST",
        Some(&json!({ "targetId": target_id }).to_string()),
    );
    assert_eq!(merge_preview.status, 200);
    let merge = store.request(
        &format!("/api/workspaces/{workspace_id}/tags/{tag_id}/merge"),
        "POST",
        Some(
            &json!({ "targetId": target_id, "sourceVersion": 4, "targetVersion": 1,
            "sourceReferences": [{ "id": note_id, "version": 1 }], "targetReferences": [],
            "sourceTagPageReferences": [], "targetTagPageReferences": [] })
            .to_string(),
        ),
    );
    assert_eq!(merge.status, 200);
    assert_eq!(merge.body["target"]["use_count"], 1);

    let delete_target = store.request(
        &format!("/api/workspaces/{workspace_id}/tags/{target_id}/delete-preview"),
        "POST",
        None,
    );
    assert_eq!(delete_target.status, 200);
    assert_eq!(delete_target.body["deletable"], false);

    let resolution = store.request(
        &format!("/api/workspaces/{workspace_id}/tag-targets/resolve?key=rust"),
        "GET",
        None,
    );
    assert_eq!(resolution.body["resolution"], "note");
    assert_eq!(resolution.body["note"]["id"], note_id);
    let targets = store.request(
        &format!("/api/workspaces/{workspace_id}/tag-targets"),
        "GET",
        None,
    );
    assert_eq!(targets.body["status"], "ready");
    assert_eq!(targets.body["targets"][0]["kind"], "note");
    let sources = store.request(
        &format!("/api/workspaces/{workspace_id}/tag-targets/note/{note_id}/notes"),
        "GET",
        None,
    );
    assert_eq!(sources.body["notes"].as_array().unwrap().len(), 1);
    assert_eq!(sources.body["notes"][0]["occurrences"], 2);

    let rewrite = store.request(
        &format!("/api/workspaces/{workspace_id}/tag-rewrite"),
        "POST",
        Some(
            &json!({ "tagId": target_id, "version": merge.body["target"]["version"],
            "snapshot": [{ "id": note_id, "version": 1 }], "changes": [{
                "id": note_id, "version": 1, "before": "#Rust #Rust", "after": "#Other #Other"
            }] })
            .to_string(),
        ),
    );
    assert_eq!(rewrite.status, 200);
    assert_eq!(rewrite.body["rewritten"], 1);
    let chained: bool = store.connection.lock().unwrap().query_row(
        "SELECT EXISTS(SELECT 1 FROM sync_outbox o JOIN notes n ON n.revision_id=o.new_revision_id
             JOIN sync_outbox p ON p.new_revision_id=o.base_revision_id AND p.resource_id=n.id
             WHERE n.id=?1 AND o.group_id IS NOT NULL)", [note_id], |r| r.get(0),
    ).unwrap();
    assert!(chained);
    let stale = store.request(&format!("/api/workspaces/{workspace_id}/tags"), "GET", None);
    assert_eq!(stale.body["index"]["status"], "pending");
    assert_eq!(stale.body["tags"][0]["use_count"], Value::Null);

    drop(store);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(path.with_extension("sqlite-wal"));
    let _ = fs::remove_file(path.with_extension("sqlite-shm"));
}

#[test]
fn upgrades_existing_v2_tag_database_to_note_name_index() {
    let path = std::env::temp_dir().join(format!("impeller-tags-v2-{}.sqlite", Uuid::new_v4()));
    {
        let connection = Connection::open(&path).unwrap();
        connection.execute_batch(
            "CREATE TABLE workspaces(id TEXT PRIMARY KEY);
                 CREATE TABLE conversations(id TEXT PRIMARY KEY);
                 CREATE TABLE notes(id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id));
                 CREATE TABLE tag_pages(id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id), name TEXT NOT NULL,
                   description_md TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'active', merged_into TEXT);
                 CREATE TABLE tag_names(workspace_id TEXT NOT NULL, key TEXT NOT NULL, tag_id TEXT NOT NULL,
                   label TEXT NOT NULL, is_primary INTEGER NOT NULL, PRIMARY KEY(workspace_id,key));
                 CREATE TABLE note_tag_index(workspace_id TEXT NOT NULL, note_id TEXT NOT NULL, indexed_version INTEGER NOT NULL,
                   PRIMARY KEY(workspace_id,note_id));
                 CREATE TABLE note_tag_tokens(workspace_id TEXT NOT NULL, note_id TEXT NOT NULL, key TEXT NOT NULL,
                   label TEXT NOT NULL, occurrences INTEGER NOT NULL, PRIMARY KEY(workspace_id,note_id,key));
                 CREATE TABLE sync_outbox(op_id TEXT PRIMARY KEY, resource_type TEXT, resource_id TEXT,
                     scope_id TEXT, base_revision_id TEXT, new_revision_id TEXT, payload_json TEXT);
                 INSERT INTO workspaces VALUES('w');
                 INSERT INTO tag_pages(id,workspace_id,name) VALUES('auto','w','Auto'),('t','w','Old');
                 INSERT INTO sync_outbox VALUES('a','tag','t','w',NULL,'r1','{}'),
                     ('b','tag','t','w',NULL,'r2','{}');
                 PRAGMA user_version = 2;",
        ).unwrap();
    }
    let store = LocalStore::open(&path).unwrap();
    let (version, table_exists): (i64, bool) = store.connection.lock().unwrap().query_row(
        "SELECT (SELECT user_version FROM pragma_user_version), EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'note_tag_names')",
        [], |row| Ok((row.get(0)?, row.get(1)?)),
    ).unwrap();
    assert_eq!(version, 12);
    assert!(table_exists);
    let valid: i64 = store.connection.lock().unwrap().query_row(
        "SELECT count(*) FROM tag_pages p JOIN sync_outbox o ON p.id=o.resource_id
             AND p.revision_id=o.new_revision_id WHERE (p.id='auto' AND o.base_revision_id IS NULL)
             OR (p.id='t' AND o.base_revision_id='r1' AND p.revision_id='r2')",
        [], |r| r.get(0),
    ).unwrap();
    assert_eq!(valid, 2);
    drop(store);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(path.with_extension("sqlite-wal"));
    let _ = fs::remove_file(path.with_extension("sqlite-shm"));
}

#[test]
fn tag_page_description_links_are_indexed_and_protect_target_deletion() {
    let path =
        std::env::temp_dir().join(format!("impeller-tag-links-{}.sqlite", Uuid::new_v4()));
    let store = LocalStore::open(&path).unwrap();
    let workspace = store.request("/api/workspaces", "POST", Some(r#"{"name":"Links"}"#));
    let workspace_id = workspace.body["workspace"]["id"].as_str().unwrap();
    let target = store.request(
        &format!("/api/workspaces/{workspace_id}/tags"),
        "POST",
        Some(r#"{"name":"Target"}"#),
    );
    let source = store.request(
        &format!("/api/workspaces/{workspace_id}/tags"),
        "POST",
        Some(r##"{"name":"Source","description":"#Target #target"}"##),
    );
    let target_id = target.body["tag"]["id"].as_str().unwrap();
    let source_id = source.body["tag"]["id"].as_str().unwrap();
    let indexed = store.request(&format!("/api/workspaces/{workspace_id}/tag-index"), "POST", Some(&json!({
        "notes": [], "tagPages": [
            { "id": target_id, "version": 1, "tags": [] },
            { "id": source_id, "version": 1, "tags": [{ "key": "target", "label": "Target", "occurrences": 2 }] }
        ]
    }).to_string()));
    assert_eq!(indexed.status, 200);
    assert_eq!(indexed.body["status"], "ready");
    let token_count: i64 = store
        .connection
        .lock()
        .unwrap()
        .query_row(
            "SELECT count(*) FROM tag_page_tag_tokens WHERE workspace_id = ?1",
            [workspace_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(token_count, 1, "{:#?}", indexed.body);

    let detail = store.request(
        &format!("/api/workspaces/{workspace_id}/tags/{source_id}"),
        "GET",
        None,
    );
    assert_eq!(
        detail.body["taggedTags"][0]["id"], target_id,
        "{:#?}",
        detail.body
    );
    assert_eq!(detail.body["taggedTags"][0]["occurrences"], 2);
    let preview = store.request(
        &format!("/api/workspaces/{workspace_id}/tags/{target_id}/delete-preview"),
        "POST",
        None,
    );
    assert_eq!(preview.status, 200, "{:#?}", preview.body);
    assert_eq!(preview.body["deletable"], false);
    assert_eq!(preview.body["tagPageReferences"][0]["id"], source_id);
    let merge_preview = store.request(
        &format!("/api/workspaces/{workspace_id}/tags/{source_id}/merge-preview"),
        "POST",
        Some(&json!({ "targetId": target_id }).to_string()),
    );
    assert_eq!(merge_preview.status, 200);
    assert_eq!(
        merge_preview.body["targetTagPageReferences"][0]["id"],
        source_id
    );

    drop(store);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(path.with_extension("sqlite-wal"));
    let _ = fs::remove_file(path.with_extension("sqlite-shm"));
}

#[test]
fn note_history_tracks_committed_changes_only() -> rusqlite::Result<()> {
    let mut db = Connection::open_in_memory()?;
    migration::migrate_to_v11(&db)?;
    db.execute_batch(include_str!("../sync_store.sql"))?;
    db.execute_batch(
        "INSERT INTO workspaces(id,name,revision_id) VALUES('w','test','r');
         INSERT INTO notes(id,workspace_id,path,title,body,version,revision_id)
         VALUES('n','w','a','A','first',1,'r1');",
    )?;
    migrate(&db)?;
    migrate(&db)?;
    db.execute_batch(
        "UPDATE notes SET body=body, embedding_status='ready' WHERE id='n';
         UPDATE notes SET body='second',version=2,revision_id='r2' WHERE id='n';",
    )?;
    let tx = db.transaction()?;
    tx.execute("UPDATE notes SET path='temporary' WHERE id='n'", [])?;
    tx.rollback()?;
    db.execute("DELETE FROM notes WHERE id='n'", [])?;
    let mut stmt = db.prepare(
        "SELECT action,body,revision_id FROM note_history WHERE note_id='n' ORDER BY id",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    assert_eq!(rows, vec![
        ("update".into(), "first".into(), "r1".into()),
        ("delete".into(), "second".into(), "r2".into()),
    ]);
    Ok(())
}

#[test]
fn note_history_list_is_scoped_and_paginated() {
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let get = |path| store.ui_request(path, "GET", None, false);
    let path = "/api/notes/n/history";
    assert_eq!(get(path).body["entries"], json!([]));
    store.connection.lock().unwrap().execute_batch(
        "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<32)
         INSERT INTO note_history(note_id,action,workspace_id,path,title,body,version,revision_id)
         SELECT CASE WHEN n=32 THEN 'other' ELSE 'n' END,'update','w','a.md','A','private',n,'r' FROM seq;",
    ).unwrap();
    let page = get(path).body;
    assert_eq!(page["entries"].as_array().unwrap().len(), 30);
    assert_eq!(page["entries"][0]["version"], 31);
    assert_eq!(page["hasMore"], true);
    assert!(!page.to_string().contains("private"));
    let last = get("/api/notes/n/history?before=2").body;
    assert_eq!(last["entries"].as_array().unwrap().len(), 1);
    assert_eq!(last["entries"][0]["version"], 1);
    assert_eq!(last["hasMore"], false);
    assert_eq!(get("/api/notes/n/history?before=bad").status, 400);
}

#[test]
fn agent_rename_rechecks_scope_target_version_anchor_and_wiki() {
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let create = |route, input: Value| store.request(route, "POST", Some(&input.to_string())).body;
    let ws = create("/api/workspaces", json!({"name":"Demo"}))["workspace"]["id"].clone();
    let chat = create(
        "/api/conversations",
        json!({"workspaceId":ws,"notesEnabled":false}),
    );
    let cid = chat["conversation"]["id"].as_str().unwrap();
    let add = |path: &str, body: &str| {
        create(
            "/api/notes",
            json!({"workspaceId":ws,"path":path,"body":body}),
        )["note"]["id"]
            .clone()
    };
    let id = add("Old.md", "private");
    add("Ref.md", "[[Else]]");
    let args = json!({"workspaceId":ws,"note":id,"newPath":"New.md"});
    let action =
        |a: &Value, plan: Option<&Value>| store.agent_note_action(cid, "test", true, true, a, plan);
    assert_eq!(
        store
            .agent_note_action(cid, "test", false, true, &args, None)
            .status,
        403
    );
    let mut other = args.clone();
    other["workspaceId"] = json!("other");
    assert_eq!(action(&other, None).status, 403);
    other = args.clone();
    other["newPath"] = json!("ref.md");
    assert_eq!(action(&other, None).status, 409);
    let preview = action(&args, None);
    assert_eq!(preview.status, 200, "{}", preview.body);
    let reply = action(&args, Some(&preview.body["plan"]));
    assert_eq!(reply.body["version"], 2, "{}", reply.body);
    assert!(!reply.body.to_string().contains("private"));
    assert_eq!(action(&args, Some(&preview.body["plan"])).status, 409);
    let next = json!({"workspaceId":ws,"note":id,"newPath":"Final.md"});
    let plan = action(&next, None).body;
    add("Incoming.md", "[[New]]");
    assert_ne!(action(&next, Some(&plan["plan"])).status, 200);
    add("folder/Ref.md", "other");
    assert_eq!(
        action(
            &json!({"workspaceId":ws,"note":"Ref","newPath":"Single.md"}),
            None
        )
        .status,
        409
    );
    let anchor = add("Anchor.md", "body");
    create(
        "/api/conversations",
        json!({"workspaceId":ws,"noteId":anchor}),
    );
    assert_eq!(
        action(
            &json!({"workspaceId":ws,"note":anchor,"newPath":"Other.md"}),
            None
        )
        .status,
        409
    );
    let db = store.connection.lock().unwrap();
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM note_history WHERE note_id=?",
            [id.as_str().unwrap()],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
    let saved = note_row(&db, id.as_str().unwrap()).unwrap().unwrap();
    assert_eq!(saved.value["embedding_status"], "pending");
    assert_eq!(saved.path, "New.md");
    assert!(
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_outbox WHERE new_revision_id=?)",
            [saved.revision_id],
            |r| r.get::<_, bool>(0)
        )
        .unwrap()
    );
}
