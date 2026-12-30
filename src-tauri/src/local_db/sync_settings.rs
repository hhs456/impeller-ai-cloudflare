use super::LocalStore;
use rusqlite::{Connection, OptionalExtension, params};

#[derive(serde::Serialize, Debug, Clone)]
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
    // M2 already set the mapping flag. Backfill the existing ID in place.
    db.execute_batch("INSERT OR IGNORE INTO sync_cloud
        SELECT connection_id,value FROM sync_connections JOIN local_meta ON key='sync_settings'
        WHERE provider='cloudflare' AND endpoint=json_extract(value,'$.origin') AND dataset=json_extract(value,'$.dataset');
        INSERT OR IGNORE INTO sync_bindings SELECT connection_id,endpoint,1 FROM sync_connections WHERE provider='cloudflare';")?;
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
    db.execute("INSERT OR IGNORE INTO sync_bindings SELECT connection_id,endpoint,1 FROM sync_connections WHERE provider='cloudflare'",[])?;
    db.execute("INSERT OR IGNORE INTO sync_cloud SELECT connection_id,value FROM sync_connections JOIN local_meta ON key='sync_settings' WHERE provider='cloudflare' AND is_primary=1",[])?;
    Ok(())
}

fn legacy_acceleration() -> bool {
    true
}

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

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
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

    pub(crate) fn cloud_config(&self, id: &str) -> Result<SyncSettings, &'static str> {
        let db = self.connection.lock().map_err(|_| "busy")?;
        let raw:String=db.query_row("SELECT config FROM sync_cloud JOIN sync_connections USING(connection_id)
          JOIN sync_bindings USING(connection_id) WHERE connection_id=? AND authorized=1 AND account=endpoint
          AND provider IN ('cloudflare','folder','onedrive','google') AND endpoint=json_extract(config,'$.origin') AND dataset=json_extract(config,'$.dataset')",
          [id],|r|r.get(0)).map_err(|_|"scope")?;
        serde_json::from_str(&raw).map_err(|_| "storage")
    }

    // A typo in the first setup must be correctable even before joining a dataset.
    // Only detach a primary locally if this endpoint has never participated.
    pub(crate) fn forget_unused(&self, id: &str, primary: bool) -> Result<(), &'static str> {
        let mut lock = self.connection.lock().map_err(|_| "busy")?;
        let db = lock.transaction().map_err(|_| "storage")?;
        let changed=db.execute("DELETE FROM sync_connections AS c WHERE connection_id=? AND provider IN ('cloudflare','folder','onedrive','google') AND is_primary=?
          AND NOT EXISTS(SELECT 1 FROM sync_progress WHERE dataset_id=c.dataset AND endpoint_id=c.endpoint)
          AND NOT EXISTS(SELECT 1 FROM sync_pending WHERE dataset_id=c.dataset AND endpoint_id=c.endpoint)
          AND NOT EXISTS(SELECT 1 FROM sync_processed WHERE dataset_id=c.dataset AND endpoint_id=c.endpoint)
          AND NOT EXISTS(SELECT 1 FROM local_meta WHERE key GLOB 'pending_upload:*')",params![id,primary]).map_err(|_|"storage")?;
        if changed != 1 {
            return Err("used");
        }
        if primary {
            db.execute_batch("DELETE FROM local_meta WHERE key IN ('sync_settings','storage_usage','storage_intent')").map_err(|_|"storage")?;
        }
        db.commit().map_err(|_| "storage")
    }

    pub(crate) fn check_location(
        &self,
        id: &str,
        location: Option<&str>,
    ) -> Result<(), &'static str> {
        let db = self.connection.lock().map_err(|_| "busy")?;
        let prior: Option<String> = db
            .query_row(
                "SELECT location FROM sync_cloud_locations WHERE connection_id=?",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|_| "storage")?;
        if prior.as_deref() == location {
            return Ok(());
        }
        if prior.is_some() {
            return Err("location");
        }
        let location = location
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or("location")?;
        let inserted = db
            .execute(
                "INSERT OR IGNORE INTO sync_cloud_locations VALUES(?,?)",
                params![id, location.to_ascii_lowercase()],
            )
            .map_err(|_| "storage")?;
        if inserted != 1 {
            return Err("alias");
        }
        Ok(())
    }

    pub(crate) fn save_cloud(
        &self,
        id: Option<&str>,
        name: &str,
        config: &SyncSettings,
    ) -> Result<(), &'static str> {
        let mut lock = self.connection.lock().map_err(|_| "busy")?;
        let db = lock.transaction().map_err(|_| "storage")?;
        let key = id
            .map(str::to_owned)
            .unwrap_or_else(|| super::new_id("connection"));
        let value = serde_json::to_string(config).map_err(|_| "storage")?;
        let folder = config.origin.starts_with("file:");
        let provider = if folder {
            "folder"
        } else if config.origin.starts_with("onedrive:") {
            "onedrive"
        } else if config.origin.starts_with("google:") {
            "google"
        } else {
            "cloudflare"
        };
        if folder {
            let url = reqwest::Url::parse(&config.origin).map_err(|_| "configuration")?;
            let location = url.fragment().ok_or("location")?;
            let (path, _) = config.origin.split_once('#').ok_or("location")?;
            if db.prepare("SELECT 1 FROM sync_connections
                WHERE provider='folder' AND connection_id<>?1 AND
                (substr(endpoint,-64)=?2 OR substr(endpoint,1,length(endpoint)-65)=?3 COLLATE NOCASE)")
                .map_err(|_|"storage")?
                .exists(params![key,location,path])
                .map_err(|_|"storage")? {
                return Err("alias");
            }
        }
        let args = params![key, config.dataset, config.origin, name, provider];
        let changed=if id.is_some(){
            db.execute("UPDATE sync_connections SET name=?4 WHERE connection_id=?1 AND dataset=?2 AND endpoint=?3 AND provider=?5",args)
        }else{
            db.execute("INSERT INTO sync_connections(connection_id,dataset,endpoint,name,provider,is_primary)
            SELECT ?1,?2,?3,?4,?5,NOT EXISTS(SELECT 1 FROM sync_connections)
            WHERE NOT EXISTS(SELECT 1 FROM sync_connections WHERE dataset<>?2 OR endpoint=?3 OR provider NOT IN ('cloudflare','folder','onedrive','google'))",args)
        }.map_err(|_|"storage")?;
        if changed != 1 {
            return Err("scope");
        }
        db.execute(
            "INSERT OR IGNORE INTO sync_bindings VALUES(?,?,1)",
            params![key, config.origin],
        )
        .map_err(|_| "storage")?;
        db.execute(
            "INSERT OR REPLACE INTO sync_cloud VALUES(?,?)",
            params![key, value],
        )
        .map_err(|_| "storage")?;
        db.execute(
            "INSERT OR IGNORE INTO local_meta VALUES('sync_connections_mapped','1')",
            [],
        )
        .map_err(|_| "storage")?;
        db.execute("INSERT OR REPLACE INTO local_meta(key,value) SELECT 'sync_settings',config FROM sync_cloud JOIN sync_connections USING(connection_id) WHERE connection_id=? AND is_primary=1",[key]).map_err(|_|"storage")?;
        db.commit().map_err(|_| "storage")
    }

    #[cfg(test)]
    pub(crate) fn put_sync_settings(&self, config: &SyncSettings) -> Result<(), &'static str> {
        let sites = self.sync_connections()?;
        let old = sites
            .iter()
            .find(|s| s.endpoint == config.origin && s.dataset == config.dataset);
        self.save_cloud(
            old.map(|s| s.connection_id.as_str()),
            &config.origin,
            config,
        )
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
    let mut config = store.sync_settings().unwrap().unwrap();
    assert!(config.acceleration);
    for enabled in [false, true] {
        config.acceleration = enabled;
        store.put_sync_settings(&config).unwrap();
        assert_eq!(
            store.sync_settings().unwrap().unwrap().acceleration,
            enabled
        );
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

#[test]
fn sync_cloud_m2_reopen_and_no_primary() {
    let path = std::env::temp_dir().join(format!("{}.sqlite", uuid::Uuid::new_v4()));
    let open = || LocalStore::open(&path).unwrap();
    let db = open();
    let ds = db.sync_identity().unwrap();
    let mut config = SyncSettings {
        origin: "https://one.invalid".into(),
        dataset: ds.clone(),
        vectors: true,
        acceleration: true,
        last_sync: Some(9),
    };
    db.save_cloud(None, "first", &config).unwrap();
    let id = db.sync_connections().unwrap().remove(0).connection_id;
    db.select_upload(&id, false).unwrap();
    // Recreate the state after M2 had already marked migration complete.
    db.connection
        .lock()
        .unwrap()
        .execute_batch("DELETE FROM sync_cloud;DELETE FROM sync_bindings;")
        .unwrap();
    drop(db);
    let db = open();
    assert_eq!(db.cloud_config(&id).unwrap().last_sync, Some(9));
    db.save_cloud(Some(&id), "renamed", &config).unwrap();
    config.origin = "https://two.invalid".into();
    config.acceleration = false;
    config.vectors = false;
    assert!(db.save_cloud(Some(&id), "repoint", &config).is_err());
    db.save_cloud(None, "second", &config).unwrap();
    let b = db.sync_connections().unwrap().remove(1);
    assert!(b.selected && !b.primary);
    assert!(db.cloud_config(&id).unwrap().vectors);
    db.select_upload(&b.connection_id, false).unwrap();
    drop(db);
    let db = open();
    assert!(db.sync_connections().unwrap().iter().all(|s| !s.selected));
    db.forget_unused(&id, true).unwrap();
    assert!(db.sync_settings().unwrap().is_none());
    assert!(!db.sync_connections().unwrap()[0].primary);
    drop(db);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn sync_drive_multiple_connections_reopen() {
    let path = std::env::temp_dir().join(format!("drive-{}.sqlite", uuid::Uuid::new_v4()));
    {
        let db = LocalStore::open(&path).unwrap();
        let dataset = db.sync_identity().unwrap();
        for service in ["onedrive", "google", "https"] {
            let origin = if service == "https" {
                "https://test.invalid".into()
            } else {
                format!("{service}:{}", "a".repeat(64))
            };
            let c = SyncSettings {
                origin,
                dataset: dataset.clone(),
                vectors: false,
                acceleration: false,
                last_sync: None,
            };
            db.save_cloud(None, service, &c).unwrap();
            assert!(db.save_cloud(None, service, &c).is_err());
        }
    }
    {
        let db = LocalStore::open(&path).unwrap();
        let sites = db.sync_connections().unwrap();
        assert_eq!(sites.len(), 3);
        for s in sites {
            assert_eq!(s.primary, s.provider == "onedrive");
            assert_eq!(
                db.cloud_config(&s.connection_id).unwrap().origin,
                s.endpoint
            );
            if s.provider == "google" {
                db.forget_unused(&s.connection_id, false).unwrap();
            }
        }
        assert_eq!(db.sync_connections().unwrap().len(), 2);
    }
    std::fs::remove_file(path).unwrap();
}
