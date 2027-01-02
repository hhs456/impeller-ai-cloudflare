//! Personal drive provider for explicit manual operations.
//! Clients must share a previously paired root, never discover it by filename alone.
use super::sync_provider::{Commit, ObjectError, Provider, Receipt};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::sync::Mutex;
mod continuity;
use continuity::{Continuity, site_id};
mod attachments;
mod credentials;
mod derived;
pub(crate) mod vector_pack;
use crate::local_db::sync_bundle::history_pack::Entry;
pub(crate) mod oauth;
mod pairing;
use pairing::Binding;
type Files = BTreeMap<String, String>;
mod api;
#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) use tests::google_test_site;
mod wire;
use api::{Backend, Transport};

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Error {
    Invalid,
    Authorization,
    Retry,
    Unknown,
    Conflict,
    Limit,
}
type Result<T> = std::result::Result<T, Error>;
const MAX_FILE: usize = 5 * 1024 * 1024;
const MAX_SCAN: usize = 64 * 1024 * 1024;

pub(crate) struct Drive<T> {
    backend: Backend,
    dataset: String,
    binding: Binding,
    transport: T,
    pin: Continuity,
    index: Mutex<Option<std::sync::Arc<Chain>>>,
    staged: Mutex<Files>,
}

fn valid_id(s: &str) -> bool {
    (1..=200).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    version: u8,
    root: String,
    slot: String,
    next: String,
    files: Files,
}
// Frame exact bundle bytes without reserializing. Protect the successor pointer
// as well as the payload against accidental corruption (not authentication).
fn encode(header: &Header, bundle: &[u8]) -> Result<Vec<u8>> {
    let mut bytes = serde_json::to_vec(header).map_err(|_| Error::Invalid)?;
    if bytes.len() >= 65536 {
        return Err(Error::Limit);
    }
    bytes.push(b'\n');
    bytes.extend_from_slice(bundle);
    bytes.extend_from_slice(&Sha256::digest(&bytes));
    if bytes.len() > MAX_FILE {
        return Err(Error::Limit);
    }
    Ok(bytes)
}
fn decode(bytes: &[u8]) -> Result<(Header, &[u8])> {
    let (content, hash) = bytes.split_at(bytes.len().checked_sub(32).ok_or(Error::Invalid)?);
    if Sha256::digest(content)[..] != *hash {
        return Err(Error::Invalid);
    }
    let pos = content
        .iter()
        .take(65536)
        .position(|&b| b == b'\n')
        .ok_or(Error::Invalid)?;
    Ok((
        serde_json::from_slice(&content[..pos]).map_err(|_| Error::Invalid)?,
        &content[pos + 1..],
    ))
}
fn validate(bundle: &[u8], ds: &str, parent: Option<&str>) -> Result<String> {
    let v: Value = serde_json::from_slice(bundle).map_err(|_| Error::Invalid)?;
    let id = v["bundleId"].as_str().ok_or(Error::Invalid)?;
    if !valid_id(id)
        || v["datasetId"] != ds
        || v.get("parentCursor") != Some(&serde_json::json!(parent))
        || !v["operations"]
            .as_array()
            .is_some_and(|ops| (1..=16384).contains(&ops.len()))
    {
        return Err(Error::Invalid);
    }
    Ok(id.into())
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Chain {
    head: Option<String>,
    slot: String,
    slots: HashSet<String>,
    frames: BTreeMap<String, (String, [u8; 32])>,
    entries: Vec<Entry>,
    history: Vec<String>,
    remaining: usize,
    files: Files,
}
impl<T: Transport> Drive<T> {
    // The index belongs to this paired transport only. Never persist it as
    // proof that the remote prefix is unchanged.
    pub(crate) fn probe_index(&self, ds: &str) -> Result<()> {
        self.indexed(ds).map(|_| ())
    }

    fn indexed(&self, ds: &str) -> Result<std::sync::Arc<Chain>> {
        if ds != self.dataset { return Err(Error::Invalid); }
        let cached = self.index.lock().map_err(|_| Error::Invalid)?.clone();
        match cached {
            Some(chain) => Ok(chain),
            None => self.scan(ds),
        }
    }

    fn scan(&self, ds: &str) -> Result<std::sync::Arc<Chain>> {
        let mut index = self.index.lock().map_err(|_| Error::Invalid)?;
        *index = None;
        if ds != self.dataset {
            return Err(Error::Invalid);
        }
        self.verify_binding()?;
        let cached = if self.backend == Backend::Google {
            self.validated_prefix()?
        } else {
            None
        };
        let prefix_len = cached.as_ref().map_or(0, |c| c.frames.len());
        let mut chain = cached.unwrap_or(Chain {
            head: None,
            slot: self.binding.first.clone(),
            slots: HashSet::from([self.binding.marker.clone()]),
            frames: BTreeMap::new(),
            entries: Vec::new(),
            history: vec![format!("{:x}", Sha256::digest(self.marker_bytes()?))],
            remaining: MAX_SCAN,
            files: Files::new(),
        });
        loop {
            if !chain.slots.insert(chain.slot.clone()) {
                return Err(Error::Invalid);
            }
            let Some(bytes) = self.backend.read(&self.transport, &chain.slot)? else {
                self.remember(&chain.history)?;
                if self.backend == Backend::Google && chain.frames.len() > prefix_len {
                    self.save_prefix(&chain)?;
                }
                let chain = std::sync::Arc::new(chain);
                *index = Some(chain.clone());
                return Ok(chain);
            };
            chain.remaining = chain
                .remaining
                .checked_sub(bytes.len())
                .ok_or(Error::Limit)?;
            if chain.frames.len() >= 16384 {
                return Err(Error::Limit);
            }
            let (h, bundle) = decode(&bytes)?;
            if h.version != 1
                || h.root != self.binding.marker
                || h.slot != chain.slot
                || !valid_id(&h.next)
            {
                return Err(Error::Invalid);
            }
            let id = validate(bundle, ds, chain.head.as_deref())?;
            if chain.frames.contains_key(&id) {
                return Err(Error::Invalid);
            }
            chain.entries.push(Entry {
                id: id.clone(),
                hash: format!("{:x}", Sha256::digest(bundle)),
                size: bundle.len(),
                pack: None,
                offset: None,
            });
            let digest = Sha256::digest(&bytes).into();
            chain.frames.insert(id.clone(), (chain.slot.clone(), digest));
            for (key, slot) in h.files {
                if !valid_id(&slot)
                    || !chain.slots.insert(slot.clone())
                    || chain.files.insert(key, slot).is_some()
                {
                    return Err(Error::Invalid);
                }
            }
            chain.history.push(format!(
                "{:x}",
                Sha256::new()
                    .chain_update(chain.history.last().unwrap())
                    .chain_update(&bytes)
                    .finalize()
            ));
            chain.slot = h.next;
            chain.head = Some(id);
        }
    }
}
impl From<Error> for ObjectError {
    fn from(e: Error) -> Self {
        match e {
            Error::Authorization => Self::Authorization,
            Error::Conflict => Self::Incomplete,
            Error::Invalid | Error::Limit => Self::Invalid,
            _ => Self::Transport,
        }
    }
}

impl<T: Transport> Provider for Drive<T> {
    fn retire_part(&self, ds: &str, root: &str, key: &str) -> std::result::Result<(), ObjectError> {
        if self.backend != Backend::Google { return Err(ObjectError::Invalid); }
        let chain = self.scan(ds)?;
        if chain.entries.first().map(|e| e.id.as_str()) != Some(root) { return Err(ObjectError::Invalid); }
        let raw = self.fetch(ds, root)?;
        let manifest: Value = serde_json::from_slice(&raw).map_err(|_| ObjectError::Invalid)?;
        if manifest["formatVersion"] != 3 || manifest["bundleId"] != root ||
            manifest["operations"].as_array().ok_or(ObjectError::Invalid)?.iter().any(|id| id == key) {
            return Err(ObjectError::Invalid);
        }
        let label = self.label_for("bootstrap", key);
        let slot = api::discover(&self.transport, &label)?.ok_or(ObjectError::Incomplete)?;
        if chain.slots.contains(&slot) { return Err(ObjectError::Invalid); }
        let bytes = self.lookup(&label)?.ok_or(ObjectError::Incomplete)?;
        if format!("{:x}", Sha256::digest(&bytes)) != key ||
            api::discover(&self.transport, &label)?.as_ref() != Some(&slot) {
            return Err(ObjectError::Invalid);
        }
        api::retire_google_part(&self.transport, &slot)?;
        if api::discover(&self.transport, &label)?.is_some() { return Err(ObjectError::Incomplete); }
        Ok(())
    }

    fn checks_on_write(&self) -> bool {
        true
    }

    fn bootstrap_part(&self, ds:&str, key:&str, bytes:Option<&[u8]>) -> std::result::Result<Option<Vec<u8>>,ObjectError> {
        if ds!=self.dataset || self.backend!=Backend::Google {return Err(ObjectError::Invalid)}
        self.verify_binding()?;
        let label=self.label_for("bootstrap",key);
        match bytes {
            Some(b)=>Ok(Some(self.store_derived(&label,b)?)),
            None=>Ok(self.lookup(&label)?)
        }
    }
    type Error = Error;
    fn window(
        &self,
        ds: &str,
        base: Option<&str>,
        empty: bool,
        head: &str,
    ) -> Result<Option<super::sync_provider::Window>> {
        self.restore_window(ds, base, empty, head)
    }
    fn before_apply(&self) -> Result<()> {
        self.verify_files(&self.scan(&self.dataset)?.files)
    }
    fn head(&self, ds: &str) -> Result<Option<String>> {
        Ok(self.scan(ds)?.head.clone())
    }
    fn fetch(&self, ds: &str, cursor: &str) -> Result<Vec<u8>> {
        let mut chain = self.indexed(ds)?;
        if !chain.frames.contains_key(cursor) {
            chain = self.scan(ds)?;
        }
        let (slot, digest) = chain.frames.get(cursor).ok_or(Error::Invalid)?;
        let result = (|| {
            let bytes = self.backend.read(&self.transport, slot)?.ok_or(Error::Invalid)?;
            let (_, bundle) = decode(&bytes)?;
            if Sha256::digest(&bytes)[..] != *digest {
                return Err(Error::Invalid);
            }
            Ok(bundle.to_vec())
        })();
        if result.is_err() {
            *self.index.lock().map_err(|_| Error::Invalid)? = None;
        }
        result
    }
    fn receipt(&self, ds: &str, id: &str) -> Result<Receipt> {
        if ds != self.dataset { return Err(Error::Invalid); }
        let known = self.index.lock().map_err(|_| Error::Invalid)?
            .as_ref().is_some_and(|chain| chain.frames.contains_key(id));
        Ok(if known || self.scan(ds)?.frames.contains_key(id) {
            Receipt::Committed { cursor: id.into() }
        } else {
            Receipt::Unconfirmed
        })
    }
    fn commit(&self, ds: &str, parent: Option<&str>, id: &str, bundle: &[u8]) -> Result<Commit> {
        if bundle.len() > MAX_FILE {
            return Err(Error::Limit);
        }
        if validate(bundle, ds, parent)? != id {
            return Err(Error::Invalid);
        }
        let chain = self.scan(ds)?;
        if chain.head.as_deref() != parent {
            return Ok(Commit::StaleHead);
        }
        if chain.frames.contains_key(id) {
            return Err(Error::Invalid);
        }
        if chain.frames.len() >= 16384 {
            return Err(Error::Limit);
        }
        let next = self.backend.reserve(&self.transport)?;
        if !valid_id(&next) || chain.slots.contains(&next) {
            return Err(Error::Invalid);
        }
        let mut files = self.staged.lock().map_err(|_| Error::Invalid)?.clone();
        for (key, slot) in &mut files {
            if let Some(current) = chain.files.get(key) {
                *slot = current.clone();
            }
        }
        self.verify_files(&files)?;
        files.retain(|k, _| !chain.files.contains_key(k));
        let mut occupied = chain.slots.clone();
        occupied.insert(next.clone());
        if files.values().any(|slot| !occupied.insert(slot.clone())) {
            return Err(Error::Invalid);
        }
        let header = Header {
            version: 1,
            root: self.binding.marker.clone(),
            slot: chain.slot.clone(),
            next,
            files,
        };
        let bytes = encode(&header, bundle)?;
        if bytes.len() > chain.remaining {
            return Err(Error::Limit);
        }
        *self.index.lock().map_err(|_| Error::Invalid)? = None;
        let conflict = match self.backend.create(&self.transport, &header.slot, &bytes) {
            Ok(()) => false,
            Err(Error::Conflict) => true,
            Err(e) => return Err(e),
        };
        // A conflict alone does not prove a valid commit. Re-read the winner.
        let current = self
            .backend
            .read(&self.transport, &header.slot)?
            .ok_or(Error::Unknown)?;
        if current != bytes {
            if !conflict {
                return Err(Error::Unknown);
            }
            let (h, data) = decode(&current)?;
            if h.version != 1
                || h.slot != header.slot
                || h.root != self.binding.marker
                || !valid_id(&h.next)
                || chain.slots.contains(&h.next)
            {
                return Err(Error::Invalid);
            }
            let winner = validate(data, ds, parent)?;
            if chain.frames.contains_key(&winner) {
                return Err(Error::Invalid);
            }
            if winner != id {
                return Ok(Commit::StaleHead);
            }
            if data != bundle || h.files != header.files {
                return Err(Error::Invalid);
            }
        }
        if self.fetch(ds, id)? != bundle {
            return Err(Error::Invalid);
        }
        Ok(Commit::Accepted { cursor: id.into() })
    }
}

#[cfg(all(test, windows))]
pub(crate) fn sandbox_key(dataset: &str) -> String {
    credentials::key(Backend::Google, "sandbox-client", "sandbox-account", dataset).unwrap()
}