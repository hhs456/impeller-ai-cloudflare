use super::*;

pub(super) struct Plan {
    targets: Vec<(IndexTarget, String)>,
    model: String,
    units: usize,
    price: Option<f64>,
    force: bool,
}

fn plan(db: &Connection, workspace: &str, input: &Value) -> Result<Plan, String> {
    let bad = "選取或版本已變更，請重新選取。";
    let s = settings(db).map_err(|_| bad)?;
    if !s.enabled || s.chunker != CURRENT_CHUNKER {
        return Err("請先在設定啟用語意搜尋。".into());
    }
    let price = if db
        .table_exists(None, "local_embedding_catalog")
        .map_err(|_| bad)?
    {
        db.query_row(
            "SELECT price FROM local_embedding_catalog WHERE id=?",
            [&s.model],
            |r| r.get::<_, Option<f64>>(0),
        )
        .optional()
        .map_err(|_| bad)?
        .flatten()
    } else {
        None
    };
    let force = input["force"].as_bool().ok_or(bad)?;
    let mut seen = std::collections::HashSet::new();
    let mut targets = vec![];
    let mut units = 0;
    for row in input["items"]
        .as_array()
        .filter(|a| !a.is_empty() && a.len() <= 500)
        .ok_or(bad)?
    {
        let id = row["id"].as_str().ok_or(bad)?;
        if !seen.insert(id) {
            return Err(bad.into());
        }
        let (note,ready)=db.query_row(&format!("SELECT n.path,n.title,n.body,n.version,n.revision_id,EXISTS(SELECT 1 FROM note_embedding_chunks c WHERE {CURRENT_VECTOR}) FROM notes n WHERE workspace_id=?1 AND n.id=?6"),
            params![workspace,s.provider,s.model,s.dimensions,s.chunker,id],|r|Ok((SemanticNote{id:id.into(),workspace_id:workspace.into(),path:r.get(0)?,title:r.get(1)?,body:r.get(2)?,version:r.get(3)?,revision_id:r.get(4)?},r.get::<_,bool>(5)?))).map_err(|_|bad)?;
        if row["version"] != note.version || row["path"] != note.path {
            return Err(bad.into());
        }
        if ready && !force {
            continue;
        }
        units += chunk_note(&note)
            .iter()
            .map(|chunk| chunk.len())
            .sum::<usize>();
        targets.push((
            IndexTarget {
                note_id: id.into(),
                version: note.version,
            },
            note.revision_id,
        ));
    }
    Ok(Plan {
        targets,
        model: s.model,
        units,
        price,
        force,
    })
}

pub(super) fn remaining(db: &Connection, batch: &str, id: &str) -> rusqlite::Result<bool> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS semantic_rebuild(
        batch TEXT NOT NULL,note_id TEXT NOT NULL,chunk_id TEXT NOT NULL,
        PRIMARY KEY(batch,note_id), FOREIGN KEY(chunk_id) REFERENCES note_embedding_chunks(id) ON DELETE CASCADE)")?;
    let cfg = settings(db)?;
    db.query_row(&format!("SELECT NOT EXISTS(SELECT 1 FROM semantic_rebuild b
        JOIN note_embedding_chunks c ON c.id=b.chunk_id JOIN notes n ON n.id=b.note_id
        WHERE b.batch=?1 AND n.id=?6 AND {CURRENT_VECTOR})"),
        params![batch,cfg.provider,cfg.model,cfg.dimensions,cfg.chunker,id], |r| r.get(0))
}

