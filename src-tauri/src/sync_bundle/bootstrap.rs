//! A v3 root publishes an immutable manifest, never synthetic edits.
//! Install only into empty stores. Existing devices must prove equality.
use super::*;
use crate::local_db::sync_provider::{Content, ObjectError};

fn object_error(e: ObjectError) -> Error {
    match e {
        ObjectError::Invalid => Error::Invalid,
        ObjectError::Incomplete => Error::Conflict,
        ObjectError::Transport | ObjectError::Authorization => Error::Transport,
    }
}
use crate::local_db::{LocalStore, preflight::checkpoint, sync_store::Scope};
use base64::{Engine, engine::general_purpose::STANDARD};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use rusqlite::Transaction;
use std::{
    collections::BTreeMap,
    io::{Read, Write},
};

const BLOCK: usize = 2 << 20;
const LIMIT: usize = 128 << 20;
fn hash(b: &[u8]) -> String {
    format!("{:x}", Sha256::digest(b))
}
fn encode<T: Serialize>(v: &T) -> Result<Vec<u8>, Error> {
    serde_json::to_vec(v).map_err(|_| Error::Invalid)
}
fn decode<T: serde::de::DeserializeOwned>(b: &[u8]) -> Result<T, Error> {
    serde_json::from_slice(b).map_err(|_| Error::Invalid)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Root {
    format_version: u32,
    dataset_id: String,
    bundle_id: String,
    parent_cursor: Option<String>,
    // Providers count the manifest entries for bounded restore windows.
    operations: Vec<String>,
    digest: String,
    size: usize,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Snapshot {
    version: u32,
    generation: String,
    rows: String,
    covered: BTreeMap<String, [u8; 32]>,
    deleted: Deletions,
}
fn key(ds: &str, endpoint: &str) -> String {
    format!(
        "bootstrap_job:{}",
        hash(json!([ds, endpoint]).to_string().as_bytes())
    )
}
fn meta(db: &Connection, k: &str) -> Result<Option<String>, Error> {
    Ok(db
        .query_row("SELECT value FROM local_meta WHERE key=?", [k], |r| {
            r.get(0)
        })
        .optional()?)
}
pub(super) fn pending(db: &Connection, ds: &str, ep: &str) -> Result<bool, Error> {
    Ok(db
        .prepare("SELECT 1 FROM local_meta WHERE key=?")?
        .exists([key(ds, ep)])?)
}
type Deletions = BTreeMap<String, (String, String, String)>;
pub(super) fn record_deletions(tx: &Transaction<'_>, ops: &[Value]) -> Result<(), Error> {
    let mut deleted = Deletions::new();
    for op in ops {
        if op["change"] == "tombstone" || op["change"].get("tagTombstone").is_some() {
            let field = |key: &str| op[key].as_str().map(str::to_owned).ok_or(Error::Invalid);
            deleted.insert(
                field("opId")?,
                (
                    field("resourceType")?,
                    field("resourceId")?,
                    field("newRevisionId")?,
                ),
            );
        }
    }
    merge_deletions(tx, &deleted)
}
fn merge_deletions(tx: &Transaction<'_>, deleted: &Deletions) -> Result<(), Error> {
    if !deleted.is_empty() {
        let raw = serde_json::to_string(deleted).map_err(|_| Error::Invalid)?;
        tx.execute(
            "INSERT INTO local_meta(key,value) VALUES('bootstrap_deleted',?)
            ON CONFLICT(key) DO UPDATE SET value=json_patch(local_meta.value,excluded.value)",
            [raw],
        )?;
    }
    Ok(())
}
pub(super) fn retired(db: &Connection) -> Result<HashSet<(String, String)>, Error> {
    let rows: Deletions = meta(db, "bootstrap_deleted")?
        .map(|v| decode(v.as_bytes()))
        .transpose()?
        .unwrap_or_default();
    Ok(rows.into_values().map(|(kind, id, _)| (kind, id)).collect())
}
pub(in crate::local_db) fn validate_lineage(db: &Connection, ds: &str) -> Result<(), Error> {
    if let Some(raw) = meta(db, "bootstrap_deleted")? {
        let rows: Deletions = decode(raw.as_bytes())?;
        let mut q = db.prepare("SELECT 1 FROM sync_processed WHERE dataset_id=? AND op_id=?")?;
        for (op, (kind, id, rev)) in rows {
            if kind.is_empty() || id.is_empty() || rev.is_empty() || !q.exists(params![ds, op])? {
                return Err(Error::Invalid);
            }
        }
    }
    Ok(())
}

fn outbox(db: &Connection) -> Result<Vec<Operation>, Error> {
    let mut stmt=db.prepare("SELECT op_id,resource_type,resource_id,scope_id,base_revision_id,new_revision_id,group_id,payload_json FROM sync_outbox ORDER BY rowid")?;
    let mut rows = stmt.query([])?;
    let mut ops = Vec::new();
    while let Some(row) = rows.next()? {
        let kind: String = row.get(1)?;
        let id: String = row.get(2)?;
        let scope: String = row.get(3)?;
        let raw: String = row.get(7)?;
        let change = project(&kind, &id, &scope, &raw)?;
        ops.push(Operation {
            note_history: note_history(&kind, &raw)?,
            op_id: row.get(0)?,
            resource_type: kind,
            resource_id: id,
            scope_id: scope,
            base_revision_id: row.get(4)?,
            new_revision_id: row.get(5)?,
            group_id: row.get(6)?,
            change,
        });
    }
    Ok(ops)
}
fn digest(op: &Operation) -> Result<[u8; 32], Error> {
    let v = serde_json::to_value(op).map_err(|_| Error::Invalid)?;
    Ok(Sha256::digest(v.to_string()).into())
}
impl Snapshot {
    fn capture(db: &Connection, ds: &str) -> Result<Self, Error> {
        let generation = meta(db, "bootstrap_generation")?.unwrap_or_else(|| new_id("generation"));
        let rows = String::from_utf8(
            checkpoint::encode_local(db, ds, &generation).map_err(|_| Error::Limit)?,
        )
        .map_err(|_| Error::Invalid)?;
        let mut s = Self {
            version: 1,
            generation,
            rows,
            covered: BTreeMap::new(),
            deleted: meta(db, "bootstrap_deleted")?
                .map(|v| decode(v.as_bytes()))
                .transpose()?
                .unwrap_or_default(),
        };
        let mut stmt =
            db.prepare("SELECT DISTINCT op_id,digest FROM sync_processed WHERE dataset_id=?")?;
        let mut rows = stmt.query([ds])?;
        while let Some(r) = rows.next()? {
            if s.covered.insert(r.get(0)?, r.get(1)?).is_some() {
                return Err(Error::Conflict);
            }
        }
        let mut mark = |op: Operation| -> Result<(), Error> {
            let d = digest(&op)?;
            if s.covered
                .insert(op.op_id.clone(), d)
                .is_some_and(|old| old != d)
            {
                return Err(Error::Conflict);
            }
            if matches!(op.change, Change::Tombstone | Change::TagTombstone { .. }) {
                s.deleted.insert(
                    op.op_id,
                    (op.resource_type, op.resource_id, op.new_revision_id),
                );
            }
            Ok(())
        };
        for op in outbox(db)? {
            mark(op)?
        }
        validate_replay(db, ds)?;
        let mut stmt = db.prepare("SELECT operation FROM sync_replay WHERE dataset=?")?;
        let mut rows = stmt.query([ds])?;
        while let Some(r) = rows.next()? {
            mark(decode(r.get::<_, String>(0)?.as_bytes())?)?
        }
        Ok(s)
    }
    pub(super) fn attach(
        &self,
        tx: &Transaction<'_>,
        ds: &str,
        scope: &Scope,
    ) -> Result<(), Error> {
        // An old device may attach without replacing rows only on exact equality.
        let blocked = || {
            Error::Blocked("此站的資料與本機不同。請先匯出本機備份，再用空白裝置下載並比對，避免覆蓋尚未同步的變更。".into())
        };
        if tx
            .prepare("SELECT 1 FROM sync_pending UNION ALL SELECT 1 FROM sync_outbox")?
            .exists([])?
            || meta(tx, "bootstrap_generation")?.is_some_and(|g| g != self.generation)
        {
            return Err(blocked());
        }
        let rows =
            checkpoint::encode_local(tx, ds, &self.generation).map_err(|_| Error::Invalid)?;
        // v1 replay assigns updated_at at application time. It is not a revision.
        let comparable = |bytes: &[u8]| -> Result<Value, Error> {
            let mut data: Value = decode(bytes)?;
            for row in data["rows"].as_array_mut().ok_or(Error::Invalid)? {
                if row[1]["revision_id"].is_string() {
                    row[1]
                        .as_object_mut()
                        .ok_or(Error::Invalid)?
                        .remove("updated_at");
                }
            }
            Ok(data)
        };
        if comparable(&rows)? != comparable(self.rows.as_bytes())?
            || Self::capture(tx, ds)?.covered != self.covered
        {
            return Err(blocked());
        }
        self.remember(tx, scope)
    }
    fn remember(&self, tx: &Transaction<'_>, scope: &Scope) -> Result<(), Error> {
        if self.version != 1
            || self.generation.len() > 100
            || !self.generation.starts_with("generation_")
            || self.deleted.keys().any(|k| !self.covered.contains_key(k))
        {
            return Err(Error::Invalid);
        }
        for (id, d) in &self.covered {
            scope.remember(tx, id, d)?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO local_meta(key,value) VALUES('bootstrap_generation',?)",
            [&self.generation],
        )?;
        merge_deletions(tx, &self.deleted)?;
        Ok(())
    }
    pub(super) fn install(
        &self,
        tx: &Transaction<'_>,
        ds: &str,
        scope: &Scope,
    ) -> Result<usize, Error> {
        let n = checkpoint::install_local(tx, ds, &self.generation, self.rows.as_bytes())
            .map_err(|_| Error::Invalid)?;
        self.remember(tx, scope)?;
        validate_lineage(tx, ds)?;
        Ok(if self.covered.is_empty() {
            n
        } else {
            self.covered.len()
        })
    }
    fn verify(&self, ds: &str) -> Result<(), Error> {
        let db = Connection::open_in_memory()?;
        crate::local_db::migration::migrate(&db)?;
        let tx = db.unchecked_transaction()?;
        tx.execute_batch("PRAGMA defer_foreign_keys=ON")?;
        tx.execute("UPDATE local_meta SET value=? WHERE key='dataset_id'", [ds])?;
        self.install(&tx, ds, &Scope::open(&tx, ds, "bootstrap-verify")?)?;
        tx.commit()?;
        Ok(())
    }
}
// Stream JSON into gzip and bound the uncompressed input without a second
// snapshot-sized serialization buffer. The on-disk v3 format is unchanged.
struct LimitedWriter<W> {
    inner: W,
    remaining: usize,
}
impl<W: Write> Write for LimitedWriter<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if buf.len() > self.remaining {
            return Err(std::io::ErrorKind::FileTooLarge.into());
        }
        let n = self.inner.write(buf)?;
        self.remaining -= n;
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}
fn pack(s: &Snapshot) -> Result<Vec<u8>, Error> {
    let mut writer = LimitedWriter {
        inner: std::io::BufWriter::with_capacity(65536, GzEncoder::new(Vec::new(), Compression::fast())),
        remaining: LIMIT,
    };
    serde_json::to_writer(&mut writer, s).map_err(|e| {
        if e.io_error_kind() == Some(std::io::ErrorKind::FileTooLarge) { Error::Limit } else { Error::Invalid }
    })?;
    writer.inner.into_inner().map_err(|_| Error::Invalid)?.finish().map_err(|_| Error::Invalid)
}
fn unpack(data: &[u8]) -> Result<Snapshot, Error> {
    let mut reader = GzDecoder::new(data).take(LIMIT as u64 + 1);
    let snap = serde_json::from_reader(std::io::BufReader::new(&mut reader));
    if reader.limit() == 0 { return Err(Error::Limit); }
    snap.map_err(|_| Error::Invalid)
}

// Compare the pinned SQLite value in place, without allocating two full
// base64 strings while holding the final write transaction.
fn matches_job(db: &Connection, job: &str, data: &[u8]) -> Result<bool, Error> {
    let mut stmt = db.prepare("SELECT value FROM local_meta WHERE key=?")?;
    let mut rows = stmt.query([job])?;
    let Some(row) = rows.next()? else { return Ok(false) };
    let rusqlite::types::ValueRef::Text(mut saved) = row.get_ref(0)? else { return Ok(false) };
    for chunk in data.chunks(3 * 16384) {
        let encoded = STANDARD.encode(chunk);
        let Some(rest) = saved.strip_prefix(encoded.as_bytes()) else { return Ok(false) };
        saved = rest;
    }
    Ok(saved.is_empty())
}
fn manifest(ds: &str, data: &[u8]) -> Root {
    let digest = hash(data);
    Root {
        format_version: 3,
        dataset_id: ds.into(),
        bundle_id: format!("init_{digest}"),
        parent_cursor: None,
        operations: data.chunks(BLOCK).map(hash).collect(),
        digest,
        size: data.len(),
    }
}
pub(super) fn receive(
    remote: &impl Provider,
    ds: &str,
    cursor: &str,
    raw: &[u8],
) -> Result<Snapshot, Error> {
    let root: Root = decode(raw)?;
    if root.dataset_id != ds
        || root.size == 0
        || root.size > LIMIT
        || root.parent_cursor.is_some()
        || root.format_version != 3
        || root.operations.len() != root.size.div_ceil(BLOCK)
        || root.bundle_id != format!("init_{}", root.digest)
        || !matches!(remote.receipt(ds,&root.bundle_id).map_err(|_|Error::Transport)?,Receipt::Committed{cursor:c} if c==cursor)
    {
        return Err(Error::Invalid);
    }
    if root.digest.len() != 64 || !root.digest.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(Error::Invalid);
    }
    let mut data = Vec::with_capacity(root.size);
    for (i, k) in root.operations.iter().enumerate() {
        remote
            .bootstrap_progress(i, root.operations.len())
            .map_err(|_| Error::Transport)?;
        if k.len() != 64 || !k.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Error::Invalid);
        }
        let part = remote
            .read_part(ds, Content { digest: k, size: (root.size - data.len()).min(BLOCK) })
            .map_err(object_error)?
            .ok_or(Error::Invalid)?;
        data.extend(part)
    }
    remote
        .bootstrap_progress(root.operations.len(), root.operations.len())
        .map_err(|_| Error::Transport)?;
    if hash(&data) != root.digest {
        return Err(Error::Invalid);
    }
    unpack(&data)
}

