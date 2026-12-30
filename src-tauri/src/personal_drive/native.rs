use super::*;
use crate::local_db::SyncSettings;
use rusqlite::{Connection, OptionalExtension};
use tauri::Manager;
use wire::Http;
pub(crate) type Site = Drive<Session<Http>>;
type Native<T> = std::result::Result<T, &'static str>;

fn registration(service: &str) -> Native<(Backend, &'static str)> {
    let (b, id) = match service {
        "google" if cfg!(target_os = "android") => (Backend::Google, Some("android-platform")),
        "google"
            if cfg!(windows)
                && option_env!("IMPELLER_GOOGLE_DESKTOP_SECRET").is_some_and(|v| !v.is_empty()) =>
        {
            (Backend::Google, option_env!("IMPELLER_GOOGLE_DESKTOP_ID"))
        }
        "onedrive"
            if cfg!(windows)
                || (cfg!(target_os = "android")
                    && option_env!("IMPELLER_MS_ANDROID_REDIRECT").is_some()) =>
        {
            (Backend::OneDrive, option_env!("IMPELLER_MS_CLIENT_ID"))
        }
        _ => return Err("driveConfig"),
    };
    Ok((b, id.filter(|v| !v.trim().is_empty()).ok_or("driveConfig")?))
}
pub(crate) fn options() -> Vec<&'static str> {
    ["google"]
        .into_iter()
        .filter(|s| registration(s).is_ok())
        .collect()
}
pub(crate) fn personal(origin: &str) -> bool {
    origin.split_once(':').is_some_and(|(s, k)| {
        matches!(s, "google" | "onedrive")
            && k.len() == 64
            && k.bytes().all(|b| b.is_ascii_hexdigit())
    })
}
fn database(app: &tauri::AppHandle) -> Native<Connection> {
    let db = Connection::open(
        app.path()
            .app_data_dir()
            .map_err(|_| "storage")?
            .join("drive-sites.sqlite"),
    )
    .map_err(|_| "storage")?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS drive_accounts(endpoint TEXT PRIMARY KEY,account TEXT NOT NULL,marker TEXT)").map_err(|_|"storage")?;
    Ok(db)
}
fn account_for(db: &Connection, origin: &str) -> Native<String> {
    db.query_row(
        "SELECT account FROM drive_accounts WHERE endpoint=?",
        [origin],
        |r| r.get(0),
    )
    .map_err(|_| "credential")
}
pub(crate) fn forget(app: tauri::AppHandle, c: &SyncSettings) -> Native<()> {
    // Google Play services owns Android grants. Removal is local only.
    if cfg!(target_os = "android") && c.origin.starts_with("google:") {
        return Ok(());
    }
    let account = account_for(&database(&app)?, &c.origin)?;
    let (b, id) = registration(c.origin.split(':').next().unwrap())?;
    app.forget(&key(b, id, &account, &c.dataset).map_err(|_| "keyCleanup")?)
        .map_err(|_| "keyCleanup")
}
pub(crate) fn resume_site(app: &tauri::AppHandle, c: &SyncSettings) -> Native<Option<Site>> {
    if !personal(&c.origin) {
        return Ok(None);
    }
    let db = database(app)?;
    let account = account_for(&db, &c.origin)?;
    let service = c.origin.split(':').next().unwrap();
    let (b, id) = registration(service)?;
    let t = if cfg!(target_os = "android") && b == Backend::Google {
        platform_session(&app, Some(&account))?
    } else {
        Grant::resume(
            b,
            id,
            &account,
            &c.dataset,
            Http::new().map_err(|_| "transport")?,
            app,
        )
        .map_err(|_| "credential")?
    };
    if format!(
        "{service}:{}",
        site_id(b, &t, &c.dataset).map_err(|_| "drive")?
    ) != c.origin
    {
        return Err("scope");
    }
    t.open_site(
        &c.dataset,
        false,
        None,
        Continuity::open(db).map_err(|_| "storage")?,
    )
    .map(Some)
    .map_err(|_| "drive")
}

