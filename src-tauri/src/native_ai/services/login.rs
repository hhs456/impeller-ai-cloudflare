use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::Url;
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    net::TcpListener,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};
use uuid::Uuid;
static RECEIVED:std::sync::atomic::AtomicBool=std::sync::atomic::AtomicBool::new(false);
pub(super) fn received()->bool{RECEIVED.load(Ordering::SeqCst)}
pub(super) fn reset_received(){RECEIVED.store(false,Ordering::SeqCst);}
static GENERATION: AtomicU64 = AtomicU64::new(0);
pub(super) fn generation() -> u64 {
    GENERATION.load(Ordering::SeqCst)
}
pub(super) fn cancel() {
    GENERATION.fetch_add(1, Ordering::SeqCst);
}
// The browser can complete the loopback redirect while Android still limits
// background networking. Wait before the single use of the authorization code.
async fn before_exchange(attempt:u64)->Result<(),String>{
    #[cfg(target_os="android")]
    wait_foreground(attempt,||crate::android_tls::RESUMED.load(Ordering::Acquire)).await?;
    if generation()!=attempt {return Err("已取消登入。".into());}
    Ok(())
}

// Android may resume before a network route is available. Only a failed
// connection establishment is safe to retry with a single-use code.
async fn exchange(
    request: reqwest::RequestBuilder,
    attempt: u64,
    service: &str,
    android: bool,
) -> Result<reqwest::Response, String> {
    let failure = |e| provider_error(service, "交換授權碼", e);
    before_exchange(attempt).await?;
    let retry = android.then(|| request.try_clone()).flatten();
    let response = match request.send().await {
        Err(e) if e.is_connect() && !e.is_timeout() && retry.is_some() => {
            tokio::time::sleep(Duration::from_secs(1)).await;
            before_exchange(attempt).await?;
            retry.unwrap().send().await
        }
        result => result,
    };
    response.and_then(reqwest::Response::error_for_status).map_err(failure)
}

#[tokio::test]
async fn exchange_recovers_dns_but_does_not_replay_rejected_codes() {
    use reqwest::dns::{Addrs, Name, Resolve, Resolving};
    use std::sync::Arc;

    #[derive(Debug)]
    struct ResumeDns(AtomicU64, std::net::SocketAddr);
    impl Resolve for ResumeDns {
        fn resolve(&self, _: Name) -> Resolving {
            let first = self.0.fetch_add(1, Ordering::SeqCst) == 0;
            let addr = self.1;
            Box::pin(async move {
                if first {
                    return Err(std::io::Error::other("temporary DNS failure").into());
                }
                Ok(Box::new(std::iter::once(addr)) as Addrs)
            })
        }
    }
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let dns = Arc::new(ResumeDns(AtomicU64::new(0), listener.local_addr().unwrap()));
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut buf = [0; 4096];
        assert!(stream.read(&mut buf).unwrap() > 0);
        stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsecret").unwrap();
        listener
    });
    let request = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(3))
        .dns_resolver(dns.clone()).build().unwrap().post("http://login.invalid/token").body("code=secret");
    // The standalone Android test binary has no Activity to signal onResume.
    #[cfg(target_os = "android")]
    let previous = crate::android_tls::RESUMED.swap(true, Ordering::AcqRel);
    let result = exchange(request, generation(), "ChatGPT", true).await;
    #[cfg(target_os = "android")]
    crate::android_tls::RESUMED.store(previous, Ordering::Release);
    let error = result.unwrap_err();
    assert_eq!(dns.0.load(Ordering::SeqCst), 2);
    assert!(error.contains("HTTP 400") && !error.contains("secret"));
    let listener = server.join().unwrap();
    listener.set_nonblocking(true).unwrap();
    assert_eq!(listener.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
}

