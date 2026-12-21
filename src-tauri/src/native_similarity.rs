use super::super::{
    conversation_by_id, conversation_revision, insert_note, new_id, record_operation,
    title_from_path, validate_path,
};
use super::*;
use sha2::{Digest, Sha256};

type ReviewResult<T> = Result<T, &'static str>;
const CHANGED: &str = "建立條件、筆記或索引已變更，請重新提出要求。";
const READ_ERROR: &str = "無法驗證目標工作區，未建立筆記。";

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Draft {
    workspace_id: String,
    path: String,
    body: Option<String>,
    #[serde(default)]
    anchor_current_conversation: bool,
}

impl Draft {
    fn parse(args: &str) -> ReviewResult<Self> {
        let mut d: Self = serde_json::from_str(args).map_err(|_| "建立參數無效。")?;
        d.path = d.path.trim().replace('\\', "/");
        if validate_path(&d.path).is_err()
            || d.path.contains(':')
            || d.path.split('/').count() > 12
            || d.path
                .split('/')
                .any(|part| part.starts_with('.') || part.encode_utf16().count() > 180)
        {
            return Err("筆記路徑無效。");
        }
        d.body
            .get_or_insert_with(|| format!("# {}\n\n", title_from_path(&d.path)));
        Ok(d)
    }
}

struct Snapshot {
    stamp: String,
    name: String,
    config: Settings,
    total: i64,
    indexed: i64,
}

fn complete_notes(db: &Connection, w: &str, cfg: &Settings) -> rusqlite::Result<i64> {
    let mut notes = db.prepare(
        "SELECT id,path,title,body,version,revision_id FROM notes WHERE workspace_id=?1",
    )?;
    let mut chunks = db.prepare(&format!(
        "SELECT c.chunk_index,c.chunk_text FROM note_embedding_chunks c
        JOIN notes n ON {CURRENT_VECTOR} WHERE n.id=?1 ORDER BY c.chunk_index"
    ))?;
    let mut complete = 0;
    let mut rows = notes.query([w])?;
    while let Some(r) = rows.next()? {
        let note = SemanticNote {
            id: r.get(0)?,
            workspace_id: w.to_owned(),
            path: r.get(1)?,
            title: r.get(2)?,
            body: r.get(3)?,
            version: r.get(4)?,
            revision_id: r.get(5)?,
        };
        let expected = chunk_note(&note);
        let mut current = chunks.query(params![
            note.id,
            cfg.provider,
            cfg.model,
            cfg.dimensions,
            cfg.chunker
        ])?;
        let mut index = 0;
        while let Some(row) = current.next()? {
            if row.get::<_, usize>(0)? != index
                || expected.get(index) != Some(&row.get::<_, String>(1)?)
            {
                index = 0;
                break;
            }
            index += 1;
        }
        if index > 0 && index == expected.len() {
            complete += 1
        }
    }
    Ok(complete)
}

