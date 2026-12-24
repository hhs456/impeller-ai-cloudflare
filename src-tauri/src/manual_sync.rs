use crate::local_db::sync_bundle::conflicts::Choice;
use crate::{
    backup_preview,
    local_db::{
        LocalStore,
        sync_bundle::{Error, download, transfer},
    },
    restore_gate::GATE,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tauri::{Manager, WebviewWindow};
use tauri_plugin_keyring_store::KeyringExt;
mod vectors;
mod worker;
static REVIEW: std::sync::Mutex<Option<(String, String, String, Vec<(String, bool, bool)>)>> =
    std::sync::Mutex::new(None);

fn status(error: Error) -> &'static str {
    match error {
        Error::Transport => "transport",
        Error::Busy => "busy",
        Error::Conflict => "conflict",
        Error::PendingMismatch => "pending",
        Error::Limit => "limit",
        Error::Storage(rusqlite::Error::SqliteFailure(e, _))
            if e.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            "conflict"
        }
        _ => "invalid",
    }
}

pub(crate) mod settings;
static ACTIVE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn validate(origin: &str, dataset: &str, token: &str) -> Result<reqwest::Url, &'static str> {
    let url = reqwest::Url::parse(origin).map_err(|_| "configuration")?;
    if url.scheme() != "https"
        || url.origin().ascii_serialization() != origin
        || !url.has_host()
        || !(1..=100).contains(&dataset.len())
        || !dataset
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        || (!token.is_empty()
            && (!(43..=128).contains(&token.len())
                || !token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')))
    {
        return Err("configuration");
    }
    Ok(url)
}

fn account(origin: &str, dataset: &str) -> String {
    format!("sync.{:x}", Sha256::digest(format!("{origin}/{dataset}")))
}

#[tauri::command]
pub(crate) async fn manual_sync(
    window: WebviewWindow,
    upload: bool,
    choices: Option<Vec<Choice>>,
    proof: Option<String>,
) -> Result<Value, &'static str> {
    let _active = ACTIVE.try_lock().map_err(|_| "busy")?;
    let _gate = GATE.operation()?;
    let mut config = window
        .state::<LocalStore>()
        .sync_settings()?
        .ok_or("configuration")?;
    let origin = config.origin.clone();
    let dataset = config.dataset.clone();
    let url = validate(&origin, &dataset, "")?;
    let store = window.state::<LocalStore>();
    store.require_remote_access()?;
    let current = store.sync_identity()?;
    if (upload && current != dataset) || !store.endpoint_allowed(&origin)? {
        return Err("scope");
    }
    let review = REVIEW.lock().map_err(|_| "busy")?.take();
    let mut decision = None;
    let mut details = String::new();
    if let Some(choices) = choices {
        let (server, scope, token, paths) = review.ok_or("conflict")?;
        if upload
            || server != origin
            || scope != dataset
            || choices.len() != paths.len()
            || proof.as_ref() != Some(&token)
        {
            return Err("conflict");
        }
        for ((path, deletion, archive), choice) in paths.iter().zip(&choices) {
            let label = match choice {
                Choice::Local if *archive => "保留訊息文字紀錄並套用工作區刪除",
                Choice::Local if *deletion => "另存整段對話後套用刪除",
                Choice::Remote if *deletion => "接受刪除，不留副本",
                Choice::Both if *deletion => return Err("conflict"),
                Choice::Local => "保留本機",
                Choice::Remote => "採用雲端",
                Choice::Both => "保留兩份",
            };
            details.push_str(&format!("{label}　{path}\n"));
        }
        decision = Some((token, choices));
    }
    let action = if upload {
        "上傳本機變更"
    } else if current != dataset {
        "將空白裝置加入資料集並下載"
    } else {
        "下載並套用雲端變更"
    };
    let sharing = if config.vectors {
        "包含所有工作區目前模型的語意向量。\n"
    } else {
        ""
    };
    let message = format!(
        "{action}\n{sharing}{details}伺服器 {origin}\n資料集 {dataset}\n服務端可讀取同步內容。僅確認您信任的伺服器。"
    );
    if !backup_preview::confirm_sync(window.clone(), message).await? {
        return Ok(json!({"kind":"cancelled"}));
    }
    let account = account(&origin, &dataset);
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<LocalStore>();
        let _guard = GATE.operation()?;
        if store.sync_identity()? != current || !store.endpoint_allowed(&origin)? {
            return Err("scope");
        }
        let keyring = app.keyring();
        let credential = keyring
            .store
            .get_password(&account)
            .map_err(|_| "credential")?
            .ok_or("credential")?;
        let client = reqwest::Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|_| "transport")?;
        let provider = worker::Worker {
            origin: url,
            token: credential,
            client,
        };
        let (action, count) = if upload {
            match transfer::upload(&store, &origin, &provider).map_err(status)? {
                transfer::Outcome::Uploaded(n) => ("uploaded", n),
                transfer::Outcome::Empty => ("empty", 0),
                transfer::Outcome::DownloadRequired => return Err("download"),
                transfer::Outcome::Unconfirmed => return Err("pending"),
            }
        } else {
            let n = match download::download(
                &store,
                &origin,
                &provider,
                &dataset,
                decision.as_ref().map(|(p, l)| (p.as_str(), l.as_slice())),
            ) {
                Err(Error::NoteConflict(token, items)) => {
                    let paths = items
                        .iter()
                        .map(|row| {
                            (
                                format!(
                                    "{} / {}",
                                    row["workspaceName"].as_str().unwrap_or(""),
                                    row["path"].as_str().unwrap_or("")
                                )
                                .escape_debug()
                                .to_string(),
                                row["deletion"] == true,
                                row["archiveOnly"] == true,
                            )
                        })
                        .collect();
                    *REVIEW.lock().map_err(|_| "busy")? =
                        Some((origin, dataset, token.clone(), paths));
                    return Ok(json!({"kind":"review","proof":token,"items":items}));
                }
                Err(Error::Blocked(message)) => {
                    return Ok(json!({"kind":"blocked","message":message}));
                }
                other => other.map_err(status)?,
            };
            ("downloaded", n)
        };
        let summary = if config.vectors {
            vectors::exchange(&store, &provider, &dataset, upload)
        } else {
            String::new()
        };
        config.last_sync = Some(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        );
        let unsaved = store.put_sync_settings(&config).is_err();
        Ok(json!({"kind":"done","action":action,"count":count,"summary":summary,"unsaved":unsaved}))
    })
    .await
    .map_err(|_| "unknown")?
}