#[cfg(any(test,target_os="android"))]
async fn wait_foreground(attempt:u64,foreground:impl Fn()->bool)->Result<(),String>{
    let deadline=Instant::now()+Duration::from_secs(75);
    loop{
        if generation()!=attempt {return Err("已取消登入。".into());}
        if foreground(){return Ok(());}
        if Instant::now()>=deadline{return Err("等待切回 App 逾時，請重新登入，授權後立即返回 Impeller Pages。".into());}
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test]
async fn exchange_waits_for_android_resume_and_honors_cancellation(){
    let calls=std::cell::Cell::new(0);
    wait_foreground(generation(),||{calls.set(calls.get()+1);calls.get()>1}).await.unwrap();
    assert_eq!(calls.get(),2);
    assert!(wait_foreground(generation().wrapping_add(1),||true).await.is_err());
}

const FAIL: &str = "OpenRouter 登入失敗，請重試或改用 API Key。";
fn callback(line: &str, state: &str) -> Option<(String, Option<String>)> {
    let path = line.strip_prefix("GET /callback?")?.split_once(" HTTP/")?.0;
    let url = Url::parse(&format!("http://localhost/?{path}")).ok()?;
    if url.query_pairs().any(|(k, _)| k == "error") {
        return None;
    }
    let mut clients = url.query_pairs().filter(|(k, _)| k == "client_id");
    let client = clients.next().map(|(_, v)| v.into_owned());
    if clients.next().is_some() {
        return None;
    }
    let mut codes = url.query_pairs().filter(|(k, _)| k == "code");
    let mut states = url.query_pairs().filter(|(k, _)| k == "state");
    let code = codes.next()?.1;
    (states.next()?.1 == state
        && states.next().is_none()
        && codes.next().is_none()
        && !code.is_empty())
    .then(|| (code.into_owned(), client))
}
fn receive(
    listener: TcpListener,
    state: String,
    generation: u64,
) -> Result<(String, Option<String>), String> {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(150)
        && GENERATION.load(Ordering::SeqCst) == generation
    {
        let Ok((mut stream, _)) = listener.accept() else {
            std::thread::sleep(Duration::from_millis(100));
            continue;
        };
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .map_err(|_| FAIL)?;
        let mut data = Vec::new();
        let mut buf = [0; 1024];
        let deadline = Instant::now() + Duration::from_secs(3);
        while data.len() < 16384 && Instant::now() < deadline {
            let Ok(n) = stream.read(&mut buf) else { break };
            if n == 0 {
                break;
            }
            data.extend_from_slice(&buf[..n]);
            if data.windows(4).any(|v| v == b"\r\n\r\n") {
                break;
            }
        }
        let text = String::from_utf8_lossy(&data);
        let code = callback(text.lines().next().unwrap_or(""), &state);
        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
        let _ = stream.write_all(crate::login_page::response(code.is_some()).as_bytes());
        if let Some(code) = code {
            RECEIVED.store(true,Ordering::SeqCst);
            return Ok(code);
        }
        if text.starts_with("GET /callback?error=") {
            break;
        }
    }
    Err("已取消登入或登入逾時。".into())
}
pub(super) async fn authorize(window: tauri::WebviewWindow) -> Result<String, String> {
    let generation = GENERATION.load(Ordering::SeqCst);
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|_| FAIL)?;
    listener.set_nonblocking(true).map_err(|_| FAIL)?;
    let redirect = format!(
        "http://localhost:{}/callback",
        listener.local_addr().map_err(|_| FAIL)?.port()
    );
    let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let state = Uuid::new_v4().to_string();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let url = Url::parse_with_params(
        "https://openrouter.ai/auth",
        &[
            ("callback_url", redirect.as_str()),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
            ("state", &state),
        ],
    )
    .map_err(|_| FAIL)?;
    crate::open_web_url(window, url.to_string()).await?;
    let (code, _) =
        tauri::async_runtime::spawn_blocking(move || receive(listener, state, generation))
            .await
            .map_err(|_| FAIL)??;
    if GENERATION.load(Ordering::SeqCst) != generation {
        return Err("已取消登入".into());
    }
    let request = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20)).build().map_err(|_|FAIL)?
        .post("https://openrouter.ai/api/v1/auth/keys")
        .json(&serde_json::json!({"code":code,"code_verifier":verifier,"code_challenge_method":"S256"}));
    let data = exchange(request, generation, "OpenRouter", cfg!(target_os="android")).await?
        .json::<serde_json::Value>().await.map_err(|_|"OpenRouter 授權回應格式無效。")?;
    if GENERATION.load(Ordering::SeqCst) != generation {
        return Err("已取消登入".into());
    }
    data["key"].as_str().map(str::to_string).ok_or(FAIL.into())
}
#[test]
fn callback_is_bound_to_attempt() {
    assert!(callback(
        "GET /callback?state=x&error=access_denied&code=bad HTTP/1.1",
        "x"
    )
    .is_none());
    assert!(callback(
        "GET /callback?state=x&code=ok&client_id=a&client_id=b HTTP/1.1",
        "x"
    )
    .is_none());
    assert!(verify(
        "invalid.jwt.signature",
        &serde_json::json!({}),
        "client",
        "nonce"
    )
    .is_none());
    let line = "GET /callback?state=one&code=a%2Bb HTTP/1.1";
    assert_eq!(callback(line, "one").map(|v| v.0).as_deref(), Some("a+b"));
    assert!(callback(line, "two").is_none());
    assert!(callback("GET /callback?code=a&state=one&code=b HTTP/1.1", "one").is_none());
}