fn snapshot(db: &Connection, d: &Draft, cid: &str, once: bool) -> ReviewResult<Snapshot> {
    let w = &d.workspace_id;
    let c = conversation_by_id(db, cid)
        .ok()
        .flatten()
        .ok_or(READ_ERROR)?;
    if !once && c["notes_enabled"] != 1 {
        return Err("筆記權限已變更，未建立筆記。");
    }
    if d.anchor_current_conversation && (c["workspace_id"] != *w || !c["note_id"].is_null()) {
        return Err("目前對話無法錨定至此筆記。");
    }
    let name: String = db
        .query_row("SELECT name FROM workspaces WHERE id=?1", [w], |r| r.get(0))
        .map_err(|_| READ_ERROR)?;
    if db.query_row("SELECT EXISTS(SELECT 1 FROM notes WHERE workspace_id=?1 AND (path=?2 OR lower(title)=lower(?3)))",params![w,d.path,title_from_path(&d.path)],|r|r.get::<_,bool>(0)).map_err(|_|READ_ERROR)?{
        return Err("同路徑或同標題筆記已存在，未建立筆記。")
    }
    let config = settings(db).map_err(|_| READ_ERROR)?;
    let (total, mut indexed) = coverage(db, w, &config).map_err(|_| READ_ERROR)?;
    if config.enabled && config.chunker == CURRENT_CHUNKER && indexed == total && total > 0 {
        indexed = complete_notes(db, w, &config).map_err(|_| READ_ERROR)?;
    }
    // Bind the card to the reviewed revisions and immutable chunk IDs. Reindexing issues new IDs.
    let mut hash = Sha256::new();
    hash.update(format!("{config:?}").as_bytes());
    hash.update(
        json!([name, w, cid, c["note_id"], total, indexed])
            .to_string()
            .as_bytes(),
    );
    let mut stmt=db.prepare("SELECT n.id,n.revision_id,n.version,c.id FROM notes n LEFT JOIN note_embedding_chunks c ON c.note_id=n.id AND c.workspace_id=n.workspace_id WHERE n.workspace_id=?1 ORDER BY n.id,c.id").map_err(|_|READ_ERROR)?;
    let mut rows = stmt.query([w]).map_err(|_| READ_ERROR)?;
    while let Some(r) = rows.next().map_err(|_| READ_ERROR)? {
        let row = (
            r.get::<_, String>(0).map_err(|_| READ_ERROR)?,
            r.get::<_, String>(1).map_err(|_| READ_ERROR)?,
            r.get::<_, i64>(2).map_err(|_| READ_ERROR)?,
            r.get::<_, Option<String>>(3).map_err(|_| READ_ERROR)?,
        );
        hash.update(json!(row).to_string().as_bytes());
    }
    Ok(Snapshot {
        stamp: format!("{:x}", hash.finalize()),
        name,
        config,
        total,
        indexed,
    })
}

fn candidates(
    db: &Connection,
    w: &str,
    s: &Snapshot,
    q: &[f32],
) -> Option<ReviewResult<Vec<Value>>> {
    let cfg = &s.config;
    let mut stmt=db.prepare(&format!("SELECT n.id,n.title,n.path,n.version,c.vector FROM notes n JOIN note_embedding_chunks c ON {CURRENT_VECTOR} WHERE n.workspace_id=?1 ORDER BY c.id")).ok()?;
    let mut rows = stmt
        .query(params![
            w,
            cfg.provider,
            cfg.model,
            cfg.dimensions,
            cfg.chunker
        ])
        .ok()?;
    let mut best: Vec<(f64, Value)> = vec![];
    let mut count = 0;
    let qnorm = norm(q)?;
    while let Some(row) = rows.next().ok()? {
        let v = decode_vector(row.get_ref(4).ok()?.as_blob().ok()?, cfg.dimensions)?;
        let dot: f64 = q
            .iter()
            .zip(&v)
            .map(|(x, y)| f64::from(*x) * f64::from(*y))
            .sum();
        let score = dot / (qnorm * norm(&v)?);
        count += 1;
        if score < 0.9 {
            continue;
        }
        best.push((score,json!({"id":row.get::<_,String>(0).ok()?,"title":row.get::<_,String>(1).ok()?,"path":row.get::<_,String>(2).ok()?,"version":row.get::<_,i64>(3).ok()?,"score":score})));
        best.sort_by(|a, b| b.0.total_cmp(&a.0));
        best.truncate(50);
    }
    let mut unique = Vec::new();
    for (_, item) in best {
        if !unique.iter().any(|v: &Value| v["id"] == item["id"]) {
            unique.push(item)
        }
    }
    if count >= 50 && unique.is_empty() {
        return None;
    }
    if count >= 50 || unique.len() > 5 {
        return Some(Err("相似候選無法完整列出，未建立筆記。"));
    }
    Some(Ok(unique))
}

pub(crate) async fn preview(
    store: &LocalStore,
    args: &str,
    cid: &str,
    once: bool,
    key: &str,
) -> ReviewResult<Value> {
    review(store, args, cid, once, &OpenRouter(Some(key))).await
}

