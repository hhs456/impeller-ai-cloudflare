use super::LocalStore;
use rusqlite::OptionalExtension;

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyncSettings {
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
        let previous = self.sync_settings()?;
        let db = self.connection.lock().map_err(|_| "busy")?;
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
        Ok(())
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
    assert_eq!(config.origin, "https://sync.invalid");
    assert_eq!(config.dataset, "demo");
    assert_eq!(config.last_sync, Some(123));
    std::fs::remove_file(path).unwrap();
}