fn audience_matches(claims: &Value, client: &str) -> bool {
    if claims.get("azp").is_some_and(|v| v != client) {
        return false;
    }
    match &claims["aud"] {
        Value::String(aud) => aud == client,
        Value::Array(aud) => {
            aud.iter().all(Value::is_string)
                && aud.iter().any(|v| v == client)
                && (aud.len() == 1 || claims["azp"] == client)
        }
        _ => false,
    }
}

#[test]
fn identity_is_bound_to_the_registered_client() {
    use serde_json::json;
    for claims in [
        json!({"aud":"a"}),
        json!({"aud":["a"]}),
        json!({"aud":["b","a"],"azp":"a"}),
    ] {
        assert!(audience_matches(&claims, "a"));
    }
    for claims in [
        json!({"aud":"a","azp":"b"}),
        json!({"aud":["b"]}),
        json!({"aud":["a","b"]}),
        json!({"aud":["a",null],"azp":"a"}),
        json!({"aud":"b","azp":"a"}),
    ] {
        assert!(!audience_matches(&claims, "a"));
    }
}

fn login_error(stage: &str, error: reqwest::Error) -> String {
    provider_error("ChatGPT",stage,error)
}

fn transport_reason(error:&(dyn std::error::Error+'static))->String{
    let mut current=Some(error);
    let mut reason="連線中斷，請確認 App 可使用網路".to_string();
    while let Some(cause)=current {
        // Inspect locally, never display raw URLs, HTTP bodies, or secrets.
        let text=cause.to_string().to_ascii_lowercase();
        if text.contains("certificate") || text.contains("certpath") || text.contains("trust anchor"){
            return "TLS 憑證驗證失敗，請確認裝置日期與網路憑證".into();
        }
        if text.contains("dns") || text.contains("lookup address") || text.contains("no address associated"){
            return "DNS 無法解析服務網址".into();
        }
        if let Some(io)=cause.downcast_ref::<std::io::Error>(){
            reason=match io.kind(){
                std::io::ErrorKind::ConnectionRefused=>"連線遭拒".into(),
                std::io::ErrorKind::ConnectionReset=>"遠端重設連線".into(),
                std::io::ErrorKind::NetworkUnreachable=>"無法到達網路".into(),
                std::io::ErrorKind::PermissionDenied=>"系統拒絕網路存取".into(),
                _=>io.raw_os_error().map(|n|format!("網路錯誤 {n}")).unwrap_or(reason)
            };
        }
        current=cause.source();
    }
    reason
}

#[test]
fn exchange_errors_are_redacted(){
    for (raw,expected) in [("dns error ?code=secret","DNS"),("certificate failure secret","TLS")]{
        let msg=transport_reason(&std::io::Error::other(raw));
        assert!(msg.contains(expected) && !msg.contains("secret"));
    }
}

fn provider_error(service:&str,stage:&str,error:reqwest::Error)->String{
    // Never include the response body, OAuth parameters or request URL.
    let reason = if let Some(status) = error.status() {
        format!("HTTP {}", status.as_u16())
    } else if error.is_timeout() {
        "連線逾時".into()
    } else {
        transport_reason(&error)
    };
    format!("{service} {stage}失敗（{reason}），請檢查網路後重新登入。")
}

fn verify(token: &str, keys: &serde_json::Value, client: &str, nonce: &str) -> Option<String> {
    use aws_lc_rs::signature::{RsaPublicKeyComponents, RSA_PKCS1_2048_8192_SHA256};
    let (signed, sig) = token.rsplit_once('.')?;
    let (head, claims) = signed.split_once('.')?;
    let decode = |s: &str| URL_SAFE_NO_PAD.decode(s).ok();
    let h: serde_json::Value = serde_json::from_slice(&decode(head)?).ok()?;
    if h["alg"] != "RS256" {
        return None;
    }
    let kid = h["kid"].as_str()?;
    let k = keys["keys"]
        .as_array()?
        .iter()
        .find(|k| k["kid"] == kid && k["kty"] == "RSA")?;
    let rsa = RsaPublicKeyComponents {
        n: decode(k["n"].as_str()?)?,
        e: decode(k["e"].as_str()?)?,
    };
    rsa.verify(
        &RSA_PKCS1_2048_8192_SHA256,
        signed.as_bytes(),
        &decode(sig)?,
    )
    .ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&decode(claims)?).ok()?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_secs();
    if claims["iss"] != "https://auth.openai.com"
        || !audience_matches(&claims, client)
        || claims["nonce"] != nonce
        || claims["exp"].as_u64()? <= now
    {
        return None;
    }
    Some(claims["sub"].as_str()?.to_string())
}
pub(super) async fn plan(
    window: tauri::WebviewWindow,
    host: String,
    previous: Option<String>,
) -> Result<String, String> {
    const DENIED: &str = "ChatGPT 授權失敗，請確認帳號與方案權限或重新登入。";
    let generation = GENERATION.load(Ordering::SeqCst);
    let old: serde_json::Value = match previous {
        Some(s) => serde_json::from_str(&s).map_err(|_| DENIED)?,
        None => serde_json::Value::Null,
    };
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|_| DENIED)?;
    listener.set_nonblocking(true).map_err(|_| DENIED)?;
    let redirect = format!(
        "http://{}/callback",
        listener.local_addr().map_err(|_| DENIED)?
    );
    let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let state = Uuid::new_v4().to_string();
    let nonce = Uuid::new_v4().to_string();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let registered = old["client"].as_str();
    let mut url = Url::parse_with_params(
        "https://auth.openai.com/api/accounts/authorize",
        &[
            ("client_id", registered.unwrap_or("dynamic_agent_client")),
            ("ext_agent_host_id", &host),
            ("redirect_uri", &redirect),
            ("response_type", "code"),
            (
                "scope",
                "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            ),
            ("resource", "https://api.openai.com/v1"),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
            ("nonce", &nonce),
            ("state", &state),
        ],
    )
    .map_err(|_| DENIED)?;
    if registered.is_none() {
        url.query_pairs_mut()
            .append_pair("agent_name_hint", "Impeller Pages");
    }
    crate::open_web_url(window, url.to_string()).await?;
    let (code, issued) =
        tauri::async_runtime::spawn_blocking(move || receive(listener, state, generation))
            .await
            .map_err(|_| DENIED)??;
    let client = issued
        .as_deref()
        .or(registered)
        .ok_or("ChatGPT 未回傳應用程式識別碼，請重新登入。")?;
    if client.is_empty()
        || client == "dynamic_agent_client"
        || registered.is_some_and(|v| v != client)
        || GENERATION.load(Ordering::SeqCst) != generation
    {
        return Err("ChatGPT 登入已取消或註冊識別碼不符，請從原連線重新登入。".into());
    }
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| DENIED)?;
    let form = Url::parse_with_params(
        "https://auth.openai.com/",
        &[
            ("client_id", client),
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("redirect_uri", &redirect),
            ("code_verifier", &verifier),
            ("resource", "https://api.openai.com/v1"),
        ],
    )
    .map_err(|_| DENIED)?;
    let request = http
        .post("https://auth.openai.com/api/accounts/oauth/token")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(form.query().ok_or(DENIED)?.to_owned());
    let data = exchange(request, generation, "ChatGPT", cfg!(target_os="android")).await?
        .json::<serde_json::Value>()
        .await
        .map_err(|_| "ChatGPT 交換授權碼回應格式無效。")?;
    if !data["scope"]
        .as_str()
        .unwrap_or("")
        .split_whitespace()
        .any(|v| v == "chatgpt.tokens.use.direct")
    {
        return Err(
            "ChatGPT 未授予方案使用權限。請確認所選工作區允許分享方案用量，重新登入並同意授權。"
                .into(),
        );
    }
    let keys = http
        .get("https://auth.openai.com/.well-known/jwks.json")
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| login_error("取得身分驗證公鑰", e))?
        .json::<serde_json::Value>()
        .await
        .map_err(|_| "ChatGPT 取得身分驗證公鑰回應格式無效。")?;
    let sub = verify(
        data["id_token"]
            .as_str()
            .ok_or("ChatGPT 未回傳身分憑證，請重新登入。")?,
        &keys,
        client,
        &nonce,
    )
    .ok_or("ChatGPT 身分憑證驗證失敗，請確認裝置時間正確並重新登入。")?;
    if sub.is_empty()
        || registered.is_some() && old["sub"] != sub
        || GENERATION.load(Ordering::SeqCst) != generation
    {
        return Err("ChatGPT 登入已取消或帳號與原連線不符，若要切換帳號請新增連線。".into());
    }
    let access = data["access_token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("ChatGPT 未回傳存取憑證，請重新登入。")?;
    let mut session = serde_json::json!({"client":client,"sub":sub,"access":access});
    update_session(&mut session, &data, now())?;
    Ok(session.to_string())
}

