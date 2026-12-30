//! Native sync bundles and explicit provider transfers.
#[path = "sync_bundle/transfer.rs"]
pub(crate) mod transfer;
#[path = "sync_bundle/download.rs"]
pub(crate) mod download;
#[path = "sync_bundle/apply.rs"]
mod apply;
#[path = "sync_bundle/delivery.rs"]
mod delivery;
#[path = "sync_bundle/bootstrap.rs"]
pub(crate) mod bootstrap;
#[path = "sync_bundle/history_pack.rs"]
pub(crate) mod history_pack;
#[path = "sync_bundle/recovery.rs"]
mod recovery;
#[path = "sync_bundle/manager.rs"]
pub(crate) mod manager;
#[path = "sync_bundle/conflicts.rs"]
pub(crate) mod conflicts;
use super::{new_id, validate_snapshot_path};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

const HARD_OPS: usize = 16_384;
const HARD_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Manifest {
    id: String,
    count: usize,
    bytes: usize,
    digest: [u8; 32],
}

impl Manifest {
    fn part_size(&self) -> usize {
        let parts = self
            .count
            .div_ceil(MAX_OPS)
            .max(self.bytes.div_ceil(MAX_BYTES));
        self.bytes.div_ceil(parts)
    }

    // Opaque ranges are never independently applicable or acknowledged.
    pub(crate) fn assemble<'a>(
        &self,
        parts: impl IntoIterator<Item = (usize, &'a [u8])>,
    ) -> Result<Vec<u8>, Error> {
        if !(1..=HARD_OPS).contains(&self.count) || !(1..=HARD_BYTES).contains(&self.bytes) {
            return Err(Error::Limit);
        }
        let size = self.part_size();
        let mut bytes = Vec::with_capacity(self.bytes);
        for (expected, (index, part)) in parts.into_iter().enumerate() {
            let remaining = self.bytes - bytes.len();
            if index != expected || remaining == 0 || part.len() != size.min(remaining) {
                return Err(Error::Invalid);
            }
            bytes.extend_from_slice(part);
        }
        if bytes.len() != self.bytes || Sha256::digest(&bytes)[..] != self.digest {
            return Err(Error::Invalid);
        }
        Ok(bytes)
    }
}

pub(crate) struct Upload {
    pub(crate) manifest: Manifest,
    bytes: Vec<u8>,
}

impl Upload {
    pub(crate) fn parts(&self) -> impl Iterator<Item = (usize, &[u8])> {
        self.bytes.chunks(self.manifest.part_size()).enumerate()
    }
}

const MAX_OPS: usize = 256;
const MAX_BYTES: usize = 4 * 1024 * 1024;

#[allow(unused_imports)]
pub(crate) use super::sync_provider::{Commit, Provider, Receipt};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Bundle<'a> {
    format_version: u32,
    dataset_id: String,
    device_id: String,
    bundle_id: String,
    parent_cursor: Option<&'a str>,
    operations: Vec<Operation>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct NoteHistory {
    recorded_at: String,
    #[serde(default,skip_serializing_if="Option::is_none")]
    saved_at: Option<String>,
    #[serde(default,skip_serializing_if="Option::is_none")]
    restored: Option<i64>,
    workspace_id: String,
    path: String,
    title: String,
    body: String,
    version: i64,
}