// Keep old clients from skipping the v3 root through a v1 acceleration checkpoint.
const PREFIX: &[u8] = b"IBS1";
pub(super) fn baseline(db: &Connection, ds: &str, cursor: &str) -> Result<Option<Vec<u8>>, Error> {
    if meta(db, "bootstrap_generation")?.is_none() {
        return Ok(None);
    }
    let snap = Snapshot::capture(db, ds)?;
    snap.verify(ds)?;
    let mut bytes = PREFIX.to_vec();
    bytes.extend(Sha256::digest(cursor));
    bytes.extend(pack(&snap)?);
    if bytes.len() > 32 << 20 {
        return Err(Error::Limit);
    }
    Ok(Some(bytes))
}
pub(super) fn read_baseline(bytes: &[u8], cursor: &str) -> Result<Option<Snapshot>, Error> {
    if !bytes.starts_with(PREFIX) {
        return Ok(None);
    }
    if bytes.get(4..36) != Some(&Sha256::digest(cursor)[..]) {
        return Err(Error::Invalid);
    }
    unpack(&bytes[36..]).map(Some)
}
pub(super) fn verify_root(
    remote: &impl Provider,
    ds: &str,
    cursor: &str,
    raw: &[u8],
    expected: &str,
) -> Result<(), Error> {
    if decode::<Root>(raw)?.bundle_id != expected {
        return Err(Error::Conflict);
    }
    receive(remote, ds, cursor, raw)?.verify(ds)
}
pub(crate) fn frozen(store: &LocalStore, ds: &str, ep: &str) -> Result<bool, Error> {
    let db = store.connection.lock().map_err(|_| Error::Busy)?;
    Ok(meta(&db, &format!("bootstrap_frozen:{ep}"))?.as_deref() == Some(ds))
}

