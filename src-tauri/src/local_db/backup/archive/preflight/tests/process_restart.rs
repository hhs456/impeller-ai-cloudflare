use super::{fixture, inspect};
use crate::{database_owner, restore_gate::GATE};
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};
use std::{env, fs, path::PathBuf, process::Command};
use uuid::Uuid;

const CHILD: &str = "IMPELLER_RESTART_TEST_ID";
const PHASE: &str = "IMPELLER_RESTART_TEST_PHASE";

fn directory(id: Uuid) -> PathBuf {
    env::temp_dir().join(format!("impeller-restart-{id}"))
}

fn launch(id: Uuid, phase: &str) {
    let result = Command::new(env::current_exe().unwrap())
        .args([
            "--exact",
            concat!(module_path!(), "::worker")
                .split_once("::")
                .unwrap()
                .1,
        ])
        .env(CHILD, id.to_string())
        .env(PHASE, phase)
        .output()
        .unwrap();
    assert!(result.status.success(), "{phase}: {result:?}");
    // A typo in the test filter also exits successfully with zero tests.
    fs::remove_file(directory(id).join(phase)).unwrap();
}

#[test]
fn worker() {
    let Ok(raw) = env::var(CHILD) else { return };
    let id = Uuid::parse_str(&raw).unwrap();
    let dir = directory(id);
    let phase = env::var(PHASE).unwrap();
    if phase.starts_with("window-") {
        window_worker(dir, phase);
        return;
    }
    let store = database_owner::open(&dir).unwrap();
    match phase.as_str() {
        "busy" => assert!(store.is_none()),
        "install" => {
            let store = store.unwrap();
            store.require_remote_access().unwrap();
            inspect(&fixture()[..]).unwrap().install(&store).unwrap();
            assert_eq!(GATE.operation().unwrap_err(), "restart_required");
            drop(store);
            launch(id, "busy");
            assert_eq!(GATE.begin_restore().unwrap_err(), "restart_required");
        }
        "reopen" => {
            let store = store.unwrap();
            let _operation = GATE.operation().unwrap();
            assert_eq!(store.require_remote_access(), Err("restore_offline"));
            assert_eq!(store.request("/api/bootstrap", "GET", None).status, 200);
            let db = store.connection.lock().unwrap();
            let body: String = db
                .query_row("SELECT body FROM notes", [], |r| r.get(0))
                .unwrap();
            assert_eq!(body, "hello");
        }
        _ => panic!("invalid phase"),
    }
    fs::write(dir.join(phase), b"ok").unwrap();
}

#[test]
fn windows_process_restart_preserves_restore_and_recovery_point() {
    let id = Uuid::new_v4();
    let dir = directory(id);
    fs::create_dir(&dir).unwrap();
    launch(id, "install");
    launch(id, "reopen");

    let recovery = dir.join("recovery");
    let mut entries = fs::read_dir(&recovery).unwrap();
    let point = entries.next().unwrap().unwrap().path();
    assert!(entries.next().is_none());
    drop(entries);
    let digest = format!("{:x}", Sha256::digest(fs::read(&point).unwrap()));
    assert!(
        point
            .file_stem()
            .unwrap()
            .to_str()
            .unwrap()
            .ends_with(&digest)
    );
    let mut url = tauri::Url::from_file_path(&point).unwrap();
    url.set_query(Some("immutable=1"));
    let db = Connection::open_with_flags(
        url.as_str(),
        OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    let count: i64 = db
        .query_row("SELECT count(*) FROM notes", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 0);
    drop(db);

    fs::remove_file(point).unwrap();
    fs::remove_dir(recovery).unwrap();
    for name in ["impeller.sqlite", "impeller.sqlite.lock"] {
        fs::remove_file(dir.join(name)).unwrap();
    }
    fs::remove_dir(dir).unwrap();
}

#[test]
#[ignore = "requires a Windows desktop and WebView2"]
fn windows_tauri_restore_exit_and_reopen() {
    let id = Uuid::new_v4();
    let dir = directory(id);
    fs::create_dir(&dir).unwrap();
    launch(id, "window-install");
    launch(id, "window-reopen");
    // Only this test owns the freshly created UUID directory and WebView profile.
    // WebView2 child processes can briefly outlive the Tauri host.
    for _ in 0..50 {
        match fs::remove_dir_all(&dir) {
            Ok(()) => return,
            Err(e) if matches!(e.raw_os_error(), Some(32 | 145 | 5)) => {
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            Err(e) => panic!("isolated profile cleanup: {e}"),
        }
    }
    fs::remove_dir_all(dir).unwrap();
}

fn window_worker(dir: PathBuf, phase: String) {
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    let root = dir.clone();
    let install = phase == "window-install";
    assert!(install || phase == "window-reopen");
    let app = tauri::Builder::default()
        .any_thread()
        .setup(move |app| {
            app.manage(database_owner::open(&root)?.expect("exclusive startup"));
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External("about:blank".parse()?))
                .data_directory(root.join("profile"))
                .visible(false)
                .build()?;
            Ok(())
        })
        .build(context)
        .unwrap();
    let marker = dir.join(phase);
    let checked = marker.clone();
    let code = app.run_return(move |app, event| {
        if let tauri::RunEvent::Ready = event {
            let store = app.state::<crate::local_db::LocalStore>();
            if install {
                inspect(&fixture()[..]).unwrap().install(&store).unwrap();
                assert_eq!(GATE.operation().unwrap_err(), "restart_required");
            } else {
                let _guard = GATE.operation().unwrap();
                assert_eq!(store.require_remote_access(), Err("restore_offline"));
                assert_eq!(store.request("/api/bootstrap", "GET", None).status, 200);
            }
            fs::write(&checked, b"ok").unwrap();
            app.exit(0);
        }
    });
    assert_eq!(code, 0);
    assert!(marker.exists());
}
