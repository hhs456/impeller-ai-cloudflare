use super::{Connection, LocalStore};

// Presence is enough to deny access. No WebView preference grants permission.
pub(super) fn restore_offline(db: &Connection) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM local_meta WHERE key='restore_offline')",
        [],
        |r| r.get(0),
    )
}

impl LocalStore {
    pub(crate) fn restore_offline(&self) -> Result<bool, &'static str> {
        let db = self.connection.lock().map_err(|_| "database_offline")?;
        restore_offline(&db).map_err(|_| "database_offline")
    }

    pub(crate) fn require_remote_access(&self) -> Result<(), &'static str> {
        if self.restore_offline()? {
            return Err("restore_offline");
        }
        Ok(())
    }
}
