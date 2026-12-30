use super::*;

// Keep single-site checkpoint bootstrap until a backup is configured.
// Legacy installations may have digests without reconstructible operations.
pub(super) fn enrolled(db: &Connection, dataset: &str) -> Result<bool, Error> {
    Ok(db
        .prepare(
            "SELECT 1 FROM sync_connections WHERE dataset=?1 AND (provider='simulation' OR is_primary=0)
        UNION ALL SELECT 1 FROM sync_replay WHERE dataset=?1
        UNION ALL SELECT 1 FROM local_meta WHERE key='bootstrap_generation'",
        )?
        .exists([dataset])?)
}

pub(super) fn backup(db: &Connection, dataset: &str, endpoint: &str) -> Result<bool, Error> {
    Ok(db
        .prepare(
            "SELECT 1 FROM sync_connections WHERE dataset=?1 AND endpoint=?2 AND is_primary=0",
        )?
        .exists(params![dataset, endpoint])?)
}

pub(super) fn record(db: &Connection, dataset: &str, chunk: &str, op: &Value) -> Result<(), Error> {
    let id = op["opId"].as_str().ok_or(Error::Invalid)?;
    let raw = op.to_string();
    db.execute(
        "INSERT INTO sync_replay(dataset,op_id,operation,chunk) VALUES(?1,?2,?3,?4)
        ON CONFLICT(dataset,op_id) DO NOTHING",
        params![dataset, id, raw, chunk],
    )?;
    if !db
        .prepare("SELECT 1 FROM sync_replay WHERE dataset=?1 AND op_id=?2 AND operation=?3")?
        .exists(params![dataset, id, raw])?
    {
        return Err(Error::Invalid);
    }
    Ok(())
}

