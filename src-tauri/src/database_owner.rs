#[cfg(windows)]
pub(crate) mod identity;
use crate::local_db::LocalStore;
use std::{
    fs::{File, OpenOptions, TryLockError},
    io,
    path::{Path, PathBuf},
    sync::OnceLock,
};

// The path and the lock have the same lifetime, including detached export workers.
// Never unlink the lock file: a second inode would allow two simultaneous owners.
static OWNER: OnceLock<Owner> = OnceLock::new();

struct Owner {
    _lock: File,
    path: PathBuf,
}

impl Owner {
    fn acquire(dir: &Path) -> io::Result<Option<Self>> {
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join("impeller.sqlite.lock"))?;
        match lock.try_lock() {
            Ok(()) => Ok(Some(Self {
                _lock: lock,
                path: dir.join("impeller.sqlite"),
            })),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(TryLockError::Error(error)) => Err(error),
        }
    }
}

pub(crate) fn open(dir: &Path) -> Result<Option<LocalStore>, Box<dyn std::error::Error>> {
    let Some(owner) = Owner::acquire(dir)? else {
        return Ok(None);
    };
    let store =
        LocalStore::open_after_lock(&owner.path).map_err(|e| e as Box<dyn std::error::Error>)?;
    OWNER
        .set(owner)
        .map_err(|_| "database already initialized")?;
    Ok(Some(store))
}

pub(crate) fn source() -> Option<&'static Path> {
    OWNER.get().map(|owner| owner.path.as_path())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{env, fs, process::Command};
    use uuid::Uuid;

    const CHILD: &str = "IMPELLER_B5_LOCK_FIXTURE";

    #[test]
    fn competing_process() {
        let Ok(id) = env::var(CHILD) else { return };
        let dir = env::temp_dir().join(format!(
            "impeller-b5-lock-{}",
            Uuid::parse_str(&id).unwrap()
        ));
        let store = open(&dir).unwrap();
        if env::var_os("IMPELLER_B5_EXPECT_BUSY").is_some() {
            assert!(store.is_none());
            assert!(source().is_none());
        } else {
            assert!(store.is_some());
            assert_eq!(source().unwrap(), dir.join("impeller.sqlite"));
        }
        fs::write(dir.join("checked"), b"ok").unwrap();
    }

    #[test]
    fn excludes_other_process_while_closed_and_releases_on_exit() {
        let id = Uuid::new_v4().to_string();
        let dir = env::temp_dir().join(format!("impeller-b5-lock-{id}"));
        fs::create_dir(&dir).unwrap();
        let probe = |busy| {
            let mut cmd = Command::new(env::current_exe().unwrap());
            cmd.args(["--exact", "database_owner::tests::competing_process"])
                .env(CHILD, &id)
                .env_remove("IMPELLER_B5_EXPECT_BUSY");
            if busy {
                cmd.env("IMPELLER_B5_EXPECT_BUSY", "1");
            }
            let result = cmd.output().unwrap();
            assert!(result.status.success(), "{result:?}");
            fs::remove_file(dir.join("checked")).unwrap();
        };
        let owner = Owner::acquire(&dir).unwrap().unwrap();
        probe(true);
        assert!(!owner.path.exists());
        drop(LocalStore::open(&owner.path).unwrap());
        probe(true);
        drop(owner);
        probe(false);
        // The child held its static lock until exit. A stale file must not block startup.
        assert!(Owner::acquire(&dir).unwrap().is_some());
        fs::remove_file(dir.join("impeller.sqlite")).unwrap();
        fs::remove_file(dir.join("impeller.sqlite.lock")).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn future_schema_is_rejected_without_rewriting_the_database() {
        let dir = env::temp_dir().join(format!("impeller-future-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("impeller.sqlite");
        for mode in ["delete", "wal"] {
            let db = rusqlite::Connection::open(&path).unwrap();
            db.pragma_update(None, "journal_mode", mode).unwrap();
            db.execute_batch("CREATE TABLE IF NOT EXISTS future_data(value);
                              INSERT INTO future_data VALUES(42);
                              PRAGMA user_version = 2147483647;")
                .unwrap();
            drop(db);
            let original = fs::read(&path).unwrap();
            assert!(open(&dir).is_err());
            assert!(Owner::acquire(&dir).unwrap().is_some());
            assert!(fs::read(&path).unwrap() == original, "changed {mode} database");
        }
        fs::remove_file(path).unwrap();
        fs::remove_file(dir.join("impeller.sqlite.lock")).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn lock_open_error_never_creates_database() {
        let dir = env::temp_dir().join(format!("impeller-b5-lock-{}", Uuid::new_v4()));
        let lock = dir.join("impeller.sqlite.lock");
        fs::create_dir(&dir).unwrap();
        fs::create_dir(&lock).unwrap();
        assert!(open(&dir).is_err());
        assert!(!dir.join("impeller.sqlite").exists());
        fs::remove_dir(lock).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
