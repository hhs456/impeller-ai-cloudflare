use super::*;
use crate::local_db::sync_provider::Objects;

// Blob uploads become visible only when a chain entry references them.
// Pending references belong to this manual upload instance.
impl<T: Transport> Objects for Drive<T> {
    fn has_file(&self, ds: &str, key: &str) -> std::result::Result<bool, ()> {
        if !self.indexed(ds).map_err(|_| ())?.files.contains_key(key) {
            return Ok(false);
        }
        self.file(ds, key, None).map(|_| true)
    }

    fn file(&self, ds: &str, key: &str, bytes: Option<&[u8]>) -> std::result::Result<Vec<u8>, ()> {
        self.upload_index(ds)?.transfer(key, bytes)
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

// One immutable lookup for a single attachment pass. Commit still rescans
// the remote chain and verifies staged objects before publishing references.
pub(crate) struct UploadIndex<'a, T> {
    drive: &'a Drive<T>,
    chain: std::sync::Arc<Chain>,
}
impl<T: Transport> Drive<T> {
    pub(crate) fn upload_index(&self, ds: &str) -> std::result::Result<UploadIndex<'_, T>, ()> {
        Ok(UploadIndex {
            drive: self,
            chain: self.indexed(ds).map_err(|_| ())?,
        })
    }
}
impl<T: Transport> UploadIndex<'_, T> {
    pub(crate) fn contains(&self, key: &str) -> bool {
        self.chain.files.contains_key(key)
    }
    pub(crate) fn transfer(
        &self,
        key: &str,
        bytes: Option<&[u8]>,
    ) -> std::result::Result<Vec<u8>, ()> {
        let chain = &self.chain;
        let drive = self.drive;
        let digest = key.rsplit_once('/').ok_or(())?.1;
        let verify = |data: &[u8]| format!("{:x}", Sha256::digest(data)) == digest;
        // A writer must be able to verify its own staged object before commit.
        let staged = drive.staged.lock().map_err(|_| ())?.get(key).cloned();
        let slot = if let Some(slot) = chain.files.get(key).or(staged.as_ref()) {
            slot.clone()
        } else {
            let data = bytes.ok_or(())?;
            if !verify(data) {
                return Err(());
            }
            let slot = drive.backend.reserve(&drive.transport).map_err(|_| ())?;
            if chain.slots.contains(&slot) {
                return Err(());
            }
            drive
                .backend
                .create(&drive.transport, &slot, data)
                .map_err(|_| ())?;
            slot
        };
        let stored = drive
            .backend
            .read(&drive.transport, &slot)
            .map_err(|_| ())?
            .ok_or(())?;
        if !verify(&stored) || bytes.is_some_and(|b| b != stored) {
            return Err(());
        }
        if bytes.is_some() {
            drive
                .staged
                .lock()
                .map_err(|_| ())?
                .insert(key.into(), slot);
        }
        Ok(stored)
    }
}
