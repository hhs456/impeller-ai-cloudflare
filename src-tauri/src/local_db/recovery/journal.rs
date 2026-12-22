use super::*;
use crate::local_db::lifecycle::reopen;
use uuid::Uuid;

#[cfg(test)]
mod tests;

const PENDING: &str = "restore.pending";

fn pending(live: &Path) -> Result<bool> {
    match live.with_file_name(PENDING).symlink_metadata() {
        Ok(meta) if meta.is_file() => Ok(true),
        Ok(_) => Err("invalid restore marker".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

// Only a native, sealed candidate may enter here. No path comes from IPC.
// Recovery never follows a path from the marker: resolve the exact point by name.
fn prepare(live: &Path, point: &Path) -> Result<()> {
    if pending(live)? {
        return Err("unfinished restore".into());
    }
    let (_, hash, _) = points(&live.with_file_name("recovery"))?
        .into_iter()
        .find(|p| p.2 == point)
        .ok_or("unknown recovery point")?;
    verify(point, &hash)?;
    verify(live, &hash)?;
    let name = point
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("invalid point name")?;
    let record = format!("v1 {name}");
    let temp = live.with_file_name(format!("{}.part", Uuid::new_v4()));
    let mut file = File::create_new(&temp)?;
    let result = (|| -> Result<()> {
        write!(file, "{record} {:x}", Sha256::digest(record.as_bytes()))?;
        file.sync_all()?;
        drop(file);
        publish_file(&temp, &live.with_file_name(PENDING))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

// The marker remains authoritative until the actual connection is ready.
// A durable rename records completion before any new writes are admitted.
fn finish(live: &Path) -> Result<()> {
    let done = live.with_file_name(format!("{}.done", Uuid::new_v4()));
    publish_file(&live.with_file_name(PENDING), &done)?;
    let _ = fs::remove_file(done);
    Ok(())
}

fn rollback(live: &Path) -> Result<()> {
    let mut text = String::new();
    File::open(live.with_file_name(PENDING))?
        .take(257)
        .read_to_string(&mut text)?;
    let (record, checksum) = text.rsplit_once(' ').ok_or("invalid restore marker")?;
    if text.len() > 256 || format!("{:x}", Sha256::digest(record.as_bytes())) != checksum {
        return Err("damaged restore marker".into());
    }
    let name = record
        .strip_prefix("v1 ")
        .ok_or("unknown restore version")?;
    let dir = live.with_file_name("recovery");
    if !dir.symlink_metadata()?.is_dir() {
        return Err("invalid recovery directory".into());
    }
    let (_, hash, point) = points(&dir)?
        .into_iter()
        .find(|p| p.2.file_name().and_then(|s| s.to_str()) == Some(name))
        .ok_or("missing recovery point")?;
    verify(&point, &hash)?;
    // A crash during a read-only startup probe can leave an empty WAL and SHM.
    // Never replay a candidate's frames into the original database.
    let sidecar = |suffix: &str| {
        let mut path = live.as_os_str().to_owned();
        path.push(suffix);
        PathBuf::from(path)
    };
    for path in [sidecar("-journal"), sidecar("-wal")] {
        if path.try_exists()? {
            let meta = path.symlink_metadata()?;
            if !meta.is_file() || meta.len() != 0 {
                return Err("unexpected restore journal".into());
            }
            fs::remove_file(path)?;
        }
    }
    let shm = sidecar("-shm");
    if shm.try_exists()? {
        fs::remove_file(shm)?;
    }
    no_sidecars(live)?;
    if live.try_exists()? {
        standalone(live)?;
        if copy_and_hash(File::open(live)?, io::sink())? == hash {
            return Ok(());
        }
    }
    let temp = live.with_file_name(format!("{}.part", Uuid::new_v4()));
    let mut file = File::create_new(&temp)?;
    let result = (|| -> Result<()> {
        copy_and_hash(File::open(&point)?, &mut file)?;
        file.sync_all()?;
        drop(file);
        verify(&temp, &hash)?;
        move_file(&temp, live, true)?;
        verify(live, &hash)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

pub(in crate::local_db) fn resume(live: &Path, commit: bool) -> Result<(Connection, bool)> {
    let active = pending(live)?;
    if active && !commit {
        rollback(live)?;
    }
    let db = reopen(live)?;
    if active {
        finish(live)?;
    }
    Ok((db, active && commit))
}

// Change the SQLite file format only on the disposable candidate. An interrupted
// WAL transition can leave a rollback journal, which must never belong to live.
fn seal_candidate(path: &Path) -> Result<String> {
    standalone(path)?;
    reopen(path)?.close().map_err(|(_, error)| error)?;
    standalone(path)?;
    let mut header = [0; 20];
    File::open(path)?.read_exact(&mut header)?;
    // SQLite file header write/read versions must both persist as WAL (2).
    if header[18..20] != [2, 2] {
        return Err("candidate did not persist WAL mode".into());
    }
    let hash = copy_and_hash(File::open(path)?, io::sink())?;
    verify(path, &hash)?;
    File::options().write(true).open(path)?.sync_all()?;
    Ok(hash)
}

impl LocalStore {
    pub(crate) fn open_after_lock(path: &Path) -> Result<Self> {
        if !pending(path)? {
            return Ok(Self::open(path)?);
        }
        let (db, _) = resume(path, false)?;
        Ok(Self {
            connection: crate::local_db::lifecycle::LiveConnection::new(path, db),
            semantic_index: tokio::sync::Mutex::new(()),
        })
    }

    // B5's native staging step supplies a private file in the live directory.
    pub(in crate::local_db) fn install_sealed(
        &self,
        candidate: &Path,
    ) -> std::result::Result<(), MaintenanceError<Box<dyn std::error::Error + Send + Sync>>> {
        if candidate.parent() != self.connection.path().parent()
            || candidate.extension().and_then(|s| s.to_str()) != Some("candidate")
        {
            return Err(MaintenanceError::Operation(
                "invalid candidate location".into(),
            ));
        }
        let hash = seal_candidate(candidate).map_err(MaintenanceError::Operation)?;
        self.with_recovery_point(|live, point| {
            prepare(live, point)?;
            move_file(candidate, live, true)?;
            verify(live, &hash)
        })
    }
}
