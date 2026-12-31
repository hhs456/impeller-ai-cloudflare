//! One manual transfer at a time. Never hold SQLite across provider calls.
use super::*;
use crate::local_db::{LocalStore, sync_store::Scope};
use std::sync::Mutex;

pub(super) static TRANSFER: Mutex<()> = Mutex::new(());

#[derive(Debug, PartialEq)]
pub(crate) enum Outcome {
    Empty,
    Uploaded(usize),
    DownloadRequired,
    Unconfirmed,
}

// Check a backup before writing files or vectors. Only a confirmed pending
// receipt can explain an advanced head without an explicit download.
pub(crate) fn backup_ready(
    store:&LocalStore, endpoint:&str, dataset:&str, remote:&impl Provider,
) -> Result<bool,Error>{
    let (cursor,pending)={
        let db=store.connection.lock().map_err(|_|Error::Busy)?;
        let scope=Scope::open(&db,dataset,endpoint)?;
        (scope.progress(&db)?.cursor,scope.pending(&db)?)
    };
    if remote.head(dataset).map_err(|_|Error::Transport)?==cursor {
        return Ok(true);
    }
    if cursor.is_none() && let Some(id)=bootstrap::staged_id(store,dataset,endpoint)? {
        return Ok(matches!(remote.receipt(dataset,&id).map_err(|_|Error::Transport)?,Receipt::Committed{..}))
    }
    let Some(batch)=pending else{return Ok(false)};
    Ok(matches!(remote.receipt(dataset,&batch.id).map_err(|_|Error::Transport)?,Receipt::Committed{..}))
}

pub(crate) fn upload(
    store: &LocalStore,
    endpoint: &str,
    remote: &impl Provider,
) -> Result<Outcome, Error> {
    upload_mode(store,endpoint,remote,false)
}

// A committed batch whose acknowledgement was lost must be verified by
// upload_mode before fetching its contents as another device's changes.
pub(crate) fn reconcile_before_upload(
    store: &LocalStore, endpoint: &str, remote: &impl Provider, dataset: &str,
    decision: Option<(&str, &[super::conflicts::Choice])>,
) -> Result<usize, Error> {
    if store.sync_identity().map_err(|_| Error::Busy)? != dataset {
        return Err(Error::PendingMismatch);
    }
    let pending = {
        let db = store.connection.lock().map_err(|_| Error::Busy)?;
        if bootstrap::pending(&db,dataset,endpoint)? {
            drop(db);
            return if backup_ready(store,endpoint,dataset,remote)? {Ok(0)} else {Err(Error::Conflict)}
        }
        Scope::open(&db, dataset, endpoint)?.pending(&db)?
    };
    if let Some(batch) = pending {
        if matches!(remote.receipt(dataset, &batch.id).map_err(|_| Error::Transport)?,
            Receipt::Committed { .. }) {
            return if decision.is_some() { Err(Error::Conflict) } else { Ok(0) };
        }
    }
    {
        let db=store.connection.lock().map_err(|_|Error::Busy)?;
        if delivery::backup(&db,dataset,endpoint)? {
            // Backup uploads may inspect head/receipt in upload_mode, never pull.
            return if decision.is_some(){ Err(Error::Conflict) } else { Ok(0) };
        }
    }
    super::download::download(store, endpoint, remote, dataset, decision)
}

pub(crate) fn upload_mode(store:&LocalStore,endpoint:&str,remote:&impl Provider,legacy:bool)->Result<Outcome,Error>{
    upload_batch(store,endpoint,remote,legacy,None)
}

