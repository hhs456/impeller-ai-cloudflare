//! Native upload preparation only. No IPC, network, acknowledgement or apply path.
use super::{new_id, validate_path};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

const MAX_OPS: usize = 256;
const MAX_BYTES: usize = 4 * 1024 * 1024;

// One provider instance per endpoint. Cursors identify immutable chain entries.
pub(crate) enum Commit {
    Accepted { cursor: String },
    StaleHead,
}
pub(crate) enum Receipt {
    Committed { cursor: String },
    Unconfirmed,
}
pub(crate) trait Provider {
    type Error;
    fn head(&self, dataset: &str) -> Result<Option<String>, Self::Error>;
    fn fetch(&self, dataset: &str, cursor: &str) -> Result<Vec<u8>, Self::Error>;
    // Atomically compare head and publish. A transport error requires receipt lookup.
    fn commit(
        &self,
        dataset: &str,
        expected_cursor: Option<&str>,
        bundle_id: &str,
        sealed: &[u8],
    ) -> Result<Commit, Self::Error>;
    // Only committed chain membership counts, even after head advances.
    fn receipt(&self, dataset: &str, bundle_id: &str) -> Result<Receipt, Self::Error>;
}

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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Operation {
    op_id: String,
    resource_type: String,
    resource_id: String,
    scope_id: String,
    base_revision_id: Option<String>,
    new_revision_id: String,
    group_id: Option<String>,
    change: Change,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum Change {
    Tombstone,
    Upsert(Value),
}

// Pin the prefix without duplicating business content. Never silently mint a
// replacement ID if the outbox, serializer, identity or cursor has changed.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Pending {
    version: u32,
    id: String,
    count: usize,
    digest: String,
}

