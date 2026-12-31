use crate::backup_export::android::Picker;
use std::{ffi::c_void, fs::File, os::fd::BorrowedFd, sync::Mutex};
use tauri::Manager;

// PICKING serializes calls. Drop the receiver on cancellation so a late
// callback cannot leave an open descriptor behind.
static INPUT: Mutex<Option<tokio::sync::oneshot::Sender<File>>> = Mutex::new(None);

pub(super) async fn confirm(
    window: tauri::WebviewWindow,
    message: String,
    sync: bool,
    embedding: bool,
    operation: bool,
) -> Result<bool, &'static str> {
    let status: String = window
        .state::<Picker>()
        .0
        .run_mobile_plugin_with_webview_async(
            window.as_ref(),
            "confirmRestore",
            serde_json::json!({ "message": message, "sync": sync, "embedding": embedding, "operation":operation }),
        )
        .await
        .map_err(|_| "dialog")?;
    match status.as_str() {
        "confirmed" => Ok(true),
        "cancelled" => Ok(false),
        _ => Err("dialog"),
    }
}

pub(super) async fn open(window: tauri::WebviewWindow) -> Result<Option<File>, &'static str> {
    let (tx, mut rx) = tokio::sync::oneshot::channel();
    *INPUT.lock().unwrap() = Some(tx);
    let status: String = window
        .state::<Picker>()
        .0
        .run_mobile_plugin_with_webview_async(window.as_ref(), "openBackup", serde_json::json!({}))
        .await
        .map_err(|_| "picker")?;
    match status.as_str() {
        "opened" => rx.try_recv().map(Some).map_err(|_| "read_failed"),
        "cancelled" => Ok(None),
        "permission" => Err("permission"),
        "picker" => Err("picker"),
        _ => Err("read_failed"),
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_impellerai_localfirst_BackupPlugin_receiveBackup(
    _env: *mut c_void,
    _this: *mut c_void,
    fd: i32,
) -> i32 {
    if fd < 0 {
        return 1;
    }
    // Kotlin retains the ParcelFileDescriptor throughout this call.
    let Ok(copy) = (unsafe { BorrowedFd::borrow_raw(fd) }).try_clone_to_owned() else {
        return 1;
    };
    let Ok(mut pending) = INPUT.lock() else {
        return 1;
    };
    let Some(tx) = pending.take() else { return 1 };
    i32::from(tx.send(File::from(copy)).is_err())
}
