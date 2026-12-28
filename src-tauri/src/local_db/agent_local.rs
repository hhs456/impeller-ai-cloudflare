use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct History {
    note_id: String,
    before: Option<String>,
    entry_id: Option<String>,
    offset: Option<usize>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    id: String,
    version: i64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    items: Vec<Item>,
    destination: String,
}
#[derive(Deserialize)]
#[serde(tag = "action", deny_unknown_fields)]
enum Folder {
    Create { path: String },
    Move { path: String, destination: String },
    Rename { path: String, name: String },
    RemoveEmpty { path: String },
}

type Response = Result<Value, &'static str>;
const BAD: &str = "參數無效，請核對目標、版本及路徑。";
const STALE: &str = "資料或授權已變更，請重新預覽。";
const FAILED: &str = "本機查詢失敗，請重新檢查。";

pub(crate) fn execute(
    store: &LocalStore,
    chat: &str,
    once: bool,
    name: &str,
    raw: &str,
    approved: Option<&Value>,
) -> Value {
    let result = (|| {
        let db = store.connection.lock().map_err(|_| FAILED)?;
        let c = conversation_by_id(&db, chat).ok().flatten().ok_or(STALE)?;
        if !once && c["notes_enabled"] != 1 {
            return Err("本輪未授權筆記。");
        }
        let ws = c["workspace_id"].as_str().ok_or(STALE)?;
        let args: Value = serde_json::from_str(raw).map_err(|_| BAD)?;
        let data = match name {
            "get_local_status" if args == json!({}) => {
                let usage=db.query_row("SELECT count(*),sum(input_tokens),sum(output_tokens),sum(cost_usd),count(cost_usd)
                    FROM ai_calls WHERE conversation_id=?",[chat],|r|Ok(json!({"calls":r.get::<_,i64>(0)?,
                    "input":r.get::<_,Option<i64>>(1)?,"output":r.get::<_,Option<i64>>(2)?,
                    "recordedUsd":r.get::<_,Option<f64>>(3)?,"callsWithCost":r.get::<_,i64>(4)?}))).map_err(|_|FAILED)?;
                let sync=db.query_row("SELECT json_extract(value,'$.lastSync'),json_extract(value,'$.vectors') FROM local_meta WHERE key='sync_settings'",[],|r|Ok(json!({"lastSync":r.get::<_,Option<i64>>(0)?,"vectors":r.get::<_,Option<bool>>(1)?}))).optional().map_err(|_|FAILED)?;
                json!({"conversationModel":c["model"],"conversationUsage":usage,"workspaceVectors":semantic::local_status(&db,ws).map_err(|_|FAILED)?,
                    "manualSyncSettings":sync,"notice":"僅本機紀錄，費用可能為估算或不完整，無法判定雲端狀態、備份或衝突。"})
            }
            "list_note_history" | "read_note_history" => {
                let h: History = serde_json::from_value(args).map_err(|_| BAD)?;
                let exists: bool = db
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM notes WHERE workspace_id=? AND id=?)",
                        params![ws, h.note_id],
                        |r| r.get(0),
                    )
                    .map_err(|_| FAILED)?;
                if !exists {
                    return Err("目前工作區找不到筆記。");
                }
                let parse = |id: String| id.parse::<i64>().ok().filter(|n| *n > 0).ok_or(BAD);
                if name == "list_note_history" && h.entry_id.is_none() && h.offset.is_none() {
                    notes::scoped_history(
                        &db,
                        &h.note_id,
                        h.before.map(parse).transpose()?.unwrap_or(i64::MAX),
                        Some(ws),
                    )
                    .map_err(|_| FAILED)?
                } else if name == "read_note_history" && h.before.is_none() {
                    let id = parse(h.entry_id.ok_or(BAD)?)?;
                    db.query_row(
                        "SELECT 1 FROM note_history WHERE workspace_id=? AND note_id=? AND id=?",
                        params![ws, h.note_id, id],
                        |_| Ok(()),
                    )
                    .map_err(|_| "此版本不存在或驗證失敗。")?;
                    let body = history::read(&db, &h.note_id, id)
                        .map_err(|_| "此版本不存在或驗證失敗。")?;
                    let start = h.offset.unwrap_or(0);
                    let rest = body.get(start..).ok_or(BAD)?;
                    let end = rest.floor_char_boundary(8000);
                    json!({"noteId":h.note_id,"entryId":id.to_string(),"historicalText":&rest[..end],"next":(end<rest.len()).then_some(start+end)})
                } else {
                    return Err(BAD);
                }
            }
            "manage_folder" | "batch_move_notes" => return mutation(&db, ws, name, args, approved),
            _ => return Err(BAD),
        };
        Ok(json!({"content":data.to_string()}))
    })();
    result.unwrap_or_else(|msg| json!({"content":msg,"toolEvent":{"status":"失敗"}}))
}

