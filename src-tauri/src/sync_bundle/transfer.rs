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

pub(crate) fn upload(
    store: &LocalStore,
    endpoint: &str,
    remote: &impl Provider,
) -> Result<Outcome, Error> {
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
        let Some(batch) = prepare(&db, endpoint, parent.as_deref())? else {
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
    let original: Value = serde_json::from_slice(&upload.bytes).map_err(|_| Error::Invalid)?;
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
    for (key, op) in batch.ops.iter().zip(ops) {
        if op["opId"] != *key
            || tx.execute(
                "DELETE FROM sync_outbox WHERE op_id=?1 AND new_revision_id=?2",
                params![key, op["newRevisionId"].as_str().ok_or(Error::Invalid)?],
            )? != 1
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
    Ok(Outcome::Uploaded(ops.len()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_db::{
        create_workspace,
        sync_provider::fake::{Fault, Remote},
    };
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
        let scope: String = other.connection.lock().unwrap()
            .query_row("SELECT workspace_id FROM notes LIMIT 1", [], |r| r.get(0)).unwrap();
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
        let Err(Error::NoteConflict(token, _)) =
            download::download(&other, "test", &remote, &dataset, None)
        else {
            panic!("expected note conflict")
        };
        download::download(&other, "test", &remote, &dataset, Some((&token, true))).unwrap();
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
    }
}
