//! Native upload preparation only. No IPC, network, acknowledgement or apply path.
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

fn optional_id(value: Option<&Value>) -> Result<Option<&str>, Error> {
    match value {
        Some(Value::Null) => Ok(None),
        Some(Value::String(id)) if !id.trim().is_empty() => Ok(Some(id)),
        _ => Err(Error::Invalid),
    }
}

fn project_history(kind: &str, id: &str, scope: &str, p: &Value) -> Result<Value, Error> {
    let conversation = optional_id(p.get("conversation_id"))?;
    let created = p["created_at"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(Error::Invalid)?;
    if conversation.unwrap_or("global") != scope || conversation == Some("global") {
        return Err(Error::Invalid);
    }
    if kind == "message" {
        let parent = optional_id(p.get("reply_to_message_id"))?;
        let selected = optional_id(p.get("selected_reply_id"))?;
        if conversation.is_none()
            || parent == Some(id)
            || selected == Some(id)
            || !matches!(
                (p["role"].as_str(), parent, selected),
                (Some("user"), None, _) | (Some("assistant"), Some(_), None)
            )
            || p.get("is_control").is_some_and(|v| v != false && v != 0)
            || !p["content"].is_string()
            || !p["sources"].is_array()
            || !(p["reasoning"].is_null() || p["reasoning"].is_string())
            || !(p["proposal"].is_null() || p["proposal"].is_object())
            || ["tool_events", "timeline"]
                .iter()
                .any(|k| !p[*k].is_null() && !p[*k].is_array())
        {
            return Err(Error::Invalid);
        }
        let metadata = super::portable_metadata(
            &p["sources"],
            &p["tool_events"],
            &p["timeline"],
            &p["proposal"],
        );
        return Ok(
            json!({"conversationId":conversation,"role":p["role"],"content":p["content"],
            "createdAt":created,"replyToMessageId":parent,"selectedReplyId":selected,
            "reasoning":p["reasoning"],"sources":metadata["sources"],"toolEvents":metadata["tool_events"],
            "timeline":metadata["timeline"],"proposal":metadata["proposal"]}),
        );
    }
    let message = optional_id(p.get("message_id"))?;
    if (message.is_some() && conversation.is_none())
        || !matches!(
            p["call_type"].as_str(),
            Some("chat" | "proposal" | "embedding")
        )
        || ["model", "provider"]
            .iter()
            .any(|k| p[*k].as_str().is_none_or(|v| v.trim().is_empty()))
        || ["usage_status", "cost_source"]
            .iter()
            .any(|k| !matches!(p[*k].as_str(), Some("actual" | "estimated" | "unavailable")))
        || ["input_tokens", "output_tokens", "cached_tokens"]
            .iter()
            .any(|k| {
                !matches!(p.get(*k), Some(Value::Null)) && p[*k].as_i64().is_none_or(|n| n < 0)
            })
        || [
            "cost_usd",
            "input_price_per_million",
            "output_price_per_million",
        ]
        .iter()
        .any(|k| {
            !matches!(p.get(*k), Some(Value::Null))
                && p[*k].as_f64().is_none_or(|n| !n.is_finite() || n < 0.0)
        })
    {
        return Err(Error::Invalid);
    }
    Ok(
        json!({"conversationId":conversation,"messageId":message,"createdAt":created,
        "callType":p["call_type"],"provider":p["provider"],"model":p["model"],
        "inputTokens":p["input_tokens"],"outputTokens":p["output_tokens"],"cachedTokens":p["cached_tokens"],
        "costUsd":p["cost_usd"],"inputPricePerMillion":p["input_price_per_million"],
        "outputPricePerMillion":p["output_price_per_million"],"usageStatus":p["usage_status"],"costSource":p["cost_source"]}),
    )
}

// Validate each historical link at its operation, including forward references
// within the same migration group. Unknown earlier bundles require a receiver check.
fn validate_history(ops: &[Operation], initial: bool) -> Result<(), Error> {
    let mut seen = HashMap::new();
    let mut first = HashMap::new();
    for op in ops {
        first
            .entry((op.resource_type.as_str(), op.resource_id.as_str()))
            .or_insert(op);
    }
    for op in ops {
        let kind = op.resource_type.as_str();
        let key = (kind, op.resource_id.as_str());
        let prior: Option<&Operation> = seen.insert(key, op);
        if !matches!(kind, "message" | "ai_call") {
            continue;
        }
        let Change::Upsert(data) = &op.change else {
            continue;
        };
        if let Some(Operation {
            change: Change::Upsert(old),
            ..
        }) = prior
        {
            if kind == "message"
                && (old["role"] != data["role"]
                    || old["replyToMessageId"] != data["replyToMessageId"])
            {
                return Err(Error::Invalid);
            }
        }
        let lookup = |key| {
            if let Some(target) = seen.get(&key) {
                return Ok(Some(*target));
            }
            match first.get(&key) {
                Some(target) if op.group_id.is_some() && target.group_id == op.group_id => {
                    Ok(Some(*target))
                }
                // A later update or deletion can refer to a resource in a prior bundle.
                target if !initial && target.is_none_or(|t| t.base_revision_id.is_some()) => {
                    Ok(None)
                }
                _ => Err(Error::Invalid),
            }
        };
        let scope = op.scope_id.as_str();
        if scope != "global" {
            match lookup(("conversation", scope))? {
                Some(target) if !matches!(target.change, Change::Upsert(_)) => {
                    return Err(Error::Invalid);
                }
                _ => (),
            }
        }
        for (field, role) in [
            ("replyToMessageId", "user"),
            ("selectedReplyId", "assistant"),
            ("messageId", "assistant"),
        ] {
            let Some(id) = data[field].as_str() else {
                continue;
            };
            let Some(target) = lookup(("message", id))? else {
                continue;
            };
            let Change::Upsert(m) = &target.change else {
                return Err(Error::Invalid);
            };
            if target.scope_id != scope
                || m["role"] != role
                || (field == "selectedReplyId" && m["replyToMessageId"] != op.resource_id)
            {
                return Err(Error::Invalid);
            }
        }
    }
    // A tombstone must not strand a surviving link after rollback or cascade.
    for (&(kind, _), op) in &seen {
        if !matches!(kind, "message" | "ai_call") {
            continue;
        }
        let Change::Upsert(data) = &op.change else {
            continue;
        };
        for (field, target) in [
            ("conversationId", "conversation"),
            ("replyToMessageId", "message"),
            ("selectedReplyId", "message"),
            ("messageId", "message"),
        ] {
            if let Some(id) = data[field].as_str() {
                if seen
                    .get(&(target, id))
                    .is_some_and(|t| !matches!(t.change, Change::Upsert(_)))
                {
                    return Err(Error::Invalid);
                }
            }
        }
    }
    Ok(())
}

pub(super) fn project(kind: &str, id: &str, scope: &str, raw: &str) -> Result<Change, Error> {
    match kind {
        "workspace" if id != scope => return Err(Error::Invalid),
        "ai_preferences" if id != "default" || scope != "global" => return Err(Error::Invalid),
        "workspace" | "note" | "tag" | "conversation" | "ai_preferences" | "message"
        | "ai_call" => (),
        _ => return Err(Error::Unsupported),
    }
    let p: Value = serde_json::from_str(raw).map_err(|_| Error::Invalid)?;
    if p == json!({"deleted":true}) {
        return if kind == "ai_preferences" {
            Err(Error::Invalid)
        } else {
            Ok(Change::Tombstone)
        };
    }
    let field = |key: &str| p[key].as_str().ok_or(Error::Invalid);
    let flag = |key: &str| match p[key].as_i64() {
        Some(0) => Ok(false),
        Some(1) => Ok(true),
        _ => Err(Error::Invalid),
    };
    let model = |key: &str| {
        field(key).and_then(|m| super::valid_model_id(m).then_some(m).ok_or(Error::Invalid))
    };
    if kind == "ai_preferences" {
        let instructions = field("system_instructions")?;
        let temperature = p["temperature"].as_f64().ok_or(Error::Invalid)?;
        let tokens = p["max_tokens"].as_i64().ok_or(Error::Invalid)?;
        let calls = p["max_tool_calls"].as_i64().ok_or(Error::Invalid)?;
        if p.get("deleted").is_some()
            || instructions.encode_utf16().count() > 4000
            || !(0.0..=2.0).contains(&temperature)
            || !(1..=8192).contains(&tokens)
            || !(1..=10).contains(&calls)
        {
            return Err(Error::Invalid);
        }
        return Ok(Change::Upsert(
            json!({"defaultModel":model("default_model")?,
            "notesEnabled":flag("notes_enabled")?,"webEnabled":flag("web_enabled")?,
            "temperature":temperature,"maxTokens":tokens,"maxToolCalls":calls,"systemInstructions":instructions}),
        ));
    }
    if field("id")? != id || p.get("deleted").is_some() {
        return Err(Error::Invalid);
    }
    let version = || {
        p["version"]
            .as_i64()
            .filter(|v| *v > 0)
            .ok_or(Error::Invalid)
    };
    let data = match kind {
        "message" | "ai_call" => project_history(kind, id, scope, &p)?,
        "tag" => {
            let version = version()?;
            match p.get("status").map(Value::as_str) {
                Some(Some("deleted")) => return Ok(Change::TagTombstone { version }),
                Some(Some("merged")) => {
                    let target = field("merged_into")?;
                    if target.trim().is_empty() || target == id {
                        return Err(Error::Invalid);
                    }
                    json!({"status":"merged","mergedInto":target,"version":version})
                }
                None | Some(Some("active")) => {
                    let name = field("name")?;
                    let aliases = p["aliases"].as_array().ok_or(Error::Invalid)?;
                    let mut names = HashSet::from([name]);
                    if name.trim().is_empty()
                        || aliases.len() > 64
                        || aliases.iter().any(|a| {
                            a.as_str()
                                .is_none_or(|s| s.trim().is_empty() || !names.insert(s))
                        })
                    {
                        return Err(Error::Invalid);
                    }
                    json!({"status":"active","name":name,"descriptionMd":field("description_md")?,"aliases":aliases,"version":version})
                }
                _ => return Err(Error::Invalid),
            }
        }
        "conversation" => {
            let sources: Vec<String> =
                serde_json::from_str(field("source_workspace_ids")?).map_err(|_| Error::Invalid)?;
            let mut seen = HashSet::new();
            if field("workspace_id")? != scope
                || sources.len() > 20
                || sources
                    .iter()
                    .any(|s| s.trim().is_empty() || !seen.insert(s))
                || !matches!(p.get("note_id"), Some(Value::Null))
                    && field("note_id")?.trim().is_empty()
            {
                return Err(Error::Invalid);
            }
            json!({"workspaceId":scope,"noteId":p["note_id"],"title":field("title")?,"subtitle":field("subtitle")?,
                "model":model("model")?,"notesEnabled":flag("notes_enabled")?,"webEnabled":flag("web_enabled")?,
                "sourceWorkspaceIds":sources,"createdAt":field("created_at")?,"updatedAt":field("updated_at")?})
        }
        "workspace" => json!({"name":field("name")?, "description":field("description")?}),
        "note" => {
            let path = field("path")?;
            validate_snapshot_path(path).map_err(|_| Error::Invalid)?;
            if field("workspace_id")? != scope {
                return Err(Error::Invalid);
            }
            json!({"workspaceId":scope,"path":path,"title":field("title")?,
                "body":field("body")?,"version":version()?})
        }
        _ => return Err(Error::Unsupported),
    };
    Ok(Change::Upsert(data))
}

// Resolve only against the frozen prefix. Current SQLite rows may already
// reflect a later move or deletion. Earlier bundles need a receiver-side check.
fn validate_references(ops: &[Operation], initial: bool) -> Result<(), Error> {
    let mut workspaces = HashSet::new();
    let mut removed = HashSet::new();
    let mut notes = HashMap::new();
    let mut anchors = HashMap::new();
    for op in ops {
        let id = op.resource_id.as_str();
        let scope = op.scope_id.as_str();
        let exists = |w: &str| !removed.contains(w) && (!initial || workspaces.contains(w));
        match (op.resource_type.as_str(), &op.change) {
            ("workspace", Change::Upsert(_)) => {
                workspaces.insert(id);
            }
            ("workspace", Change::Tombstone) => {
                removed.insert(id);
            }
            ("note" | "tag" | "conversation", Change::Upsert(_)) if !exists(scope) => {
                return Err(Error::Invalid);
            }
            ("note", change) => {
                notes.insert(id, matches!(change, Change::Upsert(_)).then_some(scope));
            }
            ("conversation", Change::Upsert(data)) => {
                if data["sourceWorkspaceIds"]
                    .as_array()
                    .ok_or(Error::Invalid)?
                    .iter()
                    .any(|s| !exists(s.as_str().unwrap_or("")))
                {
                    return Err(Error::Invalid);
                }
                anchors.remove(id);
                if let Some(note) = data["noteId"].as_str() {
                    if notes.get(note).map_or(initial, |w| *w != Some(scope)) {
                        return Err(Error::Invalid);
                    }
                    anchors.insert(id, (note, scope));
                }
            }
            ("conversation", Change::Tombstone) => {
                anchors.remove(id);
            }
            _ => (),
        }
    }
    for (note, scope) in anchors.values() {
        if removed.contains(scope) || notes.get(note).is_some_and(|w| *w != Some(*scope)) {
            return Err(Error::Invalid);
        }
    }
    validate_history(ops, initial)
}

// Validate the entire staged queue, including operations after any pinned
// prefix. Keep only references in memory, not historical bodies or tool results.
pub(super) fn validate_backup_references(db: &Connection) -> Result<(), Error> {
    let mut stmt = db.prepare(
        "SELECT resource_type, resource_id, scope_id, base_revision_id, group_id, payload_json, op_id, new_revision_id
         FROM sync_outbox ORDER BY rowid",
    )?;
    let mut rows = stmt.query([])?;
    let mut ops = Vec::new();
    while let Some(row) = rows.next()? {
        let kind: String = row.get(0)?;
        let id: String = row.get(1)?;
        let scope: String = row.get(2)?;
        let mut change = project(&kind, &id, &scope, row.get_ref(5)?.as_str().map_err(|_| Error::Invalid)?)?;
        if let Change::Upsert(Value::Object(fields)) = &mut change {
            fields.retain(|k, _| matches!(k.as_str(),
                "noteId" | "sourceWorkspaceIds" | "conversationId" | "role" |
                "replyToMessageId" | "selectedReplyId" | "messageId"));
        }
        ops.push(Operation {
            op_id: row.get(6)?,
            resource_type: kind,
            resource_id: id,
            scope_id: scope,
            base_revision_id: row.get(3)?,
            new_revision_id: row.get(7)?,
            group_id: row.get(4)?,
            change,
        });
    }
    // The archive may already have uploaded an earlier prefix.
    validate_references(&ops, false)
}

pub(crate) fn prepare(
    db: &Connection,
    endpoint_id: &str,
    parent: Option<&str>,
) -> Result<Option<Upload>, Error> {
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
    validate_references(&bundle.operations, parent.is_none())?;
    let encoded = serde_json::to_vec(&bundle).map_err(|_| Error::Invalid)?;
    if encoded.len() > HARD_BYTES {
        return Err(Error::Limit);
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
pub(super) mod tests {
    use super::super::{create_note, create_workspace, delete_workspace, migrate};
    use super::*;

    fn prepare(
        db: &Connection,
        endpoint: &str,
        parent: Option<&str>,
    ) -> Result<Option<Vec<u8>>, Error> {
        Ok(super::prepare(db, endpoint, parent)?.map(|upload| upload.bytes))
    }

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

    fn ids(db: &Connection) -> (String, String) {
        db.query_row("SELECT workspace_id,id FROM notes", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap()
    }

    pub(in crate::local_db) fn history_fixture() -> (Connection, String) {
        use super::super::{ChatUsage, LocalStore, create_conversation, select_answer_variant};
        let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let c = {
            let db = store.connection.lock().unwrap();
            let ws = create_workspace(&db, Some(r#"{"name":"test"}"#)).unwrap();
            let w = &ws["workspace"]["id"];
            create_note(
                &db,
                Some(&json!({"workspaceId":w,"path":"test.md","body":"abc"}).to_string()),
            )
            .unwrap();
            super::super::create_workspace_tag(
                &db,
                w.as_str().unwrap(),
                Some(r#"{"name":"Topic"}"#),
            )
            .unwrap();
            super::super::update_settings(&db,Some(r#"{"defaultModel":"openai/test","notesEnabled":true,"webEnabled":false,"temperature":0.5,"maxTokens":400,"maxToolCalls":3,"systemInstructions":"test"}"#),false).unwrap();
            create_conversation(&db, Some(&json!({"workspaceId":w}).to_string()), false).unwrap()
                ["conversation"]["id"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let usage = ChatUsage {
            call_id: "evt".into(),
            input_tokens: Some(20),
            output_tokens: Some(10),
            cached_tokens: Some(3),
            cost_usd: Some(0.01),
            input_price_per_million: Some(2.5),
            output_price_per_million: Some(5.0),
            estimated_cost: true,
            ..Default::default()
        };
        for _ in 0..2 {
            store
                .record_openrouter_usage(
                    None,
                    "test/model",
                    "embedding",
                    &ChatUsage {
                        call_id: "global-event".into(),
                        ..Default::default()
                    },
                )
                .unwrap();
        }
        assert_eq!(store.prepare_chat(&c, "u", "question", None).status, 200);
        store
            .record_chat_usage(&c, "test/model", "chat", &usage)
            .unwrap();
        let metadata = json!({"sources":[{"noteId":"n","token":"SECRET"}],
            "toolEvents":[{"id":"t","status":"完成","approval":"SECRET"}],
            "timeline":[{"type":"tool","toolId":"t"}],"proposal":{"body":"draft","key":"SECRET"}});
        assert_eq!(
            store
                .complete_chat(
                    &c,
                    "u",
                    "a",
                    "answer",
                    "test/model",
                    None,
                    &["evt".into()],
                    &metadata
                )
                .status,
            200
        );
        assert_eq!(
            store
                .complete_chat(
                    &c,
                    "u",
                    "b",
                    "alternative",
                    "test/model",
                    None,
                    &[],
                    &json!({})
                )
                .status,
            200
        );
        let db = store.connection.into_inner().unwrap();
        select_answer_variant(&db, &c, "u", Some(r#"{"answerId":"a"}"#)).unwrap();
        (db, c)
    }

    #[test]
    fn four_c_frozen_history_and_retry() {
        let (db, c) = history_fixture();
        db.execute_batch("UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.reasoning','saved',
            '$.tool_events[0].approval','SECRET','$.tool_events[#]',json('{\"id\":\"pending\",\"status\":\"等待操作確認\",\"detail\":\"SECRET\"}'),
            '$.sources[0].token','SECRET','$.proposal.key','SECRET') WHERE resource_id='a';
            UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.credential','SECRET') WHERE resource_type='ai_call'").unwrap();
        let bytes = prepare(&db, "local", None).unwrap().unwrap();
        assert!(!std::str::from_utf8(&bytes).unwrap().contains("SECRET"));
        let b: Value = serde_json::from_slice(&bytes).unwrap();
        let ops = b["operations"].as_array().unwrap();
        assert_eq!(
            ops.iter()
                .map(|o| o["resourceType"].as_str().unwrap())
                .collect::<HashSet<_>>()
                .len(),
            7
        );
        let last = |id: &str| ops.iter().rev().find(|o| o["resourceId"] == id).unwrap();
        assert_eq!(
            ops.iter()
                .filter(|o| o["resourceId"] == "global-event")
                .count(),
            1
        );
        assert_eq!(last("global-event")["scopeId"], "global");
        assert_eq!(last("u")["change"]["upsert"]["selectedReplyId"], "a");
        let a = &last("a")["change"]["upsert"];
        assert_eq!(a["replyToMessageId"], "u");
        assert_eq!(a["reasoning"], "saved");
        assert_eq!(a["proposal"]["body"], "draft");
        assert_eq!(a["toolEvents"].as_array().unwrap().len(), 1);
        assert_eq!(a["timeline"][0]["toolId"], "t");
        assert_eq!(a["sources"][0]["noteId"], "n");
        let evt = &last("evt")["change"]["upsert"];
        assert_eq!(evt["messageId"], "a");
        assert_eq!(evt["costSource"], "estimated");
        assert_eq!(evt["cachedTokens"], 3);
        assert_eq!(evt["inputPricePerMillion"], 2.5);
        assert_eq!(last("evt")["groupId"], last("a")["groupId"]);
        super::super::rollback_user_message(&db, &c, "u").unwrap();
        assert_eq!(prepare(&db, "local", None).unwrap().unwrap(), bytes);
        let rollback: Value =
            serde_json::from_slice(&prepare(&db, "rollback", None).unwrap().unwrap()).unwrap();
        assert!(
            rollback["operations"]
                .as_array()
                .unwrap()
                .iter()
                .rev()
                .find(|o| o["resourceId"] == "evt")
                .unwrap()["change"]["upsert"]["messageId"]
                .is_null()
        );
        super::super::delete_conversation(&db, &c).unwrap();
        let deleted: Value =
            serde_json::from_slice(&prepare(&db, "deleted", None).unwrap().unwrap()).unwrap();
        for id in ["evt", "a", "b", "u"] {
            assert!(
                deleted["operations"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|o| o["resourceId"] == id && o["change"] == "tombstone")
            );
        }
    }

    #[test]
    fn four_c_group_forward_reference_and_previous_bundle() {
        let (db, _) = history_fixture();
        // Initial migration can emit the selected question before its answer.
        db.execute_batch("UPDATE sync_outbox SET group_id='migration' WHERE resource_type IN ('message','ai_call');
            UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.selected_reply_id','a')
            WHERE resource_id='u' AND base_revision_id IS NULL").unwrap();
        assert!(prepare(&db, "migration", None).unwrap().is_some());

        // Keep only the latest selection, as after acknowledgement of the prefix.
        db.execute_batch(
            "DELETE FROM sync_outbox WHERE rowid < (SELECT max(rowid) FROM sync_outbox)",
        )
        .unwrap();
        assert!(matches!(prepare(&db, "empty", None), Err(Error::Invalid)));
        let bytes = prepare(&db, "later", Some("prior")).unwrap().unwrap();
        let b: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            b["operations"][0]["change"]["upsert"]["selectedReplyId"],
            "a"
        );
    }

    #[test]
    fn four_c_invalid_history_leaves_no_manifest() {
        for (id, path, value) in [
            ("a", "$.reply_to_message_id", "missing"),
            ("u", "$.selected_reply_id", "u"),
            ("a", "$.is_control", "1"),
            ("evt", "$.message_id", "u"),
            ("evt", "$.conversation_id", "wrong"),
            ("evt", "$.input_tokens", "-1"),
            ("evt", "$.cost_source", "unknown"),
            ("global-event", "$.message_id", "a"),
        ] {
            let (db, _) = history_fixture();
            db.execute("UPDATE sync_outbox SET payload_json=json_set(payload_json,?2,?3) WHERE resource_id=?1",params![id,path,value]).unwrap();
            assert!(
                matches!(prepare(&db, "local", None), Err(Error::Invalid)),
                "{id} {path}"
            );
            assert_eq!(
                db.query_row(
                    "SELECT count(*) FROM local_meta WHERE key LIKE 'pending_upload:%'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
                0
            );
        }
    }

    #[test]
    fn four_b_mixed_retry() {
        let db = fixture();
        let (w, n) = ids(&db);
        super::super::create_conversation(
            &db,
            Some(&json!({"workspaceId":w,"noteId":n}).to_string()),
            false,
        )
        .unwrap();
        super::super::update_settings(&db,Some(r#"{"defaultModel":"openai/test","notesEnabled":true,"webEnabled":false,"temperature":0.5,"maxTokens":400,"maxToolCalls":3,"systemInstructions":"test"}"#),false).unwrap();
        super::super::create_workspace_tag(&db, &w, Some(r#"{"name":"Topic"}"#)).unwrap();
        db.execute_batch("UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.credentials','SECRET','$.approval','SECRET','$.running',1,'$.use_count',7)").unwrap();
        let first = prepare(&db, "local", None).unwrap().unwrap();
        let b: Value = serde_json::from_slice(&first).unwrap();
        let ops = &b["operations"];
        assert_eq!(ops[2]["change"]["upsert"]["noteId"], n);
        assert_eq!(ops[3]["change"]["upsert"]["maxTokens"], 400);
        assert_eq!(ops[4]["change"]["upsert"]["name"], "Topic");
        for s in ["SECRET", "running", "use_count"] {
            assert!(!b.to_string().contains(s));
        }
        delete_workspace(&db, &w).unwrap();
        assert_eq!(prepare(&db, "local", None).unwrap().unwrap(), first);
        let cascade = prepare(&db, "other", None).unwrap().unwrap();
        let b: Value = serde_json::from_slice(&cascade).unwrap();
        assert_eq!(b["operations"].as_array().unwrap().len(), 9);
    }

    #[test]
    fn four_b_invalid_references() {
        for sql in [
            "UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.note_id','missing') WHERE resource_type='conversation'",
            "UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.source_workspace_ids','[\"missing\"]') WHERE resource_type='conversation'",
            "UPDATE sync_outbox SET base_revision_id=(SELECT new_revision_id FROM sync_outbox WHERE resource_type='note') WHERE resource_type='conversation'",
            "UPDATE sync_outbox SET scope_id='wrong' WHERE resource_type='conversation'",
        ] {
            let db = fixture();
            let (w, n) = ids(&db);
            super::super::create_conversation(
                &db,
                Some(&json!({"workspaceId":w,"noteId":n}).to_string()),
                false,
            )
            .unwrap();

            db.execute_batch(sql).unwrap();
            assert!(matches!(prepare(&db, "local", None), Err(Error::Invalid)));
            assert_eq!(
                db.query_row(
                    "SELECT count(*) FROM local_meta WHERE key LIKE 'pending_upload:%'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
                0
            );
        }
    }

    #[test]
    fn four_b_native_merge_and_delete() {
        use super::super::{create_workspace_tag, delete_tag, merge_tags, update_tag_index};
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
        migrate(&db).unwrap();
        let ws = create_workspace(&db, Some(r#"{"name":"Test"}"#)).unwrap();
        let w = ws["workspace"]["id"].as_str().unwrap();
        let create = |name: &str| {
            create_workspace_tag(&db, w, Some(&json!({"name":name}).to_string())).unwrap()["tag"]
                ["id"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let a = create("Alpha");
        let b = create("Beta");
        let c = create("Gamma");
        let index = |pages: Value| {
            update_tag_index(
                &db,
                w,
                Some(&json!({"notes":[],"tagPages":pages}).to_string()),
            )
            .unwrap()
        };
        index(
            json!([{"id":a,"version":1,"tags":[]},{"id":b,"version":1,"tags":[]},{"id":c,"version":1,"tags":[]}]),
        );
        merge_tags(&db,w,&a,Some(&json!({"targetId":b,"sourceVersion":1,"targetVersion":1,"sourceReferences":[],"targetReferences":[],"sourceTagPageReferences":[],"targetTagPageReferences":[]}).to_string())).unwrap();
        index(json!([{"id":b,"version":2,"tags":[]},{"id":c,"version":1,"tags":[]}]));
        delete_tag(&db, w, &c, Some(r#"{"version":1}"#)).unwrap();
        delete_workspace(&db, w).unwrap();
        let bytes = prepare(&db, "local", None).unwrap().unwrap();
        let data: Value = serde_json::from_slice(&bytes).unwrap();
        let ops = &data["operations"];
        assert!(ops[4]["groupId"].is_string());
        assert_eq!(ops[4]["groupId"], ops[5]["groupId"]);
        assert_eq!(ops[5]["change"]["upsert"]["mergedInto"], b);
        assert_eq!(ops[6]["change"], json!({"tagTombstone":{"version":2}}));
        assert_eq!(
            ops.as_array()
                .unwrap()
                .iter()
                .filter(|o| o["resourceId"] == c)
                .count(),
            2
        );
    }

    #[test]
    fn four_b_merge_boundary() {
        let db = fixture();
        let (w, _) = ids(&db);
        let create = |name: &str| {
            super::super::create_workspace_tag(&db, &w, Some(&json!({"name":name}).to_string()))
                .unwrap()["tag"]["id"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let a = create("Alpha");
        let b = create("Beta");
        db.execute_batch("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<251)
            INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json)
            SELECT 'o'||i,'workspace','w'||i,'w'||i,'r'||i,json_object('id','w'||i,'name','test','description','') FROM n").unwrap();
        db.execute("INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,new_revision_id,payload_json)
            SELECT 'target','tag',id,workspace_id,revision_id,'rt',json_object('id',id,'name',name,'description_md','','aliases',json_array('Alpha'),'version',2) FROM tag_pages WHERE id=?1",[&b]).unwrap();
        db.execute("INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,new_revision_id,payload_json)
            SELECT 'source','tag',id,workspace_id,revision_id,'rs',json_object('id',id,'status','merged','merged_into',?2,'version',2) FROM tag_pages WHERE id=?1",params![a,b]).unwrap();
        let read = |endpoint| {
            serde_json::from_slice::<Value>(&prepare(&db, endpoint, None).unwrap().unwrap())
                .unwrap()
        };
        assert_eq!(read("local")["operations"].as_array().unwrap().len(), 255);
        db.execute_batch("DELETE FROM sync_outbox WHERE op_id='o1'")
            .unwrap();
        let full = read("full");
        let ops = &full["operations"];
        assert_eq!(ops[255]["change"]["upsert"]["mergedInto"], b);
        assert!(ops[254]["groupId"].is_string());
        assert_eq!(ops[255]["groupId"], ops[254]["groupId"]);
        db.execute_batch("UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.merged_into','wrong') WHERE op_id='source'").unwrap();
        assert!(matches!(prepare(&db, "bad", None), Err(Error::Invalid)));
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
    #[test]
    fn four_d_history_cascade_and_restart() {
        let db = fixture();
        db.execute_batch("DELETE FROM sync_outbox;
            WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<513)
            INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json,group_id)
            SELECT 'o'||i,'message','m'||i,'c','r'||i,json_object('id','m'||i,'conversation_id','c',
            'reply_to_message_id',NULL,'selected_reply_id',NULL,'role','user','content','歷史','sources',json_array(),'created_at','1'),
            CASE WHEN i%2=1 THEN 'initial_messages_c' ELSE 'other' END FROM n;
            INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,base_revision_id,new_revision_id,payload_json,group_id)
            SELECT 'del'||op_id,'message',resource_id,'c',new_revision_id,'d'||new_revision_id,
            json_object('deleted',json('true')),'cascade' FROM sync_outbox;").unwrap();
        let first = super::prepare(&db, "local", Some("prior"))
            .unwrap()
            .unwrap();
        assert_eq!(first.manifest.count, 513);
        assert_eq!(first.parts().count(), 3);
        assert!(first.manifest.assemble(first.parts().take(2)).is_err());
        assert!(first.manifest.assemble(first.parts().skip(1)).is_err());
        let path = std::env::temp_dir().join(format!("{}.sqlite", new_id("four_d")));
        db.execute("VACUUM INTO ?1", [path.to_str().unwrap()])
            .unwrap();
        drop(db);
        let db = Connection::open(&path).unwrap();
        migrate(&db).unwrap();
        let retry = super::prepare(&db, "local", Some("prior"))
            .unwrap()
            .unwrap();
        assert_eq!(first.manifest, retry.manifest);
        assert_eq!(retry.manifest.assemble(retry.parts()).unwrap(), first.bytes);
        // Simulate removal of the confirmed prefix in this isolated fixture.
        db.execute_batch("DELETE FROM sync_outbox WHERE rowid<=513")
            .unwrap();
        let cascade = super::prepare(&db, "next", Some("cursor"))
            .unwrap()
            .unwrap();
        assert_eq!(cascade.manifest.count, 513);
        let value: Value =
            serde_json::from_slice(&cascade.manifest.assemble(cascade.parts()).unwrap()).unwrap();
        assert_eq!(value["operations"][512]["change"], "tombstone");
        assert_eq!(value["operations"][512]["baseRevisionId"], "r513");
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn four_d_large_single_and_corruption() {
        let db = fixture();
        db.execute_batch("DELETE FROM sync_outbox WHERE resource_type='workspace'")
            .unwrap();
        db.execute(
            "UPDATE sync_outbox SET payload_json=json_set(payload_json,'$.body',?1)",
            ["文".repeat(MAX_BYTES / 3 + 1)],
        )
        .unwrap();
        let mut upload = super::prepare(&db, "local", Some("p")).unwrap().unwrap();
        assert_eq!(upload.parts().count(), 2);
        assert!(upload.parts().all(|(_, p)| p.len() <= MAX_BYTES));
        assert_eq!(
            upload.manifest.assemble(upload.parts()).unwrap(),
            upload.bytes
        );
        upload.bytes[1] ^= 1;
        assert!(upload.manifest.assemble(upload.parts()).is_err());
    }

    #[test]
    fn four_d_hard_limit_preserves_queue() {
        let db = fixture();
        db.execute_batch("DELETE FROM sync_outbox").unwrap();
        db.execute("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<=?1)
            INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json,group_id)
            SELECT 'o'||i,'workspace','w'||i,'w'||i,'r'||i,json_object('id','w'||i,'name','test','description',''),'g' FROM n",[HARD_OPS]).unwrap();
        assert!(matches!(prepare(&db, "local", None), Err(Error::Limit)));
        db.query_row(
            "SELECT 1 WHERE (SELECT count(*) FROM sync_outbox)=?1 AND NOT EXISTS
            (SELECT 1 FROM local_meta WHERE key LIKE 'pending_upload:%')",
            [HARD_OPS + 1],
            |_| Ok(()),
        )
        .unwrap();
        db.execute_batch("UPDATE sync_outbox SET group_id=NULL")
            .unwrap();
        assert_eq!(
            super::prepare(&db, "local", None)
                .unwrap()
                .unwrap()
                .manifest
                .count,
            MAX_OPS
        );
    }
}
