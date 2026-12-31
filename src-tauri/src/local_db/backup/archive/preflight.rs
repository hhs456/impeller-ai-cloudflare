//! Read untrusted logical backups into a private, disposable database only.
use super::{Result, TABLES, clean_message, sync_bundle};
use crate::local_db::{migration, validate_snapshot_path};
use rusqlite::{Connection, params_from_iter, types::Value as Sql};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Read};

#[cfg(test)]
mod tests;
mod restore;
mod validate;
pub(crate) mod checkpoint;
#[cfg(feature = "d1-import")]
pub(crate) mod d1;

use super::{MAX_BYTES, MAX_LINE};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Header {
    format: String,
    version: u32,
    schema: u32,
    dataset_id: String,
    source_device_id: String,
    created_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preview {
    #[serde(flatten)]
    header: Header,
    sha256: String,
    bytes: u64,
    workspaces: u64,
    notes: u64,
    conversations: u64,
    messages: u64,
    operations: u64,
    pending: u64,
    legacy_pending: u64,
}

// Only Preview is serializable. The staging connection never leaves native code.
pub(crate) struct Staged {
    pub(crate) preview: Preview,
    db: Connection,
    attachments:Vec<TemporaryFile>,
}
struct TemporaryFile{
    path:std::path::PathBuf,workspace:String,id:String,hash:String
}
impl Drop for TemporaryFile{
    fn drop(&mut self){let _=std::fs::remove_file(&self.path);}
}
fn stage_file(data:&mut Value)->Result<Option<TemporaryFile>>{
    use base64::{Engine,engine::general_purpose::STANDARD};
    use std::io::Write;
    let id=text(data,"id")?.to_string();
    let hash=text(data,"sha256")?.to_string();
    let workspace=text(data,"workspace_id")?.to_string();
    if uuid::Uuid::parse_str(&id)?.to_string()!=id || hash.len()!=64 || !hash.bytes().all(|c|c.is_ascii_hexdigit()){return Err("invalid attachment identity".into())}
    if !data["deleted_at"].is_null(){return Ok(None)}
    let encoded=data.as_object_mut().ok_or("invalid attachment")?.remove("content").ok_or("missing attachment")?;
    let bytes=STANDARD.decode(encoded.as_str().ok_or("invalid attachment")?)?;
    if bytes.len()>30_000_000 || data["size_bytes"]!=bytes.len() || format!("{:x}",Sha256::digest(&bytes))!=hash ||
        crate::local_db::files::format(text(data,"display_name")?,&bytes,&json!({"maxDocumentSizeMb":20,"maxImageSizeMb":30}))?!=text(data,"mime_type")?{
        return Err("invalid attachment content".into())
    }
    let root=crate::database_owner::source().and_then(|p|p.parent()).map(|p|p.to_owned()).unwrap_or_else(std::env::temp_dir);
    let path=root.join(format!("{}.restore-file",uuid::Uuid::new_v4()));
    let mut file=std::fs::File::create_new(&path)?;
    let temp=TemporaryFile{path,workspace,id,hash};
    file.write_all(&bytes)?;
    Ok(Some(temp))
}

pub(crate) fn inspect(input: impl Read) -> Result<Staged> {
    read(input, MAX_BYTES, MAX_LINE)
}

fn read(input: impl Read, limit: u64, line_limit: u64) -> Result<Staged> {
    let mut input = BufReader::new(input.take(limit + 1));
    let mut bytes = 0;
    let mut hash = Sha256::new();
    let mut line = Vec::new();
    let next = |input: &mut dyn BufRead, line: &mut Vec<u8>, bytes: &mut u64| -> Result<()> {
        line.clear();
        let n = (&mut *input).take(line_limit + 1).read_until(b'\n', line)? as u64;
        *bytes += n;
        if n > line_limit || *bytes > limit || line.last() != Some(&b'\n') {
            return Err("invalid or oversized record".into());
        }
        Ok(())
    };
    next(&mut input, &mut line, &mut bytes)?;
    let header: Header = serde_json::from_slice(&line)?;
    if header.format != "impeller-backup"
        || header.version != 1
        || !matches!(header.schema, 11 | 12)
        || header.dataset_id.trim().is_empty()
        || header.source_device_id.trim().is_empty()
    {
        return Err("unsupported backup".into());
    }
    hash.update(&line);
    let mut db = Connection::open("")?;
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;")?;
    if !db.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ',?1) IS ?1",
        [&header.created_at],
        |r| r.get::<_, bool>(0),
    )? {
        return Err("invalid timestamp".into());
    }
    if header.schema == 11 {
        migration::migrate_to_v11(&db)?;
    } else {
        migration::migrate(&db)?;
    }
    let tx = db.transaction()?;
    tx.execute_batch("PRAGMA defer_foreign_keys=ON")?;
    tx.execute(
        "UPDATE local_meta SET value=?1 WHERE key='dataset_id'",
        [&header.dataset_id],
    )?;
    tx.execute(
        "UPDATE local_meta SET value=?1 WHERE key='device_id'",
        [&header.source_device_id],
    )?;
    let mut sequence = 0;
    let mut attachments=Vec::new();
    let digest = loop {
        next(&mut input, &mut line, &mut bytes)?;
        let mut record: Value = serde_json::from_slice(&line)?;
        if record.get("sha256").is_some() {
            let digest = format!("{:x}", hash.finalize());
            if record != json!({"sha256":digest}) || !input.fill_buf()?.is_empty() {
                return Err("invalid backup digest or trailing data".into());
            }
            break digest;
        }
        hash.update(&line);
        if record.as_object().map(|m| m.len()) != Some(2) {
            return Err("invalid record".into());
        }
        let mut data = record["data"].take();
        let table = record["table"].as_str().ok_or("missing table")?;
        if table=="workspace_files" {
            if let Some(temp)=stage_file(&mut data)?{attachments.push(temp)}
        }
        insert(&tx, table, data, &header, &mut sequence)?;
    };
    if header.schema==12 {
        let mut stmt=tx.prepare("SELECT id,note_id FROM note_history")?;
        let mut rows=stmt.query([])?;
        while let Some(row)=rows.next()? {
            crate::local_db::history::read(&tx,row.get_ref("note_id")?.as_str()?,row.get(0)?)?;
        }
    }
    tx.commit()?;
    migration::migrate(&db)?;
    db.execute_batch(include_str!("../../restrict_legacy_sources.sql"))?;
    let legacy_pending = validate::check(&db, &header.dataset_id)?;
    let count =
        |table: &str| db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0));
    let preview = Preview {
        header,
        sha256: digest,
        bytes,
        workspaces: count("workspaces")?,
        notes: count("notes")?,
        conversations: count("conversations")?,
        messages: count("messages")?,
        operations: count("sync_outbox")?,
        pending: count("sync_pending")?,
        legacy_pending,
    };
    Ok(Staged { preview, db, attachments })
}