use serde_json::Value;
const EXPIRED: &str = "無法更新方案授權，請在 AI 服務與帳號重新登入 ChatGPT。";

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn update_session(session: &mut Value, data: &Value, time: u64) -> Result<(), String> {
    if let Some(scope) = data["scope"].as_str() {
        if !scope
            .split_whitespace()
            .any(|v| v == "chatgpt.tokens.use.direct")
        {
            return Err(EXPIRED.into());
        }
    }
    let access = data["access_token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(EXPIRED)?;
    session["access"] = Value::from(access);
    if let Some(token) = data["refresh_token"].as_str().filter(|s| !s.is_empty()) {
        session["refresh"] = Value::from(token);
    }
    session["expires"] = Value::from(time.saturating_add(data["expires_in"].as_u64().unwrap_or(0)));
    Ok(())
}

pub(super) async fn renew(
    app: &tauri::AppHandle,
    account: &str,
    raw: &str,
    force: bool,
) -> Result<String, String> {
    let mut session: Value = serde_json::from_str(raw).map_err(|_| EXPIRED)?;
    let Some(refresh) = session["refresh"].as_str() else {
        return if force {
            Err(EXPIRED.into())
        } else {
            Ok(raw.into())
        };
    };
    if !force && session["expires"].as_u64().unwrap_or_default() > now() + 90 {
        return Ok(raw.into());
    }
    let form = Url::parse_with_params(
        "https://auth.openai.com/",
        &[
            ("client_id", session["client"].as_str().ok_or(EXPIRED)?),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh),
            ("resource", "https://api.openai.com/v1"),
        ],
    )
    .map_err(|_| EXPIRED)?;
    let data = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| EXPIRED)?
        .post("https://auth.openai.com/api/accounts/oauth/token")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(form.query().ok_or(EXPIRED)?.to_owned())
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| EXPIRED)?
        .json::<Value>()
        .await
        .map_err(|_| EXPIRED)?;
    update_session(&mut session, &data, now())?;
    let next = session.to_string();
    if next.len() > 32768 {
        return Err(EXPIRED.into());
    }
    let (handle, slot, value) = (app.clone(), account.to_owned(), next.clone());
    if !tauri::async_runtime::spawn_blocking(move || super::vault::replace(&handle, &slot, &value))
        .await
        .map_err(|_| EXPIRED)?
    {
        return Err(EXPIRED.into());
    }
    Ok(next)
}

