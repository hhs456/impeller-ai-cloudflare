use super::*;
use rusqlite::{Connection, OptionalExtension, params};

// Device-local sidecar. Never hold a SQLite transaction over network I/O.
pub(super) struct Continuity(Mutex<Connection>);
impl Continuity {
    pub(super) fn open(db: Connection) -> Result<Self> {
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS drive_pin(
          site TEXT PRIMARY KEY, marker TEXT NOT NULL, first_slot TEXT NOT NULL,
          depth INTEGER NOT NULL, digest TEXT NOT NULL)",
        )
        .map_err(|_| Error::Unknown)?;
        Ok(Self(Mutex::new(db)))
    }
    pub(super) fn known(&self, site: &str) -> Result<bool> {
        self.0
            .lock()
            .map_err(|_| Error::Unknown)?
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM drive_pin WHERE site=?)",
                [site],
                |row| row.get(0),
            )
            .map_err(|_| Error::Unknown)
    }
    fn observe(&self, site: &str, b: &Binding, history: &[String]) -> rusqlite::Result<bool> {
        let mut db = self.0.lock().map_err(|_| rusqlite::Error::InvalidQuery)?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let old = tx
            .query_row(
                "SELECT marker,first_slot,depth,digest FROM drive_pin WHERE site=?",
                [site],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, usize>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                },
            )
            .optional()?;
        if let Some((marker, first, depth, digest)) = old {
            if marker != b.marker || first != b.first || history.get(depth) != Some(&digest) {
                return Ok(false);
            }
            if history.len() == depth + 1 {
                return Ok(true);
            }
        }
        tx.execute(
            "INSERT OR REPLACE INTO drive_pin VALUES(?,?,?,?,?)",
            params![site, b.marker, b.first, history.len() - 1, history.last()],
        )?;
        tx.commit()?;
        Ok(true)
    }
}
impl<T: Transport> Drive<T> {
    pub(super) fn remember(&self, history: &[String]) -> Result<()> {
        let site = site_id(self.backend, &self.transport, &self.dataset)?;
        if self
            .pin
            .observe(&site, &self.binding, history)
            .map_err(|_| Error::Unknown)?
        {
            Ok(())
        } else {
            Err(Error::Invalid)
        }
    }
}
pub(super) fn site_id(backend: Backend, t: &impl Transport, ds: &str) -> Result<String> {
    if t.account().is_empty() || !valid_id(ds) {
        return Err(Error::Invalid);
    }
    let service = match backend {
        Backend::Google => "google",
        Backend::OneDrive => "onedrive",
    };
    Ok(format!(
        "{:x}",
        Sha256::digest(
            serde_json::json!(["impeller-drive", 1, service, t.account(), ds]).to_string()
        )
    ))
}
