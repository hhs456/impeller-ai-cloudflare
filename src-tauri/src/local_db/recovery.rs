use super::{LocalStore, lifecycle::MaintenanceError};
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

pub(super) mod journal;
#[cfg(test)]
mod tests;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const KEEP: usize = 3;

impl LocalStore {
    // Keep the same exclusive interval through the future replacement.
    pub(super) fn with_recovery_point(
        &self,
        action: impl FnOnce(&Path, &Path) -> Result<()>,
    ) -> std::result::Result<(), MaintenanceError<Box<dyn std::error::Error + Send + Sync>>> {
        self.with_closed_database(|live| {
            let point = create(live, |src, dst| copy_and_hash(src, dst))?;
            action(live, &point)
        })
    }
}

fn copy_and_hash(mut input: File, mut output: impl Write) -> io::Result<String> {
    let mut hash = Sha256::new();
    let mut buf = vec![0; 64 * 1024];
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 {
            break;
        }
        output.write_all(&buf[..n])?;
        hash.update(&buf[..n]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn standalone(path: &Path) -> Result<()> {
    if !path.symlink_metadata()?.is_file() {
        return Err("expected regular database file".into());
    }
    no_sidecars(path)
}

fn no_sidecars(path: &Path) -> Result<()> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut sidecar = path.as_os_str().to_owned();
        sidecar.push(suffix);
        if Path::new(&sidecar).try_exists()? {
            return Err("database sidecar present".into());
        }
    }
    Ok(())
}

fn verify(path: &Path, digest: &str) -> Result<()> {
    standalone(path)?;
    if copy_and_hash(File::open(path)?, io::sink())? != digest {
        return Err("recovery digest mismatch".into());
    }
    // The file is sealed and has no sidecars. Do not create WAL/SHM during validation.
    let mut url = tauri::Url::from_file_path(path).map_err(|_| "invalid recovery path")?;
    url.set_query(Some("immutable=1"));
    let db = Connection::open_with_flags(
        url.as_str(),
        OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    if db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? != 12
        || db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? != "ok"
        || db.prepare("PRAGMA foreign_key_check")?.exists([])?
    {
        return Err("invalid recovery database".into());
    }
    db.close().map_err(|(_, err)| err)?;
    Ok(())
}

fn points(dir: &Path) -> Result<Vec<(u64, String, PathBuf)>> {
    let mut found = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some((seq, hash)) = name
            .to_str()
            .and_then(|s| s.strip_suffix(".sqlite"))
            .and_then(|s| s.split_once('-'))
        else {
            continue;
        };
        if seq.len() == 20
            && seq.bytes().all(|b| b.is_ascii_digit())
            && hash.len() == 64
            && hash
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            && entry.file_type()?.is_file()
        {
            found.push((seq.parse()?, hash.to_owned(), entry.path()));
        }
    }
    found.sort_by_key(|item| std::cmp::Reverse(item.0));
    Ok(found)
}

fn create(
    live: &Path,
    copy: impl FnOnce(File, &mut File) -> io::Result<String>,
) -> Result<PathBuf> {
    standalone(live)?;
    let dir = live.with_file_name("recovery");
    match fs::create_dir(&dir) {
        Ok(()) => {
            #[cfg(unix)]
            File::open(dir.parent().ok_or("missing parent")?)?.sync_all()?;
        }
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists && dir.symlink_metadata()?.is_dir() => {}
        Err(e) => return Err(e.into()),
    }
    let previous = points(&dir)?;
    let next = previous
        .first()
        .map_or(0, |p| p.0)
        .checked_add(1)
        .ok_or("sequence exhausted")?;
    let temp = dir.join(format!("{}.part", uuid::Uuid::new_v4()));
    let mut output = File::create_new(&temp)?;
    let publish = (|| -> Result<PathBuf> {
        let hash = copy(File::open(live)?, &mut output)?;
        output.sync_all()?;
        drop(output);
        standalone(live)?;
        verify(&temp, &hash)?;
        let point = dir.join(format!("{next:020}-{hash}.sqlite"));
        publish_file(&temp, &point)?;
        Ok(point)
    })();
    if publish.is_err() {
        let _ = fs::remove_file(&temp);
    }
    let point = publish?;
    // Only prune verified old points once three newer intact copies exist.
    let mut valid = 1;
    for (_, hash, path) in previous {
        if verify(&path, &hash).is_ok() {
            if valid >= KEEP {
                fs::remove_file(path)?;
            }
            valid += 1;
        }
    }
    Ok(point)
}

fn publish_file(temp: &Path, point: &Path) -> io::Result<()> {
    move_file(temp, point, false)
}

#[cfg(unix)]
fn move_file(temp: &Path, point: &Path, replace: bool) -> io::Result<()> {
    if !replace && point.try_exists()? {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    fs::rename(temp, point)?;
    File::open(point.parent().unwrap())?.sync_all()
}

#[cfg(windows)]
pub(super) fn move_file(temp: &Path, point: &Path, replace: bool) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
    };
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let from = wide(temp);
    let to = wide(point);
    let flags = MOVEFILE_WRITE_THROUGH
        | if replace {
            MOVEFILE_REPLACE_EXISTING
        } else {
            0
        };
    // SAFETY: both paths remain NUL-terminated and live throughout the call.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), flags) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