#[test]
fn refresh_rotation_and_scope() {
    use serde_json::json;
    let mut v = json!({"client":"a","refresh":"old"});
    update_session(&mut v, &json!({"access_token":"new","expires_in":600}), 10).unwrap();
    assert_eq!(v["expires"], 610);
    assert_eq!(v["refresh"], "old");
    update_session(
        &mut v,
        &json!({"access_token":"two","refresh_token":"next"}),
        20,
    )
    .unwrap();
    assert_eq!(v["refresh"], "next");
    assert!(update_session(&mut v, &json!({"access_token":"bad","scope":"openid"}), 30).is_err());
    assert_eq!(v["access"], "two");
}

fn revoke_body(session: &Value) -> Option<String> {
    let client = session["client"]
        .as_str()
        .filter(|v| !v.is_empty() && *v != "dynamic_agent_client")?;
    let token = session["refresh"].as_str().filter(|v| !v.is_empty())?;
    let mut form = Url::parse("https://auth.openai.com/").ok()?;
    form.query_pairs_mut()
        .append_pair("client_id", client)
        .append_pair("token", token)
        .append_pair("token_type_hint", "refresh_token");
    Some(form.query()?.to_owned())
}

pub(super) async fn revoke(raw: &str) -> bool {
    let Some(body) = serde_json::from_str(raw)
        .ok()
        .as_ref()
        .and_then(revoke_body)
    else {
        return false;
    };
    let Ok(http) = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
    else {
        return false;
    };
    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        if let Ok(response) = http
            .post("https://auth.openai.com/api/accounts/oauth/revoke")
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(body.clone())
            .send()
            .await
        {
            if !response.status().is_server_error() {
                return response.status().as_u16() == 200;
            }
        }
    }
    false
}

#[test]
fn revoke_only_selected_refresh_token() {
    use serde_json::json;
    assert!(revoke_body(&json!({"client":"a","access":"x"})).is_none());
    assert_eq!(
        revoke_body(&json!({"client":"a","refresh":"b+c","access":"unused"})).unwrap(),
        "client_id=a&token=b%2Bc&token_type_hint=refresh_token"
    );
}
