use super::*;

struct Plan {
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

pub(crate) async fn run(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    store: &LocalStore,
    workspace: &str,
    input: Value,
) -> Result<Value, String> {
    let p = {
        let db = store.connection.lock().map_err(|_| "資料庫忙碌")?;
        plan(&db, workspace, &input)?
    };
    let count = p.targets.len();
    if count == 0 {
        return Ok(json!({"changed":0}));
    }
    let estimate = p
        .price
        .map(|n| {
            format!(
                "約 US$ {:.6}（以 UTF-8 位元組數粗估 token，未扣除快取，實際依服務商計費）",
                n * p.units as f64
            )
        })
        .unwrap_or_else(|| "無本機單價，無法估算，仍可能收費".into());
    let mode = if p.force {
        "強制重建，忽略快取"
    } else {
        "補齊缺少的向量"
    };
    let msg = format!(
        "{mode} · {count} 篇\n將筆記標題、路徑與內容送至 OpenRouter\n模型 {}\n費用 {estimate}\n確定執行？",
        p.model
    );
    if !crate::backup_preview::confirm_operation(window, msg, true)
        .await
        .map_err(|_| "無法確認操作")?
    {
        return Err("已取消，未送出請求。".into());
    }
    let key = crate::native_ai::read_credential(app, "openrouter.active".into()).await?;
    let provider = OpenRouter(key.as_deref());
    for (i, (target, rev)) in p.targets.into_iter().enumerate() {
        index_one(
            store,
            workspace,
            &provider,
            Some(target),
            Some((&p.model, &rev)),
            p.force,
        )
        .await
        .map_err(|e| format!("已處理 {i}/{count} 篇，已停止。{e}"))?;
    }
    Ok(json!({"changed":count}))
}

#[cfg(test)]
pub(super) fn test_count(store: &LocalStore, workspace: &str, input: Value) -> usize {
    plan(&store.connection.lock().unwrap(), workspace, &input)
        .unwrap()
        .targets
        .len()
}
