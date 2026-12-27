use super::{new_id, sync_bundle::Error};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize, Deserialize)]
#[serde(tag = "action", deny_unknown_fields)]
enum Event {
    Create {
        target: String,
        name: String,
        mime: String,
        bytes: u64,
        hash: String,
        created: String,
        conversation: String,
    },
    Share { target: String, enabled: bool },
    Rename { target: String, name: String },
    Delete {
        target: String,
        hash: String,
    },
    Link {
        target: String,
        conversation: String,
        kind: String,
        selected: bool,
    },
}

fn valid_id(s: &str) -> bool {
    uuid::Uuid::parse_str(s).is_ok_and(|v| v.to_string() == s)
}
fn valid_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|x| x.is_ascii_hexdigit() && !x.is_ascii_uppercase())
}
fn parse(data: &Value) -> Result<Event, Error> {
    let e: Event = serde_json::from_value(data.clone()).map_err(|_| Error::Invalid)?;
    let valid = match &e {
        Event::Create {
            target,
            name,
            mime,
            bytes,
            hash,
            created,
            conversation,
        } => {
            valid_id(target)
                && valid_hash(hash)
                && !conversation.is_empty()
                && created.len() <= 32
                && !name.is_empty()
                && name.chars().count() <= 255
                && !name.contains(['/', '\\', ':'])
                && !name.chars().any(char::is_control)
                && (1..=30_000_000).contains(bytes)
                && matches!(
                    mime.as_str(),
                    "image/jpeg"
                        | "image/png"
                        | "image/webp"
                        | "text/plain"
                        | "text/csv"
                        | "text/markdown"
                        | "application/json"
                )
        }
        Event::Share { target, .. } => valid_id(target),
        Event::Rename { target, name } => valid_id(target)
            && name.trim() == name && name.chars().count() <= 255
            && !name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
            && !name.chars().any(char::is_control)
            && name.rsplit_once('.').is_some_and(|(stem, ext)| !stem.trim().is_empty() && !ext.is_empty()),
        Event::Delete { target, hash } => valid_id(target) && valid_hash(hash),
        Event::Link {
            target,
            kind,
            conversation,
            ..
        } => {
            !conversation.is_empty()
                && !target.is_empty()
                && (kind == "note" || (kind == "file" && valid_id(target)))
        }
    };
    if !valid {
        return Err(Error::Invalid);
    }
    Ok(e)
}
pub(super) fn check(data: &Value) -> Result<(), Error> {
    parse(data).map(|_| ())
}
pub(super) fn record(db: &Connection, w: &str, event: Value) -> rusqlite::Result<()> {
    db.execute("INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json) VALUES(?1,'attachment_event',?1,?2,?3,?4)",params![new_id("op"),w,new_id("rev"),event.to_string()])?;
    Ok(())
}
pub(super) fn apply(db: &Connection, w: &str, rev: &str, v: &Value) -> Result<(), Error> {
    let event = parse(v)?;
    if !db
        .prepare("SELECT 1 FROM workspaces WHERE id=?")?
        .exists([w])?
    {
        return Ok(());
    }
    match event {
        Event::Create {
            target,
            name,
            mime,
            bytes,
            hash,
            created,
            conversation,
        } => {
            db.execute("INSERT INTO workspace_files(id,workspace_id,display_name,mime_type,size_bytes,sha256,revision_id,created_at) VALUES(?,?,?,?,?,?,?,?)",params![target,w,name,mime,bytes,hash,rev,created])?;
            db.execute(
                "INSERT INTO local_file_state VALUES(?,'missing')",
                [&target],
            )?;
            db.execute("INSERT INTO conversation_file_sources SELECT id,? FROM conversations WHERE id=? AND workspace_id=?",params![target,conversation,w])?;
        }
        Event::Share { target, enabled } => {
            if db.execute("UPDATE workspace_files SET revision_id=? WHERE id=? AND workspace_id=? AND deleted_at IS NULL", params![rev,target,w])? == 1 {
                if enabled {
                    db.execute("INSERT OR IGNORE INTO shared_files(file_id) VALUES(?)", [&target])?;
                } else {
                    db.execute("DELETE FROM shared_files WHERE file_id=?", [&target])?;
                }
            }
        }
        Event::Rename { target, name } => {
            let extension = &name[name.rfind('.').ok_or(Error::Invalid)?..];
            db.execute(
                "UPDATE workspace_files SET display_name=?1, revision_id=?2
                 WHERE id=?3 AND workspace_id=?4 AND deleted_at IS NULL
                 AND substr(display_name,-length(?5))=?5",
                params![name, rev, target, w, extension],
            )?;
        }
        Event::Delete { target, hash } => {
            db.execute("UPDATE workspace_files SET deleted_at=datetime('now'),revision_id=? WHERE id=? AND workspace_id=? AND sha256=?",params![rev,target,w,hash])?;
            db.execute("INSERT OR REPLACE INTO local_file_state(file_id,state) SELECT id,'cleanup' FROM workspace_files WHERE id=? AND workspace_id=? AND deleted_at IS NOT NULL",params![target,w])?;
        }
        Event::Link {
            target,
            conversation,
            kind,
            selected,
        } => {
            let (table, refs, col, filter) = if kind == "file" {
                (
                    "workspace_files",
                    "conversation_file_sources",
                    "file_id",
                    " AND deleted_at IS NULL",
                )
            } else {
                ("notes", "conversation_note_sources", "note_id", "")
            };
            if !db
                .prepare(&format!(
                    "SELECT 1 FROM {table} WHERE id=? AND workspace_id=? {filter}"
                ))?
                .exists(params![target, w])?
            {
                return Ok(());
            }
            if selected {
                db.execute(&format!("INSERT OR IGNORE INTO {refs}(conversation_id,{col}) SELECT id,?1 FROM conversations WHERE id=?2 AND (workspace_id=?3 OR (?4='file' AND EXISTS(SELECT 1 FROM shared_files WHERE file_id=?1)))"),params![target,conversation,w,kind])?;
            } else {
                db.execute(
                    &format!("DELETE FROM {refs} WHERE conversation_id=? AND {col}=?"),
                    params![conversation, target],
                )?;
            }
        }
    }
    Ok(())
}
