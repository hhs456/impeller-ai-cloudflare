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
#[cfg(windows)]
#[path = "project.rs"]
mod project;

fn database(app: &tauri::AppHandle, origin: &str) -> Native<Connection> {
    let dir = app.path().app_data_dir().map_err(|_| "storage")?;
    #[cfg(windows)]
    if origin.starts_with("google:") {
        if let Some(project) = option_env!("IMPELLER_DRIVE_PROJECT").filter(|p| !p.is_empty()) {
            return project::existing(&dir, project, origin);
        }
    }
    let _ = origin;
    open_database(&dir.join("drive-sites.sqlite"))
}

fn open_database(path: &std::path::Path) -> Native<Connection> {
    let db = Connection::open(path).map_err(|_| "storage")?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS drive_accounts(endpoint TEXT PRIMARY KEY,account TEXT NOT NULL,marker TEXT)").map_err(|_|"storage")?;
    Ok(db)
}
fn local_endpoint(service: &str, site: &str, db: &Connection) -> Native<String> {
    if service == "google" && db.table_exists(None, "google_project").map_err(|_| "storage")? {
        let scope: String = db.query_row("SELECT scope FROM google_project", [], |r| r.get(0)).map_err(|_| "storage")?;
        return Ok(format!("google:{:x}", Sha256::digest(format!("{scope}:{site}"))));
    }
    Ok(format!("{service}:{site}"))
}
fn account_for(db: &Connection, origin: &str) -> Native<String> {
    db.query_row(
        "SELECT account FROM drive_accounts WHERE endpoint=?",
        [origin],
        |r| r.get(0),
    )
    .map_err(|_| "driveAccountRecord")
}
pub(crate) fn credential_slot(app: &tauri::AppHandle, c: &SyncSettings) -> Native<Option<String>> {
    if !personal(&c.origin) {
        return Err("scope");
    }
    if cfg!(target_os = "android") && c.origin.starts_with("google:") {
        return Ok(None);
    }
    let account = account_for(&database(app, &c.origin)?, &c.origin)?;
    let (b, id) = registration(c.origin.split(':').next().ok_or("scope")?)?;
    key(b, id, &account, &c.dataset).map(Some).map_err(|_| "keyCleanup")
}

