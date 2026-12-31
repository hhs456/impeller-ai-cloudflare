#[allow(dead_code)]
pub(crate) mod preflight;

use super::super::{portable_metadata, sync_bundle};
use rusqlite::{types::ValueRef, Connection, Row};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{io::Write, path::Path};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

const MAX_BYTES: u64 = 512 * 1024 * 1024;
const MAX_LINE: u64 = 64 * 1024 * 1024;

// Only logical records leave the private snapshot. Discard partial output on error.
pub(crate) fn write_archive(path: &Path, output: &mut impl Write) -> Result<()> {
    encode_files(&super::snapshot(path)?, output, MAX_BYTES, MAX_LINE, Some(path))
}

#[cfg(test)]
fn encode(db: &Connection, output: &mut impl Write) -> Result<()> {
    encode_limited(db, output, MAX_BYTES, MAX_LINE)
}

#[cfg(test)]
fn encode_limited(db: &Connection, output: &mut impl Write, limit: u64, line_limit: u64) -> Result<()> {
    encode_files(db,output,limit,line_limit,None)
}

fn encode_files(db:&Connection,output:&mut impl Write,limit:u64,line_limit:u64,root:Option<&Path>)->Result<()> {
    use base64::{Engine,engine::general_purpose::STANDARD};
    let schema: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if schema != 12 {
        return Err("unsupported snapshot schema".into());
    }
    let (dataset, device, timestamp): (String, String, String) = db.query_row(
        "SELECT (SELECT value FROM local_meta WHERE key='dataset_id'),
                COALESCE((SELECT value FROM local_meta WHERE key='restore_pending_device'
                          AND EXISTS(SELECT 1 FROM local_meta WHERE key GLOB 'pending_upload:*')),
                         (SELECT value FROM local_meta WHERE key='device_id')),
                strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if dataset.trim().is_empty() || device.trim().is_empty() {
        return Err("missing snapshot identity".into());
    }
    let mut hash = Sha256::new();
    let mut remaining = limit;
    let mut line = |record: Value, digest: Option<&mut Sha256>| -> Result<()> {
        let mut bytes = serde_json::to_vec(&record)?;
        bytes.push(b'\n');
        let size = bytes.len() as u64;
        if size > line_limit || size > remaining {
            return Err("backup exceeds preflight limits".into());
        }
        remaining -= size;
        output.write_all(&bytes)?;
        if let Some(hash) = digest {
            hash.update(bytes);
        }
        Ok(())
    };
    line(
        json!({"format":"impeller-backup","version":1,"schema":schema,
        "datasetId":dataset,"sourceDeviceId":device,"createdAt":timestamp}),
        Some(&mut hash),
    )?;
    let prefix = format!("pending_upload:{}:{}:", dataset.len(), dataset);
    for &(table, columns, suffix) in TABLES {
        let mut stmt = db.prepare(&format!("SELECT {columns} FROM {table} {suffix}"))?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let mut data = fields(row)?;
            if table=="note_history" {
                crate::local_db::history::read(db,row.get_ref("note_id")?.as_str()?,row.get("id")?)?;
            }
            match table {
                "workspace_files" if data["deleted_at"].is_null()=>{
                    let raw=crate::local_db::files::verified(root.ok_or("missing file root")?,
                        row.get_ref("workspace_id")?.as_str()?,row.get_ref("id")?.as_str()?,
                        row.get_ref("sha256")?.as_str()?,row.get("size_bytes")?)?;
                    data["content"]=json!(STANDARD.encode(raw));
                }
                "messages" => clean_message(&mut data)?,
                "sync_outbox" => {
                    // Project the historical revision, never the current row.
                    let change = sync_bundle::project(
                        row.get_ref("resource_type")?.as_str()?,
                        row.get_ref("resource_id")?.as_str()?,
                        row.get_ref("scope_id")?.as_str()?,
                        row.get_ref("payload_json")?.as_str()?,
                    )
                    .map_err(|_| "unsupported outbox payload")?;
                    data["change"] = serde_json::to_value(change)?;
                    // Pending bundles must reproduce their original digest after restore.
                    if let Some(history) = sync_bundle::note_history(
                        row.get_ref("resource_type")?.as_str()?,
                        row.get_ref("payload_json")?.as_str()?,
                    ).map_err(|_| "invalid note history")? {
                        data["noteHistory"] = serde_json::to_value(history)?;
                    }
                }
                "local_meta" if matches!(data["key"].as_str(),Some("bootstrap_generation"|"bootstrap_deleted"|"bootstrap_legacy")) => {}
                "local_meta" if data["key"]=="shared_profile" => {
                    let profile:Value=serde_json::from_str(row.get_ref("value")?.as_str()?)?;
                    if !crate::local_db::profile::valid(&profile){return Err("invalid profile".into())}
                }
                "local_meta" if data["key"]=="file_limits" => {
                    let value:Value=serde_json::from_str(row.get_ref("value")?.as_str()?)?;
                    if !crate::local_db::settings::valid_limits(&value){return Err("invalid limits".into())}
                }
                "local_meta" => {
                    let key = row.get_ref("key")?.as_str()?;
                    if key
                        .strip_prefix(&prefix)
                        .is_none_or(|s| s.trim().is_empty())
                    {
                        return Err("invalid pending scope".into());
                    }
                    let pending: sync_bundle::Pending =
                        serde_json::from_str(row.get_ref("value")?.as_str()?)?;
                    data["value"] = serde_json::to_value(pending)?;
                }
                "sync_pending" => {
                    let ids: Vec<String> = serde_json::from_str(row.get_ref("op_ids")?.as_str()?)?;
                    data["op_ids"] = json!(ids);
                }
                _ => {}
            }
            line(json!({"table":table,"data":data}), Some(&mut hash))?;
        }
    }
    line(json!({"sha256": format!("{:x}", hash.finalize())}), None)?;
    output.flush()?;
    Ok(())
}