// Bound one user-triggered run to the operations present after reconciliation.
// Each batch still pins, verifies and commits independently. No lock across calls.
pub(crate) struct UploadQueue {
    dataset:String,
    endpoint:String,
    remaining:HashSet<String>,
}
impl UploadQueue {
    pub(crate) fn capture(store:&LocalStore,dataset:&str,endpoint:&str)->Result<Self,Error>{
        let db=store.connection.lock().map_err(|_|Error::Busy)?;
        let remaining=db.prepare(manager::PENDING_OPS)?
            .query_map(params![dataset,endpoint],|r|r.get::<_,String>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        Ok(Self{dataset:dataset.into(),endpoint:endpoint.into(),remaining})
    }
    pub(crate) fn len(&self)->usize{self.remaining.len()}
    pub(crate) fn next(&mut self,store:&LocalStore,remote:&impl Provider,legacy:bool)->Result<Outcome,Error>{
        if store.sync_identity().map_err(|_|Error::Busy)?!=self.dataset{return Err(Error::PendingMismatch)}
        let before=self.len();
        let result=upload_batch(store,&self.endpoint,remote,legacy,Some(&mut self.remaining))?;
        match result {
            Outcome::Uploaded(n) if n==0 || before.checked_sub(n)!=Some(self.len())=>Err(Error::PendingMismatch),
            Outcome::Empty if before>0 && !legacy=>Err(Error::Conflict),
            other=>Ok(other)
        }
    }
}
fn upload_batch(store:&LocalStore,endpoint:&str,remote:&impl Provider,legacy:bool,remaining:Option<&mut HashSet<String>>)->Result<Outcome,Error>{
    let _transfer = TRANSFER.try_lock().map_err(|_| Error::Busy)?;
    let _live = crate::restore_gate::GATE
        .operation()
        .map_err(|_| Error::Busy)?;
    let lock = || store.connection.lock().map_err(|_| Error::Busy);
    let (dataset, scope, parent, pinned) = {
        let db = lock()?;
        if super::super::restore_offline(&db)? {
            return Err(Error::Unsupported);
        }
        let dataset: String = db.query_row(
            "SELECT value FROM local_meta WHERE key='dataset_id'",
            [],
            |r| r.get(0),
        )?;
        let scope = Scope::open(&db, &dataset, endpoint)?;
        let parent = scope.progress(&db)?.cursor;
        let pinned = scope.pending(&db)?;
        (dataset, scope, parent, pinned)
    };
    if pinned.is_none() && remote.head(&dataset).map_err(|_| Error::Transport)? != parent {
        return Ok(Outcome::DownloadRequired);
    }
    let upload = {
        let db = lock()?;
        if scope.progress(&db)?.cursor != parent {
            return Err(Error::PendingMismatch);
        }
        let Some(batch) = prepare_mode(&db, endpoint, parent.as_deref(),legacy,remaining.as_deref())? else {
            return Ok(Outcome::Empty);
        };
        batch
    };
    let id = &upload.manifest.id;
    let receipt = || remote.receipt(&dataset, id).map_err(|_| Error::Transport);
    let prior = if pinned.is_some() {
        receipt()?
    } else {
        Receipt::Unconfirmed
    };
    let cursor = match prior {
        Receipt::Committed { cursor } => cursor,
        Receipt::Unconfirmed => match remote.commit(&dataset, parent.as_deref(), id, &upload.bytes)
        {
            Ok(Commit::Accepted { cursor }) => cursor,
            result => match receipt()? {
                Receipt::Committed { cursor } => cursor,
                Receipt::Unconfirmed if matches!(result, Ok(Commit::StaleHead)) => {
                    return Ok(Outcome::DownloadRequired);
                }
                Receipt::Unconfirmed => return Ok(Outcome::Unconfirmed),
            },
        },
    };
    if cursor.trim().is_empty() || Some(&cursor) == parent.as_ref() {
        return Err(Error::Invalid);
    }
    if remote
        .fetch(&dataset, &cursor)
        .map_err(|_| Error::Transport)?
        != upload.bytes
    {
        return Err(Error::PendingMismatch);
    }
    remote.before_apply().map_err(|_| Error::Transport)?;
    let mut db = lock()?;
    let tx = db.transaction()?;
    let mut progress = scope.progress(&tx)?;
    let batch = scope.pending(&tx)?.ok_or(Error::PendingMismatch)?;
    let manifest: String = tx.query_row(
        "SELECT value FROM local_meta WHERE key=?1",
        [scope.manifest_key()],
        |r| r.get(0),
    )?;
    let fixed: Pending = serde_json::from_str(&manifest).map_err(|_| Error::PendingMismatch)?;
    let original: Value = super::decode_history(&upload.bytes)?;
    let ops = original["operations"].as_array().ok_or(Error::Invalid)?;
    if progress.cursor != parent
        || batch.id != *id
        || batch.parent != parent
        || fixed.id != *id
        || fixed.digest != format!("{:x}", Sha256::digest(&upload.bytes))
        || batch.ops.len() != ops.len()
        || fixed.count != ops.len()
    {
        return Err(Error::PendingMismatch);
    }
    let multi=delivery::enrolled(&tx,&dataset)?;
    let backup=delivery::backup(&tx,&dataset,endpoint)?;
    bootstrap::record_deletions(&tx,ops)?;
    for (key, op) in batch.ops.iter().zip(ops) {
        let replayed = multi && tx.prepare("SELECT 1 FROM sync_replay WHERE dataset=?1 AND op_id=?2")?
            .exists(params![dataset,key])?;
        if multi { delivery::record(&tx,&dataset,id,op)?; }
        if op["opId"] != *key
            || (!backup && tx.execute(
                "DELETE FROM sync_outbox WHERE op_id=?1 AND new_revision_id=?2",
                params![key, op["newRevisionId"].as_str().ok_or(Error::Invalid)?],
            )? != 1 && !replayed)
        {
            return Err(Error::PendingMismatch);
        }
        scope.remember(&tx, key, &Sha256::digest(op.to_string()).into())?;
    }
    tx.execute(
        "DELETE FROM local_meta WHERE key=?1",
        [scope.manifest_key()],
    )?;
    tx.execute(
        "DELETE FROM sync_pending WHERE dataset_id=?1 AND endpoint_id=?2",
        params![dataset, endpoint],
    )?;
    progress.cursor = Some(cursor);
    progress.uploaded_at = Some(tx.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        [],
        |r| r.get(0),
    )?);
    scope.save(&tx, &progress)?;
    tx.commit()?;
    if let Some(ids)=remaining {
        for id in &batch.ops {ids.remove(id);}
    }
    Ok(Outcome::Uploaded(ops.len()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_db::{
        create_workspace,
        sync_provider::fake::{Fault, Remote},
    };
    fn deleted_note_history_sync() {
        let source = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let target = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let (dataset, id) = {
            let db = source.connection.lock().unwrap();
            create_workspace(&db, Some(r#"{"name":"test"}"#)).unwrap();
            let dataset: String = db.query_row("SELECT value FROM local_meta WHERE key='dataset_id'", [], |r| r.get(0)).unwrap();
            let scope: String = db.query_row("SELECT id FROM workspaces LIMIT 1", [], |r| r.get(0)).unwrap();
            let row = crate::local_db::create_note(&db,
                Some(&json!({"workspaceId":scope,"path":"deleted.md","body":"before"}).to_string()),
            ).unwrap();
            let id = row["note"]["id"].as_str().unwrap().to_owned();
            crate::local_db::notes::delete_note(&db, &id).unwrap();
            db.execute("UPDATE sync_outbox SET payload_json=json_set(payload_json,
                '$.noteHistory.recordedAt','2025-01-01T00:00:00.000Z')
                WHERE resource_id=?1 AND base_revision_id IS NOT NULL", [&id]).unwrap();
            (dataset, id)
        };
        let remote = Remote::new(&dataset);
        upload(&source, "test", &remote).unwrap();
        download::download(&target, "test", &remote, &dataset, None).unwrap();
        let db = target.connection.lock().unwrap();
        let count: i64 = db.query_row("SELECT count(*) FROM note_history WHERE note_id=?1
            AND action='delete' AND body='before' AND recorded_at='2025-01-01T00:00:00.000Z'",
            [&id], |r| r.get(0)).unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn note_sync_markers_follow_revisions() {
        let source = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let target = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let dataset = source.sync_identity().unwrap();
        let remote = Remote::new(&dataset);
        let scope = create_workspace(&source.connection.lock().unwrap(), Some(r#"{"name":"markers"}"#))
            .unwrap()["workspace"]["id"].as_str().unwrap().to_owned();
        let note = crate::local_db::create_note(&source.connection.lock().unwrap(),
            Some(&json!({"workspaceId":scope,"path":"marker.md","body":"test"}).to_string())).unwrap();
        let id = note["note"]["id"].as_str().unwrap();
        let config = crate::local_db::SyncSettings {
            acceleration: true,
            origin:"test".into(), dataset:dataset.clone(), vectors:false, last_sync:None,
        };
        let path = format!("/api/workspaces/{scope}/note-markers");
        let marker = |s:&LocalStore| s.ui_request(&path,"GET",None,false).body[id].clone();
        assert!(marker(&source).is_null());
        source.put_sync_settings(&config).unwrap();
        assert_eq!(marker(&source)["direction"], "upload");
        upload(&source, "test", &remote).unwrap();
        assert!(marker(&source).is_null());
        download::download(&target, "test", &remote, &dataset, None).unwrap();
        target.put_sync_settings(&config).unwrap();
        let m = marker(&target);
        assert_eq!(m["direction"], "download");
        let read = |revision: &str| target.ui_request("/api/note-markers","POST",
            Some(&json!({"id":id,"version":m["version"],"revision":revision}).to_string()),false).body;
        assert_eq!(read("stale")["read"], false);
        assert_eq!(marker(&target), m);
        assert_eq!(read(m["revision"].as_str().unwrap())["read"], true);
        assert!(marker(&target).is_null());
        download::download(&target, "test", &remote, &dataset, None).unwrap();
        assert!(marker(&target).is_null());
    }

    #[test]
    fn lost_reply_and_later_edit() {
        let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let dataset: String = {
            let db = store.connection.lock().unwrap();
            create_workspace(&db, Some(r#"{"name":"first"}"#)).unwrap();
            db.query_row(
                "SELECT value FROM local_meta WHERE key='dataset_id'",
                [],
                |r| r.get(0),
            )
            .unwrap()
        };
        let remote = Remote::new(&dataset);
        remote.fail_once(Fault::Commit);
        assert_eq!(
            upload(&store, "test", &remote).unwrap(),
            Outcome::Unconfirmed
        );
        create_workspace(
            &store.connection.lock().unwrap(),
            Some(r#"{"name":"second"}"#),
        )
        .unwrap();
        assert_eq!(reconcile_before_upload(&store, "test", &remote, &dataset, None).unwrap(), 0);
        remote.fail_once(Fault::LostReply);
        assert_eq!(
            upload(&store, "test", &remote).unwrap(),
            Outcome::Uploaded(1)
        );
        assert_eq!(
            upload(&store, "test", &remote).unwrap(),
            Outcome::Uploaded(1)
        );
        assert_eq!(upload(&store, "test", &remote).unwrap(), Outcome::Empty);
        let other = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        assert_eq!(
            download::download(&other, "test", &remote, &dataset, None).unwrap(),
            2
        );
        assert_eq!(upload(&other, "test", &remote).unwrap(), Outcome::Empty);
        assert_eq!(remote.head(&dataset).unwrap().as_deref(), Some("2"));

        let (db, _) = super::super::tests::history_fixture();
        let dataset: String = db
            .query_row(
                "SELECT value FROM local_meta WHERE key='dataset_id'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let remote = Remote::new(&dataset);
        let store = LocalStore {
            connection: crate::local_db::lifecycle::LiveConnection::new(
                std::path::Path::new(":memory:"),
                db,
            ),
            semantic_index: tokio::sync::Mutex::new(()),
        };
        let other = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let Outcome::Uploaded(count) = upload(&store, "test", &remote).unwrap() else {
            panic!()
        };
        assert_eq!(
            download::download(&other, "test", &remote, &dataset, None).unwrap(),
            count
        );
        let checkpoint=download::build_checkpoint(&remote,&dataset,"1").unwrap();
        remote.publish("1".into(),checkpoint);
        let cold=LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        download::download(&cold,"test",&remote,&dataset,None).unwrap();
        for table in ["workspaces","notes","messages","conversations","ai_calls","ai_preferences","tag_pages"]{
            let rows=|s:&LocalStore|s.connection.lock().unwrap().query_row(&format!("SELECT count(*) FROM {table}"),[],|r|r.get::<_,i64>(0)).unwrap();
            assert_eq!(rows(&other),rows(&cold),"{table}");
        }
        let scope: String = other
            .connection
            .lock()
            .unwrap()
            .query_row("SELECT workspace_id FROM notes LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let state = other.request(&format!("/api/workspaces/{scope}/indexes"), "GET", None);
        assert_eq!(state.body["status"], "ready");
        assert_eq!(state.body["wiki"], state.body["noteTotal"]);
        assert_eq!(upload(&other, "test", &remote).unwrap(), Outcome::Empty);
        let note: String = store
            .connection
            .lock()
            .unwrap()
            .query_row("SELECT id FROM notes LIMIT 1", [], |r| r.get(0))
            .unwrap();
        for (device, body) in [(&store, "cloud"), (&other, "local")] {
            crate::local_db::notes::update_note(
                &device.connection.lock().unwrap(),
                &note,
                Some(&json!({"body":body,"version":1}).to_string()),
            )
            .unwrap();
        }
        assert_eq!(
            upload(&store, "test", &remote).unwrap(),
            Outcome::Uploaded(1)
        );
        let history_time = |device: &LocalStore| -> String {
            device.connection.lock().unwrap().query_row(
                "SELECT recorded_at FROM note_history WHERE note_id=?1 ORDER BY id LIMIT 1",
                [&note], |r| r.get(0),
            ).unwrap()
        };
        let fresh = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        download::download(&fresh, "test", &remote, &dataset, None).unwrap();
        assert_eq!(download::download(&fresh, "test", &remote, &dataset, None).unwrap(), 0);
        assert_eq!(history_time(&fresh), history_time(&store));
        let count: i64 = fresh.connection.lock().unwrap().query_row(
            "SELECT count(*) FROM note_history WHERE note_id=?1", [&note], |r| r.get(0),
        ).unwrap();
        assert_eq!(count, 1);
        let Err(Error::NoteConflict(token, _)) =
            reconcile_before_upload(&other, "test", &remote, &dataset, None)
        else {
            panic!("expected note conflict")
        };
        reconcile_before_upload(
            &other,
            "test",
            &remote,
            &dataset,
            Some((&token, &[super::super::conflicts::Choice::Local])),
        )
        .unwrap();
        assert_eq!(
            upload(&other, "test", &remote).unwrap(),
            Outcome::Uploaded(1)
        );
        download::download(&store, "test", &remote, &dataset, None).unwrap();
        let body: String = store
            .connection
            .lock()
            .unwrap()
            .query_row("SELECT body FROM notes WHERE id=?1", [note], |r| r.get(0))
            .unwrap();
        assert_eq!(body, "local");
        deleted_note_history_sync();
        deletion_review();
        preference_review();
        mixed_review(&store, &other, &remote, &dataset, &scope);
    }

    fn deletion_review() {
        use super::super::conflicts::Choice;
        let (db, cid) = super::super::tests::history_fixture();
        let a = LocalStore {
            connection: crate::local_db::lifecycle::LiveConnection::new(
                std::path::Path::new(":memory:"),
                db,
            ),
            semantic_index: tokio::sync::Mutex::new(()),
        };
        let b = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let dataset = a.sync_identity().unwrap();
        let remote = Remote::new(&dataset);
        let pull = |decision: Option<(&str, &[Choice])>| {
            download::download(&b, "test", &remote, &dataset, decision)
        };
        upload(&a, "test", &remote).unwrap();
        pull(None).unwrap();
        crate::local_db::rollback_user_message(&a.connection.lock().unwrap(), &cid, "u").unwrap();
        upload(&a, "test", &remote).unwrap();
        let Err(Error::NoteConflict(token, items)) = pull(None) else {
            panic!("missing deletion preview")
        };
        assert_eq!(items[0]["deletion"], true);
        assert!(items[0]["body"].as_str().unwrap().contains("answer"));
        assert!(items[0]["body"].as_str().unwrap().contains("test/model"));
        assert!(matches!(
            pull(Some((&token, &[Choice::Both]))),
            Err(Error::Conflict)
        ));
        pull(Some((&token, &[Choice::Local]))).unwrap();
        assert_eq!(upload(&b, "test", &remote).unwrap(), Outcome::Uploaded(4));
        download::download(&a, "test", &remote, &dataset, None).unwrap();
        for device in [&a, &b] {
            let db = device.connection.lock().unwrap();
            assert_eq!(
                db.query_row(
                    "SELECT count(*) FROM messages WHERE conversation_id<>?1",
                    [&cid],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
                3
            );
            assert!(
                db.prepare("SELECT 1 FROM ai_calls WHERE id='evt' AND message_id IS NULL")
                    .unwrap()
                    .exists([])
                    .unwrap()
            );
        }
        let copy: String = a
            .connection
            .lock()
            .unwrap()
            .query_row("SELECT id FROM conversations WHERE id<>?1", [&cid], |r| {
                r.get(0)
            })
            .unwrap();
        crate::local_db::update_conversation(&b.connection.lock().unwrap(), &copy, Some(r#"{"title":"pending"}"#), false).unwrap();
        crate::local_db::delete_conversation(&a.connection.lock().unwrap(), &copy).unwrap();
        upload(&a, "test", &remote).unwrap();
        let before_upload = |decision: Option<(&str, &[Choice])>| {
            reconcile_before_upload(&b, "test", &remote, &dataset, decision)
        };
        let Err(Error::NoteConflict(token, items)) = before_upload(None) else {
            panic!("missing chat deletion preview before upload")
        };
        assert_eq!(items[0]["deletion"], true);
        assert!(matches!(before_upload(Some(("stale", &[Choice::Remote]))),
            Err(Error::NoteConflict(..))));
        assert!(before_upload(Some((&token, &[Choice::Remote]))).unwrap() > 0);
        assert_eq!(upload(&b, "test", &remote).unwrap(), Outcome::Empty);
        assert!(
            !b.connection
                .lock()
                .unwrap()
                .prepare("SELECT 1 FROM conversations WHERE id=?1")
                .unwrap()
                .exists([copy])
                .unwrap()
        );
        let workspace: String = a.connection.lock().unwrap().query_row(
            "SELECT workspace_id FROM conversations WHERE id=?1", [&cid], |r| r.get(0)
        ).unwrap();
        let empty = crate::local_db::create_conversation(
            &a.connection.lock().unwrap(),
            Some(&serde_json::json!({"workspaceId":workspace}).to_string()), false,
        ).unwrap()["conversation"]["id"].as_str().unwrap().to_owned();
        upload(&a, "test", &remote).unwrap();
        pull(None).unwrap();
        crate::local_db::update_conversation(
            &b.connection.lock().unwrap(), &empty, Some(r#"{"title":"keep-empty"}"#), false,
        ).unwrap();
        crate::local_db::delete_conversation(&a.connection.lock().unwrap(), &empty).unwrap();
        upload(&a, "test", &remote).unwrap();
        let Err(Error::NoteConflict(token, items)) = pull(None) else {
            panic!("missing empty chat deletion preview")
        };
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["pendingChat"], true);
        pull(Some((&token, &[Choice::Local]))).unwrap();
        assert_eq!(upload(&b, "test", &remote).unwrap(), Outcome::Uploaded(1));
        download::download(&a, "test", &remote, &dataset, None).unwrap();
        assert!(a.connection.lock().unwrap().prepare(
            "SELECT 1 FROM conversations WHERE title LIKE 'keep-empty%' AND id<>?1"
        ).unwrap().exists([empty]).unwrap());
        // A clean chat with a divergent revision must still offer both choices.
        for decision in [Choice::Local, Choice::Remote] {
            let id = crate::local_db::create_conversation(
                &a.connection.lock().unwrap(),
                Some(&serde_json::json!({"workspaceId":workspace}).to_string()), false,
            ).unwrap()["conversation"]["id"].as_str().unwrap().to_owned();
            upload(&a, "test", &remote).unwrap();
            pull(None).unwrap();
            b.connection.lock().unwrap().execute(
                "UPDATE conversations SET revision_id='rev_test_divergent' WHERE id=?1", [&id]
            ).unwrap();
            crate::local_db::delete_conversation(&a.connection.lock().unwrap(), &id).unwrap();
            upload(&a, "test", &remote).unwrap();
            let Err(Error::NoteConflict(token, items)) = pull(None) else {
                panic!("missing different-base preview")
            };
            assert_eq!(items[0]["chatRevision"], "rev_test_divergent");
            assert_ne!(items[0]["deleteBase"], items[0]["chatRevision"]);
            pull(Some((&token, &[decision]))).unwrap();
            assert!(!b.connection.lock().unwrap().prepare(
                "SELECT 1 FROM conversations WHERE id=?1").unwrap().exists([&id]).unwrap());
            if decision == Choice::Local {
                assert_eq!(upload(&b,"test",&remote).unwrap(),Outcome::Uploaded(1));
                download::download(&a,"test",&remote,&dataset,None).unwrap();
            } else {
                assert_eq!(upload(&b,"test",&remote).unwrap(),Outcome::Empty);
            }
        }
        let retained:String=b.connection.lock().unwrap().query_row(
            "SELECT id FROM conversations WHERE title LIKE 'keep-empty%'",[],|r|r.get(0)).unwrap();
        crate::local_db::update_conversation(&b.connection.lock().unwrap(), &retained, Some(r#"{"title":"changed-before-delete"}"#), false).unwrap();
        for device in [&a,&b] {
            crate::local_db::delete_conversation(&device.connection.lock().unwrap(),&retained).unwrap();
        }
        upload(&a,"test",&remote).unwrap();
        let Err(Error::NoteConflict(token,items))=pull(None) else {panic!("missing divergent deletion")};
        assert_eq!(items[0]["missingChat"],true);
        assert!(items[0]["body"].as_str().unwrap().contains("changed-before-delete"));
        assert!(matches!(pull(Some(("stale",&[Choice::Remote]))),Err(Error::NoteConflict(..))));
        assert!(matches!(pull(Some((&token,&[Choice::Both]))),Err(Error::Conflict)));
        assert_eq!(b.connection.lock().unwrap().query_row("SELECT count(*) FROM sync_outbox WHERE resource_id=?1",[&retained],|r|r.get::<_,i64>(0)).unwrap(),2);
        pull(Some((&token,&[Choice::Local]))).unwrap();
        assert_eq!(upload(&b,"test",&remote).unwrap(),Outcome::Empty);
        assert!(b.connection.lock().unwrap().prepare("SELECT 1 FROM local_meta WHERE key LIKE 'sync_conflict:%' AND value LIKE '%changed-before-delete%'").unwrap().exists([]).unwrap());
        for device in [&a, &b] {
            crate::local_db::delete_conversation(&device.connection.lock().unwrap(), &cid).unwrap();
        }
        upload(&a, "test", &remote).unwrap();
        pull(None).unwrap();
        assert_eq!(upload(&b, "test", &remote).unwrap(), Outcome::Empty);
    }

    fn preference_review() {
        use super::super::conflicts::Choice;
        let a = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let b = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let dataset = a.sync_identity().unwrap();
        let remote = Remote::new(&dataset);
        use crate::local_db::{create_workspace_tag, update_workspace, update_workspace_tag};
        let workspace =
            create_workspace(&a.connection.lock().unwrap(), Some(r#"{"name":"test"}"#)).unwrap();
        let wid = workspace["workspace"]["id"].as_str().unwrap();
        let tag = create_workspace_tag(
            &a.connection.lock().unwrap(),
            wid,
            Some(r#"{"name":"test"}"#),
        )
        .unwrap();
        let tid = tag["tag"]["id"].as_str().unwrap();
        upload(&a, "test", &remote).unwrap();
        let pull = |decision: Option<(&str, &[Choice])>| {
            download::download(&b, "test", &remote, &dataset, decision)
        };
        pull(None).unwrap();
        for (device, text) in [(&a, "cloud"), (&b, "local")] {
            let db = device.connection.lock().unwrap();
            let payload = json!({"description":text,"version":1}).to_string();
            update_workspace(&db, wid, Some(&payload)).unwrap();
            update_workspace_tag(&db, wid, tid, Some(&payload)).unwrap();
        }
        upload(&a, "test", &remote).unwrap();
        let Err(Error::NoteConflict(token, items)) = pull(None) else {
            panic!("expected metadata review")
        };
        assert_eq!(items[0]["metadata"], "workspace");
        assert_eq!(items[1]["metadata"], "tag");
        pull(Some((&token, &[Choice::Remote, Choice::Local]))).unwrap();
        assert_eq!(upload(&b, "test", &remote).unwrap(), Outcome::Uploaded(1));
        download::download(&a, "test", &remote, &dataset, None).unwrap();
        for device in [&a, &b] {
            let db = device.connection.lock().unwrap();
            assert_eq!(
                db.query_row(
                    "SELECT description FROM workspaces WHERE id=?1",
                    [wid],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
                "cloud"
            );
            assert_eq!(
                db.query_row(
                    "SELECT description_md FROM tag_pages WHERE id=?1",
                    [tid],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
                "local"
            );
        }
        let save = |device: &LocalStore, text: &str| {
            let mut prefs =
                crate::local_db::preferences_value(&device.connection.lock().unwrap()).unwrap();
            device.connection.lock().unwrap().execute("INSERT OR REPLACE INTO local_meta(key,value) VALUES('shared_profile',?)",
                [json!({"name":text,"avatar":""}).to_string()]).unwrap();
            prefs["systemInstructions"] = json!(text);
            assert_eq!(
                device
                    .request("/api/settings", "PATCH", Some(&prefs.to_string()))
                    .status,
                200
            );
        };
        save(&a, "same");
        save(&b, "same");
        upload(&a, "test", &remote).unwrap();
        pull(None).unwrap();
        assert_eq!(upload(&b, "test", &remote).unwrap(), Outcome::Empty);
        for choice in [Choice::Local, Choice::Remote] {
            save(&a, "intermediate");
            save(&a, "cloud");
            save(&b, "local");
            upload(&a, "test", &remote).unwrap();
            let Err(Error::NoteConflict(token, items)) = pull(None) else {
                panic!("expected settings review")
            };
            assert_eq!(items[0]["metadata"], "ai_preferences");
            assert!(items[0]["body"].as_str().unwrap().contains("profile"));
            assert!(matches!(
                pull(Some((&token, &[Choice::Both]))),
                Err(Error::Conflict)
            ));
            pull(Some((&token, &[choice]))).unwrap();
            let expected = if choice == Choice::Local {
                "local"
            } else {
                "cloud"
            };
            let name:String = b.connection.lock().unwrap().query_row(
                "SELECT json_extract(value,'$.name') FROM local_meta WHERE key='shared_profile'",[],|r|r.get(0)).unwrap();
            assert_eq!(name,expected);
            assert_eq!(
                crate::local_db::preferences_value(&b.connection.lock().unwrap()).unwrap()["systemInstructions"],
                expected
            );
            assert_eq!(
                upload(&b, "test", &remote).unwrap(),
                if choice == Choice::Local {
                    Outcome::Uploaded(1)
                } else {
                    Outcome::Empty
                }
            );
            download::download(&a, "test", &remote, &dataset, None).unwrap();
            assert_eq!(
                crate::local_db::preferences_value(&a.connection.lock().unwrap()).unwrap()["systemInstructions"],
                expected
            );
        }
    }

    fn mixed_review(
        store: &LocalStore,
        other: &LocalStore,
        remote: &Remote,
        dataset: &str,
        scope: &str,
    ) {
        use super::super::conflicts::Choice;
        use crate::local_db::{create_conversation, create_note, update_conversation, update_note};
        let mut ids = Vec::new();
        for path in ["one.md", "two.md", "three.md", "three（本機副本）.md"] {
            let row = create_note(
                &store.connection.lock().unwrap(),
                Some(&json!({"workspaceId":scope,"path":path,"body":"original"}).to_string()),
            )
            .unwrap();
            ids.push(row["note"]["id"].as_str().unwrap().to_owned());
        }
        let chat = create_conversation(
            &store.connection.lock().unwrap(),
            Some(&json!({"workspaceId":scope,"title":"test"}).to_string()),
            false,
        )
        .unwrap();
        let cid = chat["conversation"]["id"].as_str().unwrap();
        upload(store, "test", remote).unwrap();
        download::download(other, "test", remote, dataset, None).unwrap();
        for (device, text) in [(store, "cloud"), (other, "local")] {
            let db = device.connection.lock().unwrap();
            for id in &ids[..3] {
                update_note(&db, id, Some(&json!({"version":1,"body":text}).to_string())).unwrap();
            }
            update_conversation(&db, cid, Some(&json!({"title":text}).to_string()), false).unwrap();
        }
        upload(store, "test", remote).unwrap();
        // A grouped local change must block the whole download, including other notes.
        {
            let db = other.connection.lock().unwrap();
            db.execute(
                "UPDATE sync_outbox SET group_id='fixture' WHERE resource_id=?1",
                [cid],
            )
            .unwrap();
        }
        assert!(
            matches!(download::download(other,"test",remote,dataset,None),Err(Error::Blocked(reason)) if reason.contains("對話"))
        );
        other
            .connection
            .lock()
            .unwrap()
            .execute(
                "UPDATE sync_outbox SET group_id=NULL WHERE group_id='fixture'",
                [],
            )
            .unwrap();
        let review = |decision| download::download(other, "test", remote, dataset, decision);
        let Err(Error::NoteConflict(proof, items)) = review(None) else {
            panic!("missing preview")
        };
        assert_eq!(items.len(), 4);
        assert_eq!(items[0]["remoteBody"], "cloud");
        assert!(items[0]["workspaceName"].is_string());
        assert!(items[0]["device"].is_string());
        assert!(matches!(
            review(Some((&proof, &[Choice::Local]))),
            Err(Error::Conflict)
        ));
        let choices = [Choice::Local, Choice::Remote, Choice::Both, Choice::Local];
        update_note(
            &other.connection.lock().unwrap(),
            &ids[0],
            Some(r#"{"version":2,"body":"newer"}"#),
        )
        .unwrap();
        let Err(Error::NoteConflict(current, _)) = review(Some((&proof, &choices))) else {
            panic!("stale choice accepted")
        };
        let invalid = [Choice::Local, Choice::Remote, Choice::Both, Choice::Both];
        assert!(matches!(
            review(Some((&current, &invalid))),
            Err(Error::Conflict)
        ));
        assert!(matches!(review(None), Err(Error::NoteConflict(_, _))));
        review(Some((&current, &choices))).unwrap();
        assert_eq!(upload(other, "test", remote).unwrap(), Outcome::Uploaded(3));
        download::download(store, "test", remote, dataset, None).unwrap();
        for device in [store, other] {
            let db = device.connection.lock().unwrap();
            for (path, expected) in [
                ("one.md", "newer"),
                ("two.md", "cloud"),
                ("three.md", "cloud"),
                ("three（本機副本） 2.md", "local"),
            ] {
                assert_eq!(
                    db.query_row("SELECT body FROM notes WHERE path=?1", [path], |r| r
                        .get::<_, String>(0))
                        .unwrap(),
                    expected
                );
            }
            assert_eq!(
                db.query_row("SELECT title FROM conversations WHERE id=?1", [cid], |r| {
                    r.get::<_, String>(0)
                })
                .unwrap(),
                "local"
            );
        }
    }
}

#[cfg(test)]
#[test]
fn batch_move_wiki_sync(){
    use crate::local_db::{batch_move,create_note,create_workspace,sync_provider::fake::Remote};
    let source=LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let target=LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let db=source.connection.lock().unwrap();
    let ws=create_workspace(&db,Some(r#"{"name":"test"}"#)).unwrap();
    let scope=&ws["workspace"]["id"];
    let dataset:String=db.query_row("SELECT value FROM local_meta WHERE key='dataset_id'",[],|r|r.get(0)).unwrap();
    let mut items=vec![];
    for (path,body) in [("工作/甲.md","[[工作/乙.md|原文]]"),("工作/乙.md","[[工作/甲.md]]"),("日記.md","[[工作/甲.md]] `[[工作/甲.md]]`")]{
        let row=create_note(&db,Some(&json!({"workspaceId":scope,"path":path,"body":body}).to_string())).unwrap();
        if path.starts_with("工作/"){items.push(json!({"id":row["note"]["id"],"version":1}))}
    }
    crate::local_db::folders::create(&db,scope.as_str().unwrap(),json!({"path":"工作/空白"})).unwrap();
    let mut input=json!({"workspaceId":scope,"items":items,"destination":"封存","folders":["工作"],"explicit":["工作","工作/空白"],"action":"preview"});
    let preview=batch_move::run(&db,input.clone()).unwrap();
    assert_eq!(preview["items"].as_array().unwrap().len(),3);
    input["action"]=json!("move");input["token"]=preview["token"].clone();
    db.execute_batch("CREATE TEMP TRIGGER fail_move BEFORE UPDATE ON notes WHEN OLD.path='日記.md' BEGIN SELECT RAISE(ABORT,'test');END;").unwrap();
    assert!(batch_move::run(&db,input.clone()).is_err());
    assert_eq!(db.query_row("SELECT count(*) FROM note_history",[],|r|r.get::<_,i64>(0)).unwrap(),0);
    db.execute_batch("DROP TRIGGER fail_move").unwrap();
    batch_move::run(&db,input.clone()).unwrap();
    let (n,id)=db.query_row("SELECT note_id,id FROM note_history WHERE path='日記.md'",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?.to_string()))).unwrap();
    let p=crate::local_db::history::action(&db,&n,json!({"action":"preview","id":id})).unwrap();
    crate::local_db::history::action(&db,&n,json!({"action":"pin","pinned":true,"id":id,"token":p["token"]})).unwrap();
    assert!(batch_move::run(&db,input).is_err());
    drop(db);
    let remote=Remote::new(&dataset);
    upload(&source,"test",&remote).unwrap();
    download::download(&target,"test",&remote,&dataset,None).unwrap();
    let db=target.connection.lock().unwrap();
    assert!(crate::local_db::folders::list(&db,scope.as_str().unwrap()).unwrap().contains("封存/工作/空白"));
    assert_eq!(db.query_row("SELECT body FROM notes WHERE path='日記.md'",[],|r|r.get::<_,String>(0)).unwrap(),"[[封存/工作/甲.md|甲]] `[[工作/甲.md]]`");
    assert_eq!(db.query_row("SELECT count(*) FROM note_history",[],|r|r.get::<_,i64>(0)).unwrap(),3);
    assert_eq!(db.query_row("SELECT sum(pinned) FROM history_meta",[],|r|r.get::<_,i64>(0)).unwrap(),1);
}

#[cfg(test)]
#[test]
fn workspace_move_sync() {
    use crate::local_db::{sync_provider::fake::Remote, update_note};
    let open = || LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let a = open();
    let b = open();
    let c = open();
    let d = open();
    let post = |path: &str, data: Value| {
        let r = a.ui_request(path,"POST",Some(&data.to_string()),false);
        assert_eq!(r.status,200,"{:?}",r.body);
        r.body
    };
    let src = post("/api/workspaces",json!({"name":"Source"}))["workspace"]["id"].clone();
    let dst = post("/api/workspaces",json!({"name":"Target"}))["workspace"]["id"].clone();
    let id = post("/api/notes",json!({"workspaceId":src,"path":"move.md","body":"cloud"}))["note"]["id"].clone();
    post("/api/conversations",json!({"workspaceId":src,"noteId":id}));
    let dataset:String=a.connection.lock().unwrap().query_row("SELECT value FROM local_meta WHERE key='dataset_id'",[],|r|r.get(0)).unwrap();
    let remote=Remote::new(&dataset);
    upload(&a,"test",&remote).unwrap();
    for device in [&b,&c,&d] {
        download::download(device,"test",&remote,&dataset,None).unwrap();
    }
    for device in [&c,&d] {
        update_note(&device.connection.lock().unwrap(),id.as_str().unwrap(),Some(r#"{"version":1,"body":"local"}"#)).unwrap();
    }
    let mut input=json!({"kind":"note","itemId":id,"sourceWorkspaceId":src,"targetWorkspaceId":dst});
    let preview=post("/api/workspace-moves/preview",input.clone());
    input["snapshot"]=preview["snapshot"].clone();
    input["expectedVersion"]=preview["snapshot"]["version"].clone();
    post("/api/workspace-moves",input);
    upload(&a,"test",&remote).unwrap();
    let check=|device:&LocalStore,ws:&Value,body:&str| {
        assert!(device.connection.lock().unwrap().prepare("SELECT 1 FROM notes n JOIN conversations c ON c.note_id=n.id AND n.workspace_id=c.workspace_id WHERE n.workspace_id=?1 AND n.body=?2").unwrap().exists([ws.as_str().unwrap(),body]).unwrap());
    };
    download::download(&b,"test",&remote,&dataset,None).unwrap();
    check(&b,&dst,"cloud");
    let Err(Error::NoteConflict(proof,_))=download::download(&d,"test",&remote,&dataset,None) else {panic!("missing preview")};
    let accept=||download::download(&d,"test",&remote,&dataset,Some((&proof,&[super::conflicts::Choice::Remote])));
    d.connection.lock().unwrap().execute_batch("CREATE TEMP TRIGGER fail_anchor BEFORE UPDATE ON conversations BEGIN SELECT RAISE(ABORT,'rollback'); END;").unwrap();
    assert!(accept().is_err());
    check(&d,&src,"local");
    d.connection.lock().unwrap().execute_batch("DROP TRIGGER fail_anchor").unwrap();
    accept().unwrap();
    check(&d,&dst,"cloud");
    use super::conflicts::Choice;
    let review=|choice|download::download(&c,"test",&remote,&dataset,choice);
    let Err(Error::NoteConflict(token,items))=review(None) else {panic!("missing move")};
    assert_eq!(items[0]["moveName"],"Target");
    assert!(review(Some((&token,&[Choice::Both]))).is_err());
    check(&c,&src,"local");
    review(Some((&token,&[Choice::Local]))).unwrap();
    check(&c,&src,"local");
    upload(&c,"test",&remote).unwrap();
    download::download(&b,"test",&remote,&dataset,None).unwrap();
    check(&b,&src,"local");
}
