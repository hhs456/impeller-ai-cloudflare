use crate::local_db::SyncConnection;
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
mod attachments;
mod folder;
mod packs;
#[cfg(debug_assertions)]
pub(crate) mod simulation;
use packs::invalidate_preview;
pub(crate) mod progress;
pub(crate) mod vectors;
mod worker;
static REVIEW: std::sync::Mutex<
    Option<(
        String,
        String,
        String,
        bool,
        Vec<(String, bool, bool, bool)>,
    )>,
> = std::sync::Mutex::new(None);

fn status(error: Error) -> &'static str {
    match error {
        Error::Transport => "transport",
        Error::Busy => "busy",
        Error::Blocked(_) => "replay",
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
pub(crate) static ACTIVE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn validate_dataset(dataset: &str) -> Result<(), &'static str> {
    if !(1..=100).contains(&dataset.len())
        || !dataset.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("configuration");
    }
    Ok(())
}

fn validate(origin: &str, dataset: &str, token: &str) -> Result<reqwest::Url, &'static str> {
    let url = reqwest::Url::parse(origin).map_err(|_| "configuration")?;
    validate_dataset(dataset)?;
    if token.is_empty() && crate::local_db::personal_drive::oauth::personal(origin) {return Ok(url)}
    if cfg!(windows) && url.scheme() == "file" && token.is_empty()
        && url.fragment().is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Ok(url);
    }
    if url.scheme() != "https"
        || url.origin().ascii_serialization() != origin
        || !url.has_host()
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

pub(crate) fn account(origin: &str, dataset: &str) -> String {
    format!("sync.{:x}", Sha256::digest(format!("{origin}/{dataset}")))
}

#[tauri::command]
pub(crate) async fn manual_sync(
    window: WebviewWindow,
    upload: bool,
    operation_id: String,
    connection_ids: Option<Vec<String>>,
    connection_id: Option<String>,
    choices: Option<Vec<Choice>>,
    proof: Option<String>,
    compact_token: Option<String>,
    checkpoint: Option<bool>,
) -> Result<Value, &'static str> {
    let _active = ACTIVE.try_lock().map_err(|_| "busy")?;
    let _gate = GATE.operation()?;

    let store = window.state::<LocalStore>();
    store.require_remote_access()?;
    let sending = upload && checkpoint != Some(true) && compact_token.is_none();
    if !sending {
        if connection_ids.is_some() {
            return Err("configuration");
        }
        let site = store
            .sync_connections()?
            .into_iter()
            .find(|s| Some(&s.connection_id) == connection_id.as_ref())
            .ok_or("scope")?;
        return run_site(
            window.clone(),
            upload,
            operation_id,
            site,
            choices,
            proof,
            compact_token,
            checkpoint,
        )
        .await;
    }
    if connection_id.is_some() {
        return Err("configuration");
    }
    let ids = connection_ids.ok_or("configuration")?;
    let targets = store.upload_targets(&store.sync_identity()?, &ids)?;
    if targets.iter().any(|s| !matches!(s.provider.as_str(),"cloudflare"|"folder"|"google"|"onedrive")) {
        return Err("scope");
    }
    if targets.len() == 1 {
        return run_site(
            window.clone(),
            true,
            operation_id,
            targets.into_iter().next().unwrap(),
            choices,
            proof,
            None,
            None,
        )
        .await;
    }
    let mut results = vec![];
    let mut stop = false;
    let mut choices = choices;
    let mut proof = proof;
    for site in targets {
        let id = site.connection_id.clone();
        let primary = site.primary;
        let result = if stop {
            json!({"kind":"skipped"})
        } else {
            match run_site(
                window.clone(),
                true,
                operation_id.clone(),
                site,
                choices.take(),
                proof.take(),
                None,
                None,
            )
            .await
            {
                Ok(v) => v,
                Err(code) => json!({"kind":"failed","code":code}),
            }
        };
        if result["kind"] == "review" {
            return Ok(result);
        }
        stop |= halt_batch(primary, &result);
        results.push(json!({"id":id,"result":result}));
    }
    Ok(json!({"kind":"batch","results":results}))
}

