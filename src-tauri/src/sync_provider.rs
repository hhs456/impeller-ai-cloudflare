// One provider instance per endpoint. Cursors identify immutable chain entries.
pub(crate) enum Commit {
    Accepted { cursor: String },
    StaleHead,
}
pub(crate) enum Receipt {
    Committed { cursor: String },
    Unconfirmed,
}
pub(crate) struct Window {
    pub through: String,
    pub checkpoint: Option<(String, Vec<u8>)>,
}

pub(crate) trait Vectors {
    fn check(&self, dataset: &str, keys: &[&str]) -> Result<Option<Vec<bool>>, ()>;
    fn object(&self, dataset: &str, key: &str, bytes: Option<&[u8]>) -> Result<Vec<u8>, ()>;
}

pub(crate) trait Objects {
    fn has_file(&self, dataset: &str, key: &str) -> Result<bool, ()>;
    fn file(&self, dataset: &str, key: &str, bytes: Option<&[u8]>) -> Result<Vec<u8>, ()>;
    fn publish_checkpoint(&self, dataset: &str, head: &str, data: &[u8]) -> Result<(), ()>;
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ObjectError {
    Authorization,
    Incomplete,
    Transport,
    Invalid,
}

#[derive(Clone, Copy)]
pub(crate) struct Content<'a> {
    pub digest: &'a str,
    pub size: usize,
}

impl Content<'_> {
    pub fn verify(self, bytes: &[u8]) -> Result<(), ObjectError> {
        use sha2::{Digest, Sha256};
        if self.size != bytes.len() || format!("{:x}", Sha256::digest(bytes)) != self.digest {
            return Err(ObjectError::Invalid);
        }
        Ok(())
    }
}

pub(crate) trait Provider {
    fn retire_part(&self, _ds: &str, _root: &str, _key: &str) -> Result<(), ObjectError> {
        Err(ObjectError::Invalid)
    }
    // None means no batch capability. An incomplete answer must never imply absence.
    fn check_parts(&self, _ds: &str, _keys: &[String]) -> Result<Option<Vec<bool>>, ObjectError> {
        Ok(None)
    }

    fn read_part(&self, ds: &str, content: Content<'_>) -> Result<Option<Vec<u8>>, ObjectError> {
        let bytes = self.bootstrap_part(ds, content.digest, None)?;
        if let Some(b) = &bytes {
            content.verify(b)?;
        }
        Ok(bytes)
    }

    // A provider with a native create-or-verify path does its own lookup.
    fn checks_on_write(&self) -> bool {
        false
    }

    fn ensure_part(
        &self,
        ds: &str,
        content: Content<'_>,
        data: &[u8],
        present: Option<bool>,
    ) -> Result<(), ObjectError> {
        if !self.checks_on_write() && present != Some(false) && self.read_part(ds, content)?.is_some() {
            return Ok(());
        }
        content.verify(data)?;
        let stored = self.bootstrap_part(ds, content.digest, Some(data))?.ok_or(ObjectError::Incomplete)?;
        content.verify(&stored)
    }

    fn bootstrap_progress(&self,_done:usize,_total:usize)->Result<(),()>{Ok(())}
    // Immutable snapshot blocks are invisible until the root commit succeeds.
    fn bootstrap_part(&self, _ds:&str, _key:&str, _bytes:Option<&[u8]>) -> Result<Option<Vec<u8>>,ObjectError> { Err(ObjectError::Transport) }

    fn window(
        &self,
        _dataset: &str,
        _base: Option<&str>,
        _empty: bool,
        _head: &str,
    ) -> Result<Option<Window>, Self::Error> {
        Ok(None)
    }
    type Error;
    fn before_apply(&self) -> Result<(), Self::Error> {
        Ok(())
    }
    fn head(&self, dataset: &str) -> Result<Option<String>, Self::Error>;
    fn fetch(&self, dataset: &str, cursor: &str) -> Result<Vec<u8>, Self::Error>;
    // Atomically compare head and publish. A transport error requires receipt lookup.
    fn commit(
        &self,
        dataset: &str,
        expected_cursor: Option<&str>,
        bundle_id: &str,
        sealed: &[u8],
    ) -> Result<Commit, Self::Error>;
    // Only committed chain membership counts, even after head advances.
    fn receipt(&self, dataset: &str, bundle_id: &str) -> Result<Receipt, Self::Error>;
}