fn pairing(
    db: &Connection,
    endpoint: &str,
    account: &str,
    supplied: Option<&str>,
    reserve: impl FnOnce() -> Result<String>,
) -> Native<String> {
    let old: Option<String> = db
        .query_row(
            "SELECT marker FROM drive_accounts WHERE endpoint=?",
            [endpoint],
            |r| r.get(0),
        )
        .optional()
        .map_err(|_| "storage")?;
    let marker = match (old, supplied) {
        (Some(old), Some(s)) if old != s => return Err("pair"),
        (Some(old), _) => old,
        (None, Some(s)) => s.into(),
        (None, None) => reserve().map_err(|_| "drive")?,
    };
    if !valid_id(&marker) {
        return Err("pair");
    }
    db.execute(
        "INSERT OR IGNORE INTO drive_accounts VALUES(?,?,?)",
        rusqlite::params![endpoint, account, marker],
    )
    .map_err(|_| "storage")?;
    if !db.query_row("SELECT EXISTS(SELECT 1 FROM drive_accounts WHERE endpoint=? AND account=? AND marker=?)",rusqlite::params![endpoint,account,marker],|r|r.get::<_,bool>(0)).map_err(|_|"storage")?{return Err("pair")}
    Ok(marker)
}
pub(crate) async fn login(
    window: tauri::WebviewWindow,
    service: String,
    ds: String,
    create: bool,
    code: String,
    prior: Option<String>,
) -> Native<(String, String)> {
    let (b, id) = registration(&service)?;
    let app = window.app_handle().clone();
    let browser_login = if cfg!(target_os = "android") && b == Backend::Google {
        None
    } else {
        Some(browser(window, b, id).await?)
    };
    tauri::async_runtime::spawn_blocking(move || {
        let db = database(&app)?;
        let expected = prior.as_deref().map(|s| account_for(&db, s)).transpose()?;
        let pending = PendingVault(&app, Mutex::new(None));
        let t = if let Some((request, callback)) = browser_login {
            request
                .finish(
                    callback,
                    Http::new().map_err(|_| "transport")?,
                    &pending,
                    &ds,
                    expected.as_deref(),
                )
                .map_err(|_| "credential")?
        } else {
            platform_session(&app, expected.as_deref())?
        };
        let endpoint = format!("{service}:{}", site_id(b, &t, &ds).map_err(|_| "drive")?);
        if prior.as_ref().is_some_and(|s| s != &endpoint) {
            return Err("scope");
        }
        let mut marker = None;
        if b == Backend::Google {
            let label = format!("root-{}", site_id(b, &t, &ds).map_err(|_| "drive")?);
            let found = api::discover(&t, &label).map_err(|_| "drive")?;
            if !code.is_empty() && found.as_ref().is_some_and(|v| v != &code) {
                return Err("pair");
            }
            if found.is_none() && (!create || !code.is_empty()) {
                return Err("pair");
            }
            marker = Some(pairing(
                &db,
                &endpoint,
                t.account(),
                found.as_deref(),
                || b.reserve(&t),
            )?);
        } else {
            db.execute(
                "INSERT OR IGNORE INTO drive_accounts VALUES(?,?,NULL)",
                rusqlite::params![endpoint, t.account()],
            )
            .map_err(|_| "storage")?;
        }
        let d = t
            .open_site(
                &ds,
                create,
                marker.as_deref(),
                Continuity::open(db).map_err(|_| "storage")?,
            )
            .map_err(|_| "drive")?;
        d.head(&ds).map_err(|_| "drive")?;
        if let Some((key, value)) = pending.1.into_inner().map_err(|_| "credential")? {
            app.save(&key, &value).map_err(|_| "credential")?;
        }
        Ok((endpoint, marker.unwrap_or_default()))
    })
    .await
    .map_err(|_| "storage")?
}
#[cfg(windows)]
async fn browser(window: tauri::WebviewWindow, b: Backend, id: &str) -> Native<(Login, Url)> {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "callback")?;
    listener.set_nonblocking(true).map_err(|_| "callback")?;
    let redirect = Url::parse(&format!(
        "http://{}/",
        listener.local_addr().map_err(|_| "callback")?
    ))
    .map_err(|_| "callback")?;
    let (login, url) = Login::start(b, id, redirect.clone(), false).map_err(|_| "driveConfig")?;
    crate::open_web_url(window, url.into())
        .await
        .map_err(|_| "callback")?;
    tauri::async_runtime::spawn_blocking(move || {
        let deadline=login.started+Duration::from_secs(300);
        while Instant::now()<deadline {
            let (mut socket,_) = match listener.accept() {
                Ok(pair)=>pair,
                Err(e) if e.kind()==std::io::ErrorKind::WouldBlock=>{
                    std::thread::sleep(Duration::from_millis(80));
                    continue;
                }
                Err(_)=>return Err("callback"),
            };
            socket.set_read_timeout(Some(Duration::from_secs(2))).map_err(|_|"callback")?;
            let mut buf=Vec::new();
            for byte in (&mut socket).take(8192).bytes(){
                let Ok(byte)=byte else {break};
                buf.push(byte);
                if byte==b'\n' || Instant::now()>=deadline {break}
            }
            let Some(cb)=loopback_callback(&login,&buf) else {continue};
            let _=socket.write_all(b"HTTP/1.1 200 OK\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nReturn to Impeller AI.");
            return Ok((login,cb))
        }
        Err("callback")
    }).await.map_err(|_|"callback")?
}