fn halt_batch(primary: bool, v: &Value) -> bool {
    v["kind"] == "cancelled"
        || v["code"] == "cancelled"
        || v["stopped"] == true
        || (primary
            && (v["kind"] == "blocked"
                || v["action"] == "downloaded"
                || matches!(v["kind"].as_str(), Some("failed" | "partial"))
                    && !matches!(
                        v["code"].as_str(),
                        Some(
                            "transport"
                                | "timeout"
                                | "credential"
                                | "alias"
                                | "location"
                                | "capacity"
                                | "policy"
                                | "metrics"
                                | "packs"
                        )
                    )))
}

async fn run_site(
    window: WebviewWindow,
    upload: bool,
    operation_id: String,
    site: SyncConnection,
    choices: Option<Vec<Choice>>,
    proof: Option<String>,
    compact_token: Option<String>,
    checkpoint: Option<bool>,
) -> Result<Value, &'static str> {
    let store = window.state::<LocalStore>();
    let id = site.connection_id;
    let primary = site.primary;
    let config = store.cloud_config(&id)?;
    let origin = config.origin.clone();
    let dataset = config.dataset.clone();
    validate(&origin, &dataset, "")?;

    store.require_remote_access()?;
    let current = store.sync_identity()?;
    if upload && current != dataset {
        return Err("scope");
    }
    let checkpoint = checkpoint.unwrap_or(false);
    if checkpoint && (!upload || compact_token.is_some() || choices.is_some() || proof.is_some()) {
        return Err("configuration");
    }
    if let Some(token) = &compact_token {
        if !upload
            || choices.is_some()
            || proof.is_some()
            || (!token.is_empty()
                && (token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit())))
        {
            return Err("configuration");
        }
    }
    let sending = upload && !checkpoint && compact_token.is_none();
    let verify = |store: &LocalStore| {
        let sites = if sending {
            store.upload_targets(&dataset, std::slice::from_ref(&id))?
        } else {
            store.sync_connections()?
        };
        sites
            .into_iter()
            .find(|c| {
                c.connection_id == id
                    && c.primary == primary
                    && c.endpoint == origin
                    && c.dataset == dataset
                    && matches!(c.provider.as_str(),"cloudflare"|"folder"|"google"|"onedrive")
                    && (!sending || c.selected)
            })
            .ok_or("scope")
            .map(|_| ())
    };
    verify(&store)?;
    if crate::local_db::sync_bundle::bootstrap::frozen(&store,&dataset,&origin).map_err(status)? {return Err("frozen")}
    let review = REVIEW.lock().map_err(|_| "busy")?.take();
    let mut decision = None;
    let mut details = String::new();
    if let Some(choices) = choices {
        let (server, scope, token, reviewed_upload, paths) = review.ok_or("conflict")?;
        if upload != reviewed_upload
            || server != id
            || scope != dataset
            || choices.len() != paths.len()
            || proof.as_ref() != Some(&token)
        {
            return Err("conflict");
        }
        for ((path, deletion, archive, missing), choice) in paths.iter().zip(&choices) {
            let label = match choice {
                Choice::Local if *missing => "保存本機差異紀錄並結清同步",
                Choice::Remote if *missing => "採用雲端刪除並結清同步，不保留差異紀錄",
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
    let folder = origin.starts_with("file:");
    let target = if folder {
        let file = reqwest::Url::parse(&origin).map_err(|_| "folder")?
            .to_file_path().map_err(|_| "folder")?;
        format!("本機封存 {}", file.display())
    } else {
        format!("伺服器 {origin}")
    };
    let personal = crate::local_db::personal_drive::oauth::personal(&origin);
    let warning = if personal {"個人雲端內容未加密，使用帳號配額。整併只會新增副本，保留原物件。"} else if folder {
        "封存未加密。請確認資料夾位置與存取權限。"
    } else {
        "服務端可讀取同步內容。僅確認您信任的伺服器。"
    };
    let action = if upload && !primary {
        "連續分批上傳至備援，直到本次待傳項目完成或取消。發現未知變更會暫停，請另行單選下載。"
    } else if upload {
        "先下載並套用該站資料，再連續分批上傳本機變更，直到本次待傳項目完成或取消。若有衝突，會先列出差異供您選擇。歷史差異、釘選及批量移動需要其他裝置也更新版本。"
    } else if current != dataset {
        "將空白裝置加入資料集並下載"
    } else {
        "下載並套用該站變更"
    };
    let sharing = if config.vectors {
        "包含所有工作區目前模型的語意向量。\n"
    } else {
        ""
    };
    let limit = store.storage_limit()?;
    let revision = store.policy_revision()?;
    let pending_policy = !folder && !personal && primary && store.policy_pending(limit)?;
    let pending = store.pending_files()?;
    let files = if personal && upload {
        "將檢查附件，保留雲端歷史副本。單一物件上限 5 MiB。\n".to_owned()
    } else if upload && (store.sync_connections()?.len() > 1 || !primary) {
        if folder {
            "將檢查所有有效附件並補傳缺件。\n".to_owned()
        } else {
            "將檢查所有有效附件並補傳缺件，依該站容量計費。\n".to_owned()
        }
    } else if upload {
        let local = pending.iter().filter(|f| f.state == "local");
        let bytes: u64 = local.clone().map(|f| f.size).sum();
        let remove = pending
            .iter()
            .filter(|f| matches!(f.state.as_str(), "delete" | "orphan"))
            .count();
        format!(
            "待上傳檔案 {} 個（{:.2} MB），待清除該站副本 {remove} 個。\n",
            local.count(),
            bytes as f64 / 1e6
        )
    } else {
        String::new()
    };
    let policy = if upload && pending_policy && limit > 100 {
        format!(
            "⚠ 容量上限 {limit}%（{:.1} GB），超過 R2 免費儲存額度。確認同步即同意套用此上限並承擔可能費用。實際帳單依 Cloudflare 計價。\n",
            limit as f64 / 10.0
        )
    } else {
        String::new()
    };
    let init=if sending {crate::local_db::sync_bundle::bootstrap::summary(&store,&dataset,&origin).map_err(status)?}else{String::new()};
    let message = if checkpoint {
        format!(
            "建立同步基準？將下載該站已提交的資料，在隔離資料庫重建並驗證後發布。將保留舊同步包和離線裝置的進度，未上傳的本機修改不會加入。基準每篇保留最近 30 版及額外的重要、釘選、月度版本。此操作會增加封存用量。\n{target}\n資料集 {dataset}"
        )
    } else if let Some(token) = &compact_token {
        let verb = if token.is_empty() {
            "連線預覽可整併的同步包，不會修改該站。"
        } else if personal {
            "建立並驗證額外壓縮副本？保留所有原件，增加雲端用量。"
        } else {
            "確認整併同步包並發布到該站，驗證完整後刪除原始物件。此操作保留原同步紀錄。"
        };
        format!("{verb}\n{target}\n資料集 {dataset}")
    } else {
        format!(
            "{action}\n{init}{files}{policy}{sharing}{details}{target}\n資料集 {dataset}\n{warning}"
        )
    };
    if !backup_preview::confirm_sync(
        window.clone(),
        format!(
            "{} · {}\n{}",
            if primary { "主站" } else { "備援" },
            site.name, message
        ),
    )
    .await?
    {
        return Ok(json!({"kind":"cancelled","operationId":operation_id,"connectionId":id}));
    }
    verify(&store)?;
    let progress = progress::Progress::start(operation_id.clone(), id.clone());
    let site_id = id.clone();
    let name = site.name;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<LocalStore>();
        let _guard = GATE.operation()?;
        if store.sync_identity()? != current {
            return Err("scope");
        }
        let provider = settings::open(&app, &config, progress.clone(), revision)?;
        if checkpoint || compact_token.is_some() {
            provider.probe(&dataset, Some((&store, &site_id)))?;
        }
        if checkpoint {
            use crate::local_db::sync_provider::Provider;
            let head = provider
                .head(&dataset)
                .map_err(|_| progress.error())?
                .ok_or("invalid")?;
            if provider.drive.is_some() {
                if provider.window(&dataset,None,true,&head).map_err(|_|"drive")?.is_some_and(|w|w.checkpoint.is_some()){return Ok(json!({"kind":"current"}))}
            } else {
            let info = provider
                .request("window", &dataset, None, None)
                .map_err(|_| progress.error())?
                .ok_or("transport")?;
            let plan: Value = serde_json::from_slice(&info).map_err(|_| "invalid")?;
            if plan["head"] != head {
                return Err("conflict");
            }
            if plan["baseline"] == head {
                return Ok(json!({"kind":"current"}));
            }
            }
            let data = download::build_checkpoint(&provider, &dataset, &head).map_err(status)?;
            use crate::local_db::sync_provider::Objects;
            provider
                .publish_checkpoint(&dataset, &head, &data)
                .map_err(|_| progress.error())?;
            return Ok(json!({"kind":"published","bytes":data.len()}));
        }
        if let Some(token) = compact_token {
            return packs::compact(&provider, &dataset, &site_id, &token);
        }
        transfer_site(
            &store,
            provider,
            Confirmed {
                site_id,
                name,
                primary,
                upload,
                limit,
                pending_policy,
                decision,
                config,
            },
        )
    })
    .await
    .map_err(|_| "unknown")?
    .map(|mut result| {
        result["operationId"] = json!(operation_id);
        result["connectionId"] = json!(id);
        result
    })
}