async fn review(
    store: &LocalStore,
    args: &str,
    cid: &str,
    once: bool,
    provider: &impl EmbeddingProvider,
) -> ReviewResult<Value> {
    let d = Draft::parse(args)?;
    let s = {
        let db = store.connection.lock().map_err(|_| READ_ERROR)?;
        snapshot(&db, &d, cid, once)?
    };
    let body = d.body.as_deref().unwrap();
    let mut warning = None;
    let mut matches = Vec::new();
    let mut usage = Value::Null;
    if !s.config.enabled || s.config.chunker != CURRENT_CHUNKER {
        warning = Some("語意搜尋未啟用或索引設定不相容".to_owned())
    } else if s.indexed < s.total {
        warning = Some(format!(
            "部分筆記尚未完成索引，共 {} 篇",
            s.total - s.indexed
        ))
    } else if s.total > 0 {
        let text = format!("{}\n{}\n\n{body}", title_from_path(&d.path), d.path);
        let mut units = 0;
        let input = text
            .chars()
            .take_while(|c| {
                units += c.len_utf16();
                units <= 4000
            })
            .collect::<String>();
        match provider.embed(&s.config, &[input]).await {
            Ok(e) if valid_vectors(&e.vectors, 1, s.config.dimensions) => {
                usage = store
                    .record_chat_usage(cid, &s.config.model, "embedding", &e.usage)
                    .map_err(|_| "無法記錄比對用量。")?;
                usage["call_id"] = json!(e.usage.call_id);
                let db = store.connection.lock().map_err(|_| READ_ERROR)?;
                if snapshot(&db, &d, cid, once)?.stamp != s.stamp {
                    return Err(CHANGED);
                }
                match candidates(&db, &d.workspace_id, &s, &e.vectors[0]) {
                    None => warning = Some("向量搜尋無法完整比對".into()),
                    Some(items) => matches = items?,
                }
            }
            _ => warning = Some("無法產生比對向量".into()),
        }
    }
    let mut target = format!("工作區 {}；新筆記 {}；初始正文：\n{body}\n", s.name, d.path);
    let (action, label, impact, status) = if let Some(reason) = warning {
        target.push_str(&format!("相似內容檢查未完成（{reason}）。"));
        (
            "notes.create-similarity-unavailable",
            "在檢查不完整時建立筆記",
            "可能存在未比對的相似筆記。核准後只新增指定路徑，不會覆寫。",
            "confirmed-incomplete",
        )
    } else if !matches.is_empty() {
        target.push_str("可能相似項目：");
        for item in &matches {
            target.push_str(&format!(
                "\n{}（{}，相似度 {:.2}，版本 V{}）",
                item["title"].as_str().unwrap(),
                item["path"].as_str().unwrap(),
                item["score"].as_f64().unwrap(),
                item["version"]
            ))
        }
        (
            "notes.create-similar",
            "確認後建立筆記",
            "相似度僅供參考。核准後只新增指定路徑，不會修改候選筆記。",
            "confirmed-candidates",
        )
    } else {
        target.push_str("相似內容檢查完成，未找到達門檻的候選。");
        (
            "notes.create",
            "確認建立筆記",
            "核准後只新增指定路徑，不會覆寫。",
            "complete",
        )
    };
    let anchor = if d.anchor_current_conversation {
        "建立後會將目前對話錨定至此筆記。"
    } else {
        ""
    };
    Ok(
        json!({"content":"","toolEvent":{"name":"create_note","status":"等待操作確認","detail":label},"embeddingUsage":usage,
        "pause":{"kind":"action","payload":{"actionId":action,"label":label,"target":target,"impact":format!("{anchor}{impact}"),
        "nativeCreateReview":{"stamp":s.stamp,"status":status,"candidates":matches}}}}),
    )
}

