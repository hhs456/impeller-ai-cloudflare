#[cfg(feature = "d1-import")]
pub use local_db::run_d1_import;

#[cfg(target_os = "android")]
mod android_tls;
mod backup_export;

fn valid_web_url(url: &str) -> bool {
    url.len() <= 8192 && reqwest::Url::parse(url).is_ok_and(|u|
        matches!(u.scheme(), "http" | "https") && u.host_str().is_some())
}

#[tauri::command]
async fn open_web_url(window: tauri::WebviewWindow, url: String) -> Result<(), String> {
    if !valid_web_url(&url) { return Err("網址無效".into()); }
    let url = reqwest::Url::parse(&url).map_err(|_| "網址無效")?.to_string();
    #[cfg(windows)]
    {
        let _ = window;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let wide: Vec<u16> = url.encode_utf16().chain(Some(0)).collect();
        let null = std::ptr::null();
        let result = unsafe { ShellExecuteW(std::ptr::null_mut(), null, wide.as_ptr(), null, null, 1) };
        if result as usize <= 32 { return Err("無法開啟瀏覽器".into()); }
        Ok(())
    }
    #[cfg(target_os="android")]
    {
        use tauri::Manager;
        use crate::backup_export::android::Picker;
        let status: String = window.state::<Picker>().0
            .run_mobile_plugin_with_webview_async(window.as_ref(), "openWebUrl", serde_json::json!({"url":url}))
            .await.map_err(|_| "無法開啟瀏覽器")?;
        if status == "opened" { Ok(()) } else { Err("無法開啟瀏覽器".into()) }
    }
    #[cfg(not(any(windows,target_os="android")))]
    Err("平台不支援".into())
}
mod backup_preview;
mod database_owner;
mod local_db;
mod local_embedding;
mod native_ai;
mod login_page;
mod manual_sync;
mod restore_gate;
#[cfg(windows)]
mod window_size;

use local_db::{ApiReply, LocalStore};
use native_ai::ModelCatalogCache;
use std::{fs, path::PathBuf};
use tauri::{Manager, State, ipc::Channel};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "android")]
    let builder = builder.plugin(backup_export::android::plugin());
    builder
        .plugin(tauri_plugin_keyring_store::init())
        .setup(|app| {
            let data_dir: PathBuf = app.path().app_data_dir()?;
            #[cfg(windows)]
            {
                let local = app.path().app_local_data_dir()?;
                if !database_owner::identity::prepare_windows(&data_dir, &local)? {
                    app.handle().exit(0);
                    return Ok(());
                }
            }
            fs::create_dir_all(&data_dir)?;
            let Some(store) = database_owner::open(&data_dir)? else {
                app.handle().exit(0);
                return Ok(());
            };
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                window_size::install(window, data_dir.join("window-size.json"));
            }
            local_embedding::setup(app.path().app_local_data_dir()?);
            app.manage(store);
            app.manage(ModelCatalogCache::default());
            app.manage(native_ai::ChatCancellations::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(target_os="android")]
            local_db::files::pick_attachments,
            local_db::developer::developer_verification,
            local_db::profile::local_profile,
            local_db::profile::avatar_preview,
            local_db::files::import_file,
            local_db::files::workspace_files,
            local_db::files::export_file,
            #[cfg(debug_assertions)]
            manual_sync::simulation::simulate_sync,
            manual_sync::manual_sync,
            manual_sync::progress::sync_progress,
            local_db::sync_bundle::conflicts::sync_history,
            manual_sync::settings::sync_connections,
            manual_sync::settings::select_sync_upload,
            manual_sync::settings::load_sync_settings,
            manual_sync::settings::save_sync_settings,
            manual_sync::settings::connect_drive,
            manual_sync::settings::drive_options,
            manual_sync::settings::manage_cloud,
            backup_export::export_backup,
            backup_export::save_export,
            backup_preview::preview_backup,
            backup_preview::discard_backup_preview,
            #[cfg(any(windows, target_os = "android"))]
            backup_preview::restore_backup,
            local_api_request,
            native_chat_stream,
            cancel_native_chat,
            native_tool_result,
            open_web_url,
            native_tavily_search,
            native_note_proposal
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}

