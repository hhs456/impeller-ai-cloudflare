use rusqlite::{Connection, OpenFlags};
use std::{fs, io, os::windows::fs::MetadataExt, path::Path};

const OLD: &str = "com.impellerai.localfirst";
pub(crate) const CURRENT: &str = "com.tinkerpump.impellerpages";
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn entry(path: &Path) -> Result<Option<fs::Metadata>> {
    match path.symlink_metadata() {
        Ok(m) if m.file_attributes() & 0x400 != 0 => Err("資料遷移不接受重新解析點".into()),
        Ok(m) => Ok(Some(m)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn copy_tree(from: &Path, to: &Path, depth: usize) -> Result<()> {
    let m = entry(from)?.ok_or("遷移期間來源消失")?;
    if m.is_dir() && depth < 8 {
        fs::create_dir(to)?;
        for child in fs::read_dir(from)? {
            let child = child?;
            copy_tree(&child.path(), &to.join(child.file_name()), depth + 1)?;
        }
    } else if m.is_file() {
        let mut out = fs::File::create_new(to)?;
        if io::copy(&mut fs::File::open(from)?, &mut out)? != m.len() {
            return Err("資料複製不完整".into());
        }
        out.sync_all()?;
    } else {
        return Err("無法辨識舊資料目錄結構".into());
    }
    Ok(())
}

// Check the copy, including committed WAL frames. Never open the original with SQLite.
fn database(old: &Path, stage: &Path, name: &str) -> Result<()> {
    for suffix in ["", "-wal", "-journal"] {
        let file = format!("{name}{suffix}");
        if entry(&old.join(&file))?.is_some() {
            copy_tree(&old.join(&file), &stage.join(file), 0)?;
        }
    }
    let path = stage.join(name);
    if fs::metadata(&path)?.len() == 0 {
        return Err("舊資料庫為空，停止遷移".into());
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let status: String = db.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    if status != "ok" {
        return Err("遷移副本完整性檢查失敗".into());
    }
    if name == "impeller.sqlite" {
        db.prepare("SELECT 1 FROM workspaces, notes, conversations, messages LIMIT 0")?;
    }
    db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
    db.close().map_err(|(_, e)| e)?;
    Ok(())
}

pub(crate) fn prepare(target: &Path, local: &Path) -> Result<()> {
    if target.file_name() != Some(CURRENT.as_ref()) || local.file_name() != Some(CURRENT.as_ref()) {
        return Err("非預期的應用程式資料路徑".into());
    }
    let old = target.with_file_name(OLD);
    if entry(target)?.is_some() {
        // An interrupted restore belongs to the current profile, even without a live DB.
        if entry(&target.join("restore.pending"))?.is_some() {
            return Ok(());
        }
        if let Some(main) = entry(&target.join("impeller.sqlite"))? {
            if !main.is_file() || main.len() == 0 {
                return Err("新版資料庫異常，請先確認備份".into());
            }
            return Ok(());
        }
        if entry(&old)?.is_some() {
            return Err("新版資料目錄已存在但缺少主庫，請先確認備份".into());
        }
    }
    if entry(&old)?.is_none() {
        return Ok(());
    }
    entry(&old.join("impeller.sqlite.lock"))?;
    let _lock = super::Owner::acquire(&old)?.ok_or("請先結束舊版 Impeller AI 再重新啟動")?;
    if entry(&old.join("restore.pending"))?.is_some()
        || entry(&old.join("impeller.sqlite"))?.is_none()
    {
        return Err("舊版資料尚未就緒，請先以舊版檢查還原狀態".into());
    }
    // Unique sibling staging keeps interrupted copies invisible to the next launch.
    let stage = target.with_file_name(format!("{CURRENT}.migration-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&stage)?;
    let result = (|| -> Result<()> {
        database(&old, &stage, "impeller.sqlite")?;
        if entry(&old.join("drive-sites.sqlite"))?.is_some() {
            database(&old, &stage, "drive-sites.sqlite")?;
        }
        for name in ["files", "recovery", "window-size.json"] {
            if entry(&old.join(name))?.is_some() {
                copy_tree(&old.join(name), &stage.join(name), 0)?;
            }
        }
        // WebView data and model caches stay out of the transfer.
        let old_local = local.with_file_name(OLD);
        if entry(&old_local)?.is_some() && entry(&old_local.join("ai-services.sqlite"))?.is_some() {
            entry(local)?;
            fs::create_dir_all(local)?;
            let ai = local.join("ai-services.sqlite");
            if entry(&ai)?.is_none() {
                let tmp = local.join(format!("migration-{}", uuid::Uuid::new_v4()));
                fs::create_dir(&tmp)?;
                let publish = database(&old_local, &tmp, "ai-services.sqlite")
                    .and_then(|_| Ok(fs::hard_link(tmp.join("ai-services.sqlite"), &ai)?));
                let _ = fs::remove_dir_all(tmp);
                publish?;
            }
        }
        fs::rename(&stage, target)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&stage);
    }
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    struct Profile(std::path::PathBuf);
    impl Drop for Profile {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn run(check: impl FnOnce(&Path, &Path, &Path)) {
        let root = Profile(std::env::temp_dir().join(uuid::Uuid::new_v4().to_string()));
        let target = root.0.join("roaming").join(CURRENT);
        let local = root.0.join("local").join(CURRENT);
        let old = target.with_file_name(OLD);
        fs::create_dir_all(&old).unwrap();
        Connection::open(old.join("impeller.sqlite")).unwrap().execute_batch(
            "CREATE TABLE notes(id); INSERT INTO notes VALUES(42);
             CREATE TABLE workspaces(id); CREATE TABLE conversations(id); CREATE TABLE messages(id);"
        ).unwrap();
        check(&old, &target, &local);
    }

    #[test]
    fn preserves_original_and_never_overwrites_new_data() {
        run(|old, new, local| {
            let src = old.join("impeller.sqlite");
            let original = fs::read(&src).unwrap();
            fs::create_dir(old.join("files")).unwrap();
            fs::write(old.join("files/test"), b"data").unwrap();
            fs::copy(&src, old.join("drive-sites.sqlite")).unwrap();
            fs::create_dir_all(local.with_file_name(OLD)).unwrap();
            fs::copy(&src, local.with_file_name(OLD).join("ai-services.sqlite")).unwrap();
            prepare(new, local).unwrap();
            assert_eq!(fs::read(new.join("files/test")).unwrap(), b"data");
            for path in [
                new.join("impeller.sqlite"),
                new.join("drive-sites.sqlite"),
                local.join("ai-services.sqlite"),
            ] {
                let db = Connection::open(path).unwrap();
                assert_eq!(
                    db.query_row("SELECT id FROM notes", [], |r| r.get::<_, i32>(0))
                        .unwrap(),
                    42
                );
            }
            fs::write(new.join("files/test"), b"new").unwrap();
            prepare(new, local).unwrap();
            assert_eq!(fs::read(new.join("files/test")).unwrap(), b"new");
            assert_eq!(fs::read(src).unwrap(), original);
        });
    }

    #[test]
    fn refuses_busy_pending_and_corrupt_sources() {
        run(|old, new, local| {
            let lock = super::super::Owner::acquire(old).unwrap().unwrap();
            assert!(prepare(new, local).is_err());
            drop(lock);
            fs::write(old.join("restore.pending"), b"x").unwrap();
            assert!(prepare(new, local).is_err());
            fs::remove_file(old.join("restore.pending")).unwrap();
            fs::write(old.join("impeller.sqlite"), b"broken").unwrap();
            assert!(prepare(new, local).is_err());
            assert!(!new.exists());
            assert_eq!(fs::read(old.join("impeller.sqlite")).unwrap(), b"broken");
        });
    }

    #[test]
    fn current_recovery_takes_priority_over_old_profile() {
        run(|_, new, local| {
            fs::create_dir(new).unwrap();
            assert!(prepare(new, local).is_err());
            fs::write(new.join("restore.pending"), b"pending").unwrap();
            prepare(new, local).unwrap();
            assert!(!new.join("impeller.sqlite").exists());
        });
    }

    #[test]
    fn includes_committed_wal_data() {
        run(|old, new, local| {
            let db = Connection::open(old.join("impeller.sqlite")).unwrap();
            db.execute_batch("PRAGMA journal_mode=WAL; UPDATE notes SET id=99")
                .unwrap();
            prepare(new, local).unwrap();
            let copy = Connection::open(new.join("impeller.sqlite")).unwrap();
            assert_eq!(
                copy.query_row("SELECT id FROM notes", [], |r| r.get::<_, i32>(0))
                    .unwrap(),
                99
            );
        });
    }
}
