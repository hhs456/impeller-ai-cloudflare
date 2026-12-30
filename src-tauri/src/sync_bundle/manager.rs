//! Native orchestration for providers enrolled in the multi-site protocol.
//! Transport-specific prompts and policy checks remain in manual_sync.

use super::*;
use crate::local_db::{LocalStore, SyncConnection, sync_store::Scope};
use transfer::Outcome;

// Identity comes from the authenticated provider, never from the upload request.
use crate::local_db::sync_provider::{Objects, Vectors};
pub(crate) trait Site: Provider + Objects + Vectors {
    fn identity(&self) -> Result<(&str, &str), Error>;
    fn ready(&self) -> bool;
}

fn lock(store: &LocalStore) -> Result<crate::local_db::lifecycle::LiveGuard<'_>, Error> {
    store.connection.lock().map_err(|_| Error::Busy)
}

pub(crate) fn register(store: &LocalStore, site: &impl Site, name: &str) -> Result<String, Error> {
    let (account, endpoint) = site.identity()?;
    if [account, endpoint, name]
        .iter()
        .any(|s| s.trim().is_empty())
        || !site.ready()
    {
        return Err(Error::Invalid);
    }
    let dataset = store.sync_identity().map_err(|_| Error::Busy)?;
    let mut db = lock(store)?;
    let tx = db.transaction()?;
    Scope::open(&tx, &dataset, endpoint)?;
    if tx
        .prepare("SELECT 1 FROM sync_connections WHERE endpoint=? OR provider<>'simulation'")?
        .exists([endpoint])?
    {
        return Err(Error::Conflict);
    }
    if tx
        .prepare(
            "SELECT 1 FROM sync_progress WHERE dataset_id=? AND cursor IS NOT NULL AND NOT EXISTS(
        SELECT 1 FROM sync_connections WHERE dataset=dataset_id AND endpoint=endpoint_id)",
        )?
        .exists([&dataset])?
    {
        tx.execute(
            "INSERT OR IGNORE INTO local_meta(key,value) VALUES('replay_recovery',?)",
            [&dataset],
        )?;
    }
    let id = new_id("connection");
    tx.execute("INSERT INTO sync_connections(connection_id,dataset,endpoint,provider,name,is_primary)
        VALUES(?1,?2,?3,'simulation',?4,NOT EXISTS(SELECT 1 FROM sync_connections WHERE dataset=?2))",
        params![id,dataset,endpoint,name])?;
    tx.execute(
        "INSERT INTO sync_bindings VALUES(?,?,1)",
        params![id, account],
    )?;
    tx.commit()?;
    Ok(id)
}