pub(super) fn note_history(kind: &str, raw: &str) -> Result<Option<NoteHistory>, Error> {
    if kind != "note" || !raw.contains("\"noteHistory\"") {
        return Ok(None);
    }
    let mut payload: Value = serde_json::from_str(raw).map_err(|_| Error::Invalid)?;
    payload.get_mut("noteHistory").map(|v| serde_json::from_value(v.take()))
        .transpose().map_err(|_| Error::Invalid)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Operation {
    op_id: String,
    resource_type: String,
    resource_id: String,
    scope_id: String,
    base_revision_id: Option<String>,
    new_revision_id: String,
    group_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    note_history: Option<NoteHistory>,
    change: Change,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Change {
    Tombstone,
    TagTombstone { version: i64 },
    Upsert(Value),
}

// Pin the prefix without duplicating business content. Never silently mint a
// replacement ID if the outbox, serializer, identity or cursor has changed.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Pending {
    #[serde(default)]
    skip_files: bool,
    #[serde(default)]
    reverse_history: bool,
    version: u32,
    id: String,
    count: usize,
    digest: String,
}

#[derive(Debug)]
pub(crate) enum Error {
    Conflict,
    NoteConflict(String, Vec<Value>),
    Blocked(String),
    Busy,
    Transport,
    Storage(rusqlite::Error),
    Invalid,
    Unsupported,
    Limit,
    PendingMismatch,
}
impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Self::Storage(e)
    }
}

#[path = "sync_bundle/projection.rs"]
mod projection;
pub(super) use projection::*;

#[path = "sync_bundle/validation.rs"]
mod validation;
pub(super) use validation::*;

pub(crate) fn prepare(
    db: &Connection,
    endpoint_id: &str,
    parent: Option<&str>,
) -> Result<Option<Upload>, Error> {
    prepare_mode(db, endpoint_id, parent, false,None)
}