pub(crate) async fn run(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    store: &LocalStore,
    workspace: &str,
    input: Value,
) -> Result<Value, String> {
    let mut p = {
        let db = store.connection.lock().map_err(|_| "資料庫忙碌")?;
        plan(&db, workspace, &input)?
    };
    use crate::native_ai::services;
    use sha2::{Digest, Sha256};
    let account = services::selected(&app,workspace,"","index")?;
    let total = p.targets.len();
    let batch = if p.force {
        p.targets.sort_by(|a,b| a.0.note_id.cmp(&b.0.note_id));
        let revisions = p.targets.iter().map(|(t,r)| (&t.note_id,t.version,r)).collect::<Vec<_>>();
        let id = format!("{:x}", Sha256::digest(json!([workspace,account,p.model,CURRENT_CHUNKER,revisions]).to_string()));
        let db = store.connection.lock().map_err(|_| "資料庫忙碌")?;
        let mut pending = Vec::new();
        for entry in p.targets {
            if remaining(&db,&id,&entry.0.note_id).map_err(|_| "無法核對重建進度")? {
                pending.push(entry);
            }
        }
        p.targets = pending;
        Some(id)
    } else { None };
    let finish = || -> Result<(), String> {
        if let Some(id) = &batch {
            store.connection.lock().map_err(|_| "資料庫忙碌")?
                .execute("DELETE FROM semantic_rebuild WHERE batch=?", [id]).map_err(|_| "無法結束重建")?;
        }
        Ok(())
    };
    let count = p.targets.len();
    if count == 0 {
        finish()?;
        return Ok(json!({"changed":0}));
    }
    let key = crate::native_ai::services::key(&app,workspace,"","index").await?;
    let (service,_):(String,String)=serde_json::from_str(key.as_deref().unwrap_or("")).map_err(|_|"請先設定索引連線")?;
    embedding_destination(&service,&p.model)?;
    let estimate = if service=="openai"{"依 OpenAI API 實際用量計費".to_owned()}else{estimate(&p)};
    let mode = if count < total {
        "接續強制重建，略過已完成項目，估價上限按原批次計算"
    } else if p.force {
        "強制重建，忽略快取"
    } else {
        "補齊缺少的向量"
    };
    let msg = format!(
        "{mode} · {count} 篇\n將筆記標題、路徑與內容送至 {service}\n模型 {}\n費用 {estimate}\n確定執行？",
        p.model
    );
    if !crate::backup_preview::confirm_operation(window.clone(), msg, true)
        .await
        .map_err(|_| "無法確認操作")?
    {
        return Err("已取消，未送出請求。".into());
    }
    let report = |done: usize| {
        use tauri::Emitter;
        if let Some(id) = input["progressId"].as_str() {
            let _ = window.emit("selection-index-progress", json!({
                "id": id, "done": done, "total": count
            }));
        }
    };
    report(0);
    let provider = IndexService(key.as_deref());
    for (i, (target, rev)) in p.targets.into_iter().enumerate() {
        if services::selected(&app,workspace,"","index")? != account || services::key(&app,workspace,"","index").await? != key {
            return Err("索引連線已變更，請重新確認。".into());
        }
        index_one(
            store,
            workspace,
            &provider,
            Some(target),
            Some((&p.model, &rev)),
            p.force,
            batch.as_deref(),
        )
        .await
        .map_err(|e| format!("已處理 {i}/{count} 篇，已停止。{e}"))?;
        report(i + 1);
    }
    finish()?;
    Ok(json!({"changed":count}))
}

#[cfg(test)]
pub(super) fn test_count(store: &LocalStore, workspace: &str, input: Value) -> usize {
    plan(&store.connection.lock().unwrap(), workspace, &input)
        .unwrap()
        .targets
        .len()
}

fn estimate(p: &Plan) -> String {
    p.price
        .map(|n| {
            format!(
                "約 US$ {:.6}（以 UTF-8 位元組數粗估 token，未扣除快取，實際依服務商計費）",
                n * p.units as f64
            )
        })
        .unwrap_or_else(|| "無本機單價，無法估算，仍可能收費".into())
}

