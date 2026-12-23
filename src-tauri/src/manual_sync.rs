use crate::{
    backup_preview,
    local_db::{
        LocalStore,
        sync_bundle::{Error, download, transfer},
    },
    restore_gate::GATE,
};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tauri::{Manager, WebviewWindow};
use tauri_plugin_keyring_store::KeyringExt;
mod worker;
mod vectors;
static REVIEW: std::sync::Mutex<Option<(String, String, String, Vec<String>)>> =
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
    local: Option<bool>,
) -> Result<String, &'static str> {
    let _active = ACTIVE.try_lock().map_err(|_| "busy")?;
    let _gate = GATE.operation()?;
    let mut config = window.state::<LocalStore>().sync_settings()?.ok_or("configuration")?;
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
    if let Some(keep_local) = local {
        let (server, scope, proof, paths) = review.ok_or("conflict")?;
        if upload || server != origin || scope != dataset || paths.len() > 10 {
            return Err("conflict");
        }
        let side = if keep_local { "本機" } else { "雲端" };
        details = format!(
            "以下筆記全部採用{side}版本，兩份內容會留存在本機資料庫。\n{}\n",
            paths.join("\n")
        );
        decision = Some((proof, keep_local));
    }
    let action = if upload {
        "上傳本機變更"
    } else if current != dataset {
        "將空白裝置加入資料集並下載"
    } else {
        "下載並套用雲端變更"
    };
    let sharing = if config.vectors { "包含所有工作區目前模型的語意向量。\n" } else { "" };
    let message = format!(
        "{action}\n{sharing}{details}伺服器 {origin}\n資料集 {dataset}\n服務端可讀取同步內容。僅確認您信任的伺服器。"
    );
    if !backup_preview::confirm_sync(window.clone(), message).await? {
        return Ok("cancelled".into());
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
        let credential = keyring.store.get_password(&account)
            .map_err(|_| "credential")?.ok_or("credential")?;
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
        let result = if upload {
            match transfer::upload(&store, &origin, &provider).map_err(status)? {
                transfer::Outcome::Uploaded(n) => format!("uploaded:{n}"),
                transfer::Outcome::Empty => "empty".into(),
                transfer::Outcome::DownloadRequired => return Err("download"),
                transfer::Outcome::Unconfirmed => return Err("pending"),
            }
        } else {
            let n = match download::download(
                &store,
                &origin,
                &provider,
                &dataset,
                decision.as_ref().map(|(p, l)| (p.as_str(), *l)),
            ) {
                Err(Error::NoteConflict(proof, paths))
                    if paths.len() <= 10
                        && paths
                            .iter()
                            .all(|p| p.len() <= 180 && !p.chars().any(char::is_control)) =>
                {
                    let result = format!("review:{}", paths.join("\n"));
                    *REVIEW.lock().map_err(|_| "busy")? = Some((origin, dataset, proof, paths));
                    return Ok(result);
                }
                other => other.map_err(status)?,
            };
            format!("downloaded:{n}")
        };
        let result = if config.vectors {
            let summary = vectors::exchange(&store, &provider, &dataset, upload);
            format!("{result}|{summary}")
        } else { result };
        config.last_sync = Some(std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64);
        if store.put_sync_settings(&config).is_err() {
            return Ok(format!("{result}:unsaved"));
        }
        Ok(result)
    })
    .await
    .map_err(|_| "unknown")?
}
