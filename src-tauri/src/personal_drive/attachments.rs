use super::*;
use crate::local_db::sync_provider::Objects;

// Blob uploads become visible only when a chain entry references them.
// Pending references belong to this manual upload instance.
impl<T: Transport> Objects for Drive<T> {
    fn has_file(&self, ds: &str, key: &str) -> std::result::Result<bool, ()> {
        if !self.scan(ds, None).map_err(|_| ())?.files.contains_key(key) {
            return Ok(false);
        }
        self.file(ds, key, None).map(|_| true)
    }

    fn file(&self, ds: &str, key: &str, bytes: Option<&[u8]>) -> std::result::Result<Vec<u8>, ()> {
        let digest = key.rsplit_once('/').ok_or(())?.1;
        let verify = |data: &[u8]| format!("{:x}", Sha256::digest(data)) == digest;
        let chain = self.scan(ds, None).map_err(|_| ())?;
        // A writer must be able to verify its own staged object before commit.
        let staged = self.staged.lock().map_err(|_| ())?.get(key).cloned();
        let slot = if let Some(slot) = chain.files.get(key).or(staged.as_ref()) {
            slot.clone()
        } else {
            let data = bytes.ok_or(())?;
            if !verify(data) {
                return Err(());
            }
            let slot = self.backend.reserve(&self.transport).map_err(|_| ())?;
            if chain.slots.contains(&slot) {
                return Err(());
            }
            self.backend
                .create(&self.transport, &slot, data)
                .map_err(|_| ())?;
            slot
        };
        let stored = self
            .backend
            .read(&self.transport, &slot)
            .map_err(|_| ())?
            .ok_or(())?;
        if !verify(&stored) || bytes.is_some_and(|b| b != stored) {
            return Err(());
        }
        if bytes.is_some() {
            self.staged.lock().map_err(|_| ())?.insert(key.into(), slot);
        }
        Ok(stored)
    }
    fn publish_checkpoint(
        &self,
        ds: &str,
        head: &str,
        bytes: &[u8],
    ) -> std::result::Result<(), ()> {
        self.publish(ds, head, bytes).map_err(|_| ())
    }
}
impl<T: Transport> Drive<T> {
    pub(super) fn verify_files(&self, files: &Files) -> Result<()> {
        for (key, slot) in files {
            let digest = key.rsplit_once('/').ok_or(Error::Invalid)?.1;
            let data = self
                .backend
                .read(&self.transport, slot)?
                .ok_or(Error::Invalid)?;
            if format!("{:x}", Sha256::digest(&data)) != digest {
                return Err(Error::Invalid);
            }
        }
        Ok(())
    }
}
