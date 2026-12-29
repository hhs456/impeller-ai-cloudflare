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

pub(crate) trait Provider {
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
        Head,
        Fetch,
        Commit,
        LostReply,
        Receipt,
    }

    #[derive(Default)]
    struct State {
        fault: Option<Fault>,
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

    impl Provider for Remote {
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
    let race = |parent: Option<&str>, a: &str, b: &str| {
        std::thread::scope(|scope| {
            let first = scope.spawn(|| remote.commit("ds", parent, a, b"one").unwrap());
            let second = scope.spawn(|| remote.commit("ds", parent, b, b"two").unwrap());
            match (first.join().unwrap(), second.join().unwrap()) {
                (Commit::Accepted { cursor }, Commit::StaleHead)
                | (Commit::StaleHead, Commit::Accepted { cursor }) => cursor,
                _ => panic!("expected one winner"),
            }
        })
    };
    let head = race(None, "a", "b");
    remote.fail_once(fake::Fault::LostReply);
    assert!(remote.commit("ds", Some(&head), "lost", b"reply").is_err());
    let accepted = remote.head("ds").unwrap().unwrap();
    race(Some(&accepted), "c", "d");
    assert!(
        matches!(remote.receipt("ds","lost").unwrap(),Receipt::Committed{cursor} if cursor==accepted)
    );
    assert!(matches!(
        remote.receipt("ds", "orphan").unwrap(),
        Receipt::Unconfirmed
    ));
}