pub(super) fn staged_id(store: &LocalStore, ds: &str, ep: &str) -> Result<Option<String>, Error> {
    let raw = {
        let db = store.connection.lock().map_err(|_| Error::Busy)?;
        meta(&db, &key(ds, ep))?
    };
    raw.map(|s| {
        STANDARD
            .decode(s)
            .map(|bytes| manifest(ds, &bytes).bundle_id)
            .map_err(|_| Error::Invalid)
    })
    .transpose()
}

// Only a user-confirmed repair may release an uncommitted local pin.
pub(crate) fn restart(
    store: &LocalStore,
    ds: &str,
    ep: &str,
    remote: &impl Provider,
) -> Result<(), Error> {
    let _guard = transfer::TRANSFER.try_lock().map_err(|_| Error::Busy)?;
    if frozen(store, ds, ep)? {
        return Err(Error::Conflict);
    }
    let id = staged_id(store, ds, ep)?.ok_or(Error::Conflict)?;
    if !matches!(
        remote.receipt(ds, &id).map_err(|_| Error::Transport)?,
        Receipt::Unconfirmed
    ) {
        return Err(Error::PendingMismatch);
    }
    let mut db = store.connection.lock().map_err(|_| Error::Busy)?;
    let tx = db.transaction()?;
    let scope = Scope::open(&tx, ds, ep)?;
    if scope.progress(&tx)?.cursor.is_some()
        || scope.pending(&tx)?.is_some()
        || super::super::restore_offline(&tx)?
    {
        return Err(Error::Conflict);
    }
    let text = meta(&tx, &key(ds, ep))?.ok_or(Error::Conflict)?;
    let bytes = STANDARD.decode(text).map_err(|_| Error::Invalid)?;
    let abandoned = manifest(ds, &bytes);
    if abandoned.bundle_id != id { return Err(Error::Conflict); }
    let mut candidates = abandoned_parts(&tx, ds, ep)?;
    candidates.extend(abandoned.operations);
    save_parts(&tx, ds, ep, &candidates)?;
    if tx.execute("DELETE FROM local_meta WHERE key=?", [key(ds, ep)])? != 1 {
        return Err(Error::Conflict);
    }
    tx.commit()?;
    Ok(())
}
type Parts = std::collections::BTreeSet<String>;

