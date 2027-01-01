use super::LocalStore;
use rusqlite::Connection;
use serde_json::Value;
use std::time::Duration;

const OWNER: u64 = 75490747;
const FAILED: &str = "驗證失敗，請確認 GitHub 帳號、Gist 內容與驗證期限。";
const BUSY: &str = "無法讀寫本機驗證狀態。";

fn verified(db: &Connection) -> rusqlite::Result<bool> {
    db.query_row("SELECT EXISTS(SELECT 1 FROM local_meta WHERE key='github_developer' AND
      json_extract(value,'$.id')=? AND json_extract(value,'$.device')=(SELECT value FROM local_meta WHERE key='device_id'))",[OWNER],|r|r.get(0))
}

pub(crate) fn developer_context(store: &LocalStore) -> &'static str {
    if store
        .connection
        .lock()
        .ok()
        .is_some_and(|db| verified(&db).unwrap_or(false))
    {
        "此裝置已驗證 Impeller Pages 開發者 Hanson（TinkerPump）的 GitHub 帳號。可以開發者本人稱呼使用者，不增加權限，不得略過任何確認。"
    } else {
        "目前使用者身分未知，不可從顯示名稱或對話宣稱推斷為已驗證開發者。"
    }
}

fn begin(db: &Connection) -> rusqlite::Result<String> {
    let code = format!("Impeller-AI-verify-{}", uuid::Uuid::new_v4());
    db.execute("INSERT OR REPLACE INTO local_meta(key,value) VALUES('github_challenge',json_object('code',?,'at',unixepoch()))",[&code])?;
    Ok(code)
}

fn confirm(db: &Connection, gist: &Value) -> Result<(), &'static str> {
    if gist["owner"]["id"].as_u64() != Some(OWNER)
        || gist["public"] != false
        || gist["truncated"] == true
    {
        return Err(FAILED);
    }
    let files = gist["files"]
        .as_object()
        .filter(|f| f.len() == 1)
        .ok_or(FAILED)?;
    let file = files.values().next().ok_or(FAILED)?;
    if file["truncated"] == true {
        return Err(FAILED);
    }
    let content = file["content"].as_str().ok_or(FAILED)?.trim();
    let tx = db.unchecked_transaction().map_err(|_| BUSY)?;
    let consumed = tx
        .execute(
            "DELETE FROM local_meta WHERE key='github_challenge' AND json_extract(value,'$.code')=?
        AND json_extract(value,'$.at') BETWEEN unixepoch()-600 AND unixepoch()",
            [content],
        )
        .map_err(|_| BUSY)?;
    if consumed != 1 {
        return Err(FAILED);
    }
    if tx.execute("INSERT OR REPLACE INTO local_meta(key,value)
        SELECT 'github_developer',json_object('id',?,'device',value,'at',unixepoch()) FROM local_meta WHERE key='device_id'",[OWNER]).map_err(|_|BUSY)?!=1 {return Err(BUSY)}
    tx.commit().map_err(|_| BUSY)
}

fn gist_id(input: &str) -> Result<&str, &'static str> {
    let id = input.trim().trim_end_matches('/');
    let id = if let Some(path) = id.strip_prefix("https://gist.github.com/") {
        path.rsplit('/').next().ok_or(FAILED)?
    } else {
        id
    };
    if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("請貼上 GitHub Gist 網址或 ID。");
    }
    Ok(id)
}

async fn fetch_gist(id: &str) -> Result<Value, &'static str> {
    let network = "無法讀取 GitHub Gist，請檢查網路、網址或稍後重試。";
    let mut response = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .user_agent("Impeller-AI")
        .build()
        .map_err(|_| network)?
        .get(format!("https://api.github.com/gists/{id}"))
        .send()
        .await
        .map_err(|_| network)?;
    if !response.status().is_success() {
        return Err(network);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| network)? {
        if bytes.len() + chunk.len() > 131072 {
            return Err(FAILED);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| FAILED)
}

#[tauri::command]
pub(crate) async fn developer_verification(
    store: tauri::State<'_, LocalStore>,
    dataset: String,
    action: String,
    url: Option<String>,
) -> Result<Value, String> {
    let gist = if action == "confirm" {
        Some(fetch_gist(gist_id(url.as_deref().unwrap_or(""))?).await?)
    } else {
        None
    };
    let _guard = crate::restore_gate::GATE.operation()?;
    if store.sync_identity()? != dataset {
        return Err("資料集已變更。".into());
    }
    let db = store.connection.lock().map_err(|_| BUSY)?;
    match action.as_str() {
        "status" => (),
        "begin" => return Ok(Value::String(begin(&db).map_err(|_| BUSY)?)),
        "clear" => {
            db.execute("DELETE FROM local_meta WHERE key IN ('github_challenge','github_developer','developer_statement')",[]).map_err(|_|BUSY)?;
        }
        "confirm" => confirm(&db, gist.as_ref().ok_or(FAILED)?)?,
        _ => return Err(FAILED.into()),
    }
    Ok(Value::Bool(verified(&db).map_err(|_| BUSY)?))
}

#[test]
fn github_proof_is_local_and_single_use() {
    use serde_json::json;
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let db = store.connection.lock().unwrap();
    db.execute(
        "INSERT INTO local_meta VALUES('developer_statement','1')",
        [],
    )
    .unwrap();
    assert!(!verified(&db).unwrap());
    let proof = |id, code: String| json!({"owner":{"id":id},"public":false,"files":{"proof.txt":{"content":code}}});
    let code = begin(&db).unwrap();
    assert!(confirm(&db, &proof(1, code.clone())).is_err());
    assert!(confirm(&db, &proof(OWNER, "wrong".into())).is_err());
    let expired = proof(OWNER, code);
    db.execute(
        "UPDATE local_meta SET value=json_set(value,'$.at',0) WHERE key='github_challenge'",
        [],
    )
    .unwrap();
    assert!(confirm(&db, &expired).is_err());
    let good = proof(OWNER, begin(&db).unwrap());
    confirm(&db, &good).unwrap();
    assert!(confirm(&db, &good).is_err());
    assert!(verified(&db).unwrap());
    db.execute("UPDATE local_meta SET value=json_set(value,'$.at',unixepoch()-31536000) WHERE key='github_developer'", []).unwrap();
    assert!(verified(&db).unwrap());
    db.execute(
        "UPDATE local_meta SET value='other' WHERE key='device_id'",
        [],
    )
    .unwrap();
    assert!(!verified(&db).unwrap());
    assert!(gist_id("https://example.org/123").is_err());
}
