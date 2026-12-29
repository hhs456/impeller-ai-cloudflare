//! Development-only harness. Both the local database and all remotes live in memory.
//! Never obtain the application's LocalStore, keyring or network client here.
use super::{ACTIVE, backup_preview, progress::Progress, status};
use crate::local_db::{
    LocalStore,
    sync_bundle::{
        Error,
        manager::{self, Site},
        transfer::Outcome,
    },
    sync_provider::fake::{Fault, Remote},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

static SESSION: tokio::sync::Mutex<Option<Session>> = tokio::sync::Mutex::const_new(None);

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Request {
    List,
    Checkpoint {
        id: String,
    },
    Compact {
        id: String,
    },
    Vectors {
        id: String,
        enabled: bool,
    },
    Replay {
        id: String,
        release: bool,
    },
    Peer {
        id: String,
    },
    Add {
        name: String,
        account: String,
        location: String,
    },
    Sample,
    Select {
        id: String,
        selected: bool,
    },
    Switch {
        id: Option<String>,
    },
    Remove {
        id: String,
    },
    Edit {
        id: String,
        name: String,
        authorized: bool,
    },
    Offline {
        id: String,
    },
    Upload {
        ids: Vec<String>,
    },
    Retry,
    Download {
        id: String,
    },
}

struct Session {
    db: LocalStore,
    sites: HashMap<String, Remote>,
    detached: HashMap<String, Remote>,
    failed: Vec<String>,
}
fn label(text: &str) -> Result<&str, Error> {
    let value = text.trim();
    if value.is_empty() || value.len() > 96 || value.chars().any(char::is_control) {
        return Err(Error::Invalid);
    }
    Ok(value)
}
impl Session {
    fn open() -> Result<Self, Error> {
        let db = LocalStore::open(std::path::Path::new(":memory:"))?;
        let mut session = Self {
            db,
            sites: HashMap::new(),
            detached: HashMap::new(),
            failed: vec![],
        };
        for name in ["A", "B"] {
            session.add(name, name, name)?;
        }
        manager::sample(&session.db)?;
        Ok(session)
    }
    fn add(&mut self, name: &str, account: &str, location: &str) -> Result<(), Error> {
        let (name, account, location) = (label(name)?, label(account)?, label(location)?);
        let dataset = self.db.sync_identity().map_err(|_| Error::Busy)?;
        let fresh = Remote::at(&dataset, account, location);
        let site = self.detached.get(location).unwrap_or(&fresh);
        if site.identity()?.0 != account {
            return Err(Error::Conflict);
        }
        let id = manager::register(&self.db, site, name)?;
        self.sites
            .insert(id, self.detached.remove(location).unwrap_or(fresh));
        Ok(())
    }
    fn site(&self, id: &str) -> Result<&Remote, Error> {
        self.sites.get(id).ok_or(Error::Invalid)
    }
    fn peer(&self, id: &str) -> Result<(), Error> {
        if !manager::authorized(&self.db, id)? {
            return Err(Error::Unsupported);
        }
        let site = self.site(id)?;
        let dataset = self.db.sync_identity().map_err(|_| Error::Busy)?;
        let other = LocalStore::open(std::path::Path::new(":memory:"))?;
        let endpoint = site.identity()?.1;
        use crate::local_db::{
            sync_bundle::{download, transfer},
            sync_provider::Provider,
        };
        let head = site
            .head(&dataset)
            .map_err(|_| Error::Transport)?
            .ok_or(Error::Invalid)?;
        while other.sync_identity().map_err(|_| Error::Busy)? != dataset
            || download::cursor(&other, endpoint, &dataset)?.as_ref() != Some(&head)
        {
            download::download(&other, endpoint, site, &dataset, None)?;
        }
        manager::sample(&other)?;
        if !matches!(
            transfer::upload(&other, endpoint, site)?,
            Outcome::Uploaded(_)
        ) {
            return Err(Error::Conflict);
        }
        Ok(())
    }
    fn snapshot(&self) -> Result<Value, Error> {
        let mut list = vec![];
        for s in self.db.sync_connections().map_err(|_| Error::Busy)? {
            let (account, _) = self.site(&s.connection_id)?.identity()?;
            let mut row = json!(s);
            row["account"] = json!(account);
            row["vectors"] = json!(manager::vectors_enabled(&self.db, &s.connection_id)?);
            row["pending"] = json!(manager::pending_count(&self.db, &s)?);
            row["authorized"] = json!(manager::authorized(&self.db, &s.connection_id)?);
            list.push(row);
        }
        Ok(
            json!({"sites":list,"failed":self.failed,"dataset":self.db.sync_identity().map_err(|_|Error::Busy)?}),
        )
    }
    fn upload(&mut self, ids: &[String], progress: &Progress) -> Result<Vec<Value>, Error> {
        let names = self
            .db
            .sync_connections()
            .map_err(|_| Error::Busy)?
            .into_iter()
            .map(|s| (s.connection_id, s.name))
            .collect::<HashMap<_, _>>();
        let mut at = 0;
        let reports = manager::batch(
            &self.db,
            ids,
            &self.sites,
            || progress.stopped(),
            |id| {
                progress.site(id, at, ids.len(), names[id].clone());
                at += 1;
            },
        )?;
        self.failed.retain(|f| !ids.contains(f));
        let mut results = vec![];
        for report in reports {
            let (state, message) = match report.outcome {
                Ok(Outcome::Uploaded(n)) => ("done", format!("已上傳 {n} 項")),
                Ok(Outcome::Empty) => ("done", "沒有待傳變更".into()),
                Ok(Outcome::DownloadRequired) => ("skipped", "遠端有新進度，請單選下載".into()),
                Ok(Outcome::Unconfirmed) => ("pending", "待核對回執".into()),
                Err(Error::Blocked(msg)) => ("skipped", msg),
                Err(Error::NoteConflict(..) | Error::Conflict) => {
                    ("review", "請先下載並核對分歧".into())
                }
                Err(Error::Unsupported) => ("failed", "請檢查授權或支援能力".into()),
                Err(_) => ("failed", "傳輸失敗".into()),
            };
            if matches!(state, "failed" | "pending") {
                self.failed.push(report.id.clone())
            }
            let message = format!("{message} {}", report.vectors);
            results.push(
                json!({"id":report.id,"state":state,"message":message,"received":report.received}),
            );
        }
        Ok(results)
    }
}

#[tauri::command]
pub(crate) async fn simulate_sync(
    window: tauri::WebviewWindow,
    operation_id: String,
    request: Request,
) -> Result<Value, &'static str> {
    let _active = ACTIVE.try_lock().map_err(|_| "busy")?;
    let mut guard = SESSION.try_lock().map_err(|_| "busy")?;
    if guard.is_none() {
        *guard = Some(Session::open().map_err(status)?)
    }
    let session = guard.as_mut().ok_or("storage")?;
    let mut results = vec![];
    let mut message = String::new();
    let request = if matches!(request, Request::Retry) {
        Request::Upload {
            ids: session.failed.clone(),
        }
    } else {
        request
    };
    match request {
        Request::List => {}
        Request::Vectors { id, enabled } => {
            manager::set_vectors(&session.db, &id, enabled).map_err(status)?
        }
        Request::Checkpoint { id } => {
            let s = manager::source(&session.db, Some(&id)).map_err(status)?;
            if !backup_preview::confirm_sync(
                window,
                format!("在模擬站 {} 建立已提交資料的同步基準？", s.name),
            )
            .await?
            {
                return Err("cancelled");
            }
            let n = manager::checkpoint(&session.db, &id, session.site(&id).map_err(status)?)
                .map_err(status)?;
            message = format!("已建立同步基準，共 {n} bytes。");
        }
        Request::Compact { id } => {
            if !manager::authorized(&session.db, &id).map_err(status)? {
                return Err("configuration");
            }
            let s = manager::source(&session.db, Some(&id)).map_err(status)?;
            let site = session.site(&id).map_err(status)?;
            let plan = site.compact(&s.dataset, None).map_err(|_| "stalePack")?;
            if plan["before"].as_u64() <= plan["after"].as_u64() {
                return Err("stalePack");
            }
            if !backup_preview::confirm_sync(
                window,
                format!(
                    "整併模擬站 {} 的 {} 包，{} → {} bytes？",
                    s.name, plan["count"], plan["before"], plan["after"]
                ),
            )
            .await?
            {
                return Err("cancelled");
            }
            site.compact(&s.dataset, Some(plan["token"].as_str().ok_or("invalid")?))
                .map_err(|_| "stalePack")?;
            message = "已整併並驗證模擬站同步包。".into();
        }
        Request::Replay { id, release } => {
            let s = manager::source(&session.db, Some(&id)).map_err(status)?;
            let action = if release {
                "核對版本鏈並回收已全站送達的本機重播資料，新增站前須先重建"
            } else {
                "讀取版本鏈並重建本機重播資料"
            };
            if !backup_preview::confirm_sync(window, format!("模擬站 {}：{}？", s.name, action))
                .await?
            {
                return Err("cancelled");
            }
            let site = session.site(&id).map_err(status)?;
            if release {
                let n = manager::release_replay(&session.db, &id, site).map_err(status)?;
                message = format!("已回收 {n} 項重播資料。遠端內容及本機筆記未變更。");
            } else {
                manager::initialize(&session.db, &id, site).map_err(status)?;
                message = "已從選定站核對版本鏈。".into();
            }
        }
        Request::Retry => unreachable!(),
        Request::Add {
            name,
            account,
            location,
        } => session.add(&name, &account, &location).map_err(status)?,
        Request::Peer { id } => {
            let s = manager::source(&session.db, Some(&id)).map_err(status)?;
            if !backup_preview::confirm_sync(
                window,
                format!("模擬另一台裝置從 {} 下載後新增並上傳合成筆記？", s.name),
            )
            .await?
            {
                return Err("cancelled");
            }
            session.peer(&id).map_err(|e| {
                if matches!(e, Error::Invalid) {
                    "empty_site"
                } else {
                    status(e)
                }
            })?;
            message = "遠端已更新。請單選該站下載。".into();
        }
        Request::Sample => manager::sample(&session.db).map_err(status)?,
        Request::Offline { id } => {
            session.site(&id).map_err(status)?.fail_once(Fault::Head);
            message = "已設定該站下次查詢離線。".into();
        }
        Request::Select { id, selected } => session.db.select_upload(&id, selected)?,
        Request::Edit {
            id,
            name,
            authorized,
        } => {
            let site = session.site(&id).map_err(status)?;
            manager::update(
                &session.db,
                &id,
                label(&name).map_err(status)?,
                authorized.then_some(site),
            )
            .map_err(status)?;
        }
        Request::Remove { id } => {
            let s = manager::source(&session.db, Some(&id)).map_err(status)?;
            if !backup_preview::confirm_sync(
                window,
                format!("移除模擬連線 {}？本次工作階段保留模擬站資料。", s.name),
            )
            .await?
            {
                return Err("cancelled");
            }
            manager::remove(&session.db, &id).map_err(status)?;
            session
                .detached
                .insert(s.endpoint, session.sites.remove(&id).ok_or("scope")?);
            session.failed.retain(|f| f != &id);
        }
        Request::Switch { id } => {
            let plan =
                manager::preview(&session.db, id.as_deref(), &session.sites).map_err(status)?;
            let target = match id.as_deref() {
                Some(id) => manager::source(&session.db, Some(id)).map_err(status)?.name,
                None => "停用主站".into(),
            };
            message = plan.summary();
            if plan.consistent() {
                if !backup_preview::confirm_sync(
                    window,
                    format!("模擬主站變更為 {}？\n{}", target, message),
                )
                .await?
                {
                    return Err("cancelled");
                }
                manager::switch(&session.db, &plan, &session.sites, |_| true).map_err(status)?;
                message.push_str("已更新主站。");
            } else {
                message.push_str("請先完成核對及補傳。")
            }
        }
        Request::Download { id } => {
            let s = manager::source(&session.db, Some(&id)).map_err(status)?;
            if !backup_preview::confirm_sync(
                window,
                format!("從模擬站 {} 下載？資料集 {}", s.name, s.dataset),
            )
            .await?
            {
                return Err("cancelled");
            }
            let n = manager::receive(&session.db, &id, session.site(&id).map_err(status)?, None)
                .map_err(status)?;
            message = format!("已從 {} 套用 {n} 項。", s.name);
        }
        Request::Upload { ids } => {
            let dataset = session.db.sync_identity()?;
            let targets = session.db.upload_targets(&dataset, &ids)?;
            let names = targets
                .iter()
                .map(|s| format!("{} ({})", s.name, s.endpoint))
                .collect::<Vec<_>>()
                .join("、");
            if !backup_preview::confirm_sync(
                window,
                format!("手動上傳合成資料到 {}？\n資料集 {}", names, dataset),
            )
            .await?
            {
                return Err("cancelled");
            }
            let progress = Progress::start(operation_id.clone(), targets[0].connection_id.clone());
            results = session.upload(&ids, &progress).map_err(status)?;
        }
    }
    let mut response = session.snapshot().map_err(status)?;
    response["results"] = json!(results);
    response["operationId"] = json!(operation_id);
    response["message"] = json!(message);
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sync_session_failed_only_and_reattach() {
        let mut session = Session::open().unwrap();
        let list = session.snapshot().unwrap();
        let ids = list["sites"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["connectionId"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        let progress = Progress::start("run".into(), ids[0].clone());
        session.site(&ids[1]).unwrap().fail_once(Fault::Head);
        let results = session.upload(&ids, &progress).unwrap();
        assert_eq!(results[0]["state"], "done");
        assert_eq!(results[1]["state"], "failed");
        assert_eq!(progress.snapshot()["connectionId"], ids[1]);
        assert_eq!(session.failed, ids[1..]);
        let retry = session.failed.clone();
        let results = session.upload(&retry, &progress).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0]["id"], ids[1]);
        assert!(session.failed.is_empty());
        assert_eq!(session.snapshot().unwrap()["sites"][1]["pending"], 0);
        session.peer(&ids[1]).unwrap();
        let reports = session.upload(&ids[1..], &progress).unwrap();
        assert_eq!(reports[0]["state"], "skipped");
        assert_eq!(
            manager::receive(&session.db, &ids[1], session.site(&ids[1]).unwrap(), None).unwrap(),
            2
        );
        assert_eq!(session.snapshot().unwrap()["sites"][0]["pending"], 2);
        session.upload(&ids[..1], &progress).unwrap();
        manager::remove(&session.db, &ids[1]).unwrap();
        session
            .detached
            .insert("B".into(), session.sites.remove(&ids[1]).unwrap());
        assert!(session.add("copy", "wrong", "B").is_err());
        session.add("copy", "B", "B").unwrap();
        let snapshot = session.snapshot().unwrap();
        let id = snapshot["sites"][1]["connectionId"].as_str().unwrap();
        assert_ne!(id, ids[1]);
        assert_eq!(
            manager::receive(&session.db, id, session.site(id).unwrap(), None).unwrap(),
            0
        );
    }
}