fn abandoned_parts(db: &Connection, ds: &str, ep: &str) -> Result<Parts, Error> {
    let saved = meta(db, &format!("abandoned:{}", key(ds, ep)))?;
    let parts: Parts = saved.map(|s| decode(s.as_bytes())).transpose()?.unwrap_or_default();
    if parts.iter().any(|k| k.len() != 64 || !k.bytes().all(|b| b.is_ascii_hexdigit())) {
        return Err(Error::Invalid);
    }
    Ok(parts)
}

fn save_parts(db: &Connection, ds: &str, ep: &str, parts: &Parts) -> Result<(), Error> {
    db.execute("INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)",
        params![format!("abandoned:{}", key(ds, ep)), serde_json::to_string(parts).map_err(|_| Error::Invalid)?])?;
    Ok(())
}

// The plan stays in the native command across the confirmation dialog.
// Never infer ownership from a filename or an incomplete remote listing.
#[derive(PartialEq, Eq)]
pub(crate) struct Cleanup {
    root: String,
    head: String,
    checked: Parts,
    pub count: usize,
    pub bytes: usize,
    eligible: Parts,
}

pub(crate) fn preview_cleanup(store: &LocalStore, ds: &str, ep: &str, remote: &impl Provider) -> Result<Option<Cleanup>, Error> {
    if frozen(store, ds, ep)? { return Err(Error::Conflict); }
    let (root, checked) = {
        let db = store.connection.lock().map_err(|_| Error::Busy)?;
        let checked = abandoned_parts(&db, ds, ep)?;
        if checked.is_empty() { return Ok(None); }
        if pending(&db, ds, ep)? || super::super::restore_offline(&db)? {
            return Err(Error::Conflict);
        }
        let root = meta(&db, &format!("bootstrap_root:{ep}"))?.ok_or(Error::Conflict)?;
        (root, checked)
    };
    let head = remote.head(ds).map_err(|_| Error::Transport)?.ok_or(Error::Conflict)?;
    let raw = remote.fetch(ds, &root).map_err(|_| Error::Transport)?;
    verify_root(remote, ds, &root, &raw, &root)?;
    let live: Parts = decode::<Root>(&raw)?.operations.into_iter().collect();
    let mut eligible = Parts::new();
    let mut bytes = 0usize;
    for k in checked.difference(&live) {
        if let Some(part) = remote.bootstrap_part(ds, k, None).map_err(object_error)? {
            if part.is_empty() || part.len() > BLOCK || hash(&part) != *k { return Err(Error::Invalid); }
            bytes = bytes.checked_add(part.len()).ok_or(Error::Limit)?;
            eligible.insert(k.clone());
        }
    }
    if remote.head(ds).map_err(|_| Error::Transport)?.as_ref() != Some(&head) {
        return Err(Error::Conflict);
    }
    Ok(Some(Cleanup { root, head, checked, count: eligible.len(), bytes, eligible }))
}

