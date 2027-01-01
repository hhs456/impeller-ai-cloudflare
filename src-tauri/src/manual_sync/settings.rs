use super::{ACTIVE, GATE, LocalStore, account, validate};
use crate::local_db::SyncSettings;
use tauri::{AppHandle, Manager};
use tauri_plugin_keyring_store::KeyringExt;

use super::{backup_preview, progress::Progress, status, worker::Worker};
use crate::local_db::sync_bundle::manager;
use tauri::WebviewWindow;

#[tauri::command]
pub(crate) fn sync_connections(
    store: tauri::State<'_, LocalStore>,
) -> Result<Vec<serde_json::Value>, &'static str> {
    let _gate = GATE.operation()?;
    store
        .sync_connections()?
        .into_iter()
        .filter(|s| {
            matches!(
                s.provider.as_str(),
                "cloudflare" | "folder" | "google" | "onedrive"
            )
        })
        .map(|site| {
            let mut value = serde_json::json!(site);
            value["config"] = serde_json::json!(store.cloud_config(&site.connection_id)?);
            value["pending"] =
                serde_json::json!(manager::pending_count(&store, &site).map_err(status)?);
            Ok(value)
        })
        .collect()
}

pub(crate) fn invalidate() -> Result<(), &'static str> {
    super::invalidate_preview()?;
    super::REVIEW.lock().map_err(|_| "busy")?.take();
    Ok(())
}

#[tauri::command]
pub(crate) fn select_sync_upload(
    store: tauri::State<'_, LocalStore>,
    connection_id: String,
    selected: bool,
) -> Result<(), &'static str> {
    let _active = ACTIVE.try_lock().map_err(|_| "busy")?;
    let _gate = GATE.operation()?;
    invalidate()?;
    store.select_upload(&connection_id, selected)
}

#[tauri::command]
pub(crate) fn load_sync_settings(
    store: tauri::State<'_, LocalStore>,
) -> Result<Option<SyncSettings>, &'static str> {
    let _gate = GATE.operation()?;
    store.sync_settings()
}

#[tauri::command]
pub(crate) async fn save_sync_settings(
    window: WebviewWindow,
    folder_path: Option<String>,
    connection_id: Option<String>,
    name: Option<String>,
    origin: String,
    dataset: String,
    token: String,
    vectors: Option<bool>,
    acceleration: Option<bool>,
) -> Result<String, &'static str> {
    let app = window.app_handle().clone();
    let folder = folder_path.is_some();
    if let Some(dir) = &folder_path {
        super::validate_dataset(&dataset)?;
        if !cfg!(windows)
            || !token.is_empty()
            || acceleration == Some(true)
            || dir.chars().any(char::is_control)
        {
            return Err("configuration");
        }
        if connection_id.is_none() && !backup_preview::confirm_sync(window,format!("在此資料夾建立或開啟 Impeller.sync？\n{dir}\n資料集 {dataset}\n只使用信任的本機專用目錄，內容未加密。")).await? {return Err("cancelled")}
    } else if validate(&origin, &dataset, &token)?.scheme() != "https" {
        return Err("configuration");
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _active = ACTIVE.try_lock().map_err(|_| "busy")?;
        let _gate = GATE.operation()?;
        let store = app.state::<LocalStore>();
        store.require_remote_access()?;

        let sites = store.sync_connections()?;
        if sites.iter().any(|s| s.dataset != dataset) {
            return Err("duplicate");
        }
        if name
            .as_ref()
            .is_some_and(|n| n.trim().len() > 512 || n.trim().chars().any(char::is_control))
        {
            return Err("configuration");
        }
        let origin = if folder {
            if let Some(id) = &connection_id {
                let prior = store.cloud_config(id)?;
                if !prior.origin.starts_with("file:") {
                    return Err("scope");
                }
                prior.origin
            } else {
                super::folder::enroll(
                    std::path::Path::new(folder_path.as_ref().unwrap()),
                    &dataset,
                )
                .map_err(|_| "folder")?
            }
        } else {
            origin
        };
        let name = name
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .unwrap_or(if folder { "本機資料夾" } else { &origin });
        if sites
            .iter()
            .any(|s| s.endpoint == origin && Some(&s.connection_id) != connection_id.as_ref())
        {
            return Err("duplicate");
        }
        let previous = connection_id
            .as_deref()
            .map(|id| store.cloud_config(id))
            .transpose()?;
        if previous
            .as_ref()
            .is_some_and(|c| c.origin != origin || c.dataset != dataset)
        {
            return Err("scope");
        }
        let config = SyncSettings {
            acceleration: acceleration
                .unwrap_or_else(|| previous.as_ref().is_some_and(|s| s.acceleration)),
            vectors: vectors.unwrap_or(false),
            last_sync: previous.as_ref().and_then(|c| c.last_sync),
            origin: origin.clone(),
            dataset: dataset.clone(),
        };
        invalidate()?;
        if folder {
            return store
                .save_cloud(connection_id.as_deref(), name, &config)
                .map(|_| origin);
        }
        let keyring = app.keyring();
        let key = account(&origin, &dataset);
        let old = keyring.store.get_password(&key).map_err(|_| "credential")?;
        if token.is_empty() {
            if previous.is_none() || old.is_none() {
                return Err("credential");
            }
        } else {
            keyring
                .store
                .set_password(&key, &token)
                .map_err(|_| "credential")?;
        }
        let result = store.save_cloud(connection_id.as_deref(), name, &config);
        if result.is_err() && !token.is_empty() {
            if let Some(old) = old {
                keyring
                    .store
                    .set_password(&key, &old)
                    .map_err(|_| "credential")?
            } else {
                keyring.store.delete(&key).map_err(|_| "credential")?
            }
        }
        result.map(|_| origin)
    })
    .await
    .map_err(|_| "storage")?
}

