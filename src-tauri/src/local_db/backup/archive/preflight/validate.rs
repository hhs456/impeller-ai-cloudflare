use super::*;
use crate::local_db::sync_store::Scope;

pub(super) fn check(db: &Connection, dataset: &str) -> Result<u64> {
    if db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? != "ok"
        || db.prepare("PRAGMA foreign_key_check")?.exists([])?
    {
        return Err("invalid SQLite staging database".into());
    }
    if db.prepare(include_str!("invalid.sql"))?.exists([])? {
        return Err("invalid scope, reference or revision chain".into());
    }
    sync_bundle::validate_backup_references(db).map_err(|_| "invalid historical references")?;
    if db.table_exists(None,"sync_replay")? {
        sync_bundle::validate_replay(db,dataset).map_err(|_|"invalid replay")?;
    }
    sync_bundle::bootstrap::validate_lineage(db,dataset).map_err(|_|"invalid bootstrap history")?;
    let mut endpoints = db.prepare("SELECT endpoint_id,parent_cursor FROM sync_pending")?;
    let mut rows = endpoints.query([])?;
    let mut pending = 0;
    while let Some(row) = rows.next()? {
        let endpoint: String = row.get(0)?;
        let parent: Option<String> = row.get(1)?;
        let scope = Scope::open(db, dataset, &endpoint).map_err(|_| "invalid scope")?;
        if scope.progress(db).map_err(|_| "invalid cursor")?.cursor != parent {
            return Err("pending cursor mismatch".into());
        }
        // Existing pinned batches must reproduce exactly. Never create a manifest
        // for an unpinned endpoint or guess a missing legacy parent.
        sync_bundle::prepare(db, &endpoint, parent.as_deref())
            .map_err(|_| "pending mismatch")?
            .ok_or("missing pending batch")?;
        pending += 1;
    }
    let manifests: u64 = db.query_row(
        "SELECT count(*) FROM local_meta WHERE key GLOB 'pending_upload:*'",
        [],
        |r| r.get(0),
    )?;
    Ok(manifests.checked_sub(pending).ok_or("missing manifest")?)
}