pub(crate) fn apply_cleanup(store: &LocalStore, ds: &str, ep: &str, remote: &impl Provider, approved: &Cleanup) -> Result<(), Error> {
    let _guard = transfer::TRANSFER.try_lock().map_err(|_| Error::Busy)?;
    if preview_cleanup(store, ds, ep, remote)?.as_ref() != Some(approved) { return Err(Error::Conflict); }
    for k in &approved.eligible {
        remote.retire_part(ds, &approved.root, k).map_err(object_error)?;
    }
    let mut db = store.connection.lock().map_err(|_| Error::Busy)?;
    let tx = db.transaction()?;
    let mut remaining = abandoned_parts(&tx, ds, ep)?;
    remaining.retain(|k| !approved.checked.contains(k));
    save_parts(&tx, ds, ep, &remaining)?;
    tx.commit()?;
    Ok(())
}

fn needed(db: &Connection, ds: &str, ep: &str) -> Result<bool, Error> {
    let scope = Scope::open(db, ds, ep)?;
    if scope.progress(db)?.cursor.is_some() || scope.pending(db)?.is_some() {
        return Ok(false);
    }
    Ok(pending(db,ds,ep)? || db.prepare("SELECT 1 FROM sync_processed p WHERE dataset_id=?1 AND NOT EXISTS
            (SELECT 1 FROM sync_replay r WHERE r.dataset=?1 AND r.op_id=p.op_id)
            UNION ALL SELECT 1 FROM sync_progress WHERE dataset_id=?1 AND cursor IS NOT NULL AND NOT EXISTS
            (SELECT 1 FROM sync_processed WHERE dataset_id=?1 AND endpoint_id=sync_progress.endpoint_id)
            UNION ALL SELECT 1 FROM local_meta WHERE key IN ('bootstrap_generation','bootstrap_legacy')")?.exists([ds])?)
}

pub(crate) fn planned(store: &LocalStore, ds: &str, ep: &str) -> Result<bool, Error> {
    let db = store.connection.lock().map_err(|_| Error::Busy)?;
    needed(&db, ds, ep)
}
pub(crate) fn summary(store: &LocalStore, ds: &str, ep: &str) -> Result<String, Error> {
    let db = store.connection.lock().map_err(|_| Error::Busy)?;
    if !needed(&db, ds, ep)? {
        return Ok(String::new());
    }
    let resume = pending(&db, ds, ep)?;
    let (notes,history,chats,files,bytes,missing):(i64,i64,i64,i64,i64,i64)=db.query_row(
        "SELECT (SELECT count(*) FROM notes),(SELECT count(*) FROM note_history),
        (SELECT count(*) FROM conversations),count(*),coalesce(sum(size_bytes),0),
        count(*) FILTER(WHERE coalesce(s.state,'ready')='missing')
        FROM workspace_files f LEFT JOIN local_file_state s ON f.id=s.file_id WHERE f.deleted_at IS NULL",
        [],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?)))?;
    let action = if resume {
        "繼續上次初始化。之後新增的變更請再手動上傳。"
    } else {
        "空白站將從本機建立。"
    };
    let warning = if missing > 0 {
        format!("缺少 {missing} 個附件，請從其他裝置或備份補齊後再試。")
    } else {
        String::new()
    };
    Ok(format!(
        "{action}目前本機有 {notes} 篇筆記、{history} 筆歷史、{chats} 個對話及 {files} 個附件（約 {:.1} MiB）。{warning}其他裝置未傳回的變更不在其中，舊裝置可能需備份後重新比對。\n",
        bytes as f64 / 1048576.0
    ))
}

