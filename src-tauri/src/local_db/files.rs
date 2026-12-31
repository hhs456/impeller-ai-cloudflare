use super::{LocalStore, settings};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tauri::{Manager, WebviewWindow};
type Result<T> = std::result::Result<T, String>;
fn storage(_: impl std::fmt::Display) -> String {
    "檔案或資料庫無法讀寫，請確認儲存空間。".into()
}

pub(crate) fn path(db: &Path, w: &str, id: &str) -> Result<PathBuf> {
    let uuid = uuid::Uuid::parse_str(id).map_err(storage)?;
    Ok(db
        .parent()
        .ok_or("無效的資料庫位置")?
        .join("files")
        .join(format!("{:x}", Sha256::digest(w)))
        .join(uuid.to_string()))
}
pub(in crate::local_db) fn format(name: &str, b: &[u8], limits: &Value) -> Result<&'static str> {
    if b.is_empty()
        || name.trim().is_empty()
        || name.chars().count() > 255
        || name.contains(['/', '\\', ':'])
        || name.chars().any(char::is_control)
    {
        return Err("檔案空白或名稱無效".into());
    }
    let ext = name
        .rsplit_once('.')
        .ok_or("缺少副檔名")?
        .1
        .to_ascii_lowercase();
    let (mime, image) = match ext.as_str() {
        "txt" => ("text/plain", false),
        "md" => ("text/markdown", false),
        "json" => ("application/json", false),
        "csv" => ("text/csv", false),
        "jpg" | "jpeg" => ("image/jpeg", true),
        "png" => ("image/png", true),
        "webp" => ("image/webp", true),
        _ => return Err("不支援此格式".into()),
    };
    let mb = limits[if image {
        "maxImageSizeMb"
    } else {
        "maxDocumentSizeMb"
    }]
    .as_u64()
    .ok_or("設定無效")?;
    if b.len() as u64 > mb * 1_000_000 {
        return Err(format!("超過單檔上限 {mb} MB"));
    }
    if image {
        let kind = image::guess_format(b).map_err(|_| "無法識別圖片")?;
        if kind.to_mime_type() != mime
            || (ext == "png" && b.windows(4).any(|s| s == b"acTL"))
            || (ext == "webp" && b.windows(4).any(|s| s == b"ANIM"))
        {
            return Err("圖片格式不符或為動畫".into());
        }
        let reader = || image::ImageReader::with_format(std::io::Cursor::new(b), kind);
        let (w, h) = reader().into_dimensions().map_err(|_| "無法識別尺寸")?;
        if u64::from(w) * u64::from(h) > 20_000_000 {
            return Err("圖片超過 2,000 萬像素".into());
        }
        let mut reader = reader();
        let mut cap = image::Limits::default();
        cap.max_alloc = Some(160_000_000);
        reader.limits(cap);
        reader.decode().map_err(|_| "圖片損壞或解碼超出安全限制")?;
    } else {
        let text = std::str::from_utf8(b).map_err(|_| "文件必須是 UTF-8")?;
        if text.chars().any(|c| c.is_control() && !c.is_whitespace()) {
            return Err("無法匯入二進位文件".into());
        }
        if ext == "json" {
            serde_json::from_str::<serde::de::IgnoredAny>(text).map_err(|_| "JSON 格式不正確")?;
        }
    }
    Ok(mime)
}
#[derive(Deserialize)]
struct Import {
    workspace: String,
    conversation: String,
    name: String,
    count: u64,
}
fn insert(db: &Connection, root: &Path, m: Import, b: &[u8]) -> Result<String> {
    let limits = settings::limits(db).map_err(storage)?;
    if m.count == 0 || m.count > limits["maxImportFiles"].as_u64().unwrap_or(0) {
        return Err("超過匯入數量上限".into());
    }
    let mime = format(&m.name, b, &limits)?;
    let tx = db.unchecked_transaction().map_err(storage)?;
    let w = m.workspace;
    let c = m.conversation;
    if !tx
        .prepare("SELECT 1 FROM conversations WHERE workspace_id=?1 AND id=?2")
        .map_err(storage)?
        .exists([&w, &c])
        .map_err(storage)?
    {
        return Err("對話不屬於此工作區".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    let file = path(root, &w, &id)?;
    fs::create_dir_all(file.parent().unwrap()).map_err(storage)?;
    let tmp = file.with_extension("part");
    let mut output = fs::File::create_new(&tmp).map_err(storage)?;
    let written = output.write_all(b).and_then(|_| output.sync_all());
    drop(output);
    if let Err(e) = written.and_then(|_| fs::rename(&tmp, &file)) {
        let _ = fs::remove_file(tmp);
        return Err(storage(e));
    }
    let result = (|| -> rusqlite::Result<()> {
        tx.execute("INSERT INTO workspace_files(id,workspace_id,display_name,mime_type,size_bytes,sha256,revision_id) VALUES(?,?,?,?,?,?,?)",params![id,w,m.name,mime,b.len() as i64,format!("{:x}",Sha256::digest(b)),super::new_id("rev")])?;
        tx.execute("INSERT INTO local_file_state VALUES(?,'local')", [&id])?;
        tx.execute(
            "INSERT INTO conversation_file_sources VALUES(?,?)",
            [&c, &id],
        )?;
        let created: String = tx.query_row(
            "SELECT created_at FROM workspace_files WHERE id=?",
            [&id],
            |r| r.get(0),
        )?;
        super::file_events::record(
            &tx,
            &w,
            json!({"action":"Create","target":id,"name":m.name,"mime":mime,"bytes":b.len(),"hash":format!("{:x}",Sha256::digest(b)),"created":created,"conversation":c}),
        )?;
        tx.commit()
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(file);
        return Err(storage(e));
    }
    Ok(id)
}
#[tauri::command]
pub(crate) async fn import_file(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<String> {
    let encoded = request
        .headers()
        .get("x-file-info")
        .filter(|v| v.len() < 8192)
        .ok_or("缺少檔案資訊")?;
    let meta: Import =
        serde_json::from_slice(&STANDARD.decode(encoded.as_bytes()).map_err(storage)?)
            .map_err(storage)?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("檔案無效".into());
    };
    if bytes.len() > 30_000_000 {
        return Err("檔案超過安全限制".into());
    }
    let data = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::restore_gate::GATE.operation()?;
        let store = window.state::<LocalStore>();
        let db = store.connection.lock().map_err(|_| "資料庫忙碌")?;
        insert(&db, store.connection.path(), meta, &data)
    })
    .await
    .map_err(storage)?
}
#[derive(Deserialize)]
pub(crate) struct Query {
    workspace: String,
    conversation: Option<String>,
    kind: String,
    action: String,
    name: Option<String>,
    enabled: Option<bool>,
    #[serde(default)]
    id: String,
    #[serde(default)]
    search: String,
    #[serde(default)]
    sort: String,
    #[serde(default)]
    offset: u32,
}
fn query(db: &Connection, root: &Path, q: Query) -> Result<Value> {
    let w = q.workspace;
    let c = q.conversation.unwrap_or_default();
    let file = q.kind == "file";
    let (table, refs, col, name) = match q.kind.as_str() {
        "file" => (
            "workspace_files",
            "conversation_file_sources",
            "file_id",
            "display_name",
        ),
        "note" => ("notes", "conversation_note_sources", "note_id", "path"),
        _ => return Err("來源無效".into()),
    };
    let tx = db.unchecked_transaction().map_err(storage)?;
    let scope = if file { "AND t.deleted_at IS NULL" } else { "" };
    if !c.is_empty() && !tx.prepare("SELECT 1 FROM conversations WHERE id=?1 AND workspace_id=?2").map_err(storage)?.exists([&c,&w]).map_err(storage)?{return Err("工作區不在對話來源範圍".into())}
    if q.action == "usage" {
        let (size, count): (u64, u64) = tx.query_row(
            "SELECT coalesce(sum(size_bytes),0), count(*) FROM workspace_files WHERE workspace_id=? AND deleted_at IS NULL",
            [&w], |r| Ok((r.get(0)?, r.get(1)?)),
        ).map_err(storage)?;
        let cloud: String = tx
            .query_row(
                "SELECT coalesce((SELECT value FROM local_meta WHERE key='storage_usage'),'null')",
                [],
                |r| r.get(0),
            )
            .map_err(storage)?;
        return Ok(
            json!({"local":size,"count":count,"cloud":serde_json::from_str::<Value>(&cloud).unwrap_or_default()}),
        );
    }
    if q.action == "selected" && !c.is_empty() {
        let mut stmt=tx.prepare("SELECT f.id,f.display_name,f.workspace_id,'file' FROM conversation_file_sources s JOIN workspace_files f ON s.file_id=f.id WHERE s.conversation_id=?1 AND f.deleted_at IS NULL AND (f.workspace_id=?2 OR f.id IN (SELECT file_id FROM shared_files)) UNION ALL SELECT n.id,n.path,n.workspace_id,'note' FROM conversation_note_sources s JOIN notes n ON n.id=s.note_id WHERE s.conversation_id=?1 AND n.workspace_id=?2").map_err(storage)?;
        let rows=stmt.query_map([c,w],|r|Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"workspace":r.get::<_,String>(2)?,"kind":r.get::<_,String>(3)?}))).map_err(storage)?.collect::<rusqlite::Result<Vec<_>>>().map_err(storage)?;
        return Ok(json!(rows));
    }
    let picker = q.action == "picker";
    if c.is_empty() && matches!(q.action.as_str(), "add" | "remove") {
        return Err("請先建立對話".into());
    }
    let allowed = if file && (picker || matches!(q.action.as_str(), "add" | "remove")) {
        "(t.workspace_id=?1 OR t.id IN (SELECT file_id FROM shared_files))"
    } else {
        "t.workspace_id=?1"
    };
    if q.action == "list" || picker {
        let order = match q.sort.as_str() {
            "size" if file => "t.size_bytes DESC",
            "name" => "label COLLATE NOCASE",
            _ if file => "t.created_at DESC",
            _ => "label COLLATE NOCASE",
        };
        let info = if file {
            "t.size_bytes,t.mime_type,COALESCE((SELECT state FROM local_file_state WHERE file_id=t.id),'synced'),t.created_at"
        } else {
            "0,'note','',''"
        };
        let priority = if picker { "7 DESC," } else { "" };
        let sql = format!(
            "SELECT t.id,t.{name} AS label,{info},EXISTS(SELECT 1 FROM {refs} WHERE {col}=t.id AND conversation_id=?2),(SELECT count(*) FROM {refs} WHERE {col}=t.id),EXISTS(SELECT 1 FROM shared_files WHERE file_id=t.id),t.workspace_id<>?1 FROM {table} t WHERE {allowed} {scope} AND instr(lower(t.{name}),lower(?3))>0 ORDER BY {priority}{order},t.id LIMIT 51 OFFSET ?4"
        );
        let mut stmt = tx.prepare(&sql).map_err(storage)?;
        let items=stmt.query_map(params![w,c,q.search,q.offset],|r|Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"size":r.get::<_,i64>(2)?,"mime":r.get::<_,String>(3)?,"state":r.get::<_,String>(4)?,"created":r.get::<_,String>(5)?,"selected":r.get::<_,bool>(6)?,"references":r.get::<_,i64>(7)?,"shared":r.get::<_,bool>(8)?,"external":r.get::<_,bool>(9)?}))).map_err(storage)?.collect::<rusqlite::Result<Vec<_>>>().map_err(storage)?;
        return Ok(json!(items));
    }
    if !tx
        .prepare(&format!(
            "SELECT 1 FROM {table} t WHERE t.id=?2 AND {allowed} {scope}"
        ))
        .map_err(storage)?
        .exists([&w, &q.id])
        .map_err(storage)?
    {
        return Err("來源不存在".into());
    }
    if matches!(q.action.as_str(), "add" | "remove") {
        let owner: String = tx.query_row(&format!("SELECT workspace_id FROM {table} WHERE id=?"), [&q.id], |r| r.get(0)).map_err(storage)?;
        super::file_events::record(&tx,&owner,json!({"action":"Link","target":q.id,"kind":q.kind,"conversation":c,"selected":q.action=="add"})).map_err(storage)?;
    }
    match q.action.as_str() {
        "share" if file => {
            let enabled = q.enabled.ok_or("缺少共享設定")?;
            let event = json!({"action":"Share","target":q.id,"enabled":enabled});
            super::file_events::apply(&tx, &w, &super::new_id("rev"), &event).map_err(|_| "無法更新共享設定")?;
            super::file_events::record(&tx, &w, event).map_err(storage)?;
            tx.commit().map_err(storage)?;
            return Ok(Value::Null);
        }
        "rename" if file => {
            let name = q.name.ok_or("請輸入檔名")?;
            let old: String = tx.query_row("SELECT display_name FROM workspace_files WHERE id=?", [&q.id], |r| r.get(0)).map_err(storage)?;
            if old.rsplit_once('.').map(|r| r.1) != name.rsplit_once('.').map(|r| r.1) {
                return Err("請保留原副檔名".into());
            }
            let event = json!({"action":"Rename","target":q.id,"name":name});
            super::file_events::apply(&tx, &w, &super::new_id("rev"), &event).map_err(|_| "檔名無效")?;
            super::file_events::record(&tx, &w, event).map_err(storage)?;
            tx.commit().map_err(storage)?;
            return Ok(Value::Null);
        }
        "delete" if file => {
            let f = path(root, &w, &q.id)?;
            tx.execute(
                "UPDATE workspace_files SET deleted_at=datetime('now'),revision_id=? WHERE id=?",
                params![super::new_id("rev"), q.id],
            )
            .map_err(storage)?;
            tx.execute(
                "INSERT OR REPLACE INTO local_file_state(file_id,state) VALUES(?,'delete')",
                [&q.id],
            )
            .map_err(storage)?;
            let hash: String = tx
                .query_row(
                    "SELECT sha256 FROM workspace_files WHERE id=?",
                    [&q.id],
                    |r| r.get(0),
                )
                .map_err(storage)?;
            super::file_events::record(
                &tx,
                &w,
                json!({"action":"Delete","target":q.id,"hash":hash}),
            )
            .map_err(storage)?;
            tx.commit().map_err(storage)?;
            if f.exists() {
                fs::remove_file(f).map_err(storage)?;
            }
            return Ok(Value::Null);
        }
        "add" if !c.is_empty() => tx.execute(
            &format!("INSERT OR IGNORE INTO {refs}(conversation_id,{col}) VALUES(?,?)"),
            [c, q.id],
        ),
        "remove" if !c.is_empty() => tx.execute(
            &format!("DELETE FROM {refs} WHERE conversation_id=? AND {col}=?"),
            [c, q.id],
        ),
        _ => return Err("來源操作無效".into()),
    }
    .map_err(storage)?;
    tx.commit().map_err(storage)?;
    Ok(Value::Null)
}
#[tauri::command]
pub(crate) async fn workspace_files(window: WebviewWindow, query_data: Query) -> Result<Value> {
    let _guard = crate::restore_gate::GATE.operation()?;
    let store = window.state::<LocalStore>();
    let db = store.connection.lock().map_err(|_| "資料庫忙碌")?;
    query(&db, store.connection.path(), query_data)
}
pub(crate) fn verified(root: &Path, w: &str, id: &str, hash: &str, size: u64) -> Result<Vec<u8>> {
    let f = path(root, w, id)?;
    if size > 30_000_000 || fs::symlink_metadata(&f).map_err(storage)?.len() != size {
        return Err("檔案大小不符".into());
    }
    let bytes = fs::read(f).map_err(storage)?;
    if format!("{:x}", Sha256::digest(&bytes)) != hash {
        return Err("檔案驗證失敗".into());
    }
    Ok(bytes)
}
#[tauri::command]
pub(crate) async fn export_file(
    window: WebviewWindow,
    workspace: String,
    id: String,
) -> Result<bool> {
    let _guard = crate::restore_gate::GATE.operation()?;
    let store = window.state::<LocalStore>();
    let (name,size,hash):(String,u64,String)=store.connection.lock().map_err(|_|"資料庫忙碌")?.query_row("SELECT display_name,size_bytes,sha256 FROM workspace_files WHERE id=? AND workspace_id=? AND deleted_at IS NULL",[&id,&workspace],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(storage)?;
    let bytes = verified(store.connection.path(), &workspace, &id, &hash, size)?;
    crate::backup_export::save_attachment(window, name, bytes).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sync_attachment_sites(){
        use crate::local_db::{sync_bundle::manager,sync_provider::{Provider,fake::{Remote,Fault}}};
        let dir=std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let root=dir.join("source.db");
        let store=LocalStore::open(&root).unwrap();
        let ds=store.sync_identity().unwrap();
        let w=store.request("/api/workspaces","POST",Some(r#"{"name":"Test"}"#)).body["workspace"]["id"].as_str().unwrap().to_string();
        let c=store.request("/api/conversations","POST",Some(&json!({"workspaceId":w}).to_string())).body["conversation"]["id"].as_str().unwrap().to_string();
        let fid=insert(&store.connection.lock().unwrap(),&root,Import{workspace:w.clone(),conversation:c,name:"test.md".into(),count:1},b"abc").unwrap();
        let a=Remote::at(&ds,"user","A");
        let b=Remote::at(&ds,"user","B");
        let ids=[manager::register(&store,&a,"A").unwrap(),manager::register(&store,&b,"B").unwrap()];
        let sites=std::collections::HashMap::from([(ids[0].clone(),a),(ids[1].clone(),b)]);
        let send=|ids:&[String]|manager::batch(&store,ids,&sites,||false,|_|{}).unwrap();
        sites[&ids[1]].fail_once(Fault::Object);
        let results=send(&ids);
        assert!(results[0].outcome.is_ok() && results[1].outcome.is_err());
        assert!(sites[&ids[1]].head(&ds).unwrap().is_none());
        assert!(send(&ids[1..])[0].outcome.is_ok());
        for id in &ids{
            let site=&sites[id];
            manager::checkpoint(&store,id,site).unwrap();
            let dest=dir.join(id);
            fs::create_dir(&dest).unwrap();
            let path_db=dest.join("db");
            let target=LocalStore::open(&path_db).unwrap();
            let endpoint=if id==&ids[0] {"A"} else {"B"};
            crate::local_db::sync_bundle::download::download(&target,endpoint,site,&ds,None).unwrap();
            let key=manager::register(&target,site,endpoint).unwrap();
            site.fail_once(Fault::Object);
            assert!(manager::receive(&target,&key,site,None).is_err());
            manager::receive(&target,&key,site,None).unwrap();
            assert_eq!(fs::read(path(&path_db,&w,&fid).unwrap()).unwrap(),b"abc");
        }
        drop(store);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn attachment_round_trip() {
        use crate::local_db::{
            sync_bundle::{download, transfer},
            sync_provider::fake::Remote,
        };
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let root = dir.join("source.db");
        let store = LocalStore::open(&root).unwrap();
        let target = LocalStore::open(Path::new(":memory:")).unwrap();
        let w = store
            .request("/api/workspaces", "POST", Some(r#"{"name":"Test"}"#))
            .body["workspace"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let c = store
            .request(
                "/api/conversations",
                "POST",
                Some(&json!({"workspaceId":w}).to_string()),
            )
            .body["conversation"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        store.connection.lock().unwrap().execute_batch(
            r#"INSERT INTO local_meta VALUES('shared_profile','{"name":"Hanson","avatar":""}');
               INSERT INTO local_meta VALUES('developer_statement','1');"#).unwrap();
        let mut prefs =
            super::settings::preferences_value(&store.connection.lock().unwrap()).unwrap();
        prefs["fileLimits"] = settings::limits(&store.connection.lock().unwrap()).unwrap();
        prefs["fileLimits"]["maxSourceImages"] = json!(4);
        assert_eq!(
            store
                .request("/api/settings", "PATCH", Some(&prefs.to_string()))
                .status,
            200
        );
        let id = insert(
            &store.connection.lock().unwrap(),
            &root,
            Import {
                workspace: w.clone(),
                conversation: c.clone(),
                name: "test.md".into(),
                count: 1,
            },
            b"abc",
        )
        .unwrap();
        query(&store.connection.lock().unwrap(), &root, serde_json::from_value(json!({
            "workspace":w,"kind":"file","action":"share","id":id,"enabled":true
        })).unwrap()).unwrap();
        let dataset = store.sync_identity().unwrap();
        let remote = Remote::new(&dataset);
        let mut archive = Vec::new();
        crate::local_db::write_archive(&root, &mut archive).unwrap();
        let staged = crate::local_db::preflight::inspect(&archive[..]).unwrap();
        let destination = dir.join("restore");
        fs::create_dir(&destination).unwrap();
        let candidate = destination.join("test.db");
        staged.write_candidate(&candidate).unwrap();
        let check_profile = |db: &Connection| {
            let profile:String=db.query_row("SELECT value FROM local_meta WHERE key='shared_profile'",[],|r|r.get(0)).unwrap();
            assert_eq!(serde_json::from_str::<Value>(&profile).unwrap()["name"],"Hanson");
            assert!(!db.prepare("SELECT 1 FROM local_meta WHERE key='developer_statement'").unwrap().exists([]).unwrap());
        };
        check_profile(&Connection::open(&candidate).unwrap());
        assert!(Connection::open(&candidate).unwrap().prepare("SELECT 1 FROM shared_files WHERE file_id=?").unwrap().exists([&id]).unwrap());
        assert_eq!(
            fs::read(path(&candidate, &w, &id).unwrap()).unwrap(),
            b"abc"
        );
        store.request("/api/workspaces", "POST", Some(r#"{"name":"After"}"#));
        use crate::local_db::sync_provider::fake::Fault;
        remote.fail_once(Fault::Commit);
        assert_eq!(
            transfer::upload_mode(&store, "test", &remote, true).unwrap(),
            transfer::Outcome::Unconfirmed
        );
        let mut pending_archive=Vec::new();
        crate::local_db::write_archive(&root,&mut pending_archive).unwrap();
        crate::local_db::preflight::inspect(&pending_archive[..]).unwrap();
        drop(store);
        let store = LocalStore::open(&root).unwrap();
        remote.fail_once(Fault::LostReply);
        assert_eq!(
            transfer::upload(&store, "test", &remote).unwrap(),
            transfer::Outcome::Uploaded(4)
        );
        assert_eq!(
            transfer::upload_mode(&store, "test", &remote, true).unwrap(),
            transfer::Outcome::Empty
        );
        download::download(&target, "test", &remote, &dataset, None).unwrap();
        check_profile(&target.connection.lock().unwrap());
        assert!(target.pending_files().unwrap().is_empty());
        assert_eq!(store.pending_files().unwrap()[0].state, "local");
        transfer::upload(&store, "test", &remote).unwrap();
        download::download(&target, "test", &remote, &dataset, None).unwrap();
        let files = target.pending_files().unwrap();
        assert_eq!(files[0].id, id);
        assert_eq!(
            settings::limits(&target.connection.lock().unwrap()).unwrap()["maxSourceImages"],
            4
        );
        let db = target.connection.lock().unwrap();
        assert!(db.prepare("SELECT 1 FROM shared_files WHERE file_id=?").unwrap().exists([&id]).unwrap());
        assert_eq!(
            db.query_row("SELECT count(*) FROM conversation_file_sources", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap(),
            1
        );
        drop(db);
        query(
            &store.connection.lock().unwrap(),
            &root,
            serde_json::from_value(
                json!({"workspace":w,"conversation":c,"kind":"file","action":"delete","id":id}),
            )
            .unwrap(),
        )
        .unwrap();
        transfer::upload(&store, "test", &remote).unwrap();
        download::download(&target, "test", &remote, &dataset, None).unwrap();
        assert_eq!(target.pending_files().unwrap()[0].state, "cleanup");
        // Late events for a removed conversation may retain the workspace file only.
        let late=uuid::Uuid::new_v4().to_string();
        let create=json!({"action":"Create","target":late,"name":"late.md","mime":"text/markdown",
            "bytes":3,"hash":"a".repeat(64),"created":"2026","conversation":"gone"});
        let db=target.connection.lock().unwrap();
        super::super::file_events::apply(&db,&w,"late",&create).unwrap();
        super::super::file_events::apply(&db,"deleted-workspace","gone",&create).unwrap();
        assert!(!db.prepare("SELECT 1 FROM conversation_file_sources").unwrap().exists([]).unwrap());
        drop(db);
        drop(store);
        fs::remove_dir_all(dir).unwrap();
    }
    #[tokio::test]
    async fn shared_file_requires_live_conversation_selection() {
        use crate::local_db::semantic::chat;
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let root = dir.join("scope.db");
        let store = LocalStore::open(&root).unwrap();
        let id = {
            let db = store.connection.lock().unwrap();
            db.execute_batch("INSERT INTO workspaces(id,name,revision_id) VALUES('w','Owner','a'),('x','Reader','b');
                INSERT INTO conversations(id,workspace_id,model,revision_id) VALUES('c','w','t','a'),('d','x','t','b');").unwrap();
            insert(&db, &root, Import { workspace:"w".into(), conversation:"c".into(), name:"sample.txt".into(), count:1 }, b"private").unwrap()
        };
        let change = |action: &str, enabled: bool| {
            let (workspace, conversation) = if action == "share" { ("w","c") } else { ("x","d") };
            query(&store.connection.lock().unwrap(), &root, serde_json::from_value(json!({
                "workspace":workspace,"conversation":conversation,"kind":"file","action":action,"id":id,"enabled":enabled
            })).unwrap()).unwrap();
        };
        change("share", true);
        let unselected = chat::prepare(&store, "d", &[], "").await.unwrap();
        assert!(!unselected.reference.contains("sample.txt"));
        assert!(chat::referenced_bytes(&store, "d", &unselected.scope, &id, "file").is_err());
        change("add", true);
        let selected = chat::prepare(&store, "d", &[], "").await.unwrap();
        assert_eq!(chat::referenced_bytes(&store, "d", &selected.scope, &id, "file").unwrap(), b"private");
        change("share", false);
        assert!(!chat::permitted(&store, "d", &selected.scope));
        assert!(chat::referenced_bytes(&store, "d", &selected.scope, &id, "file").is_err());
        change("share", true);
        assert!(chat::prepare(&store, "d", &[], "").await.unwrap().reference.is_empty());
        drop(store);
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn source_scope_is_live() {
        use crate::local_db::semantic::chat;
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let w = store
            .request("/api/workspaces", "POST", Some(r#"{"name":"Scope"}"#))
            .body["workspace"]["id"]
            .clone();
        let c = store
            .request(
                "/api/conversations",
                "POST",
                Some(&json!({"workspaceId":w,"notesEnabled":true}).to_string()),
            )
            .body["conversation"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let note = store
            .request(
                "/api/notes",
                "POST",
                Some(&json!({"workspaceId":w,"path":"secret.md","body":"Private"}).to_string()),
            )
            .body["note"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let before = chat::prepare(&store, &c, &[], "").await.unwrap();
        assert!(!before.reference.contains("secret"));
        assert!(chat::referenced_bytes(&store, &c, &before.scope, &note, "note").is_err());
        let update = |action: &str| {
            query(
                &store.connection.lock().unwrap(),
                Path::new(":memory:"),
                serde_json::from_value(
                    json!({"workspace":w,"conversation":c,"kind":"note","action":action,"id":note}),
                )
                .unwrap(),
            )
            .unwrap()
        };
        update("add");
        let selected = chat::prepare(&store, &c, &[], "").await.unwrap();
        assert!(
            selected.reference.contains("secret.md") && !selected.reference.contains("Private")
        );
        assert_eq!(
            chat::referenced_bytes(&store, &c, &selected.scope, &note, "note").unwrap(),
            b"Private"
        );
        update("remove");
        let search = chat::prepare(&store, &c, &[json!({"role":"user","content":"secret"})], "").await.unwrap();
        assert!(search.sources.iter().any(|s| s["noteId"] == note));
        assert!(!chat::permitted(&store, &c, &selected.scope));
        assert!(chat::referenced_bytes(&store, &c, &selected.scope, &note, "note").is_err());
    }
    #[test]
    fn validate_import_formats() {
        let db = Connection::open_in_memory().unwrap();
        crate::local_db::migrate(&db).unwrap();
        let limits = settings::limits(&db).unwrap();
        for (ext, kind) in [
            ("png", image::ImageFormat::Png),
            ("jpg", image::ImageFormat::Jpeg),
            ("webp", image::ImageFormat::WebP),
        ] {
            let mut cursor = std::io::Cursor::new(Vec::new());
            image::DynamicImage::new_rgb8(3, 3)
                .write_to(&mut cursor, kind)
                .unwrap();
            assert_eq!(
                format(&format!("photo.{ext}"), cursor.get_ref(), &limits).unwrap(),
                kind.to_mime_type()
            );
        }
        assert!(format("bad.png", b"not image", &limits).is_err());
        assert!(format("bad.json", b"{", &limits).is_err());
        assert!(format("large.md", &vec![b'a'; 2_000_001], &limits).is_err());
        assert!(format("unsupported.pdf", b"abc", &limits).is_err());
    }
    #[test]
    fn import_reference_and_delete() {
        let db = Connection::open_in_memory().unwrap();
        crate::local_db::migrate(&db).unwrap();
        let root = std::env::temp_dir()
            .join(uuid::Uuid::new_v4().to_string())
            .join("test.db");
        db.execute_batch("INSERT INTO workspaces(id,name,revision_id) VALUES('w','Test','a'),('x','Other','b');
            INSERT INTO conversations(id,workspace_id,model,revision_id) VALUES('c','w','t','a'),('d','w','t','b');").unwrap();
        let meta = |w: &str| Import {
            workspace: w.into(),
            conversation: "c".into(),
            name: "測試.txt".into(),
            count: 1,
        };
        assert!(insert(&db, &root, meta("x"), b"abc").is_err());
        assert!(insert(&db, &root, meta("w"), b"abc\0").is_err());
        let id = insert(&db, &root, meta("w"), b"abc").unwrap();
        let q = |w: &str, c: &str, a: &str| {
            query(
                &db,
                &root,
                serde_json::from_value(
                    json!({"workspace":w,"conversation":c,"kind":"file","action":a,"id":id}),
                )
                .unwrap(),
            )
        };
        assert_eq!(q("w", "", "usage").unwrap()["count"], 1);
        let available = q("w", "", "picker").unwrap();
        assert_eq!(available[0]["id"], id);
        assert_eq!(available[0]["selected"], false);
        assert!(q("w", "", "add").is_err());
        assert_eq!(q("x", "", "picker").unwrap(), json!([]));
        assert_eq!(q("w", "c", "list").unwrap()[0]["selected"], true);
        let rename = |name: &str| query(&db, &root, serde_json::from_value(json!({
            "workspace":"w","kind":"file","action":"rename","id":id,"name":name
        })).unwrap());
        assert!(rename("../bad.txt").is_err());
        assert!(rename("new.png").is_err());
        rename("新名稱.txt").unwrap();
        assert_eq!(q("w", "c", "selected").unwrap()[0]["name"], "新名稱.txt");
        db.execute("INSERT INTO conversations(id,workspace_id,model,revision_id,source_workspace_ids) VALUES('e','x','t','e','[\"w\"]')", []).unwrap();
        let share = |enabled: bool| query(&db, &root, serde_json::from_value(json!({
            "workspace":"w","kind":"file","action":"share","id":id,"enabled":enabled
        })).unwrap()).unwrap();
        assert!(q("x", "e", "add").is_err());
        assert_eq!(q("x", "e", "picker").unwrap(), json!([]));
        share(true);
        assert_eq!(q("x", "", "picker").unwrap()[0]["external"], true);
        assert_eq!(q("x", "", "usage").unwrap()["count"], 0);
        assert_eq!(q("x", "e", "picker").unwrap()[0]["external"], true);
        assert_eq!(q("x", "e", "selected").unwrap(), json!([]));
        assert!(q("x", "e", "delete").is_err());
        q("x", "e", "add").unwrap();
        assert_eq!(q("x", "e", "selected").unwrap()[0]["id"], id);
        share(false);
        assert_eq!(q("x", "e", "selected").unwrap(), json!([]));
        assert_eq!(q("w", "c", "selected").unwrap()[0]["id"], id);
        assert!(q("x", "c", "delete").is_err());
        q("w", "d", "add").unwrap();
        q("w", "c", "remove").unwrap();
        assert_eq!(q("w", "c", "list").unwrap()[0]["references"], 1);
        q("w", "c", "delete").unwrap();
        assert_eq!(q("w", "", "usage").unwrap()["count"], 0);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM conversation_file_sources", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap(),
            0
        );
        assert!(!path(&root, "w", &id).unwrap().exists());
        assert!(q("w", "d", "add").is_err());
        let dir = path(&root, "w", &id).unwrap();
        for d in dir.ancestors().skip(1).take(3) {
            fs::remove_dir(d).unwrap();
        }
    }
}

pub(crate) struct PendingFile {
    pub workspace: String,
    pub id: String,
    pub hash: String,
    pub size: u64,
    pub state: String,
    pub name: String,
    pub mime: String,
}
impl PendingFile {
    pub fn key(&self) -> String {
        format!("{}/{}/{}", self.workspace, self.id, self.hash)
    }
}
impl LocalStore {
    pub(crate) fn storage_limit(&self) -> std::result::Result<u64, &'static str> {
        let db = self.connection.lock().map_err(|_| "busy")?;
        settings::limits(&db).map_err(|_| "storage")?["r2StorageLimitPercent"]
            .as_u64()
            .ok_or("storage")
    }
    // Do not retire an object while deletion may still be queued, or a
    // second endpoint depends on it. No filesystem or network I/O under lock.
    pub(crate) fn can_retire_file(&self,file:&PendingFile)->std::result::Result<bool,&'static str>{
        let db=self.connection.lock().map_err(|_|"busy")?;
        db.query_row("SELECT NOT EXISTS(SELECT 1 FROM workspace_files WHERE id=? AND deleted_at IS NULL)
            AND NOT EXISTS(SELECT 1 FROM sync_pending)
            AND NOT EXISTS(SELECT 1 FROM sync_outbox WHERE resource_type='attachment_event' OR resource_type='workspace')
            AND (SELECT count(*) FROM sync_connections)=1
            AND NOT EXISTS(SELECT 1 FROM sync_replay)",[&file.id],|r|r.get(0)).map_err(|_|"storage")
    }
    pub(crate) fn active_files(&self) -> std::result::Result<Vec<PendingFile>, &'static str> {
        self.list_transfer_files(true)
    }
    pub(crate) fn pending_files(&self) -> std::result::Result<Vec<PendingFile>, &'static str> {
        self.list_transfer_files(false)
    }
    fn list_transfer_files(&self, active:bool) -> std::result::Result<Vec<PendingFile>, &'static str> {
        let db = self.connection.lock().map_err(|_| "busy")?;
        let mut stmt=db.prepare(if active {"SELECT f.workspace_id,f.id,f.sha256,f.size_bytes,coalesce(s.state,'ready'),f.display_name,f.mime_type FROM workspace_files f LEFT JOIN local_file_state s ON s.file_id=f.id WHERE f.deleted_at IS NULL"}else{"SELECT f.workspace_id,f.id,f.sha256,f.size_bytes,s.state,f.display_name,f.mime_type FROM workspace_files f JOIN local_file_state s ON s.file_id=f.id WHERE s.state IN ('local','missing','delete','cleanup') UNION ALL SELECT workspace_id,file_id,sha256,0,'orphan','','' FROM orphan_files"}).map_err(|_|"storage")?;
        stmt.query_map([], |r| {
            Ok(PendingFile {
                workspace: r.get(0)?,
                id: r.get(1)?,
                hash: r.get(2)?,
                size: r.get(3)?,
                state: r.get(4)?,
                name: r.get(5)?,
                mime: r.get(6)?,
            })
        })
        .map_err(|_| "storage")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "storage")
    }
    pub(crate) fn transfer_file(&self, f: &PendingFile, data: Option<&[u8]>) -> Result<Vec<u8>> {
        let root = self.connection.path();
        let path = path(root, &f.workspace, &f.id)?;
        if let Some(bytes) = data {
            if bytes.len() as u64 != f.size
                || format!("{:x}", Sha256::digest(bytes)) != f.hash
                || format(
                    &f.name,
                    bytes,
                    &json!({"maxDocumentSizeMb":20,"maxImageSizeMb":30}),
                )? != f.mime
            {
                return Err("檔案驗證失敗".into());
            }
            let db = self.connection.lock().map_err(|_| "busy")?;
            if !db.prepare("SELECT 1 FROM workspace_files WHERE id=? AND workspace_id=? AND deleted_at IS NULL").map_err(storage)?.exists([&f.id,&f.workspace]).map_err(storage)?{return Err("檔案已刪除".into())}
            install(&path, bytes, &f.hash)?;
        } else if matches!(f.state.as_str(), "cleanup" | "delete" | "orphan") {
            if path.exists() {
                fs::remove_file(path).map_err(storage)?
            }
        } else {
            return verified(root, &f.workspace, &f.id, &f.hash, f.size);
        }
        Ok(Vec::new())
    }
    pub(crate) fn file_done(&self, f: &PendingFile) -> std::result::Result<(), &'static str> {
        let db = self.connection.lock().map_err(|_| "busy")?;
        if f.state == "orphan" {
            db.execute(
                "DELETE FROM orphan_files WHERE workspace_id=? AND file_id=?",
                [&f.workspace, &f.id],
            )
            .map_err(|_| "storage")?;
            return Ok(());
        }
        db.execute(
            "DELETE FROM local_file_state WHERE file_id=? AND state=?",
            [&f.id, &f.state],
        )
        .map_err(|_| "storage")?;
        Ok(())
    }
}
pub(in crate::local_db) fn install(path: &Path, bytes: &[u8], hash: &str) -> Result<()> {
    if path.exists() {
        if fs::metadata(path).map_err(storage)?.len() != bytes.len() as u64
            || format!("{:x}", Sha256::digest(fs::read(path).map_err(storage)?)) != hash
        {
            return Err("同 ID 檔案內容衝突".into());
        }
        return Ok(());
    }
    fs::create_dir_all(path.parent().ok_or("無效路徑")?).map_err(storage)?;
    let tmp = path.with_extension(uuid::Uuid::new_v4().to_string());
    let mut file = fs::File::create_new(&tmp).map_err(storage)?;
    let result = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    if let Err(e) = result.and_then(|_| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(tmp);
        return Err(storage(e));
    }
    Ok(())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub(crate) async fn pick_attachments(
    window: WebviewWindow,
    workspace: String,
    conversation: String,
    progress: tauri::ipc::Channel<String>,
) -> Result<Value> {
    use crate::backup_export::android::Picker;
    let _guard = crate::restore_gate::GATE.operation()?;
    let store = window.state::<LocalStore>();
    let limits = {
        let db = store.connection.lock().map_err(|_| "資料庫忙碌")?;
        settings::limits(&db).map_err(storage)?
    };
    let result:String=window.state::<Picker>().0.run_mobile_plugin_with_webview_async(window.as_ref(),"pickAttachments",
        json!({"count":limits["maxImportFiles"],"document":limits["maxDocumentSizeMb"],"image":limits["maxImageSizeMb"]})).await.map_err(|_|"無法選檔或超過匯入數量上限")?;
    let records: Vec<Value> = serde_json::from_str(&result).map_err(storage)?;
    let count = records.len() as u64;
    let mut errors = Vec::new();
    for (i, row) in records.iter().enumerate() {
        let name = row["name"].as_str().unwrap_or("未命名").to_string();
        let _ = progress.send(format!("匯入 {}/{count} · {name}", i + 1));
        let Some(p) = row["path"].as_str() else {
            errors.push(format!("{name}：讀取失敗或超過大小限制"));
            continue;
        };
        let temp = Path::new(p);
        if !temp
            .file_name()
            .and_then(|v| v.to_str())
            .is_some_and(|v| v.starts_with("impeller-") && v.ends_with(".import"))
        {
            return Err("暫存位置無效".into());
        }
        let data = fs::read(temp).map_err(storage);
        let _ = fs::remove_file(temp);
        let meta = Import {
            name: name.clone(),
            workspace: workspace.clone(),
            conversation: conversation.clone(),
            count,
        };
        let db = store.connection.lock().map_err(|_| "資料庫忙碌")?;
        if let Err(e) = data.and_then(|b| insert(&db, store.connection.path(), meta, &b)) {
            errors.push(format!("{name}：{e}"))
        }
    }
    Ok(json!({"count":count,"errors":errors}))
}

impl LocalStore {
    pub(crate) fn policy_revision(&self) -> std::result::Result<u64, &'static str> {
        let db = self.connection.lock().map_err(|_| "busy")?;
        db.query_row("SELECT coalesce((SELECT json_extract(value,'$.revision') FROM local_meta WHERE key='storage_usage'),0)",[],|r|r.get(0)).map_err(|_|"storage")
    }
    pub(crate) fn policy_pending(&self, percent: u64) -> std::result::Result<bool, &'static str> {
        let db = self.connection.lock().map_err(|_| "busy")?;
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM local_meta WHERE key='storage_intent' AND value=?)",
            [percent.to_string()],
            |r| r.get(0),
        )
        .map_err(|_| "storage")
    }
    pub(crate) fn cache_capacity(&self, data: &Value) -> std::result::Result<(), &'static str> {
        let db = self.connection.lock().map_err(|_| "busy")?;
        let Some(percent) = data["percent"].as_u64().filter(|v| (1..=1000).contains(v)) else {
            return Err("transport");
        };
        let used = data["used"].as_u64().ok_or("transport")?;
        let at = data["at"].as_u64().ok_or("transport")?;
        let revision = data["revision"].as_u64().ok_or("transport")?;
        let tx = db.unchecked_transaction().map_err(|_| "storage")?;
        tx.execute("DELETE FROM local_meta WHERE key='storage_intent' AND coalesce((SELECT json_extract(value,'$.revision') FROM local_meta WHERE key='storage_usage'),0)<>?",[revision]).map_err(|_|"storage")?;
        tx.execute(
            "INSERT OR REPLACE INTO local_meta(key,value) VALUES('storage_usage',?)",
            [json!({"used":used,"revision":revision,"at":at,"percent":percent}).to_string()],
        )
        .map_err(|_| "storage")?;
        tx.execute(
            "DELETE FROM local_meta WHERE key='storage_intent' AND value=?",
            [percent.to_string()],
        )
        .map_err(|_| "storage")?;
        tx.commit().map_err(|_| "storage")
    }
}

#[cfg(test)]
pub(crate) fn cloud_fixture(root:&Path)->LocalStore{
    let (conn,conversation)=super::sync_bundle::tests::history_fixture();
    let (workspace,note):(String,String)=conn.query_row("SELECT workspace_id,id FROM notes LIMIT 1",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
    super::update_note(&conn,&note,Some(r#"{"version":1,"body":"[[test.md]] new"}"#)).unwrap();
    conn.backup("main",root,None).unwrap();
    let store=LocalStore::open(root).unwrap();
    insert(&store.connection.lock().unwrap(),root,Import{workspace,conversation,name:"test.md".into(),count:1},b"fixture file bytes").unwrap();
    store
}

#[cfg(test)]
pub(crate) fn cloud_snapshot(store:&LocalStore)->Vec<Vec<String>>{
    let conn=store.connection.lock().unwrap();
    ["SELECT json_array(id,path,body,revision_id) FROM notes ORDER BY id",
     "SELECT json_array(note_id,body,version) FROM note_history ORDER BY note_id,version",
     "SELECT json_array(id,role,content) FROM messages ORDER BY id",
     "SELECT json_array(id,model,input_tokens,output_tokens) FROM ai_calls ORDER BY id",
     "SELECT json_array(default_model,system_instructions,max_tokens) FROM ai_preferences",
     "SELECT json_array(id,sha256,size_bytes) FROM workspace_files ORDER BY id"]
    .iter().map(|sql|{
        let rows=conn.prepare(sql).unwrap().query_map([],|r|r.get::<_,String>(0)).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap();
        assert!(!rows.is_empty(),"{sql}");
        rows
    }).collect()
}
