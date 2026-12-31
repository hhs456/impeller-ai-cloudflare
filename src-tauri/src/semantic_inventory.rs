use super::*;
use sha2::{Digest, Sha256};

#[derive(serde::Deserialize)]
struct Key {
    provider: String,
    model: String,
    dimensions: usize,
    chunker: i64,
}

fn list(db: &Connection, workspace: &str) -> rusqlite::Result<Value> {
    let s = settings(db)?;
    let valid_revision = valid_revision!();
    let mut stmt = db.prepare(&format!(
        "SELECT c.provider,c.model_id,c.dimensions,c.chunker_version,
         count(DISTINCT c.note_id),sum(length(c.vector)),
         count(DISTINCT CASE WHEN {valid_revision} THEN n.id END)
         FROM note_embedding_chunks c JOIN notes n ON n.id=c.note_id
         WHERE c.workspace_id=?1 GROUP BY 1,2,3,4 ORDER BY 2,1,3,4"
    ))?;
    let rows = stmt.query_map([workspace], |row| {
        let provider: String = row.get(0)?;
        let model: String = row.get(1)?;
        let dimensions: usize = row.get(2)?;
        let chunker: i64 = row.get(3)?;
        let count: usize = row.get(4)?;
        let valid: usize = row.get(6)?;
        Ok(json!({"active":provider==s.provider && model==s.model && dimensions==s.dimensions && chunker==s.chunker,
            "provider":provider,"source":if model==crate::local_embedding::ID {"本機 E5"} else if model.starts_with("custom/") {"自訂連線"} else {"OpenRouter / OpenAI"},"model":model,"dimensions":dimensions,"chunker":chunker,
            "stored":count,"indexed":if chunker==s.chunker {valid} else {0},
            "bytes":row.get::<_,i64>(5)?}))
    })?;
    Ok(Value::Array(rows.collect::<rusqlite::Result<_>>()?))
}

const FILTER: &str =
    "workspace_id=?1 AND provider=?2 AND model_id=?3 AND dimensions=?4 AND chunker_version=?5";

fn preview(db: &Connection, ws: &str, k: &Key) -> rusqlite::Result<(String, usize, Vec<u8>)> {
    let name = db.query_row("SELECT name FROM workspaces WHERE id=?", [ws], |r| r.get(0))?;
    let mut stmt = db.prepare(&format!("SELECT id,note_id,revision_id,created_at FROM note_embedding_chunks WHERE {FILTER} ORDER BY id"))?;
    let mut rows = stmt.query(params![ws, k.provider, k.model, k.dimensions, k.chunker])?;
    let mut hash = Sha256::new();
    let mut count = 0;
    while let Some(row) = rows.next()? {
        for i in 0..4 {
            let field: String = row.get(i)?;
            hash.update(field.len().to_le_bytes());
            hash.update(field);
        }
        count += 1;
    }
    Ok((name, count, hash.finalize().to_vec()))
}

fn clear(
    db: &Connection,
    ws: &str,
    k: &Key,
    approved: &(String, usize, Vec<u8>),
) -> rusqlite::Result<()> {
    let tx = db.unchecked_transaction()?;
    if approved.1 == 0 || &preview(&tx, ws, k)? != approved {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    tx.execute(
        &format!("DELETE FROM note_embedding_chunks WHERE {FILTER}"),
        params![ws, k.provider, k.model, k.dimensions, k.chunker],
    )?;
    let s = settings(&tx)?;
    tx.execute(&format!("UPDATE notes AS n SET embedding_status='pending' WHERE workspace_id=?1 AND embedding_status='ready' AND NOT EXISTS(SELECT 1 FROM note_embedding_chunks c WHERE {CURRENT_VECTOR})"),
        params![ws,s.provider,s.model,s.dimensions,s.chunker])?;
    tx.commit()
}

pub(crate) async fn request(
    store: &LocalStore,
    window: tauri::WebviewWindow,
    ws: &str,
    method: &str,
    body: Option<&str>,
) -> Result<ApiReply, String> {
    let lock = || store.connection.lock().map_err(|_| "無法開啟本機資料庫。");
    if method == "POST" {
        let k: Key = serde_json::from_str(body.unwrap_or("")).map_err(|_| "索引範圍無效。")?;
        let target = preview(&*lock()?, ws, &k).map_err(|_| "找不到索引。")?;
        if target.1 == 0 {
            return Err("沒有可清除的向量。".into());
        }
        let msg = format!(
            "清除工作區「{}」的本機向量？\n{} · {} · {} 維 · 切段 v{}，共 {} 個片段。\n保留筆記與雲端資料。再次同步可能取回向量，重新建立可能產生費用。",
            target.0, if k.model==crate::local_embedding::ID {"本機 E5"} else if k.model.starts_with("custom/") {"自訂連線"} else {&k.provider}, k.model, k.dimensions, k.chunker, target.1
        );
        if !crate::backup_preview::confirm_operation(window, msg, false)
            .await
            .map_err(|_| "無法開啟確認視窗。")?
        {
            return Err("已取消，未清除索引。".into());
        }
        clear(&*lock()?, ws, &k, &target).map_err(|_| "索引可能已變更，請重新檢查。")?;
    } else if method != "GET" {
        return Err("不支援此操作。".into());
    }
    let body = list(&*lock()?, ws).map_err(|_| "無法讀取本機索引。")?;
    Ok(ApiReply { status: 200, body })
}

#[cfg(test)]
mod tests {
    use super::super::tests::{create, fixed, note};
    use super::*;
    #[tokio::test]
    async fn inventory_is_scoped_and_rechecks_before_clear() {
        let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let ws = create(&store, "workspace", json!({"name":"測試"}));
        let other = create(&store, "workspace", json!({"name":"其他"}));
        settings_request(&store, &ws, Some(true));
        for w in [&ws, &other] {
            note(&store, w, "甲", "測試筆記");
            index_next(&store, w, &fixed()).await.unwrap();
        }
        let db = store.connection.lock().unwrap();
        let rows = list(&db, &ws).unwrap();
        assert_eq!(rows[0]["indexed"], 1);
        let k: Key = serde_json::from_value(rows[0].clone()).unwrap();
        let old = preview(&db, &ws, &k).unwrap();
        db.execute(
            "UPDATE note_embedding_chunks SET revision_id='old' WHERE workspace_id=?",
            [&ws],
        )
        .unwrap();
        assert_eq!(list(&db, &ws).unwrap()[0]["indexed"], 0);
        assert!(clear(&db, &ws, &k, &old).is_err());
        clear(&db, &ws, &k, &preview(&db, &ws, &k).unwrap()).unwrap();
        assert_eq!(list(&db, &ws).unwrap(), json!([]));
        assert_eq!(list(&db, &other).unwrap()[0]["indexed"], 1);
    }
}
