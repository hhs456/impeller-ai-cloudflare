//! Native orchestration for providers enrolled in the multi-site protocol.
//! Cloudflare continues through manual_sync until the object contract is available.

use super::*;
use crate::local_db::{LocalStore, SyncConnection, sync_store::Scope};
use transfer::Outcome;

// Identity comes from the authenticated provider, never from the upload request.
pub(crate) trait Site: Provider {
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
        WHERE connection_id=? AND provider='simulation' AND is_primary=0",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or(Error::Conflict)?;
    let scope = Scope::open(&tx, &dataset, &endpoint)?;
    if scope.pending(&tx)?.is_some()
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
    tx.execute("DELETE FROM sync_connections WHERE connection_id=?", [id])?;
    tx.commit()?;
    Ok(())
}

fn verify(store: &LocalStore, s: &SyncConnection, site: &impl Site) -> Result<(), Error> {
    let (account, endpoint) = site.identity()?;
    let db = lock(store)?;
    Scope::open(&db, &s.dataset, endpoint)?;
    if endpoint!=s.endpoint || !site.ready() || !db.prepare("SELECT 1 FROM sync_connections JOIN sync_bindings USING(connection_id)
        WHERE connection_id=? AND dataset=? AND endpoint=? AND is_primary=? AND authorized=1 AND account=? AND provider='simulation'")?
        .exists(params![s.connection_id,s.dataset,endpoint,s.primary,account])?{return Err(Error::Unsupported)}
    Ok(())
}

#[derive(PartialEq, Debug)]
pub(crate) struct Preview {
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

pub(crate) fn pending_count(store: &LocalStore, s: &SyncConnection) -> Result<i64, Error> {
    let db = lock(store)?;
    Ok(db.query_row(
        "SELECT count(*) FROM (
        SELECT op_id FROM sync_processed WHERE dataset_id=?1 UNION SELECT op_id FROM sync_outbox
        EXCEPT SELECT op_id FROM sync_processed WHERE dataset_id=?1 AND endpoint_id=?2)",
        params![s.dataset, s.endpoint],
        |r| r.get(0),
    )?)
}

#[cfg(debug_assertions)]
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
    let dataset = store.sync_identity().map_err(|_| Error::Busy)?;
    let mut heads = vec![];
    let mut current = None;
    for s in store.sync_connections().map_err(|_| Error::Busy)? {
        if s.dataset != dataset || (!s.primary && next != Some(&s.connection_id)) {
            continue;
        }
        let site = sites.get(&s.connection_id).ok_or(Error::Unsupported)?;
        verify(store, &s, site)?;
        let head = site.head(&dataset).map_err(|_| Error::Transport)?;
        if head != download::cursor(store, &s.endpoint, &dataset)? {
            return Err(Error::Conflict);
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
    let pending = db.query_row("SELECT (SELECT count(*) FROM sync_pending)+(SELECT count(*) FROM local_meta WHERE key='replay_recovery' OR key GLOB 'pending_upload:*')", [], |r| r.get(0))?;
    // With the primary disabled, a backup may already have acknowledged
    // the whole local prefix. Promotion can then retire those exact rows.
    let edits = db.query_row("SELECT count(*) FROM sync_outbox o WHERE NOT EXISTS(
        SELECT 1 FROM sync_connections c JOIN sync_processed p ON p.dataset_id=c.dataset AND p.endpoint_id=c.endpoint
        JOIN sync_replay r ON r.dataset=c.dataset AND r.op_id=p.op_id
        WHERE c.connection_id=? AND p.op_id=o.op_id AND json_extract(r.operation,'$.newRevisionId')=o.new_revision_id)",
        [next], |r| r.get(0))?;
    let missing=db.query_row("SELECT count(*) FROM sync_processed p JOIN sync_connections c ON c.dataset=p.dataset_id
        WHERE c.dataset=? AND (c.is_primary=1 OR c.connection_id=?) AND NOT EXISTS(
        SELECT 1 FROM sync_processed q WHERE q.dataset_id=c.dataset AND q.endpoint_id=c.endpoint AND q.op_id=p.op_id AND q.digest=p.digest)",
        params![dataset,next],|r|r.get(0))?;
    Ok(Preview {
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
    if preview(store, plan.next.as_deref(), sites)? != *plan {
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
    if tx
        .prepare("SELECT 1 FROM sync_pending UNION ALL SELECT 1 FROM sync_outbox")?
        .exists([])?
    {
        return Err(Error::Conflict);
    }
    tx.execute(
        "UPDATE sync_connections SET is_primary=0 WHERE dataset=? AND provider='simulation'",
        [&plan.dataset],
    )?;
    if let Some(id) = &plan.next {
        if tx.execute("UPDATE sync_connections SET is_primary=1 WHERE dataset=? AND connection_id=? AND provider='simulation'",params![plan.dataset,id])?!=1{return Err(Error::Invalid)}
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

pub(crate) fn receive(
    store: &LocalStore,
    id: &str,
    site: &impl Site,
    choice: Option<(&str, &[conflicts::Choice])>,
) -> Result<usize, Error> {
    let s = source(store, Some(id))?;
    verify(store, &s, site)?;
    download::download(store, &s.endpoint, site, &s.dataset, choice)
}

#[derive(Debug)]
pub(crate) struct Report {
    pub id: String,
    pub received: usize,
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
                    .exists([&dataset])?
                {
                    return Err(Error::Blocked("請先核對舊站版本鏈".into()));
                }
                // No simulation object store yet. Never report a metadata-only copy as complete.
                if db.prepare("SELECT 1 FROM workspace_files WHERE deleted_at IS NULL
                    UNION ALL SELECT 1 FROM sync_outbox WHERE resource_type='attachment_event'
                    UNION ALL SELECT 1 FROM sync_replay WHERE json_extract(operation,'$.resourceType')='attachment_event'")?.exists([])?{
                    return Err(Error::Unsupported)
                }
            }
            transfer::upload(store, &s.endpoint, site)
        })();
        blocked |= reviewing && !matches!(outcome, Err(Error::Transport));
        blocked |= s.primary && matches!(outcome, Ok(Outcome::DownloadRequired));
        reports.push(Report {
            id: s.connection_id,
            received,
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
        assert!(run(&[b.clone()])[0].outcome.is_err());
        initialize(&db, &a, &sites[&a]).unwrap();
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
        assert!(send()[0].outcome.is_err());
        sites[&aid].fail_once(Fault::Fetch);
        assert!(initialize(&cold, &aid, &sites[&aid]).is_err());
        assert!(send()[0].outcome.is_err());
        initialize(&cold, &aid, &sites[&aid]).unwrap();
        assert!(matches!(send()[0].outcome, Ok(Outcome::Uploaded(_))));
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