impl manager::Site for Worker {
    fn identity(&self) -> Result<(&str, &str), super::Error> {
        let endpoint = self.origin.as_str().trim_end_matches('/');
        Ok((endpoint, endpoint))
    }
    fn ready(&self) -> bool {
        self.drive.is_some() || self.origin.scheme() == "file" || !self.token.is_empty()
    }
}

pub(super) fn open(
    app: &AppHandle,
    config: &SyncSettings,
    progress: std::sync::Arc<Progress>,
    revision: u64,
) -> Result<Worker, &'static str> {
    let drive = crate::local_db::personal_drive::oauth::resume_site(app, config, progress.clone())
        .map_err(|e| if progress.stopped() { "cancelled" } else { e })?;
    let folder = drive.is_some() || config.origin.starts_with("file:");
    let token = if folder {
        String::new()
    } else {
        app.keyring()
            .store
            .get_password(&account(&config.origin, &config.dataset))
            .map_err(|_| "credential")?
            .ok_or("credential")?
    };
    let origin = validate(&config.origin, &config.dataset, &token)?;
    if !folder && token.is_empty() {
        return Err("credential");
    }
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(super::Duration::from_secs(20))
        .timeout(super::Duration::from_secs(1800))
        .build()
        .map_err(|_| "transport")?;
    Ok(Worker {
        object_protocol: Default::default(),
        drive,
        token,
        origin,
        client,
        progress,
        revision,
        upload: false,
        acceleration: config.acceleration,
    })
}