fn fields(row: &Row<'_>) -> Result<Value> {
    let mut data = json!({});
    for (i, name) in row.as_ref().column_names().into_iter().enumerate() {
        if name == "payload_json" {
            continue;
        }
        data[name] = match row.get_ref(i)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(n) => json!(n),
            ValueRef::Real(n) if n.is_finite() => json!(n),
            ValueRef::Text(bytes) => json!(std::str::from_utf8(bytes)?),
            _ => return Err("unexpected snapshot field".into()),
        };
    }
    Ok(data)
}

fn clean_message(data: &mut Value) -> Result<()> {
    let parse = |key: &str| -> Result<Value> {
        match &data[key] {
            Value::Null => Ok(Value::Null),
            Value::String(raw) => Ok(serde_json::from_str(raw)?),
            _ => Err("invalid message metadata".into()),
        }
    };
    let metadata = portable_metadata(
        &parse("sources")?,
        &parse("tool_events_json")?,
        &parse("timeline_json")?,
        &parse("proposal_json")?,
    );
    for (column, key) in [
        ("sources", "sources"),
        ("tool_events_json", "tool_events"),
        ("timeline_json", "timeline"),
        ("proposal_json", "proposal"),
    ] {
        data[column] = metadata[key].clone();
    }
    Ok(())
}

// Explicit v12 allowlist. Indexes and embedding status are device-local.
const TABLES: &[(&str,&str,&str)] = &[
    ("workspaces","id,name,description,revision_id,updated_at",""),
    ("note_folders","workspace_id,path","ORDER BY workspace_id,path"),
    ("notes","id,workspace_id,path,title,body,version,revision_id,updated_at",""),
    ("note_history","id,note_id,action,recorded_at,workspace_id,path,title,body,version,revision_id","ORDER BY id"),
    ("history_meta","entry,saved,important,pinned,checksum,base,patch","ORDER BY entry"),
    ("tag_pages","id,workspace_id,name,description_md,version,status,merged_into,updated_at,revision_id",""),
    ("tag_names","workspace_id,key,tag_id,label,is_primary",""),
    ("conversations","id,workspace_id,note_id,title,subtitle,model,notes_enabled,web_enabled,source_workspace_ids,revision_id,created_at,updated_at",""),
    ("workspace_files","id,workspace_id,display_name,mime_type,size_bytes,sha256,revision_id,created_at,deleted_at",""),
    ("shared_files","file_id",""),
    ("conversation_file_sources","conversation_id,file_id",""),
    ("conversation_note_sources","conversation_id,note_id",""),
    ("messages","id,conversation_id,role,content,sources,proposal_json,tool_events_json,timeline_json,reasoning,reply_to_message_id,selected_reply_id,created_at,revision_id","WHERE is_control=0 ORDER BY rowid"),
    ("ai_calls","id,conversation_id,message_id,call_type,provider,model,input_tokens,output_tokens,cached_tokens,cost_usd,input_price_per_million,output_price_per_million,usage_status,cost_source,created_at,revision_id",""),
    ("ai_preferences","id,default_model,notes_enabled,web_enabled,temperature,max_tokens,max_tool_calls,system_instructions,updated_at,revision_id",""),
    ("sync_outbox","rowid AS sequence,op_id,resource_type,resource_id,scope_id,base_revision_id,new_revision_id,group_id,created_at,payload_json","ORDER BY rowid"),
    ("sync_progress","dataset_id,endpoint_id,cursor,uploaded_at,downloaded_at",""),
    ("sync_pending","dataset_id,endpoint_id,bundle_id,parent_cursor,op_ids",""),
    ("sync_replay","seq,dataset,op_id,chunk,operation","ORDER BY seq"),
    ("sync_processed","dataset_id,endpoint_id,op_id,hex(digest) AS digest",""),
    ("local_meta","key,value","WHERE key GLOB 'pending_upload:*' OR key IN ('file_limits','shared_profile','bootstrap_generation','bootstrap_deleted','bootstrap_legacy')"),
];

#[cfg(test)]
mod tests;
