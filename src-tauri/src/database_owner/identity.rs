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

// Sideloaded packages only. Store identity requires separate verification.
const PERSONAL: &str = "TinkerPump.ImpellerPages_1rc1yv2gqyg3j";
fn shared_family(family: &str) -> bool {
    family.eq_ignore_ascii_case(PERSONAL) || family.eq_ignore_ascii_case(SHARED_PROBE)
}
const PRIVATE_PROBE: &str = "TinkerPump.ImpellerPages.Probe_gm0wymdzv7h7j";
const SHARED_PROBE: &str = "TinkerPump.ImpellerPages.SharedProbe_gm0wymdzv7h7j";

fn process_sid() -> Result<String> {
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::{
            Authorization::ConvertSidToStringSidA, GetTokenInformation, TOKEN_USER, TokenUser,
        },
    };
    // GetCurrentProcessToken() pseudo-handle. The aligned buffer holds TOKEN_USER and its SID.
    let mut buffer = [0usize; 32];
    let mut size = 0;
    let mut ptr = std::ptr::null_mut();
    unsafe {
        if GetTokenInformation(
            -4isize as _,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            std::mem::size_of_val(&buffer) as u32,
            &mut size,
        ) == 0
        {
            return Err(io::Error::last_os_error().into());
        }
        let user = &*buffer.as_ptr().cast::<TOKEN_USER>();
        if ConvertSidToStringSidA(user.User.Sid, &mut ptr) == 0 {
            return Err(io::Error::last_os_error().into());
        }
        let sid = std::ffi::CStr::from_ptr(ptr.cast()).to_owned();
        LocalFree(ptr.cast());
        Ok(sid.into_string()?)
    }
}

