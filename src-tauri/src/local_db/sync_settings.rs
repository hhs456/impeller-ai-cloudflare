use super::LocalStore;
use rusqlite::{Connection, OptionalExtension, params};

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyncConnection {
    pub connection_id: String,
    pub name: String,
    pub primary: bool,
    pub selected: bool,
    pub provider: String,
    pub endpoint: String,
    pub dataset: String,
}

pub(super) fn migrate_connections(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(include_str!("connections.sql"))?;
    if !db.table_exists(None, "local_meta")? {
        return Ok(());
    }
    if db
        .prepare("SELECT 1 FROM local_meta WHERE key='sync_connections_mapped'")?
        .exists([])?
    {
        return Ok(());
    }
    let old: Option<String> = db
        .query_row(
            "SELECT value FROM local_meta WHERE key='sync_settings'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(raw) = old {
        let config = serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?;
        map_legacy(db, &config)?;
        db.execute(
            "INSERT INTO local_meta(key,value) VALUES('sync_connections_mapped','1')",
            [],
        )?;
    }
    Ok(())
}

// Keep the old endpoint as the scope and keyring lookup key, including pinned uploads.
fn map_legacy(db: &Connection, config: &SyncSettings) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO sync_connections(connection_id,dataset,endpoint,provider,name,is_primary)
        VALUES(?1,?2,?3,'cloudflare',?3,1) ON CONFLICT(dataset,endpoint) DO NOTHING",
        params![super::new_id("connection"), config.dataset, config.origin],
    )?;
    Ok(())
}

fn legacy_acceleration() -> bool { true }

impl LocalStore {
    pub(crate) fn sync_connections(&self) -> Result<Vec<SyncConnection>, &'static str> {
        let db = self.connection.lock().map_err(|_| "busy")?;
        let mut query = db
            .prepare(
                "SELECT connection_id,name,is_primary,coalesce(selected,1),
            provider,endpoint,dataset FROM sync_connections ORDER BY is_primary DESC,rowid",
            )
            .map_err(|_| "storage")?;
        query
            .query_map([], |r| {
                Ok(SyncConnection {
                    connection_id: r.get(0)?,
                    name: r.get(1)?,
                    primary: r.get(2)?,
                    selected: r.get(3)?,
                    provider: r.get(4)?,
                    endpoint: r.get(5)?,
                    dataset: r.get(6)?,
                })
            })
            .map_err(|_| "storage")?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "storage")
    }

    // Take a primary-first snapshot once. A retry may select a subset.
    pub(crate) fn upload_targets(
        &self,
        dataset: &str,
        ids: &[String],
    ) -> Result<Vec<SyncConnection>, &'static str> {
        let sites: Vec<_> = self
            .sync_connections()?
            .into_iter()
            .filter(|s| s.dataset == dataset && s.selected && ids.contains(&s.connection_id))
            .collect();
        if sites.is_empty() || sites.len() != ids.len() {
            return Err("scope");
        }
        Ok(sites)
    }

    pub(crate) fn select_upload(&self, id: &str, selected: bool) -> Result<(), &'static str> {
        let db = self.connection.lock().map_err(|_| "busy")?;
        if db
            .execute(
                "UPDATE sync_connections SET selected=?2 WHERE connection_id=?1",
                params![id, selected],
            )
            .map_err(|_| "storage")?
            != 1
        {
            return Err("scope");
        }
        Ok(())
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyncSettings {
    #[serde(default = "legacy_acceleration")]
    pub acceleration: bool,
    pub origin: String,
    pub dataset: String,
    #[serde(default)]
    pub vectors: bool,
    pub last_sync: Option<u64>,
}

impl LocalStore {
    pub(crate) fn sync_settings(&self) -> Result<Option<SyncSettings>, &'static str> {
        let db = self.connection.lock().map_err(|_| "busy")?;
        let value: Option<String> = db
            .query_row(
                "SELECT value FROM local_meta WHERE key='sync_settings'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|_| "storage")?;
        value
            .map(|s| serde_json::from_str(&s).map_err(|_| "storage"))
            .transpose()
    }