pub(super) fn agent_plan(
    store: &LocalStore,
    cid: &str,
    once: bool,
    raw: &str,
) -> Result<(String, Plan, Value, String), String> {
    let bad = "請指定 noteIds 或 allPending=true，僅限目前工作區。";
    let args: Value = serde_json::from_str(raw).map_err(|_| bad)?;
    if args.as_object().is_none_or(|a| a.len() != 1) {
        return Err(bad.into());
    }
    let db = store.connection.lock().map_err(|_| "資料庫忙碌")?;
    let (ws,name):(String,String)=db.query_row("SELECT w.id,w.name FROM conversations c JOIN workspaces w ON w.id=c.workspace_id WHERE c.id=?1 AND (c.notes_enabled=1 OR ?2)",
        params![cid,once],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|_|"請先授權存取目前工作區筆記。")?;
    let cfg = settings(&db).map_err(|_| "無法取得索引設定。")?;
    let mut items = Vec::new();
    if args["allPending"] == true {
        let mut stmt=db.prepare(&format!("SELECT n.id,n.path,n.version FROM notes n WHERE n.workspace_id=?1 AND NOT EXISTS(SELECT 1 FROM note_embedding_chunks c WHERE {CURRENT_VECTOR}) ORDER BY n.id LIMIT 501")).map_err(|_|bad)?;
        let rows=stmt.query_map(params![ws,cfg.provider,cfg.model,cfg.dimensions,cfg.chunker], |r| Ok(json!({"id":r.get::<_,String>(0)?,"path":r.get::<_,String>(1)?,"version":r.get::<_,i64>(2)?}))).map_err(|_|bad)?;
        for row in rows {
            items.push(row.map_err(|_| bad)?);
        }
        if items.len() > 500 {
            return Err("超過 500 篇，請改到設定 → 索引管理分批建立。".into());
        }
    } else {
        let ids = args["noteIds"]
            .as_array()
            .filter(|a| !a.is_empty() && a.len() <= 500)
            .ok_or(bad)?;
        for id in ids {
            let item=db.query_row("SELECT path,version FROM notes WHERE workspace_id=?1 AND id=?2",params![ws,id.as_str().ok_or(bad)?],
                |r|Ok(json!({"id":id,"path":r.get::<_,String>(0)?,"version":r.get::<_,i64>(1)?}))).map_err(|_|bad)?;
            items.push(item);
        }
    }
    if items.is_empty() {
        return Err("目前沒有待建立的語意索引。".into());
    }
    let p = plan(&db, &ws, &json!({"items":items,"force":false}))?;
    let targets = p
        .targets
        .iter()
        .map(|(t, rev)| json!([t.note_id, t.version, rev]))
        .collect::<Vec<_>>();
    let paths = items
        .iter()
        .filter(|row| p.targets.iter().any(|(t, _)| row["id"] == t.note_id))
        .map(|row| format!("{} V{}", row["path"], row["version"]))
        .collect::<Vec<_>>()
        .join("\n");
    let binding = json!({"workspace":ws,"name":name,"model":p.model,"targets":targets,"price":p.price,"units":p.units});
    Ok((ws, p, binding, paths))
}

pub(crate) async fn agent_index(
    store: &LocalStore,
    cid: &str,
    once: bool,
    raw: &str,
    key: &str,
    saved: Option<&Value>,
    cancel: &tokio::sync::watch::Receiver<bool>,
) -> Value {
    run_agent_index(store, cid, once, raw, &IndexService(Some(key)), saved, cancel).await
}

pub(super) async fn run_agent_index(
    store: &LocalStore,
    cid: &str,
    once: bool,
    raw: &str,
    provider: &impl EmbeddingProvider,
    saved: Option<&Value>,
    cancel: &tokio::sync::watch::Receiver<bool>,
) -> Value {
    let fail = |msg: String, n: usize| json!({"content":msg,"stateChanged":n>0,"toolEvent":{"status":"失敗","detail":format!("已處理 {n} 篇")}});
    let (ws, p, binding, paths) = match agent_plan(store, cid, once, raw) {
        Ok(v) => v,
        Err(e) => return fail(e, 0),
    };
    let count = p.targets.len();
    if count == 0 {
        return json!({"content":"所選筆記已有索引，未發送請求。","toolEvent":{"status":"已索引"}});
    }
    let Some(saved) = saved else {
        if paths.chars().count() > 99000 {
            return fail("完整路徑清單超出確認卡上限，請分批指定筆記。".into(),0);
        }
        return json!({"pause":{"kind":"action","payload":{
            "actionId":"settings.vectors","label":"建立缺少的語意索引",
            "target":format!("工作區 {} · {count} 篇\n{paths}",binding["name"]),
            "impact":format!("將標題、路徑及內容送至指定索引服務（{}），可能收費。{}。中途停止會保留已完成的索引。",p.model,estimate(&p)),
            "nativeIndexPlan":binding
        }},"toolEvent":{"status":"等待操作確認"}});
    };
    if *saved != binding {
        return fail("筆記、模型或費用已變更，請重新預覽。".into(), 0);
    }
    for (i, (target, rev)) in p.targets.into_iter().enumerate() {
        if *cancel.borrow() {
            return fail(format!("已停止，已處理 {i}/{count} 篇。"), i);
        }
        if let Err(e) = index_one(
            store,
            &ws,
            provider,
            Some(target),
            Some((&p.model, &rev)),
            false,
            None,
        )
        .await
        {
            return fail(format!("已處理 {i}/{count} 篇，已停止。{e}"), i);
        }
    }
    json!({"content":format!("已完成 {count} 篇語意索引。"),"stateChanged":true,"toolEvent":{"status":"完成","detail":format!("{count} 篇語意索引")}})
}
