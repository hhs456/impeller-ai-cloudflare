use super::{
    ApiReply, ChatUsage, LocalStore, SemanticNote, failure, keyword_notes,
    workspace_exists,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{collections::HashMap, time::Duration};
use uuid::Uuid;

#[path = "native_chat_context.rs"]
pub(crate) mod chat;
#[path = "native_similarity.rs"]
pub(crate) mod similarity;



#[path = "embedding_models.rs"]
pub(crate) mod models;

#[path = "semantic_cache.rs"]
pub(crate) mod cache;

const TOP_CHUNKS: usize = 10;
const CHUNK_SIZE: usize = 1200;
const MAX_CHUNKS: usize = 32;
const CURRENT_CHUNKER: i64 = 1;

#[derive(Debug, PartialEq, Eq, Clone)]
struct Settings {
    enabled: bool,
    provider: String,
    model: String,
    dimensions: usize,
    chunker: i64,
}

struct Embeddings {
    vectors: Vec<Vec<f32>>,
    usage: ChatUsage,
}

trait EmbeddingProvider {
    async fn embed(&self, settings: &Settings, input: &[String]) -> Result<Embeddings, String>;
    async fn query(&self,settings:&Settings,input:&[String])->Result<Embeddings,String>{
        self.embed(settings,input).await
    }
}

struct IndexService<'a>(Option<&'a str>);
fn embedding_destination<'a>(service:&str,model:&'a str)->Result<(&'static str,&'a str),String>{
    if model.starts_with("builtin/"){return Err("內建模型只能在本機執行。".into());}
    match service{
        "openrouter" if !model.starts_with("custom/")=>Ok((crate::native_ai::OPENROUTER_URL,model)),
        "openai" if matches!(model,"openai/text-embedding-3-small"|"openai/text-embedding-3-large"|"openai/text-embedding-ada-002")=>Ok(("https://api.openai.com/v1",&model[7..])),
        _=>Err("索引供應商不支援目前模型，請手動選擇相容模型。".into())
    }
}
#[test]
fn direct_embedding_routes_only_supported_models(){
    assert!(embedding_destination("openrouter","custom/test/model").is_err());
 assert!(embedding_destination("openai","other/text-embedding-3-small").is_err());
 assert_eq!(embedding_destination("openai","openai/text-embedding-3-large").unwrap(),("https://api.openai.com/v1","text-embedding-3-large"));
}


// Do not forward provider bodies, request headers or notes to the UI.
fn embedding_http_error(code: u16) -> &'static str {
    match code {
        400 => "Embedding HTTP 400：請求參數或輸入內容不被接受。",
        401 => "Embedding HTTP 401：供應商未接受此金鑰。",
        402 => "Embedding HTTP 402：請檢查帳戶餘額或金鑰額度。",
        403 => "Embedding HTTP 403：請檢查模型權限與供應商政策。",
        404 => "Embedding HTTP 404：找不到可用的模型或端點。",
        408 => "Embedding HTTP 408：上游請求逾時。",
        413 => "Embedding HTTP 413：請求內容過大。",
        422 => "Embedding HTTP 422：無法處理輸入格式。",
        429 => "Embedding HTTP 429：已達請求限制，請稍後再試。",
        500 => "Embedding HTTP 500：服務內部錯誤。",
        502 => "Embedding HTTP 502：上游服務回應異常。",
        503 => "Embedding HTTP 503：服務暫時無法使用。",
        504 => "Embedding HTTP 504：上游服務逾時。",
        _ => "Embedding 端點未成功處理請求。",
    }
}

fn embedding_transport_error(error: reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "Embedding 請求超過 15 秒。"
    } else if error.is_connect() {
        "Embedding 連線失敗，請檢查網路或 HTTPS 憑證。"
    } else {
        "Embedding 請求傳輸失敗或回應中斷。"
    }
}

pub(crate) fn builtin(store:&LocalStore)->Result<bool,String>{
    let db=store.connection.lock().map_err(|_|"無法讀取索引設定。")?;
    Ok(settings(&db).map_err(|_|"無法取得模型。")?.model==crate::local_embedding::ID)
}

async fn local_vectors(input:&[String],query:bool)->Result<Embeddings,String>{
    let vectors=crate::local_embedding::embed(input,query).await?;
    Ok(Embeddings{vectors,usage:ChatUsage{call_id:Uuid::new_v4().to_string(),cost_usd:Some(0.0),embedding_service:Some("builtin".into()),..Default::default()}})
}

impl EmbeddingProvider for IndexService<'_> {
    async fn query(&self,settings:&Settings,input:&[String])->Result<Embeddings,String>{
        if settings.model==crate::local_embedding::ID {return local_vectors(input,true).await;}
        self.embed(settings,input).await
    }
    async fn embed(&self, settings: &Settings, input: &[String]) -> Result<Embeddings, String> {
        if settings.model==crate::local_embedding::ID {return local_vectors(input,false).await;}
        let (service,key):(String,String)=serde_json::from_str(self.0.unwrap_or("")).map_err(|_|"找不到索引連線，請先在設定選擇索引帳號。")?;
        use crate::native_ai::endpoint;
        let custom = endpoint::custom(&service).then(||endpoint::Endpoint::parse(&key)).transpose()?;
        let (base,model,token)=if let Some(ep)=&custom {
            if ep.index_id()? != settings.model {return Err("目前模型與索引連線不同，請到索引管理套用連線模型。".into());}
            (ep.base.as_str(),ep.embedding.as_str(),ep.key.as_str())
        } else {
            let (base,model)=embedding_destination(&service,&settings.model)?;
            (base,model,key.as_str())
        };
        let request = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|_| "無法初始化 Embedding 連線。")?
            .post(format!("{base}/embeddings"));
        let request=if token.is_empty(){request}else{request.bearer_auth(token)};
        let mut response=request
            .headers(crate::native_ai::attribution(&service))
            .json(&json!({ "model": model, "input": input, "encoding_format": "float" }))
            .send()
            .await
            .map_err(embedding_transport_error)?;
        if !response.status().is_success() {
            return Err(embedding_http_error(response.status().as_u16()).into());
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(embedding_transport_error)? {
            if body.len() + chunk.len() > 4 * 1024 * 1024 {
                return Err("Embedding 回應超過 4 MiB。".into());
            }
            body.extend_from_slice(&chunk);
        }
        let mut payload:Value=serde_json::from_slice(&body).map_err(|_| "Embedding 回應不是有效的 JSON。")?;
        if custom.is_some() {
            if payload["model"]!=model {return Err("自訂服務回傳的向量模型不符。".into());}
            payload["model"]=json!(settings.model);
        }
        let mut result=parse_embeddings(
            &payload,
            settings,
            input.len(),
        )?;
        result.usage.embedding_service=Some(service);
        Ok(result)
    }
}

