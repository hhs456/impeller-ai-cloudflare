use super::*;
use crate::local_db::{LocalStore, sync_store::Scope};
use download::{Incoming, cursor};
// Explicitly read only the already accepted prefix of the chosen source.
// No local rows are applied, and no other provider is contacted.
pub(super) fn recover_prefix(
    store: &LocalStore,
    endpoint: &str,
    remote: &impl Provider,
    dataset: &str,
    release: bool,
) -> Result<usize, Error> {
    let _guard = transfer::TRANSFER.try_lock().map_err(|_| Error::Busy)?;
    let _live = crate::restore_gate::GATE
        .operation()
        .map_err(|_| Error::Busy)?;
    let base = cursor(store, endpoint, dataset)?.ok_or(Error::Invalid)?;
    let mut next = Some(base.clone());
    let mut seen = HashSet::new();
    let mut chunks = Vec::new();
    let mut verified = HashMap::new();
    let mut remaining = HARD_BYTES;
    while let Some(at) = next.take() {
        if !seen.insert(at.clone()) || seen.len() > HARD_OPS {
            return Err(Error::Invalid);
        }
        let raw = remote.fetch(dataset, &at).map_err(|_| Error::Transport)?;
        remaining = remaining.checked_sub(raw.len()).ok_or(Error::Limit)?;
        let bundle: Incoming = decode_history(&raw)?;
        if bundle.dataset_id != dataset
            || bundle.format_version != 1
            || bundle.operations.is_empty()
            || bundle.device_id.trim().is_empty()
            || bundle.bundle_id.trim().is_empty()
            || !matches!(remote.receipt(dataset,&bundle.bundle_id).map_err(|_|Error::Transport)?,Receipt::Committed{cursor} if cursor==at)
        {
            return Err(Error::Invalid);
        }
        next = bundle.parent_cursor;
        validate_references(&bundle.operations, next.is_none())?;
        for op in &bundle.operations {
            let value = serde_json::to_value(op).map_err(|_| Error::Invalid)?;
            let digest: [u8; 32] = Sha256::digest(value.to_string()).into();
            if verified
                .insert(op.op_id.clone(), digest)
                .is_some_and(|prior| prior != digest)
            {
                return Err(Error::Invalid);
            }
        }
        chunks.push(bundle.operations);
    }
    remote.before_apply().map_err(|_| Error::Transport)?;
    let mut db = store.connection.lock().map_err(|_| Error::Busy)?;
    let tx = db.transaction()?;
    let scope = Scope::open(&tx, dataset, endpoint)?;
    if scope.progress(&tx)?.cursor != Some(base)
        || scope.pending(&tx)?.is_some()
        || super::super::restore_offline(&tx)?
    {
        return Err(Error::PendingMismatch);
    }
    // Never discard the only rebuild path or a pinned payload. The source
    // must still contain the entire prefix, including previously retired rows.
    if release {
        if tx.prepare("SELECT 1 FROM sync_pending UNION ALL SELECT 1 FROM sync_outbox
            UNION ALL SELECT 1 FROM local_meta WHERE key GLOB 'pending_upload:*' OR key='replay_recovery'")?.exists([])?
            || tx.query_row("SELECT count(*) FROM sync_connections c JOIN sync_bindings b USING(connection_id)
                WHERE c.dataset=? AND b.authorized=1",[dataset],|r|r.get::<_,i64>(0))?<2
            || tx.prepare("SELECT 1 FROM sync_processed p JOIN sync_connections c ON c.dataset=p.dataset_id
                WHERE c.dataset=? AND NOT EXISTS(SELECT 1 FROM sync_processed q WHERE q.dataset_id=c.dataset
                AND q.endpoint_id=c.endpoint AND q.op_id=p.op_id AND q.digest=p.digest)")?.exists([dataset])?{
            return Err(Error::Conflict)
        }
        validate_replay(&tx, dataset)?;
        {
            let mut stmt =
                tx.prepare("SELECT DISTINCT op_id,digest FROM sync_processed WHERE dataset_id=?")?;
            let mut rows = stmt.query([dataset])?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                if verified.get(&id) != Some(&row.get::<_, [u8; 32]>(1)?) {
                    return Err(Error::Conflict);
                }
            }
        }
        let count = tx.execute("DELETE FROM sync_replay WHERE dataset=?", [dataset])?;
        tx.commit()?;
        return Ok(count);
    }
    let mut added = 0;
    // Insert the missing prefix before later accepted batches, preserving order.
    let mut seq: i64 = tx.query_row("SELECT coalesce(min(seq),1) FROM sync_replay", [], |r| {
        r.get(0)
    })?;
    for chunk in chunks {
        let key = new_id("prefix");
        for op in chunk.into_iter().rev() {
            let value = serde_json::to_value(&op).map_err(|_| Error::Invalid)?;
            let raw = value.to_string();
            let digest: [u8; 32] = Sha256::digest(&raw).into();
            if tx
                .prepare(
                    "SELECT 1 FROM sync_processed WHERE dataset_id=? AND op_id=? AND digest<>?",
                )?
                .exists(params![dataset, op.op_id, digest])?
            {
                return Err(Error::Invalid);
            }
            scope.remember(&tx, &op.op_id, &digest)?;
            if tx
                .prepare("SELECT 1 FROM sync_replay WHERE dataset=? AND op_id=?")?
                .exists(params![dataset, op.op_id])?
            {
                delivery::record(&tx, dataset, &key, &value)?;
                continue;
            }
            added += 1;
            seq = seq.checked_sub(1).ok_or(Error::Limit)?;
            tx.execute(
                "INSERT INTO sync_replay(seq,dataset,op_id,operation,chunk) VALUES(?,?,?,?,?)",
                params![seq, dataset, op.op_id, raw, key],
            )?;
        }
    }
    tx.execute(
        "DELETE FROM local_meta WHERE key='replay_recovery' AND value=? AND NOT EXISTS(
        SELECT 1 FROM sync_processed p WHERE p.dataset_id=? AND NOT EXISTS(
        SELECT 1 FROM sync_replay r WHERE r.dataset=p.dataset_id AND r.op_id=p.op_id))",
        params![dataset, dataset],
    )?;
    tx.commit()?;
    Ok(added)
}