pub(crate) fn update(
    store: &LocalStore,
    id: &str,
    name: &str,
    login: Option<&impl Site>,
) -> Result<(), Error> {
    if name.trim().is_empty() {
        return Err(Error::Invalid);
    }
    let identity = login.map(Site::identity).transpose()?;
    let mut db = lock(store)?;
    let tx = db.transaction()?;
    let stored:(String,String)=tx.query_row("SELECT account,endpoint FROM sync_connections JOIN sync_bindings USING(connection_id) WHERE connection_id=?", [id],|r|Ok((r.get(0)?,r.get(1)?)))?;
    if identity.is_some_and(|(a, e)| a != stored.0 || e != stored.1) {
        return Err(Error::Conflict);
    }
    tx.execute(
        "UPDATE sync_connections SET name=? WHERE connection_id=?",
        params![name, id],
    )?;
    tx.execute(
        "UPDATE sync_bindings SET authorized=? WHERE connection_id=?",
        params![login.is_some(), id],
    )?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn remove(store: &LocalStore, id: &str) -> Result<(), Error> {
    let mut db = lock(store)?;
    let tx = db.transaction()?;
    let (dataset, endpoint): (String, String) = tx
        .query_row(
            "SELECT dataset,endpoint FROM sync_connections
        WHERE connection_id=? AND provider IN ('simulation','cloudflare','folder','onedrive','google') AND is_primary=0",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or(Error::Conflict)?;
    let scope = Scope::open(&tx, &dataset, &endpoint)?;
    if bootstrap::pending(&tx,&dataset,&endpoint)? || scope.pending(&tx)?.is_some()
        || tx
            .prepare("SELECT 1 FROM local_meta WHERE key=?")?
            .exists([scope.manifest_key()])?
    {
        return Err(Error::Conflict);
    }
    // Preserve the proof for replay but never reuse progress after removal.
    if tx.prepare("SELECT 1 FROM sync_processed p WHERE p.dataset_id=?1
        AND NOT EXISTS(SELECT 1 FROM sync_replay r WHERE r.dataset=?1 AND r.op_id=p.op_id)
        AND NOT EXISTS(SELECT 1 FROM sync_connections c JOIN sync_processed q ON q.dataset_id=c.dataset AND q.endpoint_id=c.endpoint
        JOIN sync_bindings b ON b.connection_id=c.connection_id
        WHERE c.dataset=?1 AND c.connection_id<>?2 AND b.authorized=1 AND q.op_id=p.op_id AND q.digest=p.digest)")?.exists(params![dataset,id])?{
        return Err(Error::Conflict)
    }
    let retired = new_id("retired");
    tx.execute(
        "UPDATE sync_processed SET endpoint_id=? WHERE dataset_id=? AND endpoint_id=?",
        params![retired, dataset, endpoint],
    )?;
    tx.execute(
        "DELETE FROM sync_progress WHERE dataset_id=? AND endpoint_id=?",
        params![dataset, endpoint],
    )?;
    tx.execute("DELETE FROM local_meta WHERE key=?", [format!("bootstrap_root:{endpoint}")])?;
    tx.execute("DELETE FROM sync_connections WHERE connection_id=?", [id])?;
    tx.commit()?;
    Ok(())
}

fn verify(store: &LocalStore, s: &SyncConnection, site: &impl Site) -> Result<(), Error> {
    let (account, endpoint) = site.identity()?;
    if bootstrap::frozen(store,&s.dataset,endpoint)?{return Err(Error::Conflict)}
    let db = lock(store)?;
    Scope::open(&db, &s.dataset, endpoint)?;
    if endpoint!=s.endpoint || !site.ready() || !db.prepare("SELECT 1 FROM sync_connections JOIN sync_bindings USING(connection_id)
        WHERE connection_id=? AND dataset=? AND endpoint=? AND is_primary=? AND authorized=1 AND account=? AND provider=?")?
        .exists(params![s.connection_id,s.dataset,endpoint,s.primary,account,s.provider])?{return Err(Error::Unsupported)}
    Ok(())
}

#[derive(PartialEq, Debug)]
pub(crate) struct Preview {
    takeover: bool,
    dataset: String,
    current: Option<String>,
    next: Option<String>,
    pending: i64,
    edits: i64,
    missing: i64,
    heads: Vec<(String, Option<String>)>,
}

impl Preview {
    pub(crate) fn summary(&self) -> String {
        format!(
            "資料集 {}\n未完成傳輸或待核對 {}，未送達修改 {}，分歧紀錄 {}。",
            self.dataset, self.pending, self.edits, self.missing
        )
    }
    pub(crate) fn consistent(&self) -> bool {
        self.pending + self.edits + self.missing == 0
    }
}

pub(crate) fn authorized(store: &LocalStore, id: &str) -> Result<bool, Error> {
    Ok(lock(store)?.query_row(
        "SELECT authorized FROM sync_bindings WHERE connection_id=?",
        [id],
        |r| r.get(0),
    )?)
}

pub(super) const PENDING_OPS: &str = "SELECT op_id FROM sync_processed WHERE dataset_id=?1 UNION SELECT op_id FROM sync_outbox
        EXCEPT SELECT op_id FROM sync_processed WHERE dataset_id=?1 AND endpoint_id=?2";

pub(crate) fn pending_count(store: &LocalStore, s: &SyncConnection) -> Result<i64, Error> {
    let db = lock(store)?;
    Ok(db.query_row(
        &format!("SELECT count(*) FROM ({PENDING_OPS})"),
        params![s.dataset, s.endpoint],
        |r| r.get(0),
    )?)
}

#[cfg(any(test,debug_assertions))]
pub(crate) fn sample(store: &LocalStore) -> Result<(), Error> {
    let db = lock(store)?;
    let name = new_id("sample");
    let workspace = crate::local_db::create_workspace(&db, Some(&json!({"name":name}).to_string()))
        .map_err(|_| Error::Invalid)?;
    crate::local_db::create_note(&db,Some(&json!({"workspaceId":workspace["workspace"]["id"],"path":"sample.md","body":"offline sample"}).to_string())).map_err(|_|Error::Invalid)?;
    Ok(())
}

pub(crate) fn preview<P: Site>(
    store: &LocalStore,
    next: Option<&str>,
    sites: &HashMap<String, P>,
) -> Result<Preview, Error> {
    preview_mode(store,next,sites,false)
}

pub(crate) fn preview_mode<P: Site>(
    store:&LocalStore, next:Option<&str>, sites:&HashMap<String,P>, takeover:bool,
)->Result<Preview,Error>{
    let dataset = store.sync_identity().map_err(|_| Error::Busy)?;
    let mut heads = vec![];
    let mut current = None;
    for s in store.sync_connections().map_err(|_| Error::Busy)? {
        if s.dataset != dataset || (!s.primary && next != Some(&s.connection_id)) {
            continue;
        }
        if takeover && s.primary {
            current=Some(s.connection_id.clone());
            continue;
        }
        let site = sites.get(&s.connection_id).ok_or(Error::Unsupported)?;
        verify(store, &s, site)?;
        let head = site.head(&dataset).map_err(|_| Error::Transport)?;
        if head != download::cursor(store, &s.endpoint, &dataset)? {
            return Err(Error::Conflict);
        }
        if takeover {
            let root:String=lock(store)?.query_row("SELECT value FROM local_meta WHERE key=?",[format!("bootstrap_root:{}",s.endpoint)],|r|r.get(0)).optional()?.ok_or(Error::Conflict)?;
            let Receipt::Committed{cursor}=site.receipt(&dataset,&root).map_err(|_|Error::Transport)? else{return Err(Error::Conflict)};
            let raw=site.fetch(&dataset,&cursor).map_err(|_|Error::Transport)?;
            bootstrap::verify_root(site,&dataset,&cursor,&raw,&root)?;
        }
        if s.primary {
            current = Some(s.connection_id.clone())
        }
        heads.push((s.connection_id, head));
    }
    if next.is_some_and(|n| !heads.iter().any(|(id, _)| id == n)) {
        return Err(Error::Invalid);
    }
    let db = lock(store)?;
    if takeover && (current.is_none() || next.is_none()){return Err(Error::Conflict)}
    let pending = db.query_row("SELECT (SELECT count(*) FROM sync_pending p WHERE NOT EXISTS(
        SELECT 1 FROM sync_connections c WHERE c.connection_id=?1 AND c.endpoint=p.endpoint_id AND c.dataset=p.dataset_id))
        +(SELECT count(*) FROM local_meta WHERE key='replay_recovery' OR key GLOB 'bootstrap_job:*'
          OR (key GLOB 'pending_upload:*' AND NOT EXISTS(SELECT 1 FROM sync_connections c WHERE c.connection_id=?1
          AND key='pending_upload:'||length(c.dataset)||':'||c.dataset||':'||c.endpoint)))",
        [if takeover {current.as_deref()}else{None}], |r| r.get(0))?;
    // With the primary disabled, a backup may already have acknowledged
    // the whole local prefix. Promotion can then retire those exact rows.
    let edits = db.query_row("SELECT count(*) FROM sync_outbox o WHERE NOT EXISTS(
        SELECT 1 FROM sync_connections c JOIN sync_processed p ON p.dataset_id=c.dataset AND p.endpoint_id=c.endpoint
        JOIN sync_replay r ON r.dataset=c.dataset AND r.op_id=p.op_id
        WHERE c.connection_id=? AND p.op_id=o.op_id AND json_extract(r.operation,'$.newRevisionId')=o.new_revision_id)",
        [next], |r| r.get(0))?;
    let mut missing:i64=db.query_row("SELECT count(*) FROM sync_processed p JOIN sync_connections c ON c.dataset=p.dataset_id
        WHERE c.dataset=? AND ((c.is_primary=1 AND ?3=0) OR c.connection_id=?2) AND NOT EXISTS(
        SELECT 1 FROM sync_processed q WHERE q.dataset_id=c.dataset AND q.endpoint_id=c.endpoint AND q.op_id=p.op_id AND q.digest=p.digest)",
        params![dataset,next,takeover],|r|r.get(0))?;
    if takeover {
        missing+=db.query_row("SELECT count(*) FROM sync_processed p WHERE p.dataset_id=?1 AND NOT EXISTS(
            SELECT 1 FROM sync_processed q JOIN sync_connections c ON q.dataset_id=c.dataset AND q.endpoint_id=c.endpoint
            WHERE c.connection_id=?2 AND c.dataset=?1 AND q.op_id=p.op_id AND q.digest=p.digest)",
            params![dataset,next],|r|r.get::<_,i64>(0))?;
    }
    Ok(Preview {
        takeover,
        dataset,
        current,
        next: next.map(String::from),
        pending,
        edits,
        missing,
        heads,
    })
}

