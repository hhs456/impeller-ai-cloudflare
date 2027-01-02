use super::*;
use rusqlite::{Connection, OptionalExtension, params};
use tauri::Manager;
use tauri_plugin_keyring_store::KeyringExt;
use uuid::Uuid;
mod device;
mod login;
mod vault;
const ERROR: &str = "無法讀取或儲存本機 AI 連線。";
fn db(app: &AppHandle) -> Result<Connection, String> {
    let dir = app.path().app_local_data_dir().map_err(|_| ERROR)?;
    std::fs::create_dir_all(&dir).map_err(|_| ERROR)?;
    let db = Connection::open(dir.join("ai-services.sqlite")).map_err(|_| ERROR)?;
    init(&db).map_err(|_| ERROR)?;
    Ok(db)
}
fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS host(id INTEGER PRIMARY KEY,host TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY,provider TEXT NOT NULL,name TEXT NOT NULL,auth TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS routes(workspace TEXT,conversation TEXT,feature TEXT,account TEXT NOT NULL,PRIMARY KEY(workspace,conversation,feature));
 INSERT OR IGNORE INTO accounts VALUES ('openrouter.active','openrouter','原有 OpenRouter','key'),('tavily.active','tavily','原有 Tavily','key');")
}
fn route(db: &Connection, w: &str, c: &str, f: &str) -> Result<String, String> {
    let id = db
        .query_row(
            "SELECT account FROM routes WHERE workspace IN ('',?1) AND conversation IN ('',?2)
         AND feature=?3 ORDER BY workspace<>'' DESC,conversation<>'' DESC LIMIT 1",
            params![w, c, f],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|_| ERROR)?
        .unwrap_or_else(|| {
            match f {
                "mode" => "auto",
                "search" => "tavily.active",
                _ => "openrouter.active",
            }
            .to_owned()
        });
    if id == "follow" && f == "search" {
        return route(db, w, c, "chat");
    }
    Ok(id)
}
fn provider(db: &Connection, id: &str) -> Result<String, String> {
    db.query_row("SELECT provider FROM accounts WHERE id=?1", [id], |r| {
        r.get(0)
    })
    .map_err(|_| "連線已解除，請手動改選。".into())
}
fn assign(db: &Connection, w: &str, c: &str, f: &str, id: &str) -> Result<(), String> {
    if !matches!(f, "chat" | "index" | "search" | "mode")
        || (!c.is_empty() && (w.is_empty() || f != "chat"))
    {
        return Err("設定範圍無效".into());
    }
    if id.is_empty() {
        db.execute(
            "DELETE FROM routes WHERE workspace=?1 AND conversation=?2 AND feature=?3",
            params![w, c, f],
        )
        .map_err(|_| ERROR)?;
        return Ok(());
    }
    if f == "mode" {
        if !matches!(id, "auto" | "ask" | "manual") {
            return Err("搜尋模式無效".into());
        }
    } else if !(f == "search" && matches!(id, "off" | "follow")) {
        let p = provider(db, id)?;
        if (f == "index" && !matches!(p.as_str(), "openrouter" | "openai" | "ollama" | "compatible"))
            || (f == "chat" && !matches!(p.as_str(), "openrouter" | "openai" | "ollama" | "compatible" | "chatgpt"))
            || (f == "search" && (p == "chatgpt" || endpoint::custom(&p)))
        {
            return Err("連線不支援此功能".into());
        }
    }
    db.execute(
        "INSERT OR REPLACE INTO routes VALUES(?1,?2,?3,?4)",
        params![w, c, f, id],
    )
    .map_err(|_| ERROR)?;
    Ok(())
}
pub(crate) fn selected(app: &AppHandle, w: &str, c: &str, f: &str) -> Result<String, String> {
    if f=="index" && semantic::builtin(&app.state::<LocalStore>())? {return Ok(crate::local_embedding::ACCOUNT.into());}
    route(&db(app)?, w, c, f)
}
pub(crate) async fn configured_index(app:&AppHandle,w:&str)->Result<Option<String>,String>{
    let id=route(&db(app)?,w,"","index")?;
    let p=service(app,&id)?;
    if !matches!(p.as_str(),"openrouter"|"openai"|"ollama"|"compatible"){return Err("不支援的索引服務。".into());}
    Ok(read_credential(app.clone(),id).await?.map(|secret|json!([p,secret]).to_string()))
}