#[tauri::command]
pub(crate) async fn manage_cloud(
    window: WebviewWindow,
    action: String,
    connection_id: String,
) -> Result<String, &'static str> {
    let _active = ACTIVE.try_lock().map_err(|_| "busy")?;
    let _gate = GATE.operation()?;
    let store = window.state::<LocalStore>();
    store.require_remote_access()?;
    let sites = store.sync_connections()?;
    let site = sites
        .iter()
        .find(|s| {
            s.connection_id == connection_id
                && matches!(
                    s.provider.as_str(),
                    "cloudflare" | "folder" | "google" | "onedrive"
                )
        })
        .ok_or("scope")?;
    let label = match action.as_str() {
        "forget" if site.primary => "移除尚無同步紀錄的主站設定與憑證？不會自動指定替代站。",
        "remove" if !site.primary => "移除本機連線與裝置憑證？保留遠端資料。",
        "cleanupBootstrap" if matches!(site.provider.as_str(), "cloudflare" | "google") => "連線預覽本機放棄的初始化分塊？將下載查驗快照與候選分塊，可能產生流量費用。此步驟不會刪除資料。",
        "restartBootstrap" => "核對此站後放棄尚未發布的本機初始化進度？保留筆記、附件與遠端物件，下次手動上傳會重新準備。已發布的版本不會移除。",
        "initialize" => "讀取此站已確認的舊鏈，重建本機重播資料？",
        "takeover" if !site.primary => "原主站無法使用？將只核對此站及本機。原站和其他裝置未傳回的內容無法核對。接管後將暫停原站同步，請保留其他裝置備份。",
        "switch" if !site.primary => "連線核對原主站與此站，預覽切換主站？",
        "disable" if site.primary => "連線核對並預覽停用主站？",
        _ => return Err("configuration"),
    };
    let target = format!(
        "{}（{}）\n資料集 {}",
        site.name, site.endpoint, site.dataset
    );
    let current = sites
        .iter()
        .find(|s| s.primary)
        .map(|s| s.endpoint.as_str())
        .unwrap_or("無");
    if !backup_preview::confirm_sync(
        window.clone(),
        format!("{label}\n{target}\n目前主站 {current}"),
    )
    .await?
    {
        return Ok("已取消".into());
    }
    invalidate()?;
    let app = window.app_handle().clone();
    if action == "cleanupBootstrap" {
        use crate::local_db::sync_bundle::bootstrap;
        let id = connection_id.clone();
        let expected = (site.endpoint.clone(), site.dataset.clone());
        let (config, provider, plan) = tauri::async_runtime::spawn_blocking(move || {
            let store = app.state::<LocalStore>();
            let config = store.cloud_config(&id)?;
            if config.origin != expected.0 || config.dataset != expected.1 || config.dataset != store.sync_identity()? {
                return Err("scope");
            }
            let provider = open(&app, &config, Progress::start("cleanup".into(), id.clone()), 0)?;
            if provider.probe(&config.dataset, Some((&store, &id)))? ||
                (provider.drive.is_none() && provider.object_protocol.load(std::sync::atomic::Ordering::Relaxed) != 3) {
                return Err("bootstrapUpgrade");
            }
            let plan = bootstrap::preview_cleanup(&store, &config.dataset, &config.origin, &provider)
                .map_err(|_| "cleanupBlocked")?;
            Ok((config, provider, plan))
        }).await.map_err(|_| "storage")??;
        let Some(plan) = plan.filter(|p| p.count > 0) else {
            return Ok("沒有可安全清理的分塊。僅檢查本版起在此裝置重新準備時記錄的分塊。".into());
        };
        let count = plan.count;
        let message = format!("{}\n預覽結果：可清理 {} 個未引用的初始化分塊，共 {} 位元組。\n將再次查驗並永久刪除這批遠端分塊，無法復原。保留已發布快照、筆記、附件及向量。是否確認刪除？", target, count, plan.bytes);
        if !backup_preview::confirm_sync(window.clone(), message).await? { return Ok("已取消，沒有刪除分塊".into()); }
        let app = window.app_handle().clone();
        return tauri::async_runtime::spawn_blocking(move || {
            let store = app.state::<LocalStore>();
            store.require_remote_access()?;
            let fresh = store.cloud_config(&connection_id)?;
            if fresh.origin != config.origin || fresh.dataset != config.dataset || fresh.dataset != store.sync_identity()? {
                return Err("scope");
            }
            if provider.probe(&config.dataset, Some((&store, &connection_id)))? { return Err("upgrade"); }
            bootstrap::apply_cleanup(&store, &config.dataset, &config.origin, &provider, &plan)
                .map_err(|_| "cleanupInterrupted")?;
            Ok(format!("已清理並核對 {count} 個未引用的初始化分塊。"))
        }).await.map_err(|_| "storage")?;
    }
    let takeover=action=="takeover";
    let next = (action == "switch" || takeover).then_some(connection_id.clone());
    let prepared = tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<LocalStore>();
        let mut providers = std::collections::HashMap::new();
        if action == "remove" || action == "forget" {
            let config = store.cloud_config(&connection_id)?;
            if action == "forget" || config.dataset != store.sync_identity()? {
                store.forget_unused(&connection_id, action == "forget")?;
            } else {
                manager::remove(&store, &connection_id).map_err(status)?;
            }
            if crate::local_db::personal_drive::oauth::personal(&config.origin) {
                crate::local_db::personal_drive::oauth::forget(app.clone(), &config)?;
                return Ok(None);
            }
            if config.origin.starts_with("file:") {
                return Ok(None);
            }
            app.keyring()
                .store
                .delete(&account(&config.origin, &config.dataset))
                .map_err(|_| "keyCleanup")?;
            return Ok(None);
        }
        for s in sites
            .into_iter()
            .filter(|s| s.connection_id == connection_id || (action == "switch" && s.primary))
        {
            let config = store.cloud_config(&s.connection_id)?;
            let provider = open(
                &app,
                &config,
                Progress::start("manage".into(), s.connection_id.clone()),
                0,
            )?;
            if provider.probe(&config.dataset, Some((&store, &s.connection_id)))? {
                return Err("upgrade");
            }
            if action=="restartBootstrap" {
                crate::local_db::sync_bundle::bootstrap::restart(&store,&config.dataset,&config.origin,&provider).map_err(status)?;
                return Ok(None);
            }
            if action == "initialize" {
                manager::initialize(&store, &connection_id, &provider).map_err(status)?;
                return Ok(None);
            }
            providers.insert(s.connection_id, provider);
        }
        let plan = manager::preview_mode(&store, next.as_deref(), &providers,takeover).map_err(status)?;
        Ok(Some((plan, providers)))
    })
    .await
    .map_err(|_| "storage")??;
    let Some((plan, providers)) = prepared else {
        return Ok("操作完成".into());
    };
    if !plan.consistent() {
        return Ok(format!("{}，請先完成同步再切換。", plan.summary()));
    }
    if !backup_preview::confirm_sync(
        window.clone(),
        format!(
            "{}確認回讀相關站的有效附件並變更主站設定？可能增加流量。\n{target}\n{}",
            if takeover {"接管後原站將暫停同步。"}else{""},plan.summary()
        ),
    )
    .await?
    {
        return Ok("已取消".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        use crate::local_db::sync_provider::Objects;
        let store = app.state::<LocalStore>();
        store.require_remote_access()?;
        let dataset = store.sync_identity()?;
        for (id, provider) in &providers {
            if provider.probe(&dataset, Some((&store, id)))? {
                return Err("upgrade");
            }
            for file in store.active_files()? {
                let bytes = store
                    .transfer_file(&file, None)
                    .map_err(|_| "missingFile")?;
                if provider
                    .file(&dataset, &file.key(), None)
                    .map_err(|_| provider.progress.error())?
                    != bytes
                {
                    return Err("invalid");
                }
            }
        }
        manager::switch(&store, &plan, &providers, |_| true).map_err(status)
    })
    .await
    .map_err(|_| "storage")??;
    Ok("已變更主站設定".into())
}

