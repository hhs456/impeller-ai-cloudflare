//! Fetch an immutable suffix before opening a local transaction.
use super::*;
use crate::local_db::{LocalStore, sync_store::Scope};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Incoming {
    format_version: u32,
    dataset_id: String,
    device_id: String,
    bundle_id: String,
    parent_cursor: Option<String>,
    operations: Vec<Operation>,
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
    let (current, base) = {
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
        let base = scope.progress(&db)?.cursor;
        (dataset, base)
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
        return Ok(0);
    }
    let mut next = head.clone();
    let mut seen = HashSet::new();
    let mut bundles = HashSet::new();
    let mut chain = Vec::new();
    let mut devices = HashMap::new();
    let mut remaining = HARD_BYTES;
    let mut count = 0;
    while next != base {
        let cursor = next.take().ok_or(Error::Invalid)?;
        if cursor.trim().is_empty() || chain.len() >= 256 || !seen.insert(cursor.clone()) {
            return Err(Error::Invalid);
        }
        let bytes = remote
            .fetch(&dataset, &cursor)
            .map_err(|_| Error::Transport)?;
        remaining = remaining.checked_sub(bytes.len()).ok_or(Error::Limit)?;
        let bundle: Incoming = serde_json::from_slice(&bytes).map_err(|_| Error::Invalid)?;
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
    if remote.head(&dataset).map_err(|_| Error::Transport)? != head {
        return Err(Error::Blocked(
            "下載期間雲端已有更新，請重新開始下載。".into(),
        ));
    }
    remote.before_apply().map_err(|_| Error::Transport)?;
    let mut db = lock()?;
    let tx = db.transaction()?;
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
        if bundles.contains(&batch.id) || batch.parent != base {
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
    let mut applied = 0;
    let mut ops: Vec<_> = chain.into_iter().rev().flatten().collect();
    let matched = super::conflicts::deletions::matching_deletes(&tx, &ops)?;
    let edits = super::conflicts::Edits::prepare(&tx, &ops, &devices, head.as_deref(), choice)?;
    super::conflicts::deletions::order(&tx, &mut ops)?;
    for op in ops {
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
        if matched.contains(&op.op_id) {
            scope.remember(&tx, &op.op_id, &digest)?;
            applied += 1;
            continue;
        }
        if let Err(error) = super::apply::write(&tx, &op) {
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
