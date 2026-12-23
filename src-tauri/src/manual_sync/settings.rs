use super::{ACTIVE, GATE, LocalStore, account, validate};
use crate::local_db::SyncSettings;
use tauri::{AppHandle, Manager};
use tauri_plugin_keyring_store::KeyringExt;

#[tauri::command]
pub(crate) fn load_sync_settings(
    store: tauri::State<'_, LocalStore>,
) -> Result<Option<SyncSettings>, &'static str> {
    let _gate = GATE.operation()?;
    store.sync_settings()
}

#[tauri::command]
pub(crate) async fn save_sync_settings(
    app: AppHandle,
    origin: String,
    dataset: String,
    token: String,
    vectors: Option<bool>,
) -> Result<(), &'static str> {
    validate(&origin, &dataset, &token)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _active = ACTIVE.try_lock().map_err(|_| "busy")?;
        let _gate = GATE.operation()?;
        let store = app.state::<LocalStore>();
        store.require_remote_access()?;
        if !store.endpoint_allowed(&origin)? {
            return Err("scope");
        }
        let last_sync = store
            .sync_settings()?
            .filter(|s| s.origin == origin && s.dataset == dataset)
            .and_then(|s| s.last_sync);
        let keyring = app.keyring();
        let key = account(&origin, &dataset);
        if token.is_empty() {
            keyring
                .store
                .get_password(&key)
                .map_err(|_| "credential")?
                .ok_or("credential")?;
        } else {
            keyring
                .store
                .set_password(&key, &token)
                .map_err(|_| "credential")?;
        }
        store.put_sync_settings(&SyncSettings {
            origin,
            dataset,
            vectors: vectors.unwrap_or(false),
            last_sync,
        })
    })
    .await
    .map_err(|_| "storage")?
}
