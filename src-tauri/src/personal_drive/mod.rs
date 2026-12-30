//! Personal drive provider for explicit manual operations.
//! Clients must share a previously paired root, never discover it by filename alone.
use super::sync_provider::{Commit, Provider, Receipt};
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

struct Chain {
    head: Option<String>,
    slot: String,
    ids: HashSet<String>,
    slots: HashSet<String>,
    found: Option<Vec<u8>>,
    entries: Vec<Entry>,
    history: Vec<String>,
    remaining: usize,
    files: Files,
}
impl<T: Transport> Drive<T> {
    fn scan(&self, ds: &str, wanted: Option<&str>) -> Result<Chain> {
        if ds != self.dataset {
            return Err(Error::Invalid);
        }
        self.verify_binding()?;
        let mut chain = Chain {
            head: None,
            slot: self.binding.first.clone(),
            ids: HashSet::new(),
            slots: HashSet::from([self.binding.marker.clone()]),
            found: None,
            entries: Vec::new(),
            history: vec![format!("{:x}", Sha256::digest(self.marker_bytes()?))],
            remaining: MAX_SCAN,
            files: Files::new(),
        };
        loop {
            if !chain.slots.insert(chain.slot.clone()) {
                return Err(Error::Invalid);
            }
            let Some(bytes) = self.backend.read(&self.transport, &chain.slot)? else {
                self.remember(&chain.history)?;
                return Ok(chain);
            };
            chain.remaining = chain
                .remaining
                .checked_sub(bytes.len())
                .ok_or(Error::Limit)?;
            if chain.ids.len() >= 16384 {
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
            if !chain.ids.insert(id.clone()) {
                return Err(Error::Invalid);
            }
            chain.entries.push(Entry {
                id: id.clone(),
                hash: format!("{:x}", Sha256::digest(bundle)),
                size: bundle.len(),
                pack: None,
                offset: None,
            });
            if Some(id.as_str()) == wanted {
                chain.found = Some(bundle.to_vec())
            }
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
impl<T: Transport> Provider for Drive<T> {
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
        self.verify_files(&self.scan(&self.dataset, None)?.files)
    }
    fn head(&self, ds: &str) -> Result<Option<String>> {
        Ok(self.scan(ds, None)?.head)
    }
    fn fetch(&self, ds: &str, cursor: &str) -> Result<Vec<u8>> {
        self.scan(ds, Some(cursor))?.found.ok_or(Error::Invalid)
    }
    fn receipt(&self, ds: &str, id: &str) -> Result<Receipt> {
        Ok(if self.scan(ds, None)?.ids.contains(id) {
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
        let chain = self.scan(ds, None)?;
        if chain.head.as_deref() != parent {
            return Ok(Commit::StaleHead);
        }
        if chain.ids.contains(id) {
            return Err(Error::Invalid);
        }
        if chain.ids.len() >= 16384 {
            return Err(Error::Limit);
        }
        let next = self.backend.reserve(&self.transport)?;
        if !valid_id(&next) || chain.slots.contains(&next) {
            return Err(Error::Invalid);
        }
        let mut files = self.staged.lock().map_err(|_| Error::Invalid)?.clone();
        files.retain(|k, _| !chain.files.contains_key(k));
        self.verify_files(&files)?;
        let mut occupied = chain.slots.clone();
        occupied.insert(next.clone());
        if files.values().any(|slot| !occupied.insert(slot.clone())) {
            return Err(Error::Invalid);
        }
        let header = Header {
            version: 1,
            root: self.binding.marker.clone(),
            slot: chain.slot,
            next,
            files,
        };
        let bytes = encode(&header, bundle)?;
        if bytes.len() > chain.remaining {
            return Err(Error::Limit);
        }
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
            if chain.ids.contains(&winner) {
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