fn prepare_mode(db:&Connection, endpoint_id:&str, parent:Option<&str>, legacy:bool, allowed:Option<&HashSet<String>>) -> Result<Option<Upload>,Error> {
    if endpoint_id.trim().is_empty() || parent == Some("") {
        return Err(Error::Invalid);
    }
    let tx = db.unchecked_transaction()?;
    let meta = |key: &str| {
        tx.query_row("SELECT value FROM local_meta WHERE key=?1", [key], |r| {
            r.get::<_, String>(0)
        })
    };
    if super::restore_offline(&tx)? {
        return Err(Error::Unsupported);
    }
    let dataset = meta("dataset_id")?;
    let device = meta("device_id")?;
    if dataset.trim().is_empty() || device.trim().is_empty() {
        return Err(Error::Invalid);
    }
    let scope = super::sync_store::Scope::open(&tx, &dataset, endpoint_id)?;
    let key = scope.manifest_key();
    let pending = meta(&key)
        .optional()?
        .map(|s| serde_json::from_str::<Pending>(&s))
        .transpose()
        .map_err(|_| Error::PendingMismatch)?;
    if pending.is_none() && scope.pending(&tx)?.is_some() {
        return Err(Error::PendingMismatch);
    }
    let skip_files = pending.as_ref().map_or(legacy, |p| p.skip_files);
    let limit = pending.as_ref().map_or(HARD_OPS, |p| p.count);
    if !(1..=HARD_OPS).contains(&limit)
        || pending
            .as_ref()
            .is_some_and(|p| !matches!(p.version, 1 | 2) || (p.version == 1 && limit > MAX_OPS))
    {
        return Err(Error::PendingMismatch);
    }
    let mut bundle = Bundle {
        format_version: 1,
        dataset_id: dataset,
        device_id: device,
        bundle_id: pending
            .as_ref()
            .map_or_else(|| new_id("bundle"), |p| p.id.clone()),
        parent_cursor: parent,
        operations: Vec::new(),
    };
    let mut revisions = HashSet::new();
    let mut latest = HashMap::new();
    let mut bases = HashSet::new();
    let mut legacy_source = None;
    let mut bytes = serde_json::to_vec(&bundle)
        .map_err(|_| Error::Invalid)?
        .len();
    let mut saw_row = false;
    let mut complete = 0;
    let mut group_end = i64::MIN;
    let multi = delivery::enrolled(&tx,&bundle.dataset_id)?;
    if multi {
        delivery::replay(&tx,endpoint_id,&mut bundle,limit,scope.pending(&tx)?.as_ref())?;
        complete=bundle.operations.len();
    }
    if complete == 0 {
        // Groups can be interleaved. Only cut after every opened group ends.
        let mut stmt = tx.prepare(
            "SELECT o.rowid,op_id,resource_type,resource_id,scope_id,
            base_revision_id,new_revision_id,group_id,payload_json,
            CASE WHEN group_id IS NOT NULL THEN
              (SELECT max(g.rowid) FROM sync_outbox g WHERE g.group_id=o.group_id)
            ELSE o.rowid END FROM sync_outbox o WHERE NOT EXISTS (
              SELECT 1 FROM sync_processed p WHERE p.dataset_id=?3 AND p.endpoint_id=?4 AND p.op_id=o.op_id
            ) AND (?2=0 OR (o.resource_type<>'attachment_event' AND (o.group_id IS NULL OR NOT EXISTS (SELECT 1 FROM sync_outbox f WHERE f.group_id=o.group_id AND f.resource_type='attachment_event')))) ORDER BY o.rowid LIMIT ?1",
        )?;
        let mut rows = stmt.query(params![limit as i64,skip_files,bundle.dataset_id,endpoint_id])?;
        while let Some(r) = rows.next()? {
            let seq: i64 = r.get(0)?;
            let raw = r.get_ref(8)?.as_str().map_err(|_| Error::Invalid)?;
            saw_row = true;
            if raw.len() > HARD_BYTES {
                break;
            }
            let kind: String = r.get(2)?;
            let id: String = r.get(3)?;
            let scope: String = r.get(4)?;
            let base: Option<String> = r.get(5)?;
            let rev: String = r.get(6)?;
            let mut group: Option<String> = r.get(7)?;
            let op: String = r.get(1)?;
            if allowed.is_some_and(|ids| !ids.contains(&op)) {
                // Never split a group or silently append edits made during this run.
                if complete==0 {return Err(Error::Conflict)}
                break;
            }
            let change = match project(&kind, &id, &scope, raw) {
                Err(Error::Unsupported) if complete > 0 => break,
                result => result?,
            };
            // Older merges wrote adjacent target/source rows without group IDs.
            // Look one row beyond the prefix so a cut cannot strand the source.
            if let Some((expected, token)) = legacy_source.take() {
                if seq != expected || group.is_some() {
                    return Err(Error::Invalid);
                }
                group = Some(token);
            } else if kind == "tag" && group.is_none() {
                let next:Option<i64>=tx.query_row("SELECT rowid FROM sync_outbox
                    WHERE rowid=(SELECT min(rowid) FROM sync_outbox WHERE rowid>?1)
                    AND resource_type='tag' AND group_id IS NULL AND json_extract(payload_json,'$.status')='merged'",
                    [seq],|r|r.get(0)).optional()?;
                if let Some(end) = next {
                    let token = format!("legacy_merge_{op}");
                    group = Some(token.clone());
                    legacy_source = Some((end, token));
                    group_end = group_end.max(end);
                }
            }
            if let Change::Upsert(data) = &change {
                if data["status"] == "merged" {
                    let target = bundle.operations.last().ok_or(Error::Invalid)?;
                    if group.is_none()
                        || group != target.group_id
                        || target.resource_type != "tag"
                        || target.scope_id != scope
                        || data["mergedInto"] != target.resource_id
                        || base.is_none()
                        || target.base_revision_id.is_none()
                        || !matches!(&target.change,Change::Upsert(t) if t["status"]=="active")
                    {
                        return Err(Error::Invalid);
                    }
                }
            }
            let deleted = matches!(change, Change::Tombstone | Change::TagTombstone { .. });
            let previous = latest.insert(
                (kind.clone(), id.clone()),
                (rev.clone(), deleted, scope.clone()),
            );
            if [&op, &kind, &id, &scope, &rev]
                .iter()
                .any(|s| s.trim().is_empty())
                || group.as_ref().is_some_and(|s| s.trim().is_empty())
                || base
                    .as_ref()
                    .is_some_and(|s| s.trim().is_empty() || s == &rev)
                || !revisions.insert(rev.clone())
                || bases.contains(&rev)
                || base.as_ref().is_some_and(|b| {
                    !bases.insert(b.clone()) || (previous.is_none() && revisions.contains(b))
                })
                || previous.is_some_and(|(prior, was_deleted, prior_scope)| {
                    (was_deleted
                        && !(kind == "tag"
                            && group.is_some()
                            && matches!(change, Change::Tombstone)))
                        || Some(&prior) != base.as_ref()
                        || (prior_scope != scope
                            && (deleted
                                || matches!(kind.as_str(), "tag" | "message" | "ai_call")
                                || group.is_none()))
                })
                || (deleted && base.is_none())
            {
                return Err(Error::Invalid);
            }
            group_end = group_end.max(r.get(9)?);
            let note_history = note_history(&kind, raw)?;
            bundle.operations.push(Operation {
                note_history,
                op_id: op,
                resource_type: kind,
                resource_id: id,
                scope_id: scope,
                base_revision_id: base,
                new_revision_id: rev,
                group_id: group,
                change,
            });
            // Empty envelope already includes the array brackets.
            bytes += usize::from(bundle.operations.len() > 1)
                + serde_json::to_vec(bundle.operations.last().ok_or(Error::Invalid)?)
                    .map_err(|_| Error::Invalid)?
                    .len();
            if bytes > HARD_BYTES
                || (complete > 0 && (bytes > MAX_BYTES || bundle.operations.len() > MAX_OPS))
            {
                break;
            }
            if seq == group_end {
                complete = bundle.operations.len();
                if complete >= MAX_OPS || bytes >= MAX_BYTES {
                    break;
                }
            }
        }
        if !saw_row && pending.is_none() {
            return Ok(None);
        }
    }
    if complete == 0 {
        return Err(Error::Limit);
    }
    bundle.operations.truncate(complete);
    if allowed.is_some_and(|ids|bundle.operations.iter().any(|op|!ids.contains(&op.op_id))) {
        return Err(Error::Conflict);
    }
    validate_references(&bundle.operations, parent.is_none())?;
    let reverse_history = pending.as_ref().map_or(!legacy,|p|p.reverse_history);
    let encoded = if reverse_history { encode_history(&bundle)? }
        else {serde_json::to_vec(&bundle).map_err(|_|Error::Invalid)?};
    if encoded.len() > HARD_BYTES {
        return Err(Error::Limit);
    }
    if legacy && bundle.operations.iter().any(|op| op.resource_type=="attachment_event") {
        return Err(Error::Unsupported);
    }
    let hash = Sha256::digest(&encoded);
    let digest = format!("{hash:x}");
    let version = if complete > MAX_OPS || encoded.len() > MAX_BYTES {
        2
    } else {
        1
    };
    if let Some(p) = pending {
        if version != p.version || complete != p.count || digest != p.digest {
            return Err(Error::PendingMismatch);
        }
    } else {
        let manifest = Pending {
            skip_files,
            reverse_history,
            version,
            id: bundle.bundle_id.clone(),
            count: complete,
            digest,
        };
        tx.execute(
            "INSERT INTO local_meta(key,value) VALUES(?1,?2)",
            params![
                key,
                serde_json::to_string(&manifest).map_err(|_| Error::Invalid)?
            ],
        )?;
    }
    scope.pin(&tx, &super::sync_store::Batch {
        id: bundle.bundle_id.clone(),
        parent: parent.map(str::to_owned),
        ops: bundle.operations.iter().map(|op| op.op_id.clone()).collect(),
    })?;
    tx.commit()?;
    Ok(Some(Upload {
        manifest: Manifest {
            id: bundle.bundle_id,
            count: complete,
            bytes: encoded.len(),
            digest: hash.into(),
        },
        bytes: encoded,
    }))
}

