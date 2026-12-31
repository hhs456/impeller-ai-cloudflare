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
static GENERATION: AtomicU64 = AtomicU64::new(0);
pub(super) fn generation() -> u64 {
    GENERATION.load(Ordering::SeqCst)
}
pub(super) fn cancel() {
    GENERATION.fetch_add(1, Ordering::SeqCst);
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
        let _=stream.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Type: text/plain\r\n\r\nReturn to Impeller AI to check your connection.");
        if let Some(code) = code {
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
    let data=reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(20)).build().map_err(|_|FAIL)?
 .post("https://openrouter.ai/api/v1/auth/keys").json(&serde_json::json!({"code":code,"code_verifier":verifier,"code_challenge_method":"S256"})).send().await.and_then(|r|r.error_for_status()).map_err(|_|FAIL)?.json::<serde_json::Value>().await.map_err(|_|FAIL)?;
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
        || claims["aud"] != client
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
            .append_pair("agent_name_hint", "Impeller AI");
    }
    crate::open_web_url(window, url.to_string()).await?;
    let (code, issued) =
        tauri::async_runtime::spawn_blocking(move || receive(listener, state, generation))
            .await
            .map_err(|_| DENIED)??;
    let client = issued.as_deref().or(registered).ok_or(DENIED)?;
    if client.is_empty()
        || client == "dynamic_agent_client"
        || registered.is_some_and(|v| v != client)
        || GENERATION.load(Ordering::SeqCst) != generation
    {
        return Err(DENIED.into());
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
    let data = http
        .post("https://auth.openai.com/api/accounts/oauth/token")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(form.query().ok_or(DENIED)?.to_owned())
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| DENIED)?
        .json::<serde_json::Value>()
        .await
        .map_err(|_| DENIED)?;
    if !data["scope"]
        .as_str()
        .unwrap_or("")
        .split_whitespace()
        .any(|v| v == "chatgpt.tokens.use.direct")
    {
        return Err(DENIED.into());
    }
    let keys = http
        .get("https://auth.openai.com/.well-known/jwks.json")
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| DENIED)?
        .json::<serde_json::Value>()
        .await
        .map_err(|_| DENIED)?;
    let sub = verify(
        data["id_token"].as_str().ok_or(DENIED)?,
        &keys,
        client,
        &nonce,
    )
    .ok_or(DENIED)?;
    if sub.is_empty()
        || registered.is_some() && old["sub"] != sub
        || GENERATION.load(Ordering::SeqCst) != generation
    {
        return Err(DENIED.into());
    }
    let access = data["access_token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(DENIED)?;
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
) -> Result<String, String> {
    let mut session: Value = serde_json::from_str(raw).map_err(|_| EXPIRED)?;
    let Some(refresh) = session["refresh"].as_str() else {
        return Ok(raw.into());
    };
    if session["expires"].as_u64().unwrap_or_default() > now() + 90 {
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