#[cfg(any(test, debug_assertions))]
pub(crate) mod fake {
    use super::*;
    use std::sync::Mutex;

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum Fault {
        Object,
        Head,
        Fetch,
        Commit,
        LostReply,
        Receipt,
    }

    #[derive(Default)]
    struct State {
        fault: Option<Fault>,
        packed: std::collections::HashMap<String, super::super::sync_bundle::history_pack::Entry>,
        packs: std::collections::HashMap<String, Vec<u8>>,
        files: std::collections::HashMap<String, Vec<u8>>,
        blocks: std::collections::HashMap<String, Vec<u8>>,
        vectors: std::collections::HashMap<String, Vec<u8>>,
        chain: Vec<(String, Vec<u8>)>,
        checkpoint: Option<(String, Vec<u8>)>,
    }

    pub struct Remote {
        account: String,
        location: String,
        dataset: String,
        state: Mutex<State>,
    }

    impl Remote {
        pub fn new(dataset: &str) -> Self {
            Self {
                account: String::new(),
                location: String::new(),
                dataset: dataset.into(),
                state: Mutex::default(),
            }
        }
        pub fn at(dataset: &str, account: &str, location: &str) -> Self {
            Self {
                account: account.into(),
                location: location.into(),
                ..Self::new(dataset)
            }
        }
        pub fn compact(
            &self,
            dataset: &str,
            expected: Option<&str>,
        ) -> Result<serde_json::Value, ()> {
            use super::super::sync_bundle::history_pack::{Decoded, Entry, build};
            use sha2::{Digest, Sha256};
            let mut s = self.access(dataset, Fault::Fetch).map_err(|_| ())?;
            let chain: Vec<_> = s
                .chain
                .iter()
                .enumerate()
                .filter(|(_, (_, data))| !data.is_empty())
                .map(|(i, (_, data))| Entry {
                    id: (i + 1).to_string(),
                    hash: format!("{:x}", Sha256::digest(data)),
                    size: data.len(),
                    pack: None,
                    offset: None,
                })
                .collect();
            let Some(c) = build(&chain, |e| {
                Ok(s.chain[e.id.parse::<usize>().unwrap() - 1].1.clone())
            })
            .map_err(|_| ())?
            else {
                return Err(());
            };
            let hash = c.entries[0].pack.clone().ok_or(())?;
            let token = format!(
                "{:x}",
                Sha256::digest(
                    serde_json::to_vec(&(&self.location, dataset, s.chain.len(), &c.entries))
                        .map_err(|_| ())?
                )
            );
            let preview = serde_json::json!({"token":token,"before":c.before,"after":c.after,"count":c.entries.len()});
            if let Some(proof) = expected {
                if proof != token || c.after >= c.before {
                    return Err(());
                }
                let decoded = Decoded::open(&c.bytes, &hash).map_err(|_| ())?;
                for e in &c.entries {
                    decoded.bundle(e).map_err(|_| ())?;
                }
                s.packs.insert(hash, c.bytes);
                for e in c.entries {
                    let i = e.id.parse::<usize>().unwrap() - 1;
                    s.packed.insert(e.id.clone(), e);
                    s.chain[i].1 = Vec::new();
                }
            }
            Ok(preview)
        }
        pub fn publish(&self, at: String, raw: Vec<u8>) {
            self.state.lock().unwrap().checkpoint = Some((at, raw));
        }
        pub fn fail_once(&self, fault: Fault) {
            self.state.lock().unwrap().fault = Some(fault);
        }
        fn access(
            &self,
            dataset: &str,
            fault: Fault,
        ) -> Result<std::sync::MutexGuard<'_, State>, &'static str> {
            if dataset != self.dataset {
                return Err("wrong dataset");
            }
            let mut state = self.state.lock().unwrap();
            if state.fault == Some(fault) {
                state.fault = None;
                return Err("injected failure");
            }
            Ok(state)
        }
    }

