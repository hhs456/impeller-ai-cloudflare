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
