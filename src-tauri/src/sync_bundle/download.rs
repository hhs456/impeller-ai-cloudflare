//! Fetch an immutable suffix before opening a local transaction.
use super::*;
use crate::local_db::{LocalStore, sync_store::Scope};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Incoming {
    pub(super) format_version: u32,
    pub(super) dataset_id: String,
    pub(super) device_id: String,
    pub(super) bundle_id: String,
    pub(super) parent_cursor: Option<String>,
    pub(super) operations: Vec<Operation>,
}

fn empty(db: &Connection) -> Result<bool, Error> {
    Ok(!db
        .prepare(
            "SELECT 1 FROM workspaces UNION ALL SELECT 1 FROM sync_outbox
            UNION ALL SELECT 1 FROM sync_progress UNION ALL SELECT 1 FROM sync_pending
            UNION ALL SELECT 1 FROM sync_processed UNION ALL SELECT 1 FROM ai_calls
            UNION ALL SELECT 1 FROM ai_preferences UNION ALL SELECT 1 FROM note_history
            UNION ALL SELECT 1 FROM local_meta WHERE key IN ('file_limits','shared_profile','storage_intent')",
        )?
        .exists([])?)
}

pub(crate) fn download(
    store: &LocalStore,
    endpoint: &str,
    remote: &impl Provider,
    requested: &str,
    choice: Option<(&str, &[super::conflicts::Choice])>,
) -> Result<usize, Error> {
    let _transfer = transfer::TRANSFER.try_lock().map_err(|_| Error::Busy)?;
    let _live = crate::restore_gate::GATE
        .operation()
        .map_err(|_| Error::Busy)?;
    let lock = || store.connection.lock().map_err(|_| Error::Busy);
    let (current, base, vacant) = {
        let db = lock()?;
        if super::super::restore_offline(&db)? {
            return Err(Error::Unsupported);
        }
        let dataset: String = db.query_row(
            "SELECT value FROM local_meta WHERE key='dataset_id'",
            [],
            |r| r.get(0),
        )?;
        let scope = Scope::open(&db, &dataset, endpoint)?;
        if bootstrap::pending(&db,&dataset,endpoint)? {
            return Err(Error::Blocked("這個同步站的初始化尚未確認。請再次手動上傳，或在進階修復選擇重新準備未完成的初始化。".into()))
        }
        let base = scope.progress(&db)?.cursor;
        let vacant=empty(&db)? && !delivery::enrolled(&db,requested)?;
        (dataset, base, vacant)
    };
    let dataset = requested.to_owned();
    let join = current != dataset;
    if join && base.is_some() {
        return Err(Error::Blocked(
            "已有其他資料集的同步紀錄，請檢查同步設定。".into(),
        ));
    }
    let head = remote.head(&dataset).map_err(|_| Error::Transport)?;
    if join && head.is_none() {
        return Err(Error::Invalid);
    }
    if head == base {
        if choice.is_some() {
            return Err(Error::Conflict);
        }
        return Ok(0);
    }
    let observed = head.ok_or(Error::Invalid)?;
    let window = remote
        .window(&dataset, base.as_deref(), vacant, &observed)
        .map_err(|_| Error::Transport)?;
    let (head, checkpoint) = match window {
        Some(w) => (Some(w.through), w.checkpoint),
        None => (Some(observed.clone()), None),
    };
    if head == base || head.as_ref().is_none_or(|h| h.trim().is_empty()) {
        return Err(Error::Invalid);
    }
    if checkpoint.is_some() && (!vacant || base.is_some() || choice.is_some()) {
        return Err(Error::Conflict);
    }
    let stop = checkpoint
        .as_ref()
        .map(|(cursor, _)| cursor.clone())
        .or_else(|| base.clone());
    let mut next = head.clone();
    let mut seen = HashSet::new();
    let mut bundles = HashSet::new();
    let mut chain = Vec::new();
    let mut snapshot = checkpoint.as_ref().map(|(cursor,bytes)|bootstrap::read_baseline(bytes,cursor)).transpose()?.flatten();
    let mut devices = HashMap::new();
    let mut remaining = HARD_BYTES;
    let mut count = 0;
    while next != stop {
        let cursor = next.take().ok_or(Error::Invalid)?;
        if cursor.trim().is_empty() || chain.len() >= HARD_OPS || !seen.insert(cursor.clone()) {
            return Err(Error::Invalid);
        }
        let bytes = remote
            .fetch(&dataset, &cursor)
            .map_err(|_| Error::Transport)?;
        remaining = remaining.checked_sub(bytes.len()).ok_or(Error::Limit)?;
        #[derive(Deserialize)]
        struct Format { #[serde(rename="formatVersion")] version:u32 }
        if serde_json::from_slice::<Format>(&bytes).map_err(|_|Error::Invalid)?.version==3 {
            if stop.is_some() || choice.is_some() {
                return Err(Error::Blocked("此站從另一份本機資料建立。已保留本機變更，請先匯出備份並使用空白裝置還原，再比對差異。".into()))
            }
            snapshot=Some(bootstrap::receive(remote,&dataset,&cursor,&bytes)?);
            break;
        }
        let bundle: Incoming = super::decode_history(&bytes)?;
        count += bundle.operations.len();
        if count > HARD_OPS {
            return Err(Error::Limit);
        }
        if bundle.format_version != 1
            || bundle.dataset_id != dataset
            || bundle.device_id.trim().is_empty()
            || bundle.bundle_id.trim().is_empty()
            || !bundles.insert(bundle.bundle_id.clone())
            || bundle.operations.is_empty()
            || !matches!(remote.receipt(&dataset,&bundle.bundle_id).map_err(|_|Error::Transport)?,Receipt::Committed{cursor: confirmed} if confirmed==cursor)
        {
            return Err(Error::Invalid);
        }
        next = bundle.parent_cursor;
        validate_references(&bundle.operations, next.is_none())?;
        let device: std::sync::Arc<str> = bundle.device_id.into();
        for op in &bundle.operations {
            if matches!(
                op.resource_type.as_str(),
                "note" | "message" | "conversation" | "ai_preferences" | "workspace" | "tag"
            ) {
                devices.insert(op.new_revision_id.clone(), device.clone());
            }
        }
        chain.push(bundle.operations);
    }
    if remote.head(&dataset).map_err(|_| Error::Transport)? != Some(observed) {
        return Err(Error::Blocked(
            "下載期間雲端已有更新，請重新開始下載。".into(),
        ));
    }
    remote.before_apply().map_err(|_| Error::Transport)?;
    let mut db = lock()?;
    let tx = db.transaction()?;
    let install_snapshot=snapshot.is_some() && empty(&tx)?;
    if (checkpoint.is_some() || (snapshot.is_some() && vacant)) && !install_snapshot && !empty(&tx)? {
        return Err(Error::Conflict);
    }
    if join {
        let occupied = "SELECT 1 FROM workspaces UNION ALL SELECT 1 FROM sync_outbox
            UNION ALL SELECT 1 FROM sync_progress UNION ALL SELECT 1 FROM sync_pending
            UNION ALL SELECT 1 FROM sync_processed UNION ALL SELECT 1 FROM ai_calls
            UNION ALL SELECT 1 FROM ai_preferences";
        if tx.prepare(occupied)?.exists([])? {
            return Err(Error::Blocked(
                "裝置已有資料，請使用空白裝置加入其他資料集。".into(),
            ));
        }
        if tx.execute(
            "UPDATE local_meta SET value=?1 WHERE key='dataset_id' AND value=?2",
            params![dataset, current],
        )? != 1
        {
            return Err(Error::Invalid);
        }
    }
    let scope = Scope::open(&tx, &dataset, endpoint)?;
    let mut progress = scope.progress(&tx)?;
    if progress.cursor != base || super::super::restore_offline(&tx)? {
        return Err(Error::PendingMismatch);
    }
    if let Some(batch) = scope.pending(&tx)? {
        // The remote advanced from the pinned parent. Reconcile our own receipt via upload first.
        if snapshot.is_some() || bundles.contains(&batch.id) || batch.parent != base {
            return Err(Error::PendingMismatch);
        }
        tx.execute(
            "DELETE FROM sync_pending WHERE dataset_id=?1 AND endpoint_id=?2",
            params![dataset, endpoint],
        )?;
        tx.execute(
            "DELETE FROM local_meta WHERE key=?1",
            [scope.manifest_key()],
        )?;
    }
    tx.execute_batch("PRAGMA defer_foreign_keys=ON")?;
    let from_checkpoint = checkpoint.is_some() || install_snapshot;
    let unknown_legacy = base.is_none() && snapshot.is_none() && tx.prepare("SELECT 1 FROM local_meta WHERE key='bootstrap_generation'")?.exists([])?;
    let mut applied = if let Some(s)=snapshot {
        if install_snapshot {
            s.install(&tx,&dataset,&scope)?
        } else {
            s.attach(&tx,&dataset,&scope)?;
            0
        }
    } else if let Some((cursor, bytes)) = checkpoint {
        tx.execute("INSERT OR REPLACE INTO local_meta(key,value) VALUES('bootstrap_legacy',?)",[&dataset])?;
        crate::local_db::preflight::checkpoint::install(&tx, &dataset, &cursor, &bytes)
            .map_err(|_| Error::Blocked("同步基準驗證失敗，未套用資料。".into()))?
    } else {
        0
    };
    if from_checkpoint {
        tx.execute("INSERT OR REPLACE INTO local_meta(key,value)
            SELECT 'unread_note:' || id, revision_id FROM notes", [])?;
    }
    let ops = chain.into_iter().rev();
    // Filter before conflict detection and unread markers, in the apply transaction.
    let multi=delivery::enrolled(&tx,&dataset)?;
    let retired=bootstrap::retired(&tx)?;
    let mut deletions=Vec::new();
    let mut fresh=Vec::new();
    let mut identities=HashMap::new();
    for chunk in ops {
      let chunk_id=new_id("replay");
      let mut groups=HashMap::new();
      for op in chunk {
        let value=serde_json::to_value(&op).map_err(|_|Error::Invalid)?;
        let digest:[u8;32]=Sha256::digest(value.to_string()).into();
        if let Some(prior)=identities.insert(op.op_id.clone(),digest) {
            if prior!=digest {return Err(Error::Invalid)}
            continue;
        }
        if tx.prepare("SELECT 1 FROM sync_processed WHERE dataset_id=?1 AND op_id=?2 AND digest<>?3")?
            .exists(params![dataset,op.op_id,digest])? { return Err(Error::Invalid); }
        let known=tx.prepare("SELECT 1 FROM sync_processed WHERE dataset_id=?1 AND op_id=?2")?
            .exists(params![dataset,op.op_id])?;
        if multi && let Some(group)=&op.group_id {
            if groups.insert(group.clone(),known).is_some_and(|prior|prior!=known){return Err(Error::Conflict)}
        }
        if known {
            if multi && !delivery::backup(&tx,&dataset,endpoint)? {
                tx.execute("DELETE FROM sync_outbox WHERE op_id=? AND new_revision_id=?",params![op.op_id,op.new_revision_id])?;
            }
            scope.remember(&tx,&op.op_id,&digest)?;
            continue;
        }
        if unknown_legacy || (op.base_revision_id.is_none() && retired.contains(&(op.resource_type.clone(),op.resource_id.clone()))) {
            return Err(Error::Blocked("舊站含有無法核對的變更，已停止以避免還原刪除的資料。請保留備份並在空白裝置比對。".into()))
        }
        if matches!(op.change,Change::Tombstone|Change::TagTombstone{..}){deletions.push(value.clone());}
        if multi {
            // A local branch already committed on another site cannot be
            // silently rebased by the single-site conflict resolver.
            if tx.prepare("SELECT 1 FROM sync_outbox o JOIN sync_replay r ON r.op_id=o.op_id
                WHERE r.dataset=? AND o.resource_type=? AND o.resource_id=?")?
                .exists(params![dataset,op.resource_type,op.resource_id])? {return Err(Error::Conflict)}
            delivery::record(&tx,&dataset,&chunk_id,&value)?;
        }
        fresh.push(op);
      }
    }
    let review_scope=serde_json::to_string(&(dataset.as_str(),endpoint,&head)).map_err(|_|Error::Invalid)?;
    let mut ops=fresh;
    let edits = super::conflicts::Edits::prepare(&tx, &ops, &devices, Some(&review_scope), choice)?;
    super::conflicts::deletions::order(&tx, &mut ops)?;
    let mut received_notes = Vec::new();
    let mut verified_end = 0;
    for (i, op) in ops.iter().enumerate() {
        let digest: [u8; 32] = Sha256::digest(
            serde_json::to_value(&op)
                .map_err(|_| Error::Invalid)?
                .to_string(),
        )
        .into();
        if let Some(existing) = scope.processed(&tx, &op.op_id)? {
            if existing != digest {
                return Err(Error::Invalid);
            }
            continue;
        }
        if op.resource_type == "note" {
            received_notes.push(op);
        }
        if edits.matched.contains(&op.op_id) {
            scope.remember(&tx, &op.op_id, &digest)?;
            applied += 1;
            continue;
        }
        let batch = op
            .group_id
            .as_deref()
            .is_some_and(|s| s.starts_with("batchmove_"));
        if batch && i >= verified_end {
            verified_end = i + ops[i..]
                .iter()
                .take_while(|o| o.group_id == op.group_id)
                .count();
            let group = &ops[i..verified_end];
            for member in group {
                if edits.matched.contains(&member.op_id)
                    || scope.processed(&tx, &member.op_id)?.is_some()
                {
                    return Err(Error::Conflict);
                }
            }
            super::apply::verify_move(&tx, group)?;
        }
        if let Err(error) = super::apply::write_checked(&tx, op, batch, Some((i.checked_sub(1).and_then(|j| ops.get(j)),ops.get(i+1)))) {
            return Err(match error {
                Error::Conflict => super::conflicts::blocked(&tx, &op)?,
                Error::Storage(rusqlite::Error::SqliteFailure(ref e, _))
                    if e.code == rusqlite::ErrorCode::ConstraintViolation =>
                {
                    Error::Blocked(format!(
                        "{} {} 名稱、路徑或關聯重複。請檢查同名資料並重新命名。",
                        op.resource_type,
                        match &op.change {
                            Change::Upsert(v) => v["path"]
                                .as_str()
                                .or(v["name"].as_str())
                                .or(v["title"].as_str())
                                .unwrap_or(&op.resource_id),
                            _ => &op.resource_id,
                        }
                    ))
                }
                other => other,
            });
        }
        scope.remember(&tx, &op.op_id, &digest)?;
        applied += 1;
    }
    edits.finish(&tx, choice.map_or(&[][..], |(_, choices)| choices))?;
    if tx.prepare("PRAGMA foreign_key_check")?.exists([])?
        || tx
            .prepare(include_str!(
                "../local_db/backup/archive/preflight/invalid.sql"
            ))?
            .exists([])?
    {
        return Err(Error::Invalid);
    }
    // Only mark remote revisions that survived conflict resolution and deletion.
    {
        let mut mark = tx.prepare("INSERT OR REPLACE INTO local_meta(key,value)
            SELECT 'unread_note:' || id, revision_id FROM notes WHERE id=?1 AND revision_id=?2")?;
        for op in received_notes {
            mark.execute(params![op.resource_id, op.new_revision_id])?;
        }
    }
    tx.execute("DELETE FROM local_meta WHERE key GLOB 'unread_note:*'
        AND NOT EXISTS (SELECT 1 FROM notes WHERE id=substr(local_meta.key,13)
            AND revision_id=local_meta.value)", [])?;
    bootstrap::record_deletions(&tx,&deletions)?;
    progress.cursor = head;
    progress.downloaded_at = Some(tx.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        [],
        |r| r.get(0),
    )?);
    scope.save(&tx, &progress)?;
    tx.commit()?;
    Ok(applied)
}

pub(crate) fn cursor(
    store: &LocalStore,
    endpoint: &str,
    dataset: &str,
) -> Result<Option<String>, Error> {
    let db = store.connection.lock().map_err(|_| Error::Busy)?;
    Ok(Scope::open(&db, dataset, endpoint)?.progress(&db)?.cursor)
}

// Construct a materialized checkpoint by replaying committed remote operations
// into a disposable database. Never serialize the device's working database.
pub(crate) fn build_checkpoint(
    remote: &impl Provider,
    dataset: &str,
    expected: &str,
) -> Result<Vec<u8>, Error> {
    let scratch = LocalStore::open(std::path::Path::new(":memory:"))?;
    let endpoint = "checkpoint-builder";
    let mut seen = HashSet::new();
    loop {
        if remote
            .head(dataset)
            .map_err(|_| Error::Transport)?
            .as_deref()
            != Some(expected)
        {
            return Err(Error::Conflict);
        }
        download(&scratch, endpoint, remote, dataset, None)?;
        let at = cursor(&scratch, endpoint, dataset)?.ok_or(Error::Invalid)?;
        if at == expected {
            break;
        }
        if !seen.insert(at) || seen.len() > HARD_OPS {
            return Err(Error::Limit);
        }
    }
    let db = scratch.connection.lock().map_err(|_| Error::Busy)?;
    if db
        .prepare("SELECT 1 FROM sync_outbox UNION ALL SELECT 1 FROM sync_pending")?
        .exists([])?
    {
        return Err(Error::Invalid);
    }
    // Retention affects only the isolated projection. Older devices can still
    // replay archived bundles without rewriting their own retention policy.
    let scopes = db
        .prepare("SELECT DISTINCT workspace_id FROM note_history")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for scope in scopes {
        let plan =
            crate::local_db::history::workspace(&db, &scope, json!({"action":"plan","limit":30}))
                .map_err(|_| Error::Invalid)?;
        crate::local_db::history::workspace(
            &db,
            &scope,
            json!({"action":"clean","limit":30,"token":plan["token"]}),
        )
        .map_err(|_| Error::Invalid)?;
    }
    if let Some(bytes)=bootstrap::baseline(&db,dataset,expected)?{return Ok(bytes)}
    let bytes = crate::local_db::preflight::checkpoint::encode(&db, dataset, expected)
        .map_err(|_| Error::Limit)?;
    drop(db);
    drop(scratch);
    let verify = Connection::open_in_memory()?;
    crate::local_db::migration::migrate(&verify)?;
    let tx = verify.unchecked_transaction()?;
    tx.execute_batch("PRAGMA defer_foreign_keys=ON")?;
    tx.execute(
        "UPDATE local_meta SET value=? WHERE key='dataset_id'",
        [dataset],
    )?;
    crate::local_db::preflight::checkpoint::install(&tx, dataset, expected, &bytes)
        .map_err(|_| Error::Invalid)?;
    tx.commit()?;
    Ok(bytes)
}

#[cfg(test)]
#[test]
fn checkpoint_long_chain_and_offline_edits() {
    use crate::local_db::{
        create_note, create_workspace, sync_provider::fake::Remote, update_note,
    };
    let device = || LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let source = device();
    let dataset = source.sync_identity().unwrap();
    let remote = Remote::new(&dataset);
    let push = || transfer::upload(&source, "test", &remote).unwrap();
    let receive = |s: &LocalStore| download(s, "test", &remote, &dataset, None);
    let (w, n) = {
        let db = source.connection.lock().unwrap();
        let w =
            create_workspace(&db, Some(r#"{"name":"main"}"#)).unwrap()["workspace"]["id"].clone();
        crate::local_db::folders::create(&db,w.as_str().unwrap(),json!({"path":"空白"})).unwrap();
        let n = create_note(
            &db,
            Some(&json!({"workspaceId":w,"path":"test.md","body":"first"}).to_string()),
        )
        .unwrap();
        (w, n["note"]["id"].as_str().unwrap().to_owned())
    };
    push();
    let offline = device();
    receive(&offline).unwrap();
    create_note(
        &offline.connection.lock().unwrap(),
        Some(&json!({"workspaceId":w,"path":"local.md","body":"offline"}).to_string()),
    )
    .unwrap();
    let edit = |i| {
        update_note(
            &source.connection.lock().unwrap(),
            &n,
            Some(&json!({"version":i,"body":format!("{} {i}","文".repeat(60))}).to_string()),
        )
        .unwrap();
        push();
    };
    for i in 1..=257 {
        edit(i);
    }
    assert!(build_checkpoint(&remote, &dataset, "257").is_err());
    let raw = build_checkpoint(&remote, &dataset, "258").unwrap();
    let view: Value = serde_json::from_slice(&raw).unwrap();
    assert!(view["rows"].as_array().unwrap().iter().any(|r|r[0]=="note_folders" && r[1]["path"]=="空白"));
    assert!(
        view["rows"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| !r[0].as_str().unwrap().starts_with("sync_"))
    );
    assert!(
        view["rows"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| r[0] == "note_history")
            .count()
            <= 32
    );
    let mut bad: Value = serde_json::from_slice(&raw).unwrap();
    bad["rows"]
        .as_array_mut()
        .unwrap()
        .push(json!(["local_meta",{"key":"device_id","value":"wrong"}]));
    remote.publish("258".into(), serde_json::to_vec(&bad).unwrap());
    let fresh = device();
    let identity = fresh.sync_identity().unwrap();
    assert!(receive(&fresh).is_err());
    assert_eq!(identity, fresh.sync_identity().unwrap());
    remote.publish("258".into(), raw);
    edit(258);
    receive(&fresh).unwrap();
    assert_eq!(
        cursor(&fresh, "test", &dataset).unwrap().as_deref(),
        Some("259")
    );
    for v in ["129", "257", "259"] {
        receive(&offline).unwrap();
        assert_eq!(
            cursor(&offline, "test", &dataset).unwrap().as_deref(),
            Some(v)
        );
    }
    for store in [&fresh, &offline] {
        let db = store.connection.lock().unwrap();
        assert_eq!(
            db.query_row("SELECT version FROM notes WHERE id=?", [&n], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            259
        );
        let histories = db
            .query_row("SELECT count(*) FROM note_history", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap();
        if std::ptr::eq(store, &fresh) {
            assert!((31..=33).contains(&histories))
        } else {
            assert_eq!(histories, 258)
        }
    }
    assert_eq!(
        transfer::upload(&offline, "test", &remote).unwrap(),
        transfer::Outcome::Uploaded(1)
    );
    receive(&fresh).unwrap();
    assert_eq!(
        fresh
            .connection
            .lock()
            .unwrap()
            .query_row("SELECT body FROM notes WHERE path='local.md'", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
        "offline"
    );
}