#[cfg(test)]
#[path = "sync_bundle/tests.rs"]
pub(super) mod tests;

// Wire v2 deltas are self-contained: each uses the new body in its own operation.
// Never recalculate an already frozen v1 upload with the new encoder.
fn encode_history(bundle:&Bundle<'_>)->Result<Vec<u8>,Error>{
    let mut value=serde_json::to_value(bundle).map_err(|_|Error::Invalid)?;
    let mut changed=bundle.operations.iter().any(|o|matches!(o.resource_type.as_str(),"history_pin"|"folder_event") || o.note_history.as_ref().is_some_and(|h|h.saved_at.is_some()));
    for op in value["operations"].as_array_mut().ok_or(Error::Invalid)?{
        let (Some(old),Some(new))=(op["noteHistory"]["body"].as_str(),op["change"]["upsert"]["body"].as_str()) else {continue};
        let patch=json!([crate::local_db::history::splice(old,new),format!("{:x}",Sha256::digest(old.as_bytes()))]);
        if patch.to_string().len()+16<old.len(){
            op["noteHistory"].as_object_mut().ok_or(Error::Invalid)?.remove("body");
            op["noteHistory"]["reverse"]=patch;
            changed=true;
        }
    }
    if !changed{return serde_json::to_vec(bundle).map_err(|_|Error::Invalid)}
    value["formatVersion"]=json!(2);
    serde_json::to_vec(&value).map_err(|_|Error::Invalid)
}

