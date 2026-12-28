use super::{database_error, failure_value, notes};
use rusqlite::{Connection, OptionalExtension, Result, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

fn digest(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
fn invalid() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}

// A reverse splice uses byte offsets only at validated UTF-8 boundaries.
pub(super) fn splice<'a>(old: &'a str, new: &str) -> (usize, usize, &'a str) {
    let start = old
        .chars()
        .zip(new.chars())
        .take_while(|(a, b)| a == b)
        .map(|(c, _)| c.len_utf8())
        .sum::<usize>();
    let end = old[start..]
        .chars()
        .rev()
        .zip(new[start..].chars().rev())
        .take_while(|(a, b)| a == b)
        .map(|(c, _)| c.len_utf8())
        .sum::<usize>();
    (start, end, &old[start..old.len() - end])
}

pub(crate) fn read(db: &Connection, note: &str, id: i64) -> Result<String> {
    fn expand(db: &Connection, note: &str, id: i64, depth: u8) -> Result<String> {
        if depth > 9 {
            return Err(invalid());
        }
        let (mut body,hash,base,patch)=db.query_row(
            "SELECT body,checksum,base,patch FROM note_history LEFT JOIN history_meta ON entry=id WHERE id=? AND note_id=?",
            params![id,note],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,Option<i64>>(2)?,r.get::<_,Option<String>>(3)?)))?;
        if let Some(next) = base {
            if next <= id || !body.is_empty() {
                return Err(invalid());
            }
            let source = expand(db, note, next, depth + 1)?;
            let (a, b, text): (usize, usize, String) =
                serde_json::from_str(&patch.ok_or_else(invalid)?).map_err(|_| invalid())?;
            let last = source
                .len()
                .checked_sub(b)
                .filter(|i| *i >= a)
                .ok_or_else(invalid)?;
            body.push_str(source.get(..a).ok_or_else(invalid)?);
            body.push_str(&text);
            body.push_str(source.get(last..).ok_or_else(invalid)?);
        }
        if hash.is_some_and(|h| h != digest(&body)) {
            return Err(invalid());
        }
        Ok(body)
    }
    expand(db, note, id, 0)
}

// Myers edit distance, bounded at the absolute importance threshold.
fn important(old: &str, new: &str) -> Option<&'static str> {
    if old == new {
        return None;
    }
    if new.trim().is_empty() {
        return Some("清空");
    }
    let total = old.chars().count();
    let (a, b, mid) = splice(old, new);
    let x: Vec<_> = mid.chars().collect();
    let y: Vec<_> = new[a..new.len() - b].chars().collect();
    let (n, m) = (x.len() as isize, y.len() as isize);
    let mut v = vec![0isize; 4003];
    if (n - m).abs() >= 2000 {
        return Some("大量變更");
    }
    for d in 0isize..2000 {
        for k in (-d..=d).step_by(2) {
            let j = (2001 + k) as usize;
            let mut i = if k == -d || (k != d && v[j - 1] < v[j + 1]) {
                v[j + 1]
            } else {
                v[j - 1] + 1
            };
            while i < n && i - k < m && x[i as usize] == y[(i - k) as usize] {
                i += 1
            }
            v[j] = i;
            if i >= n && i - k >= m {
                let removed = ((d + n - m) / 2) as usize;
                let added = d as usize - removed;
                return if total > 0 && removed * 10 >= total * 3 {
                    Some("大量刪除")
                } else if total > 0 && removed.max(added) * 10 >= total * 4 {
                    Some("大幅改寫")
                } else {
                    None
                };
            }
        }
    }
    Some("大量變更")
}