#[cfg(any(windows, test))]
fn loopback_callback(login: &Login, buf: &[u8]) -> Option<Url> {
    let line = std::str::from_utf8(buf).ok()?.strip_suffix("\r\n")?;
    let (query, version) = line.strip_prefix("GET /?")?.split_once(' ')?;
    if !matches!(version, "HTTP/1.0" | "HTTP/1.1") || query.contains('#') {
        return None;
    }
    let mut cb = login.redirect.clone();
    cb.set_query(Some(query));
    let valid = cb
        .query_pairs()
        .any(|(k, v)| k == "state" && v == login.state);
    valid.then_some(cb)
}
#[test]
fn sync_drive_loopback_callback() {
    let (login, _) = Login::start(
        Backend::Google,
        "test",
        Url::parse("http://127.0.0.1:4444/").unwrap(),
        false,
    )
    .unwrap();
    for path in ["/favicon.ico", "//other/?state=test", "/?state=bad"] {
        assert!(loopback_callback(&login, format!("GET {path} HTTP/1.1\r\n").as_bytes()).is_none());
    }
    let cb = loopback_callback(
        &login,
        format!("GET /?code=a%26b&state={} HTTP/1.1\r\n", login.state).as_bytes(),
    )
    .unwrap();
    login.exchange(cb).unwrap();
}
#[cfg(not(any(windows, target_os = "android")))]
async fn browser(_: tauri::WebviewWindow, _: Backend, _: &str) -> Native<(Login, Url)> {
    Err("driveConfig")
}

#[cfg(target_os = "android")]
async fn browser(window: tauri::WebviewWindow, b: Backend, id: &str) -> Native<(Login, Url)> {
    use crate::backup_export::android::Picker;
    let redirect = Url::parse(option_env!("IMPELLER_MS_ANDROID_REDIRECT").ok_or("driveConfig")?)
        .map_err(|_| "driveConfig")?;
    let (login, url) = Login::start(b, id, redirect, true).map_err(|_| "driveConfig")?;
    let result: String = window
        .state::<Picker>()
        .0
        .run_mobile_plugin_with_webview_async(
            window.as_ref(),
            "driveLogin",
            serde_json::json!({"url":url.as_str()}),
        )
        .await
        .map_err(|_| "callback")?;
    Ok((login, Url::parse(&result).map_err(|_| "callback")?))
}

