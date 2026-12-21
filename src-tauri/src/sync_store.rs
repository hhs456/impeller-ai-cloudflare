//! Endpoint bookkeeping. Changes participate in the caller's SQLite transaction.
use super::sync_bundle::Error;
use rusqlite::{params, Connection, OptionalExtension, Transaction};

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Progress {
    pub cursor: Option<String>,
    pub uploaded_at: Option<String>,
    pub downloaded_at: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Batch {
    pub id: String,
    pub parent: Option<String>,
    pub ops: Vec<String>,
}

pub(super) struct Scope {
    dataset: String,
    endpoint: String,
}

impl Scope {
    pub fn open(db: &Connection, dataset: &str, endpoint: &str) -> Result<Self, Error> {
        let scope = Self {
            dataset: dataset.into(),
            endpoint: endpoint.into(),
        };
        scope.check(db)?;
        Ok(scope)
    }

    fn check(&self, db: &Connection) -> Result<(), Error> {
        if self.dataset.trim().is_empty()
            || self.endpoint.trim().is_empty()
            || !db.query_row(
                "SELECT EXISTS(SELECT 1 FROM local_meta WHERE key='dataset_id' AND value=?1)",
                [&self.dataset],
                |r| r.get::<_, bool>(0),
            )?
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }

    pub fn manifest_key(&self) -> String {
        format!(
            "pending_upload:{}:{}:{}",
            self.dataset.len(),
            self.dataset,
            self.endpoint
        )
    }

    pub fn progress(&self, db: &Connection) -> Result<Progress, Error> {
        self.check(db)?;
        Ok(db
            .query_row(
                "SELECT cursor,uploaded_at,downloaded_at FROM sync_progress
            WHERE dataset_id=?1 AND endpoint_id=?2",
                params![self.dataset, self.endpoint],
                |r| {
                    Ok(Progress {
                        cursor: r.get(0)?,
                        uploaded_at: r.get(1)?,
                        downloaded_at: r.get(2)?,
                    })
                },
            )
            .optional()?
            .unwrap_or_default())
    }

    pub fn save(&self, tx: &Transaction<'_>, progress: &Progress) -> Result<(), Error> {
        self.check(tx)?;
        tx.execute("INSERT INTO sync_progress(dataset_id,endpoint_id,cursor,uploaded_at,downloaded_at)
            VALUES(?1,?2,?3,?4,?5) ON CONFLICT(dataset_id,endpoint_id) DO UPDATE SET
            cursor=excluded.cursor,uploaded_at=excluded.uploaded_at,downloaded_at=excluded.downloaded_at",
            params![self.dataset,self.endpoint,progress.cursor,progress.uploaded_at,progress.downloaded_at])?;
        Ok(())
    }

    pub fn pending(&self, db: &Connection) -> Result<Option<Batch>, Error> {
        self.check(db)?;
        let row = db
            .query_row(
                "SELECT bundle_id,parent_cursor,op_ids FROM sync_pending
            WHERE dataset_id=?1 AND endpoint_id=?2",
                params![self.dataset, self.endpoint],
                |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, String>(2)?)),
            )
            .optional()?;
        row.map(|(id, parent, raw)| {
            Ok(Batch {
                id,
                parent,
                ops: serde_json::from_str(&raw).map_err(|_| Error::PendingMismatch)?,
            })
        })
        .transpose()
    }

    // Older manifests acquire this record only after bundle digest verification.
    pub fn pin(&self, tx: &Transaction<'_>, batch: &Batch) -> Result<(), Error> {
        if let Some(old) = self.pending(tx)? {
            return if old == *batch {
                Ok(())
            } else {
                Err(Error::PendingMismatch)
            };
        }
        tx.execute(
            "INSERT INTO sync_pending(dataset_id,endpoint_id,bundle_id,parent_cursor,op_ids)
            VALUES(?1,?2,?3,?4,?5)",
            params![
                self.dataset,
                self.endpoint,
                batch.id,
                batch.parent,
                serde_json::to_string(&batch.ops).map_err(|_| Error::Invalid)?
            ],
        )?;
        Ok(())
    }

    pub fn processed(&self, db: &Connection, op: &str) -> Result<Option<[u8; 32]>, Error> {
        self.check(db)?;
        Ok(db.query_row("SELECT digest FROM sync_processed WHERE dataset_id=?1 AND endpoint_id=?2 AND op_id=?3",
            params![self.dataset,self.endpoint,op],|r| r.get(0)).optional()?)
    }

    pub fn remember(&self, tx: &Transaction<'_>, op: &str, digest: &[u8; 32]) -> Result<(), Error> {
        if op.trim().is_empty() {
            return Err(Error::Invalid);
        }
        if let Some(old) = self.processed(tx, op)? {
            return if old == *digest {
                Ok(())
            } else {
                Err(Error::Invalid)
            };
        }
        tx.execute(
            "INSERT INTO sync_processed(dataset_id,endpoint_id,op_id,digest) VALUES(?1,?2,?3,?4)",
            params![self.dataset, self.endpoint, op, digest],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        create_workspace, migrate, sync_bundle,
        sync_provider::{
            fake::{Fault, Remote},
            Commit, Provider, Receipt,
        },
    };
    use super::*;

    fn device() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        migrate(&db).unwrap();
        db.execute(
            "UPDATE local_meta SET value='set:a' WHERE key='dataset_id'",
            [],
        )
        .unwrap();
        db
    }

    #[test]
    fn two_devices_join_and_provider_failures() {
        let a = device();
        let b = device();
        let remote = Remote::new("set:a");
        let scope = Scope::open(&a, "set:a", "one").unwrap();
        let ds = &scope.dataset;
        assert_eq!(remote.head(ds).unwrap(), None);
        assert!(remote.head("wrong").is_err());
        assert!(Scope::open(&b, "wrong", "one").is_err());
        remote.fail_once(Fault::Head);
        assert!(remote.head(ds).is_err());
        remote.fail_once(Fault::Commit);
        assert!(remote.commit(ds, None, "batch", b"sealed").is_err());
        assert!(matches!(
            remote.receipt(ds, "batch"),
            Ok(Receipt::Unconfirmed)
        ));
        remote.fail_once(Fault::LostReply);
        assert!(remote.commit(ds, None, "batch", b"sealed").is_err());
        remote.fail_once(Fault::Receipt);
        assert!(remote.receipt(ds, "batch").is_err());
        let head = remote.head(ds).unwrap().unwrap();
        assert!(
            matches!(remote.receipt(ds,"batch"),Ok(Receipt::Committed{cursor}) if cursor==head)
        );
        assert!(matches!(
            remote.commit(ds, None, "other", b"x"),
            Ok(Commit::StaleHead)
        ));
        let tx = a.unchecked_transaction().unwrap();
        scope
            .save(
                &tx,
                &Progress {
                    cursor: Some(head.clone()),
                    uploaded_at: Some("2026-12-22T00:00:00Z".into()),
                    downloaded_at: None,
                },
            )
            .unwrap();
        tx.commit().unwrap();
        let joining = Scope::open(&b, ds, "one").unwrap();
        assert_eq!(joining.progress(&b).unwrap(), Progress::default());
        remote.fail_once(Fault::Fetch);
        assert!(remote.fetch(ds, &head).is_err());
        assert_eq!(remote.fetch(ds, &head).unwrap(), b"sealed");
        assert_eq!(joining.progress(&b).unwrap(), Progress::default());
        assert_eq!(scope.progress(&a).unwrap().cursor, Some(head));
    }

    #[test]
    fn endpoint_isolation_and_reopen() {
        let path = std::env::temp_dir().join(format!("impeller-{}.sqlite", uuid::Uuid::new_v4()));
        let db = Connection::open(&path).unwrap();
        migrate(&db).unwrap();
        db.execute(
            "UPDATE local_meta SET value='set:a' WHERE key='dataset_id'",
            [],
        )
        .unwrap();
        let one = Scope::open(&db, "set:a", "one").unwrap();
        let two = Scope::open(&db, "set:a", "two").unwrap();
        let progress = Progress {
            cursor: Some("parent".into()),
            uploaded_at: Some("2026-12-21T01:00:00Z".into()),
            downloaded_at: Some("2026-12-22T01:00:00Z".into()),
        };
        let tx = db.unchecked_transaction().unwrap();
        one.save(&tx, &progress).unwrap();
        one.remember(&tx, "op", &[7; 32]).unwrap();
        one.remember(&tx, "op", &[7; 32]).unwrap();
        assert!(one.remember(&tx, "op", &[8; 32]).is_err());
        tx.commit().unwrap();
        create_workspace(&db, Some(r#"{"name":"test"}"#)).unwrap();
        let first = sync_bundle::prepare(&db, "one", Some("parent"))
            .unwrap()
            .unwrap();
        let pending = one.pending(&db).unwrap().unwrap();
        assert_eq!(pending.parent, progress.cursor);
        assert_eq!(pending.ops.len(), 1);
        assert_eq!(two.pending(&db).unwrap(), None);
        sync_bundle::prepare(&db, "two", None).unwrap().unwrap();
        assert_ne!(two.pending(&db).unwrap().unwrap().id, pending.id);
        drop(db);
        let db = Connection::open(&path).unwrap();
        migrate(&db).unwrap();
        assert_eq!(one.progress(&db).unwrap(), progress);
        assert_eq!(two.progress(&db).unwrap(), Progress::default());
        assert_eq!(one.processed(&db, "op").unwrap(), Some([7; 32]));
        assert_eq!(two.processed(&db, "op").unwrap(), None);
        assert_eq!(one.pending(&db).unwrap(), Some(pending));
        assert_eq!(
            first.manifest,
            sync_bundle::prepare(&db, "one", Some("parent"))
                .unwrap()
                .unwrap()
                .manifest
        );
        db.execute(
            "UPDATE local_meta SET value='other' WHERE key='dataset_id'",
            [],
        )
        .unwrap();
        assert!(one.progress(&db).is_err());
        let other = Scope::open(&db, "other", "one").unwrap();
        assert_eq!(other.progress(&db).unwrap(), Progress::default());
        assert_eq!(other.pending(&db).unwrap(), None);
        assert_eq!(other.processed(&db, "op").unwrap(), None);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn upgrade_preserves_legacy_pending() {
        let db = device();
        create_workspace(&db, Some(r#"{"name":"legacy"}"#)).unwrap();
        let first = sync_bundle::prepare(&db, "one", Some("parent"))
            .unwrap()
            .unwrap();
        db.execute_batch("DROP TABLE sync_pending; DROP TABLE sync_progress; DROP TABLE sync_processed; PRAGMA user_version=11;").unwrap();
        migrate(&db).unwrap();
        let scope = Scope::open(&db, "set:a", "one").unwrap();
        assert!(matches!(
            sync_bundle::prepare(&db, "one", None),
            Err(Error::PendingMismatch)
        ));
        assert_eq!(scope.pending(&db).unwrap(), None);
        let retry = sync_bundle::prepare(&db, "one", Some("parent"))
            .unwrap()
            .unwrap();
        assert_eq!(first.manifest, retry.manifest);
        assert_eq!(
            scope.pending(&db).unwrap().unwrap().parent.as_deref(),
            Some("parent")
        );
    }
}