pub(crate) fn switch<P: Site>(
    store: &LocalStore,
    plan: &Preview,
    sites: &HashMap<String, P>,
    confirm: impl FnOnce(&Preview) -> bool,
) -> Result<(), Error> {
    if !plan.consistent() || !confirm(plan) {
        return Err(Error::Conflict);
    }
    let _guard = transfer::TRANSFER.try_lock().map_err(|_| Error::Busy)?;
    if preview_mode(store, plan.next.as_deref(), sites,plan.takeover)? != *plan {
        return Err(Error::Conflict);
    }
    let mut db = lock(store)?;
    let tx = db.transaction()?;
    if let Some(id) = &plan.next {
        tx.execute("DELETE FROM sync_outbox WHERE EXISTS(
            SELECT 1 FROM sync_connections c JOIN sync_processed p ON p.dataset_id=c.dataset AND p.endpoint_id=c.endpoint
            JOIN sync_replay r ON r.dataset=c.dataset AND r.op_id=p.op_id
            WHERE c.connection_id=? AND p.op_id=sync_outbox.op_id AND json_extract(r.operation,'$.newRevisionId')=sync_outbox.new_revision_id)",[id])?;
    }
    if plan.takeover {
        let old=plan.current.as_deref().ok_or(Error::Conflict)?;
        if tx.execute("INSERT OR REPLACE INTO local_meta(key,value) SELECT 'bootstrap_frozen:'||endpoint,dataset FROM sync_connections WHERE connection_id=? AND is_primary=1",[old])?!=1{return Err(Error::Conflict)}
    }
    if tx.prepare("SELECT 1 FROM sync_pending p WHERE NOT EXISTS(SELECT 1 FROM local_meta WHERE key='bootstrap_frozen:'||p.endpoint_id AND value=p.dataset_id) UNION ALL SELECT 1 FROM sync_outbox")?.exists([])?
    {
        return Err(Error::Conflict);
    }
    tx.execute(
        "UPDATE sync_connections SET is_primary=0 WHERE dataset=?",
        [&plan.dataset],
    )?;
    if let Some(id) = &plan.next {
        if tx.execute("UPDATE sync_connections SET is_primary=1 WHERE dataset=? AND connection_id=?",params![plan.dataset,id])?!=1{return Err(Error::Invalid)}
    }
    if tx.prepare("SELECT 1 FROM sync_cloud")?.exists([])? {
        tx.execute_batch("DELETE FROM local_meta WHERE key IN ('sync_settings','storage_usage','storage_intent');
          INSERT INTO local_meta(key,value) SELECT 'sync_settings',config FROM sync_cloud JOIN sync_connections USING(connection_id) WHERE is_primary=1;")?;
    }
    tx.commit()?;
    Ok(())
}

pub(crate) fn source(store: &LocalStore, id: Option<&str>) -> Result<SyncConnection, Error> {
    let dataset = store.sync_identity().map_err(|_| Error::Busy)?;
    store
        .sync_connections()
        .map_err(|_| Error::Busy)?
        .into_iter()
        .find(|s| s.dataset == dataset && id.map_or(s.primary, |id| id == s.connection_id))
        .ok_or(Error::Invalid)
}

pub(crate) fn initialize(store: &LocalStore, id: &str, site: &impl Site) -> Result<(), Error> {
    let s = source(store, Some(id))?;
    verify(store, &s, site)?;
    recovery::recover_prefix(store, &s.endpoint, site, &s.dataset, false).map(|_| ())
}

pub(crate) fn release_replay(
    store: &LocalStore,
    id: &str,
    site: &impl Site,
) -> Result<usize, Error> {
    let s = source(store, Some(id))?;
    verify(store, &s, site)?;
    recovery::recover_prefix(store, &s.endpoint, site, &s.dataset, true)
}

pub(crate) fn checkpoint(store: &LocalStore, id: &str, site: &impl Site) -> Result<usize, Error> {
    let s = source(store, Some(id))?;
    verify(store, &s, site)?;
    let head = site
        .head(&s.dataset)
        .map_err(|_| Error::Transport)?
        .ok_or(Error::Invalid)?;
    let data = download::build_checkpoint(site, &s.dataset, &head)?;
    verify(store, &s, site)?;
    site.publish_checkpoint(&s.dataset, &head, &data)
        .map_err(|_| Error::Transport)?;
    Ok(data.len())
}

pub(crate) fn vectors_enabled(store: &LocalStore, id: &str) -> Result<bool, Error> {
    Ok(lock(store)?
        .prepare("SELECT 1 FROM sync_vector_sites WHERE connection_id=?")?
        .exists([id])?)
}
pub(crate) fn set_vectors(store: &LocalStore, id: &str, enabled: bool) -> Result<(), Error> {
    source(store, Some(id))?;
    lock(store)?.execute(
        if enabled {
            "INSERT OR IGNORE INTO sync_vector_sites VALUES(?)"
        } else {
            "DELETE FROM sync_vector_sites WHERE connection_id=?"
        },
        [id],
    )?;
    Ok(())
}

fn fetch_missing(store: &LocalStore, site: &impl Site, dataset: &str) -> Result<(), Error> {
    for f in store
        .pending_files()
        .map_err(|_| Error::Busy)?
        .into_iter()
        .filter(|f| f.state == "missing")
    {
        let data = site
            .file(dataset, &f.key(), None)
            .map_err(|_| Error::Transport)?;
        store
            .transfer_file(&f, Some(&data))
            .map_err(|_| Error::Invalid)?;
        store.file_done(&f).map_err(|_| Error::Busy)?;
    }
    Ok(())
}

pub(crate) fn receive(
    store: &LocalStore,
    id: &str,
    site: &impl Site,
    choice: Option<(&str, &[conflicts::Choice])>,
) -> Result<usize, Error> {
    let s = source(store, Some(id))?;
    verify(store, &s, site)?;
    let n = download::download(store, &s.endpoint, site, &s.dataset, choice)?;
    fetch_missing(store, site, &s.dataset)?;
    if vectors_enabled(store, id)? {
        crate::manual_sync::vectors::run(store, site, &s.dataset, false);
    }
    Ok(n)
}

#[derive(Debug)]
pub(crate) struct Report {
    pub id: String,
    pub received: usize,
    pub vectors: String,
    pub outcome: Result<Outcome, Error>,
}

pub(crate) fn batch<P: Site>(
    store: &LocalStore,
    ids: &[String],
    sites: &HashMap<String, P>,
    mut cancelled: impl FnMut() -> bool,
    mut progress: impl FnMut(&str),
) -> Result<Vec<Report>, Error> {
    let dataset = store.sync_identity().map_err(|_| Error::Busy)?;
    let targets = store
        .upload_targets(&dataset, ids)
        .map_err(|_| Error::Invalid)?;
    let mut reports = vec![];
    let mut blocked = false;
    for s in targets {
        let mut received = 0;
        let mut vectors = String::new();
        let mut reviewing = false;
        let outcome = (|| {
            if blocked || cancelled() {
                return Err(Error::Blocked("已停止後續上傳".into()));
            }
            progress(&s.connection_id);
            let site = sites.get(&s.connection_id).ok_or(Error::Transport)?;
            verify(store, &s, site)?;
            if s.primary {
                reviewing = true;
                received =
                    transfer::reconcile_before_upload(store, &s.endpoint, site, &dataset, None)?;
                reviewing = false;
            }
            if cancelled() {
                return Err(Error::Blocked("已取消".into()));
            }
            verify(store, &s, site)?;
            {
                let db = lock(store)?;
                if db
                    .prepare("SELECT 1 FROM local_meta WHERE key='replay_recovery' AND value=?")?
                    .exists([&dataset])? && Scope::open(&db,&dataset,&s.endpoint)?.progress(&db)?.cursor.is_some()
                {
                    return Err(Error::Blocked("請先核對舊站版本鏈".into()));
                }
            }
            if s.primary {
                fetch_missing(store, site, &dataset)?;
            }
            if !s.primary {
                let (cursor, pinned) = {
                    let db = lock(store)?;
                    let scope = Scope::open(&db, &dataset, &s.endpoint)?;
                    (scope.progress(&db)?.cursor, scope.pending(&db)?.is_some() || bootstrap::pending(&db,&dataset,&s.endpoint)?)
                };
                if !pinned && site.head(&dataset).map_err(|_| Error::Transport)? != cursor {
                    return Ok(Outcome::DownloadRequired);
                }
            }
            // A local transfer flag is never proof of delivery to another site.
            for file in store.active_files().map_err(|_| Error::Busy)? {
                if cancelled() {
                    return Err(Error::Blocked("已取消".into()));
                }
                let bytes = store
                    .transfer_file(&file, None)
                    .map_err(|_| Error::Invalid)?;
                let key = file.key();
                if !site
                    .has_file(&dataset, &key)
                    .map_err(|_| Error::Transport)?
                {
                    site.file(&dataset, &key, Some(&bytes))
                        .map_err(|_| Error::Transport)?;
                }
                if site
                    .file(&dataset, &key, None)
                    .map_err(|_| Error::Transport)?
                    != bytes
                {
                    return Err(Error::Invalid);
                }
            }
            verify(store, &s, site)?;
            let result = match bootstrap::initialize(store,&dataset,&s.endpoint,site)? {
                Some(n)=>Outcome::Uploaded(n),
                None=>transfer::upload(store, &s.endpoint, site)?
            };
            if matches!(result, Outcome::Empty | Outcome::Uploaded(_))
                && vectors_enabled(store, &s.connection_id)?
            {
                vectors = crate::manual_sync::vectors::run(store, site, &dataset, true);
            }
            Ok(result)
        })();
        blocked |= reviewing && !matches!(outcome, Err(Error::Transport));
        blocked |= s.primary && matches!(outcome, Ok(Outcome::DownloadRequired));
        reports.push(Report {
            id: s.connection_id,
            received,
            vectors,
            outcome,
        });
    }
    Ok(reports)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_db::{
        create_workspace,
        sync_provider::fake::{Fault, Remote},
    };
    fn blank() -> LocalStore {
        LocalStore::open(std::path::Path::new(":memory:")).unwrap()
    }
    fn change(store: &LocalStore, name: &str) {
        create_workspace(
            &lock(store).unwrap(),
            Some(&json!({"name":name}).to_string()),
        )
        .unwrap();
    }
    #[test]
    fn sync_batch_roles_and_recovery() {
        let db = blank();
        let ds = db.sync_identity().unwrap();
        let first = Remote::at(&ds, "user1", "A");
        change(&db, "legacy");
        transfer::upload(&db, "A", &first).unwrap();
        let a = register(&db, &first, "first").unwrap();
        assert!(register(&db, &first, "duplicate").is_err());
        let second = Remote::at(&ds, "user2", "B");
        let b = register(&db, &second, "second").unwrap();
        let sites = HashMap::from([(a.clone(), first), (b.clone(), second)]);
        assert_eq!(source(&db, Some(&b)).unwrap().endpoint, "B");
        assert_eq!(source(&db, None).unwrap().endpoint, "A");
        let run = |ids: &[String]| batch(&db, ids, &sites, || false, |_| {}).unwrap();
        // A new backup can start without contacting the original site.
        sites[&a].fail_once(Fault::Head);
        assert_eq!(
            run(&[b.clone()])[0].outcome.as_ref().unwrap(),
            &Outcome::Uploaded(1)
        );
        assert!(sites[&a].head(&ds).is_err());
        assert_eq!(
            download::download(&blank(), "B", &sites[&b], &ds, None).unwrap(),
            1
        );
        let plan = preview(&db, Some(&b), &sites).unwrap();
        assert!(switch(&db, &plan, &sites, |_| false).is_err());
        change(&db, "later");
        assert!(switch(&db, &plan, &sites, |_| true).is_err());
        sites[&a].fail_once(Fault::Head);
        let result = run(&[b.clone(), a.clone()]);
        assert_eq!(result[0].id, a);
        assert!(result[0].outcome.is_err());
        assert_eq!(result[1].outcome.as_ref().unwrap(), &Outcome::Uploaded(1));
        assert_eq!(
            run(&[a.clone()])[0].outcome.as_ref().unwrap(),
            &Outcome::Uploaded(1)
        );
        let plan = preview(&db, Some(&b), &sites).unwrap();
        switch(&db, &plan, &sites, |_| true).unwrap();
        assert!(remove(&db, &b).is_err());
        let plan = preview(&db, None, &sites).unwrap();
        switch(&db, &plan, &sites, |_| true).unwrap();
        assert!(source(&db, None).is_err());
        update(&db, &a, "renamed", None::<&Remote>).unwrap();
        assert!(run(&[a.clone()])[0].outcome.is_err());
        assert!(update(&db, &a, "wrong", Some(&sites[&b])).is_err());
        update(&db, &a, "renamed", Some(&sites[&a])).unwrap();
        assert_eq!(source(&db, Some(&a)).unwrap().name, "renamed");
        remove(&db, &a).unwrap();
        let again = register(&db, &sites[&a], "again").unwrap();
        assert_ne!(again, a);
        assert!(download::cursor(&db, "A", &ds).unwrap().is_none());
        assert_eq!(receive(&db, &again, &sites[&a], None).unwrap(), 0);
        change(&db, "no-primary");
        assert_eq!(
            run(&[b.clone()])[0].outcome.as_ref().unwrap(),
            &Outcome::Uploaded(1)
        );
        let plan = preview(&db, Some(&b), &sites).unwrap();
        switch(&db, &plan, &sites, |_| true).unwrap();
        assert_eq!(source(&db, None).unwrap().connection_id, b);
        assert_eq!(
            run(&[b.clone()])[0].outcome.as_ref().unwrap(),
            &Outcome::Empty
        );
    }

    #[test]
    fn sync_batch_cancel_pending_archive() {
        let path = std::env::temp_dir().join(format!("{}.sqlite", uuid::Uuid::new_v4()));
        let db = LocalStore::open(&path).unwrap();
        let ds = db.sync_identity().unwrap();
        let mut sites = HashMap::new();
        let ids = ["A", "B"].map(|e| {
            let site = Remote::at(&ds, "private-account", e);
            let id = register(&db, &site, e).unwrap();
            sites.insert(id.clone(), site);
            id
        });
        change(&db, "data");
        let mut calls = 0;
        let result = batch(
            &db,
            &ids,
            &sites,
            || {
                calls += 1;
                calls > 2
            },
            |_| {},
        )
        .unwrap();
        assert_eq!(result[0].outcome.as_ref().unwrap(), &Outcome::Uploaded(1));
        assert!(result[1].outcome.is_err());
        sites[&ids[1]].fail_once(Fault::Commit);
        let result = batch(&db, &ids[1..], &sites, || false, |_| {}).unwrap();
        assert_eq!(result[0].outcome.as_ref().unwrap(), &Outcome::Unconfirmed);
        drop(db);
        let mut bytes = vec![];
        crate::local_db::write_archive(&path, &mut bytes).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("private-account"));
        crate::local_db::preflight::inspect(bytes.as_slice()).unwrap();
        let db = LocalStore::open(&path).unwrap();
        let result = batch(&db, &ids[1..], &sites, || false, |_| {}).unwrap();
        assert_eq!(result[0].outcome.as_ref().unwrap(), &Outcome::Uploaded(1));
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn sync_conflict_stops_batch_and_binds_review() {
        let db = blank();
        let ds = db.sync_identity().unwrap();
        let mut sites = HashMap::new();
        let ids = ["A", "B"].map(|e| {
            let site = Remote::at(&ds, "same", e);
            let id = register(&db, &site, e).unwrap();
            sites.insert(id.clone(), site);
            id
        });
        change(&db, "ws");
        let ws: String = lock(&db)
            .unwrap()
            .query_row("SELECT id FROM workspaces LIMIT 1", [], |r| r.get(0))
            .unwrap();
        crate::local_db::create_note(
            &lock(&db).unwrap(),
            Some(&json!({"workspaceId":ws,"path":"one.md","body":"base"}).to_string()),
        )
        .unwrap();
        let note: String = lock(&db)
            .unwrap()
            .query_row("SELECT id FROM notes LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let run = || batch(&db, &ids, &sites, || false, |_| {}).unwrap();
        assert!(run().iter().all(|r| r.outcome.is_ok()));
        let peer = blank();
        download::download(&peer, "A", &sites[&ids[0]], &ds, None).unwrap();
        for (device, body) in [(&db, "local"), (&peer, "remote")] {
            crate::local_db::notes::update_note(
                &lock(device).unwrap(),
                &note,
                Some(&json!({"body":body,"version":1}).to_string()),
            )
            .unwrap();
        }
        transfer::upload(&peer, "A", &sites[&ids[0]]).unwrap();
        let reports = run();
        let Err(Error::NoteConflict(token, _)) = &reports[0].outcome else {
            panic!("{reports:?}")
        };
        assert!(matches!(reports[1].outcome, Err(Error::Blocked(_))));
        assert_eq!(sites[&ids[1]].head(&ds).unwrap().unwrap(), "1");
        let choice = Some((token.as_str(), &[conflicts::Choice::Local][..]));
        assert!(receive(&db, &ids[1], &sites[&ids[1]], choice).is_err());
        receive(&db, &ids[0], &sites[&ids[0]], choice).unwrap();
        assert!(receive(&db, &ids[0], &sites[&ids[0]], choice).is_err());
        for _ in 0..2 {
            assert!(run().iter().all(|r| r.outcome.is_ok()));
        }
        let restored = blank();
        download::download(&restored, "B", &sites[&ids[1]], &ds, None).unwrap();
        assert_eq!(
            lock(&restored)
                .unwrap()
                .query_row("SELECT body FROM notes WHERE id=?", [note], |r| r
                    .get::<_, String>(0))
                .unwrap(),
            "local"
        );
    }

    #[test]
    fn sync_bootstrap_reopen_preserves_deletions(){
        let path=std::env::temp_dir().join(format!("{}.sqlite",uuid::Uuid::new_v4()));
        let db=LocalStore::open(&path).unwrap();
        let ds=db.sync_identity().unwrap();
        let a=Remote::at(&ds,"a","origin");
        let b=Remote::at(&ds,"b","new");
        change(&db,"retired");
        let id:String=lock(&db).unwrap().query_row("SELECT id FROM workspaces",[],|r|r.get(0)).unwrap();
        transfer::upload(&db,"origin",&a).unwrap();
        let old=blank();
        download::download(&old,"origin",&a,&ds,None).unwrap();
        crate::local_db::delete_workspace(&lock(&db).unwrap(),&id).unwrap();
        transfer::upload(&db,"origin",&a).unwrap();
        let bid=register(&db,&b,"new").unwrap();
        assert!(bootstrap::summary(&db,&ds,"new").unwrap().contains("空白站"));
        b.fail_once(Fault::Commit);
        assert!(bootstrap::initialize(&db,&ds,"new",&b).is_err());
        drop(db);
        let db=LocalStore::open(&path).unwrap();
        assert!(bootstrap::summary(&db,&ds,"new").unwrap().contains("繼續"));
        assert_eq!(bootstrap::initialize(&db,&ds,"new",&b).unwrap(),Some(2));
        assert_eq!(pending_count(&db,&source(&db,Some(&bid)).unwrap()).unwrap(),0);
        assert!(matches!(download::download(&old,"new",&b,&ds,None),Err(Error::Blocked(_))));
        let fresh=blank();
        download::download(&fresh,"new",&b,&ds,None).unwrap();
        assert!(bootstrap::retired(&lock(&fresh).unwrap()).unwrap().contains(&("workspace".into(),id)));
        assert_eq!(download::download(&fresh,"origin",&a,&ds,None).unwrap(),0);
        assert!(!lock(&fresh).unwrap().prepare("SELECT 1 FROM workspaces").unwrap().exists([]).unwrap());
        drop(db);
        let mut bytes=Vec::new();
        crate::local_db::write_archive(&path,&mut bytes).unwrap();
        crate::local_db::preflight::inspect(bytes.as_slice()).unwrap();
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn sync_bootstrap_takeover_resume_and_third_site(){
        let db=blank();
        let ds=db.sync_identity().unwrap();
        change(&db,"initial");
        let a=Remote::at(&ds,"a","A");
        transfer::upload(&db,"A",&a).unwrap();
        let aid=register(&db,&a,"A").unwrap();
        change(&db,"offline");
        let b=Remote::at(&ds,"b","B");
        let bid=register(&db,&b,"B").unwrap();
        let sites=HashMap::from([(bid.clone(),b)]);
        let send=||batch(&db,std::slice::from_ref(&bid),&sites,||false,|_|{}).unwrap();
        sites[&bid].fail_once(Fault::Commit);
        assert!(send()[0].outcome.is_err());
        assert!(sites[&bid].head(&ds).unwrap().is_none());
        sites[&bid].fail_once(Fault::Receipt);
        assert!(bootstrap::restart(&db,&ds,"B",&sites[&bid]).is_err());
        sites[&bid].fail_once(Fault::LostReply);
        change(&db,"during");
        assert_eq!(send()[0].outcome.as_ref().unwrap(),&Outcome::Uploaded(2));
        assert_eq!(pending_count(&db,&source(&db,Some(&bid)).unwrap()).unwrap(),1);
        assert_eq!(pending_count(&db,&source(&db,Some(&aid)).unwrap()).unwrap(),2);
        assert!(!preview_mode(&db,Some(&bid),&sites,true).unwrap().consistent());
        assert_eq!(send()[0].outcome.as_ref().unwrap(),&Outcome::Uploaded(1));
        let plan=preview_mode(&db,Some(&bid),&sites,true).unwrap();
        assert!(switch(&db,&plan,&sites,|_|false).is_err());
        switch(&db,&plan,&sites,|_|true).unwrap();
        assert!(bootstrap::frozen(&db,&ds,"A").unwrap());
        assert_eq!(source(&db,None).unwrap().connection_id,bid);
        let cold=blank();
        download::download(&cold,"B",&sites[&bid],&ds,None).unwrap();
        let c=Remote::at(&ds,"c","C");
        assert_eq!(bootstrap::initialize(&cold,&ds,"C",&c).unwrap(),Some(3));
        let restored=blank();
        assert_eq!(download::download(&restored,"C",&c,&ds,None).unwrap(),3);
        assert_eq!(lock(&restored).unwrap().query_row("SELECT count(*) FROM workspaces",[],|r|r.get::<_,i64>(0)).unwrap(),3);
        change(&cold,"unsent");
        assert!(matches!(download::download(&cold,"C-new",&c,&ds,None),Err(Error::Blocked(_))));
        assert_eq!(lock(&cold).unwrap().query_row("SELECT count(*) FROM sync_outbox",[],|r|r.get::<_,i64>(0)).unwrap(),1);
    }

    #[test]
    fn sync_checkpoint_only_to_new_site() {
        let (conn, _) = super::super::tests::history_fixture();
        let db = LocalStore {
            connection: crate::local_db::lifecycle::LiveConnection::new(
                std::path::Path::new(":memory:"),
                conn,
            ),
            semantic_index: tokio::sync::Mutex::new(()),
        };
        let ds = db.sync_identity().unwrap();
        let a = Remote::at(&ds, "account", "source");
        transfer::upload(&db, "source", &a).unwrap();
        a.publish(
            "1".into(),
            download::build_checkpoint(&a, &ds, "1").unwrap(),
        );
        let cold = blank();
        download::download(&cold, "source", &a, &ds, None).unwrap();
        let aid = register(&cold, &a, "source").unwrap();
        let b = Remote::at(&ds, "account", "backup");
        let bid = register(&cold, &b, "copy").unwrap();
        let sites = HashMap::from([(aid.clone(), a), (bid.clone(), b)]);
        let send = || batch(&cold, std::slice::from_ref(&bid), &sites, || false, |_| {}).unwrap();
        sites[&aid].fail_once(Fault::Fetch);
        sites[&bid].fail_once(Fault::Object);
        assert!(send()[0].outcome.is_err());
        let result=send(); assert!(matches!(result[0].outcome, Ok(Outcome::Uploaded(_))),"{:?}",result[0].outcome);
        let backup = &sites[&bid];
        assert!(checkpoint(&cold, &aid, backup).is_err());
        let plan = backup.compact(&ds, None).unwrap();
        assert!(backup.compact(&ds, Some("wrong")).is_err());
        backup.compact(&ds, plan["token"].as_str()).unwrap();
        checkpoint(&cold, &bid, backup).unwrap();
        assert!(backup.publish_checkpoint(&ds, "0", b"stale").is_err());
        let copy = blank();
        download::download(&copy, "backup", &sites[&bid], &ds, None).unwrap();
        for table in [
            "workspaces",
            "notes",
            "messages",
            "conversations",
            "ai_calls",
            "ai_preferences",
            "tag_pages",
            "note_history",
        ] {
            let count = |s: &LocalStore| {
                lock(s)
                    .unwrap()
                    .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| {
                        r.get::<_, i64>(0)
                    })
                    .unwrap()
            };
            assert_eq!(count(&db), count(&copy), "{table}");
        }
    }
}

#[cfg(test)]
pub(crate) fn retire_fixture(store: &LocalStore) -> String {
    let db = lock(store).unwrap();
    let w = crate::local_db::create_workspace(&db, Some(r#"{"name":"retired"}"#)).unwrap();
    let id = w["workspace"]["id"].as_str().unwrap();
    crate::local_db::delete_workspace(&db, id).unwrap();
    id.into()
}

#[cfg(test)]
pub(crate) fn assert_retired_fixture(store: &LocalStore, id: &str) {
    let db = lock(store).unwrap();
    assert!(bootstrap::retired(&db).unwrap().contains(&("workspace".into(), id.into())));
    assert!(!db.prepare("SELECT 1 FROM workspaces WHERE id=?").unwrap().exists([id]).unwrap());
}
