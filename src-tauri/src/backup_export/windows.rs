use super::*;
use std::{
    ffi::OsString,
    fs::{self, File},
    os::windows::ffi::{OsStrExt, OsStringExt},
    path::PathBuf,
};
use windows_sys::Win32::{Storage::FileSystem::MoveFileW, UI::Controls::Dialogs::*};

fn choose(owner: usize, attachment: Option<&str>) -> io::Result<Option<PathBuf>> {
    let mut name = vec![0u16; 32768];
    let initial = attachment
        .map(str::to_owned)
        .unwrap_or_else(|| format!("Impeller-{}.jsonl", uuid::Uuid::new_v4()));
    for (slot, c) in name.iter_mut().zip(initial.encode_utf16()) {
        *slot = c;
    }
    let mut dialog = OPENFILENAMEW {
        lStructSize: size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner as _,
        lpstrFilter: if attachment.is_some() {
            windows_sys::w!("All files\0*.*\0")
        } else {
            windows_sys::w!("Impeller backup (*.jsonl)\0*.jsonl\0")
        },
        lpstrDefExt: if attachment.is_some() {
            std::ptr::null()
        } else {
            windows_sys::w!("jsonl")
        },
        lpstrFile: name.as_mut_ptr(),
        nMaxFile: name.len() as u32,
        Flags: OFN_EXPLORER
            | OFN_PATHMUSTEXIST
            | OFN_NOCHANGEDIR
            | OFN_NOREADONLYRETURN
            | OFN_NOTESTFILECREATE,
        ..Default::default()
    };
    // All pointers remain live for the modal call. Zero with no extended error is cancellation.
    if unsafe { GetSaveFileNameW(&mut dialog) } == 0 {
        return if unsafe { CommDlgExtendedError() } == 0 {
            Ok(None)
        } else {
            Err(io::Error::other("dialog"))
        };
    }
    let end = name
        .iter()
        .position(|&c| c == 0)
        .ok_or(io::ErrorKind::InvalidInput)?;
    Ok(Some(OsString::from_wide(&name[..end]).into()))
}

pub(super) fn save(owner: usize, source: &Path) -> io::Result<bool> {
    publish(choose(owner, None)?, |file| stream(source, file))
}

pub(super) fn attachment(owner: usize, name: &str, bytes: &[u8]) -> io::Result<bool> {
    publish(choose(owner, Some(name))?, |file| file.write_all(bytes))
}
fn publish(
    destination: Option<PathBuf>,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> io::Result<bool> {
    let Some(path) = destination else {
        return Ok(false);
    };
    if path.try_exists()? {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    if path
        .file_name()
        .is_none_or(|s| s.to_string_lossy().contains(':'))
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let part = path.with_file_name(format!(".impeller-{}.part", uuid::Uuid::new_v4()));
    let mut file = File::create_new(&part)?;
    let result = write(&mut file).and_then(|_| file.sync_all());
    drop(file);
    let result = result.and_then(|_| {
        let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
        let from = wide(&part);
        let to = wide(&path);
        // MoveFileW refuses to replace a file created while the archive was being written.
        if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(true)
    });
    if result.is_err() {
        fs::remove_file(part)?;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cancellation_and_failed_writes_never_publish() {
        assert!(!publish(None, |_| panic!()).unwrap());
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let dest = dir.join("backup.jsonl");
        for kind in [
            io::ErrorKind::PermissionDenied,
            io::ErrorKind::StorageFull,
            io::ErrorKind::WriteZero,
        ] {
            let result = publish(Some(dest.clone()), |file| {
                file.write_all(b"incomplete")?;
                Err(kind.into())
            });
            assert_eq!(result.unwrap_err().kind(), kind);
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        }
        assert!(
            publish(Some(dest.clone()), |file| {
                fs::write(&dest, b"existing")?;
                file.write_all(b"new")
            })
            .is_err()
        );
        assert_eq!(fs::read(&dest).unwrap(), b"existing");
        fs::remove_file(&dest).unwrap();
        assert!(publish(Some(dest.clone()), |file| file.write_all(b"complete")).unwrap());
        assert_eq!(fs::read(&dest).unwrap(), b"complete");
        fs::remove_file(dest).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