fn wp_cache(path: &Path, sid: &str, package: &str) -> bool {
    let Some(raw) = path.to_str() else {
        return false;
    };
    let raw = raw.strip_prefix(r"\\?\").unwrap_or(raw);
    let Some(rest) = raw.get(1..) else {
        return false;
    };
    raw.as_bytes()[0].is_ascii_alphabetic()
        && rest.eq_ignore_ascii_case(&format!(
            r":\WpSystem\{sid}\AppData\Local\Packages\{package}\LocalCache"
        ))
}

// Windows can relocate LocalCache to a different app volume. Only allow the
// current user's exact package cache, and check both link and final destination.
fn cache_exists(path: &Path, package: &str) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.file_attributes() & 0x410 == 0x410 => {
            let sid = process_sid()?;
            if !wp_cache(&fs::read_link(path)?, &sid, package)
                || !wp_cache(&fs::canonicalize(path)?, &sid, package)
                || !fs::metadata(path)?.is_dir()
            {
                return Err("無法確認 MSIX 快取目錄".into());
            }
            Ok(true)
        }
        Ok(m) if m.file_attributes() & 0x400 == 0 && m.is_dir() => Ok(true),
        Ok(_) => Err("非預期的 MSIX 快取目錄".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn private_data(local: &Path, family: &str) -> Result<bool> {
    if !shared_family(family) {
        return Ok(false);
    }
    let root = local.parent().ok_or("無法確認本機資料位置")?;
    let roaming = [
        "impeller.sqlite",
        "impeller.sqlite-wal",
        "impeller.sqlite-journal",
        "restore.pending",
        "files",
        "recovery",
        "drive-sites.sqlite",
    ];
    let ai = [
        "ai-services.sqlite",
        "ai-services.sqlite-wal",
        "ai-services.sqlite-journal",
    ];
    for package in [PRIVATE_PROBE, SHARED_PROBE, PERSONAL] {
        'folder: for (folder, markers) in [("Roaming", &roaming[..]), ("Local", &ai[..])] {
            let mut dir = root.to_owned();
            for component in ["Packages", package, "LocalCache", folder, CURRENT] {
                dir.push(component);
                let exists = if component == "LocalCache" {
                    cache_exists(&dir, package)?
                } else {
                    entry(&dir)?.is_some()
                };
                if !exists {
                    continue 'folder;
                }
            }
            for name in markers {
                if entry(&dir.join(name))?.is_some() {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

pub(crate) fn prepare_windows(target: &Path, local: &Path) -> Result<bool> {
    use windows_sys::Win32::{
        Foundation::{APPMODEL_ERROR_NO_PACKAGE, ERROR_SUCCESS},
        Storage::Packaging::Appx::GetCurrentPackageFamilyName,
        UI::WindowsAndMessaging::{MB_ICONWARNING, MB_OK, MessageBoxW},
    };
    let mut name = [0u16; 256];
    let mut size = name.len() as u32;
    // Windows returns the UTF-16 character count including the terminator.
    match unsafe { GetCurrentPackageFamilyName(&mut size, name.as_mut_ptr()) } {
        APPMODEL_ERROR_NO_PACKAGE => return prepare(target, local, false).map(|_| true),
        ERROR_SUCCESS if (2..=name.len() as u32).contains(&size) => {}
        code => return Err(io::Error::from_raw_os_error(code as i32).into()),
    }
    let family = String::from_utf16(&name[..size as usize - 1])?;
    let message = match private_data(local, &family) {
        Ok(false) => {
            return prepare(target, local, shared_family(&family)).map(|_| true);
        }
        Ok(true) => windows_sys::w!(
            "偵測到 MSIX 私有資料，已停止開啟共用資料庫。請保留原安裝，分別從原版匯出備份並核對內容。AI 連線與裝置憑證不在備份內。請勿解除安裝、重設或直接覆蓋資料。"
        ),
        Err(_) => windows_sys::w!(
            "無法確認 MSIX 私有資料是否存在。請確認資料夾權限與備份，暫勿移除或重設應用程式。"
        ),
    };
    // Both strings are static and remain valid for the entire modal call.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            message,
            windows_sys::w!("Impeller Pages 資料保護"),
            MB_OK | MB_ICONWARNING,
        );
    }
    Ok(false)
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

fn prepare(target: &Path, local: &Path, shared: bool) -> Result<()> {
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
        if entry(&old)?.is_some() && (!shared || fs::read_dir(target)?.next().is_some()) {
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
    // Windows may pre-create the excluded directory. A sibling would be redirected
    // into LocalCache. Keep staging on the same volume and publish the DB last.
    let _target_owner = if shared {
        fs::create_dir_all(target)?;
        if fs::read_dir(target)?.next().is_some() {
            return Err("目標目錄已有資料，停止遷移".into());
        }
        Some(super::Owner::acquire(target)?.ok_or("新版資料庫使用中")?)
    } else {
        None
    };
    let staging_name = format!("{CURRENT}.migration-{}", uuid::Uuid::new_v4());
    let stage = if shared {
        target.join(staging_name)
    } else {
        target.with_file_name(staging_name)
    };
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
        if shared {
            // Never replace files. An incomplete publication leaves a nonempty
            // directory without a main DB, so the next launch stops for review.
            for item in fs::read_dir(&stage)? {
                let item = item?;
                if item.file_name() != "impeller.sqlite" {
                    crate::local_db::move_without_replace(
                        &item.path(),
                        &target.join(item.file_name()),
                    )?;
                }
            }
            crate::local_db::move_without_replace(
                &stage.join("impeller.sqlite"),
                &target.join("impeller.sqlite"),
            )?;
            let _ = fs::remove_dir(&stage);
        } else {
            fs::rename(&stage, target)?;
        }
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
    #[test]
    fn relocated_cache_is_scoped_to_user_and_package() {
        let sid = process_sid().unwrap();
        assert!(sid.starts_with("S-1-"));
        let dest = format!(r"D:\WpSystem\{sid}\AppData\Local\Packages\{PERSONAL}\LocalCache");
        assert!(wp_cache(Path::new(&dest), &sid, PERSONAL));
        assert!(wp_cache(Path::new(&format!(r"\\?\{dest}")), &sid, PERSONAL));
        assert!(!wp_cache(Path::new(&dest), "S-1-0-0", PERSONAL));
        assert!(!wp_cache(Path::new(&dest), &sid, PRIVATE_PROBE));
        assert!(!wp_cache(&Path::new(&dest).join("other"), &sid, PERSONAL));
    }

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
    fn shared_probe_accepts_only_empty_precreated_targets() {
        run(|old, new, local| {
            let original = fs::read(old.join("impeller.sqlite")).unwrap();
            fs::create_dir_all(new).unwrap();
            assert!(prepare(new, local, false).is_err());
            fs::create_dir(old.join("files")).unwrap();
            fs::write(old.join("files/item"), b"attachment").unwrap();
            prepare(new, local, true).unwrap();
            assert_eq!(fs::read(new.join("files/item")).unwrap(), b"attachment");
            assert_eq!(fs::read(old.join("impeller.sqlite")).unwrap(), original);
            prepare(new, local, true).unwrap();
            assert!(super::super::Owner::acquire(new).unwrap().is_some());
        });
        run(|_, new, local| {
            fs::create_dir_all(new).unwrap();
            fs::write(new.join("files"), b"existing").unwrap();
            assert!(prepare(new, local, true).is_err());
            assert_eq!(fs::read(new.join("files")).unwrap(), b"existing");
            assert!(!new.join("impeller.sqlite").exists());
        });
    }
    #[test]
    fn private_ai_metadata_blocks_shared_packages() {
        run(|_, target, local| {
            for family in [PRIVATE_PROBE, SHARED_PROBE, PERSONAL] {
                let dir = local
                    .parent()
                    .unwrap()
                    .join("Packages")
                    .join(family)
                    .join("LocalCache/Local")
                    .join(CURRENT);
                fs::create_dir_all(&dir).unwrap();
                assert!(!private_data(local, SHARED_PROBE).unwrap());
                for suffix in ["", "-wal", "-journal"] {
                    let path = dir.join(format!("ai-services.sqlite{suffix}"));
                    fs::write(&path, b"private-account").unwrap();
                    assert!(private_data(local, SHARED_PROBE).unwrap());
                    assert!(private_data(local, PERSONAL).unwrap());
                    assert!(!private_data(local, PRIVATE_PROBE).unwrap());
                    assert_eq!(fs::read(&path).unwrap(), b"private-account");
                    fs::remove_file(path).unwrap();
                }
            }
            assert!(!target.exists());
            assert!(!local.exists());
        });
    }
    #[test]
    fn shared_probe_checks_private_data_without_touching_either_database() {
        run(|_, target, local| {
            assert!(!private_data(local, SHARED_PROBE).unwrap());
            for family in [PRIVATE_PROBE, SHARED_PROBE, PERSONAL] {
                let private = local
                    .parent()
                    .unwrap()
                    .join("Packages")
                    .join(family)
                    .join("LocalCache/Roaming")
                    .join(CURRENT);
                fs::create_dir_all(&private).unwrap();
                fs::write(private.join("window-size.json"), b"{}").unwrap();
                assert!(!private_data(local, SHARED_PROBE).unwrap());
                for marker in ["restore.pending", "impeller.sqlite-wal", "impeller.sqlite"] {
                    let path = private.join(marker);
                    fs::write(&path, b"private").unwrap();
                    assert!(private_data(local, SHARED_PROBE).unwrap());
                    assert!(private_data(local, PERSONAL).unwrap());
                    assert!(!private_data(local, PRIVATE_PROBE).unwrap());
                    assert_eq!(fs::read(&path).unwrap(), b"private");
                    fs::remove_file(path).unwrap();
                }
            }
            assert!(!target.exists());
            fs::create_dir_all(target).unwrap();
            let live = target.join("impeller.sqlite");
            fs::write(&live, b"shared").unwrap();
            let files = local
                .parent()
                .unwrap()
                .join("Packages")
                .join(PRIVATE_PROBE)
                .join("LocalCache/Roaming")
                .join(CURRENT)
                .join("files");
            fs::create_dir(&files).unwrap();
            assert!(private_data(local, SHARED_PROBE).unwrap());
            assert_eq!(fs::read(live).unwrap(), b"shared");
        });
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
            prepare(new, local, false).unwrap();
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
            prepare(new, local, false).unwrap();
            assert_eq!(fs::read(new.join("files/test")).unwrap(), b"new");
            assert_eq!(fs::read(src).unwrap(), original);
        });
    }

    #[test]
    fn refuses_busy_pending_and_corrupt_sources() {
        run(|old, new, local| {
            let lock = super::super::Owner::acquire(old).unwrap().unwrap();
            assert!(prepare(new, local, false).is_err());
            drop(lock);
            fs::write(old.join("restore.pending"), b"x").unwrap();
            assert!(prepare(new, local, false).is_err());
            fs::remove_file(old.join("restore.pending")).unwrap();
            fs::write(old.join("impeller.sqlite"), b"broken").unwrap();
            assert!(prepare(new, local, false).is_err());
            assert!(!new.exists());
            assert_eq!(fs::read(old.join("impeller.sqlite")).unwrap(), b"broken");
        });
    }

    #[test]
    fn current_recovery_takes_priority_over_old_profile() {
        run(|_, new, local| {
            fs::create_dir(new).unwrap();
            assert!(prepare(new, local, false).is_err());
            fs::write(new.join("restore.pending"), b"pending").unwrap();
            prepare(new, local, false).unwrap();
            assert!(!new.join("impeller.sqlite").exists());
        });
    }

    #[test]
    fn includes_committed_wal_data() {
        run(|old, new, local| {
            let db = Connection::open(old.join("impeller.sqlite")).unwrap();
            db.execute_batch("PRAGMA journal_mode=WAL; UPDATE notes SET id=99")
                .unwrap();
            prepare(new, local, false).unwrap();
            let copy = Connection::open(new.join("impeller.sqlite")).unwrap();
            assert_eq!(
                copy.query_row("SELECT id FROM notes", [], |r| r.get::<_, i32>(0))
                    .unwrap(),
                99
            );
        });
    }
}
