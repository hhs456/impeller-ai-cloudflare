use super::*;
use tauri_plugin_keyring_store::KeyringExt;
pub(super) trait Vault {
    fn load(&self, key: &str) -> Result<Option<String>>;
    fn save(&self, key: &str, value: &str) -> Result<()>;
    fn forget(&self, key: &str) -> Result<()>;
}
impl Vault for tauri::AppHandle {
    fn load(&self, key: &str) -> Result<Option<String>> {
        self.keyring()
            .store
            .get_password(key)
            .map_err(|_| Error::Authorization)
    }
    fn save(&self, key: &str, value: &str) -> Result<()> {
        self.keyring()
            .store
            .set_password(key, value)
            .map_err(|_| Error::Authorization)
    }
    fn forget(&self, key: &str) -> Result<()> {
        self.keyring()
            .store
            .delete(key)
            .map_err(|_| Error::Authorization)
    }
}
pub(super) fn key(backend: Backend, client: &str, account: &str, ds: &str) -> Result<String> {
    if !valid_id(ds) || account.is_empty() || client.is_empty() {
        return Err(Error::Invalid);
    }
    let service = match backend {
        Backend::Google => "google",
        Backend::OneDrive => "onedrive",
    };
    let descriptor = serde_json::json!([service, client, account, ds]);
    Ok(format!(
        "impeller.drive.v1.{:x}",
        Sha256::digest(descriptor.to_string())
    ))
}
