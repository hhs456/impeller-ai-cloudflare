use super::*;

fn fixture(test: impl FnOnce(&Path, &Path, &Path)) {
    let dir = std::env::temp_dir().join(format!("impeller-b5-journal-{}", Uuid::new_v4()));
    fs::create_dir(&dir).unwrap();
    let live = dir.join("impeller.sqlite");
    let candidate = dir.join("new.candidate");
    for (path, value) in [(&live, 1), (&candidate, 2)] {
        let store = LocalStore::open(path).unwrap();
        store
            .connection
            .lock()
            .unwrap()
            .execute_batch(&format!(
                "CREATE TABLE marker(n INTEGER); INSERT INTO marker VALUES({value});"
            ))
            .unwrap();
    }
    let point = create(&live, |src, dst| copy_and_hash(src, dst)).unwrap();
    test(&live, &point, &candidate);
    for entry in fs::read_dir(dir.join("recovery")).unwrap() {
        fs::remove_file(entry.unwrap().path()).unwrap();
    }
    fs::remove_dir(dir.join("recovery")).unwrap();
    for entry in fs::read_dir(&dir).unwrap() {
        fs::remove_file(entry.unwrap().path()).unwrap();
    }
    fs::remove_dir(dir).unwrap();
}

fn value(store: &LocalStore) -> i64 {
    store
        .connection
        .lock()
        .unwrap()
        .query_row("SELECT n FROM marker", [], |r| r.get(0))
        .unwrap()
}

#[test]
fn interrupted_phases_restore_exact_original_and_retry() {
    for stage in 0..4 {
        fixture(|live, point, candidate| {
            prepare(live, point).unwrap();
            match stage {
                0 => (),
                1 => fs::remove_file(live).unwrap(),
                2 => move_file(candidate, live, true).unwrap(),
                _ => {
                    move_file(candidate, live, true).unwrap();
                    rollback(live).unwrap();
                    assert!(pending(live).unwrap());
                }
            }
            let store = LocalStore::open_after_lock(live).unwrap();
            assert_eq!(value(&store), 1);
            assert!(!pending(live).unwrap());
            drop(store);
            assert_eq!(fs::read(live).unwrap(), fs::read(point).unwrap());
        });
    }
}

#[test]
fn failed_reopen_keeps_marker_until_next_start() {
    fixture(|live, point, _| {
        prepare(live, point).unwrap();
        fs::write(live, b"broken").unwrap();
        assert!(resume(live, true).is_err());
        assert!(pending(live).unwrap());
        assert_eq!(value(&LocalStore::open_after_lock(live).unwrap()), 1);
    });
}

#[test]
fn corrupt_marker_or_point_blocks_empty_startup() {
    for damage_marker in [false, true] {
        fixture(|live, point, _| {
            prepare(live, point).unwrap();
            fs::remove_file(live).unwrap();
            let marker = live.with_file_name(PENDING);
            fs::write(if damage_marker { &marker } else { point }, b"broken").unwrap();
            assert!(LocalStore::open_after_lock(live).is_err());
            assert!(pending(live).unwrap());
            assert!(!live.exists());
        });
    }
}

#[test]
fn restore_boundary_blocks_late_work_until_restart() {
    fixture(|live, _, candidate| {
        let store = LocalStore::open_after_lock(live).unwrap();
        let gate = &store.connection.test_gate;
        let work = gate.operation().unwrap();
        assert!(matches!(
            store.install_sealed(candidate),
            Err(MaintenanceError::Busy)
        ));
        assert_eq!(value(&store), 1);
        assert!(!pending(live).unwrap());
        drop(work);
        store.install_sealed(candidate).unwrap();
        assert_eq!(gate.operation().unwrap_err(), "restart_required");
        assert_eq!(gate.begin_restore().unwrap_err(), "restart_required");
        drop(store);
        let restarted = LocalStore::open_after_lock(live).unwrap();
        let _work = restarted.connection.test_gate.operation().unwrap();
        assert_eq!(value(&restarted), 2);
    });
}