#[derive(Debug)]
pub(crate) enum Error {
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

fn project(kind: &str, id: &str, scope: &str, raw: &str) -> Result<Change, Error> {
    match kind {
        "workspace" if id != scope => return Err(Error::Invalid),
        "workspace" | "note" => (),
        _ => return Err(Error::Unsupported),
    }
    let p: Value = serde_json::from_str(raw).map_err(|_| Error::Invalid)?;
    if p == json!({"deleted":true}) {
        return Ok(Change::Tombstone);
    }
    let field = |key: &str| p[key].as_str().ok_or(Error::Invalid);
    if field("id")? != id || p.get("deleted").is_some() {
        return Err(Error::Invalid);
    }
    let data = match kind {
        "workspace" => json!({"name":field("name")?, "description":field("description")?}),
        "note" => {
            let path = field("path")?;
            validate_path(path).map_err(|_| Error::Invalid)?;
            if field("workspace_id")? != scope {
                return Err(Error::Invalid);
            }
            json!({"workspaceId":scope,"path":path,"title":field("title")?,
                "body":field("body")?,"version":p["version"].as_u64().filter(|v| *v>0).ok_or(Error::Invalid)?})
        }
        _ => return Err(Error::Unsupported),
    };
    Ok(Change::Upsert(data))
}

pub(crate) fn prepare(
    db: &Connection,
    endpoint_id: &str,
    parent: Option<&str>,
) -> Result<Option<Vec<u8>>, Error> {
    if endpoint_id.trim().is_empty() || parent == Some("") {
        return Err(Error::Invalid);
    }
    let tx = db.unchecked_transaction()?;
    let meta = |key: &str| {
        tx.query_row("SELECT value FROM local_meta WHERE key=?1", [key], |r| {
            r.get::<_, String>(0)
        })
    };
    let dataset = meta("dataset_id")?;
    let device = meta("device_id")?;
    if dataset.trim().is_empty() || device.trim().is_empty() {
        return Err(Error::Invalid);
    }
    let key = format!("pending_upload:{}:{dataset}:{endpoint_id}", dataset.len());
    let pending = meta(&key)
        .optional()?
        .map(|s| serde_json::from_str::<Pending>(&s))
        .transpose()
        .map_err(|_| Error::PendingMismatch)?;
    let limit = pending.as_ref().map_or(MAX_OPS, |p| p.count);
    if !(1..=MAX_OPS).contains(&limit) || pending.as_ref().is_some_and(|p| p.version != 1) {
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
    let mut bytes = serde_json::to_vec(&bundle)
        .map_err(|_| Error::Invalid)?
        .len();
    let mut saw_row = false;
    let mut complete = 0;
    let mut group_end = i64::MIN;
    {
        // Groups can be interleaved. Only cut after every opened group ends.
        let mut stmt = tx.prepare(
            "SELECT o.rowid,op_id,resource_type,resource_id,scope_id,
            base_revision_id,new_revision_id,group_id,payload_json,
            CASE WHEN group_id IS NOT NULL THEN
              (SELECT max(g.rowid) FROM sync_outbox g WHERE g.group_id=o.group_id)
            ELSE o.rowid END FROM sync_outbox o ORDER BY o.rowid LIMIT ?1",
        )?;
        let mut rows = stmt.query([limit as i64])?;
        while let Some(r) = rows.next()? {
            let seq: i64 = r.get(0)?;
            let raw = r.get_ref(8)?.as_str().map_err(|_| Error::Invalid)?;
            saw_row = true;
            if raw.len() > MAX_BYTES {
                break;
            }
            let kind: String = r.get(2)?;
            let id: String = r.get(3)?;
            let scope: String = r.get(4)?;
            let base: Option<String> = r.get(5)?;
            let rev: String = r.get(6)?;
            let group: Option<String> = r.get(7)?;
            let op: String = r.get(1)?;
            let change = match project(&kind, &id, &scope, raw) {
                Err(Error::Unsupported) if complete > 0 => break,
                result => result?,
            };
            let previous = latest.insert(
                (kind.clone(), id.clone()),
                (rev.clone(), matches!(change, Change::Tombstone)),
            );
            if [&op, &kind, &id, &scope, &rev]
                .iter()
                .any(|s| s.trim().is_empty())
                || group.as_ref().is_some_and(|s| s.trim().is_empty())
                || base
                    .as_ref()
                    .is_some_and(|s| s.trim().is_empty() || s == &rev)
                || !revisions.insert(rev.clone())
                || previous.is_some_and(|(prior, deleted)| deleted || Some(&prior) != base.as_ref())
                || (matches!(change, Change::Tombstone) && base.is_none())
            {
                return Err(Error::Invalid);
            }
            group_end = group_end.max(r.get(9)?);
            bundle.operations.push(Operation {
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
            if bytes > MAX_BYTES {
                break;
            }
            if seq == group_end {
                complete = bundle.operations.len();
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
    let encoded = serde_json::to_vec(&bundle).map_err(|_| Error::Invalid)?;
    if encoded.len() > MAX_BYTES {
        return Err(Error::Limit);
    }
    let digest = format!("{:x}", Sha256::digest(&encoded));
    if let Some(p) = pending {
        if complete != p.count || digest != p.digest {
            return Err(Error::PendingMismatch);
        }
    } else {
        let manifest = Pending {
            version: 1,
            id: bundle.bundle_id,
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
    tx.commit()?;
    Ok(Some(encoded))
}

#[cfg(test)]
mod tests {
    use super::super::{create_note, create_workspace, delete_workspace, migrate};
    use super::*;

    fn fixture() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
        migrate(&db).unwrap();
        assert!(prepare(&db, "local", None).unwrap().is_none());
        let ws = create_workspace(&db, Some(r#"{"name":"test"}"#)).unwrap();
        let id = ws["workspace"]["id"].as_str().unwrap();
        create_note(
            &db,
            Some(&json!({"workspaceId":id,"path":"example.md","body":"hello"}).to_string()),
        )
        .unwrap();
        db
    }

    #[test]
    fn frozen_retry_and_projection() {
        let db = fixture();
        db.execute_batch("UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.token','SECRET','$.approved',1)").unwrap();
        let first = prepare(&db, "local", Some("cursor")).unwrap().unwrap();
        let b: Value = serde_json::from_slice(&first).unwrap();
        assert_eq!(b["formatVersion"], 1);
        assert_eq!(
            b["operations"][1]["change"]["upsert"]["workspaceId"],
            b["operations"][0]["resourceId"]
        );
        let text = std::str::from_utf8(&first).unwrap();
        for key in ["SECRET", "approved", "note_count", "embedding_status"] {
            assert!(!text.contains(key));
        }
        create_workspace(&db, Some(r#"{"name":"later"}"#)).unwrap();
        assert_eq!(
            prepare(&db, "local", Some("cursor")).unwrap().unwrap(),
            first
        );
        assert!(matches!(
            prepare(&db, "local", None),
            Err(Error::PendingMismatch)
        ));
        db.execute_batch(
            "UPDATE sync_outbox SET new_revision_id='changed' WHERE resource_type='note'",
        )
        .unwrap();
        assert!(matches!(
            prepare(&db, "local", Some("cursor")),
            Err(Error::PendingMismatch)
        ));
    }

    #[test]
    fn cascade_and_broken_chain() {
        let db = fixture();
        let ws: String = db
            .query_row("SELECT id FROM workspaces", [], |r| r.get(0))
            .unwrap();
        delete_workspace(&db, &ws).unwrap();
        let raw = prepare(&db, "local", None).unwrap().unwrap();
        let b: Value = serde_json::from_slice(&raw).unwrap();
        let ops = &b["operations"];
        assert_eq!(ops[2]["change"], "tombstone");
        assert!(ops[2]["groupId"].is_string());
        assert_eq!(ops[2]["groupId"], ops[3]["groupId"]);
        assert_eq!(ops[2]["baseRevisionId"], ops[1]["newRevisionId"]);
        db.execute_batch(
            "UPDATE sync_outbox SET base_revision_id='broken' WHERE group_id IS NOT NULL",
        )
        .unwrap();
        assert!(matches!(prepare(&db, "other", None), Err(Error::Invalid)));
    }

    #[test]
    fn interleaved_group_cannot_cross_limit() {
        let db = fixture();
        db.execute_batch("UPDATE sync_outbox SET group_id='g' WHERE resource_type='note';
            WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<255)
            INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json,group_id)
            SELECT 'o'||i,'workspace','w'||i,'w'||i,'r'||i,json_object('id','w'||i,'name','test','description',''),
                CASE WHEN i=255 THEN 'g' END FROM n").unwrap();
        let raw = prepare(&db, "local", None).unwrap().unwrap();
        let b: Value = serde_json::from_slice(&raw).unwrap();
        assert_eq!(b["operations"].as_array().unwrap().len(), 1);
        db.execute_batch("UPDATE sync_outbox SET resource_type='credentials' WHERE rowid=1")
            .unwrap();
        assert!(matches!(
            prepare(&db, "other", None),
            Err(Error::Unsupported)
        ));
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM local_meta WHERE key LIKE 'pending_upload:%'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    }
    #[test]
    fn invalid_scope_and_unknown_manifest_leave_queue_intact() {
        let db = fixture();
        db.execute_batch("UPDATE sync_outbox SET scope_id='wrong' WHERE resource_type='note'")
            .unwrap();
        assert!(matches!(prepare(&db, "local", None), Err(Error::Invalid)));
        db.execute_batch("UPDATE sync_outbox SET scope_id=json_extract(payload_json,'$.workspace_id') WHERE resource_type='note'").unwrap();
        prepare(&db, "local", None).unwrap();
        db.execute_batch("UPDATE local_meta SET value=json_set(value,'$.version',99) WHERE key LIKE 'pending_upload:%'").unwrap();
        assert!(matches!(
            prepare(&db, "local", None),
            Err(Error::PendingMismatch)
        ));
        assert_eq!(
            db.query_row("SELECT count(*) FROM sync_outbox", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
    }

    #[test]
    fn size_includes_operation_metadata() {
        let db = fixture();
        db.execute("UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.body',?1) WHERE resource_type='note'",["x".repeat(MAX_BYTES-512)]).unwrap();
        let raw = prepare(&db, "local", None).unwrap().unwrap();
        let b: Value = serde_json::from_slice(&raw).unwrap();
        assert_eq!(b["operations"].as_array().unwrap().len(), 1);
    }
}