// Hold the store lock across rebuilding the preview and invoking the transactional writer.
fn mutation(
    db: &Connection,
    ws: &str,
    name: &str,
    args: Value,
    approved: Option<&Value>,
) -> Response {
    let mut input = json!({"workspaceId":ws,"action":"preview","destination":""});
    let mut change = folders::Change::default();
    let items: Vec<Value>;
    let (label, action) = if name == "batch_move_notes" {
        let b: Batch = serde_json::from_value(args).map_err(|_| BAD)?;
        if b.items.is_empty() || b.items.len() > 20 {
            return Err(BAD);
        }
        input["destination"] = json!(b.destination);
        items = b
            .items
            .into_iter()
            .map(|i| json!({"id":i.id,"version":i.version}))
            .collect();
        ("批次移動筆記", "files.move")
    } else {
        let op: Folder = serde_json::from_value(args).map_err(|_| BAD)?;
        let path = match &op {
            Folder::Create { path }
            | Folder::RemoveEmpty { path }
            | Folder::Move { path, .. }
            | Folder::Rename { path, .. } => path.clone(),
        };
        if !folders::valid(&path) {
            return Err(BAD);
        }
        let existing = folders::list(db, ws).map_err(|_| FAILED)?;
        let explicit: Vec<_> = existing
            .iter()
            .filter(|p| folders::under(p, &path))
            .collect();
        let mut stmt=db.prepare("SELECT id,version FROM notes WHERE workspace_id=?1 AND instr(path,?2||'/')=1 ORDER BY id LIMIT 21").map_err(|_|FAILED)?;
        items = stmt
            .query_map([ws, &path], |r| {
                Ok(json!({"id":r.get::<_,String>(0)?,"version":r.get::<_,i64>(1)?}))
            })
            .map_err(|_| FAILED)?
            .collect::<rusqlite::Result<_>>()
            .map_err(|_| FAILED)?;
        if items.len() > 20 || explicit.len() > 50 {
            return Err("資料夾超過 20 篇或 50 個明確目錄，請手動管理。");
        }
        input["folders"] = json!([path]);
        input["explicit"] = json!(explicit);
        let label = match op {
            Folder::Create { .. } => {
                if !items.is_empty() || !explicit.is_empty() {
                    return Err("資料夾已存在。");
                }
                let mut prefix = String::new();
                for part in path.split('/') {
                    if !prefix.is_empty() {
                        prefix.push('/')
                    }
                    prefix.push_str(part);
                    if !existing.contains(&prefix) {
                        change.add.push(prefix.clone())
                    }
                }
                "新增資料夾"
            }
            Folder::RemoveEmpty { .. } => {
                if !items.is_empty() || explicit.len() != 1 || !existing.contains(&path) {
                    return Err("只可刪除沒有筆記或子目錄的空資料夾。");
                }
                change.remove.push(path);
                "刪除空資料夾"
            }
            Folder::Move { destination, .. } => {
                input["destination"] = json!(destination);
                "移動資料夾"
            }
            Folder::Rename { name, .. } => {
                input["rename"] = json!(name);
                "重新命名資料夾"
            }
        };
        (label, "files.folder")
    };
    if let Some(dest) = input["destination"].as_str()
        && !dest.is_empty()
        && !folders::valid(dest)
    {
        return Err(BAD);
    }
    input["items"] = json!(items);
    let mut preview = if change.empty() {
        batch_move::run(db, input.clone())
            .map_err(|_| "無法移動，請核對版本、同名衝突、Wiki 連結與目的地。")?
    } else {
        json!({"folders":change})
    };
    let token = preview.as_object_mut().and_then(|o| o.remove("token"));
    let plan = json!({"input":input,"preview":preview,"token":token});
    let Some(saved) = approved else {
        let workspace: String = db
            .query_row("SELECT name FROM workspaces WHERE id=?", [ws], |r| r.get(0))
            .map_err(|_| FAILED)?;
        let mut lines = vec![format!("{label} · 工作區 {workspace}")];
        for path in &change.add {
            lines.push(format!("新增目錄 {path}/"));
        }
        for path in &change.remove {
            lines.push(format!("移除空目錄 {path}/"));
        }
        if let Some(mapping) = preview["folders"].as_array() {
            for pair in mapping {
                lines.push(format!("目錄 {} → {}", pair[0], pair[1]));
            }
        }
        if let Some(rows) = preview["items"].as_array() {
            for row in rows {
                let version = items
                    .iter()
                    .find(|i| i["id"] == row["id"])
                    .map(|i| format!("V{}", i["version"]))
                    .unwrap_or_else(|| "關聯筆記".into());
                lines.push(format!(
                    "{} {version} → {} · Wiki 連結 {} 處",
                    row["from"], row["to"], row["links"]
                ));
            }
            lines.push(format!(
                "移動 {} 篇，略過 {} 篇",
                preview["moved"], preview["skipped"]
            ));
        }
        let target = lines.join("\n");
        return Ok(
            json!({"pause":{"kind":"action","payload":{"actionId":action,"label":label,"target":target,
            "impact":"只在目前工作區變更，移動保留檔名與子目錄，並更新列出的 Wiki 連結。寫入本機及同步待辦，不自動同步。","nativeLocalPlan":plan}},
            "toolEvent":{"status":"等待確認"}}),
        );
    };
    if saved != &plan {
        return Err(STALE);
    }
    let mut result = if change.empty() {
        input["action"] = json!("move");
        input["token"] = json!(token);
        batch_move::run(db, input).map_err(|_| STALE)?
    } else {
        let tx = db.unchecked_transaction().map_err(|_| FAILED)?;
        change.save(&tx, ws, None).map_err(|_| STALE)?;
        tx.commit().map_err(|_| FAILED)?;
        preview
    };
    result.as_object_mut().unwrap().remove("token");
    Ok(
        json!({"content":result.to_string(),"stateChanged":true,"toolEvent":{"status":"完成","detail":label}}),
    )
}

