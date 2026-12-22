use crate::local_db::preflight::{self, Staged};
use std::{io, sync::Mutex, time::Duration};
use uuid::Uuid;

#[cfg(target_os = "android")]
mod android;
#[cfg(windows)]
mod windows;

const TTL: Duration = Duration::from_secs(300);
mod confirmation;
#[allow(unused_imports)]
pub(crate) use confirmation::confirm;

// Serialize pickers even if IPC is invoked outside the hook.
static PICKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static SESSION: Mutex<Option<Session>> = Mutex::new(None);

struct Session {
    id: String,
    expires: std::time::Instant,
    staged: Staged,
}

fn inspect(input: impl io::Read) -> Result<Session, &'static str> {
    let staged = preflight::inspect(input).map_err(|e| {
        if let Some(err) = e.downcast_ref::<io::Error>() {
            return match err.kind() {
                io::ErrorKind::PermissionDenied => "permission",
                io::ErrorKind::StorageFull => "space",
                _ => "read_failed",
            };
        }
        if matches!(e.downcast_ref::<rusqlite::Error>(), Some(rusqlite::Error::SqliteFailure(code, _)) if code.code == rusqlite::ErrorCode::DiskFull) {
            return "space";
        }
        "invalid_backup"
    })?;
    Ok(Session {
        id: Uuid::new_v4().to_string(),
        expires: std::time::Instant::now() + TTL,
        staged,
    })
}

fn take_matching(slot: &mut Option<Session>, id: &str) -> Option<Session> {
    slot.take_if(|s| s.id == id)
}

#[tauri::command]
pub(crate) fn discard_backup_preview(id: String) {
    let mut slot = SESSION.lock().unwrap();
    take_matching(&mut slot, &id);
}

#[tauri::command]
pub(crate) async fn preview_backup(
    window: tauri::WebviewWindow,
) -> Result<Option<serde_json::Value>, String> {
    let _picker = PICKING.try_lock().map_err(|_| "busy")?;
    SESSION.lock().unwrap().take();
    let Some(file) = choose(window).await? else {
        return Ok(None);
    };
    let session = tauri::async_runtime::spawn_blocking(move || inspect(file))
        .await
        .map_err(|_| "worker")??;
    let id = session.id.clone();
    let mut summary = serde_json::to_value(&session.staged.preview).map_err(|_| "preview")?;
    // Untrusted identifiers may occupy most of a record. Keep IPC bounded.
    summary.as_object_mut().unwrap().remove("datasetId");
    summary.as_object_mut().unwrap().remove("sourceDeviceId");
    summary["id"] = serde_json::json!(id);
    *SESSION.lock().unwrap() = Some(session);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(TTL).await;
        discard_backup_preview(id);
    });
    Ok(Some(summary))
}

async fn choose(window: tauri::WebviewWindow) -> Result<Option<std::fs::File>, &'static str> {
    #[cfg(windows)]
    {
        let owner = window.hwnd().map_err(|_| "window")?.0 as usize;
        tauri::async_runtime::spawn_blocking(move || windows::open(owner))
            .await
            .map_err(|_| "worker")?
    }
    #[cfg(target_os = "android")]
    {
        android::open(window).await
    }
    #[cfg(not(any(windows, target_os = "android")))]
    {
        let _ = window;
        Err("unsupported")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_owns_verified_data_and_rejects_stale_ids() {
        let path = std::env::temp_dir().join(format!("preview-{}.sqlite", Uuid::new_v4()));
        let store = crate::local_db::LocalStore::open(&path).unwrap();
        let mut bytes = Vec::new();
        crate::local_db::write_archive(&path, &mut bytes).unwrap();
        drop(store);
        std::fs::remove_file(path).unwrap();
        let session = inspect(bytes.as_slice()).unwrap();
        bytes.clear();
        let id = session.id.clone();
        let mut slot = Some(session);
        assert!(take_matching(&mut slot, "old").is_none());
        let verified = take_matching(&mut slot, &id).unwrap();
        assert_eq!(serde_json::json!(verified.staged.preview)["schema"], 12);
        assert!(take_matching(&mut slot, &id).is_none());
    }

    #[test]
    fn rejects_corruption_and_maps_permission() {
        struct Denied;
        impl io::Read for Denied {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::ErrorKind::PermissionDenied.into())
            }
        }
        assert_eq!(inspect(Denied).err(), Some("permission"));
        assert_eq!(inspect(&b"broken\n"[..]).err(), Some("invalid_backup"));
    }
}
