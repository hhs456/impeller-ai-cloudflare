use super::*;
use std::{ffi::c_void, fs::File, os::fd::FromRawFd};
use tauri::{
    Manager, Wry,
    plugin::{Builder, PluginHandle, TauriPlugin},
};

pub(crate) struct Picker(pub(crate) PluginHandle<Wry>);

pub(crate) fn plugin() -> TauriPlugin<Wry> {
    Builder::new("backup-export")
        .setup(|app, api| {
            app.manage(Picker(api.register_android_plugin(
                "com.impellerai.localfirst",
                "BackupPlugin",
            )?));
            Ok(())
        })
        .build()
}

static EXPORT: std::sync::Mutex<Option<Vec<u8>>> = std::sync::Mutex::new(None);
pub(super) async fn attachment(
    window: tauri::WebviewWindow,
    name: String,
    bytes: Vec<u8>,
) -> Result<bool, String> {
    static BUSY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = BUSY.try_lock().map_err(|_| "匯出中")?;
    *EXPORT.lock().unwrap() = Some(bytes);
    let status: Result<String, _> = window
        .state::<Picker>()
        .0
        .run_mobile_plugin_with_webview_async(
            window.as_ref(),
            "saveBackup",
            serde_json::json!({"attachment":name}),
        )
        .await;
    EXPORT.lock().unwrap().take();
    match status.as_deref() {
        Ok("saved") => Ok(true),
        Ok("cancelled") => Ok(false),
        _ => Err("匯出失敗".into()),
    }
}
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_impellerai_localfirst_BackupPlugin_writeAttachment(
    _env: *mut c_void,
    _this: *mut c_void,
    fd: i32,
) -> i32 {
    if fd < 0 {
        return 1;
    }
    let mut file = unsafe { File::from_raw_fd(fd) };
    let Ok(mut slot) = EXPORT.lock() else {
        return 1;
    };
    let Some(bytes) = slot.take() else { return 1 };
    if file.write_all(&bytes).is_ok() { 0 } else { 1 }
}

pub(super) async fn save(window: tauri::WebviewWindow) -> Result<bool, String> {
    let status: String = window
        .state::<Picker>()
        .0
        .run_mobile_plugin_with_webview_async(window.as_ref(), "saveBackup", serde_json::json!({}))
        .await
        .map_err(|_| "picker")?;
    match status.as_str() {
        "saved" => Ok(true),
        "cancelled" => Ok(false),
        _ => Err(status),
    }
}

// Kotlin transfers only a duplicate descriptor. It keeps the original for
// fsync and closeWithError. No file path or descriptor crosses WebView IPC.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_impellerai_localfirst_BackupPlugin_writeArchive(
    _env: *mut c_void,
    _this: *mut c_void,
    fd: i32,
) -> i32 {
    if fd < 0 {
        return 1;
    }
    // SAF callback passes ownership via ParcelFileDescriptor.detachFd().
    let file = unsafe { File::from_raw_fd(fd) };
    std::panic::catch_unwind(|| {
        let Some(source) = crate::database_owner::source() else {
            return 1;
        };
        match stream(source, file) {
            Ok(()) => 0,
            Err(e) if e.kind() == io::ErrorKind::StorageFull => 2,
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => 3,
            Err(_) => 1,
        }
    })
    .unwrap_or(1)
}
