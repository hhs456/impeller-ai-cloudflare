use super::*;
use std::collections::BTreeMap;

// SQLite v12 stores dimensions in 1..=4096. Reserve 1 for a new model until
// its first validated batch supplies the width. Never persist a 1D vector.
pub(super) const UNKNOWN: usize = 1;
const DEFAULT: &str = "openai/text-embedding-3-small";

fn normalize(payload: &Value) -> Vec<Value> {
    let mut models = BTreeMap::new();
    for row in payload["data"].as_array().into_iter().flatten() {
        let Some(id) = row["id"].as_str() else {
            continue;
        };
        if id.len() > 128
            || !id.contains('/')
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.:/".contains(&b))
        {
            continue;
        }
        if row["architecture"]["input_modalities"]
            .as_array()
            .is_some_and(|a| !a.iter().any(|v| v == "text"))
        {
            continue;
        }
        let price = &row["pricing"]["prompt"];
        let usd = price
            .as_f64()
            .or_else(|| price.as_str()?.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0);
        models.insert(
            id,
            json!({"id":id,"name":row["name"].as_str().unwrap_or(id),"price":usd}),
        );
    }
    models.into_values().collect()
}

async fn fetch() -> Result<Vec<Value>, reqwest::Error> {
    let payload = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()?
        .get(format!(
            "{}/embeddings/models",
            crate::native_ai::OPENROUTER_URL
        ))
        .headers(crate::native_ai::attribution("openrouter"))
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    Ok(normalize(&payload))
}

pub(super) fn list(db: &Connection, fresh: Option<&[Value]>) -> rusqlite::Result<Vec<Value>> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS local_embedding_catalog(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, price REAL)",
    )?;
    if let Some(models) = fresh {
        let tx = db.unchecked_transaction()?;
        tx.execute("DELETE FROM local_embedding_catalog", [])?;
        for model in models {
            tx.execute(
                "INSERT INTO local_embedding_catalog VALUES(?1,?2,?3)",
                params![
                    model["id"].as_str(),
                    model["name"].as_str(),
                    model["price"].as_f64()
                ],
            )?;
        }
        tx.commit()?;
    }
    let mut stmt = db.prepare("WITH ids(id) AS (
        SELECT id FROM local_embedding_catalog UNION SELECT ?1 UNION SELECT 'openai/text-embedding-3-large'
        UNION SELECT model_id FROM semantic_preferences UNION SELECT DISTINCT model_id FROM note_embedding_chunks
    ) SELECT ids.id, coalesce(c.name,ids.id), c.price FROM ids LEFT JOIN local_embedding_catalog c ON c.id=ids.id
        ORDER BY ids.id")?;
    stmt.query_map([DEFAULT], |r| {
        Ok(json!({"id":r.get::<_,String>(0)?,
        "name":r.get::<_,String>(1)?,"price":r.get::<_,Option<f64>>(2)?}))
    })?
    .collect()
}

pub(crate) async fn catalog(store: &LocalStore, refresh: bool) -> ApiReply {
    let fresh = if refresh {
        match fetch().await {
            Ok(rows) if !rows.is_empty() => Some(rows),
            _ => {
                return failure(
                    502,
                    "無法更新 OpenRouter 向量模型清單，仍可使用已保存的選項。",
                );
            }
        }
    } else {
        None
    };
    let Ok(db) = store.connection.lock() else {
        return failure(500, "無法開啟本機資料庫。");
    };
    match list(&db, fresh.as_deref()) {
        Ok(models) => ApiReply {
            status: 200,
            body: json!({"models":models}),
        },
        Err(_) => failure(500, "無法讀取向量模型清單。"),
    }
}

pub(super) fn width(db: &Connection, id: &str) -> rusqlite::Result<usize> {
    let fallback = match id {
        crate::local_embedding::ID => 384,
        DEFAULT => 1536,
        "openai/text-embedding-3-large" => 3072,
        _ => UNKNOWN,
    };
    db.query_row(
        "SELECT coalesce((SELECT dimensions FROM note_embedding_chunks
            WHERE provider='openrouter' AND model_id=?1 ORDER BY created_at DESC LIMIT 1),?2)",
        params![id, fallback],
        |r| r.get(0),
    )
}

pub(crate) fn select(store: &LocalStore, workspace: &str, id: &str) -> ApiReply {
    if id==crate::local_embedding::ID && !crate::local_embedding::installed(){return failure(409,"請先下載本機 E5 模型。");}
    apply(store, workspace, id, id==crate::local_embedding::ID)
}

pub(crate) fn apply(
    store: &LocalStore,
    workspace: &str,
    id: &str,
    verified_endpoint: bool,
) -> ApiReply {
    let Ok(_job) = store.semantic_index.try_lock() else {
        return failure(409, "請先暫停索引工作。");
    };
    let Ok(db) = store.connection.lock() else {
        return failure(500, "無法開啟本機資料庫。");
    };
    if workspace_exists(&db, workspace).is_err() {
        return failure(404, "找不到工作區。");
    }
    if !verified_endpoint && !list(&db, None).is_ok_and(|rows| rows.iter().any(|m| m["id"] == id)) {
        return failure(400, "請從向量模型清單選擇。");
    }
    let result = (|| -> rusqlite::Result<Value> {
        let tx = db.unchecked_transaction()?;
        let width = width(&tx, id)?;
        tx.execute(
            "UPDATE semantic_preferences SET model_id=?1,dimensions=?2,
            updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=1",
            params![id, width],
        )?;
        let s = settings(&tx)?;
        tx.execute(&format!("UPDATE notes AS n SET embedding_status=CASE WHEN EXISTS(
            SELECT 1 FROM note_embedding_chunks c WHERE {CURRENT_VECTOR}) THEN 'ready' ELSE 'pending' END"),
            params![workspace,s.provider,s.model,width,s.chunker])?;
        let value = status(&tx, workspace, &s)?;
        tx.commit()?;
        Ok(value)
    })();
    match result {
        Ok(body) => ApiReply { status: 200, body },
        Err(_) => failure(500, "無法保存向量模型設定。"),
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{create, fixed, note};
    use super::*;
    #[tokio::test]
    async fn embedding_switch_preserves_existing_vectors() {
        let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
        let scope = create(&store, "workspace", json!({"name":"models"}));
        note(&store, &scope, "test", "hello");
        settings_request(&store, &scope, Some(true));
        let provider = fixed();
        index_next(&store, &scope, &provider).await.unwrap();
        let rows = normalize(
            &json!({"data":[{"id":"demo/text","pricing":{"prompt":"0.00001"}},
            {"id":"demo/image","architecture":{"input_modalities":["image"]}}]}),
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["price"], 0.00001);
        list(&store.connection.lock().unwrap(), Some(&rows)).unwrap();
        assert_eq!(select(&store, &scope, "demo/image").status, 400);
        let changed = select(&store, &scope, "demo/text");
        assert_eq!(changed.body["indexed"], 0, "{:?}", changed.body);
        assert_eq!(provider.calls.borrow().len(), 1);
        let done = index_next(&store, &scope, &provider).await.unwrap();
        assert_eq!(done["dimensions"], 3);
        assert_eq!(done["indexed"], 1);
        assert_eq!(select(&store, &scope, DEFAULT).body["indexed"], 1);
        assert_eq!(select(&store, &scope, "demo/text").body["indexed"], 1);
        assert_eq!(provider.calls.borrow().len(), 2);
    }
}