pub(crate) fn initialize(
    store: &LocalStore,
    ds: &str,
    ep: &str,
    remote: &(impl Provider + crate::local_db::sync_provider::Objects),
) -> Result<Option<usize>, Error> {
    let _guard = transfer::TRANSFER.try_lock().map_err(|_| Error::Busy)?;
    let _live = crate::restore_gate::GATE
        .operation()
        .map_err(|_| Error::Busy)?;
    let lock = || store.connection.lock().map_err(|_| Error::Busy);
    let job = key(ds, ep);
    let (scope, staged) = {
        if frozen(store, ds, ep)? {
            return Err(Error::Conflict);
        }
        let db = lock()?;
        let scope = Scope::open(&db, ds, ep)?;
        if scope.progress(&db)?.cursor.is_some() || scope.pending(&db)?.is_some() {
            return Ok(None);
        }
        let staged = meta(&db, &job)?;
        if staged.is_none() && !needed(&db, ds, ep)? {
            return Ok(None);
        }
        (scope, staged)
    };
    let head = remote.head(ds).map_err(|_| Error::Transport)?;
    let resuming = staged.is_some();
    let (data, mut snap) = if let Some(s) = staged {
        let data = STANDARD.decode(s).map_err(|_| Error::Invalid)?;
        let snap = unpack(&data)?;
        snap.verify(ds)?;
        (data, snap)
    } else {
        if head.is_some() {
            return Err(Error::Conflict);
        }
        let snap = {
            let db = lock()?;
            let tx = db.unchecked_transaction()?;
            if super::super::restore_offline(&tx)? {
                return Err(Error::Unsupported);
            }
            let s = Snapshot::capture(&tx, ds)?;
            tx.commit()?;
            s
        };
        snap.verify(ds)?;
        let data = pack(&snap)?;
        if data.len() > LIMIT {
            return Err(Error::Limit);
        }
        let db = lock()?;
        let tx = db.unchecked_transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO local_meta(key,value) VALUES('bootstrap_generation',?)",
            [&snap.generation],
        )?;
        tx.execute(
            "INSERT INTO local_meta(key,value) VALUES(?,?)",
            params![job, STANDARD.encode(&data)],
        )?;
        tx.commit()?;
        (data, snap)
    };
    let root = manifest(ds, &data);
    let id = &root.bundle_id;
    let raw = encode(&root)?;

    let receipt = || remote.receipt(ds, id).map_err(|_| Error::Transport);
    let cursor = match receipt()? {
        Receipt::Committed { cursor } => cursor,
        Receipt::Unconfirmed => {
            if head.is_some() {
                return Err(Error::Conflict);
            }
            let files: Value = decode(snap.rows.as_bytes())?;
            for row in files["rows"].as_array().ok_or(Error::Invalid)? {
                if row[0] != "workspace_files" || !row[1]["deleted_at"].is_null() {
                    continue;
                }
                let f = &row[1];
                let field = |k: &str| f[k].as_str().ok_or(Error::Invalid);
                let key = format!(
                    "{}/{}/{}",
                    field("workspace_id")?,
                    field("id")?,
                    field("sha256")?
                );
                let b = remote.file(ds, &key, None).map_err(|_| {
                    Error::Blocked("初始化缺少附件，請先從其他裝置或備份補齊。".into())
                })?;
                Content {
                    digest: field("sha256")?,
                    size: f["size_bytes"].as_u64().and_then(|n| n.try_into().ok()).ok_or(Error::Invalid)?,
                }.verify(&b).map_err(object_error)?;
            }
            drop(files);
            drop(std::mem::take(&mut snap.rows));
            let mut parts = data.chunks(BLOCK).enumerate();
            for keys in root.operations.chunks(32) {
                // A resumed job may already have every part. Avoid an extra
                // round trip when every byte must be read back anyway.
                let flags = if resuming { None } else {
                    remote.check_parts(ds, keys).map_err(object_error)?
                };
                if flags.as_ref().is_some_and(|v| v.len() != keys.len()) {
                    return Err(Error::Conflict);
                }
                for (j, digest) in keys.iter().enumerate() {
                    let (i, b) = parts.next().ok_or(Error::Invalid)?;
                    remote.bootstrap_progress(i, root.operations.len()).map_err(|_| Error::Transport)?;
                    let content = Content { digest, size: b.len() };
                    remote.ensure_part(ds, content, b, flags.as_ref().map(|v| v[j])).map_err(object_error)?;
                }
            }
            remote
                .bootstrap_progress(root.operations.len(), root.operations.len())
                .map_err(|_| Error::Transport)?;
            let result = remote.commit(ds, None, id, &raw);
            match receipt()? {
                Receipt::Committed { cursor } => cursor,
                Receipt::Unconfirmed if matches!(result, Ok(Commit::StaleHead)) => {
                    return Err(Error::Conflict);
                }
                _ => return Err(Error::PendingMismatch),
            }
        }
    };
    if remote.fetch(ds, &cursor).map_err(|_| Error::Transport)? != raw {
        return Err(Error::Invalid);
    }
    remote.before_apply().map_err(|_| Error::Transport)?;
    let mut db = lock()?;
    let tx = db.transaction()?;
    let mut progress = scope.progress(&tx)?;
    if progress.cursor.is_some()
        || scope.pending(&tx)?.is_some()
        || super::super::restore_offline(&tx)?
        || !matches_job(&tx, &job, &data)?
        || meta(&tx, "bootstrap_generation")?.is_some_and(|g| g != snap.generation)
    {
        return Err(Error::PendingMismatch);
    }
    let backup = delivery::backup(&tx, ds, ep)?;
    for op in outbox(&tx)? {
        if let Some(expected) = snap.covered.get(&op.op_id) {
            if digest(&op)? != *expected {
                return Err(Error::Conflict);
            }
            delivery::record(
                &tx,
                ds,
                id,
                &serde_json::to_value(&op).map_err(|_| Error::Invalid)?,
            )?;
            if !backup {
                tx.execute(
                    "DELETE FROM sync_outbox WHERE op_id=? AND new_revision_id=?",
                    params![op.op_id, op.new_revision_id],
                )?;
            }
        }
    }
    snap.remember(&tx, &scope)?;
    progress.cursor = Some(cursor);
    progress.uploaded_at = Some(tx.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        [],
        |r| r.get(0),
    )?);
    scope.save(&tx, &progress)?;
    tx.execute("DELETE FROM local_meta WHERE key=?", [job])?;
    tx.execute(
        "DELETE FROM local_meta WHERE key='replay_recovery' AND value=?",
        [ds],
    )?;
    tx.execute(
        "INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)",
        params![format!("bootstrap_root:{ep}"), id],
    )?;
    tx.commit()?;
    Ok(Some(snap.covered.len()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_db::sync_provider::fake::Remote;
    #[test]
    fn sync_bootstrap_stream_compatibility() {
        let snap = Snapshot {
            version: 1, generation: "generation_fixture".into(),
            rows: "sample\n\"".repeat(400_000), covered: BTreeMap::new(), deleted: BTreeMap::new(),
        };
        let raw = encode(&snap).unwrap();
        let mut old = GzEncoder::new(Vec::new(), Compression::fast());
        old.write_all(&raw).unwrap();
        assert_eq!(unpack(&old.finish().unwrap()).unwrap().rows, snap.rows);
        let packed = pack(&snap).unwrap();
        let mut plain = Vec::new();
        GzDecoder::new(packed.as_slice()).read_to_end(&mut plain).unwrap();
        assert_eq!(plain, raw);
        assert!(unpack(&packed[..packed.len()-1]).is_err());
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE local_meta(key TEXT,value TEXT)").unwrap();
        db.execute("INSERT INTO local_meta VALUES('job',?)", [STANDARD.encode(&raw)]).unwrap();
        assert!(matches_job(&db, "job", &raw).unwrap());
        assert!(!matches_job(&db, "job", &raw[..raw.len()-1]).unwrap());
    }
    #[test]
    fn sync_bootstrap_rejects_incomplete_and_corrupted_parts() {
        let remote = Remote::new("ds");
        let data = vec![7; BLOCK + 123];
        let root = manifest("ds", &data);
        let raw = encode(&root).unwrap();
        remote.commit("ds", None, &root.bundle_id, &raw).unwrap();
        remote
            .bootstrap_part("ds", &root.operations[0], Some(&data[..BLOCK]))
            .unwrap();
        assert!(matches!(
            receive(&remote, "ds", "1", &raw),
            Err(Error::Invalid)
        ));
        remote
            .bootstrap_part("ds", &root.operations[1], Some(&[8; 123]))
            .unwrap();
        assert!(matches!(
            receive(&remote, "ds", "1", &raw),
            Err(Error::Invalid)
        ));
        let db = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let original = db.sync_identity().unwrap();
        assert!(download::download(&db, "source", &remote, "ds", None).is_err());
        assert_eq!(db.sync_identity().unwrap(), original);
    }
}

#[cfg(test)]
pub(crate) fn cleanup_contract(
    store: &LocalStore, ds: &str, site: &(impl Provider + crate::local_db::sync_provider::Objects),
) {
    use crate::local_db::sync_provider::fake::Remote;
    manager::sample(store).unwrap();
    transfer::upload(store, "origin", &Remote::new(ds)).unwrap();
    let old = b"abandoned snapshot bytes";
    let digest = hash(old);
    site.bootstrap_part(ds, &digest, Some(old)).unwrap();
    store.connection.lock().unwrap().execute(
        "INSERT INTO local_meta(key,value) VALUES(?,?)", params![key(ds,"site"), STANDARD.encode(old)]
    ).unwrap();
    restart(store,ds,"site",site).unwrap();
    assert!(preview_cleanup(store,ds,"site",site).is_err());
    assert_eq!(initialize(store,ds,"site",site).unwrap(),Some(2));
    let root = site.head(ds).ok().flatten().unwrap();
    let raw = site.fetch(ds,&root).ok().unwrap();
    let live = decode::<Root>(&raw).unwrap().operations[0].clone();
    {
        let db = store.connection.lock().unwrap();
        let mut parts = abandoned_parts(&db, ds, "site").unwrap();
        parts.insert(live.clone());
        save_parts(&db, ds, "site", &parts).unwrap();
    }
    let preview = || preview_cleanup(store,ds,"site",site).unwrap().unwrap();
    let first = preview();
    assert_eq!((first.count,first.bytes),(1,old.len()));
    // Closing the preview cannot mutate any remote object.
    assert_eq!(site.bootstrap_part(ds,&digest,None).unwrap().unwrap(),old);
    {
        let db = store.connection.lock().unwrap();
        let mut parts = abandoned_parts(&db, ds, "site").unwrap();
        parts.insert(hash(b"absent"));
        save_parts(&db, ds, "site", &parts).unwrap();
    }
    assert!(apply_cleanup(store,ds,"site",site,&first).is_err());
    assert!(site.bootstrap_part(ds,&digest,None).unwrap().is_some());
    apply_cleanup(store,ds,"site",site,&preview()).unwrap();
    assert!(site.bootstrap_part(ds,&digest,None).unwrap().is_none());
    assert!(site.bootstrap_part(ds,&live,None).unwrap().is_some());
    assert!(preview_cleanup(store,ds,"site",site).unwrap().is_none());
    verify_root(site,ds,&root,&raw,&root).unwrap();
}
