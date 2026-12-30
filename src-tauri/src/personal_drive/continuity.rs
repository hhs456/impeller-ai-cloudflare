use super::*;
use rusqlite::{Connection, OptionalExtension, params};

// Device-local sidecar. Never hold a SQLite transaction over network I/O.
pub(super) struct Continuity(Mutex<Connection>);
impl Continuity {
    pub(super) fn open(db: Connection) -> Result<Self> {
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS drive_pin(
          site TEXT PRIMARY KEY, marker TEXT NOT NULL, first_slot TEXT NOT NULL,
          depth INTEGER NOT NULL, digest TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS drive_prefix(
          site TEXT PRIMARY KEY, data BLOB NOT NULL, checksum BLOB NOT NULL)",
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

const MAX_INDEX: usize = 16 << 20;

impl<T: Transport> Drive<T> {
    // The continuity pin remains authoritative. Never use the index to
    // prove the end of the chain, or when the listing lacks checksums.
    pub(super) fn validated_prefix(&self) -> Result<Option<Chain>> {
        let site = site_id(self.backend, &self.transport, &self.dataset)?;
        let saved = self.pin.0.lock().map_err(|_| Error::Unknown)?.query_row(
            "SELECT data,checksum,depth,digest FROM drive_prefix JOIN drive_pin USING(site)
             WHERE site=? AND marker=? AND first_slot=? AND length(data)<=?",
            params![site, self.binding.marker, self.binding.first, MAX_INDEX],
            |row| Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, Vec<u8>>(1)?,
                row.get::<_, usize>(2)?, row.get::<_, String>(3)?)),
        ).optional().map_err(|_| Error::Unknown)?;
        let Some((data, checksum, depth, digest)) = saved else { return Ok(None) };
        if Sha256::new().chain_update(&site).chain_update(&data).finalize()[..] != checksum {
            return Ok(None);
        }
        let Ok(mut chain) = serde_json::from_slice::<Chain>(&data) else { return Ok(None) };
        if chain.frames.len() != depth || chain.history.len() != depth + 1
            || chain.history.last() != Some(&digest) || !chain.slots.remove(&chain.slot)
        {
            return Ok(None);
        }
        if !api::verify_prefix(&self.transport, &chain.frames)? {
            return Ok(None);
        }
        Ok(Some(chain))
    }

    pub(super) fn save_prefix(&self, chain: &Chain) -> Result<()> {
        if chain.frames.len() < 4 { return Ok(()) }
        let site = site_id(self.backend, &self.transport, &self.dataset)?;
        let data = serde_json::to_vec(chain).map_err(|_| Error::Invalid)?;
        if data.len() > MAX_INDEX { return Ok(()) }
        let checksum = Sha256::new().chain_update(&site).chain_update(&data).finalize();
        self.pin.0.lock().map_err(|_| Error::Unknown)?.execute(
            "INSERT OR REPLACE INTO drive_prefix(site,data,checksum) VALUES(?,?,?)",
            params![site, data, &checksum[..]],
        ).map_err(|_| Error::Unknown)?;
        Ok(())
    }
}