    impl super::super::sync_bundle::manager::Site for Remote {
        fn identity(&self) -> Result<(&str, &str), super::super::sync_bundle::Error> {
            Ok((&self.account, &self.location))
        }
        fn ready(&self) -> bool {
            !self.account.is_empty() && !self.location.is_empty()
        }
    }

    impl Objects for Remote {
        fn has_file(&self, dataset: &str, key: &str) -> Result<bool, ()> {
            Ok(self
                .access(dataset, Fault::Object)
                .map_err(|_| ())?
                .files
                .contains_key(key))
        }
        fn file(&self, dataset: &str, key: &str, bytes: Option<&[u8]>) -> Result<Vec<u8>, ()> {
            let mut s = self.access(dataset, Fault::Object).map_err(|_| ())?;
            if let Some(data) = bytes {
                s.files.entry(key.into()).or_insert_with(|| data.to_vec());
                return Ok(Vec::new());
            }
            s.files.get(key).cloned().ok_or(())
        }
        fn publish_checkpoint(&self, dataset: &str, head: &str, data: &[u8]) -> Result<(), ()> {
            let mut s = self.access(dataset, Fault::Commit).map_err(|_| ())?;
            if s.chain.is_empty()
                || head != s.chain.len().to_string()
                || data.len() > 32 * 1024 * 1024
            {
                return Err(());
            }
            s.checkpoint = Some((head.into(), data.to_vec()));
            Ok(())
        }
    }
    impl Vectors for Remote {
        fn check(&self, dataset: &str, keys: &[&str]) -> Result<Option<Vec<bool>>, ()> {
            let s = self.access(dataset, Fault::Object).map_err(|_| ())?;
            Ok(Some(
                keys.iter().map(|k| s.vectors.contains_key(*k)).collect(),
            ))
        }
        fn object(&self, dataset: &str, key: &str, bytes: Option<&[u8]>) -> Result<Vec<u8>, ()> {
            let mut s = self.access(dataset, Fault::Object).map_err(|_| ())?;
            if let Some(data) = bytes {
                s.vectors.insert(key.into(), data.to_vec());
            }
            s.vectors.get(key).cloned().ok_or(())
        }
    }

    impl Provider for Remote {
        fn bootstrap_part(&self, ds:&str, key:&str, bytes:Option<&[u8]>) -> Result<Option<Vec<u8>>,super::ObjectError> {
            let mut s=self.access(ds,Fault::Object).map_err(|_|super::ObjectError::Transport)?;
            if let Some(b)=bytes {s.blocks.entry(key.into()).or_insert_with(||b.to_vec());}
            Ok(s.blocks.get(key).cloned())
        }
        type Error = &'static str;
        fn window(
            &self,
            _: &str,
            base: Option<&str>,
            empty: bool,
            head: &str,
        ) -> Result<Option<Window>, Self::Error> {
            let state = self.state.lock().unwrap();
            let checkpoint = if empty {
                state.checkpoint.clone()
            } else {
                None
            };
            let start = checkpoint
                .as_ref()
                .map(|c| c.0.as_str())
                .or(base)
                .unwrap_or("0")
                .parse::<usize>()
                .unwrap();
            let end = (start + 128).min(head.parse::<usize>().unwrap());
            Ok(Some(Window {
                through: end.to_string(),
                checkpoint,
            }))
        }
        fn head(&self, dataset: &str) -> Result<Option<String>, Self::Error> {
            let s = self.access(dataset, Fault::Head)?;
            Ok(s.chain.last().map(|_| s.chain.len().to_string()))
        }
        fn fetch(&self, dataset: &str, cursor: &str) -> Result<Vec<u8>, Self::Error> {
            let s = self.access(dataset, Fault::Fetch)?;
            if let Some(e) = s.packed.get(cursor) {
                let hash = e.pack.as_ref().ok_or("missing hash")?;
                let data = s.packs.get(hash).ok_or("missing pack")?;
                let decoded = super::super::sync_bundle::history_pack::Decoded::open(data, hash)
                    .map_err(|_| "corrupt")?;
                return decoded.bundle(e).map(|b| b.to_vec()).map_err(|_| "invalid");
            }
            s.chain
                .iter()
                .enumerate()
                .find(|(i, _)| (i + 1).to_string() == cursor)
                .map(|(_, (_, bytes))| bytes.clone())
                .ok_or("unknown cursor")
        }
        fn commit(
            &self,
            dataset: &str,
            expected: Option<&str>,
            id: &str,
            sealed: &[u8],
        ) -> Result<Commit, Self::Error> {
            let mut s = self.access(dataset, Fault::Commit)?;
            let head = s.chain.last().map(|_| s.chain.len().to_string());
            if head.as_deref() != expected {
                return Ok(Commit::StaleHead);
            }
            if s.chain.iter().any(|(key, _)| key == id) {
                return Err("duplicate bundle");
            }
            s.chain.push((id.into(), sealed.to_vec()));
            if s.fault == Some(Fault::LostReply) {
                s.fault = None;
                return Err("lost response");
            }
            Ok(Commit::Accepted {
                cursor: s.chain.len().to_string(),
            })
        }
        fn receipt(&self, dataset: &str, id: &str) -> Result<Receipt, Self::Error> {
            let s = self.access(dataset, Fault::Receipt)?;
            Ok(match s.chain.iter().position(|(key, _)| key == id) {
                Some(i) => Receipt::Committed {
                    cursor: (i + 1).to_string(),
                },
                None => Receipt::Unconfirmed,
            })
        }
    }
}

