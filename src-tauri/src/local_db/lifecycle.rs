use super::{LocalStore, configure};
use crate::restore_gate::{Availability, Gate};
use rusqlite::{Connection, OpenFlags};
use std::{
    ops::{Deref, DerefMut},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

pub(super) struct LiveConnection {
    path: PathBuf,
    slot: Mutex<Option<Connection>>,
    #[cfg(test)]
    pub(super) test_gate: Gate,
}

pub(super) struct LiveGuard<'a>(MutexGuard<'a, Option<Connection>>);

impl Deref for LiveGuard<'_> {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        self.0.as_ref().expect("locked live connection")
    }
}

impl DerefMut for LiveGuard<'_> {
    fn deref_mut(&mut self) -> &mut Connection {
        self.0.as_mut().expect("locked live connection")
    }
}

impl LiveConnection {
    pub(super) fn new(path: &Path, db: Connection) -> Self {
        Self {
            path: path.to_owned(),
            slot: Mutex::new(Some(db)),
            #[cfg(test)]
            test_gate: Gate::default(),
        }
    }

    #[cfg(test)]
    pub(super) fn into_inner(self) -> Result<Connection, ()> {
        self.slot.into_inner().map_err(|_| ())?.ok_or(())
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    pub(super) fn lock(&self) -> Result<LiveGuard<'_>, ()> {
        let guard = self.slot.lock().map_err(|_| ())?;
        guard.as_ref().ok_or(())?;
        Ok(LiveGuard(guard))
    }
}

#[allow(dead_code)] // Consumed by the B5 replacement coordinator.
#[derive(Debug)]
pub(super) enum MaintenanceError<E> {
    Busy,
    Offline,
    Checkpoint(rusqlite::Error),
    Close(rusqlite::Error),
    Operation(E),
    Reopen {
        source: Box<dyn std::error::Error + Send + Sync>,
        operation: Option<E>,
    },
}

pub(super) fn reopen(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version != 12 || db.is_readonly("main")? {
        return Err(rusqlite::Error::InvalidQuery);
    }
    configure(&db)?;
    let mode: String = db.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
    if mode != "wal" {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(db)
}

impl LocalStore {
    // Only native code may supply the action. It must leave a complete database
    // at the live path on either outcome. Never call back into LocalStore here.
    #[allow(dead_code)]
    pub(super) fn with_closed_database<E>(
        &self,
        action: impl FnOnce(&Path) -> Result<(), E>,
    ) -> Result<(), MaintenanceError<E>> {
        #[cfg(not(test))]
        let gate = &crate::restore_gate::GATE;
        // Independent temporary stores in parallel tests do not share a production database.
        #[cfg(test)]
        let gate = if crate::database_owner::source() == Some(self.connection.path()) {
            &crate::restore_gate::GATE
        } else {
            &self.connection.test_gate
        };
        self.connection.run_closed(gate, action)
    }
}

impl LiveConnection {
    fn run_closed<E>(
        &self,
        gate: &Gate,
        action: impl FnOnce(&Path) -> Result<(), E>,
    ) -> Result<(), MaintenanceError<E>> {
        use MaintenanceError::*;
        let mut state = gate.begin_restore().map_err(|reason| match reason {
            "database_busy" => Busy,
            _ => Offline,
        })?;
        let mut slot = self.slot.try_lock().map_err(|_| Busy)?;
        let db = slot.as_ref().ok_or(Offline)?;
        if !db.is_autocommit() {
            return Err(Busy);
        }
        let status: (i64, i64, i64) = db
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .map_err(Checkpoint)?;
        if status != (0, 0, 0) {
            return Err(Busy);
        }
        if let Err((db, error)) = slot.take().ok_or(Offline)?.close() {
            *slot = Some(db);
            return Err(Close(error));
        }
        *state = Availability::Offline;
        let result = action(&self.path);
        // Missing or unusable database: keep the slot offline, never create a replacement.
        match super::recovery::journal::resume(&self.path, result.is_ok()) {
            Ok((db, replaced)) => {
                *slot = Some(db);
                // Publish before releasing either lock. A WebView reload cannot
                // invalidate requests already sent by the previous document.
                *state = if replaced {
                    Availability::RestartRequired
                } else {
                    Availability::Ready
                };
                result.map_err(Operation)
            }
            Err(source) => Err(Reopen {
                source,
                operation: result.err(),
            }),
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn fixture(test: impl FnOnce(&LocalStore, &Path)) {
        let dir = std::env::temp_dir().join(format!("impeller-b5-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("test.sqlite");
        let store = LocalStore::open(&path).unwrap();
        store
            .connection
            .lock()
            .unwrap()
            .execute_batch("CREATE TABLE marker(value INTEGER); INSERT INTO marker VALUES(1);")
            .unwrap();
        test(&store, &path);
        drop(store);
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn failed_action_reopens_original_with_wal_and_foreign_keys() {
        fixture(|store, path| {
            let result = store.connection.run_closed(&Gate::default(), |live| {
                assert_eq!(live, path);
                assert!(!path.with_extension("sqlite-wal").exists());
                let copy =
                    Connection::open_with_flags(live, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
                assert_eq!(
                    copy.query_row("SELECT value FROM marker", [], |r| r.get::<_, i64>(0))
                        .unwrap(),
                    1
                );
                Err("space")
            });
            assert!(matches!(result, Err(MaintenanceError::Operation("space"))));
            let db = store.connection.lock().unwrap();
            assert_eq!(
                db.query_row("PRAGMA foreign_keys", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                1
            );
            assert_eq!(db.execute("UPDATE marker SET value=2", []).unwrap(), 1);
        });
    }

    #[test]
    fn pinned_reader_blocks_action_then_retry_succeeds() {
        fixture(|store, path| {
            let reader = Connection::open(path).unwrap();
            reader
                .execute_batch("BEGIN; SELECT * FROM marker;")
                .unwrap();
            store
                .connection
                .lock()
                .unwrap()
                .execute_batch("PRAGMA busy_timeout=0; UPDATE marker SET value=3;")
                .unwrap();
            let gate = Gate::default();
            let result = store
                .connection
                .run_closed::<()>(&gate, |_| panic!("must not close"));
            assert!(matches!(result, Err(MaintenanceError::Busy)));
            assert!(store.connection.lock().is_ok());
            drop(reader);
            store
                .connection
                .run_closed(&gate, |_| Ok::<_, ()>(()))
                .unwrap();
            assert_eq!(
                store
                    .connection
                    .lock()
                    .unwrap()
                    .query_row("SELECT value FROM marker", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                3
            );
        });
    }

    #[test]
    fn missing_file_stays_offline() {
        fixture(|store, path| {
            let saved = path.with_extension("saved");
            let gate = Gate::default();
            let result = store.connection.run_closed(&gate, |live| {
                fs::rename(live, &saved).unwrap();
                Err("interrupted")
            });
            assert!(matches!(
                result,
                Err(MaintenanceError::Reopen {
                    operation: Some("interrupted"),
                    ..
                })
            ));
            assert_eq!(gate.operation().unwrap_err(), "database_offline");
            assert!(!path.exists());
            assert!(store.connection.lock().is_err());
            fs::rename(saved, path).unwrap();
        });
    }
}