pub(crate) async fn key(
    app: &AppHandle,
    w: &str,
    c: &str,
    f: &str,
) -> Result<Option<String>, String> {
    let id = selected(app, w, c, f)?;
    if f=="index" && id==crate::local_embedding::ACCOUNT {return Ok(Some(crate::local_embedding::key()));}
    if id == "off" {
        return Ok(None);
    }
    let service = provider(&db(app)?, &id)?;
    if f == "index" && matches!(service.as_str(), "openrouter" | "openai" | "ollama" | "compatible") {
        return Ok(read_credential(app.clone(), id)
            .await?
            .map(|secret| json!([service, secret]).to_string()));
    }
    if service != "openrouter" {
        return Err("此操作僅支援 OpenRouter，目前連線無法執行。".into());
    }
    read_credential(app.clone(), id).await
}
pub(super) fn service(app: &AppHandle, id: &str) -> Result<String, String> {
    provider(&db(app)?, id)
}
pub(super) async fn available(app: &AppHandle, web: bool) -> bool {
    let ids = (|| -> Option<Vec<String>> {
        let db = db(app).ok()?;
        let mut q = db
            .prepare("SELECT id FROM accounts WHERE
              (NOT ?1 AND provider IN ('openrouter','openai','chatgpt','ollama','compatible')) OR
              (?1 AND provider NOT IN ('chatgpt','ollama','compatible') AND (id='tavily.active' OR
                EXISTS(SELECT 1 FROM routes WHERE feature='search' AND
                     (account=accounts.id OR (account='follow' AND accounts.provider IN ('openrouter','openai'))))))")
            .ok()?;
        let ids = q
            .query_map([web], |r| r.get(0))
            .ok()?
            .collect::<Result<Vec<String>, _>>()
            .ok()?;
        Some(ids)
    })()
    .unwrap_or_default();
    for id in ids {
        if matches!(read_credential(app.clone(), id).await, Ok(Some(_))) {
            return true;
        }
    }
    false
}
fn list(db: &Connection) -> Result<Value, String> {
    let collect = |sql: &str| -> rusqlite::Result<Vec<Value>> {
        let mut q = db.prepare(sql)?;
        let rows = q.query_map([], |r| {
            Ok(json!([
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?
            ]))
        })?;
        rows.collect()
    };
    Ok(
        json!({"accounts":collect("SELECT id,provider,name,auth FROM accounts ORDER BY rowid").map_err(|_|ERROR)?,"routes":collect("SELECT workspace,conversation,feature,account FROM routes").map_err(|_|ERROR)?}),
    )
}
// The Android WebView may suspend the original IPC reply while the browser is in front.
// Keep only a short-lived outcome, never tokens, codes, or authorization URLs.
struct LoginState {id:String, started:Instant, result:Option<Result<(),String>>}
static LOGIN: Mutex<Option<LoginState>> = Mutex::new(None);

fn login_status(state:Option<&LoginState>,ticket:&str,received:bool)->Value{
        let current=state.filter(|state|state.id==ticket && state.started.elapsed()<Duration::from_secs(600));
        match current {
            None=>json!({"phase":"expired"}),
            Some(s)=>match &s.result{
                Some(Ok(()))=>json!({"phase":"saved"}),
                Some(Err(message))=>json!({"phase":"failed","error":message}),
                None=>json!({"phase":if received{"exchange"}else{"browser"}}),
            }
        }
}

#[test]
fn recover_login_result_after_browser(){
    let mut s=LoginState{id:"test".into(),started:Instant::now(),result:None};
    assert_eq!(login_status(Some(&s),"test",false)["phase"],"browser");
    assert_eq!(login_status(Some(&s),"test",true)["phase"],"exchange");
    s.result=Some(Ok(()));
    assert_eq!(login_status(Some(&s),"test",true)["phase"],"saved");
    assert_eq!(login_status(Some(&s),"other",true)["phase"],"expired");
    s.result=Some(Err("拒絕".into()));
    assert_eq!(login_status(Some(&s),"test",true)["phase"],"failed");
    s.started-=Duration::from_secs(601);
    assert_eq!(login_status(Some(&s),"test",true)["phase"],"expired");
}

pub(crate) async fn request(
    app:&AppHandle, window:tauri::WebviewWindow, body:Option<String>,cache:&ModelCatalogCache
)->Result<ApiReply,String>{
    let input:Value=serde_json::from_str(body.as_deref().unwrap_or("{}")).map_err(|_|ERROR)?;
    let ticket=input["ticket"].as_str().unwrap_or("");
    if input["op"]=="loginStatus" {
        let state=LOGIN.lock().map_err(|_|ERROR)?;
        let body=login_status(state.as_ref(),ticket,login::received());
        return Ok(ApiReply{status:200,body});
    }
    if input["op"]!="login" {return execute(app,window,&input,cache).await;}
    Uuid::parse_str(ticket).map_err(|_|"登入識別碼無效")?;
    {
        let mut state=LOGIN.lock().map_err(|_|ERROR)?;
        if state.as_ref().is_some_and(|s|s.result.is_none() && s.started.elapsed()<Duration::from_secs(300)){return Err("已有登入進行中。".into());}
        login::reset_received();
        *state=Some(LoginState{id:ticket.into(),started:Instant::now(),result:None});
    }
    let reply=execute(app,window,&input,cache).await;
    if let Some(state)=LOGIN.lock().map_err(|_|ERROR)?.as_mut().filter(|s|s.id==ticket){
        state.result=Some(reply.as_ref().map(|_|()).map_err(Clone::clone));
    }
    reply
}

async fn disconnect(
    approval: Result<bool, &'static str>,
    remote: impl Future<Output = Option<bool>>,
    local: impl Future<Output = Result<(), String>>,
) -> Result<Option<bool>, String> {
    if !approval.map_err(|_| "無法開啟原生確認，未解除連線。")? {
        return Err("已取消解除".into());
    }
    let revoked = remote.await;
    local.await.map_err(|_| removal_failure(revoked))?;
    Ok(revoked)
}

#[tokio::test]
async fn disconnect_requires_approval_and_preserves_remote_result() {
    for decision in [Ok(false), Err("busy")] {
        assert!(disconnect(decision, async { panic!("revoke") }, async { panic!("delete") }).await.is_err());
    }
    for result in [Some(true), Some(false), None] {
        let mut credential = Some("synthetic");
        let outcome = disconnect(Ok(true), async { result }, async {
            credential.take();
            Ok(())
        }).await.unwrap();
        assert_eq!(outcome, result);
        assert!(credential.is_none());
        let error = disconnect(Ok(true), async { result }, async { Err("synthetic".into()) }).await.unwrap_err();
        assert!(error.contains("本機解除未完成") && !error.contains("synthetic"));
        assert!(error.contains(match result {
            Some(true) => "已撤銷此 ChatGPT",
            Some(false) => "未確認遠端撤銷",
            None => "未撤銷遠端授權",
        }));
    }
}

fn removal_failure(revoked: Option<bool>) -> String {
    let remote = match revoked {
        Some(true) => "已撤銷此 ChatGPT 登入授權。",
        Some(false) => "未確認遠端撤銷，請到 ChatGPT 設定解除應用程式授權。",
        None => "未撤銷遠端授權，如有金鑰請另至供應商撤銷。",
    };
    format!("本機解除未完成，請檢查系統憑證庫後重試。{remote}")
}

async fn execute(
    app: &AppHandle,
    window: tauri::WebviewWindow,
    input: &Value,
    cache: &ModelCatalogCache,
) -> Result<ApiReply, String> {

    let get = |k: &str| input[k].as_str().unwrap_or("");
    let id = get("id");
    let op = get("op");
    if op == "cancel" {
        login::cancel();
        return Ok(ApiReply {
            status: 200,
            body: json!({}),
        });
    }
    if matches!(op, "deviceStatus" | "clearSite" | "clearDevice") {
        return device::request(app, window, op, id, cache).await;
    }
    if op == "active" {
        let db = db(app)?;
        let describe = |f: &str| -> Result<Value, String> {
            if f=="index" && semantic::builtin(&app.state::<LocalStore>())? {return Ok(json!({"name":"本機 E5","provider":"builtin"}));}
            let id = route(&db, get("workspace"), get("conversation"), f)?;
            if id == "off" {
                return Ok(json!({"name":"已關閉"}));
            }
            let Some((p, name)) = db
                .query_row(
                    "SELECT provider,name FROM accounts WHERE id=?1",
                    [&id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()
                .map_err(|_| ERROR)?
            else {
                return Ok(json!({"name":"已解除"}));
            };
            if f == "search" && (p == "chatgpt" || endpoint::custom(&p)) {
                return Ok(json!({"name":"不支援跟隨搜尋"}));
            }
            Ok(json!({"name":name,"provider":p}))
        };
        return Ok(ApiReply {
            status: 200,
            body: json!({"chat":describe("chat")?,"index":describe("index")?,"web":describe("search")?}),
        });
    }
    let mut revoked = None;
    let attempt = login::generation();
    let _guard = credentials::MUTATION
        .try_lock()
        .map_err(|_| "正在處理其他連線")?;
    let db = db(app)?;
    match op {
        "" => (),
        "assign" => assign(
            &db,
            get("workspace"),
            get("conversation"),
            get("feature"),
            id,
        )?,
        "remove" if id.starts_with("ai.") => {
            let service = provider(&db, id)?;
            let name: String = db.query_row("SELECT name FROM accounts WHERE id=?1", [id], |r| r.get(0))
                .map_err(|_| ERROR)?;
            let prompt = credentials::removal_prompt(&service, &name, service == "chatgpt");
            let approval = crate::backup_preview::confirm_operation(window, prompt, false).await;
            let remote = async {
                if service != "chatgpt" {
                    return None;
                }
                Some(match vault::read(app.clone(), id.into()).await {
                    Ok(Some(raw)) => login::revoke(&raw).await,
                    _ => false,
                })
            };
            let local = async {
                cache.clear();
                if service == "chatgpt" {
                    vault::clear(app, id).await?;
                }
                credentials::delete_credential(app.clone(), id.into()).await
            };
            revoked = disconnect(approval, remote, local).await?;
            // Keep selections so removal cannot silently charge another account.
            db.execute("DELETE FROM accounts WHERE id=?1", [id])
                .map_err(|_| removal_failure(revoked))?;
        }
        "save" | "login" | "rename" => {
            let name = get("name").trim();
            if name.is_empty() || name.chars().count() > 60 || name.chars().any(char::is_control) {
                return Err("請輸入 1 至 60 字的連線名稱".into());
            }
            let p = get("provider");
            if !matches!(p, "openrouter" | "tavily" | "brave" | "chatgpt" | "openai" | "ollama" | "compatible")
                || (op == "login" && !matches!(p, "openrouter" | "chatgpt"))
                || (op == "save" && p == "chatgpt")
            {
                return Err("不支援此供應商".into());
            }
            if !id.is_empty() && (!id.starts_with("ai.") || provider(&db, id)? != p) {
                return Err("連線不符".into());
            }
            if op == "rename" {
                db.execute("UPDATE accounts SET name=?1 WHERE id=?2", params![name, id])
                    .map_err(|_| ERROR)?;
            } else {
                let account = if id.is_empty() {
                    format!("ai.{}", Uuid::new_v4())
                } else {
                    id.to_string()
                };
                let key = if endpoint::custom(p) {
                    endpoint::Endpoint::setup(&input,window).await?
                } else if p == "chatgpt" {
                    db.execute(
                        "INSERT OR IGNORE INTO host VALUES(1,?1)",
                        [format!("urn:uuid:{}", Uuid::new_v4())],
                    )
                    .map_err(|_| ERROR)?;
                    let host = db
                        .query_row("SELECT host FROM host WHERE id=1", [], |r| {
                            r.get::<_, String>(0)
                        })
                        .map_err(|_| ERROR)?;
                    let previous = if id.is_empty() {
                        None
                    } else {
                        Some(
                            vault::read(app.clone(), account.clone())
                                .await?
                                .ok_or("原有帳號憑證已失效，請新增連線")?,
                        )
                    };
                    login::plan(window, host, previous).await?
                } else if op == "login" {
                    login::authorize(window).await?
                } else {
                    get("key").trim().to_string()
                };
                if key.is_empty()
                    || key.len() > if p == "chatgpt" { 32768 } else { 4096 }
                    || key.chars().any(char::is_control)
                {
                    return Err("金鑰無效".into());
                }
                if p != "chatgpt" && !endpoint::custom(p) {
                    credentials::validate_credential(p, &key).await?;
                }
                if op == "login" && login::generation() != attempt {
                    return Err("已取消登入".into());
                }
                let plan = p == "chatgpt";
                let handle = app.clone();
                let slot = account.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if plan {
                        vault::replace(&handle, &slot, &key)
                    } else {
                        handle.keyring().store.set_password(&slot, &key).is_ok()
                    }
                })
                .await
                .map_err(|_| ERROR)?
                .then_some(())
                .ok_or("無法寫入裝置安全儲存區，請解鎖裝置後重試。")?;
                if op=="login" {
                    let stored=if plan {vault::read(app.clone(),account.clone()).await?}else{read_credential(app.clone(),account.clone()).await?};
                    if stored.is_none(){return Err("未能從裝置安全儲存區讀回登入憑證。".into());}
                }
                if db
                    .execute(
                        "INSERT OR REPLACE INTO accounts VALUES(?1,?2,?3,?4)",
                        params![
                            account,
                            p,
                            name,
                            if op == "login" { "login" } else { "key" }
                        ],
                    )
                    .is_err()
                {
                    if id.is_empty() {
                        if plan {
                            let _ = vault::clear(app, &account).await;
                        }
                        let _ = credentials::delete_credential(app.clone(), account).await;
                    }
                    return Err(ERROR.into());
                }
            }
        }
        _ => return Err("操作不支援".into()),
    }
    if !op.is_empty() {
        cache.clear()
    }
    let mut data = list(&db)?;
    if let Some(ok) = revoked { data["revoked"] = json!(ok); }
    for row in data["accounts"].as_array_mut().unwrap() {
        let id = row[0].as_str().unwrap().to_owned();
        let configured = read_credential(app.clone(), id).await?.is_some();
        row.as_array_mut().unwrap().push(json!(configured));
    }
    Ok(ApiReply {
        status: 200,
        body: data,
    })
}

#[test]
fn independent_routes() {
    let db = Connection::open_in_memory().unwrap();
    init(&db).unwrap();
    db.execute_batch(
        "INSERT INTO accounts VALUES('ai.a','openrouter','a','login'),('ai.b','brave','b','key');",
    )
    .unwrap();
    db.execute("INSERT INTO accounts VALUES('ai.custom','ollama','local','key')",[]).unwrap();
    for feature in ["chat","index"] {
        assign(&db,"local","",feature,"ai.custom").unwrap();
        assert_eq!(route(&db,"local","",feature).unwrap(),"ai.custom");
    }
    assert!(assign(&db,"local","","search","ai.custom").is_err());
    assign(&db, "w", "c", "chat", "ai.a").unwrap();
    assign(&db, "w", "", "search", "follow").unwrap();
    init(&db).unwrap();
    assert_eq!(route(&db, "w", "c", "search").unwrap(), "ai.a");
    assert_eq!(route(&db, "w", "c", "index").unwrap(), "openrouter.active");
    assert_eq!(route(&db, "other", "c", "search").unwrap(), "tavily.active");
    assert!(assign(&db, "w", "", "index", "ai.b").is_err());
    assign(&db, "w", "", "search", "off").unwrap();
    assert_eq!(route(&db, "w", "c", "search").unwrap(), "off");
    db.execute("DELETE FROM accounts WHERE id='ai.a'", [])
        .unwrap();
    assert!(provider(&db, &route(&db, "w", "c", "chat").unwrap()).is_err());
}

#[test]
fn mixed_accounts_and_search_modes() {
    let db = Connection::open_in_memory().unwrap();
    init(&db).unwrap();
    db.execute_batch("INSERT INTO accounts VALUES('ai.1','chatgpt','one','login'),('ai.2','brave','two','key'),('ai.3','openai','three','key')").unwrap();
    assign(&db, "w", "", "chat", "ai.1").unwrap();
    assign(&db, "w", "", "search", "ai.2").unwrap();
    assign(&db, "w", "", "mode", "ask").unwrap();
    assert_eq!(route(&db, "w", "c", "mode").unwrap(), "ask");
    assert_eq!(route(&db, "w", "c", "chat").unwrap(), "ai.1");
    assert_eq!(route(&db, "w", "c", "index").unwrap(), "openrouter.active");
    assert!(assign(&db, "w", "", "index", "ai.1").is_err());
    assert!(assign(&db, "w", "", "search", "ai.1").is_err());
    assert!(assign(&db, "w", "c", "index", "ai.3").is_err());
    assign(&db, "w", "c", "chat", "ai.3").unwrap();
    assert_eq!(route(&db, "w", "c", "search").unwrap(), "ai.2");
    assert_eq!(route(&db, "w", "c", "index").unwrap(), "openrouter.active");
}
pub(crate) struct Chat {
    pub account: String,
    pub provider: String,
    pub endpoint: Option<endpoint::Endpoint>,
    secret: std::sync::Mutex<String>,
    app: AppHandle,
}
pub(crate) async fn chat(app: &AppHandle, w: &str, c: &str) -> Result<Chat, String> {
    let id = selected(app, w, c, "chat")?;
    let provider = service(app, &id)?;
    let raw = if provider == "chatgpt" {
        let _guard = credentials::MUTATION.try_lock().map_err(|_| "帳號更新中，請稍後重試")?;
        let raw = vault::read(app.clone(), id.clone()).await?.ok_or("請重新登入 ChatGPT")?;
        Some(login::renew(app, &id, &raw, false).await?)
    } else {
        read_credential(app.clone(), id.clone()).await?
    }
    .ok_or("請先在 AI 服務與帳號選擇對話連線")?;
    let endpoint=if endpoint::custom(&provider){Some(endpoint::Endpoint::parse(&raw)?)}else{None};
    let secret = match provider.as_str() {
        "openrouter" | "openai" => raw,
        "ollama" | "compatible" => String::new(),
        "chatgpt" => serde_json::from_str::<Value>(&raw)
            .ok()
            .and_then(|v| v["access"].as_str().map(str::to_string))
            .ok_or("請重新登入 ChatGPT")?,
        _ => return Err("連線不支援對話".into()),
    };
    Ok(Chat {
        endpoint,
        app: app.clone(),
        account: id,
        provider,
        secret: std::sync::Mutex::new(secret),
    })
}

impl Chat {
    pub fn base(&self)->&str {
        self.endpoint.as_ref().map(|ep|ep.base.as_str()).unwrap_or(OPENROUTER_URL)
    }

    // Only a rejected request may be replayed. Never replay a partially received stream.
    pub(super) async fn send(&self, request: reqwest::RequestBuilder) -> Result<reqwest::Response,String> {
        let offline = "無法連線至 AI 服務，請檢查網路。";
        if let Some(ep)=&self.endpoint {
            let url=request.try_clone().and_then(|r|r.build().ok()).ok_or(ERROR)?.url().to_string();
            if !["models","chat/completions"].iter().any(|path|url==format!("{}/{path}",ep.base)){return Err("自訂連線目的地不符。".into());}
            let request=if ep.key.is_empty(){request}else{request.bearer_auth(&ep.key)};
            return request.send().await.map_err(|_|offline.into());
        }
        let request = request.headers(super::attribution(&self.provider));
        let retry = if self.provider=="chatgpt" { request.try_clone() } else { None };
        let access = self.secret.lock().map_err(|_| ERROR)?.clone();
        let response = request.bearer_auth(&access).send().await.map_err(|_| offline)?;
        if response.status().as_u16()!=401 { return Ok(response); }
        let Some(retry) = retry else { return Ok(response); };
        let next = {
            let _guard = credentials::MUTATION.try_lock().map_err(|_| "帳號更新中，請重試。")?;
            let raw = vault::read(self.app.clone(),self.account.clone()).await?.ok_or("連線已解除")?;
            let session: Value = serde_json::from_str(&raw).map_err(|_| ERROR)?;
            if session["access"] != access { return Err("登入已變更，請重新送出。".into()); }
            let renewed = login::renew(&self.app,&self.account,&raw,true).await?;
            serde_json::from_str::<Value>(&renewed).map_err(|_| ERROR)?
        };
        let updated = next["access"].as_str().ok_or(ERROR)?;
        *self.secret.lock().map_err(|_| ERROR)? = updated.to_owned();
        retry.bearer_auth(updated).send().await.map_err(|_| offline.into())
    }
}

#[cfg(all(test, windows))]
mod sandbox;