pub(crate) fn commit(
    store: &LocalStore,
    args: &str,
    cid: &str,
    once: bool,
    review: &Value,
) -> ReviewResult<Value> {
    let d = Draft::parse(args)?;
    let db = store.connection.lock().map_err(|_| READ_ERROR)?;
    let tx = db.unchecked_transaction().map_err(|_| READ_ERROR)?;
    if review["stamp"] != snapshot(&tx, &d, cid, once)?.stamp {
        return Err(CHANGED);
    }
    let w = &d.workspace_id;
    let group = d.anchor_current_conversation.then(|| new_id("group"));
    let result = insert_note(&tx, w, &d.path, d.body.as_deref().unwrap(), group.as_deref())
        .map_err(|_| "建立筆記失敗。")?;
    let note = &result["note"];
    if d.anchor_current_conversation {
        let base = conversation_revision(&tx, cid).map_err(|_| CHANGED)?;
        let revision = new_id("rev");
        if tx.execute("UPDATE conversations SET note_id=?1,revision_id=?2 WHERE id=?3 AND workspace_id=?4 AND note_id IS NULL",params![note["id"].as_str(),revision,cid,w]).map_err(|_|CHANGED)?!=1{return Err(CHANGED)}
        let current = conversation_by_id(&tx, cid).ok().flatten().ok_or(CHANGED)?;
        record_operation(
            &tx,
            "conversation",
            cid,
            w,
            Some(&base),
            &revision,
            &current,
            group.as_deref(),
        )
        .map_err(|_| CHANGED)?;
    }
    tx.commit().map_err(|_| READ_ERROR)?;
    Ok(
        json!({"newAnchor":if d.anchor_current_conversation{note["id"].clone()}else{Value::Null},"content":json!({"note":note,"anchored":d.anchor_current_conversation,"similarityReview":{"status":review["status"],"candidates":review["candidates"]}}).to_string(),"stateChanged":true,"toolEvent":{"name":"create_note","status":"已建立","detail":d.path}}),
    )
}

#[cfg(test)]
mod tests {
    use super::super::tests::{create, fixed, note, update};
    use super::*;
    use std::path::Path;

    fn setup() -> (LocalStore, String, String, String) {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let home = create(&store, "workspace", json!({"name":"研究"}));
        let talk = create(
            &store,
            "conversation",
            json!({"workspaceId":home,"notesEnabled":true}),
        );
        let args=json!({"workspaceId":home,"path":"新紀錄.md","body":"再生電力","anchorCurrentConversation":true}).to_string();
        (store, home, talk, args)
    }