#[test]
fn restore_boundary_rollback_allows_original_work() {
    fixture(|live, _, candidate| {
        let store = LocalStore::open_after_lock(live).unwrap();
        let result = store.with_recovery_point(|db, point| {
            prepare(db, point)?;
            move_file(candidate, db, true)?;
            Err("simulated failure".into())
        });
        assert!(matches!(result, Err(MaintenanceError::Operation(_))));
        let _work = store.connection.test_gate.operation().unwrap();
        assert_eq!(value(&store), 1);
        assert!(!pending(live).unwrap());
    });
}

#[test]
fn committed_replacement_survives_restart() {
    fixture(|live, _, candidate| {
        let store = LocalStore::open_after_lock(live).unwrap();
        store.install_sealed(candidate).unwrap();
        assert_eq!(value(&store), 2);
        assert!(!pending(live).unwrap());
        drop(store);
        assert_eq!(value(&LocalStore::open_after_lock(live).unwrap()), 2);
    });
}

#[test]
fn unexpected_wal_blocks_rollback_without_losing_frames() {
    fixture(|live, point, candidate| {
        prepare(live, point).unwrap();
        move_file(candidate, live, true).unwrap();
        let wal = live.with_extension("sqlite-wal");
        fs::write(&wal, b"unresolved frames").unwrap();
        assert!(LocalStore::open_after_lock(live).is_err());
        assert!(pending(live).unwrap());
        assert_eq!(fs::read(&wal).unwrap(), b"unresolved frames");
        fs::write(&wal, b"").unwrap();
        assert_eq!(value(&LocalStore::open_after_lock(live).unwrap()), 1);
    });
}

fn from_archive(live: &Path, candidate: &Path) {
    let store = LocalStore::open_after_lock(live).unwrap();
    let mut bytes = Vec::new();
    crate::local_db::write_archive(live, &mut bytes).unwrap();
    drop(store);
    standalone(live).unwrap();
    let staged = crate::local_db::backup::archive::preflight::inspect(&bytes[..]).unwrap();
    staged.write_candidate(candidate).unwrap();
}

#[test]
fn archive_candidate_reopen_before_commit_recovers_original() {
    fixture(|live, point, candidate| {
        fs::remove_file(candidate).unwrap();
        File::create_new(candidate).unwrap();
        from_archive(live, candidate);
        let digest = seal_candidate(candidate).unwrap();
        standalone(candidate).unwrap();
        assert_eq!(&fs::read(candidate).unwrap()[18..20], &[2, 2]);
        prepare(live, point).unwrap();
        move_file(candidate, live, true).unwrap();
        let db = reopen(live).unwrap();
        assert!(crate::local_db::restore_offline(&db).unwrap());
        assert_eq!(
            copy_and_hash(File::open(live).unwrap(), io::sink()).unwrap(),
            digest
        );
        assert!(!live.with_extension("sqlite-journal").exists());
        drop(db);
        // Simulate interruption before finish(), including empty WAL/SHM remnants.
        fs::write(live.with_extension("sqlite-wal"), []).unwrap();
        fs::write(live.with_extension("sqlite-shm"), [0; 32]).unwrap();
        let original = LocalStore::open_after_lock(live).unwrap();
        assert_eq!(value(&original), 1);
        assert!(!pending(live).unwrap());
        drop(original);
        assert_eq!(fs::read(live).unwrap(), fs::read(point).unwrap());
    });
}

#[test]
fn locked_wal_conversion_never_starts_replacement() {
    fixture(|live, point, candidate| {
        fs::remove_file(candidate).unwrap();
        File::create_new(candidate).unwrap();
        from_archive(live, candidate);
        let reader = Connection::open(candidate).unwrap();
        reader
            .execute_batch("PRAGMA journal_mode=DELETE; BEGIN; SELECT * FROM local_meta;")
            .unwrap();
        let store = LocalStore::open_after_lock(live).unwrap();
        let err = store.install_sealed(candidate).unwrap_err();
        let MaintenanceError::Operation(source) = err else {
            panic!("{err:?}")
        };
        assert_eq!(
            source
                .downcast_ref::<rusqlite::Error>()
                .unwrap()
                .sqlite_error_code(),
            Some(rusqlite::ErrorCode::DatabaseBusy)
        );
        assert!(!pending(live).unwrap());
        assert_eq!(points(&live.with_file_name("recovery")).unwrap().len(), 1);
        assert_eq!(value(&store), 1);
        drop(store);
        assert_eq!(fs::read(live).unwrap(), fs::read(point).unwrap());
    });
}
