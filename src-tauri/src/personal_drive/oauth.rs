//! Native public-client protocol. Only trusted native configuration supplies
//! the client ID and callback. Google Android uses platform authorization.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Url;
use std::time::{Duration, Instant};

#[path = "native.rs"]
mod native;
pub(crate) use native::{Site, forget, login, options, personal, resume_site};
struct Login {
    backend: Backend,
    client: String,
    redirect: Url,
    state: String,
    verifier: String,
    started: Instant,
}
fn nonce() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}
impl Login {
    fn start(backend: Backend, client: &str, redirect: Url, android: bool) -> Result<(Self, Url)> {
        if client.is_empty()
            || redirect.query().is_some()
            || redirect.fragment().is_some()
            || !redirect.username().is_empty()
            || redirect.password().is_some()
            || if android {
                backend != Backend::OneDrive
                    || redirect.scheme() != "msauth"
                    || redirect.host_str() != Some("com.impellerai.localfirst")
                    || redirect.path().len() < 2
            } else {
                redirect.scheme() != "http"
                    || redirect.host_str() != Some("127.0.0.1")
                    || redirect.port().is_none()
            }
        {
            return Err(Error::Invalid);
        }
        let login = Self {
            backend,
            client: client.into(),
            redirect,
            state: nonce(),
            verifier: nonce(),
            started: Instant::now(),
        };
        let (endpoint, scope) = match backend {
            Backend::Google => (
                "https://accounts.google.com/o/oauth2/v2/auth",
                "https://www.googleapis.com/auth/drive.appdata",
            ),
            Backend::OneDrive => (
                "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize",
                "offline_access Files.ReadWrite.AppFolder",
            ),
        };
        let mut url = Url::parse(endpoint).map_err(|_| Error::Invalid)?;
        url.query_pairs_mut().extend_pairs([
            ("client_id", client),
            ("redirect_uri", login.redirect.as_str()),
            ("response_type", "code"),
            ("scope", scope),
            ("state", &login.state),
            ("code_challenge_method", "S256"),
            (
                "code_challenge",
                &URL_SAFE_NO_PAD.encode(Sha256::digest(&login.verifier)),
            ),
        ]);
        if backend == Backend::Google {
            url.query_pairs_mut()
                .append_pair("access_type", "offline")
                .append_pair("prompt", "consent");
        }
        Ok((login, url))
    }
    // Consuming self makes both failed and successful callbacks single-use.
    fn exchange(self, mut callback: Url) -> Result<reqwest::Request> {
        let mut params = BTreeMap::new();
        for (k, v) in callback.query_pairs() {
            if params.insert(k.into_owned(), v.into_owned()).is_some() {
                return Err(Error::Authorization);
            }
        }
        callback.set_query(None);
        if callback != self.redirect
            || self.started.elapsed() >= Duration::from_secs(300)
            || params.get("state") != Some(&self.state)
            || params.contains_key("error")
        {
            return Err(Error::Authorization);
        }
        let code = params
            .get("code")
            .filter(|s| !s.is_empty())
            .ok_or(Error::Authorization)?;
        token_request(
            self.backend,
            &self.client,
            &[
                ("grant_type", "authorization_code"),
                ("code", code),
                ("redirect_uri", self.redirect.as_str()),
                ("code_verifier", &self.verifier),
            ],
        )
    }
}
fn token_request(
    backend: Backend,
    client: &str,
    fields: &[(&str, &str)],
) -> Result<reqwest::Request> {
    let endpoint = match backend {
        Backend::Google => "https://oauth2.googleapis.com/token",
        Backend::OneDrive => "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
    };
    let mut url = Url::parse(endpoint).map_err(|_| Error::Invalid)?;
    url.query_pairs_mut()
        .append_pair("client_id", client)
        .extend_pairs(fields.iter().copied());
    if backend == Backend::Google
        && cfg!(windows)
        && let Some(value) = option_env!("IMPELLER_GOOGLE_DESKTOP_SECRET")
    {
        url.query_pairs_mut().append_pair("client_secret", value);
    }
    let body = url.query().ok_or(Error::Invalid)?.to_owned();
    url.set_query(None);
    let mut req = reqwest::Request::new(reqwest::Method::POST, url);
    req.headers_mut().insert(
        reqwest::header::CONTENT_TYPE,
        reqwest::header::HeaderValue::from_static("application/x-www-form-urlencoded"),
    );
    *req.body_mut() = Some(body.into());
    Ok(req)
}
struct Grant {
    backend: Backend,
    client: String,
    account: String,
    refresh: String,
    access: String,
}
impl Grant {
    fn refresh_request(&self) -> Result<reqwest::Request> {
        token_request(
            self.backend,
            &self.client,
            &[
                ("grant_type", "refresh_token"),
                ("refresh_token", &self.refresh),
            ],
        )
    }
    // Caller resolves account from the new bearer before replacing credentials.
    fn rotate(&mut self, account: &str, response: &Value) -> Result<()> {
        if account.is_empty()
            || account != self.account
            || response.get("error").is_some()
            || !response["token_type"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("bearer"))
        {
            return Err(Error::Authorization);
        }
        let access = response["access_token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or(Error::Authorization)?;
        if let Some(token) = response.get("refresh_token") {
            self.refresh = token
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or(Error::Authorization)?
                .into();
        }
        self.access = access.into();
        Ok(())
    }
}
#[test]
fn sync_drive_oauth() {
    for (backend, android) in [
        (Backend::Google, false),
        (Backend::OneDrive, false),
        (Backend::OneDrive, true),
    ] {
        let redirect = Url::parse(if android {
            "msauth://com.impellerai.localfirst/test"
        } else {
            "http://127.0.0.1:45678/"
        })
        .unwrap();
        let start = || Login::start(backend, "app", redirect.clone(), android).unwrap();
        let (login, url) = start();
        assert!(!url.as_str().contains(&login.verifier));
        let mut cb = redirect.clone();
        cb.query_pairs_mut()
            .append_pair("state", &login.state)
            .append_pair("code", "a&b");
        let req = login.exchange(cb.clone()).unwrap();
        assert!(req.url().query().is_none());
        assert!(
            std::str::from_utf8(req.body().unwrap().as_bytes().unwrap())
                .unwrap()
                .contains("code=a%26b")
        );
        assert!(start().0.exchange(cb).is_err());
        for suffix in ["&error=denied", "&code=duplicate", "#fragment"] {
            let login = start().0;
            let cb = Url::parse(&format!(
                "{redirect}?state={}&code=test{suffix}",
                login.state
            ))
            .unwrap();
            assert!(login.exchange(cb).is_err());
        }
        let mut grant = Grant {
            backend,
            client: "app".into(),
            account: "a".into(),
            refresh: "old".into(),
            access: "expired".into(),
        };
        assert!(grant.refresh_request().unwrap().url().query().is_none());
        let mut response = serde_json::json!({"token_type":"Bearer","access_token":"new","refresh_token":"rotated"});
        assert!(grant.rotate("b", &response).is_err());
        assert_eq!(grant.refresh, "old");
        grant.rotate("a", &response).unwrap();
        response.as_object_mut().unwrap().remove("refresh_token");
        grant.rotate("a", &response).unwrap();
        assert_eq!(grant.refresh, "rotated");
    }
}

use super::{
    credentials::{Vault, key},
    wire::{Session, Wire, authorize},
};
fn json_response(wire: &impl Wire, request: reqwest::Request) -> Result<Value> {
    let r = wire.execute(request, 65536)?;
    match r.status {
        200 => serde_json::from_slice(&r.body).map_err(|_| Error::Invalid),
        400 | 401 | 403 => Err(Error::Authorization),
        429 | 500..=599 => Err(Error::Retry),
        _ => Err(Error::Unknown),
    }
}

fn identify(wire: &impl Wire, backend: Backend, token: &Value) -> Result<String> {
    let endpoint = match backend {
        Backend::Google => "https://www.googleapis.com/drive/v3/about?fields=user(permissionId)",
        Backend::OneDrive => {
            "https://graph.microsoft.com/v1.0/me/drive/special/approot?$select=id,parentReference"
        }
    };
    let mut req = reqwest::Request::new(
        reqwest::Method::GET,
        Url::parse(endpoint).map_err(|_| Error::Invalid)?,
    );
    authorize(
        &mut req,
        token["access_token"].as_str().ok_or(Error::Authorization)?,
    )?;
    let v = json_response(wire, req)?;
    let id = |value: &Value| {
        value
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 512 && !s.chars().any(char::is_control))
            .map(str::to_owned)
            .ok_or(Error::Authorization)
    };
    match backend {
        Backend::Google => id(&v["user"]["permissionId"]),
        Backend::OneDrive => {
            Ok(
                serde_json::json!([id(&v["parentReference"]["driveId"])?, id(&v["id"])?])
                    .to_string(),
            )
        }
    }
}
impl Login {
    fn finish<W: Wire>(
        self,
        callback: Url,
        wire: W,
        vault: &impl Vault,
        ds: &str,
        expected: Option<&str>,
    ) -> Result<Session<W>> {
        let backend = self.backend;
        let client = self.client.clone();
        let response = json_response(&wire, self.exchange(callback)?)?;
        let account = identify(&wire, backend, &response)?;
        if expected.is_some_and(|id| id != account) {
            return Err(Error::Authorization);
        }
        let name = key(backend, &client, &account, ds)?;
        let grant = Grant {
            backend,
            client,
            account: account.clone(),
            refresh: vault.load(&name)?.unwrap_or_default(),
            access: String::new(),
        };
        grant.bind(wire, vault, ds, &account, &response)
    }
}
impl Grant {
    fn bind<W: Wire>(
        mut self,
        wire: W,
        vault: &impl Vault,
        ds: &str,
        account: &str,
        response: &Value,
    ) -> Result<Session<W>> {
        self.rotate(account, response)?;
        if self.refresh.is_empty() {
            return Err(Error::Authorization);
        }
        let name = key(self.backend, &self.client, &self.account, ds)?;
        vault.save(&name, &self.refresh)?;
        Ok(Session {
            backend: self.backend,
            identity: self.account,
            access: self.access,
            wire,
        })
    }
    fn resume<W: Wire>(
        backend: Backend,
        client: &str,
        account: &str,
        ds: &str,
        wire: W,
        vault: &impl Vault,
    ) -> Result<Session<W>> {
        let name = key(backend, client, account, ds)?;
        let refresh = vault
            .load(&name)?
            .filter(|s| !s.is_empty())
            .ok_or(Error::Authorization)?;
        let grant = Grant {
            backend,
            client: client.into(),
            account: account.into(),
            refresh,
            access: String::new(),
        };
        let response = json_response(&wire, grant.refresh_request()?)?;
        let current = identify(&wire, backend, &response)?;
        grant.bind(wire, vault, ds, &current, &response)
    }
}
#[cfg(test)]
mod isolated {
    use super::*;
    use serde_json::json;
    #[derive(Default)]
    struct Memory(Mutex<Files>);
    impl Vault for Memory {
        fn save(&self, k: &str, v: &str) -> Result<()> {
            self.0.lock().unwrap().insert(k.into(), v.into());
            Ok(())
        }
        fn load(&self, k: &str) -> Result<Option<String>> {
            Ok(self.0.lock().unwrap().get(k).cloned())
        }
        fn forget(&self, k: &str) -> Result<()> {
            self.0.lock().unwrap().remove(k);
            Ok(())
        }
    }
    struct Fake(&'static str);
    impl Wire for Fake {
        fn execute(&self, r: reqwest::Request, _: usize) -> Result<api::Response> {
            let auth = r.headers().get(reqwest::header::AUTHORIZATION);
            let value = match r.url().host_str().unwrap() {
                "login.microsoftonline.com" | "oauth2.googleapis.com" => {
                    assert!(auth.is_none());
                    assert!(r.url().query().is_none());
                    json!({"access_token":"bearer","refresh_token":"secret","token_type":"Bearer"})
                }
                "www.googleapis.com" | "graph.microsoft.com" => {
                    assert_eq!(auth.unwrap(), "Bearer bearer");
                    assert!(auth.unwrap().is_sensitive());
                    json!({"user":{"permissionId":self.0},"parentReference":{"driveId":self.0},"id":"root"})
                }
                "test.files.1drv.com" => {
                    assert!(auth.is_none());
                    json!({})
                }
                _ => panic!("unexpected destination"),
            };
            Ok(api::Response {
                body: value.to_string().into_bytes(),
                status: 200,
                location: None,
            })
        }
    }
    #[test]
    fn sync_drive_google_android_grants() {
        let open = |response, expected| native::google_session(Fake("user"), response, expected);
        assert_eq!(open("access:bearer", None).unwrap().identity, "user");
        assert!(open("access:bearer", Some("user")).is_ok());
        assert_eq!(
            open("access:bearer", Some("other")).err(),
            Some("googleAccount")
        );
        assert_eq!(open("cancelled", None).err(), Some("cancelled"));
        for invalid in ["failed", "access:", "access:bad token"] {
            assert_eq!(open(invalid, None).err(), Some("googleAuth"));
        }
    }
    #[test]
    fn sync_drive_native_sessions() {
        let vault = Memory::default();
        for backend in [Backend::OneDrive, Backend::Google] {
            let mut cb = Url::parse("http://127.0.0.1:45678/").unwrap();
            let (login, _) = Login::start(backend, "client", cb.clone(), false).unwrap();
            cb.query_pairs_mut()
                .append_pair("state", &login.state)
                .append_pair("code", "test");
            let s = login.finish(cb, Fake("user"), &vault, "ds", None).unwrap();
            let account = s.account();
            let name = key(backend, "client", account, "ds").unwrap();
            assert_eq!(vault.load(&name).unwrap().as_deref(), Some("secret"));
            let resume =
                |user, ds| Grant::resume(backend, "client", account, ds, Fake(user), &vault);
            assert!(resume("other", "ds").is_err());
            assert!(resume("user", "wrong").is_err());
            assert!(resume("user", "ds").is_ok());
            let send = |url, bearer| {
                s.send(api::Request {
                    method: reqwest::Method::GET,
                    url: Url::parse(url).unwrap(),
                    bearer,
                    content_type: None,
                    range: None,
                    body: &[],
                })
            };
            assert!(send("https://test.files.1drv.com/", true).is_err());
            assert!(send("https://test.files.1drv.com.invalid/", false).is_err());
            assert_eq!(
                send("https://test.files.1drv.com/", false).is_ok(),
                backend == Backend::OneDrive
            );
            vault.forget(&name).unwrap();
            assert!(resume("user", "ds").is_err());
        }
    }
}

// One explicit manual operation. No polling, background refresh or automatic
// retry of a write whose outcome may be unknown.
impl<W: Wire> Session<W> {
    pub(super) fn open_site(
        self,
        ds: &str,
        create: bool,
        paired: Option<&str>,
        pin: Continuity,
    ) -> Result<Drive<Self>> {
        Drive::open_root(self.backend, self, ds, create, paired, pin)
    }
}
