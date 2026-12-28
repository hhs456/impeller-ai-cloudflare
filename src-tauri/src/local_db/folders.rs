use super::sync_bundle::Error;
use super::*;
use std::collections::BTreeSet;
type Reply<T> = Result<T, (u16, Value)>;

pub(super) fn valid(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 290
        && !path.chars().any(char::is_control)
        && path.split('/').all(|p| {
            p.trim() == p && !p.ends_with('.') && !p.contains(['<', '>', '"', '|', '?', '*', '\\'])
        })
        && normalize_note_path(&format!("{path}/a.md")).is_ok()
}
pub(super) fn list(db: &Connection, scope: &str) -> Reply<BTreeSet<String>> {
    let mut stmt = db
        .prepare("SELECT path FROM note_folders WHERE workspace_id=?")
        .map_err(database_error)?;
    stmt.query_map([scope], |r| r.get(0))
        .map_err(database_error)?
        .collect::<rusqlite::Result<_>>()
        .map_err(database_error)
}

#[derive(serde::Serialize, serde::Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub(super) struct Change {
    pub add: Vec<String>,
    pub remove: Vec<String>,
}
impl Change {
    pub fn empty(&self) -> bool {
        self.add.is_empty() && self.remove.is_empty()
    }
    pub fn save(
        &self,
        tx: &rusqlite::Transaction<'_>,
        scope: &str,
        group: Option<&str>,
    ) -> Reply<()> {
        if self.empty() {
            return Ok(());
        }
        let payload = json!(self);
        parse(&payload).map_err(|_| bad())?;
        apply(tx, scope, self).map_err(|_| bad())?;
        tx.execute("INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json,group_id) VALUES(?1,'folder_event',?1,?2,?3,?4,?5)",
            params![new_id("op"),scope,new_id("rev"),payload.to_string(),group]).map_err(database_error)?;
        Ok(())
    }
}

pub(super) fn parse(v: &Value) -> Result<Change, Error> {
    let c: Change = serde_json::from_value(v.clone()).map_err(|_| Error::Invalid)?;
    let mut seen = BTreeSet::new();
    if c.empty()
        || c.add.len() + c.remove.len() > 1000
        || c.add
            .iter()
            .chain(&c.remove)
            .any(|s| !valid(s) || !seen.insert(s))
    {
        return Err(Error::Invalid);
    }
    Ok(c)
}
pub(super) fn apply(tx: &rusqlite::Transaction<'_>, scope: &str, c: &Change) -> Result<(), Error> {
    if !tx
        .prepare("SELECT 1 FROM workspaces WHERE id=?")?
        .exists([scope])?
    {
        return Err(Error::Conflict);
    }
    for path in &c.remove {
        // Offline devices can independently remove the same empty path.
        // Local stale selections are rejected before reaching this point.
        tx.execute(
            "DELETE FROM note_folders WHERE workspace_id=? AND path=?",
            params![scope, path],
        )?;
    }
    for path in &c.add {
        tx.execute(
            "INSERT OR IGNORE INTO note_folders(workspace_id,path) VALUES(?,?)",
            params![scope, path],
        )?;
    }
    Ok(())
}
pub(super) fn bad() -> (u16, Value) {
    failure_value(409, "資料夾已變更、路徑無效或目的地重複，請重新選取。")
}

pub(super) fn create(db: &Connection, scope: &str, input: Value) -> Reply<Value> {
    let path = input["path"]
        .as_str()
        .filter(|p| valid(p))
        .ok_or_else(bad)?;
    let tx = db.unchecked_transaction().map_err(database_error)?;
    let existing = list(&tx, scope)?;
    let mut add = vec![];
    let mut prefix = String::new();
    for part in path.split('/') {
        if !prefix.is_empty() {
            prefix.push('/')
        }
        prefix.push_str(part);
        if !existing.contains(&prefix) {
            add.push(prefix.clone())
        }
    }
    if add.is_empty() {
        return Err(bad());
    }
    Change {
        add,
        remove: vec![],
    }
    .save(&tx, scope, None)?;
    tx.commit().map_err(database_error)?;
    Ok(json!({"ok":true}))
}

pub(super) fn under(path: &str, root: &str) -> bool {
    path == root || path.strip_prefix(root).is_some_and(|s| s.starts_with('/'))
}

// Re-read every descendant before applying a tree mutation. Never silently
// include files or explicit subfolders added since selection.
pub(super) fn selection(db: &Connection, scope: &str, input: &Value) -> Reply<Vec<String>> {
    let roots: Vec<String> =
        serde_json::from_value(input.get("folders").cloned().unwrap_or(json!([])))
            .map_err(|_| bad())?;
    if roots.is_empty() {
        return Ok(roots);
    }
    if roots.len() > 500
        || roots
            .iter()
            .any(|r| !valid(r) || roots.iter().filter(|p| under(r, p)).count() != 1)
    {
        return Err(bad());
    }
    let explicit = list(db, scope)?;
    let mut stmt = db
        .prepare("SELECT id,path FROM notes WHERE workspace_id=?")
        .map_err(database_error)?;
    let notes = stmt
        .query_map([scope], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(database_error)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(database_error)?;
    let items = input["items"].as_array().ok_or_else(bad)?;
    let expected: BTreeSet<String> =
        serde_json::from_value(input["explicit"].clone()).map_err(|_| bad())?;
    let actual: BTreeSet<_> = explicit
        .into_iter()
        .filter(|p| roots.iter().any(|r| under(p, r)))
        .collect();
    if expected != actual {
        return Err(bad());
    }
    for r in &roots {
        let mut exists = actual.iter().any(|p| under(p, r));
        for (id, path) in &notes {
            if path.starts_with(&format!("{r}/")) {
                exists = true;
                if !items.iter().any(|i| i["id"] == *id) {
                    return Err(bad());
                }
            }
        }
        if !exists {
            return Err(bad());
        }
    }
    Ok(roots)
}

#[test]
fn empty_tree_lifecycle() {
    let db = Connection::open_in_memory().unwrap();
    migrate(&db).unwrap();
    let ws = create_workspace(&db, Some(r#"{"name":"home"}"#)).unwrap();
    let scope = ws["workspace"]["id"].as_str().unwrap();
    assert!(create(&db, scope, json!({"path":"../bad"})).is_err());
    create(&db, scope, json!({"path":"a/b"})).unwrap();
    create(&db, scope, json!({"path":"c"})).unwrap();
    migrate(&db).unwrap();
    let mut op = json!({"workspaceId":scope,"folders":["a","c"],"explicit":["a","a/b","c"],"items":[],"destination":"d","action":"preview"});
    let preview = batch_move::run(&db, op.clone()).unwrap();
    op["token"] = preview["token"].clone();
    op["action"] = json!("move");
    batch_move::run(&db, op).unwrap();
    let mut rename = json!({"workspaceId":scope,"folders":["d/a"],"explicit":["d/a","d/a/b"],"items":[],"destination":"","rename":"z","action":"preview"});
    let preview = batch_move::run(&db, rename.clone()).unwrap();
    rename["token"] = preview["token"].clone();
    rename["action"] = json!("move");
    batch_move::run(&db, rename).unwrap();
    assert!(list(&db, scope).unwrap().contains("d/z/b"));
    let delete = json!({"workspaceId":scope,"folders":["d/z"],"explicit":["d/z","d/z/b"],"items":[],"action":"delete"});
    batch_notes::run(&db, delete.clone()).unwrap();
    assert_eq!(list(&db, scope).unwrap(), BTreeSet::from(["d/c".into()]));
    assert!(batch_notes::run(&db, delete).is_err());
}
