use super::{database_error, failure_value, tags, wiki, workspace_exists};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

type Reply = Result<Value, (u16, Value)>;

// Disposable cache. Keep deleted sources until the next pass so deletion also
// invalidates other notes' resolutions (e.g. an ambiguous title becomes unique).
fn status(db: &Connection, scope: &str) -> Reply {
    workspace_exists(db, scope)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS local_wiki_sources(
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        source TEXT NOT NULL, revision TEXT NOT NULL, version INTEGER NOT NULL,
        document TEXT NOT NULL, targets TEXT NOT NULL,
        PRIMARY KEY(workspace_id,source))",
    )
    .map_err(database_error)?;
    let mut state = tags::tag_index_state(db, scope)?;
    let (stored, current): (i64, i64) = db
        .query_row(
            "SELECT count(*), count(n.id) FROM local_wiki_sources w LEFT JOIN notes n
         ON n.workspace_id=w.workspace_id AND n.id=w.source AND n.version=w.version
         AND n.revision_id=w.revision WHERE w.workspace_id=?1",
            [scope],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(database_error)?;
    let ready = stored == current && state["noteTotal"] == current;
    state["wiki"] = json!(current);
    state["wikiReady"] = json!(ready);
    if !ready {
        state["status"] = json!("pending");
    }
    Ok(state)
}

pub(super) fn maintain(db: &Connection, scope: &str, force: bool) -> Reply {
    update(
        db,
        scope,
        if force {
            tags::IndexMode::Rebuild
        } else {
            tags::IndexMode::Repair
        },
    )
}

pub(super) fn update(db: &Connection, scope: &str, mode: tags::IndexMode<'_>) -> Reply {
    let ids = match mode {
        tags::IndexMode::Selected(ids) => Some(ids),
        _ => None,
    };
    let force = mode == tags::IndexMode::Rebuild;
    let state = status(db, scope)?;
    if ids.is_none() && !force && state["status"] == "ready" {
        return Ok(state);
    }
    let mut snapshot = wiki::wiki_snapshot(db, scope)?;
    snapshot["tagPages"] = tags::tag_pages_snapshot(db, scope)?["tagPages"].take();
    let mut cached = json!({});
    if !force {
        let mut stmt = db
            .prepare(
                "SELECT source,document FROM local_wiki_sources w JOIN notes n
            ON n.workspace_id=w.workspace_id AND n.id=w.source AND n.version=w.version
            AND n.revision_id=w.revision WHERE w.workspace_id=?1",
            )
            .map_err(database_error)?;
        let mut rows = stmt.query([scope]).map_err(database_error)?;
        while let Some(row) = rows.next().map_err(database_error)? {
            let id: String = row.get(0).map_err(database_error)?;
            if ids.is_some_and(|set|set.contains(id.as_str())) {continue;}
            let doc: String = row.get(1).map_err(database_error)?;
            if let Ok(value) = serde_json::from_str::<Value>(&doc) {
                cached[id] = value;
            }
        }
    }
    snapshot["cached"] = cached;
    let invalid = || failure_value(503, "無法建立本機索引。");
    let mut payload: Value =
        serde_json::from_str(&wiki::run_rules("wiki.localIndexes", &snapshot)?)
            .map_err(|_| invalid())?;
    let sources = payload["wiki"].take();
    // Hold the store lock throughout. Each cache can be retried independently.
    tags::write_index(db, scope, payload, mode)?;
    if ids.is_some() || force || state["wikiReady"] != true {
        let tx = db.unchecked_transaction().map_err(database_error)?;
        tx.execute(
            "DELETE FROM local_wiki_sources WHERE workspace_id=?1 AND source NOT IN
            (SELECT id FROM notes WHERE workspace_id=?1)",
            [scope],
        )
        .map_err(database_error)?;
        for row in sources.as_array().ok_or_else(invalid)? {
            tx.execute("INSERT INTO local_wiki_sources(workspace_id,source,revision,version,document,targets)
                SELECT workspace_id,id,revision_id,version,?3,?4 FROM notes WHERE workspace_id=?1 AND id=?2
                ON CONFLICT(workspace_id,source) DO UPDATE SET revision=excluded.revision,
                  version=excluded.version, document=excluded.document, targets=excluded.targets
                WHERE revision<>excluded.revision OR version<>excluded.version
                  OR targets<>excluded.targets OR document<>excluded.document",
                params![scope,row["id"].as_str().ok_or_else(invalid)?,row["document"].to_string(),
                    row["targets"].to_string()]).map_err(database_error)?;
        }
        tx.commit().map_err(database_error)?;
    }
    status(db, scope)
}

