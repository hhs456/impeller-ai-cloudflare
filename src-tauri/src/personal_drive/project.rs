// Only separate a Windows pairing proven to have been carried across the ID change.
// Keep cloud object names stable so Android can find the same root.
use super::*;
use std::path::Path;

fn scoped(dir: &Path, project: &str) -> Native<Connection> {
    let scope = format!("{:x}", Sha256::digest(project.as_bytes()));
    let db = open_database(&dir.join(format!("drive-sites-{scope}.sqlite")))?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS google_project(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL)")
        .map_err(|_| "storage")?;
    db.execute("INSERT OR IGNORE INTO google_project VALUES(1,?)", [&scope])
        .map_err(|_| "storage")?;
    if !db
        .query_row(
            "SELECT scope=? FROM google_project WHERE id=1",
            [&scope],
            |r| r.get::<_, bool>(0),
        )
        .map_err(|_| "storage")?
    {
        return Err("scope");
    }
    Ok(db)
}

fn marker(db: &Connection, origin: &str) -> Native<Option<String>> {
    db.query_row(
        "SELECT marker FROM drive_accounts WHERE endpoint=?",
        [origin],
        |r| r.get(0),
    )
    .optional()
    .map_err(|_| "storage")
}

fn carried(dir: &Path, db: &Connection, origin: &str) -> Native<bool> {
    let Some(current) = marker(db, origin)? else {
        return Ok(false);
    };
    let path = dir
        .with_file_name("com.impellerai.localfirst")
        .join("drive-sites.sqlite");
    if !path.try_exists().map_err(|_| "storage")? {
        return Ok(false);
    }
    let old = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "storage")?;
    Ok(marker(&old, origin)?.as_ref() == Some(&current))
}

pub(super) fn existing(dir: &Path, project: &str, origin: &str) -> Native<Connection> {
    let db = scoped(dir, project)?;
    if marker(&db, origin)?.is_some() {
        return Ok(db);
    }
    let legacy = open_database(&dir.join("drive-sites.sqlite"))?;
    let site = origin.strip_prefix("google:").ok_or("scope")?;
    let replacement = local_endpoint("google", site, &db)?;
    if marker(&db, &replacement)?.is_some() || carried(dir, &legacy, origin)? {
        return Err("driveLegacyProject");
    }
    Ok(legacy)
}

pub(super) fn select(
    dir: &Path,
    project: &str,
    site: &str,
    legacy: Connection,
) -> Native<Connection> {
    let db = scoped(dir, project)?;
    let origin = local_endpoint("google", site, &db)?;
    if marker(&db, &origin)?.is_some() {
        return Ok(db);
    }
    let prior = format!("google:{site}");
    if !carried(dir, &legacy, &prior)? {
        return Ok(legacy);
    }
    let old_marker = marker(&legacy, &prior)?.ok_or("scope")?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS migrated_pair(site TEXT PRIMARY KEY, marker TEXT NOT NULL)",
    )
    .map_err(|_| "storage")?;
    db.execute(
        "INSERT OR IGNORE INTO migrated_pair VALUES(?,?)",
        rusqlite::params![site, old_marker],
    )
    .map_err(|_| "storage")?;
    Ok(db)
}

pub(super) fn reject_old_root(db: &Connection, site: &str, found: Option<&str>) -> Native<()> {
    if let Some(id) = found {
        if db
            .table_exists(None, "migrated_pair")
            .map_err(|_| "storage")?
            && db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM migrated_pair WHERE site=? AND marker=?)",
                    rusqlite::params![site, id],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(|_| "storage")?
        {
            return Err("driveWrongProject");
        }
    }
    Ok(())
}

#[test]
fn sync_drive_project_migration() {
    let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let dir = root.join("com.tinkerpump.impellerpages");
    let old = root.join("com.impellerai.localfirst");
    let site = "a".repeat(64);
    let prior = format!("google:{site}");
    for base in [&old, &dir] {
        std::fs::create_dir_all(base).unwrap();
        let db = open_database(&base.join("drive-sites.sqlite")).unwrap();
        pairing(&db, &prior, "account", Some("old-marker"), || panic!()).unwrap();
    }
    let legacy = || open_database(&dir.join("drive-sites.sqlite")).unwrap();
    {
        let db = select(&dir, "pages", &site, legacy()).unwrap();
        let ep = local_endpoint("google", &site, &db).unwrap();
        assert_ne!(ep, prior);
        assert_eq!(
            reject_old_root(&db, &site, Some("old-marker")),
            Err("driveWrongProject")
        );
        reject_old_root(&db, &site, Some("new-marker")).unwrap();
        assert!(personal(&ep));
        assert_eq!(
            existing(&dir, "pages", &prior).err(),
            Some("driveLegacyProject")
        );
        assert_eq!(check_missing_root(&db, &site, false, ""), Err("pair"));
        check_missing_root(&db, &site, true, "").unwrap();
        pairing(&db, &ep, "account", None, || Ok("new-marker".into())).unwrap();
        assert_eq!(
            marker(&legacy(), &prior).unwrap().as_deref(),
            Some("old-marker")
        );
        assert_eq!(
            marker(&existing(&dir, "pages", &ep).unwrap(), &ep)
                .unwrap()
                .as_deref(),
            Some("new-marker")
        );
        assert!(pairing(&db, &ep, "account", Some("old-marker"), || panic!()).is_err());
        let other = select(&dir, "pages", "b", legacy()).unwrap();
        assert_eq!(local_endpoint("google", "b", &other).unwrap(), "google:b");
    }
    std::fs::remove_dir_all(root).unwrap();
}
