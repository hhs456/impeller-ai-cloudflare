use super::*;
use crate::local_db::{create_note, create_workspace};
use std::io::Write;

#[cfg(windows)]
mod process_restart;
mod dual;

fn fixture() -> Vec<u8> {
    let db = Connection::open_in_memory().unwrap();
    migration::migrate(&db).unwrap();
    let ws = create_workspace(&db, Some(r#"{"name":"example"}"#)).unwrap();
    let id = &ws["workspace"]["id"];
    create_note(
        &db,
        Some(&json!({"workspaceId":id,"path":"a.md","body":"hello"}).to_string()),
    )
    .unwrap();
    sync_bundle::prepare(&db, "local", None).unwrap().unwrap();
    let mut bytes = vec![];
    super::super::encode(&db, &mut bytes).unwrap();
    bytes
}

fn changed(bytes: &[u8], mut change: impl FnMut(&mut Value)) -> Vec<u8> {
    let mut output = vec![];
    for line in bytes.lines() {
        let mut record: Value = serde_json::from_str(&line.unwrap()).unwrap();
        if record.get("sha256").is_some() {
            break;
        }
        change(&mut record);
        serde_json::to_writer(&mut output, &record).unwrap();
        output.push(b'\n');
    }
    let digest = format!("{:x}", Sha256::digest(&output));
    writeln!(output, "{}", json!({"sha256":digest})).unwrap();
    output
}

#[test]
fn pinned_batch_and_preview_round_trip() {
    let bytes = fixture();
    let staged = inspect(&bytes[..]).unwrap();
    assert_eq!(staged.preview.notes, 1);
    assert_eq!(staged.preview.pending, 1);
    assert_eq!(staged.preview.bytes, bytes.len() as u64);
    assert_eq!(
        staged
            .db
            .query_row("SELECT body FROM notes", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "hello"
    );
    assert!(
        !serde_json::to_string(&staged.preview)
            .unwrap()
            .contains("hello")
    );
}

#[test]
fn rejects_damage_limits_and_resigned_invalid_records() {
    let bytes = fixture();
    assert!(read(&bytes[..], bytes.len() as u64 - 1, MAX_LINE).is_err());
    assert!(read(&bytes[..], MAX_BYTES, 16).is_err());
    assert!(inspect(&bytes[..bytes.len() - 1]).is_err());
    let mut trailing = bytes.clone();
    trailing.push(b'x');
    assert!(inspect(&trailing[..]).is_err());
    let mut corrupt = bytes.clone();
    let pos = corrupt.windows(5).position(|w| w == b"hello").unwrap();
    corrupt[pos] = b'j';
    assert!(inspect(&corrupt[..]).is_err());
    for (table, key, value) in [
        ("", "schema", json!(13)),
        ("", "version", json!(2)),
        ("", "format", json!("other")),
        ("notes", "workspace_id", json!("missing")),
        ("notes", "revision_id", json!("bad")),
        ("notes", "path", json!("../a.md")),
        ("notes", "extra", json!("unexpected")),
        ("sync_outbox", "base_revision_id", json!("cycle")),
        ("sync_pending", "dataset_id", json!("wrong")),
        ("sync_pending", "op_ids", json!(["wrong"])),
        ("sync_pending", "parent_cursor", json!("wrong")),
    ] {
        let bad = changed(&bytes, |r| {
            if table.is_empty() && r.get("format").is_some() {
                r[key] = value.clone()
            } else if r["table"] == table {
                r["data"][key] = value.clone()
            }
        });
        assert!(inspect(&bad[..]).is_err(), "{table}.{key}");
    }
}

#[test]
fn upgrades_logical_v11_in_isolation() {
    let db = Connection::open_in_memory().unwrap();
    migration::migrate(&db).unwrap();
    let ws = create_workspace(&db, Some(r#"{"name":"legacy"}"#)).unwrap();
    let scope = ws["workspace"]["id"].as_str().unwrap();
    create_note(&db, Some(&json!({"workspaceId":scope,"path":"legacy.md","body":"[[future]]"}).to_string())).unwrap();
    let mut bytes = vec![];
    super::super::encode(&db, &mut bytes).unwrap();
    let older = changed(&bytes, |r| {
        if r.get("schema").is_some() {
            r["schema"] = json!(11)
        }
    });
    let staged = inspect(&older[..]).unwrap();
    assert_eq!(staged.preview.header.schema, 11);
    assert_eq!(
        staged
            .db
            .pragma_query_value(None, "user_version", |r| r.get::<_, i32>(0))
            .unwrap(),
        12
    );
    assert_eq!(crate::local_db::indexes::maintain(&staged.db, scope, false).unwrap()["wiki"], 1);
    staged.db.execute("DELETE FROM workspaces", []).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM workspaces", [], |r| r
            .get::<_, i32>(0))
            .unwrap(),
        1
    );
}
#[test]
fn full_history_preserves_pinned_bytes_and_rejects_broken_branches() {
    let (db, _) = sync_bundle::tests::history_fixture();
    let expected = sync_bundle::prepare(&db, "local", None).unwrap().unwrap();
    let mut bytes = vec![];
    super::super::encode(&db, &mut bytes).unwrap();
    let staged = inspect(&bytes[..]).unwrap();
    let retry = sync_bundle::prepare(&staged.db, "local", None)
        .unwrap()
        .unwrap();
    assert_eq!(
        expected.parts().collect::<Vec<_>>(),
        retry.parts().collect::<Vec<_>>()
    );
    for (table, key, value) in [
        ("messages", "selected_reply_id", json!("missing")),
        ("messages", "is_control", json!(1)),
        (
            "conversations",
            "source_workspace_ids",
            json!("[\"nonexistent\"]"),
        ),
        ("tag_names", "workspace_id", json!("other")),
    ] {
        let bad = changed(&bytes, |r| {
            if r["table"] == table {
                r["data"][key] = value.clone()
            }
        });
        assert!(inspect(&bad[..]).is_err(), "{table}.{key}");
    }
}
#[test]
fn unpinned_chain_and_legacy_manifest_are_checked_separately() {
    let db = Connection::open_in_memory().unwrap();
    migration::migrate(&db).unwrap();
    db.execute_batch(r#"
        INSERT INTO workspaces(id,name,revision_id) VALUES('w','one','w1'),('other','two','w2');
        INSERT INTO notes(id,workspace_id,path,title,body,version,revision_id)
            VALUES('n','w','a.md','a','new',2,'r2');
        INSERT INTO conversations(id,workspace_id,note_id,model,revision_id) VALUES('c','w','n','test/model','c1');
        INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,new_revision_id,payload_json)
            VALUES('op1','note','n','w',NULL,'r1','{"id":"n","workspace_id":"w","path":"a.md","title":"a","body":"old","version":1}'),
                  ('op2','note','n','w','r1','r2','{"id":"n","workspace_id":"w","path":"a.md","title":"a","body":"new","version":2}');
    "#).unwrap();
    let mut bytes = vec![];
    super::super::encode(&db, &mut bytes).unwrap();
    assert_eq!(inspect(&bytes[..]).unwrap().preview.operations, 2);
    for (table, key, value) in [
        ("sync_outbox", "base_revision_id", "unrelated"),
        ("conversations", "workspace_id", "other"),
        ("notes", "body", "diverged"),
    ] {
        let bad = changed(&bytes, |r| {
            if r["table"] == table && r["data"]["op_id"] != "op1" {
                r["data"][key] = json!(value)
            }
        });
        assert!(inspect(&bad[..]).is_err(), "{table}.{key}");
    }
    sync_bundle::prepare(&db, "old", Some("previous"))
        .unwrap()
        .unwrap();
    db.execute_batch("DELETE FROM sync_pending").unwrap();
    let mut archive = vec![];
    super::super::encode(&db, &mut archive).unwrap();
    let staged = inspect(&archive[..]).unwrap();
    assert_eq!(staged.preview.legacy_pending, 1);
    assert_eq!(staged.preview.pending, 0);
}

#[test]
fn writer_and_reader_share_inclusive_limits() {
    let db = Connection::open_in_memory().unwrap();
    migration::migrate(&db).unwrap();
    let mut bytes = vec![];
    super::super::encode(&db, &mut bytes).unwrap();
    let size = bytes.len() as u64;
    let longest = bytes
        .split_inclusive(|b| *b == b'\n')
        .map(|s| s.len())
        .max()
        .unwrap() as u64;
    read(&bytes[..], size, longest).unwrap();
    for (limit, line, ok) in [
        (size, longest, true),
        (size - 1, longest, false),
        (size, longest - 1, false),
    ] {
        let mut out = vec![];
        assert_eq!(
            super::super::encode_limited(&db, &mut out, limit, line).is_ok(),
            ok
        );
        assert_eq!(read(&out[..], limit, line).is_ok(), ok);
    }
}

mod restore_tests {
    use super::*;
    use crate::local_db::LocalStore;
    use std::fs;

    fn identity(db: &Connection) -> String {
        db.query_row(
            "SELECT value FROM local_meta WHERE key='device_id'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn isolated(test: impl FnOnce(&std::path::Path)) {
        let dir = std::env::temp_dir().join(format!("impeller-b56-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("impeller.sqlite");
        test(&path);
        let recovery = dir.join("recovery");
        for entry in fs::read_dir(&recovery).unwrap() {
            fs::remove_file(entry.unwrap().path()).unwrap();
        }
        fs::remove_dir(recovery).unwrap();
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn new_identity_offline_after_restart_and_pinned_bytes_survive_export() {
        isolated(|path| {
            let bytes = fixture();
            let staged = inspect(&bytes[..]).unwrap();
            let source = identity(&staged.db);
            let expected = sync_bundle::prepare(&staged.db, "local", None)
                .unwrap()
                .unwrap();
            let store = LocalStore::open_after_lock(path).unwrap();
            let previous = identity(&store.connection.lock().unwrap());
            assert!(store.require_remote_access().is_ok());
            staged.install(&store).unwrap();
            let device = identity(&store.connection.lock().unwrap());
            assert_ne!(device, previous);
            assert_ne!(device, source);
            assert_eq!(store.require_remote_access(), Err("restore_offline"));
            drop(store);
            let store = LocalStore::open_after_lock(path).unwrap();
            assert_eq!(identity(&store.connection.lock().unwrap()), device);
            assert!(store.restore_offline().unwrap());
            let bootstrap = store.request("/api/bootstrap", "GET", None);
            assert_eq!(bootstrap.status, 200);
            let scope = bootstrap.body["workspaces"][0]["id"].as_str().unwrap();
            let state = store.request(&format!("/api/workspaces/{scope}/indexes"), "GET", None);
            assert_eq!(state.body["wiki"], 1);
            assert_eq!(state.body["notes"], 1);
            assert_eq!(
                bootstrap.body["settings"]["credentials"]["openrouter"]["configured"],
                false
            );
            assert!(matches!(
                sync_bundle::prepare(&store.connection.lock().unwrap(), "local", None),
                Err(sync_bundle::Error::Unsupported)
            ));
            assert_eq!(
                store
                    .request("/api/workspaces", "POST", Some(r#"{"name":"offline"}"#))
                    .status,
                200
            );
            let mut exported = vec![];
            crate::local_db::write_archive(path, &mut exported).unwrap();
            let checked = inspect(&exported[..]).unwrap();
            assert_eq!(checked.preview.workspaces, 2);
            assert_eq!(checked.preview.pending, 1);
            let actual = sync_bundle::prepare(&checked.db, "local", None)
                .unwrap()
                .unwrap();
            assert_eq!(
                expected.parts().collect::<Vec<_>>(),
                actual.parts().collect::<Vec<_>>()
            );
        });
    }

    #[test]
    fn no_pending_reexports_new_device_but_legacy_manifest_stays_blocked() {
        for legacy in [false, true] {
            isolated(|path| {
                let db = Connection::open_in_memory().unwrap();
                migration::migrate(&db).unwrap();
                create_workspace(&db, Some(r#"{"name":"local"}"#)).unwrap();
                if legacy {
                    sync_bundle::prepare(&db, "legacy", None).unwrap().unwrap();
                    db.execute_batch("DELETE FROM sync_pending").unwrap();
                }
                let mut bytes = vec![];
                crate::local_db::backup::archive::encode(&db, &mut bytes).unwrap();
                let store = LocalStore::open_after_lock(path).unwrap();
                inspect(&bytes[..]).unwrap().install(&store).unwrap();
                let live = store.connection.lock().unwrap();
                assert_ne!(identity(&live), identity(&db));
                assert!(matches!(
                    sync_bundle::prepare(&live, "other", None),
                    Err(sync_bundle::Error::Unsupported)
                ));
                bytes.clear();
                crate::local_db::backup::archive::encode(&live, &mut bytes).unwrap();
                let staged = inspect(&bytes[..]).unwrap();
                assert_eq!(staged.preview.legacy_pending, u64::from(legacy));
                assert_eq!(
                    identity(&staged.db),
                    if legacy {
                        identity(&db)
                    } else {
                        identity(&live)
                    }
                );
            });
        }
    }
}

#[test]
fn reverse_history_backup_roundtrip(){
    let db=Connection::open_in_memory().unwrap();
    migration::migrate(&db).unwrap();
    let ws=create_workspace(&db,Some(r#"{"name":"test"}"#)).unwrap();
    let scope=ws["workspace"]["id"].as_str().unwrap();
    crate::local_db::folders::create(&db,scope,json!({"path":"備份/空白"})).unwrap();
    let text="字📝".repeat(200);
    let row=create_note(&db,Some(&json!({"workspaceId":ws["workspace"]["id"],"path":"keep.md","body":text}).to_string())).unwrap();
    let id=row["note"]["id"].as_str().unwrap();
    for i in 1..=3{
        crate::local_db::update_note(&db,id,Some(&json!({"version":i,"body":format!("{text}{i}")}).to_string())).unwrap();
    }
    let p=crate::local_db::history::action(&db,id,json!({"action":"preview","id":"1"})).unwrap();
    crate::local_db::history::action(&db,id,json!({"action":"pin","id":"1","pinned":true,"token":p["token"]})).unwrap();
    let batch=sync_bundle::prepare(&db,"local",None).unwrap().unwrap();
    let bytes=batch.parts().flat_map(|(_,p)|p).copied().collect::<Vec<_>>();
    let wire:Value=serde_json::from_slice(&bytes).unwrap();
    assert_eq!(wire["formatVersion"],2);
    assert!(wire["operations"].as_array().unwrap().iter().any(|op|op["noteHistory"]["reverse"].is_array()));
    let mut backup=vec![];
    super::super::encode(&db,&mut backup).unwrap();
    let restored=inspect(&backup[..]).unwrap().db;
    assert!(crate::local_db::folders::list(&restored,scope).unwrap().contains("備份/空白"));
    assert_eq!(crate::local_db::history::read(&restored,id,1).unwrap(),text);
    assert!(restored.query_row("SELECT pinned FROM history_meta WHERE entry=1",[],|r|r.get::<_,bool>(0)).unwrap());
    let retry=sync_bundle::prepare(&restored,"local",None).unwrap().unwrap();
    assert_eq!(batch.parts().collect::<Vec<_>>(),retry.parts().collect::<Vec<_>>());
    let broken=changed(&backup,|r|if r["table"]=="history_meta" {r["data"]["checksum"]=json!("invalid")});
    assert!(inspect(&broken[..]).is_err());
}
