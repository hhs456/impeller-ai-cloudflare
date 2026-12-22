use super::*;

fn fixture(test: impl FnOnce(&Path, &Path)) {
    let root = std::env::temp_dir().join(format!("impeller 回復 #{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let live = root.join("test.sqlite");
    let dir = root.join("recovery");
    test(&live, &dir);
    for entry in fs::read_dir(&dir).unwrap() {
        fs::remove_file(entry.unwrap().path()).unwrap();
    }
    fs::remove_dir(dir).unwrap();
    fs::remove_file(live).unwrap();
    fs::remove_dir(root).unwrap();
}

#[test]
fn closed_wal_preserves_all_bytes_and_rotates_in_sequence() {
    fixture(|live, dir| {
        let store = LocalStore::open(live).unwrap();
        for i in 1..=4 {
            store
                .connection
                .lock()
                .unwrap()
                .execute_batch(&format!(
                    "CREATE TABLE IF NOT EXISTS marker(n INTEGER); INSERT INTO marker VALUES({i});"
                ))
                .unwrap();
            store
                .with_recovery_point(|db, point| {
                    assert_eq!(fs::read(db)?, fs::read(point)?);
                    standalone(point)?;
                    Ok(())
                })
                .unwrap();
        }
        let saved = points(dir).unwrap();
        assert_eq!(saved.iter().map(|p| p.0).collect::<Vec<_>>(), [4, 3, 2]);
        fs::write(&saved[1].2, b"corrupt").unwrap();
        store.with_recovery_point(|_, _| Ok(())).unwrap();
        assert!(saved[2].2.exists());
        assert_eq!(points(dir).unwrap().len(), 4);
    });
}

fn seed(live: &Path, dir: &Path) -> Vec<(u64, String, PathBuf)> {
    drop(LocalStore::open(live).unwrap());
    for _ in 0..KEEP {
        create(live, |src, dst| copy_and_hash(src, dst)).unwrap();
    }
    points(dir).unwrap()
}

#[test]
fn failed_write_or_digest_keeps_all_previous_points() {
    fixture(|live, dir| {
        let before = seed(live, dir);
        let database = fs::read(live).unwrap();
        assert!(
            create(live, |_, dst| {
                dst.write_all(b"partial")?;
                Err(io::ErrorKind::StorageFull.into())
            })
            .is_err()
        );
        assert!(
            create(live, |src, mut dst| {
                let hash = copy_and_hash(src, &mut dst)?;
                dst.write_all(b"extra")?;
                Ok(hash)
            })
            .is_err()
        );
        assert_eq!(fs::read(live).unwrap(), database);
        assert_eq!(points(dir).unwrap(), before);
        assert_eq!(fs::read_dir(dir).unwrap().count(), KEEP);
    });
}

#[test]
fn invalid_foreign_key_and_sidecars_block_publication() {
    fixture(|live, dir| {
        let before = seed(live, dir);
        let db = Connection::open(live).unwrap();
        db.execute_batch(
            "PRAGMA foreign_keys=OFF; CREATE TABLE parent(id INTEGER PRIMARY KEY);
            CREATE TABLE child(id INTEGER REFERENCES parent); INSERT INTO child VALUES(1);",
        )
        .unwrap();
        assert!(create(live, |_, _| panic!("active WAL")).is_err());
        drop(db);
        let err = create(live, |src, dst| copy_and_hash(src, dst)).unwrap_err();
        assert_eq!(err.to_string(), "invalid recovery database");
        assert_eq!(points(dir).unwrap(), before);
    });
}