#[test]
fn sync_drive_pairing_restart_and_isolation() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE drive_accounts(endpoint TEXT PRIMARY KEY,account TEXT NOT NULL,marker TEXT)",
    )
    .unwrap();
    assert_eq!(
        pairing(&db, "google:a", "u", None, || Ok("reserved".into())).unwrap(),
        "reserved"
    );
    assert_eq!(
        pairing(&db, "google:a", "u", None, || panic!()).unwrap(),
        "reserved"
    );
    assert!(pairing(&db, "google:a", "u", Some("different"), || panic!()).is_err());
    assert!(pairing(&db, "google:a", "v", None, || panic!()).is_err());
    assert!(personal(&format!("onedrive:{}", "a".repeat(64))));
    assert!(!personal("google://wrong"));
}

// Never persist a grant for a failed account, pairing, or integrity check.
struct PendingVault<'a>(&'a tauri::AppHandle, Mutex<Option<(String, String)>>);
impl Vault for PendingVault<'_> {
    fn load(&self, k: &str) -> Result<Option<String>> {
        self.0.load(k)
    }
    fn save(&self, k: &str, v: &str) -> Result<()> {
        *self.1.lock().map_err(|_| Error::Unknown)? = Some((k.into(), v.into()));
        Ok(())
    }
    fn forget(&self, _: &str) -> Result<()> {
        Err(Error::Invalid)
    }
}
impl Site {
    pub(crate) fn remaining(&self) -> Native<u64> {
        // Graph drive quota may require broader access than Files.ReadWrite.AppFolder.
        // Do not request extra permissions. The provider still enforces every upload.
        if self.backend == Backend::OneDrive {
            return Ok(u64::MAX);
        }
        let mut req = reqwest::Request::new(
            reqwest::Method::GET,
            Url::parse(
                "https://www.googleapis.com/drive/v3/about?fields=storageQuota(limit,usage)",
            )
            .map_err(|_| "configuration")?,
        );
        authorize(&mut req, &self.transport.access).map_err(|_| "credential")?;
        let response = json_response(&self.transport.wire, req).map_err(|_| "drive")?;
        let quota = &response["storageQuota"];
        if !quota.is_object() {
            return Err("metrics");
        }
        if quota["limit"].is_null() {
            return Ok(u64::MAX);
        }
        let number = |key: &str| {
            quota[key]
                .as_str()
                .and_then(|s| s.parse::<u64>().ok())
                .ok_or("metrics")
        };
        Ok(number("limit")?.saturating_sub(number("usage")?))
    }
}

// Called only from the blocking worker after native confirmation. No token
// crosses the frontend command boundary or gets stored by the application.
#[cfg(target_os = "android")]
fn platform_session(app: &tauri::AppHandle, expected: Option<&str>) -> Native<Session<Http>> {
    use crate::backup_export::android::Picker;
    let window = app.get_webview_window("main").ok_or("googleAuth")?;
    let response: String = tauri::async_runtime::block_on(async {
        app.state::<Picker>()
            .0
            .run_mobile_plugin_with_webview_async(
                window.as_ref(),
                "googleDriveAccess",
                serde_json::json!({}),
            )
            .await
    })
    .map_err(|_| "googleAuth")?;
    google_session(Http::new().map_err(|_| "transport")?, &response, expected)
}
#[cfg(not(target_os = "android"))]
fn platform_session(_: &tauri::AppHandle, _: Option<&str>) -> Native<Session<Http>> {
    Err("driveConfig")
}

#[cfg(any(target_os = "android", test))]
pub(super) fn google_session<W: Wire>(
    wire: W,
    response: &str,
    expected: Option<&str>,
) -> Native<Session<W>> {
    if response == "cancelled" {
        return Err("cancelled");
    }
    let access = response
        .strip_prefix("access:")
        .filter(|v| !v.is_empty())
        .ok_or("googleAuth")?;
    let identity = identify(
        &wire,
        Backend::Google,
        &serde_json::json!({"access_token":access}),
    )
    .map_err(|_| "googleAuth")?;
    if expected.is_some_and(|prior| prior != identity) {
        return Err("googleAccount");
    }
    Ok(Session {
        backend: Backend::Google,
        identity,
        access: access.into(),
        wire,
    })
}