struct Confirmed {
    site_id: String,
    name: String,
    primary: bool,
    upload: bool,
    limit: u64,
    pending_policy: bool,
    decision: Option<(String, Vec<Choice>)>,
    config: crate::local_db::SyncSettings,
}

fn transfer_site(
    store: &LocalStore,
    mut provider: worker::Worker,
    request: Confirmed,
) -> Result<Value, &'static str> {
    let Confirmed {
        site_id,
        name,
        primary,
        upload,
        limit,
        pending_policy,
        decision,
        mut config,
    } = request;
    let progress = provider.progress.clone();
    let revision = provider.revision;
    let origin = config.origin.clone();
    let dataset = config.dataset.clone();
    if crate::local_db::sync_bundle::bootstrap::frozen(store,&dataset,&origin).map_err(status)? {return Err("frozen")}
    let report = |e| {
        if matches!(e, Error::Transport) {
            progress.error()
        } else {
            status(e)
        }
    };
    let mut file_summary = String::new();
    let legacy = provider.probe(&dataset, Some((store, &site_id)))?;
    let initializing=upload && crate::local_db::sync_bundle::bootstrap::planned(store,&dataset,&origin).map_err(status)?;
    if initializing && !origin.starts_with("file:") && provider.drive.is_none() {
        if provider.object_protocol.load(std::sync::atomic::Ordering::Relaxed) == 0{return Err("bootstrapUpgrade")}
    }
    let multi = initializing || provider.drive.is_some() || store.sync_connections()?.len() > 1 || !primary;
    if legacy && multi && upload {
        return Err("upgrade");
    }
    if upload
        && !primary
        && !transfer::backup_ready(store, &origin, &dataset, &provider).map_err(report)?
    {
        return Err("download");
    }
    let choices = decision.as_ref().map(|(p, l)| (p.as_str(), l.as_slice()));
    let received = match if upload {
        transfer::reconcile_before_upload(store, &origin, &provider, &dataset, choices)
    } else {
        download::download(store, &origin, &provider, &dataset, choices)
    } {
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
                        row["missingChat"] == true,
                    )
                })
                .collect();
            *REVIEW.lock().map_err(|_| "busy")? =
                Some((site_id.clone(), dataset, token.clone(), upload, paths));
            return Ok(json!({"kind":"review","proof":token,"items":items}));
        }
        Err(Error::Blocked(message)) => {
            return Ok(json!({"kind":"blocked","message":message}));
        }
        other => other.map_err(report)?,
    };

    if received > 0 {
        use crate::local_db::sync_provider::Provider;
        let at = download::cursor(store, &origin, &dataset);
        if !matches!((at,provider.head(&dataset)),(Ok(Some(local)),Ok(Some(remote))) if local==remote)
        {
            return Ok(
                json!({"kind":"done","received":received,"action":"downloaded","count":0,
                    "summary":"已保存這批同步進度。請再次手動同步以繼續，本次沒有上傳。","unsaved":false,"stats":progress.snapshot()}),
            );
        }
    }
    provider.upload = upload;
    // A later network failure must not leave the editor showing stale data.
    let folder = provider.origin.scheme() == "file";
    let mut sent=0usize;
    let mut batches=0usize;
    let mut finish = || -> Result<Value, &'static str> {
        let mut queue=if upload {
            Some(transfer::UploadQueue::capture(store,&dataset,&origin).map_err(report)?)
        }else{None};
        if upload && !legacy {
            let capacity = if let Some(d)=&provider.drive {d.remaining()?} else if folder {
                folder::available(&provider.origin)?
            } else {
                if primary && store.storage_limit()? != limit {
                    return Err("conflict");
                }
                let initial = provider.usage(&dataset)?;
                let current = initial["revision"].as_u64().ok_or("transport")?;
                if pending_policy && initial["percent"] != limit {
                    if current != revision {
                        store.cache_capacity(&initial)?;
                        return Err("policy");
                    }
                    let bytes = provider
                        .request("policy", &dataset, Some(&limit.to_string()), None)
                        .map_err(|_| progress.error())?
                        .ok_or("transport")?;
                    if serde_json::from_slice::<Value>(&bytes).map_err(|_| "transport")?["percent"]
                        != limit
                    {
                        return Err("transport");
                    }
                }
                let usage = if pending_policy && initial["percent"] != limit {
                    provider.usage(&dataset)?
                } else {
                    initial
                };
                if primary {
                    store.cache_capacity(&usage)?;
                    if usage["percent"] != limit {
                        return Err("policy");
                    }
                }
                let limit = usage["percent"]
                    .as_u64()
                    .filter(|v| (1..=1000).contains(v))
                    .ok_or("metrics")?;
                (limit * 100_000_000).saturating_sub(usage["used"].as_u64().ok_or("metrics")?)
            };
            if multi && primary {
                attachments::exchange(store, &provider, &dataset, false)?;
            }
            let n = if provider.drive.is_some() {
                attachments::drive_upload(store,&provider,&dataset,primary,capacity)?
            } else {
                let (pending, present) = attachments::required(store, &provider, &dataset, multi)?;
                if pending > capacity {return Err("capacity");}
                if multi {
                    attachments::send_active(store, &provider, &dataset, primary, &present)?
                } else {
                    attachments::exchange(store, &provider, &dataset, true)?
                }
            };
            if n > 0 {
                file_summary = format!("已處理 {n} 個檔案。");
            }
        }
        if initializing {progress.phase("建立並驗證本機快照",None,true).map_err(|_|"cancelled")?;}
        if initializing && let Some(n)=crate::local_db::sync_bundle::bootstrap::initialize(store,&dataset,&origin,&provider)
            .map_err(|e| if matches!(e,Error::Blocked(_)) {"missingFile"}else{report(e)})? {
            sent=n;
            batches=1;
            file_summary.push_str("已從本機建立同步站。");
            queue=None;
        }
        let (action, count) = if let Some(queue)=queue.as_mut() {
            let total=queue.len();
            loop {
                progress.phase("準備上傳同步包",None,true).map_err(|_|"cancelled")?;
                progress.item(Some((sent,total,format!("一般資料 · 第 {} 批",batches+1))));
                match queue.next(store,&provider,legacy).map_err(report)? {
                    transfer::Outcome::Uploaded(n)=>{
                        sent+=n;
                        batches+=1;
                        if queue.len()==0{break}
                    }
                    transfer::Outcome::Empty=>break,
                    transfer::Outcome::DownloadRequired=>return Err("download"),
                    transfer::Outcome::Unconfirmed=>return Err(match progress.error(){
                        "capacity"=>"capacity","metrics"=>"metrics",_=>"pending"
                    }),
                }
            }
            progress.item(None);
            if sent>0{("uploaded",sent)}else{("empty",0)}
        } else {
            if upload {("uploaded",sent)} else {("downloaded", received)}
        };
        if upload && primary && !legacy {
            if provider.drive.is_none(){attachments::clean(store, &provider, &dataset)?;}
            if received > 0 && store.pending_files()?.iter().any(|f| f.state == "missing") {
                file_summary.push_str("雲端附件尚未下載，請使用手動下載取得檔案。");
            }
        }
        let mut incomplete = legacy && upload;
        if initializing {
            let site=store.sync_connections()?.into_iter().find(|s|s.connection_id==site_id).ok_or("scope")?;
            let left=crate::local_db::sync_bundle::manager::pending_count(store,&site).map_err(status)?;
            if left>0 {incomplete=true;file_summary.push_str(&format!("另有 {left} 項後續變更，請再次手動上傳。"));}
        }
        if legacy {
            file_summary =
                "舊版同步服務僅支援一般資料。檔案與引用仍留在本機，服務更新後可再同步。".into();
        } else if !upload {
            match attachments::exchange(store, &provider, &dataset, false) {
                Ok(n) if n > 0 => file_summary = format!("已處理 {n} 個檔案。"),
                Err(_) => {
                    incomplete = true;
                    file_summary = "已套用同步資料，檔案尚未完整下載，請再次手動下載。".into();
                }
                _ => {}
            }
        }
        let mut summary = if config.vectors && !progress.stopped() {
            let pending = if upload && provider.drive.is_some() {
                let sites=store.sync_connections()?;
                let site=sites.iter().find(|s|s.connection_id==site_id).ok_or("scope")?;
                crate::local_db::sync_bundle::manager::pending_count(store,site).map_err(status)?
            } else {0};
            if pending>0 {
                format!("本站另有 {pending} 項變更，留待下次手動上傳。一般資料傳完後才會同步語意向量。")
            } else {
                let (message,vector_incomplete)=vectors::exchange(store,&provider,&dataset,upload);
                incomplete |= vector_incomplete;
                message
            }
        } else {
            String::new()
        };
        if batches>1 {summary.push_str(&format!("已確認 {batches} 批。"));}
        summary.push_str(&file_summary);
        if provider.drive.is_none() && !folder && !legacy && !progress.stopped() && (upload || count > 0 || !summary.is_empty()) {
            if let Ok(usage) = provider.usage(&dataset) {
                if primary {
                    let _ = store.cache_capacity(&usage);
                }
                summary.push_str(&format!(
                    " 雲端 {:.2} / {:.2} GB。",
                    usage["used"].as_f64().unwrap_or_default() / 1e9,
                    usage["percent"].as_f64().unwrap_or_default() / 10.0
                ));
            }
        }
        if progress.stopped() {
            incomplete = true;
            summary.push_str(" 已停止後續傳輸，已完成的變更保留。");
        }
        if !incomplete {
            config.last_sync = Some(
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64,
            );
        }
        let unsaved = !incomplete && store.save_cloud(Some(&site_id), &name, &config).is_err();
        Ok(
            json!({"kind":"done","received":received,"action":action,"count":count,"summary":summary,"stopped":progress.stopped(),"incomplete":incomplete,"unsaved":unsaved,"stats":progress.snapshot()}),
        )
    };
    match finish() {
        Err(code) if upload && (received > 0 || sent > 0) => {
            Ok(json!({"kind":"partial","received":received,"sent":sent,"code":code}))
        }
        result => result,
    }
}

#[cfg(test)]
mod cloud_tests;

#[cfg(all(test, windows))]
pub(crate) fn sandbox_key(dataset: &str) -> String {
    account("https://sandbox.invalid", dataset)
}