#[test]
fn agent_local_constraints() {
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let post = |path: &str, a: Value| store.request(path, "POST", Some(&a.to_string())).body;
    let ws = post("/api/workspaces", json!({"name":"Test"}))["workspace"]["id"].clone();
    let chat = post(
        "/api/conversations",
        json!({"workspaceId":ws,"notesEnabled":false}),
    );
    let cid = chat["conversation"]["id"].as_str().unwrap();
    let run = |name: &str, a: Value| execute(&store, cid, true, name, &a.to_string(), None);
    for name in [
        "get_local_status",
        "list_note_history",
        "read_note_history",
        "batch_move_notes",
        "manage_folder",
    ] {
        assert!(
            execute(&store, cid, false, name, "{}", None)["content"]
                .as_str()
                .unwrap()
                .contains("未授權")
        );
    }
    let n = post(
        "/api/notes",
        json!({"workspaceId":ws,"path":"A.md","body":"new"}),
    )["note"]["id"]
        .clone();
    {
        let db = store.connection.lock().unwrap();
        db.execute("INSERT OR REPLACE INTO local_meta(key,value) VALUES('sync_settings',?)",
            [json!({"origin":"private-origin","dataset":"private-set","lastSync":123,"vectors":true}).to_string()]).unwrap();
        for (scope, body) in [
            (ws.as_str().unwrap(), "舊".repeat(3000)),
            ("other", "unavailable".into()),
        ] {
            db.execute("INSERT INTO note_history(note_id,workspace_id,action,path,title,body,version,revision_id) VALUES(?,?,'update','A.md','A',?,1,?)",
                params![n.as_str().unwrap(),scope,body,scope]).unwrap();
        }
    }
    let foreign = store
        .connection
        .lock()
        .unwrap()
        .last_insert_rowid()
        .to_string();
    let status = run("get_local_status", json!({})).to_string();
    assert!(
        status.contains("workspaceVectors")
            && status.contains("123")
            && !status.contains("private"),
        "{status}"
    );
    let parse = |v: Value| serde_json::from_str::<Value>(v["content"].as_str().unwrap()).unwrap();
    let page = parse(run("list_note_history", json!({"noteId":n})));
    assert!(
        page["entries"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["id"] != foreign)
    );
    let entry = page["entries"][0]["id"].clone();
    let read = |id: Value, offset: usize| {
        run(
            "read_note_history",
            json!({"noteId":n,"entryId":id,"offset":offset}),
        )
    };
    let first = parse(read(entry.clone(), 0));
    assert_eq!(first["next"], 7998);
    assert_eq!(parse(read(entry.clone(), 7998))["next"], Value::Null);
    let wrong = (entry.as_str().unwrap().parse::<i64>().unwrap() + 1).to_string();
    assert_eq!(read(json!(wrong), 0)["toolEvent"]["status"], "失敗");
    let folder = |a: Value| {
        let preview = run("manage_folder", a.clone());
        let plan = &preview["pause"]["payload"]["nativeLocalPlan"];
        assert!(plan.is_object(), "{preview}");
        let committed = execute(
            &store,
            cid,
            true,
            "manage_folder",
            &a.to_string(),
            Some(plan),
        );
        assert_eq!(committed["stateChanged"], true, "{committed}");
    };
    folder(json!({"action":"Create","path":"One/Two"}));
    folder(json!({"action":"Rename","path":"One/Two","name":"Three"}));
    folder(json!({"action":"Move","path":"One/Three","destination":""}));
    folder(json!({"action":"RemoveEmpty","path":"Three"}));
    let a = json!({"action":"RemoveEmpty","path":"One"});
    let plan = run("manage_folder", a.clone())["pause"]["payload"]["nativeLocalPlan"].clone();
    post(
        "/api/notes",
        json!({"workspaceId":ws,"path":"One/B.md","body":"B"}),
    );
    assert_eq!(
        execute(
            &store,
            cid,
            true,
            "manage_folder",
            &a.to_string(),
            Some(&plan)
        )["toolEvent"]["status"],
        "失敗"
    );
    assert!(
        folders::list(&store.connection.lock().unwrap(), ws.as_str().unwrap())
            .unwrap()
            .contains("One")
    );
    assert_eq!(
        run(
            "batch_move_notes",
            json!({"items":[{"id":n,"version":99}],"destination":"One"})
        )["toolEvent"]["status"],
        "失敗"
    );
}