pub(super) fn backlinks(db: &Connection, id: &str) -> Reply {
    let note = super::get_note(db, id)?;
    let scope = note["workspace_id"]
        .as_str()
        .ok_or_else(|| failure_value(404, "找不到筆記。"))?;
    maintain(db, scope, false)?;
    let mut stmt = db
        .prepare(
            "SELECT n.id,n.path,n.title FROM local_wiki_sources w JOIN notes n
        ON n.id=w.source AND n.workspace_id=w.workspace_id WHERE w.workspace_id=?1
        AND EXISTS(SELECT 1 FROM json_each(w.targets) WHERE value=?2)
        ORDER BY n.path COLLATE NOCASE,n.path,n.id",
        )
        .map_err(database_error)?;
    let rows = stmt
        .query_map(params![scope, id], |r| {
            Ok(json!({"id":r.get::<_,String>(0)?,
        "path":r.get::<_,String>(1)?,"title":r.get::<_,String>(2)?}))
        })
        .map_err(database_error)?;
    Ok(json!({"backlinks":rows.collect::<Result<Vec<_>,_>>().map_err(database_error)?}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_db::LocalStore;
    use std::path::Path;

    #[test]
    fn local_indexes_recover_and_resolve_without_sync_writes() {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let w = store.request("/api/workspaces", "POST", Some(r#"{"name":"Test"}"#));
        let scope = w.body["workspace"]["id"].as_str().unwrap();
        let create = |path: &str, body: &str| {
            let r = store.request(
                "/api/notes",
                "POST",
                Some(&json!({"workspaceId":scope,"path":path,"body":body}).to_string()),
            );
            r.body["note"]["id"].as_str().unwrap().to_owned()
        };
        let source = create("source.md", "[[別名]] [[別名]] #未建");
        let path = format!("/api/workspaces/{scope}/indexes");
        assert_eq!(store.request(&path, "GET", None).body["notes"], 1);
        let target = create("target.md", "---\naliases: [別名]\n---\n正文");
        let saved = store.ui_request(
            "/api/notes",
            "POST",
            Some(
                &json!({
                    "workspaceId":scope,"path":"edit.md","body":"#Local"
                })
                .to_string(),
            ),
            false,
        );
        assert_eq!(saved.status, 200);
        let db = store.connection.lock().unwrap();
        let counts = || {
            db.query_row(
                "SELECT (SELECT count(*) FROM sync_outbox), (SELECT count(*) FROM tag_pages)",
                [],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
            )
            .unwrap()
        };
        let before = counts();
        assert_eq!(before.1, 1);
        assert_eq!(
            backlinks(&db, &target).unwrap()["backlinks"][0]["id"],
            source
        );
        db.execute_batch("DELETE FROM local_wiki_sources; DELETE FROM note_tag_index; DELETE FROM tag_page_tag_index;")
            .unwrap();
        let repaired = maintain(&db, scope, false).unwrap();
        assert_eq!(repaired["wiki"], 3);
        assert_eq!(repaired["pages"], 1);
        assert_eq!(maintain(&db, scope, true).unwrap()["status"], "ready");
        assert_eq!(counts(), before);
        db.execute(
            "UPDATE notes SET body='',revision_id='other' WHERE id=?1",
            [&target],
        )
        .unwrap();
        assert_eq!(backlinks(&db, &target).unwrap()["backlinks"], json!([]));
        db.execute("DELETE FROM notes WHERE id=?1", [&source])
            .unwrap();
        assert_eq!(maintain(&db, scope, false).unwrap()["wiki"], 2);
    }

    #[test]
    fn local_indexes_fts_probe() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE VIRTUAL TABLE probe USING fts5(body,tokenize='trigram');
            INSERT INTO probe VALUES('離線繁體中文搜尋 abcXYZ');",
        )
        .unwrap();
        for (q, expected) in [("中", 0), ("中文", 0), ("體中文", 1), ("bCx", 1)] {
            let result: (i64, i64) = db
                .query_row(
                    "SELECT (SELECT count(*) FROM probe WHERE probe MATCH ?1),
                (SELECT count(*) FROM probe WHERE body LIKE '%'||?1||'%')",
                    [q],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(result, (expected, 1));
        }
    }
}
