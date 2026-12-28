use std::{
    io::{self, BufWriter, Write},
    path::Path,
};

fn stream(source: &Path, target: impl Write) -> io::Result<()> {
    let _operation = crate::restore_gate::GATE
        .operation()
        .map_err(io::Error::other)?;
    let mut writer = BufWriter::with_capacity(64 * 1024, target);
    let result = crate::local_db::write_archive(source, &mut writer).map_err(|error| {
        match error.downcast::<io::Error>() {
            Ok(io) => *io,
            Err(_) => io::Error::other("archive"),
        }
    });
    // write_archive flushes on success. Never retry buffered bytes on drop after failure.
    let _ = writer.into_parts();
    result
}

#[cfg(target_os = "android")]
pub(crate) mod android;
#[cfg(windows)]
mod windows;

pub(crate) async fn save_attachment(
    window: tauri::WebviewWindow,
    name: String,
    bytes: Vec<u8>,
) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let owner = window.hwnd().map_err(|_| "window")?.0 as usize;
        return tauri::async_runtime::spawn_blocking(move || {
            windows::attachment(owner, &name, &bytes)
        })
        .await
        .map_err(|_| "無法開啟儲存對話框")?
        .map_err(|_| "無法另存，請選擇新的檔名。".into());
    }
    #[cfg(target_os = "android")]
    {
        return android::attachment(window, name, bytes).await;
    }
    #[cfg(not(any(windows, target_os = "android")))]
    {
        Err("此裝置不支援匯出".into())
    }
}

#[tauri::command]
pub(crate) async fn save_export(window: tauri::WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<bool, String> {
    let name = request.headers().get("x-export-name").and_then(|h| h.to_str().ok()).unwrap_or("");
    if name.len()>160 || !name.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
        || !matches!(name.rsplit_once('.'), Some((stem,"zip"|"json"|"md")) if !stem.is_empty() && !stem.contains('.')) {
        return Err("匯出檔名無效".into());
    }
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else { return Err("匯出內容無效".into()); };
    save_attachment(window, name.to_owned(), data.clone()).await
}

#[tauri::command]
pub(crate) async fn export_backup(window: tauri::WebviewWindow) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let source = crate::database_owner::source().ok_or("source")?;
        let owner = window.hwnd().map_err(|_| "window")?.0 as usize;
        tauri::async_runtime::spawn_blocking(move || windows::save(owner, source))
            .await
            .map_err(|_| "worker")?
            .map_err(|err| {
                match err.kind() {
                    io::ErrorKind::AlreadyExists => "exists",
                    io::ErrorKind::PermissionDenied => "permission",
                    io::ErrorKind::StorageFull => "space",
                    _ => "backup_failed",
                }
                .to_owned()
            })
    }
    #[cfg(target_os = "android")]
    {
        android::save(window).await
    }
    #[cfg(not(any(windows, target_os = "android")))]
    {
        let _ = window;
        Err("unsupported".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct ShortWriter {
        bytes: Vec<u8>,
        fail: Option<io::ErrorKind>,
    }

    impl Write for ShortWriter {
        fn write(&mut self, input: &[u8]) -> io::Result<usize> {
            if !self.bytes.is_empty() {
                if let Some(kind) = self.fail {
                    return Err(kind.into());
                }
            }
            let n = input.len().min(17);
            self.bytes.extend_from_slice(&input[..n]);
            Ok(n)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn streams_short_writes_and_propagates_output_errors() {
        let path =
            std::env::temp_dir().join(format!("impeller-b3-{}.sqlite", uuid::Uuid::new_v4()));
        let store = crate::local_db::LocalStore::open(&path).unwrap();
        for fail in [
            None,
            Some(io::ErrorKind::PermissionDenied),
            Some(io::ErrorKind::StorageFull),
        ] {
            let mut writer = ShortWriter {
                bytes: vec![],
                fail,
            };
            let result = stream(&path, &mut writer);
            if let Some(kind) = fail {
                assert_eq!(result.unwrap_err().kind(), kind);
                assert_eq!(writer.bytes.len(), 17);
            } else {
                result.unwrap();
                let bytes = String::from_utf8(writer.bytes).unwrap();
                assert!(bytes.starts_with('{') && bytes.ends_with("}\n"));
                assert!(bytes.lines().last().unwrap().contains("sha256"));
            }
        }
        drop(store);
        fs::remove_file(path).unwrap();
    }
}