fn parse_embeddings(payload: &Value, settings: &Settings, count: usize) -> Result<Embeddings, String> {
    if !payload["error"].is_null() {
        return Err(payload["error"]["code"].as_u64()
            .and_then(|code| u16::try_from(code).ok())
            .map(embedding_http_error)
            .unwrap_or("Embedding 回應含供應商錯誤。").into());
    }
    let model = payload["model"].as_str().ok_or("Embedding 回應缺少模型名稱。")?;
    // OpenRouter request ID and the underlying OpenAI model ID. Keep the
    // configured ID as the storage key, never strip arbitrary provider prefixes.
    let short_id = settings.provider == "openrouter"
        && matches!((settings.model.as_str(),model),
            ("openai/text-embedding-3-small","text-embedding-3-small") |
            ("openai/text-embedding-3-large","text-embedding-3-large") |
            ("openai/text-embedding-ada-002","text-embedding-ada-002"));
    if model != settings.model && !short_id {
        let safe_id = if !model.is_empty() && model.len() <= 96
            && !model.starts_with("sk-")
            && model.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_./:".contains(&b))
        {
            model
        } else {
            "無法顯示"
        };
        return Err(format!("Embedding 回傳的模型名稱與設定不符（預期 {}，收到 {}），未寫入向量。", settings.model, safe_id));
    }
    let rows = payload["data"]
        .as_array()
        .filter(|rows| rows.len() == count)
        .ok_or("Embedding 回傳的向量筆數與輸入不符。")?;
    let width = if settings.dimensions == models::UNKNOWN {
        rows.first().and_then(|r| r["embedding"].as_array()).map(Vec::len)
            .filter(|n| (2..=4096).contains(n)).ok_or("此模型的向量維度不在支援範圍（2–4096）。")?
    } else { settings.dimensions };
    let mut vectors = vec![Vec::new(); count];
    for row in rows {
        let index = usize::try_from(row["index"].as_u64().ok_or("Embedding 缺少向量序號。")?)
            .map_err(|_| "Embedding 向量序號超出範圍。")?;
        let slot = vectors
            .get_mut(index)
            .filter(|slot| slot.is_empty())
            .ok_or("Embedding 向量序號重複或超出範圍。")?;
        let vector = row["embedding"]
            .as_array()
            .filter(|v| v.len() == width)
            .ok_or("Embedding 向量格式或維度不符合設定。")?;
        *slot = vector
            .iter()
            .map(|v| v.as_f64().map(|v| v as f32).ok_or("Embedding 向量含非數值資料。"))
            .collect::<Result<_, _>>()?;
    }
    if !valid_vectors(&vectors, count, width) {
        return Err("Embedding 向量無效或長度為零。".into());
    }
    Ok(Embeddings {
        vectors,
        usage: ChatUsage {
            call_id: Uuid::new_v4().to_string(),
            input_tokens: payload["usage"]["prompt_tokens"]
                .as_i64()
                .filter(|v| *v >= 0),
            cost_usd: payload["usage"]["cost"].as_f64().filter(|v| *v >= 0.0),
            ..Default::default()
        },
    })
}

fn valid_vectors(vectors: &[Vec<f32>], count: usize, dimensions: usize) -> bool {
    vectors.len() == count
        && vectors
            .iter()
            .all(|v| v.len() == dimensions && norm(v).is_some())
}

fn norm(vector: &[f32]) -> Option<f64> {
    let sum: f64 = vector.iter().map(|v| f64::from(*v).powi(2)).sum();
    (sum.is_finite() && sum > 0.0).then(|| sum.sqrt())
}

fn settings(db: &Connection) -> rusqlite::Result<Settings> {
    db.query_row("SELECT enabled, provider, model_id, dimensions, chunker_version FROM semantic_preferences WHERE id = 1", [], |r| {
        Ok(Settings { enabled: r.get(0)?, provider: r.get(1)?, model: r.get(2)?, dimensions: r.get(3)?, chunker: r.get(4)? })
    })
}

