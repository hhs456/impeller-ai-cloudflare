//! Derived objects never advance the chain or authorize retirement.
use super::*;
use crate::local_db::{
    sync_bundle::{
        self,
        history_pack::{self, Candidate, Decoded},
    },
    sync_provider::{Vectors, Window},
};
fn hash(b: &[u8]) -> String {
    format!("{:x}", Sha256::digest(b))
}
impl<T: Transport> Drive<T> {
    pub(super) fn label_for(&self, kind: &str, key: &str) -> String {
        hash(
            serde_json::json!([1, self.binding.marker, self.dataset, kind, key])
                .to_string()
                .as_bytes(),
        )
    }
    pub(super) fn lookup(&self, label: &str) -> Result<Option<Vec<u8>>> {
        let slot = match self.backend {
            Backend::OneDrive => label.to_owned(),
            Backend::Google => match api::discover(&self.transport, label)? {
                None => return Ok(None),
                Some(s) => s,
            },
        };
        let Some(raw) = self.backend.read(&self.transport, &slot)? else {
            return if self.backend == Backend::Google {
                Err(Error::Invalid)
            } else {
                Ok(None)
            };
        };
        let (payload, digest) = raw.split_at(raw.len().checked_sub(32).ok_or(Error::Invalid)?);
        if Sha256::new()
            .chain_update(label)
            .chain_update(payload)
            .finalize()[..]
            != *digest
        {
            return Err(Error::Invalid);
        }
        Ok(Some(payload.to_vec()))
    }
    pub(super) fn store_derived(&self, label: &str, data: &[u8]) -> Result<Vec<u8>> {
        if data.is_empty() || data.len() > MAX_FILE - 32 {
            return Err(Error::Limit);
        }
        if let Some(stored) = self.lookup(label)? {
            return if stored == data { Ok(stored) } else { Err(Error::Conflict) };
        }
        {
            let slot = match self.backend {
                Backend::OneDrive => label.into(),
                Backend::Google => self.backend.reserve(&self.transport)?,
            };
            let mut bytes = data.to_vec();
            bytes.extend_from_slice(
                &Sha256::new()
                    .chain_update(label)
                    .chain_update(data)
                    .finalize(),
            );
            match self
                .backend
                .create_named(&self.transport, &slot, &bytes, label)
            {
                Ok(()) | Err(Error::Conflict) => {}
                Err(e) => return Err(e),
            }
        }
        let stored = self.lookup(label)?.ok_or(Error::Unknown)?;
        if stored != data {
            return Err(Error::Conflict);
        }
        Ok(stored)
    }
    pub(crate) fn checkpoint_label(&self, ds: &str, head: &str) -> Result<String> {
        let chain = self.scan(ds)?;
        if chain.head.as_deref() != Some(head) {
            return Err(Error::Conflict);
        }
        Ok(self.label_for("checkpoint", chain.history.last().ok_or(Error::Invalid)?))
    }
    pub(crate) fn publish(&self, ds: &str, head: &str, data: &[u8]) -> Result<()> {
        let label = self.checkpoint_label(ds, head)?;
        self.store_derived(&label, data)?;
        self.checkpoint_label(ds, head).map(|_| ())
    }
    pub(crate) fn restore_window(
        &self,
        ds: &str,
        base: Option<&str>,
        empty: bool,
        head: &str,
    ) -> Result<Option<Window>> {
        if !empty || base.is_some() {
            return Ok(None);
        }
        let label = self.checkpoint_label(ds, head)?;
        Ok(self.lookup(&label)?.map(|bytes| Window {
            through: head.into(),
            checkpoint: Some((head.into(), bytes)),
        }))
    }
    pub(crate) fn preview(&self, ds: &str) -> Result<Option<(String, Candidate)>> {
        let chain = self.scan(ds)?;
        let candidate = history_pack::build(&chain.entries, |e| {
            self.fetch(ds, &e.id)
                .map_err(|_| sync_bundle::Error::Transport)
        })
        .map_err(|_| Error::Invalid)?;
        Ok(candidate.map(|p| {
            let proof = self.label_for(
                "pack",
                &format!("{}-{}", chain.history.last().unwrap(), hash(&p.bytes)),
            );
            (proof, p)
        }))
    }
    pub(crate) fn archive(&self, ds: &str, proof: &str) -> Result<()> {
        let (expected, pack) = self.preview(ds)?.ok_or(Error::Invalid)?;
        if proof != expected || pack.after >= pack.before {
            return Err(Error::Conflict);
        }
        let bytes = self.store_derived(proof, &pack.bytes)?;
        let decoded = Decoded::open(&bytes, &hash(&pack.bytes)).map_err(|_| Error::Invalid)?;
        for entry in &pack.entries {
            if decoded.bundle(entry).map_err(|_| Error::Invalid)? != self.fetch(ds, &entry.id)? {
                return Err(Error::Invalid);
            }
        }
        Ok(())
    }
}
impl<T: Transport> Vectors for Drive<T> {
    fn check(&self, ds: &str, keys: &[&str]) -> std::result::Result<Option<Vec<bool>>, ()> {
        if ds != self.dataset || keys.len() > 32 {
            return Err(());
        }
        self.verify_binding().map_err(|_| ())?;
        keys.iter()
            .map(|key| {
                self.lookup(&self.label_for("vector", key))
                    .map(|v| v.is_some())
                    .map_err(|_| ())
            })
            .collect::<std::result::Result<Vec<_>, _>>()
            .map(Some)
    }
    fn object(
        &self,
        ds: &str,
        key: &str,
        bytes: Option<&[u8]>,
    ) -> std::result::Result<Vec<u8>, ()> {
        if ds != self.dataset || key.is_empty() {
            return Err(());
        }
        self.verify_binding().map_err(|_| ())?;
        let label = self.label_for("vector", key);
        match bytes {
            Some(data) => self.store_derived(&label, data).map_err(|_| ()),
            None => self.lookup(&label).map_err(|_| ())?.ok_or(()),
        }
    }
}