#[tauri::command]
async fn local_api_request(
    window: tauri::WebviewWindow,
    path: String,
    method: String,
    body: Option<String>,
    app: tauri::AppHandle,
    store: State<'_, LocalStore>,
    model_cache: State<'_, ModelCatalogCache>,
) -> Result<ApiReply, String> {
    let _operation = restore_gate::GATE.operation()?;
    if path == "/api/settings/embedding-models" && method == "GET" {
        return Ok(local_db::semantic::models::catalog(&store, false).await);
    }
    if store.restore_offline()? {
        if method.eq_ignore_ascii_case("GET") {
            if let Some(workspace) = path.strip_prefix("/api/settings/semantic/") {
                return Ok(local_db::semantic::settings_request(&store, workspace, None));
            }
        }
        return Ok(store.ui_request(&path, &method, body.as_deref(), false));
    }
    if path=="/api/settings/local-embedding" {
        #[cfg(target_os="android")]
        if method=="POST" && body.as_deref()==Some("charging"){
            use crate::backup_export::android::Picker;
            let state:String=window.state::<Picker>().0.run_mobile_plugin_with_webview_async(window.as_ref(),"chargingState",serde_json::json!({})).await.map_err(|_|"讀取充電狀態失敗。")?;
            return Ok(ApiReply{status:200,body:serde_json::json!({"charging":state=="charging"})});
        }
        let action=if method=="GET" {"status"}else if method=="POST" {body.as_deref().unwrap_or("")}else{return Err("操作無效。".into())};
        return local_embedding::manage(window,action).await;
    }
    if path == "/api/settings/ai-services" && method == "POST" {
        return native_ai::services::request(&app,window,body,&model_cache).await;
    }
    if path == "/api/settings/credentials" || path.starts_with("/api/settings/credentials/") {
        return Ok(native_ai::credential_request(&app, window, &path, &method, body, &model_cache).await);
    }
    if path == "/api/settings/embedding-models" && method == "POST" {
        return Ok(local_db::semantic::models::catalog(&store, true).await);
    }
    if path == "/api/settings/models" && matches!(method.as_str(),"GET"|"POST") {
        let scope:serde_json::Value=serde_json::from_str(body.as_deref().unwrap_or("{}")).map_err(|_|"連線範圍無效")?;
        return Ok(native_ai::model_catalog_request(&app, &model_cache,scope["workspace"].as_str().unwrap_or(""),scope["conversation"].as_str().unwrap_or("")).await);
    }
    if let Some(workspace) = path.strip_prefix("/api/settings/semantic/") {
        if let Some(id)=workspace.strip_suffix("/offline-search") && method=="POST" {
            return local_db::semantic::offline_search(&store,id,body.as_deref().unwrap_or("")).await;
        }
        if let Some(id)=workspace.strip_suffix("/connection") && method=="GET" {
            let key=native_ai::services::configured_index(&app,id).await?;
            let mut body=serde_json::json!({});
            if let Some(key)=key {
                let (service,raw):(String,String)=serde_json::from_str(&key).map_err(|_|"無效索引連線。")?;
                if native_ai::endpoint::custom(&service) {
                    let ep=native_ai::endpoint::Endpoint::parse(&raw)?;
                    body=serde_json::json!({"id":ep.index_id()?,"name":format!("{} · {} · {}",service,ep.embedding,ep.revision())});
                }
            }
            return Ok(ApiReply{status:200,body});
        }
        if let Some(id)=workspace.strip_suffix("/prepare") && method=="POST" {
            let input:serde_json::Value=serde_json::from_str(body.as_deref().unwrap_or("")).map_err(|_|"無效模型。")?;
            let key=if input["model"]==local_embedding::ID{local_embedding::key()}else{native_ai::services::configured_index(&app,id).await?.ok_or("請先設定索引服務。")?};
            return local_db::semantic::prepare(&store,id,&key,input["model"].as_str().ok_or("缺少模型。")?,
                input["original"].as_str().ok_or("缺少目前模型。")?,input["preview"]==true).await;
        }
        if let Some(id) = workspace.strip_suffix("/inventory") {
            return local_db::semantic::inventory::request(&store, window, id, &method, body.as_deref()).await;
        }
        if let Some(id)=workspace.strip_suffix("/selection") && method=="POST" {
            let data:serde_json::Value=serde_json::from_str(body.as_deref().unwrap_or("")).map_err(|_|"無效的選取範圍")?;
            return Ok(match local_db::semantic::selection::run(window,app,&store,id,data).await {
                Ok(body)=>ApiReply{status:200,body},
                Err(message)=>ApiReply{status:409,body:serde_json::json!({"error":message})}
            });
        }
        if let Some(id) = workspace.strip_suffix("/index") {
            if method.eq_ignore_ascii_case("POST") {
                let key = native_ai::services::key(&app,id,"","index")
                    .await?;
                let target = body.as_deref().map(|s|serde_json::from_str::<local_db::semantic::IndexTarget>(s)).transpose().map_err(|_|"無效的索引目標".to_string())?;
                return Ok(local_db::semantic::index_request(&store, id, key.as_deref(), target).await);
            }
        } else if method.eq_ignore_ascii_case("GET") {
            return Ok(local_db::semantic::settings_request(
                &store, workspace, None,
            ));
        } else if method.eq_ignore_ascii_case("PUT") {
            let input: serde_json::Value =
                serde_json::from_str(body.as_deref().unwrap_or_default())
                    .map_err(|_| "語意搜尋設定格式無效。".to_string())?;
            if input["connectionModel"]==true {
                let key=native_ai::services::configured_index(&app,workspace).await?.ok_or("尚未設定索引連線。")?;
                let (service,raw):(String,String)=serde_json::from_str(&key).map_err(|_|"無效索引連線。")?;
                if !native_ai::endpoint::custom(&service){return Err("請先指定 Ollama 或自訂索引連線。".into());}
                let id=native_ai::endpoint::Endpoint::parse(&raw)?.index_id()?;
                if input["model"]!=id {return Err("索引連線已變更，請重新選擇。".into());}
                if !backup_preview::confirm_operation(window,format!("套用 {id} 至所有工作區？舊索引會保留。僅相符的連線能建立或查詢此索引。"),false).await.map_err(|_|"無法開啟確認視窗。")?{return Err("已取消套用。".into());}
                return Ok(local_db::semantic::models::apply(&store,workspace,&id,true));
            }
            if let Some(model) = input["model"].as_str() {
                return Ok(local_db::semantic::models::select(&store, workspace, model));
            }
            let enabled = input["enabled"]
                .as_bool()
                .ok_or_else(|| "語意搜尋設定格式無效。".to_string())?;
            return Ok(local_db::semantic::settings_request(
                &store,
                workspace,
                Some(enabled),
            ));
        }
    }
    if method.eq_ignore_ascii_case("POST") {
        if let Some(target) = path
            .strip_prefix("/api/notes/")
            .and_then(|p| p.strip_suffix("/proposal"))
            .filter(|id| !id.is_empty() && !id.contains('/'))
        {
            let input = serde_json::from_str(body.as_deref().unwrap_or_default())
                .map_err(|_| "提案格式無效。".to_string())?;
            return local_db::semantic::chat::proposal::request(
                &app,
                &store,
                &model_cache,
                target,
                input,
            )
            .await;
        }
    }
    if path == "/api/chat" && method.eq_ignore_ascii_case("POST") {
        return Ok(ApiReply {
            status: 501,
            body: serde_json::json!({ "error": "請使用原生聊天串流介面。" }),
        });
    }

    let may_enable_web = path == "/api/settings"
        || (path.starts_with("/api/conversations") && method.eq_ignore_ascii_case("PATCH"))
        || (path == "/api/conversations" && method.eq_ignore_ascii_case("POST"));
    let web_available = may_enable_web && native_ai::credential_configured(&app, "tavily").await;
    let mut reply = store.ui_request(&path, &method, body.as_deref(), web_available);
    if reply.status == 200 && method.eq_ignore_ascii_case("GET") {
        if path == "/api/settings" {
            native_ai::decorate_settings(&mut reply.body, &app, false).await;
        } else if path == "/api/bootstrap" {
            native_ai::decorate_settings(&mut reply.body, &app, true).await;
        }
    }
    Ok(reply)
}