fn decode_history<T:serde::de::DeserializeOwned>(bytes:&[u8])->Result<T,Error>{
    let mut value:Value=serde_json::from_slice(bytes).map_err(|_|Error::Invalid)?;
    if value["formatVersion"]==2{
        let mut expanded=bytes.len();
        for op in value["operations"].as_array_mut().ok_or(Error::Invalid)?{
            let Some(patch)=op.get_mut("noteHistory").and_then(Value::as_object_mut).and_then(|h|h.remove("reverse")) else{continue};
            if op["resourceType"]!="note" || op["noteHistory"].get("body").is_some(){return Err(Error::Invalid)}
            let ((a,b,text),hash):((usize,usize,String),String)=serde_json::from_value(patch).map_err(|_|Error::Invalid)?;
            let new=op["change"]["upsert"]["body"].as_str().ok_or(Error::Invalid)?;
            let end=new.len().checked_sub(b).filter(|e|*e>=a).ok_or(Error::Invalid)?;
            expanded=expanded.checked_add(a+b).filter(|n|*n<=HARD_BYTES).ok_or(Error::Limit)?;
            let body=format!("{}{}{}",new.get(..a).ok_or(Error::Invalid)?,text,new.get(end..).ok_or(Error::Invalid)?);
            if hash!=format!("{:x}",Sha256::digest(body.as_bytes())){return Err(Error::Invalid)}
            op["noteHistory"]["body"]=Value::String(body);
        }
        value["formatVersion"]=json!(1);
    }
    serde_json::from_value(value).map_err(|_|Error::Invalid)
}

pub(super) fn validate_replay(db:&Connection,dataset:&str)->Result<(),Error>{
    let mut query=db.prepare("SELECT op_id,operation FROM sync_replay WHERE dataset=?")?;
    let mut rows=query.query([dataset])?;
    while let Some(row)=rows.next()? {
        let raw:String=row.get(1)?;
        let op:Operation=serde_json::from_str(&raw).map_err(|_|Error::Invalid)?;
        if op.op_id!=row.get::<_,String>(0)? || !db.prepare("SELECT 1 FROM sync_processed WHERE dataset_id=? AND op_id=? AND digest=?")?
            .exists(params![dataset,op.op_id,Sha256::digest(&raw).as_slice()])? {return Err(Error::Invalid)}
    }
    Ok(())
}