// Rebuild the envelope with this destination's parent and a fresh bundle ID.
// Pending manifests fix the exact prefix across restarts.
pub(super) fn replay(
    db: &Connection,
    endpoint: &str,
    bundle: &mut Bundle,
    limit: usize,
    fixed: Option<&super::super::sync_store::Batch>,
) -> Result<(), Error> {
    if db.prepare("SELECT 1 FROM sync_processed p WHERE dataset_id=?1 AND NOT EXISTS(
        SELECT 1 FROM sync_processed q WHERE q.dataset_id=?1 AND q.endpoint_id=?2 AND q.op_id=p.op_id)
        AND NOT EXISTS(SELECT 1 FROM sync_replay r WHERE r.dataset=?1 AND r.op_id=p.op_id)")?
        .exists(params![bundle.dataset_id,endpoint])? {
        return Err(Error::Blocked("請先從原站核對並重建已確認紀錄".into()))
    }
    let mut stmt = db.prepare(
        "SELECT operation,chunk FROM sync_replay r WHERE dataset=?1
        AND NOT EXISTS(SELECT 1 FROM sync_processed p WHERE p.dataset_id=r.dataset
            AND p.endpoint_id=?2 AND p.op_id=r.op_id)
        AND NOT EXISTS(SELECT 1 FROM sync_outbox o WHERE o.op_id=r.op_id)
        ORDER BY seq LIMIT ?3",
    )?;
    let mut rows = stmt.query(params![bundle.dataset_id, endpoint, limit as i64])?;
    let mut bytes = 0;
    let mut chunk = None;
    while let Some(row) = rows.next()? {
        let next: String = row.get(1)?;
        let raw = row.get_ref(0)?.as_str().map_err(|_| Error::Invalid)?;
        let op: Operation = serde_json::from_str(raw).map_err(|_| Error::Invalid)?;
        if !db
            .prepare("SELECT 1 FROM sync_processed WHERE dataset_id=? AND op_id=? AND digest=?")?
            .exists(params![
                bundle.dataset_id,
                op.op_id,
                Sha256::digest(raw).as_slice()
            ])?
        {
            return Err(Error::Invalid);
        }
        if let Some(pin) = fixed {
            if pin.ops.get(bundle.operations.len()) != Some(&op.op_id) {
                break;
            }
        } else if !bundle.operations.is_empty() && chunk.as_ref() != Some(&next) {
            break;
        }
        bytes += raw.len();
        if bytes > HARD_BYTES {
            return Err(Error::Limit);
        }
        chunk = Some(next);
        bundle.operations.push(op);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_db::{
        LocalStore, create_note, create_workspace,
        sync_provider::fake::{Fault, Remote},
    };
    use download::download;
    use transfer::{Outcome, reconcile_before_upload, upload};

    fn add(store: &LocalStore, endpoint: &str) -> rusqlite::Result<usize> {
        let dataset = store.sync_identity().unwrap();
        store.connection.lock().unwrap().execute("INSERT INTO sync_connections
            (connection_id,dataset,endpoint,name,provider,is_primary)
            VALUES(?1,?2,?1,?1,'simulation',NOT EXISTS(SELECT 1 FROM sync_connections WHERE dataset=?2))",
            params![endpoint,dataset])
    }

    #[test]
    fn sync_selection_restart() {
        let path = std::env::temp_dir().join(format!("{}.sqlite", uuid::Uuid::new_v4()));
        let open = || LocalStore::open(&path).unwrap();
        let selected = || {
            open()
                .sync_connections()
                .unwrap()
                .into_iter()
                .filter(|s| s.selected)
                .map(|s| s.connection_id)
                .collect::<Vec<_>>()
        };
        add(&open(), "A").unwrap();
        add(&open(), "B").unwrap();
        assert!(add(&open(), "B").is_err());
        assert_eq!(selected(), ["A", "B"]);
        open().select_upload("B", false).unwrap();
        assert_eq!(selected(), ["A"]);
        add(&open(), "C").unwrap();
        assert_eq!(selected(), ["A", "C"]);
        open().select_upload("C", false).unwrap();
        assert_eq!(selected(), ["A"]);
        open().select_upload("A", false).unwrap();
        assert!(selected().is_empty());
        add(&open(), "D").unwrap();
        assert_eq!(selected(), ["D"]);
        let dataset = open().sync_identity().unwrap();
        for ids in [vec![], vec!["A".into()], vec!["D".into(), "D".into()]] {
            assert!(open().upload_targets(&dataset, &ids).is_err());
        }
        assert_eq!(
            open().upload_targets(&dataset, &selected()).unwrap()[0].endpoint,
            "D"
        );
        assert!(open().sync_connections().unwrap()[0].primary);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn sync_forward_restart_and_deduplicate() {
        let path = std::env::temp_dir().join(format!("{}.sqlite", uuid::Uuid::new_v4()));
        let open = || LocalStore::open(&path).unwrap();
        let source = open();
        let dataset = source.sync_identity().unwrap();
        let a = Remote::new(&dataset);
        let b = Remote::new(&dataset);
        add(&source, "A").unwrap();
        add(&source, "B").unwrap();
        let db = source.connection.lock().unwrap();
        let ws = create_workspace(&db, Some(r#"{"name":"sample"}"#)).unwrap();
        create_note(
            &db,
            Some(
                &json!({"workspaceId":ws["workspace"]["id"],"path":"one.md","body":"test"})
                    .to_string(),
            ),
        )
        .unwrap();
        drop(db);
        assert_eq!(upload(&source, "A", &a).unwrap(), Outcome::Uploaded(2));
        b.fail_once(Fault::Commit);
        assert_eq!(upload(&source, "B", &b).unwrap(), Outcome::Unconfirmed);
        drop(source);
        let source = open();
        assert_eq!(upload(&source, "B", &b).unwrap(), Outcome::Uploaded(2));
        assert_eq!(upload(&source, "A", &a).unwrap(), Outcome::Empty);
        let blank = || LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let other = blank();
        assert_eq!(download(&other, "A", &a, &dataset, None).unwrap(), 2);
        other
            .connection
            .lock()
            .unwrap()
            .execute("DELETE FROM local_meta WHERE key LIKE 'unread_note:%'", [])
            .unwrap();
        assert_eq!(download(&other, "B", &b, &dataset, None).unwrap(), 0);
        assert!(
            !other
                .connection
                .lock()
                .unwrap()
                .prepare("SELECT 1 FROM local_meta WHERE key LIKE 'unread_note:%'")
                .unwrap()
                .exists([])
                .unwrap()
        );
        create_workspace(
            &other.connection.lock().unwrap(),
            Some(r#"{"name":"remote"}"#),
        )
        .unwrap();
        upload(&other, "A", &a).unwrap();
        assert_eq!(download(&source, "A", &a, &dataset, None).unwrap(), 1);
        assert_eq!(upload(&source, "B", &b).unwrap(), Outcome::Uploaded(1));
        assert_eq!(download(&other, "B", &b, &dataset, None).unwrap(), 0);
        add(&source, "C").unwrap();
        let c = Remote::new(&dataset);
        for n in [2, 1] {
            assert_eq!(upload(&source, "C", &c).unwrap(), Outcome::Uploaded(n));
        }
        assert_eq!(download(&blank(), "C", &c, &dataset, None).unwrap(), 3);
        create_workspace(
            &other.connection.lock().unwrap(),
            Some(r#"{"name":"unknown"}"#),
        )
        .unwrap();
        upload(&other, "B", &b).unwrap();
        assert_eq!(
            reconcile_before_upload(&source, "B", &b, &dataset, None).unwrap(),
            0
        );
        assert_eq!(upload(&source, "B", &b).unwrap(), Outcome::DownloadRequired);
        assert_eq!(download(&source, "B", &b, &dataset, None).unwrap(), 1);
        drop(source);
        std::fs::remove_file(path).unwrap();
    }
}