#[tauri::command]
async fn native_chat_stream(
    input: String,
    on_event: Channel<String>,
    app: tauri::AppHandle,
    store: State<'_, LocalStore>,
    cancellations: State<'_, native_ai::ChatCancellations>,
) -> Result<(), String> {
    let _operation = restore_gate::GATE.operation()?;
    store.require_remote_access()?;
    native_ai::chat_stream(&app, &store, &cancellations, &input, on_event).await;
    Ok(())
}

#[tauri::command]
fn cancel_native_chat(request_id: String, cancellations: State<'_, native_ai::ChatCancellations>) {
    native_ai::cancel_chat(&cancellations, &request_id);
}

#[tauri::command]
fn native_tool_result(
    request_id: String,
    tool_call_id: String,
    result: serde_json::Value,
    cancellations: State<'_, native_ai::ChatCancellations>,
) -> Result<(), String> {
    native_ai::submit_tool_result(&cancellations, &request_id, &tool_call_id, result)
}

#[tauri::command]
async fn native_tavily_search(
    query: String,
    request_id: String,
    tool_call_id: String,
    source_offset: usize,
    store: State<'_, LocalStore>,
    app: tauri::AppHandle,
    cancellations: State<'_, native_ai::ChatCancellations>,
) -> Result<serde_json::Value, String> {
    let _operation = restore_gate::GATE.operation()?;
    store.require_remote_access()?;
    native_ai::tavily_search(
        &app,
        &cancellations,
        &request_id,
        &tool_call_id,
        &query,
        source_offset,
    )
    .await
}

#[tauri::command]
async fn native_note_proposal(
    conversation_id: String,
    request_id: String,
    tool_call_id: String,
    instruction: String,
    target: String,
    app: tauri::AppHandle,
    store: State<'_, LocalStore>,
    cancellations: State<'_, native_ai::ChatCancellations>,
) -> Result<serde_json::Value, String> {
    let _operation = restore_gate::GATE.operation()?;
    store.require_remote_access()?;
    native_ai::note_proposal(
        &app,
        &store,
        &cancellations,
        &conversation_id,
        &request_id,
        &tool_call_id,
        &instruction,
        &target,
    )
    .await
}
