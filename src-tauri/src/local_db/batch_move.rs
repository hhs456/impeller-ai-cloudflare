use super::*;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
type Api<T> = Result<T, (u16, Value)>;

pub(super) fn project(snapshot: &Value, paths: &[(String, String)]) -> Api<Vec<Value>> {
    let raw = wiki::run_rules(
        "wiki.batchMove",
        &json!({"notes":snapshot["notes"],"paths":paths}),
    )?;
    let mut result: Value =
        serde_json::from_str(&raw).map_err(|_| failure_value(503, "無法解析 Wiki 檢查結果。"))?;
    if result["error"].is_string() {
        return Err((409, result));
    }
    result["changes"]
        .as_array_mut()
        .map(std::mem::take)
        .ok_or_else(|| failure_value(409, "無法驗證移動結果。"))
}

pub(super) fn run(db: &Connection, input: Value) -> Api<Value> {
    let bad = || failure_value(400, "請檢查目標目錄及選取的筆記。");
    let stale = || failure_value(409, "筆記已變更，請重新載入並預覽。");
    let scope = input["workspaceId"].as_str().ok_or_else(bad)?;
    let dest = input["destination"].as_str().ok_or_else(bad)?.trim();
    if dest.contains('\\') || dest.chars().any(char::is_control) {
        return Err(bad());
    }
    let prefix = if dest.is_empty() {
        String::new()
    } else {
        format!("{dest}/")
    };
    let folder = input["folder"].as_str();
    if let Some(f) = folder
        && (f.is_empty()
            || prefix
                .to_ascii_lowercase()
                .starts_with(&format!("{}/", f.to_ascii_lowercase())))
    {
        return Err(failure_value(409, "不能移入自身或子目錄。"));
    }
    let tx = db.unchecked_transaction().map_err(database_error)?;
    workspace_exists(&tx, scope)?;
    let mut roots = folders::selection(&tx, scope, &input)?;
    if let Some(f) = folder {
        if !roots.is_empty() {
            return Err(bad());
        }
        roots.push(f.to_string());
    }
    let rename = input["rename"].as_str();
    if let Some(name) = rename
        && (roots.len() != 1 || name.contains('/') || !folders::valid(name))
    {
        return Err(bad());
    }
    let existing = folders::list(&tx, scope)?;
    let mut patch = folders::Change::default();
    let mut mapping = vec![];
    let mut destinations = HashSet::new();
    for root in &roots {
        let target = if let Some(name) = rename {
            format!(
                "{}{name}",
                root.rsplit_once('/')
                    .map(|(dir, _)| format!("{dir}/"))
                    .unwrap_or_default()
            )
        } else {
            format!("{prefix}{}", root.rsplit('/').next().unwrap())
        };
        if !folders::valid(&target)
            || !destinations.insert(target.to_ascii_lowercase())
            || (target != *root
                && roots
                    .iter()
                    .any(|r| folders::under(&target.to_ascii_lowercase(), &r.to_ascii_lowercase())))
        {
            return Err(folders::bad());
        }
        if target != *root {
            if existing.iter().any(|p| folders::under(p, &target)) {
                return Err(folders::bad());
            }
            for old in existing.iter().filter(|p| folders::under(p, root)) {
                patch.remove.push(old.clone());
                patch.add.push(format!("{target}{}", &old[root.len()..]));
            }
        }
        mapping.push((root, target));
    }
    if !patch.empty() {
        folders::parse(&json!(patch)).map_err(|_| folders::bad())?;
    }
    // Empty folders need no Markdown parsing, even in large workspaces.
    let snapshot = if !patch.empty() && input["items"].as_array().is_some_and(Vec::is_empty) {
        let mut stmt = tx
            .prepare("SELECT path FROM notes WHERE workspace_id=?")
            .map_err(database_error)?;
        let rows = stmt
            .query_map([scope], |r| r.get::<_, String>(0))
            .map_err(database_error)?;
        for row in rows {
            let path = row.map_err(database_error)?;
            if mapping.iter().any(|(from, to)| {
                path.starts_with(&format!("{from}/")) || path.starts_with(&format!("{to}/"))
            }) {
                return Err(folders::bad());
            }
        }
        json!({"notes":[]})
    } else {
        wiki::wiki_snapshot(&tx, scope)?
    };
    let notes = snapshot["notes"].as_array().ok_or_else(bad)?;
    let mut selected = HashMap::new();
    for row in input["items"].as_array().ok_or_else(bad)? {
        if selected
            .insert(
                row["id"].as_str().ok_or_else(bad)?,
                row["version"].as_i64().ok_or_else(bad)?,
            )
            .is_some()
        {
            return Err(bad());
        }
    }
    if selected.is_empty() && patch.empty() {
        return Err(bad());
    }
    let mut paths = vec![];
    let mut occupied = HashSet::new();
    let mut originals = HashMap::new();
    let mut skipped = 0;
    let mut unchanged = vec![];
    for n in notes {
        let id = n["id"].as_str().ok_or_else(bad)?;
        let old = n["path"].as_str().ok_or_else(bad)?;
        originals.insert(id, old);
        if mapping
            .iter()
            .any(|(root, target)| *root != target && old.starts_with(&format!("{target}/")))
        {
            return Err(folders::bad());
        }
        let chosen = selected.remove(id);
        if let Some(f) = folder
            && old.starts_with(&format!("{f}/")) != chosen.is_some()
        {
            return Err(stale());
        }
        let mut path = old.to_string();
        if let Some(version) = chosen {
            if n["version"] != version {
                return Err(stale());
            }
            let source = mapping
                .iter()
                .find(|(r, _)| old.starts_with(&format!("{r}/")));
            if rename.is_some() && source.is_none() {
                return Err(bad());
            }
            let next = match source {
                Some((root, target)) => format!("{target}{}", &old[root.len()..]),
                None => format!("{prefix}{}", old.rsplit('/').next().ok_or_else(bad)?),
            };
            path = normalize_note_path(&next)?;
            if path != old {
                paths.push((id.to_owned(), path.clone()))
            } else {
                skipped += 1;
                unchanged.push((id, old))
            }
        }
        if !occupied.insert(path.to_ascii_lowercase()) {
            return Err(failure_value(409, &format!("目的地有同名筆記：{path}")));
        }
    }
    if !selected.is_empty() {
        return Err(stale());
    }
    if paths.is_empty() && patch.empty() {
        return Err(failure_value(409, "選取的筆記已在目的地。"));
    }
    let changes = if paths.is_empty() {
        vec![]
    } else {
        project(&snapshot, &paths)?
    };
    let token = format!(
        "{:x}",
        Sha256::digest(json!([scope, snapshot, paths, changes, patch]).to_string())
    );
    let mut preview = vec![];
    for item in &changes {
        let id = item["id"].as_str().ok_or_else(bad)?;
        preview.push(
            json!({"id":id,"from":originals.get(id),"to":item["path"],"links":item["links"]}),
        );
    }
    for (id, path) in unchanged {
        if !preview.iter().any(|r| r["id"] == id) {
            preview.push(json!({"id":id,"from":path,"to":path,"links":0}));
        }
    }
    let mut result = json!({"folders":mapping,"token":token,"items":preview,"moved":paths.len(),"skipped":skipped});
    if input["action"] == "preview" {
        return Ok(result);
    }
    if input["action"] != "move" || input["token"] != token {
        return Err(stale());
    }
    let group = new_id("batchmove");
    for row in changes {
        let id = row["id"].as_str().ok_or_else(bad)?;
        notes::update_group(&tx, id, &row, &group)?;
    }
    if paths.is_empty() {
        patch.save(&tx, scope, None)?;
        tx.commit().map_err(database_error)?;
        return Ok(result);
    }
    patch.save(&tx, scope, Some(&group))?;
    let size: i64 = tx
        .query_row(
            "SELECT sum(length(cast(payload_json as blob))) FROM sync_outbox WHERE group_id=?",
            [group],
            |r| r.get(0),
        )
        .map_err(database_error)?;
    if size > 48 * 1024 * 1024 {
        return Err(failure_value(409, "移動超過同步容量，請分批操作。"));
    }
    tx.commit().map_err(database_error)?;
    result["indexWarning"] = json!(indexes::maintain(db, scope, false).is_err());
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn batch_move_conflicts_and_root() {
        let db = Connection::open_in_memory().unwrap();
        migrate(&db).unwrap();
        let ws = create_workspace(&db, Some(r#"{"name":"test"}"#)).unwrap();
        let scope = &ws["workspace"]["id"];
        let mut ids = vec![];
        for path in ["甲/x.md", "乙/X.md", "根.md", "甲/子/卡片.md"] {
            let n = create_note(
                &db,
                Some(&json!({"workspaceId":scope,"path":path,"body":"short"}).to_string()),
            )
            .unwrap();
            ids.push(json!({"id":n["note"]["id"],"version":1}));
        }
        let preview = |dest: &str, items: Vec<Value>| json!({"action":"preview","workspaceId":scope,"destination":dest,"items":items});
        for bad in [
            preview("封存", ids[..2].to_vec()),
            preview("乙", vec![ids[0].clone()]),
            preview("..", vec![ids[0].clone()]),
            preview("", vec![ids[2].clone()]),
            preview("封存", vec![ids[0].clone(), ids[0].clone()]),
            preview("封存", vec![json!({"id":"wrong","version":1})]),
        ] {
            assert!(run(&db, bad).is_err());
        }
        let mut folder = preview("甲/子", vec![ids[0].clone(), ids[3].clone()]);
        folder["folder"] = json!("甲");
        assert!(run(&db, folder).is_err());
        let mut input = preview("", ids[2..].to_vec());
        let p = run(&db, input.clone()).unwrap();
        assert_eq!(p["skipped"], 1);
        assert_eq!(p["moved"], 1);
        assert_eq!(p["items"].as_array().unwrap().len(), 2);
        input["action"] = json!("move");
        input["token"] = p["token"].clone();
        db.execute("UPDATE notes SET version=version+1 WHERE path='根.md'", [])
            .unwrap();
        assert!(run(&db, input).is_err());
        assert_eq!(
            db.query_row("SELECT count(*) FROM note_history", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
}
