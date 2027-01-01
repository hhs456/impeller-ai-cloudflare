//! One-time staging import. Available only to the opt-in desktop example.
use super::{Header, Result, clean_message, insert, validate};
use crate::local_db::{lifecycle, new_id, restore_offline, sync_bundle, sync_outbox};
use rusqlite::{Connection, Transaction, backup::Backup};
use serde_json::{Value, json};
use std::{collections::BTreeMap, io::Read, path::PathBuf, time::Duration};

type Tables = BTreeMap<String, Vec<Value>>;
const ORDER: [&str; 8] = [
    "workspaces",
    "notes",
    "tag_pages",
    "tag_names",
    "conversations",
    "messages",
    "ai_calls",
    "ai_preferences",
];

pub fn run_d1_import(input: impl Read, apply: bool) -> Result<()> {
    let tables: Tables = serde_json::from_reader(input.take(64 * 1024 * 1024))?;
    if tables.len() != ORDER.len()
        || !ORDER.iter().all(|t| tables.contains_key(*t))
        || tables["workspaces"].is_empty()
        || tables["ai_preferences"].len() > 1
    {
        return Err("invalid staging snapshot".into());
    }
    let dir = PathBuf::from(std::env::var_os("APPDATA").ok_or("missing Windows profile")?)
        .join("com.tinkerpump.impellerpages");
    if !dir.join("impeller.sqlite").is_file() {
        return Err("no existing Windows database".into());
    }
    let store = crate::database_owner::open(&dir)
        .map_err(|_| "cannot open database")?
        .ok_or("close Impeller first")?;
    let mut copy = Connection::open_in_memory()?;
    {
        let live = store.connection.lock().map_err(|_| "busy")?;
        Backup::new(&live, &mut copy)?.run_to_completion(128, Duration::from_millis(5), None)?;
    }
    copy.execute_batch("PRAGMA foreign_keys=ON")?;
    let boundary: i64 =
        copy.query_row("SELECT coalesce(max(rowid),0) FROM sync_outbox", [], |r| {
            r.get(0)
        })?;
    import(&mut copy, &tables)?;
    // Only in the in-memory rehearsal, skip pre-existing batches to exercise the import.
    copy.execute("DELETE FROM sync_outbox WHERE rowid<=?1", [boundary])?;
    let (endpoint, parent): (String, String) =
        copy.query_row("SELECT endpoint_id,cursor FROM sync_progress", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    let batch = sync_bundle::prepare(&copy, &endpoint, Some(&parent))
        .map_err(|_| "invalid upload batch")?
        .ok_or("missing batch")?;
    let bytes = batch
        .manifest
        .assemble(batch.parts())
        .map_err(|_| "bundle assembly failed")?;
    let bundle: Value = serde_json::from_slice(&bytes)?;
    let count = bundle["operations"]
        .as_array()
        .ok_or("missing operations")?
        .len();
    let expected: usize = tables
        .iter()
        .filter(|(k, _)| k.as_str() != "tag_names")
        .map(|(_, v)| v.len())
        .sum();
    if count != expected {
        return Err("incomplete migration bundle".into());
    }
    println!("Isolated import and sync preparation passed: {count} operations");
    if apply {
        store
            .with_recovery_point(|path, point| {
                println!("Recovery point: {}", point.display());
                import(&mut lifecycle::reopen(path)?, &tables)
            })
            .map_err(|e| format!("maintenance: {e:?}"))?;
        println!("Windows import committed");
    }
    Ok(())
}

fn import(db: &mut Connection, tables: &Tables) -> Result<()> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if restore_offline(&tx)? || tx.prepare("SELECT 1 FROM sync_pending UNION ALL SELECT 1 FROM local_meta WHERE key='d1_import_v1'")?.exists([])? {
        return Err("restored, pending or already imported".into());
    }
    for table in ORDER {
        if tx.prepare(&format!("SELECT 1 FROM {table}"))?.exists([])? {
            return Err(format!("destination {table} not empty").into());
        }
    }
    let dataset: String = tx.query_row(
        "SELECT value FROM local_meta WHERE key='dataset_id'",
        [],
        |r| r.get(0),
    )?;
    let header = Header {
        format: "d1".into(),
        version: 1,
        schema: 12,
        dataset_id: dataset.clone(),
        source_device_id: String::new(),
        created_at: String::new(),
    };
    tx.execute_batch("PRAGMA defer_foreign_keys=ON")?;
    let group = new_id("d1");
    for table in ORDER {
        for row in &tables[table] {
            add(
                &tx,
                &header,
                table,
                row.clone(),
                &tables["tag_names"],
                &group,
            )?;
        }
        let count: usize =
            tx.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))?;
        if count != tables[table].len() {
            return Err("row count mismatch".into());
        }
    }
    // Preferences normally form their own operation. Include them in this atomic import.
    tx.execute(
        "UPDATE sync_outbox SET group_id=?1 WHERE resource_type='ai_preferences'
        AND new_revision_id=(SELECT revision_id FROM ai_preferences WHERE id=1)",
        [&group],
    )?;
    validate::check(&tx, &dataset)?;
    tx.execute(
        "INSERT INTO local_meta(key,value) VALUES('d1_import_v1',?1)",
        [group],
    )?;
    tx.commit()?;
    Ok(())
}

fn add(
    tx: &Transaction<'_>,
    header: &Header,
    table: &str,
    mut row: Value,
    names: &[Value],
    group: &str,
) -> Result<()> {
    if table == "tag_names" {
        return insert(tx, table, row, header, &mut 0);
    }
    let revision = new_id("rev");
    row["revision_id"] = Value::Null;
    let mut aliases = Vec::new();
    match table {
        "tag_pages" => {
            let mut primary = None;
            for n in names.iter().filter(|n| n["tag_id"] == row["id"]) {
                if n["is_primary"] == 1 {
                    if primary.replace(n["label"].clone()).is_some() {
                        return Err("duplicate primary".into());
                    }
                } else {
                    aliases.push(n["label"].clone());
                }
            }
            row["name"] = primary.ok_or("missing primary tag name")?;
        }
        "messages" => clean_message(&mut row)?,
        "ai_preferences" => row["id"] = json!(1),
        _ => (),
    }
    if !matches!(table, "messages" | "ai_calls" | "ai_preferences") {
        row["revision_id"] = json!(revision);
    }
    insert(tx, table, row.clone(), header, &mut 0)?;
    let id = row["id"].as_str().unwrap_or_default();
    let op = match table {
        "messages" => sync_outbox::record_message(tx, id, group),
        "ai_calls" => sync_outbox::record_usage(tx, id, group),
        "ai_preferences" => sync_outbox::record_preferences(tx),
        _ => {
            let kind = match table {
                "workspaces" => "workspace",
                "notes" => "note",
                "tag_pages" => "tag",
                "conversations" => "conversation",
                _ => return Err("unexpected table".into()),
            };
            let scope = row["workspace_id"].as_str().unwrap_or(id);
            let mut payload = row.clone();
            payload.as_object_mut().unwrap().remove("revision_id");
            if kind == "tag" {
                payload["aliases"] = json!(aliases);
            }
            sync_outbox::record_operation(
                tx,
                kind,
                id,
                scope,
                None,
                &revision,
                &payload,
                Some(group),
            )
        }
    };
    op.map_err(|_| format!("outbox failure in {table}").into())
}