// This join is shared by coverage and ranking so stale or moved chunks cannot make an index appear ready.
macro_rules! valid_revision { () => { "c.note_id = n.id AND c.workspace_id = n.workspace_id
    AND c.revision_id = n.revision_id AND c.note_version = n.version
    AND length(c.vector) = c.dimensions * 4
    AND EXISTS (SELECT 1 FROM note_embedding_chunks first_chunk
        WHERE first_chunk.note_id=c.note_id AND first_chunk.workspace_id=c.workspace_id
        AND first_chunk.provider=c.provider AND first_chunk.model_id=c.model_id
        AND first_chunk.revision_id=c.revision_id AND first_chunk.note_version=c.note_version
        AND first_chunk.chunker_version=c.chunker_version AND first_chunk.dimensions=c.dimensions
        AND first_chunk.chunk_index=0 AND length(first_chunk.vector)=c.dimensions*4)" }; }
const CURRENT_VECTOR: &str = concat!(valid_revision!(), " AND c.provider = ?2 AND c.model_id = ?3 AND c.dimensions = ?4 AND c.chunker_version = ?5");

#[path = "semantic_inventory.rs"]
pub(crate) mod inventory;

fn coverage(db: &Connection, workspace: &str, s: &Settings) -> rusqlite::Result<(i64, i64)> {
    db.query_row(&format!("SELECT count(*), coalesce(sum(EXISTS(SELECT 1 FROM note_embedding_chunks c WHERE {CURRENT_VECTOR})), 0)
        FROM notes n WHERE n.workspace_id = ?1"), params![workspace, s.provider, s.model, s.dimensions, s.chunker], |r| Ok((r.get(0)?, r.get(1)?)))
}

pub(super) fn local_status(db: &Connection, workspace: &str) -> rusqlite::Result<Value> {
    status(db, workspace, &settings(db)?)
}

fn status(db: &Connection, workspace: &str, s: &Settings) -> rusqlite::Result<Value> {
    let (total, indexed) = coverage(db, workspace, s)?;
    Ok(json!({ "enabled": s.enabled, "model": s.model, "dimensions": (s.dimensions != models::UNKNOWN).then_some(s.dimensions), "total": total, "indexed": indexed }))
}

// A saved ready flag can outlive the indexed revision, model or imported vectors.
pub(super) fn refresh_list_status(db: &Connection, workspace: &str, notes: &mut [Value]) -> rusqlite::Result<()> {
    let s = settings(db)?;
    let mut stmt = db.prepare(&format!(
        "SELECT n.id FROM notes n WHERE n.workspace_id = ?1
         AND EXISTS(SELECT 1 FROM note_embedding_chunks c WHERE {CURRENT_VECTOR})"
    ))?;
    let ready = stmt.query_map(params![workspace,s.provider,s.model,s.dimensions,s.chunker],
        |row| row.get::<_,String>(0))?.collect::<rusqlite::Result<std::collections::HashSet<_>>>()?;
    for note in notes {
        if s.chunker == CURRENT_CHUNKER && note["id"].as_str().is_some_and(|id|ready.contains(id)) {
            note["embedding_status"] = json!("ready");
        } else if note["embedding_status"] != "failed" {
            note["embedding_status"] = json!("pending");
        }
    }
    Ok(())
}

pub(super) fn note_index_status(
    db: &Connection,
    workspace: &str,
    ids: &str,
) -> rusqlite::Result<Vec<Value>> {
    let s = settings(db)?;
    let mut statement = db.prepare(&format!(
        "SELECT n.id, n.version,
        EXISTS(SELECT 1 FROM note_embedding_chunks c WHERE {CURRENT_VECTOR})
        FROM notes n WHERE n.workspace_id = ?1 AND n.id = ?6"
    ))?;
    let mut notes = Vec::new();
    for id in ids.split(',').filter(|id| !id.is_empty()).take(50) {
        if let Some(note) = statement.query_row(params![workspace, s.provider, s.model, s.dimensions, s.chunker, id], |row| {
            Ok(json!({ "id": row.get::<_, String>(0)?, "version": row.get::<_, i64>(1)?,
                "embedding_status": if row.get::<_, bool>(2)? && s.chunker == CURRENT_CHUNKER { "ready" } else { "pending" } }))
        }).optional()? { notes.push(note); }
    }
    Ok(notes)
}

fn chunk_note(note: &SemanticNote) -> Vec<String> {
    // Match the existing paragraph-first, UTF-16-sized chunks without splitting a Unicode scalar.
    let body = format!("{}\n{}\n\n{}", note.title, note.path, note.body);
    let mut paragraphs = vec![String::new()];
    for line in body.split('\n') {
        if line.trim().is_empty() {
            if !paragraphs.last().unwrap().is_empty() {
                paragraphs.push(String::new());
            }
        } else {
            let paragraph = paragraphs.last_mut().unwrap();
            if !paragraph.is_empty() {
                paragraph.push('\n');
            }
            paragraph.push_str(line);
        }
    }
    let mut chunks = Vec::new();
    let mut current = String::new();
    let mut size = 0;
    for paragraph in paragraphs.into_iter().filter(|p| !p.is_empty()) {
        let mut pieces = Vec::new();
        let (mut start, mut len) = (0, 0);
        for (offset, ch) in paragraph.char_indices() {
            if len + ch.len_utf16() > CHUNK_SIZE {
                pieces.push((&paragraph[start..offset], len));
                start = offset;
                len = 0;
            }
            len += ch.len_utf16();
        }
        pieces.push((&paragraph[start..], len));
        for (piece, len) in pieces {
            if size > 0 && size + 2 + len > CHUNK_SIZE {
                chunks.push(std::mem::take(&mut current));
                if chunks.len() == MAX_CHUNKS {
                    return chunks;
                }
                size = 0;
            }
            if size > 0 {
                current.push_str("\n\n");
                size += 2;
            }
            current.push_str(piece);
            size += len;
        }
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

fn decode_vector(bytes: &[u8], dimensions: usize) -> Option<Vec<f32>> {
    if bytes.len() != 4 * dimensions {
        return None;
    }
    let vector = bytes
        .chunks_exact(4)
        .map(|bytes| f32::from_le_bytes(bytes.try_into().unwrap()))
        .collect::<Vec<_>>();
    norm(&vector)?;
    Some(vector)
}

#[derive(serde::Deserialize)]
#[serde(rename_all="camelCase", deny_unknown_fields)]
pub(crate) struct IndexTarget { note_id:String, version:i64 }

#[cfg(test)]
async fn index_next(store:&LocalStore, workspace:&str, provider:&impl EmbeddingProvider)->Result<Value,String>{
    index_selected(store,workspace,provider,None).await
}

async fn index_selected(
    store: &LocalStore, workspace: &str, provider: &impl EmbeddingProvider, target:Option<IndexTarget>,
) -> Result<Value,String> {
    index_one(store,workspace,provider,target,None,false,None).await
}

async fn index_one(store:&LocalStore,workspace:&str,provider:&impl EmbeddingProvider,target:Option<IndexTarget>,expected:Option<(&str,&str)>,force:bool,batch:Option<&str>)->Result<Value,String>{
    index_with_model(store,workspace,provider,target,expected,force,batch,None).await
}

fn candidate_settings(db:&Connection, current:&Settings, model:&str)->Result<Settings,String>{
    if current.model==model || !current.enabled {return Err("請啟用語意搜尋並選擇其他模型。".into());}
    Ok(Settings{model:model.into(),provider:current.provider.clone(),enabled:true,chunker:current.chunker,
        dimensions:models::width(db,model).map_err(|_|"無法檢查向量維度。")?})
}

pub(crate) async fn prepare(store:&LocalStore,ws:&str,key:&str,model:&str,original:&str,preview:bool)->Result<ApiReply,String>{
    let (service,raw):(String,String)=serde_json::from_str(key).map_err(|_|"請先設定索引服務。")?;
    let custom=crate::native_ai::endpoint::custom(&service);
    let local=model==crate::local_embedding::ID;
    if custom {
        if crate::native_ai::endpoint::Endpoint::parse(&raw)?.index_id()?!=model {return Err("模型與自訂連線不符。".into());}
    } else if !local {embedding_destination(&service,model)?;}
    {
        let db=store.connection.lock().map_err(|_|"無法開啟資料庫。")?;
        workspace_exists(&db,ws).map_err(|_|"找不到工作區。")?;
        if !custom && !local && !models::list(&db,None).is_ok_and(|rows|rows.iter().any(|m|m["id"]==model)){return Err("模型不在目錄內。".into());}
        if preview {
            let current=settings(&db).map_err(|_|"無法讀取設定。")?;
            if current.model!=original{return Err("目前模型已變更。".into());}
            let s=candidate_settings(&db,&current,model)?;
            let body=status(&db,ws,&s).map_err(|_|"無法讀取進度。")?;
            return Ok(ApiReply{status:200,body});
        }
    }
    let body=index_with_model(store,ws,&IndexService(Some(key)),None,None,false,None,Some((original,model))).await?;
    Ok(ApiReply{status:200,body})
}

async fn index_with_model(store:&LocalStore,workspace:&str,provider:&impl EmbeddingProvider,target:Option<IndexTarget>,expected:Option<(&str,&str)>,force:bool,batch:Option<&str>,candidate:Option<(&str,&str)>)->Result<Value,String>{
    let _flight = store
        .semantic_index
        .try_lock()
        .map_err(|_| "已有索引批次正在執行。")?;
    let db_error = |_| "無法讀寫本機語意索引。".to_owned();
    let (mut s, note, mut previous, active) = {
        let db = store
            .connection
            .lock()
            .map_err(|_| "本機資料庫目前無法使用。")?;
        workspace_exists(&db, workspace).map_err(|_| "找不到指定的工作區。")?;
        let active = settings(&db).map_err(db_error)?;
        let s=if let Some((original,id))=candidate {
            if active.model!=original{return Err("目前模型已變更，已停止。".into());}
            candidate_settings(&db,&active,id)?
        }else{active.clone()};
        if !s.enabled || s.chunker != CURRENT_CHUNKER {
            return Err("語意搜尋尚未啟用或切塊版本不相容。".into());
        }
        if let Some(t)=&target {
            if !db.prepare("SELECT 1 FROM notes WHERE workspace_id=?1 AND id=?2 AND version=?3").map_err(db_error)?.exists(params![workspace,t.note_id,t.version]).map_err(db_error)? {
                return Err("筆記版本已變更，請重新載入。".into());
            }
        }
        let note = db.query_row(&format!("SELECT n.id, n.workspace_id, n.path, n.title, n.body, n.version, n.revision_id
            FROM notes n WHERE n.workspace_id = ?1 AND (?7 OR NOT EXISTS(SELECT 1 FROM note_embedding_chunks c WHERE {CURRENT_VECTOR}))
            AND (?6 IS NULL OR n.id=?6) ORDER BY n.id LIMIT 1"), params![workspace, s.provider, s.model, s.dimensions, s.chunker,target.map(|t|t.note_id),force], |r| Ok(SemanticNote {
                id: r.get(0)?, workspace_id: r.get(1)?, path: r.get(2)?, title: r.get(3)?, body: r.get(4)?, version: r.get(5)?, revision_id: r.get(6)?,
            })).optional().map_err(db_error)?;
        let Some(note) = note else {
            return status(&db, workspace, &s).map_err(db_error);
        };
        if expected.is_some_and(|(model,rev)|model!=s.model || rev!=note.revision_id){return Err("模型或筆記已變更，已停止。".into())}
        let mut old = db.prepare("SELECT chunk_text, vector FROM note_embedding_chunks
            WHERE note_id = ?1 AND workspace_id = ?2 AND provider = ?3 AND model_id = ?4 AND dimensions = ?5 AND chunker_version = ?6").map_err(db_error)?;
        let mut rows = old
            .query(params![
                note.id,
                workspace,
                s.provider,
                s.model,
                s.dimensions,
                s.chunker
            ])
            .map_err(db_error)?;
        let mut previous = HashMap::new();
        while let Some(row) = rows.next().map_err(db_error)? {
            if let Some(vector) = decode_vector(
                row.get_ref(1)
                    .and_then(|v| v.as_blob().map_err(Into::into))
                    .map_err(db_error)?,
                s.dimensions,
            ) {
                previous.insert(row.get::<_, String>(0).map_err(db_error)?, vector);
            }
        }
        if force {previous.clear()}
        (s, note, previous,active)
    };
    let chunks = chunk_note(&note);
    let mut missing = Vec::new();
    for text in &chunks {
        if !previous.contains_key(text) && !missing.contains(text) {
            missing.push(text.clone());
        }
    }
    let mut width = s.dimensions;
    if !missing.is_empty() {
        let embeddings = provider.embed(&s, &missing).await?;
        store
            .record_openrouter_usage(None, &s.model, "embedding", &embeddings.usage)
            .map_err(|_| "無法保存 embedding 用量。")?;
        if width == models::UNKNOWN {
            width = embeddings.vectors.first().map(Vec::len).filter(|n| (2..=4096).contains(n))
                .ok_or("模型向量維度不受支援。")?;
        }
        if !valid_vectors(&embeddings.vectors, missing.len(), width) {
            return Err("向量維度或內容不相容。".into());
        }
        previous.extend(missing.into_iter().zip(embeddings.vectors));
    }

    let mut db = store
        .connection
        .lock()
        .map_err(|_| "本機資料庫目前無法使用。")?;
    let tx = db.transaction().map_err(db_error)?;
    let current = tx.query_row("SELECT EXISTS(SELECT 1 FROM notes WHERE id = ?1 AND workspace_id = ?2 AND version = ?3 AND revision_id = ?4)",
        params![note.id, note.workspace_id, note.version, note.revision_id], |r| r.get::<_, bool>(0)).map_err(db_error)?;
    if !current || settings(&tx).map_err(db_error)? != active {
        return Err("筆記版本或語意設定已變更；未寫入過期索引。".into());
    }
    if s.dimensions != width {
        if candidate.is_none(){tx.execute("UPDATE semantic_preferences SET dimensions=?1 WHERE id=1", [width]).map_err(db_error)?;}
        s.dimensions = width;
    }
    let vectors: Vec<Vec<u8>> = chunks.iter().map(|text| previous[text].iter().flat_map(|v| v.to_le_bytes()).collect()).collect();
    if let Some(batch) = batch {
        selection::stage(&tx,batch,&note,&s,&vectors).map_err(db_error)?;
    } else {
        write_chunks(&tx,&note,&s,&chunks,&vectors).map_err(db_error)?;
    }
    tx.commit().map_err(db_error)?;
    status(&db, workspace, &s).map_err(db_error)
}

fn write_chunks(tx: &rusqlite::Transaction<'_>, note: &SemanticNote, s: &Settings, chunks: &[String], vectors: &[Vec<u8>]) -> rusqlite::Result<()> {
    tx.execute(
        "DELETE FROM note_embedding_chunks WHERE note_id=?1 AND provider=?2 AND model_id=?3",
        params![note.id,s.provider,s.model],
    )?;
    for (index, text) in chunks.iter().enumerate() {
        let bytes = &vectors[index];
        tx.execute("INSERT INTO note_embedding_chunks(id, workspace_id, note_id, note_version, revision_id, provider, model_id,
            dimensions, chunker_version, chunk_index, chunk_text, vector) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![Uuid::new_v4().to_string(), note.workspace_id, note.id, note.version, note.revision_id, s.provider, s.model,
                s.dimensions, s.chunker, index, text, bytes])?;
    }
    tx.execute(
        "UPDATE notes SET embedding_status = 'ready' WHERE id = ?1 AND EXISTS(SELECT 1 FROM semantic_preferences WHERE model_id=?2)",
        params![note.id,s.model],
    )?;
    Ok(())
}

#[derive(PartialEq, Eq)]
struct SearchScope {
    workspaces: Vec<String>,
    anchor: Option<String>,
    notes_enabled: bool,
}

fn search_scope(db: &Connection, conversation_id: &str) -> Option<SearchScope> {
    chat::scope(db, conversation_id)
}

fn source(id: &str, path: &str, title: &str, text: &str) -> Value {
    json!({ "type": "note", "noteId": id, "title": title, "path": path, "excerpt": text })
}

fn contains_note(sources: &[Value], id: &Value) -> bool {
    sources.iter().any(|item| &item["noteId"] == id)
}

fn direct_sources(
    db: &Connection,
    scope: &SearchScope,
    query: &str,
) -> rusqlite::Result<Vec<Value>> {
    direct_candidates(db, scope, query, TOP_CHUNKS)
}

fn direct_candidates(
    db: &Connection,
    scope: &SearchScope,
    query: &str,
    limit: usize,
) -> rusqlite::Result<Vec<Value>> {
    let lower = query.to_lowercase();
    let mut direct = Vec::new();
    let mut metadata = db.prepare("SELECT id, path, title FROM notes WHERE workspace_id = ?1")?;
    for workspace in &scope.workspaces {
        let mut rows = metadata.query([workspace])?;
        while let Some(row) = rows.next()? {
            let (id, path, title): (String, String, String) =
                (row.get(0)?, row.get(1)?, row.get(2)?);
            if scope.anchor.as_deref() == Some(&id) {
                continue;
            }
            let path_lower = path.to_lowercase();
            let title_lower = title.to_lowercase();
            let length = [
                title_lower.trim(),
                path_lower.trim(),
                path_lower.strip_suffix(".md").unwrap_or(&path_lower).trim(),
            ]
            .into_iter()
            .filter(|n| n.encode_utf16().count() >= 2 && lower.contains(n))
            .map(|n| n.encode_utf16().count())
            .max();
            if let Some(length) = length {
                direct.push((length, id, path, title));
            }
        }
    }
    direct.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.1.cmp(&b.1))
    });
    direct
        .into_iter()
        .take(limit)
        .map(|(_, id, path, title)| {
            let text = db.query_row(
                "SELECT substr(body, 1, 240) FROM notes WHERE id = ?1",
                [&id],
                |r| r.get::<_, String>(0),
            )?;
            Ok(source(&id, &path, &title, &text))
        })
        .collect()
}

pub(crate) async fn offline_search(store:&LocalStore,ws:&str,q:&str)->Result<ApiReply,String>{
    let q=q.trim();
    if q.is_empty() || q.chars().count()>4000{return Err("請輸入 1 至 4000 字的查詢。".into());}
    let check=||->Result<Settings,String>{
        let db=store.connection.lock().map_err(|_|"無法取得資料庫。")?;
        workspace_exists(&db,ws).map_err(|_|"找不到工作區。")?;
        let cfg=settings(&db).map_err(|_|"找不到模型設定。")?;
        if !cfg.enabled || cfg.model!=crate::local_embedding::ID || cfg.dimensions!=384 || cfg.chunker!=CURRENT_CHUNKER{
            return Err("請在設定 → 索引管理選用本機 E5 並啟用語意搜尋。".into());
        }
        Ok(cfg)
    };
    let cfg=check()?;
    let result=crate::local_embedding::embed(&[q.to_owned()],true).await?;
    let db=store.connection.lock().map_err(|_|"無法取得資料庫。")?;
    if settings(&db).map_err(|_|"無法取得設定。")?!=cfg {return Err("模型設定已變更。".into());}
    let scope=SearchScope{workspaces:vec![ws.to_string()],anchor:None,notes_enabled:true};
    let hits=rank(&db,&scope,&cfg,&result[0]).map_err(|_|"無法查詢本機索引。")?;
    Ok(ApiReply{status:200,body:json!(hits)})
}

fn rank(
    db: &Connection,
    scope: &SearchScope,
    s: &Settings,
    vector: &[f32],
) -> rusqlite::Result<Vec<Value>> {
    let query_norm = norm(vector).unwrap_or(1.0);
    let mut matches = Vec::<(f64, String, Value)>::new();
    let mut stmt = db.prepare(&format!(
        "SELECT c.id, n.id, n.path, n.title, c.chunk_text, c.vector
        FROM note_embedding_chunks c JOIN notes n ON {CURRENT_VECTOR} WHERE c.workspace_id = ?1"
    ))?;
    for workspace in &scope.workspaces {
        let mut rows = stmt.query(params![
            workspace,
            s.provider,
            s.model,
            s.dimensions,
            s.chunker
        ])?;
        while let Some(row) = rows.next()? {
            let Some(candidate) = decode_vector(row.get_ref(5)?.as_blob()?, s.dimensions) else {
                continue;
            };
            let dot: f64 = vector
                .iter()
                .zip(&candidate)
                .map(|(a, b)| f64::from(*a) * f64::from(*b))
                .sum();
            let score = dot / (query_norm * norm(&candidate).unwrap());
            let id: String = row.get(0)?;
            if matches.len() == TOP_CHUNKS
                && matches
                    .last()
                    .is_some_and(|item| score < item.0 || (score == item.0 && id >= item.1))
            {
                continue;
            }
            let text: String = row.get(4)?;
            matches.push((
                score,
                id,
                source(
                    row.get_ref(1)?.as_str()?,
                    row.get_ref(2)?.as_str()?,
                    row.get_ref(3)?.as_str()?,
                    &text,
                ),
            ));
            matches.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            matches.truncate(TOP_CHUNKS);
        }
    }
    let mut unique = Vec::new();
    for (_, _, item) in matches {
        if scope.anchor.as_deref() != item["noteId"].as_str()
            && !contains_note(&unique, &item["noteId"])
        {
            unique.push(item);
        }
    }
    Ok(unique)
}

async fn search(
    store: &LocalStore,
    conversation_id: &str,
    approved_once: bool,
    query: &str,
    provider: &impl EmbeddingProvider,
) -> Option<(&'static str, Vec<Value>, Value)> {
    let (scope, config, available) = {
        let db = store.connection.lock().ok()?;
        let scope = search_scope(&db, conversation_id)?;
        if !scope.notes_enabled && !approved_once {
            return Some(("unauthorized", Vec::new(), Value::Null));
        }
        let config = settings(&db).ok()?;
        let available = config.enabled
            && config.chunker == CURRENT_CHUNKER
            && scope.workspaces.iter().any(|workspace| {
                coverage(&db, workspace, &config).is_ok_and(|(_, indexed)| indexed > 0)
            });
        if available {
            let direct = direct_sources(&db, &scope, query).ok()?;
            if direct.len() == TOP_CHUNKS {
                return Some(("not-needed", direct, Value::Null));
            }
        }
        (scope, config, available)
    };
    let embedded = if available {
        provider.query(&config, &[query.to_string()]).await.ok()
    } else {
        None
    };
    let usage = embedded.as_ref().map_or(Value::Null, |embedded| {
        let mut usage = json!(embedded.usage);
        usage["call_type"] = json!("embedding");
        usage["model"] = json!(config.model);
        usage
    });
    let db = store.connection.lock().ok()?;
    if search_scope(&db, conversation_id)? != scope {
        return Some(("scope-changed", Vec::new(), usage));
    }
    let mut sources = direct_sources(&db, &scope, query).ok()?;
    let current = settings(&db).ok()?;
    let mut state = if !current.enabled {
        "disabled"
    } else if !available {
        "index-not-ready"
    } else {
        "unavailable"
    };
    if let Some(embedded) =
        embedded.filter(|v| current == config && valid_vectors(&v.vectors, 1, config.dimensions))
    {
        let mut full = true;
        let mut any = false;
        for workspace in &scope.workspaces {
            let (total, indexed) = coverage(&db, workspace, &config).ok()?;
            full &= total == indexed;
            any |= indexed > 0;
        }
        state = "index-not-ready";
        if any {
            let ranked = rank(&db, &scope, &config, &embedded.vectors[0]).ok()?;
            state = if full { "ready" } else { "partial" };
            for item in ranked {
                if sources.len() == TOP_CHUNKS {
                    break;
                }
                if !contains_note(&sources, &item["noteId"]) {
                    sources.push(item);
                }
            }
        }
    }
    if state != "ready" {
        let term = query.chars().take(100).collect::<String>();
        for workspace in &scope.workspaces {
            if sources.len() == TOP_CHUNKS {
                break;
            }
            for hit in keyword_notes(&db, workspace, &term).ok()? {
                if sources.len() == TOP_CHUNKS {
                    break;
                }
                if scope.anchor.as_deref() == hit["id"].as_str()
                    || contains_note(&sources, &hit["id"])
                {
                    continue;
                }
                sources.push(source(
                    hit["id"].as_str()?,
                    hit["path"].as_str()?,
                    hit["title"].as_str()?,
                    hit["excerpt"].as_str()?,
                ));
            }
        }
    }
    Some((state, sources, usage))
}

pub(crate) async fn search_tool(
    store: &LocalStore,
    key: &str,
    conversation_id: &str,
    approved_once: bool,
    query: &str,
    offset: usize,
) -> Value {
    let (state, sources, usage) = search(
        store,
        conversation_id,
        approved_once,
        query,
        &IndexService(Some(key)),
    )
    .await
    .unwrap_or(("unavailable", Vec::new(), Value::Null));
    let matches = sources
        .iter()
        .enumerate()
        .map(|(index, item)| format!("[N{}] {item}", offset + index + 1))
        .collect::<Vec<_>>();
    let status = match state {
        "ready" | "not-needed" => {
            if sources.is_empty() {
                "沒有結果"
            } else {
                "完成"
            }
        }
        "partial" => "語意索引未完整；已合併本機查找",
        "scope-changed" => "對話來源已變更；未傳回筆記",
        "unauthorized" => "本輪未授權搜尋筆記",
        _ => "語意搜尋未就緒；僅使用本機查找",
    };
    json!({ "content": json!({ "semanticStatus": state, "matches": matches }).to_string(), "sources": sources, "usage": usage,
        "toolEvent": { "name": "search_notes", "status": status, "detail": query.chars().take(120).collect::<String>() } })
}

pub(crate) async fn index_request(
    store: &LocalStore,
    workspace: &str,
    key: Option<&str>,
    target: Option<IndexTarget>,
) -> ApiReply {
    match index_selected(store, workspace, &IndexService(key),target).await {
        Ok(body) => ApiReply { status: 200, body },
        Err(message) => failure(409, &message),
    }
}

pub(crate) fn settings_request(
    store: &LocalStore,
    workspace: &str,
    enabled: Option<bool>,
) -> ApiReply {
    let Ok(db) = store.connection.lock() else {
        return failure(500, "本機資料庫目前無法使用。");
    };
    if workspace_exists(&db, workspace).is_err() {
        return failure(404, "找不到指定的工作區。");
    }
    let result = (|| -> rusqlite::Result<Value> {
        if let Some(enabled) = enabled {
            db.execute("UPDATE semantic_preferences SET enabled = ?1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = 1", [enabled])?;
        }
        status(&db, workspace, &settings(&db)?)
    })();
    match result {
        Ok(body) => ApiReply { status: 200, body },
        Err(_) => failure(500, "無法讀寫本機語意設定。"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, path::Path};

    pub(super) struct Fixed<'a> {
        pub(super) calls: RefCell<Vec<Vec<String>>>,
        pub(super) offline: bool,
        before_return: Option<&'a dyn Fn()>,
    }

    impl EmbeddingProvider for Fixed<'_> {
        async fn embed(&self, s: &Settings, input: &[String]) -> Result<Embeddings, String> {
            self.calls.borrow_mut().push(input.to_vec());
            if let Some(change) = self.before_return {
                change();
            }
            if self.offline {
                return Err("offline".into());
            }
            let data = input
                .iter()
                .enumerate()
                .map(|(index, text)| {
                    let mut vector = vec![0.0; s.dimensions.max(3)];
                    if text.contains("太陽能")
                        || (text.contains("再生電力") && !text.contains("原文"))
                    {
                        vector[0] = 1.0;
                    } else {
                        vector[1] = 1.0;
                    }
                    json!({ "index": index, "embedding": vector })
                })
                .rev()
                .collect::<Vec<_>>();
            parse_embeddings(
                &json!({ "model": s.model, "data": data, "usage": { "prompt_tokens": 12, "cost": 0.000001 } }),
                s,
                input.len(),
            )
        }
    }

    pub(super) fn fixed() -> Fixed<'static> {
        Fixed {
            calls: RefCell::new(Vec::new()),
            offline: false,
            before_return: None,
        }
    }

    pub(super) fn create(store: &LocalStore, resource: &str, body: Value) -> String {
        let reply = store.request(
            &format!("/api/{resource}s"),
            "POST",
            Some(&body.to_string()),
        );
        assert_eq!(reply.status, 200, "{}", reply.body);
        reply.body[resource]["id"].as_str().unwrap().to_string()
    }

    pub(super) fn note(store: &LocalStore, workspace: &str, name: &str, body: &str) -> String {
        create(
            store,
            "note",
            json!({ "workspaceId": workspace, "path": format!("{name}.md"), "body": body }),
        )
    }

    pub(super) fn update(store: &LocalStore, path: &str, method: &str, body: Value) {
        let reply = store.request(path, method, Some(&body.to_string()));
        assert_eq!(reply.status, 200, "{}", reply.body);
    }

    #[tokio::test]
    async fn traditional_chinese_scope_direct_priority_and_offline_fallback() {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let home = create(&store, "workspace", json!({ "name": "研究" }));
        let private = create(&store, "workspace", json!({ "name": "未選來源" }));
        let talk = create(
            &store,
            "conversation",
            json!({ "workspaceId": home, "notesEnabled": true }),
        );
        let relevant = note(&store, &home, "光電觀測", "住家的太陽能設備和逆變器配置。");
        let direct = note(&store, &home, "行程備忘", "明天下午安排會議。");
        let keyword = note(&store, &home, "字詞備查", "電力合約的原文：再生電力。");
        let secret = note(
            &store,
            &private,
            "私人研究",
            "太陽能：不可被未授權工作區查到。",
        );
        let provider = fixed();
        let query = "再生電力";

        let (state, sources, _) = search(&store, &talk, false, query, &provider)
            .await
            .unwrap();
        assert_eq!(state, "disabled");
        assert_eq!(sources[0]["noteId"], keyword);
        assert!(provider.calls.borrow().is_empty());
        assert_eq!(settings_request(&store, &home, Some(true)).status, 200);
        let (state, _, _) = search(&store, &talk, false, query, &provider)
            .await
            .unwrap();
        assert_eq!(state, "index-not-ready");
        assert!(provider.calls.borrow().is_empty());
        for workspace in [&home, &home, &home, &private] {
            index_next(&store, workspace, &provider).await.unwrap();
        }
        provider.calls.borrow_mut().clear();
        let query = "請讀取 [[行程備忘]]，並搜尋再生電力";
        let (state, sources, usage) = search(&store, &talk, false, query, &provider)
            .await
            .unwrap();
        assert_eq!(state, "ready");
        assert_eq!(sources[0]["noteId"], direct);
        let relevant_source = &sources[1];
        assert_eq!(relevant_source["noteId"], relevant);
        assert!(
            relevant_source["excerpt"]
                .as_str()
                .unwrap()
                .contains("太陽能")
        );
        assert!(
            !relevant_source["excerpt"]
                .as_str()
                .unwrap()
                .contains("再生電力")
        );
        assert!(!sources.iter().any(|source| source["noteId"] == secret));
        assert_eq!(*provider.calls.borrow(), vec![vec![query.to_string()]]);
        assert_eq!(usage["call_type"], "embedding");
        assert_eq!(usage["input_tokens"], 12);

        let source_settings = json!({ "sourceWorkspaceIds": [&private] });
        update(
            &store,
            &format!("/api/conversations/{talk}"),
            "PATCH",
            source_settings.clone(),
        );
        let (_, sources, _) = search(&store, &talk, false, "再生電力", &provider)
            .await
            .unwrap();
        assert!(!sources.iter().any(|source| source["noteId"] == secret));
        let anchored = create(
            &store,
            "conversation",
            json!({ "workspaceId": home, "noteId": direct, "notesEnabled": true }),
        );
        let db = store.connection.lock().unwrap();
        db.execute(
            "UPDATE conversations SET source_workspace_ids = ?1 WHERE id = ?2",
            params![source_settings["sourceWorkspaceIds"].to_string(), anchored],
        )
        .unwrap();
        drop(db);
        let (_, sources, _) = search(&store, &anchored, false, "再生電力", &provider)
            .await
            .unwrap();
        assert!(!sources.iter().any(|source| source["noteId"] == secret));
        assert!(!sources.iter().any(|source| source["noteId"] == direct));

        let offline = Fixed {
            offline: true,
            ..fixed()
        };
        let (state, sources, usage) = search(&store, &talk, false, "再生電力", &offline)
            .await
            .unwrap();
        assert_eq!(state, "unavailable");
        assert_eq!(
            sources
                .iter()
                .map(|source| &source["noteId"])
                .collect::<Vec<_>>(),
            vec![&json!(keyword)]
        );
        assert!(usage.is_null());
        assert_eq!(offline.calls.borrow().len(), 1);
        let (state, sources, _) = search(&store, &anchored, false, "太陽能", &offline)
            .await
            .unwrap();
        assert_eq!(state, "unavailable");
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0]["noteId"], relevant);
        update(&store, &format!("/api/conversations/{anchored}"), "PATCH",
            json!({"sourceWorkspaceIds":[]}));
        let (_, sources, _) = search(&store, &anchored, false, "太陽能", &offline).await.unwrap();
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0]["noteId"], relevant);

        update(
            &store,
            &format!("/api/conversations/{talk}"),
            "PATCH",
            json!({ "notesEnabled": false }),
        );
        let (state, sources, _) = search(&store, &talk, false, "再生電力", &offline)
            .await
            .unwrap();
        assert_eq!(state, "unauthorized");
        assert!(sources.is_empty());
        assert_eq!(offline.calls.borrow().len(), 3);
    }

    #[tokio::test]
    async fn excludes_revision_model_dimension_and_workspace_mismatches() {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let home = create(&store, "workspace", json!({ "name": "研究" }));
        let private = create(&store, "workspace", json!({ "name": "未選來源" }));
        let talk = create(
            &store,
            "conversation",
            json!({ "workspaceId": home, "notesEnabled": true }),
        );
        let stale = note(&store, &home, "舊版本", "太陽能");
        let wrong_model = note(&store, &home, "不相容模型", "太陽能");
        let wrong_dim = note(&store, &home, "不相容維度", "太陽能");
        let wrong_scope = note(&store, &private, "別的工作區", "太陽能");
        let current = note(&store, &home, "觀測資料", "太陽能");
        let provider = fixed();
        settings_request(&store, &home, Some(true));
        for workspace in [&home, &home, &home, &home, &private] {
            index_next(&store, workspace, &provider).await.unwrap();
        }
        {
            let db = store.connection.lock().unwrap();
            db.execute(
                "UPDATE note_embedding_chunks SET revision_id = 'old' WHERE note_id = ?1",
                [&stale],
            )
            .unwrap();
            db.execute(
                "UPDATE note_embedding_chunks SET model_id = 'other' WHERE note_id = ?1",
                [&wrong_model],
            )
            .unwrap();
            db.execute(
                "UPDATE note_embedding_chunks SET dimensions = 2 WHERE note_id = ?1",
                [&wrong_dim],
            )
            .unwrap();
            db.execute(
                "UPDATE note_embedding_chunks SET workspace_id = ?1 WHERE note_id = ?2",
                params![home, wrong_scope],
            )
            .unwrap();
        }
        let (state, results, _) = search(&store, &talk, false, "再生電力", &provider)
            .await
            .unwrap();
        assert_eq!(state, "partial");
        assert_eq!(results.len(), 1);
        assert_eq!(results[0]["noteId"], current);
        let list=store.request(&format!("/api/workspaces/{home}/notes"),"GET",None);
        for row in list.body["notes"].as_array().unwrap() {
            assert_eq!(row["embedding_status"], if row["id"]==current {"ready"} else {"pending"});
        }
        let withdrawal = || {
            update(
                &store,
                &format!("/api/conversations/{talk}"),
                "PATCH",
                json!({ "notesEnabled": false }),
            )
        };
        let changing = Fixed {
            before_return: Some(&withdrawal),
            ..fixed()
        };
        let (state, results, _) = search(&store, &talk, false, "再生電力", &changing)
            .await
            .unwrap();
        assert_eq!(state, "scope-changed");
        assert!(results.is_empty());
    }

    #[tokio::test]
    async fn agent_semantic_approval() {
        let store=LocalStore::open(Path::new(":memory:")).unwrap();
        let ws=create(&store,"workspace",json!({"name":"Home"}));
        let cid=create(&store,"conversation",json!({"workspaceId":ws,"notesEnabled":false}));
        let id=note(&store,&ws,"A","private");
        settings_request(&store,&ws,Some(true));
        let (tx,rx)=tokio::sync::watch::channel(false);
        let provider=fixed();
        let args=r#"{"allPending":true}"#;
        assert!(selection::agent_plan(&store,&cid,false,args).is_err());
        let review=selection::run_agent_index(&store,&cid,true,args,&provider,None,&rx).await;
        assert_eq!(review["pause"]["kind"],"action","{review}");
        assert!(!review.to_string().contains("private"));
        let plan=&review["pause"]["payload"]["nativeIndexPlan"];
        tx.send(true).unwrap();
        assert_eq!(selection::run_agent_index(&store,&cid,true,args,&provider,Some(plan),&rx).await["stateChanged"],false);
        tx.send(false).unwrap();
        note(&store,&ws,"B","other");
        assert_eq!(selection::run_agent_index(&store,&cid,true,args,&provider,Some(plan),&rx).await["stateChanged"],false);
        let args=json!({"noteIds":[id]}).to_string();
        let preview=selection::run_agent_index(&store,&cid,true,&args,&provider,None,&rx).await;
        let result=selection::run_agent_index(&store,&cid,true,&args,&provider,Some(&preview["pause"]["payload"]["nativeIndexPlan"]),&rx).await;
        assert_eq!(result["stateChanged"],true,"{result}");
        assert_eq!(local_status(&store.connection.lock().unwrap(),&ws).unwrap()["indexed"],1);
    }

    #[tokio::test]
    #[ignore="requires the verified local E5 fixture"]
    async fn real_e5_offline_workspace_search(){
        crate::local_embedding::fixture_dir();
        let store=LocalStore::open(Path::new(":memory:")).unwrap();
        let ws=create(&store,"workspace",json!({"name":"測試"}));
        let other=create(&store,"workspace",json!({"name":"隔離"}));
        let target=note(&store,&ws,"能源","屋頂太陽能板把日照轉成電力。");
        note(&store,&ws,"烘焙","麵包發酵後放進烤箱。");
        note(&store,&other,"私密","再生能源，光電設備。");
        assert!(offline_search(&store,&ws,"太陽能").await.is_err());
        let model=crate::local_embedding::ID;
        assert_eq!(models::select(&store,&ws,model).status,200);
        settings_request(&store,&ws,Some(true));
        let local=IndexService(None);
        for w in [&ws,&ws,&other]{index_next(&store,w,&local).await.unwrap();}
        let matches=offline_search(&store,&ws,"再生能源發電").await.unwrap().body;
        assert_eq!(matches[0]["noteId"],target);
        assert_eq!(matches.as_array().unwrap().len(),2);
        assert_eq!(settings_request(&store,&ws,None).body["indexed"],2);
        settings_request(&store,&ws,Some(false));
        assert!(offline_search(&store,&ws,"test").await.is_err());
    }

    #[tokio::test]
    async fn custom_index_uses_approved_loopback_and_validates_identity(){
        use std::io::{Read,Write};
        use std::net::TcpListener;
        let server=TcpListener::bind("127.0.0.1:0").unwrap();
        let base=format!("http://{}/v1",server.local_addr().unwrap());
        let raw=json!({"base":base,"embedding":"test:latest","chat":"","revision":"v1","key":""}).to_string();
        let model=crate::native_ai::endpoint::Endpoint::parse(&raw).unwrap().index_id().unwrap();
        let key=json!(["ollama",raw]).to_string();
        let service=IndexService(Some(&key));
        let mut cfg=Settings{provider:"openrouter".into(),enabled:true,model:"other".into(),dimensions:3,chunker:1};
        let input=vec!["合成筆記".to_string()];
        assert!(service.embed(&cfg,&input).await.is_err());
        cfg.model=model;
        let mock=std::thread::spawn(move||{
            let (mut sock,_)=server.accept().unwrap();
            sock.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request=Vec::new();
            let mut buf=[0u8;1024];
            while !request.ends_with(b"}"){
                let n=sock.read(&mut buf).unwrap();
                assert!(n>0 && request.len()<8192);
                request.extend_from_slice(&buf[..n]);
            }
            let request=String::from_utf8(request).unwrap();
            assert!(request.starts_with("POST /v1/embeddings "));
            assert!(!request.to_ascii_lowercase().contains("authorization:"));
            assert!(request.contains("test:latest") && !request.contains("custom/"));
            let body=json!({"model":"test:latest","data":[{"index":0,"embedding":[1,0,0]}]}).to_string();
            write!(sock,"HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
        });
        let response=service.embed(&cfg,&input).await.unwrap();
        mock.join().unwrap();
        assert_eq!(response.vectors,vec![vec![1.,0.,0.]]);
        assert_eq!(response.usage.embedding_service.as_deref(),Some("ollama"));
    }

    #[tokio::test]
    async fn building_another_model_does_not_switch_or_replace_active_vectors(){
        let store=LocalStore::open(Path::new(":memory:")).unwrap();
        let ws=create(&store,"workspace",json!({"name":"測試"}));
        note(&store,&ws,"甲","測試資料");
        settings_request(&store,&ws,Some(true));
        let active=index_next(&store,&ws,&fixed()).await.unwrap();
        let candidate=Some((active["model"].as_str().unwrap(),"custom/test/embedding"));
        let result=index_with_model(&store,&ws,&fixed(),None,None,false,None,candidate).await.unwrap();
        assert_eq!(result["indexed"],1);
        assert_eq!(result["dimensions"],3);
        assert_eq!(settings_request(&store,&ws,None).body,active);
        assert_eq!(models::select(&store,&ws,"custom/test/embedding").body["indexed"],1);
        assert!(index_with_model(&store,&ws,&fixed(),None,None,false,None,candidate).await.is_err());
    }

    #[tokio::test]
    async fn indexes_only_the_requested_note() {
        let store=LocalStore::open(Path::new(":memory:")).unwrap();
        let workspace=create(&store,"workspace",json!({"name":"索引"}));
        let ids=[note(&store,&workspace,"甲","第一篇"),note(&store,&workspace,"乙","第二篇")];
        let id=ids.iter().max().unwrap();
        let provider=fixed();
        settings_request(&store,&workspace,Some(true));
        let target=|version|Some(IndexTarget{note_id:id.clone(),version});
        assert!(index_selected(&store,&workspace,&provider,target(9)).await.is_err());
        for _ in 0..2{
            assert_eq!(index_selected(&store,&workspace,&provider,target(1)).await.unwrap()["indexed"],1);
        }
        assert_eq!(provider.calls.borrow().len(),1);
        let (path,rev):(String,String)=store.connection.lock().unwrap().query_row("SELECT path,revision_id FROM notes WHERE id=?",[id],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
        let args=|force:bool|json!({"items":[{"id":id,"path":path,"version":1}],"force":force});
        let model=settings_request(&store,&workspace,None).body["model"].as_str().unwrap().to_string();
        assert_eq!(selection::test_count(&store,&workspace,args(false)),0);
        assert_eq!(selection::test_count(&store,&workspace,args(true)),1);
        assert!(index_one(&store,&workspace,&provider,target(1),Some((&model,"wrong")),true,None).await.is_err());
        let resume = || selection::remaining(&store.connection.lock().unwrap(), "batch", id).unwrap();
        let live = || store.connection.lock().unwrap().query_row("SELECT id FROM note_embedding_chunks WHERE note_id=?",[id],|r|r.get::<_,String>(0)).unwrap();
        let original = live();
        assert!(resume());
        index_one(&store,&workspace,&provider,target(1),Some((&model,&rev)),true,Some("batch")).await.unwrap();
        assert!(!resume());
        assert_eq!(live(),original);
        assert!(selection::publish(&mut store.connection.lock().unwrap(),"batch",&workspace,&model,&[id.clone(),"missing".into()]).is_err());
        assert_eq!(live(),original);
        assert!(!resume());
        selection::publish(&mut store.connection.lock().unwrap(),"batch",&workspace,&model,std::slice::from_ref(id)).unwrap();
        assert_ne!(live(),original);
        assert!(resume());
        store.connection.lock().unwrap().execute("UPDATE note_embedding_chunks SET chunk_index=99 WHERE note_id=?",[id]).unwrap();
        assert!(resume());
        assert_eq!(selection::test_count(&store,&workspace,args(false)),1);
        store.connection.lock().unwrap().execute("UPDATE note_embedding_chunks SET chunk_index=0 WHERE note_id=?",[id]).unwrap();
        assert!(selection::remaining(&store.connection.lock().unwrap(), "another", id).unwrap());
        assert_eq!(provider.calls.borrow().len(),2);
        assert_eq!(store.connection.lock().unwrap().query_row("SELECT DISTINCT note_id FROM note_embedding_chunks",[],|r|r.get::<_,String>(0)).unwrap(),*id);
    }

    #[tokio::test]
    async fn reuses_unchanged_chunks_and_rejects_index_write_after_edit() {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let workspace = create(&store, "workspace", json!({ "name": "研究" }));
        let first = "光".repeat(CHUNK_SIZE);
        let note = note(&store, &workspace, "觀測", &format!("{first}\n\n太陽能"));
        let path = format!("/api/notes/{note}");
        let provider = fixed();
        settings_request(&store, &workspace, Some(true));
        assert_eq!(
            index_next(&store, &workspace, &provider).await.unwrap()["indexed"],
            1
        );
        assert_eq!(provider.calls.borrow()[0].len(), 3);
        update(
            &store,
            &path,
            "PUT",
            json!({ "body": format!("{first}\n\n新正文"), "version": 1 }),
        );
        let another_edit = || {
            update(
                &store,
                &path,
                "PUT",
                json!({ "body": format!("{first}\n\n更新正文"), "version": 2 }),
            )
        };
        let racing = Fixed {
            before_return: Some(&another_edit),
            ..fixed()
        };
        assert!(index_next(&store, &workspace, &racing).await.is_err());
        assert_eq!(*racing.calls.borrow(), vec![vec!["新正文"]]);
        assert_eq!(
            settings_request(&store, &workspace, None).body["indexed"],
            0
        );
        assert_eq!(
            index_next(&store, &workspace, &provider).await.unwrap()["indexed"],
            1
        );
        assert_eq!(&provider.calls.borrow()[1], &["更新正文"]);
        assert_eq!(
            index_next(&store, &workspace, &provider).await.unwrap()["indexed"],
            1
        );
        assert_eq!(provider.calls.borrow().len(), 2);
    }

    #[test]
    fn adapter_rejects_wrong_model_dimensions_and_duplicate_indices() {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let mut s = settings(&store.connection.lock().unwrap()).unwrap();
        assert_eq!(s.model, "openai/text-embedding-3-small");
        assert_eq!(s.dimensions, 1536);
        s.dimensions = 2;
        let result = |model: &str, data: Value| {
            parse_embeddings(&json!({ "model": model, "data": data }), &s, 2)
        };
        let mut data =
            json!([{ "index": 1, "embedding": [0, 1] }, { "index": 0, "embedding": [1, 0] }]);
        assert_eq!(
            result(&s.model, data.clone()).unwrap().vectors,
            vec![vec![1.0, 0.0], vec![0.0, 1.0]]
        );
        assert!(result("text-embedding-3-small", data.clone()).is_ok());
        for wrong in ["other/text-embedding-3-small", "text-embedding-3-large", "openai/text-embedding-3-small-extra"] {
            let error = result(wrong, data.clone()).err().unwrap();
            assert!(error.contains(wrong) && error.contains("名稱與設定不符"));
        }
        assert!(!result("sk-private", data.clone()).err().unwrap().contains("sk-private"));
        let error = parse_embeddings(&json!({"error":{"code":429,"message":"private"}}), &s, 2)
            .err().unwrap();
        assert!(error.contains("429") && !error.contains("private"));
        assert!(parse_embeddings(&json!({"data":[]}), &s, 2).err().unwrap().contains("缺少模型"));
        data[1]["embedding"] = json!([1]);
        assert!(result("text-embedding-3-small", data.clone()).is_err());
        assert!(result(&s.model, data.clone()).is_err());
        data[1] = json!({ "index": 1, "embedding": [1, 0] });
        assert!(result(&s.model, data).is_err());
    }

    #[tokio::test]
    async fn automatic_context_priority_scope_and_cost() {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let home = create(&store, "workspace", json!({"name":"研究"}));
        let other = create(&store, "workspace", json!({"name":"來源"}));
        let secret = create(&store, "workspace", json!({"name":"私人"}));
        let a = note(&store, &home, "主題", "[[去程]]");
        let out = note(&store, &home, "去程", "[[次層]]");
        note(&store, &home, "次層", "不帶入正文");
        let back = note(&store, &home, "回程", "[[主題]]");
        let direct = note(&store, &home, "日誌", "明天會議");
        let solar = note(&store, &home, "光電", "太陽能");
        note(&store, &secret, "私人日誌", "不可讀");
        let talk = create(
            &store,
            "conversation",
            json!({"workspaceId":home,"noteId":a,"notesEnabled":true}),
        );
        let path = format!("/api/conversations/{talk}");
        update(
            &store,
            &path,
            "PATCH",
            json!({"sourceWorkspaceIds":[other]}),
        );
        let prepared = store.prepare_chat(&talk, "automatic-question", "私人日誌 再生電力", None);
        assert_eq!(prepared.status, 200, "{}", prepared.body);
        let h = prepared.body["messages"].as_array().unwrap().clone();
        let p = fixed();
        settings_request(&store, &home, Some(true));
        let mut first = chat::assemble(&store, &talk, &h, &p).await.unwrap();
        first.fit(&[], &h, 32000, 2048).unwrap();
        assert!(first.reference.contains("未完成"));
        assert!(p.calls.borrow().is_empty());
        note(&store, &other, "私人日誌", "不可讀");
        index_selected(&store, &home, &p, Some(IndexTarget { note_id: solar.clone(), version: 1 })).await.unwrap();
        for w in [&other, &secret] {
            index_next(&store, w, &p).await.unwrap();
        }
        p.calls.borrow_mut().clear();
        let mut ctx = chat::assemble(&store, &talk, &h, &p).await.unwrap();
        ctx.fit(&[], &h, 32000, 2048).unwrap();
        assert_eq!(p.calls.borrow().len(), 1);
        assert!(ctx.usage["call_id"].is_string());
        let usage: ChatUsage = serde_json::from_value(ctx.usage.clone()).unwrap();
        let event = store
            .record_chat_usage(
                &talk,
                ctx.usage["model"].as_str().unwrap(),
                "embedding",
                &usage,
            )
            .unwrap();
        assert_eq!(event["call_type"], "embedding");
        assert_eq!(usage.input_tokens, Some(12));
        assert_eq!(usage.cost_usd, Some(0.000001));
        assert_eq!(
            ctx.sources
                .iter()
                .map(|v| v["noteId"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec![direct, out, back, solar]
        );
        assert!(ctx.reference.contains("第二層：次層"));
        assert!(ctx.reference.contains("[N4] 光電.md"));
        assert!(!ctx.reference.contains("不可讀") && !ctx.reference.contains("不帶入正文"));
        let mut offline = fixed();
        offline.offline = true;
        let mut degraded = chat::assemble(&store, &talk, &h, &offline).await.unwrap();
        degraded.fit(&[], &h, 32000, 2048).unwrap();
        assert_eq!(degraded.sources.len(), 3);
        assert!(degraded.reference.contains("未完成"));
        update(&store, &path, "PATCH", json!({"notesEnabled":false}));
        assert!(!chat::permitted(&store, &talk, &ctx.scope));
        assert!(
            chat::assemble(&store, &talk, &h, &p)
                .await
                .unwrap()
                .reference
                .is_empty()
        );
        assert_eq!(p.calls.borrow().len(), 1);
    }

    #[tokio::test]
    async fn automatic_context_unanchored_caps_and_rechecks_scope() {
        let store = LocalStore::open(Path::new(":memory:")).unwrap();
        let home = create(&store, "workspace", json!({"name":"研究"}));
        let talk = create(
            &store,
            "conversation",
            json!({"workspaceId":home,"notesEnabled":true}),
        );
        let p = fixed();
        let names = (0..12).map(|i| format!("行程{i:02}")).collect::<Vec<_>>();
        for n in &names {
            note(&store, &home, n, "太陽能");
        }
        settings_request(&store, &home, Some(true));
        index_next(&store, &home, &p).await.unwrap();
        p.calls.borrow_mut().clear();
        let h = [json!({"role":"user","content":names.join(" ")})];
        let mut ctx = chat::assemble(&store, &talk, &h, &p).await.unwrap();
        ctx.fit(&[], &h, 32000, 2048).unwrap();
        assert_eq!(ctx.sources.len(), 10);
        assert!(ctx.reference.contains("[N10]") && !ctx.reference.contains("[N11]"));
        assert!(p.calls.borrow().is_empty());
        let revoke = || {
            update(
                &store,
                &format!("/api/conversations/{talk}"),
                "PATCH",
                json!({"notesEnabled":false}),
            )
        };
        let changing = Fixed {
            before_return: Some(&revoke),
            ..fixed()
        };
        let h = [json!({"role":"user","content":"再生電力"})];
        assert!(chat::assemble(&store, &talk, &h, &changing).await.is_none());
        assert_eq!(changing.calls.borrow().len(), 1);
    }
}

#[path="semantic_selection.rs"]
pub(crate) mod selection;
