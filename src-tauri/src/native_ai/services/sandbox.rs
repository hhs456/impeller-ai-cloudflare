//! Offline, disposable Windows Sandbox only. Never use a real provider account.
use super::*;
use std::{fs, path::Path};
use windows_sys::Win32::{
    Foundation::{APPMODEL_ERROR_NO_PACKAGE, ERROR_SUCCESS},
    Storage::Packaging::Appx::GetCurrentPackageFamilyName,
};

#[test]
#[ignore = "requires a fresh Windows Sandbox with the credential probe"]
fn sandbox_credentials() {
    assert_eq!(std::env::var("USERNAME").unwrap(), "WDAGUtilityAccount");
    let root = Path::new(r"C:\ImpellerCredentialProbe");
    let phase = fs::read_to_string(root.join("phase")).unwrap();
    let phase = phase.trim();
    let (packaged, writing) = match phase {
        "desktop-write" => (false, true),
        "package-write" => (true, true),
        "desktop-read" | "after-msix" | "after-nsis" => (false, false),
        "package-read" => (true, false),
        _ => panic!("unknown sandbox phase"),
    };
    let mut name = [0u16; 256];
    let mut size = name.len() as u32;
    let result = unsafe { GetCurrentPackageFamilyName(&mut size, name.as_mut_ptr()) };
    if packaged {
        assert_eq!(result, ERROR_SUCCESS);
        assert_eq!(
            String::from_utf16(&name[..size as usize - 1]).unwrap(),
            "TinkerPump.ImpellerPages.SharedProbe_gm0wymdzv7h7j"
        );
    } else {
        assert_eq!(result, APPMODEL_ERROR_NO_PACKAGE);
    }
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    let app = tauri::Builder::default()
        .any_thread()
        .plugin(tauri_plugin_keyring_store::init())
        .build(context)
        .unwrap();
    let handle = app.handle();
    let ring = handle.keyring();
    assert_eq!(ring.store.service(), "com.tinkerpump.impellerpages");
    let mut meta = db(handle).unwrap();
    let mut lines = vec![format!("{phase} identity OK")];
    let dataset = "sandbox-dataset";
    let keys = [
        ("api", "sandbox.api".to_owned()),
        (
            "drive",
            crate::local_db::personal_drive::sandbox_key(dataset),
        ),
        ("r2", crate::manual_sync::sandbox_key(dataset)),
        ("chatgpt", "sandbox.chatgpt".to_owned()),
    ];
    let plan = "sandbox-plan-fragment-".repeat(100);
    let mut markers = Vec::new();
    for (kind, key) in keys {
        let value = if kind == "chatgpt" {
            plan.clone()
        } else {
            format!("sandbox-{kind}-canary")
        };
        if writing {
            assert!(ring.store.get_password(&key).unwrap().is_none());
            if kind == "chatgpt" {
                assert!(vault::replace(handle, &key, &value));
            } else {
                ring.store.set_password(&key, &value).unwrap();
            }
        }
        let actual = if kind == "chatgpt" {
            tauri::async_runtime::block_on(vault::read(handle.clone(), key)).unwrap()
        } else {
            ring.store.get_password(&key).unwrap()
        };
        let found = actual.as_deref() == Some(value.as_str());
        if writing {
            assert!(found);
        }
        lines.push(format!("{kind}={found}"));
        markers.push(value);
    }
    if writing {
        meta.execute_batch(
            "INSERT INTO accounts VALUES('sandbox.chatgpt','chatgpt','sandbox-label','plan');
           INSERT OR REPLACE INTO host VALUES(1,'sandbox-host-canary');",
        )
        .unwrap();
    }
    let account = meta
        .prepare("SELECT 1 FROM accounts WHERE id='sandbox.chatgpt'")
        .unwrap()
        .exists([])
        .unwrap();
    let host = meta
        .prepare("SELECT 1 FROM host WHERE host='sandbox-host-canary'")
        .unwrap()
        .exists([])
        .unwrap();
    lines.push(format!("account={account} host={host}"));
    for other in [
        crate::local_db::personal_drive::sandbox_key("other"),
        crate::manual_sync::sandbox_key("other"),
    ] {
        assert!(ring.store.get_password(&other).unwrap().is_none());
    }
    device::sandbox_cleanup(handle, phase, &mut meta);
    if matches!(phase, "package-read" | "after-msix" | "after-nsis") {
        lines.push("isolated cleanup OK".into());
    }
    let path = handle
        .path()
        .app_data_dir()
        .unwrap()
        .join("impeller.sqlite");
    assert!(path.is_file());
    let mut archive = Vec::new();
    crate::local_db::write_archive(&path, &mut archive).unwrap();
    let text = String::from_utf8(archive).unwrap();
    markers.extend(
        [
            "sandbox-plan-fragment-",
            "sandbox-label",
            "sandbox-host-canary",
        ]
        .map(str::to_owned),
    );
    for marker in markers {
        assert!(!text.contains(&marker));
    }
    lines.push("scope and archive OK".into());
    fs::write(root.join(format!("{phase}.ok")), lines.join("\n")).unwrap();
}
