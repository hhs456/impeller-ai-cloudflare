use super::inspect;
use crate::local_db::{LocalStore, files, write_archive};
use rusqlite::Connection;
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

const WORKSPACE: &str = "e43c5230-6d55-4b29-89e9-6448257e9eba";
const FILE: &str = "312ab7c5-30b6-49f5-9957-b2d102cd220b";

fn attachment(path: &Path) -> std::path::PathBuf {
    files::path(path, WORKSPACE, FILE).unwrap()
}

fn text(db: &Connection, sql: &str) -> String {
    db.query_row(sql, [], |r| r.get(0)).unwrap()
}

fn check(path: &Path, label: &str, source_device: &str) {
    let store = LocalStore::open_after_lock(path).unwrap();
    assert!(store.restore_offline().unwrap());
    assert_eq!(store.require_remote_access(), Err("restore_offline"));
    let db = store.connection.lock().unwrap();
    assert_ne!(
        text(&db, "SELECT value FROM local_meta WHERE key='device_id'"),
        source_device
    );
    assert_eq!(text(&db, "PRAGMA integrity_check"), "ok");
    assert!(
        !db.prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap()
    );
    assert_eq!(
        text(
            &db,
            "SELECT name FROM workspaces WHERE id='e43c5230-6d55-4b29-89e9-6448257e9eba'"
        ),
        label
    );
    assert_eq!(
        text(&db, "SELECT body FROM notes WHERE id='n1'"),
        format!("筆記-{label}")
    );
    assert_eq!(
        text(
            &db,
            "SELECT content FROM messages WHERE id='m1' AND conversation_id='c1'"
        ),
        label
    );
    assert_eq!(fs::read(attachment(path)).unwrap(), label.as_bytes());
    assert!(
        !db.prepare("SELECT 1 FROM local_meta WHERE key='developer_statement'")
            .unwrap()
            .exists([])
            .unwrap()
    );
}

// Only operate on disposable copies. The two inputs deliberately reuse IDs.
fn round_trip(root: &Path) {
    let mut inputs = Vec::new();
    for label in ["Private", "Synthetic"] {
        let path = root.join(label).join("impeller.sqlite");
        assert!(path.is_file());
        let store = LocalStore::open_after_lock(&path).unwrap();
        let db = store.connection.lock().unwrap();
        assert_eq!(text(&db, "SELECT name FROM workspaces LIMIT 1"), label);
        let device = text(&db, "SELECT value FROM local_meta WHERE key='device_id'");
        db.execute(
            "UPDATE notes SET body=? WHERE id='n1'",
            [format!("筆記-{label}")],
        )
        .unwrap();
        db.execute("UPDATE messages SET content=? WHERE id='m1'", [label])
            .unwrap();
        let hash = format!("{:x}", Sha256::digest(label.as_bytes()));
        db.execute(
            "UPDATE workspace_files SET size_bytes=?,sha256=? WHERE id=?",
            (label.len(), hash, FILE),
        )
        .unwrap();
        fs::write(attachment(&path), label).unwrap();
        db.execute_batch("INSERT OR REPLACE INTO local_meta VALUES('developer_statement','fixture-secret-marker')").unwrap();
        drop(db);
        drop(store);
        let before = fs::read(&path).unwrap();
        let archive = root.join(format!("{label}.backup"));
        write_archive(&path, &mut fs::File::create_new(&archive).unwrap()).unwrap();
        let bytes = fs::read(&archive).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("fixture-secret-marker"));
        assert!(inspect(&bytes[..bytes.len() / 2]).is_err());
        inputs.push((label, path, before, archive, device));
    }

    for (i, (label, _, _, archive, device)) in inputs.iter().enumerate() {
        let dir = root.join(format!("selected-{i}"));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("impeller.sqlite");
        let store = LocalStore::open_after_lock(&path).unwrap();
        inspect(&fs::read(archive).unwrap()[..])
            .unwrap()
            .install(&store)
            .unwrap();
        drop(store);
        check(&path, label, device);

        // Same attachment UUID with different bytes must never overwrite the selected copy.
        let store = LocalStore::open_after_lock(&path).unwrap();
        let other = fs::read(&inputs[1 - i].3).unwrap();
        let err = inspect(&other[..]).unwrap().install(&store).unwrap_err();
        assert!(err.to_string().contains("同 ID 檔案內容衝突"), "{err}");
        drop(store);
        check(&path, label, device);
    }
    for (label, path, before, _, _) in inputs {
        assert!(fs::read(&path).unwrap() == before);
        assert_eq!(fs::read(attachment(&path)).unwrap(), label.as_bytes());
    }
}

#[test]
fn independent_backups_preserve_both_choices() {
    let root = std::env::temp_dir().join(format!("dual-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    for label in ["Private", "Synthetic"] {
        let dir = root.join(label);
        fs::create_dir(&dir).unwrap();
        let path = dir.join("impeller.sqlite");
        let store = LocalStore::open_after_lock(&path).unwrap();
        store.connection.lock().unwrap().execute_batch(&format!("
            INSERT INTO workspaces(id,name,revision_id) VALUES('{WORKSPACE}','{label}','rev1');
            INSERT INTO notes(id,workspace_id,path,title,body,version,revision_id)
                VALUES('n1','{WORKSPACE}','probe.md','probe','initial',1,'rev2');
            INSERT INTO conversations(id,workspace_id,note_id,title,model,revision_id)
                VALUES('c1','{WORKSPACE}','n1','chat','offline','rev3');
            INSERT INTO messages(id,conversation_id,role,revision_id,content) VALUES('m1','c1','user','rev5','initial');
            INSERT INTO workspace_files(id,workspace_id,display_name,mime_type,size_bytes,sha256,revision_id)
                VALUES('{FILE}','{WORKSPACE}','probe.txt','text/plain',1,'{}','rev4');
            INSERT INTO local_file_state VALUES('{FILE}','local');
        ", "0".repeat(64))).unwrap();
        fs::create_dir_all(attachment(&path).parent().unwrap()).unwrap();
    }
    round_trip(&root);
    fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
#[ignore = "requires staged DualGuard copies in Windows Sandbox"]
fn sandbox_dual_backup() {
    assert_eq!(std::env::var("USERNAME").unwrap(), "WDAGUtilityAccount");
    let root = Path::new(r"C:\ProbeBackupCopies");
    assert!(root.join("fixture.ready").is_file());
    round_trip(root);
}