pub(crate) fn forget(app: tauri::AppHandle, c: &SyncSettings) -> Native<()> {
    if let Some(slot) = credential_slot(&app, c)? {
        app.forget(&slot).map_err(|_| "keyCleanup")?;
    }
    Ok(())
}
pub(crate) fn resume_site(
    app: &tauri::AppHandle,
    c: &SyncSettings,
    progress: std::sync::Arc<crate::manual_sync::progress::Progress>,
) -> Native<Option<Site>> {
    if !personal(&c.origin) {
        return Ok(None);
    }
    let db = database(app, &c.origin)?;
    let account = account_for(&db, &c.origin)?;
    let service = c.origin.split(':').next().unwrap();
    let (b, id) = registration(service)?;
    progress
        .phase("核對個人雲端帳號", None, true)
        .map_err(|_| "cancelled")?;
    let mut t = if cfg!(target_os = "android") && b == Backend::Google {
        platform_session(&app, Some(&account))?
    } else {
        Grant::resume(
            b,
            id,
            &account,
            &c.dataset,
            Http::new().map_err(|_| "transport")?,
            app,
        )?
    };
    let site = site_id(b, &t, &c.dataset).map_err(|_| "drive")?;
    if local_endpoint(service, &site, &db)? != c.origin {
        return Err("scope");
    }
    progress
        .phase("核對雲端資料集", None, true)
        .map_err(|_| "cancelled")?;
    t.wire.1 = Some(progress);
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
        (None, None) => reserve().map_err(|_| "driveReserve")?,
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
fn check_missing_root(db: &Connection, site: &str, create: bool, code: &str) -> Native<()> {
    // No pin table is normal before the very first pairing.
    if db.table_exists(None, "drive_pin").map_err(|_| "storage")?
        && db.query_row("SELECT EXISTS(SELECT 1 FROM drive_pin WHERE site=?)", [site], |r| r.get::<_, bool>(0))
            .map_err(|_| "storage")?
    {
        return Err("driveRootMissing");
    }
    if !create || !code.is_empty() {
        return Err("pair");
    }
    Ok(())
}

#[test]
fn sync_drive_missing_root_never_recreates_known_site() {
    let db = Connection::open_in_memory().unwrap();
    assert_eq!(check_missing_root(&db, "old", false, ""), Err("pair"));
    assert!(check_missing_root(&db, "first", true, "").is_ok());
    db.execute_batch("CREATE TABLE drive_pin(site TEXT PRIMARY KEY); INSERT INTO drive_pin VALUES('old');").unwrap();
    for create in [false, true] {
        assert_eq!(check_missing_root(&db, "old", create, ""), Err("driveRootMissing"));
    }
    assert!(check_missing_root(&db, "other", true, "").is_ok());
    assert_eq!(check_missing_root(&db, "other", true, "code"), Err("pair"));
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
        let db = database(&app, prior.as_deref().unwrap_or(""))?;
        let expected = prior.as_deref().map(|s| account_for(&db, s)).transpose()?;
        let pending = PendingVault(&app, Mutex::new(None));
        let t = if let Some((request, callback)) = browser_login {
            request.finish(
                callback,
                Http::new().map_err(|_| "transport")?,
                &pending,
                &ds,
                expected.as_deref(),
            )?
        } else {
            platform_session(&app, expected.as_deref())?
        };
        let site = site_id(b, &t, &ds).map_err(|_| "drive")?;
        #[cfg(windows)]
        let db = match option_env!("IMPELLER_DRIVE_PROJECT").filter(|p| !p.is_empty()) {
            Some(project) if b == Backend::Google && prior.is_none() => {
                project::select(&app.path().app_data_dir().map_err(|_| "storage")?, project, &site, db)?
            }
            _ => db,
        };
        let endpoint = local_endpoint(&service, &site, &db)?;
        if prior.as_ref().is_some_and(|s| s != &endpoint) {
            return Err("scope");
        }
        let mut marker = None;
        if b == Backend::Google {
            let label = format!("root-{site}");
            let found = api::discover(&t, &label).map_err(|_| "driveDiscovery")?;
            #[cfg(windows)]
            project::reject_old_root(&db, &site, found.as_deref())?;
            if !code.is_empty() && found.as_ref().is_some_and(|v| v != &code) {
                return Err("pair");
            }
            if found.is_none() {
                check_missing_root(&db, &site, create, &code)?;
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
        d.head(&ds).map_err(|_| "driveHistory")?;
        if let Some((key, value)) = pending.1.into_inner().map_err(|_| "driveVaultWrite")? {
            app.save(&key, &value).map_err(|_| "driveVaultWrite")?;
        }
        Ok((endpoint, marker.unwrap_or_default()))
    })
    .await
    .map_err(|_| "storage")?
}
#[cfg(windows)]
async fn browser(window: tauri::WebviewWindow, b: Backend, id: &str) -> Native<(Login, Url)> {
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
    tauri::async_runtime::spawn_blocking(move || receive_callback(listener, login))
        .await
        .map_err(|_| "callback")?
}

#[cfg(windows)]
fn receive_callback(listener: std::net::TcpListener, login: Login) -> Native<(Login, Url)> {
    use std::io::{BufRead, BufReader, Read, Write};
    let deadline = login.started + Duration::from_secs(300);
    while Instant::now() < deadline {
        let (mut socket, _) = match listener.accept() {
            Ok(pair) => pair,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(50));
                continue;
            }
            Err(_) => return Err("callback"),
        };
        // Winsock can inherit nonblocking mode from the listening socket.
        // Consume the entire header before closing so the browser sees a clean EOF.
        let read = || -> Option<Url> {
            socket.set_nonblocking(false).ok()?;
            let until = deadline.min(Instant::now() + Duration::from_secs(3));
            let mut reader = BufReader::new((&socket).take(32768));
            let mut headers = Vec::new();
            loop {
                let left = until.checked_duration_since(Instant::now())?;
                socket.set_read_timeout(Some(left)).ok()?;
                let chunk = reader.fill_buf().ok()?;
                if chunk.is_empty() {
                    return None;
                }
                let n = chunk.len();
                headers.extend_from_slice(chunk);
                reader.consume(n);
                if headers.ends_with(b"\r\n\r\n") {
                    let end = headers.iter().position(|b| *b == b'\n')? + 1;
                    return loopback_callback(&login, headers.get(..end.min(8192))?);
                }
            }
        };
        let cb = read();
        let _ = socket.set_write_timeout(Some(Duration::from_secs(2)));
        let _ = socket.write_all(crate::login_page::response(cb.is_some()).as_bytes());
        let _ = socket.shutdown(std::net::Shutdown::Write);
        if let Some(cb) = cb {
            return Ok((login, cb));
        }
    }
    Err("callback")
}

#[cfg(windows)]
#[test]
fn sync_drive_loopback_delayed_headers() {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let addr = listener.local_addr().unwrap();
    let (login, _) = Login::start(
        Backend::Google,
        "test",
        Url::parse(&format!("http://{addr}/")).unwrap(),
        false,
    )
    .unwrap();
    let state = login.state.clone();
    let server = std::thread::spawn(move || receive_callback(listener, login).unwrap());
    for (value, status) in [("bad", "400"), (state.as_str(), "200")] {
        let mut socket = std::net::TcpStream::connect(addr).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        std::thread::sleep(Duration::from_millis(120));
        write!(
            socket,
            "GET /?code=fake&state={value} HTTP/1.1\r\nHost: {addr}\r\n"
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(50));
        socket.write_all(b"User-Agent: synthetic\r\n\r\n").unwrap();
        let mut response = String::new();
        socket.read_to_string(&mut response).unwrap();
        assert!(response.starts_with(&format!("HTTP/1.1 {status}")));
        assert!(!response.contains("fake"));
    }
    let (login, cb) = server.join().unwrap();
    login.exchange(cb).unwrap();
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
        authorize(&mut req, &self.transport.access).map_err(|_| "driveTokenFormat")?;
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
    )?;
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
