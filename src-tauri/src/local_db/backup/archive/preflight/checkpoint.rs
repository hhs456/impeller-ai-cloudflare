//! Materialize only remote records. No archive headers, credentials, device queues,
//! attachment bytes, local AI caches or restore flags cross this boundary.
use super::*;
use crate::local_db::{file_events, history};

const LIMIT: usize = 32 * 1024 * 1024;
const PORTABLE: &[&str] = &[
    "workspaces",
    "note_folders",
    "notes",
    "note_history",
    "history_meta",
    "tag_pages",
    "tag_names",
    "conversations",
    "workspace_files",
    "shared_files",
    "conversation_file_sources",
    "conversation_note_sources",
    "messages",
    "ai_calls",
    "ai_preferences",
    "local_meta",
];

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    version: u32,
    dataset: String,
    cursor: String,
    rows: Vec<(String, Value)>,
}

pub(crate) fn encode(db: &Connection, dataset: &str, cursor: &str) -> Result<Vec<u8>> {
    encode_bounded(db,dataset,cursor,LIMIT)
}
pub(crate) fn encode_local(db:&Connection,dataset:&str,cursor:&str)->Result<Vec<u8>>{
    encode_bounded(db,dataset,cursor,128<<20)
}
fn encode_bounded(db:&Connection,dataset:&str,cursor:&str,limit:usize)->Result<Vec<u8>>{
    let mut snapshot = Snapshot {
        version: 1,
        dataset: dataset.into(),
        cursor: cursor.into(),
        rows: vec![],
    };
    let mut available = limit;
    for &(table, cols, filter) in TABLES {
        if !PORTABLE.contains(&table) {
            continue;
        }
        let filter = if table == "local_meta" {
            "WHERE key IN ('file_limits','shared_profile')"
        } else {
            filter
        };
        let mut stmt = db.prepare(&format!("SELECT {cols} FROM {table} {filter}"))?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let mut data = super::super::fields(row)?;
            if table == "messages" {
                clean_message(&mut data)?;
            }
            available = available
                .checked_sub(serde_json::to_vec(&data)?.len() + table.len() + 6)
                .ok_or("checkpoint limit")?;
            snapshot.rows.push((table.into(), data));
        }
    }
    let bytes = serde_json::to_vec(&snapshot)?;
    if bytes.len() > limit {
        return Err("checkpoint limit".into());
    }
    Ok(bytes)
}

pub(crate) fn install(
    tx: &rusqlite::Transaction<'_>,
    dataset: &str,
    cursor: &str,
    raw: &[u8],
) -> Result<usize> {
    if raw.len()>LIMIT{return Err("checkpoint limit".into())}
    install_local(tx,dataset,cursor,raw)
}
pub(crate) fn install_local(tx:&rusqlite::Transaction<'_>,dataset:&str,cursor:&str,raw:&[u8])->Result<usize>{
    if raw.len() > 128<<20 {
        return Err("checkpoint limit".into());
    }
    let snapshot: Snapshot = serde_json::from_slice(raw)?;
    if snapshot.version != 1
        || snapshot.dataset != dataset
        || snapshot.cursor != cursor
        || cursor.is_empty()
    {
        return Err("checkpoint scope".into());
    }
    let h = Header {
        format: "checkpoint".into(),
        version: 1,
        schema: 12,
        dataset_id: dataset.into(),
        source_device_id: String::new(),
        created_at: String::new(),
    };
    let count = snapshot.rows.len();
    let mut sequence = 0;
    for (name, data) in snapshot.rows {
        if !PORTABLE.contains(&name.as_str())
            || (name == "local_meta" && data["key"] != "file_limits" && data["key"] != "shared_profile")
        {
            return Err("not portable".into());
        }
        if name == "workspace_files" {
            file_events::check(
                &json!({"action":"Create","target":data["id"],"name":data["display_name"],
                "mime":data["mime_type"],"bytes":data["size_bytes"],"hash":data["sha256"],
                "created":data["created_at"],"conversation":"checkpoint"}),
            )
            .map_err(|_| "invalid file")?;
        }
        if name == "note_history" {
            validate_snapshot_path(text(&data, "path")?).map_err(|_| "invalid history path")?;
        }
        insert(tx, &name, data, &h, &mut sequence)?;
    }
    tx.execute("INSERT INTO local_file_state(file_id,state) SELECT id,'missing' FROM workspace_files WHERE deleted_at IS NULL",[])?;
    let mut stmt = tx.prepare("SELECT id,note_id FROM note_history")?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        history::read(tx, r.get_ref(1)?.as_str()?, r.get(0)?)?;
    }
    validate::check(tx, dataset)?;
    Ok(count.max(1))
}