#[test]
fn sync_competing_writers_and_late_receipt() {
    let remote = fake::Remote::new("ds");
    check_competing_writers(&remote, &remote, |head, bytes| {
        remote.fail_once(fake::Fault::LostReply);
        assert!(remote.commit("ds", Some(head), "lost", bytes).is_err());
    });
}

// Two clients for the same empty test dataset. Discard or fault the reply
// after publication, then recover from the other client after head moves.
#[cfg(test)]
pub(crate) fn check_competing_writers<P: Provider + Sync>(
    left: &P,
    right: &P,
    lose_reply: impl FnOnce(&str, &[u8]),
) where
    P::Error: std::fmt::Debug,
{
    fn payload(id: &str, parent: Option<&str>) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "datasetId":"ds","bundleId":id,"parentCursor":parent,"operations":["test"]
        }))
        .unwrap()
    }
    let race = |parent: Option<&str>, a: &str, b: &str| {
        let barrier = std::sync::Barrier::new(2);
        let submit = |client: &P, id: &str| {
            let bytes = payload(id, parent);
            barrier.wait();
            client.commit("ds", parent, id, &bytes).unwrap()
        };
        let (cursor, winner, loser) = std::thread::scope(|scope| {
            let first = scope.spawn(|| submit(left, a));
            let second = submit(right, b);
            match (first.join().unwrap(), second) {
                (Commit::Accepted { cursor }, Commit::StaleHead) => (cursor, a, b),
                (Commit::StaleHead, Commit::Accepted { cursor }) => (cursor, b, a),
                _ => panic!("expected one winner"),
            }
        });
        for client in [left, right] {
            assert_eq!(client.head("ds").unwrap().as_ref(), Some(&cursor));
            assert_eq!(
                client.fetch("ds", &cursor).unwrap(),
                payload(winner, parent)
            );
            assert!(matches!(
                client.receipt("ds", loser).unwrap(),
                Receipt::Unconfirmed
            ));
        }
        cursor
    };
    let head = race(None, "a", "b");
    let bytes = payload("lost", Some(&head));
    lose_reply(&head, &bytes);
    let accepted = right.head("ds").unwrap().unwrap();
    assert_ne!(accepted, head);
    race(Some(&accepted), "c", "d");
    assert!(
        matches!(right.receipt("ds","lost").unwrap(),Receipt::Committed{cursor} if cursor==accepted)
    );
    assert_eq!(right.fetch("ds", &accepted).unwrap(), bytes);
    assert!(matches!(
        right.receipt("ds", "orphan").unwrap(),
        Receipt::Unconfirmed
    ));
}
