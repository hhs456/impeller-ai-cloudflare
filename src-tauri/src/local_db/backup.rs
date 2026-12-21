use rusqlite::backup::{Backup, StepResult};
use rusqlite::{ffi, Connection, Error, OpenFlags, Result};
use std::path::Path;

// Internal staging only. The raw snapshot still contains device-local state.
#[allow(dead_code)]
pub(super) fn snapshot(path: &Path) -> Result<Connection> {
    copy_snapshot(path, || {})
}

fn copy_snapshot(path: &Path, mut between_steps: impl FnMut()) -> Result<Connection> {
    let mut reader = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let view = reader.transaction()?;
    // Pin the WAL view before stepping so concurrent commits cannot restart the copy.
    view.query_row("SELECT count(*) FROM sqlite_schema", [], |_| Ok(()))?;

    // SQLite owns this private temporary database and removes it on close.
    let mut target = Connection::open("")?;
    {
        let backup = Backup::new(&view, &mut target)?;
        loop {
            match backup.step(128)? {
                StepResult::Done => break,
                StepResult::More => between_steps(),
                StepResult::Busy => {
                    return Err(Error::SqliteFailure(
                        ffi::Error::new(ffi::SQLITE_BUSY),
                        None,
                    ))
                }
                StepResult::Locked => {
                    return Err(Error::SqliteFailure(
                        ffi::Error::new(ffi::SQLITE_LOCKED),
                        None,
                    ))
                }
                _ => return Err(Error::InvalidQuery),
            }
        }
    }
    view.commit()?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn with_wal(test: impl FnOnce(&Path, &mut Connection)) {
        let path = std::env::temp_dir().join(format!("impeller-b1-{}.sqlite", Uuid::new_v4()));
        let mut writer = Connection::open(&path).unwrap();
        super::super::configure(&writer).unwrap();
        writer
            .execute_batch(
                "PRAGMA wal_autocheckpoint=0;
             CREATE TABLE state (id INTEGER PRIMARY KEY, revision INTEGER);
             INSERT INTO state VALUES (1, 1), (2, 1);",
            )
            .unwrap();
        assert!(path.with_extension("sqlite-wal").metadata().unwrap().len() > 32);
        test(&path, &mut writer);
        drop(writer);
        std::fs::remove_file(path).unwrap();
    }

    fn revisions(db: &Connection) -> (i64, i64) {
        db.query_row("SELECT min(revision), max(revision) FROM state", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap()
    }

    #[test]
    fn wal_excludes_uncommitted_and_rolled_back_changes() {
        with_wal(|path, writer| {
            let tx = writer.transaction().unwrap();
            tx.execute("UPDATE state SET revision=2", []).unwrap();
            let copy = snapshot(path).unwrap();
            assert_eq!(revisions(&copy), (1, 1));
            tx.rollback().unwrap();
            assert_eq!(revisions(writer), (1, 1));
            assert_eq!(revisions(&snapshot(path).unwrap()), (1, 1));
        });
    }

    #[test]
    fn concurrent_commit_between_pages_keeps_original_view() {
        with_wal(|path, writer| {
            writer
                .execute_batch(
                    "CREATE TABLE padding AS SELECT zeroblob(1048576) AS data;
                 CREATE TABLE tail AS SELECT 1 AS revision;",
                )
                .unwrap();
            let mut committed = false;
            let copy = copy_snapshot(path, || {
                if !committed {
                    writer.execute_batch(
                        "BEGIN; UPDATE state SET revision=2; UPDATE tail SET revision=2; COMMIT;",
                    ).unwrap();
                    committed = true;
                }
            })
            .unwrap();
            assert!(committed);
            assert_eq!(revisions(writer), (2, 2));
            assert_eq!(revisions(&copy), (1, 1));
            assert_eq!(
                copy.query_row("SELECT revision FROM tail", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                1
            );
            assert_eq!(
                copy.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
                    .unwrap(),
                "ok"
            );
        });
    }
}