    #[tokio::test]
    async fn create_similarity_requires_complete_current_index_and_confirmation() {
        let (store, w, cid, args) = setup();
        let mut p = fixed();
        let original = note(&store, &w, "設備", "太陽能");
        let disabled = review(&store, &args, &cid, false, &p).await.unwrap();
        assert_eq!(
            disabled["pause"]["payload"]["actionId"],
            "notes.create-similarity-unavailable"
        );
        settings_request(&store, &w, Some(true));
        let pending = review(&store, &args, &cid, false, &p).await.unwrap();
        assert!(
            pending["pause"]["payload"]["target"]
                .as_str()
                .unwrap()
                .contains("共 1 篇")
        );
        assert!(p.calls.borrow().is_empty());
        index_next(&store, &w, &p).await.unwrap();
        assert!(
            commit(
                &store,
                &args,
                &cid,
                false,
                &pending["pause"]["payload"]["nativeCreateReview"]
            )
            .is_err()
        );
        p.offline = true;
        let offline = review(&store, &args, &cid, false, &p).await.unwrap();
        assert_eq!(
            offline["pause"]["payload"]["actionId"],
            "notes.create-similarity-unavailable"
        );
        p.offline = false;
        p.calls.borrow_mut().clear();
        let card = review(&store, &args, &cid, false, &p).await.unwrap();
        let payload = &card["pause"]["payload"];
        assert_eq!(payload["actionId"], "notes.create-similar");
        assert!(
            payload["target"]
                .as_str()
                .unwrap()
                .contains("設備.md，相似度 1.00，版本 V1")
        );
        assert_eq!(p.calls.borrow()[0][0], "新紀錄\n新紀錄.md\n\n再生電力");
        assert_eq!(card["embeddingUsage"]["call_type"], "embedding");
        let _: ChatUsage = serde_json::from_value(card["embeddingUsage"].clone()).unwrap();
        let saved = &payload["nativeCreateReview"];
        update(
            &store,
            &format!("/api/notes/{original}"),
            "PUT",
            json!({"version":1,"body":"變更"}),
        );
        assert!(commit(&store, &args, &cid, false, saved).is_err());
        assert_eq!(p.calls.borrow().len(), 1);
        let new_card = review(&store, &args, &cid, false, &p).await.unwrap();
        let approved = &new_card["pause"]["payload"]["nativeCreateReview"];
        let created = commit(&store, &args, &cid, false, approved).unwrap();
        assert!(created["newAnchor"].is_string());
        let paired: bool = store.connection.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_outbox n JOIN sync_outbox c USING(group_id)
             WHERE n.resource_id=?1 AND c.resource_id=?2 AND c.base_revision_id IS NOT NULL)",
            params![created["newAnchor"].as_str(), cid], |r| r.get(0),
        ).unwrap();
        assert!(paired);
        assert_eq!(
            store
                .request(&format!("/api/conversations/{cid}"), "GET", None)
                .body["conversation"]["note_id"],
            created["newAnchor"]
        );
        assert!(commit(&store, &args, &cid, false, approved).is_err());
        assert_eq!(p.calls.borrow().len(), 1);
    }

    #[tokio::test]
    async fn create_similarity_scopes_candidates_and_blocks_overflow() {
        let (store, w, cid, args) = setup();
        let p = fixed();
        let other = create(&store, "workspace", json!({"name":"私人"}));
        note(&store, &other, "私人頁", "太陽能");
        note(&store, &w, "會議", "討論");
        settings_request(&store, &w, Some(true));
        index_next(&store, &other, &p).await.unwrap();
        index_next(&store, &w, &p).await.unwrap();
        let clear = review(&store, &args, &cid, false, &p).await.unwrap();
        assert_eq!(clear["pause"]["payload"]["actionId"], "notes.create");
        assert!(!clear.to_string().contains("私人頁"));
        let conflict = json!({"workspaceId":w,"path":"另一層/會議.md"}).to_string();
        p.calls.borrow_mut().clear();
        assert!(review(&store, &conflict, &cid, false, &p).await.is_err());
        assert!(p.calls.borrow().is_empty());
        for i in 0..6 {
            note(&store, &w, &format!("光電{i}"), "太陽能");
            index_next(&store, &w, &p).await.unwrap();
        }
        assert!(
            review(&store, &args, &cid, false, &p)
                .await
                .unwrap_err()
                .contains("完整列出")
        );
        assert!(commit(&store, &args, &cid, false, &Value::Null).is_err());
    }

    #[tokio::test]
    async fn create_similarity_missing_chunk_cannot_clear_or_spend() {
        let (store, w, cid, args) = setup();
        let p = fixed();
        let id = note(&store, &w, "長文", &"光".repeat(1500));
        settings_request(&store, &w, Some(true));
        index_next(&store, &w, &p).await.unwrap();
        p.calls.borrow_mut().clear();
        let db = store.connection.lock().unwrap();
        assert_eq!(
            db.execute(
                "DELETE FROM note_embedding_chunks WHERE note_id=?1 AND chunk_index=1",
                [id]
            )
            .unwrap(),
            1
        );
        drop(db);
        let preview = review(&store, &args, &cid, false, &p).await.unwrap();
        assert_eq!(
            preview["pause"]["payload"]["actionId"],
            "notes.create-similarity-unavailable"
        );
        assert!(p.calls.borrow().is_empty());
    }
}