#[cfg(test)]
#[test]
fn sync_replay_retention_and_late_join() {
    let mut session = Session::open().unwrap();
    let snapshot = session.snapshot().unwrap();
    let ids = snapshot["sites"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["connectionId"].as_str().unwrap().to_string())
        .collect::<Vec<_>>();
    let p = Progress::start("replay".into(), ids[0].clone());
    session.upload(&ids[..1], &p).unwrap();
    let release = |s: &Session| manager::release_replay(&s.db, &ids[0], s.site(&ids[0]).unwrap());
    assert!(release(&session).is_err());
    session.upload(&ids[1..], &p).unwrap();
    session.site(&ids[0]).unwrap().fail_once(Fault::Fetch);
    assert!(release(&session).is_err());
    assert_eq!(release(&session).unwrap(), 2);
    session.add("C", "C", "C").unwrap();
    let snapshot = session.snapshot().unwrap();
    let id = snapshot["sites"][2]["connectionId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(snapshot["sites"][2]["pending"], 2);
    assert_eq!(
        session.upload(std::slice::from_ref(&id), &p).unwrap()[0]["state"],
        "skipped"
    );
    manager::initialize(&session.db, &ids[0], session.site(&ids[0]).unwrap()).unwrap();
    assert_eq!(
        session.upload(std::slice::from_ref(&id), &p).unwrap()[0]["state"],
        "done"
    );
    let blank = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    assert_eq!(
        crate::local_db::sync_bundle::download::download(
            &blank,
            "C",
            session.site(&id).unwrap(),
            &session.db.sync_identity().unwrap(),
            None
        )
        .unwrap(),
        2
    );
}
