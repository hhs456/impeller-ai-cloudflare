mod local_db;

use local_db::{ApiReply, LocalStore};
use std::{fs, path::PathBuf};
use tauri::{Manager, State};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let data_dir: PathBuf = app.path().app_data_dir()?;
            fs::create_dir_all(&data_dir)?;
            let database_path = data_dir.join("impeller.sqlite");
            app.manage(LocalStore::open(&database_path)?);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![local_api_request])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}

#[tauri::command]
fn local_api_request(
    path: String,
    method: String,
    body: Option<String>,
    store: State<'_, LocalStore>,
) -> ApiReply {
    store.request(&path, &method, body.as_deref())
}