#[tauri::command]
pub(crate) fn drive_options() -> Vec<&'static str> {
    crate::local_db::personal_drive::oauth::options()
}

#[tauri::command]
pub(crate) async fn connect_drive(
    window: WebviewWindow,
    service: String,
    connection_id: Option<String>,
    name: String,
    dataset: String,
    vectors: bool,
    create: bool,
    code: String,
) -> Result<(String, String), &'static str> {
    use crate::local_db::personal_drive::oauth;
    let _active = ACTIVE.try_lock().map_err(|_| "busy")?;
    let _gate = GATE.operation()?;
    super::validate_dataset(&dataset)?;
    if !oauth::options().contains(&service.as_str())
        || name.len() > 512
        || name.chars().any(char::is_control)
        || code.len() > 200
        || !code
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || matches!(v, b'-' | b'_'))
        || (create && (connection_id.is_some() || !code.is_empty()))
    {
        return Err("configuration");
    }
    let app = window.app_handle().clone();
    let store = app.state::<LocalStore>();
    store.require_remote_access()?;
    let sites = store.sync_connections()?;
    if sites.iter().any(|s| s.dataset != dataset) {
        return Err("duplicate");
    }
    let prior = connection_id
        .as_ref()
        .map(|id| {
            sites
                .iter()
                .find(|s| s.connection_id == *id && s.provider == service)
                .ok_or("scope")
        })
        .transpose()?;
    let action = if create {
        "允許在目前授權的空間查無資料時建立。更換 Google Cloud 專案後可能會建立獨立的新站，不會合併舊站。請先備份，僅由一台裝置建立。筆記須另行手動上傳。"
    } else {
        "僅連接已有資料集。"
    };
    let label = if name.trim().is_empty() {
        &service
    } else {
        name.trim()
    };
    let sharing = if vectors {
        "包含語意向量"
    } else {
        "不含語意向量"
    };
    let message = format!(
        "登入 {service} 並儲存連線 {label}？\n資料集 {dataset}\n{action}\n將讀取版本鏈，保留本機登入憑證。手動同步{sharing}，內容未加密。"
    );
    if !backup_preview::confirm_sync(window.clone(), message).await? {
        return Err("cancelled");
    }
    let (endpoint, marker) = oauth::login(
        window,
        service.clone(),
        dataset.clone(),
        create,
        code,
        prior.map(|s| s.endpoint.clone()),
    )
    .await?;
    if sites
        .iter()
        .any(|s| s.endpoint == endpoint && Some(&s.connection_id) != connection_id.as_ref())
    {
        return Err("duplicate");
    }
    let last_sync = connection_id
        .as_deref()
        .map(|id| store.cloud_config(id))
        .transpose()?
        .and_then(|s| s.last_sync);
    invalidate()?;
    store.save_cloud(
        connection_id.as_deref(),
        label,
        &SyncSettings {
            origin: endpoint.clone(),
            dataset,
            acceleration: false,
            vectors,
            last_sync,
        },
    )?;
    Ok((endpoint, marker))
}