fn encode(
    db: &Connection,
    id: i64,
    note: &str,
    body: &str,
    base: Option<(i64, &str)>,
    reason: Option<&str>,
) -> Result<()> {
    let delta = base.and_then(|(next, s)| {
        let p = json!(splice(body, s)).to_string();
        (p.len() < body.len()).then_some((next, p))
    });
    let (next, p) = delta.map_or((None, None), |(n, p)| (Some(n), Some(p)));
    db.execute("INSERT INTO history_meta(entry,checksum,base,patch,important) VALUES(?,?,?,?,?)
        ON CONFLICT(entry) DO UPDATE SET checksum=excluded.checksum,base=excluded.base,patch=excluded.patch,
        important=coalesce(history_meta.important,excluded.important)",params![id,digest(body),next,p,reason])?;
    db.execute(
        "UPDATE note_history SET body=? WHERE id=?",
        params![if next.is_some() { "" } else { body }, id],
    )?;
    if read(db, note, id)? != body {
        return Err(invalid());
    }
    Ok(())
}

// Keep the newest preimage independent of the live note and of pending uploads.
pub(super) fn saved(
    db: &Connection,
    note: &str,
    revision: &str,
    new: &str,
    restore: bool,
) -> Result<()> {
    let mut q = db.prepare(
        "SELECT id,revision_id,version FROM note_history WHERE note_id=? ORDER BY id DESC LIMIT 2",
    )?;
    let rows = q
        .query_map([note], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>>>()?;
    let Some((id, rev, version)) = rows.first() else {
        return Ok(());
    };
    if rev != revision {
        return Ok(());
    }
    let body = read(db, note, *id)?;
    encode(
        db,
        *id,
        note,
        &body,
        None,
        if restore {
            Some("還原前")
        } else {
            important(&body, new)
        },
    )?;
    if let Some((prev, _, v)) = rows.get(1)
        && v % 10 != 0
        && v.checked_add(1) == Some(*version)
    {
        let old = read(db, note, *prev)?;
        encode(
            db,
            *prev,
            note,
            &old,
            Some((*id, &body)),
            important(&old, &body),
        )?;
    }
    Ok(())
}

fn maintain(db: &Connection, note: &str, limit: usize, confirm: Option<&str>) -> Result<Value> {
    let mut stmt=db.prepare("SELECT id,version,revision_id,strftime('%Y-%m',coalesce(saved,(SELECT recorded_at FROM note_history prev WHERE prev.note_id=h.note_id AND prev.id<h.id AND prev.version=h.version-1 ORDER BY prev.id DESC LIMIT 1),recorded_at),'+8 hours'),
        coalesce(pinned,0),important,length(cast(body as blob))+coalesce(length(cast(patch as blob)),0),
        EXISTS(SELECT 1 FROM sync_outbox WHERE resource_type='note' AND resource_id=note_id AND base_revision_id=revision_id)
        FROM note_history h LEFT JOIN history_meta ON entry=id WHERE note_id=? ORDER BY id DESC")?;
    let rows = stmt
        .query_map([note], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, bool>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, bool>(7)?,
            ))
        })?
        .collect::<Result<Vec<_>>>()?;
    let mut months = HashSet::new();
    let mut current_month = db
        .query_row(
            "SELECT strftime('%Y-%m',updated_at,'+8 hours') FROM notes WHERE id=?",
            [note],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    let mut keep = HashSet::new();
    let mut marked = 0;
    let mut reasons = std::collections::HashMap::new();
    let mut bytes = 0;
    let mut reclaim = 0;
    let mut monthly = vec![];
    let mut hash = Sha256::new();
    hash.update(format!("{note}:{limit}"));
    let mut live = db
        .query_row("SELECT body FROM notes WHERE id=?", [note], |r| {
            r.get::<_, String>(0)
        })
        .optional()?;
    if let Some(s) = &live {
        hash.update(digest(s))
    }
    for (pos, row) in rows.iter().enumerate() {
        let (id, _, _, month, pin, reason, size, pending) = row;
        let old = read(db, note, *id)?;
        // A gap after pruning is not one edit. Never classify non-adjacent revisions.
        let contiguous = pos == 0 || row.1.checked_add(1) == Some(rows[pos - 1].1);
        let tag = reason.as_deref().or_else(|| {
            if contiguous {
                live.as_deref().and_then(|s| important(&old, s))
            } else {
                None
            }
        });
        hash.update(format!("{row:?}{}", digest(&old)));
        bytes += size;
        if let Some(label) = tag {
            reasons.insert(*id, label.to_owned());
        }
        if pos == 0
            && live.as_ref().is_some_and(|s| s != &old)
            && let Some(month) = current_month.take()
        {
            months.insert(month);
        }
        let changed = if let Some(prev) = rows.get(pos + 1) {
            read(db, note, prev.0)? != old
        } else {
            true
        };
        let representative = changed && month.as_ref().is_none_or(|m| months.insert(m.clone()));
        if representative {
            monthly.push(id.to_string())
        }
        let priority = tag.is_some() && !*pin && pos >= limit && marked < 20;
        if priority {
            marked += 1
        }
        if pos < limit || *pin || *pending || priority || representative {
            keep.insert(*id);
        } else {
            reclaim += size
        }
        hash.update([u8::from(keep.contains(id))]);
        live = Some(old);
    }
    let token = format!("{:x}", hash.finalize());
    let count = rows.len() - keep.len();
    if let Some(value) = confirm {
        if value != token {
            return Err(invalid());
        }
        // Oldest first: materialize surviving dependants before removing their bases.
        for (id, ..) in rows.iter().rev() {
            if keep.contains(id) {
                let body = read(db, note, *id)?;
                encode(db, *id, note, &body, None, None)?;
            } else {
                db.execute("DELETE FROM history_meta WHERE entry=?", [id])?;
                db.execute("DELETE FROM note_history WHERE id=?", [id])?;
            }
        }
        let mut next = None;
        for (id, version, _, _, _, _, _, _) in &rows {
            if !keep.contains(id) {
                continue;
            }
            let body = read(db, note, *id)?;
            let base = next.as_ref().and_then(|(i, s, v)| {
                if version.checked_add(1) == Some(*v) {
                    Some((*i, String::as_str(s)))
                } else {
                    None
                }
            });
            encode(
                db,
                *id,
                note,
                &body,
                if version % 10 != 0 { base } else { None },
                reasons.get(id).map(String::as_str),
            )?;
            next = Some((*id, body, *version));
        }
    }
    Ok(
        json!({"total":rows.len(),"bytes":bytes,"count":count,"estimate":reclaim,"token":token,"monthly":monthly}),
    )
}

pub(super) fn action(
    db: &Connection,
    note: &str,
    input: Value,
) -> std::result::Result<Value, (u16, Value)> {
    let tx = db.unchecked_transaction().map_err(database_error)?;
    let current = notes::note_row(&tx, note)?.ok_or_else(|| failure_value(404, "找不到筆記。"))?;
    let op = input["action"].as_str().unwrap_or_default();
    if matches!(op, "plan" | "clean") {
        let limit = match input["limit"].as_u64() {
            Some(0) => usize::MAX,
            Some(n @ (10 | 30 | 50 | 100)) => n as usize,
            _ => return Err(failure_value(400, "保留數量無效。")),
        };
        let token = if op == "clean" {
            Some(
                input["token"]
                    .as_str()
                    .ok_or_else(|| failure_value(400, "請先預覽。"))?,
            )
        } else {
            None
        };
        let out = maintain(&tx, note, limit, token)
            .map_err(|_| failure_value(409, "歷史已變更或驗證失敗，請重新預覽。"))?;
        tx.commit().map_err(database_error)?;
        return Ok(out);
    }
    let id = input["id"]
        .as_str()
        .and_then(|s| s.parse::<i64>().ok())
        .ok_or_else(|| failure_value(400, "歷史編號無效。"))?;
    let (path, rev) = tx
        .query_row(
            "SELECT path,revision_id FROM note_history WHERE note_id=? AND id=? AND workspace_id=?",
            params![note, id, current.workspace_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .map_err(|_| failure_value(404, "找不到此版本。"))?;
    let body = read(&tx, note, id).map_err(|_| failure_value(409, "歷史版本完整性驗證失敗。"))?;
    let token = digest(&json!([id, rev, path, body, current.revision_id]).to_string());
    if op == "preview" {
        return Ok(
            json!({"body":body,"current":current.value["body"],"token":token,"version":current.version}),
        );
    }
    if input["token"] != token {
        return Err(failure_value(409, "筆記或歷史已變更，請重新預覽。"));
    }
    let out = match op {
        "pin" => {
            let pin = input["pinned"]
                .as_bool()
                .ok_or_else(|| failure_value(400, "釘選狀態無效。"))?;
            tx.execute("INSERT INTO history_meta(entry,pinned) VALUES(?,?) ON CONFLICT(entry) DO UPDATE SET pinned=excluded.pinned",params![id,pin]).map_err(database_error)?;
            let event=tx.query_row("SELECT title,version,recorded_at,saved,important,action FROM note_history JOIN history_meta ON id=entry WHERE id=?",[id],
                |r|Ok(Pin{note:note.to_owned(),revision:rev,pinned:pin,path,title:r.get(0)?,body,version:r.get(1)?,recorded_at:r.get(2)?,saved:r.get(3)?,important:r.get(4)?,action:r.get(5)?})).map_err(database_error)?;
            let payload = json!(event);
            pin_data(&payload).map_err(|_| failure_value(409, "此版本的紀錄格式無法同步。"))?;
            tx.execute("INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json) VALUES(?1,'history_pin',?1,?2,?3,?4)",
                params![super::new_id("op"),current.workspace_id,super::new_id("rev"),payload.to_string()]).map_err(database_error)?;
            json!({"pinned":pin})
        }
        "restore" => {
            if input["version"] != current.version {
                return Err(failure_value(409, "請先重新載入筆記。"));
            }
            let target = if input["restorePath"] == true {
                path
            } else {
                current.path
            };
            if target == current.value["path"] && body == current.value["body"] {
                return Err(failure_value(409, "內容及路徑相同。"));
            }
            notes::update_in(
                &tx,
                note,
                json!({"version":current.version,"path":target,"body":body}),
                true,
            )?
        }
        _ => return Err(failure_value(400, "歷史操作無效。")),
    };
    tx.commit().map_err(database_error)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_db::{create_note, create_workspace, migration};
    #[test]
    fn history_thresholds() {
        assert_eq!(important("甲乙丙丁戊", "甲乙丙丁戊己庚"), Some("大幅改寫"));
        assert_eq!(important("abcdefghij", "abcdefg"), Some("大量刪除"));
        assert_eq!(important("abcdefghij", "AbcdefghiJ"), None);
        assert_eq!(important("甲", ""), Some("清空"));
        assert_eq!(important("", "短卡"), None);
        assert_eq!(important("", "字".repeat(2000).as_str()), Some("大量變更"));
    }
    #[test]
    fn history_roundtrip_cleanup_restore() -> Result<()> {
        let db = Connection::open_in_memory()?;
        migration::migrate(&db)?;
        let ws = create_workspace(&db, Some(r#"{"name":"test"}"#)).unwrap();
        let body = |v| format!("卡片 {} {v} 🦀", "字".repeat(90));
        let created = create_note(
            &db,
            Some(
                &json!({"workspaceId":ws["workspace"]["id"],"path":"a.md","body":body(1)})
                    .to_string(),
            ),
        )
        .unwrap();
        let n = created["note"]["id"].as_str().unwrap();
        for v in 1..=35 {
            notes::update_note(
                &db,
                n,
                Some(&json!({"version":v,"body":body(v+1)}).to_string()),
            )
            .unwrap();
        }
        assert!(
            db.query_row(
                "SELECT count(*) FROM history_meta WHERE base IS NOT NULL",
                [],
                |r| r.get::<_, i64>(0)
            )? > 25
        );
        let started = std::time::Instant::now();
        for v in 1..=35 {
            assert_eq!(read(&db, n, v)?, body(v))
        }
        let elapsed = started.elapsed();
        let stats = workspace(
            &db,
            ws["workspace"]["id"].as_str().unwrap(),
            json!({"limit":30,"action":"plan"}),
        )
        .unwrap();
        let raw: usize = (1..=35).map(|v| body(v).len()).sum();
        eprintln!(
            "35 versions: {raw} bytes -> {} bytes, read+verify {elapsed:?}",
            stats["bytes"]
        );
        assert!(stats["bytes"].as_u64().unwrap() < raw as u64 / 2);
        assert_eq!(stats["count"], 0);
        let p = action(&db, n, json!({"action":"preview","id":"1"})).unwrap();
        action(
            &db,
            n,
            json!({"action":"pin","id":"1","token":p["token"],"pinned":true}),
        )
        .unwrap();
        db.execute("DELETE FROM sync_outbox", [])?;
        db.execute(
            "UPDATE history_meta SET saved='2025-01-01T01:00:00Z' WHERE entry<=3",
            [],
        )?;
        let plan = action(&db, n, json!({"action":"plan","limit":30})).unwrap();
        assert_eq!(plan["count"], 3);
        assert!(plan["monthly"].as_array().unwrap().contains(&json!("3")));
        let before = workspace(
            &db,
            ws["workspace"]["id"].as_str().unwrap(),
            json!({"limit":30}),
        )
        .unwrap();
        assert_eq!(before["count"], 3);
        assert!(
            workspace(
                &db,
                ws["workspace"]["id"].as_str().unwrap(),
                json!({"limit":30,"action":"clean","token":"stale"})
            )
            .is_err()
        );
        action(
            &db,
            n,
            json!({"action":"clean","limit":30,"token":plan["token"]}),
        )
        .unwrap();
        for v in [1, 3, 6, 15, 19, 35] {
            assert_eq!(read(&db, n, v)?, body(v))
        }
        let args = json!({"action":"restore","id":"1","token":p["token"],"version":36});
        let restored = action(&db, n, args.clone()).unwrap();
        assert_eq!(restored["note"]["body"], body(1));
        assert_eq!(restored["note"]["version"], 37);
        assert!(action(&db, n, args).is_err());
        db.execute(
            "UPDATE history_meta SET checksum='invalid' WHERE entry=6",
            [],
        )?;
        assert!(read(&db, n, 6).is_err());
        Ok(())
    }
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Pin {
    note: String,
    revision: String,
    pinned: bool,
    path: String,
    title: String,
    body: String,
    version: i64,
    recorded_at: String,
    saved: Option<String>,
    important: Option<String>,
    action: String,
}
pub(super) fn pin_data(v: &Value) -> std::result::Result<Pin, super::sync_bundle::Error> {
    use super::sync_bundle::Error;
    let p: Pin = serde_json::from_value(v.clone()).map_err(|_| Error::Invalid)?;
    if p.note.trim().is_empty()
        || p.revision.trim().is_empty()
        || p.version < 1
        || !matches!(p.action.as_str(), "update" | "delete")
        || notes::validate_snapshot_path(&p.path).is_err()
        || p.recorded_at.len() != 24
        || p.important.as_ref().is_some_and(|s| s.len() > 128)
    {
        return Err(Error::Invalid);
    }
    Ok(p)
}
pub(super) fn apply_pin(
    db: &Connection,
    scope: &str,
    v: &Value,
) -> std::result::Result<(), super::sync_bundle::Error> {
    use super::sync_bundle::Error;
    let p = pin_data(v)?;
    if db.prepare("SELECT 1 FROM sync_outbox WHERE resource_type='history_pin' AND scope_id=? AND json_extract(payload_json,'$.note')=? AND json_extract(payload_json,'$.revision')=?")?
        .exists(params![scope,p.note,p.revision])?{return Ok(())}
    let found=db.query_row("SELECT id FROM note_history WHERE workspace_id=? AND note_id=? AND revision_id=? ORDER BY id DESC LIMIT 1",
        params![scope,p.note,p.revision],|r|r.get::<_,i64>(0)).optional()?;
    let id = if let Some(id) = found {
        if read(db, &p.note, id)? != p.body {
            return Err(Error::Invalid);
        }
        id
    } else if p.pinned {
        db.execute("INSERT INTO note_history(note_id,workspace_id,revision_id,path,title,body,version,recorded_at,action) VALUES(?,?,?,?,?,?,?,?,?)",
            params![p.note,scope,p.revision,p.path,p.title,p.body,p.version,p.recorded_at,p.action])?;
        db.last_insert_rowid()
    } else {
        return Ok(());
    };
    db.execute("INSERT INTO history_meta(entry,pinned,saved,important,checksum) VALUES(?,?,?,?,?) ON CONFLICT(entry) DO UPDATE SET pinned=excluded.pinned",
        params![id,p.pinned,p.saved,p.important,digest(&p.body)])?;
    Ok(())
}

pub(super) fn workspace(
    db: &Connection,
    scope: &str,
    input: Value,
) -> std::result::Result<Value, (u16, Value)> {
    let limit = match input["limit"].as_u64() {
        Some(0) => usize::MAX,
        Some(n @ (10 | 30 | 50 | 100)) => n as usize,
        _ => return Err(failure_value(400, "保留數量無效。")),
    };
    let tx = db.unchecked_transaction().map_err(database_error)?;
    let ids=tx.prepare("SELECT DISTINCT note_id FROM note_history h WHERE workspace_id=? AND NOT EXISTS(SELECT 1 FROM note_history x WHERE x.note_id=h.note_id AND x.workspace_id<>h.workspace_id) ORDER BY note_id")
        .map_err(database_error)?.query_map([scope],|r|r.get::<_,String>(0)).map_err(database_error)?.collect::<Result<Vec<_>>>().map_err(database_error)?;
    let mut hash = Sha256::new();
    hash.update(format!("{scope}:{limit}"));
    let mut plans = vec![];
    let (mut count, mut total, mut estimate, mut bytes) = (0i64, 0i64, 0i64, 0i64);
    for id in ids {
        let plan = maintain(&tx, &id, limit, None).map_err(database_error)?;
        hash.update(plan["token"].as_str().unwrap());
        count += plan["count"].as_i64().unwrap();
        total += plan["total"].as_i64().unwrap();
        estimate += plan["estimate"].as_i64().unwrap();
        bytes += plan["bytes"].as_i64().unwrap();
        plans.push((id, plan));
    }
    let token = format!("{:x}", hash.finalize());
    if input["action"] == "clean" {
        if input["token"] != token {
            return Err(failure_value(409, "歷史已變更，請重新預覽。"));
        }
        for (id, p) in plans {
            maintain(&tx, &id, limit, p["token"].as_str()).map_err(database_error)?;
        }
        tx.commit().map_err(database_error)?;
    }
    Ok(json!({"total":total,"count":count,"bytes":bytes,"estimate":estimate,"token":token}))
}
