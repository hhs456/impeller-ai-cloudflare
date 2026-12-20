mod local_db;
mod native_ai;

use local_db::{ApiReply, LocalStore};
use native_ai::ModelCatalogCache;
use std::{fs, path::PathBuf};
use tauri::{Manager, State, ipc::Channel};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_keyring_store::init())
        .setup(|app| {
            let data_dir: PathBuf = app.path().app_data_dir()?;
            fs::create_dir_all(&data_dir)?;
            let database_path = data_dir.join("impeller.sqlite");
            app.manage(LocalStore::open(&database_path)?);
            app.manage(ModelCatalogCache::default());
            app.manage(native_ai::ChatCancellations::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            local_api_request,
            native_chat_stream,
            cancel_native_chat
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}

#[tauri::command]
async fn local_api_request(
    path: String,
    method: String,
    body: Option<String>,
    app: tauri::AppHandle,
    store: State<'_, LocalStore>,
    model_cache: State<'_, ModelCatalogCache>,
) -> ApiReply {
    if path == "/api/settings/credentials" || path.starts_with("/api/settings/credentials/") {
        return native_ai::credential_request(&app, &path, &method, body, &model_cache).await;
    }
    if path == "/api/settings/models" && method.eq_ignore_ascii_case("GET") {
        return native_ai::model_catalog_request(&app, &model_cache).await;
    }
    if path == "/api/chat" && method.eq_ignore_ascii_case("POST") {
        return ApiReply {
            status: 501,
            body: serde_json::json!({ "error": "請使用原生聊天串流介面。" }),
        };
    }

    let mut reply = store.request(&path, &method, body.as_deref());
    if reply.status == 200 && method.eq_ignore_ascii_case("GET") {
        if path == "/api/settings" {
            native_ai::decorate_settings(&mut reply.body, &app, false).await;
        } else if path == "/api/bootstrap" {
            native_ai::decorate_settings(&mut reply.body, &app, true).await;
        }
    }
    reply
}

#[tauri::command]
async fn native_chat_stream(
    input: String,
    on_event: Channel<String>,
    app: tauri::AppHandle,
    store: State<'_, LocalStore>,
    cancellations: State<'_, native_ai::ChatCancellations>,
) {
    native_ai::chat_stream(&app, &store, &cancellations, &input, on_event).await;
}

#[tauri::command]
fn cancel_native_chat(request_id: String, cancellations: State<'_, native_ai::ChatCancellations>) {
    native_ai::cancel_chat(&cancellations, &request_id);
}