fn insert(
    db: &Connection,
    table: &str,
    mut data: Value,
    h: &Header,
    sequence: &mut i64,
) -> Result<()> {
    // SQL identifiers always come from the writer's static allowlist.
    let &(table, columns, _) = TABLES
        .iter()
        .find(|(name, _, _)| *name == table)
        .ok_or("unknown table")?;
    let columns = columns
        .replace("rowid AS sequence", "rowid")
        .replace("hex(digest) AS digest", "digest");
    let fields = data.as_object_mut().ok_or("invalid row")?;
    let mut blob = None;
    match table {
        "sync_outbox" => {
            let seq = fields
                .remove("sequence")
                .and_then(|v| v.as_i64())
                .ok_or("sequence")?;
            if seq <= *sequence
                || fields.contains_key("rowid")
                || fields.contains_key("payload_json")
            {
                return Err("outbox order".into());
            }
            *sequence = seq;
            fields.insert("rowid".into(), json!(seq));
            let change = fields.remove("change").ok_or("missing change")?;
            let history = fields.remove("noteHistory");
            let mut raw = payload(&data, change)?;
            if let Some(value) = history {
                if data["resource_type"] != "note" || !data["base_revision_id"].is_string() {
                    return Err("unexpected note history".into());
                }
                let history: sync_bundle::NoteHistory = serde_json::from_value(value)?;
                let mut p: Value = serde_json::from_str(&raw)?;
                p["noteHistory"] = serde_json::to_value(history)?;
                raw = p.to_string();
            }
            data["payload_json"] = Value::String(raw);
        }
        "messages" => {
            let original = data.clone();
            for key in [
                "sources",
                "proposal_json",
                "tool_events_json",
                "timeline_json",
            ] {
                if !data[key].is_null() {
                    data[key] = Value::String(data[key].to_string());
                }
            }
            let mut projected = data.clone();
            clean_message(&mut projected)?;
            if projected != original {
                return Err("nonportable metadata".into());
            }
        }
        "sync_replay" => {
            if h.schema != 12 || data["dataset"] != h.dataset_id || text(&data,"chunk")?.trim().is_empty()
                || !data["seq"].is_i64() {
                return Err("invalid replay scope".into());
            }
        }
        "sync_processed" | "sync_progress" | "sync_pending" => {
            if h.schema < 12
                || data["dataset_id"] != h.dataset_id
                || text(&data, "endpoint_id")?.trim().is_empty()
            {
                return Err("wrong endpoint scope".into());
            }
            if table == "sync_processed" {
                let hex = text(&data, "digest")?;
                if hex.len() != 64 || !hex.is_ascii() {
                    return Err("invalid digest".into());
                }
                blob = Some(
                    (0..64)
                        .step_by(2)
                        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16))
                        .collect::<std::result::Result<Vec<_>, _>>()?,
                );
            } else if table == "sync_pending" {
                let ids: Vec<String> = serde_json::from_value(data["op_ids"].clone())?;
                data["op_ids"] = Value::String(serde_json::to_string(&ids)?);
            }
        }
        "local_meta" if matches!(data["key"].as_str(),Some("bootstrap_generation"|"bootstrap_deleted"|"bootstrap_legacy")) => {
            let v=text(&data,"value")?;
            if (data["key"]=="bootstrap_generation" && (v.len()>100 || !v.starts_with("generation_")))
                || (data["key"]=="bootstrap_legacy" && v!=h.dataset_id){return Err("invalid bootstrap metadata".into())}
        }
        "local_meta" if data["key"]=="shared_profile" => {
            let profile:Value=serde_json::from_str(text(&data,"value")?)?;
            if !crate::local_db::profile::valid(&profile){return Err("invalid profile".into())}
        }
        "local_meta" if data["key"]=="file_limits" => {
            let v:Value=serde_json::from_str(text(&data,"value")?)?;
            if !crate::local_db::settings::valid_limits(&v){return Err("invalid limits".into())}
        }
        "local_meta" => {
            let prefix = format!("pending_upload:{}:{}:", h.dataset_id.len(), h.dataset_id);
            if text(&data, "key")?
                .strip_prefix(&prefix)
                .is_none_or(|s| s.trim().is_empty())
            {
                return Err("invalid manifest key".into());
            }
            let manifest: sync_bundle::Pending = serde_json::from_value(data["value"].clone())?;
            data["value"] = Value::String(serde_json::to_string(&manifest)?);
        }
        "note_folders" if !crate::local_db::folders::valid(text(&data,"path")?) => return Err("invalid folder".into()),
        "notes" => validate_snapshot_path(text(&data, "path")?).map_err(|_| "invalid note path")?,
        _ => {}
    }
    let mut values = Vec::new();
    let fields = data.as_object_mut().ok_or("invalid row")?;
    for name in columns.split(',') {
        let value = fields.remove(name).ok_or("missing column")?;
        if (name == "id" && !matches!(table,"ai_preferences"|"note_history") || name.ends_with("_id") && !value.is_null())
            && value.as_str().is_none_or(|s| s.trim().is_empty())
        {
            return Err("invalid identifier".into());
        }
        let valid = match name {
            "seq" | "size_bytes" | "rowid" | "version" | "notes_enabled" | "web_enabled" | "is_primary" | "max_tokens"
            | "max_tool_calls" => value.is_i64(),
            "input_tokens" | "output_tokens" | "cached_tokens" => {
                value.is_null() || value.as_i64().is_some_and(|n| n >= 0)
            }
            "temperature" | "cost_usd" | "input_price_per_million" | "output_price_per_million" => {
                value.is_null() || value.as_f64().is_some_and(|n| n >= 0.0)
            }
            "id" if table == "note_history" => value.as_i64().is_some_and(|n|n>0 && n<i64::MAX),
            "entry" | "pinned" if table=="history_meta" => value.is_i64(),
            "base" if table=="history_meta" => value.is_null() || value.is_i64(),
            "id" if table == "ai_preferences" => value == 1,
            _ => value.is_null() || value.is_string(),
        };
        if !valid {
            return Err("wrong column type".into());
        }
        values.push(match value {
            Value::Null => Sql::Null,
            Value::String(_) if name == "digest" => Sql::Blob(blob.take().ok_or("digest")?),
            Value::String(s) => Sql::Text(s),
            Value::Number(n) if n.is_i64() => Sql::Integer(n.as_i64().unwrap()),
            Value::Number(n) if n.is_f64() => Sql::Real(n.as_f64().unwrap()),
            _ => return Err("invalid field type".into()),
        });
    }
    if !fields.is_empty() {
        return Err("unexpected column".into());
    }
    let placeholders = vec!["?"; values.len()].join(",");
    db.prepare_cached(&format!(
        "INSERT INTO {table}({columns}) VALUES({placeholders})"
    ))?
    .execute(params_from_iter(values))?;
    Ok(())
}