    pub(crate) fn put_sync_settings(&self, config: &SyncSettings) -> Result<(), &'static str> {
        let value = serde_json::to_string(config).map_err(|_| "storage")?;
        let mut lock = self.connection.lock().map_err(|_| "busy")?;
        let db = lock.transaction().map_err(|_| "storage")?;
        let previous = db
            .query_row(
                "SELECT value FROM local_meta WHERE key='sync_settings'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(|_| "storage")?
            .map(|s| serde_json::from_str::<SyncSettings>(&s))
            .transpose()
            .map_err(|_| "storage")?;
        if let Some(old) = &previous {
            if old.origin != config.origin || old.dataset != config.dataset {
                db.execute("DELETE FROM sync_connections WHERE provider='cloudflare' AND dataset=?1 AND endpoint=?2 AND is_primary=1", params![old.dataset, old.origin]).map_err(|_|"storage")?;
            }
        }
        map_legacy(&db, config).map_err(|_| "storage")?;
        db.execute(
            "INSERT OR IGNORE INTO local_meta(key,value) VALUES('sync_connections_mapped','1')",
            [],
        )
        .map_err(|_| "storage")?;
        if previous.is_some_and(|old| old.origin != config.origin || old.dataset != config.dataset)
        {
            db.execute(
                "DELETE FROM local_meta WHERE key IN ('storage_usage','storage_intent')",
                [],
            )
            .map_err(|_| "storage")?;
        }
        db.execute(
            "INSERT OR REPLACE INTO local_meta(key,value) VALUES('sync_settings',?1)",
            [value],
        )
        .map_err(|_| "storage")?;
        db.commit().map_err(|_| "storage")
    }
}

#[test]
fn sync_settings_survive_reopen() {
    let path = std::env::temp_dir().join(format!("impeller-{}.sqlite", uuid::Uuid::new_v4()));
    {
        let store = LocalStore::open(&path).unwrap();
        assert!(store.sync_settings().unwrap().is_none());
        store
            .put_sync_settings(&SyncSettings {
                acceleration: false,
                origin: "https://sync.invalid".into(),
                dataset: "demo".into(),
                vectors: true,
                last_sync: Some(123),
            })
            .unwrap();
    }
    let config = LocalStore::open(&path)
        .unwrap()
        .sync_settings()
        .unwrap()
        .unwrap();
    assert!(config.vectors);
    assert!(!config.acceleration);
    assert_eq!(config.origin, "https://sync.invalid");
    assert_eq!(config.dataset, "demo");
    assert_eq!(config.last_sync, Some(123));
    std::fs::remove_file(path).unwrap();
}

#[test]
fn sync_legacy_pending_migration() {
    use super::{create_workspace, sync_bundle};
    let path = std::env::temp_dir().join(format!("{}.sqlite", uuid::Uuid::new_v4()));
    let open = || LocalStore::open(&path).unwrap();
    let store = open();
    let ds = store.sync_identity().unwrap();
    let origin = "https://demo.invalid";
    let raw =
        serde_json::json!({"origin":origin,"dataset":ds,"vectors":true,"lastSync":42}).to_string();
    let db = store.connection.lock().unwrap();
    create_workspace(&db, Some(r#"{"name":"old"}"#)).unwrap();
    let before = sync_bundle::prepare(&db, origin, None).unwrap().unwrap();
    db.execute("INSERT INTO local_meta VALUES('sync_settings',?)", [raw])
        .unwrap();
    drop(db);
    drop(store);
    let store = open();
    let id = store.sync_connections().unwrap().remove(0).connection_id;
    let mut config=store.sync_settings().unwrap().unwrap();
    assert!(config.acceleration);
    for enabled in [false,true] {
        config.acceleration=enabled;
        store.put_sync_settings(&config).unwrap();
        assert_eq!(store.sync_settings().unwrap().unwrap().acceleration,enabled);
    }
    let db = store.connection.lock().unwrap();
    let after = sync_bundle::prepare(&db, origin, None).unwrap().unwrap();
    assert_eq!(before.manifest, after.manifest);
    db.execute(
        "INSERT INTO sync_connections VALUES('other',?,'other','cloudflare','other',0,0)",
        [ds],
    )
    .unwrap();
    drop(db);
    drop(store);
    let sites = open().sync_connections().unwrap();
    assert_eq!(sites.len(), 2);
    assert_eq!(sites[0].connection_id, id);
    assert!(!sites[1].selected);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn sync_mapping_rolls_back_on_error() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE local_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        INSERT INTO local_meta VALUES('sync_settings','invalid');",
    )
    .unwrap();
    db.execute_batch(include_str!("../sync_store.sql")).unwrap();
    {
        let tx = db.unchecked_transaction().unwrap();
        assert!(migrate_connections(&tx).is_err());
    }
    assert!(!db.table_exists(None, "sync_connections").unwrap());
    assert_eq!(
        db.query_row("SELECT value FROM local_meta", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "invalid"
    );
}