fn text<'a>(data: &'a Value, key: &str) -> Result<&'a str> {
    data[key].as_str().ok_or_else(|| "expected text".into())
}

// Invert only portable field names, then require an exact round trip through
// the production projector before accepting any historical operation.
fn payload(row: &Value, change: Value) -> Result<String> {
    let kind = text(row, "resource_type")?;
    let id = text(row, "resource_id")?;
    let scope = text(row, "scope_id")?;
    let raw = if matches!(kind,"attachment_event"|"history_pin"|"folder_event") {change["upsert"].clone()} else if change == "tombstone" {
        json!({"deleted":true})
    } else if let Some(v) = change.get("tagTombstone") {
        json!({"id":id,"status":"deleted","version":v["version"]})
    } else {
        let mut raw = json!({});
        if kind != "ai_preferences" {
            raw["id"] = json!(id);
        }
        for (key, v) in change["upsert"].as_object().ok_or("invalid change")? {
            let mut name = String::new();
            for ch in key.chars() {
                if ch.is_ascii_uppercase() {
                    name.push('_');
                }
                name.push(ch.to_ascii_lowercase());
            }
            raw[&name] = match key.as_str() {
                "fileLimits" => { raw["fileLimits"]=v.clone(); continue; }
                "sourceWorkspaceIds" => Value::String(v.to_string()),
                "notesEnabled" | "webEnabled" => json!(v.as_bool().ok_or("invalid flag")? as i64),
                _ => v.clone(),
            };
        }
        raw
    }
    .to_string();
    let projected = sync_bundle::project(kind, id, scope, &raw).map_err(|_| "invalid operation")?;
    if serde_json::to_value(projected)? != change {
        return Err("projection mismatch".into());
    }
    Ok(raw)
}
