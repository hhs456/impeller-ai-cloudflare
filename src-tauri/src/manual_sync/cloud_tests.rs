use super::*;
use crate::local_db::sync_provider::Provider;
use crate::local_db::{SyncSettings, sync_bundle::manager};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

// Exercise the production HTTP adapter without a WebView, OS keyring or external network.
struct Mock {
    origin: String,
    secret: String,
    requests: Arc<AtomicUsize>,
}
impl Mock {
    fn new(dataset: String, secret: &str, percent: u64) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(AtomicUsize::new(0));
        let count = requests.clone();
        let location = format!("{:x}", Sha256::digest(origin.as_bytes()));
        let auth = format!("authorization: Bearer {secret}");
        std::thread::spawn(move || {
            let mut head: Option<String> = None;
            let mut data = std::collections::HashMap::<String, Vec<u8>>::new();
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(4)))
                    .unwrap();
                let mut reader = BufReader::new(&stream);
                let mut lines = Vec::new();
                for line in reader.by_ref().lines() {
                    let line = line.unwrap();
                    if line.is_empty() {
                        break;
                    }
                    lines.push(line);
                }
                if lines.is_empty() {
                    break;
                }
                count.fetch_add(1, Ordering::SeqCst);
                let url = reqwest::Url::parse(&format!(
                    "http://localhost{}",
                    lines[0].split_whitespace().nth(1).unwrap()
                ))
                .unwrap();
                let query = url
                    .query_pairs()
                    .collect::<std::collections::HashMap<_, _>>();
                assert_eq!(query["dataset"], dataset);
                let id = query.get("id").map(|s| s.to_string()).unwrap_or_default();
                let len = lines
                    .iter()
                    .find_map(|l| {
                        l.to_lowercase()
                            .strip_prefix("content-length: ")?
                            .parse()
                            .ok()
                    })
                    .unwrap_or(0);
                let mut input = vec![0; len];
                reader.read_exact(&mut input).unwrap();
                let mut status = 200;
                let body = if !lines.contains(&auth) {
                    status = 403;
                    vec![]
                } else {
                    match url.path() {
                        "/files/check" => json!({"present":data.contains_key(&id)})
                            .to_string()
                            .into_bytes(),
                        "/files/object" if lines[0].starts_with("PUT ") => {
                            data.insert(id, input);
                            b"{}".to_vec()
                        }
                        "/files/object" => data[&id].clone(),
                        "/head" => {
                            json!({"cursor":head,"protocol":2,"localPacks":1,"locationId":location})
                                .to_string()
                                .into_bytes()
                        }
                        "/window" | "/window-all" => {
                            json!({"head":head,"through":head}).to_string().into_bytes()
                        }
                        "/usage" => json!({"used":0,"at":1,"percent":percent,"revision":1})
                            .to_string()
                            .into_bytes(),
                        "/receipt" => json!({"cursor":data.contains_key(&id).then_some(id)})
                            .to_string()
                            .into_bytes(),
                        "/fetch" | "/raw" => data[&id].clone(),
                        "/commit" => {
                            if query.get("parent").map(|s| s.as_ref()) != head.as_deref() {
                                status = 409;
                                vec![]
                            } else {
                                head = Some(id.clone());
                                data.insert(id, input);
                                // First response lost. Only the receipt and readback prove delivery.
                                if data.len() == 1 {
                                    continue;
                                }
                                json!({"cursor":head}).to_string().into_bytes()
                            }
                        }
                        other => panic!("unexpected request {other}"),
                    }
                };
                write!(stream,"HTTP/1.1 {status} OK\r\nConnection: close\r\nContent-Length: {}\r\nx-bundle-sha256: {:x}\r\n\r\n",body.len(),Sha256::digest(&body)).unwrap();
                stream.write_all(&body).unwrap();
            }
        });
        Self {
            origin,
            requests,
            secret: secret.into(),
        }
    }
    fn worker(&self) -> worker::Worker {
        worker::Worker {
            drive:None,
            origin: reqwest::Url::parse(&self.origin).unwrap(),
            client: reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(4))
                .build()
                .unwrap(),
            revision: 0,
            token: self.secret.clone(),
            progress: progress::Progress::start("local".into(), self.origin.clone()),
            upload: false,
            acceleration: true,
        }
    }
    fn add(&self, db: &LocalStore, ds: &str, accelerated: bool) -> String {
        let cfg = SyncSettings {
            origin: self.origin.clone(),
            dataset: ds.to_owned(),
            acceleration: accelerated,
            vectors: false,
            last_sync: None,
        };
        db.save_cloud(None, "fixture", &cfg).unwrap();
        assert!(db.save_cloud(None, "duplicate", &cfg).is_err());
        db.sync_connections()
            .unwrap()
            .into_iter()
            .find(|s| s.endpoint == self.origin)
            .unwrap()
            .connection_id
    }
    fn run(&self, db: &LocalStore, id: &str, upload: bool) -> Result<Value, &'static str> {
        let site = db
            .sync_connections()?
            .into_iter()
            .find(|s| s.connection_id == id)
            .unwrap();
        let config = db.cloud_config(id)?;
        let mut provider = self.worker();
        provider.acceleration = config.acceleration;
        transfer_site(
            db,
            provider,
            Confirmed {
                site_id: id.into(),
                name: site.name,
                primary: site.primary,
                upload,
                limit: db.storage_limit()?,
                pending_policy: false,
                decision: None,
                config,
            },
        )
    }
}
impl Drop for Mock {
    fn drop(&mut self) {
        if self.origin.starts_with("file:") {
            return;
        }
        let _ = std::net::TcpStream::connect(self.origin.trim_start_matches("http://"));
    }
}

#[test]
fn sync_cloud_two_workers() {
    let blank = || LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let db = blank();
    let ds = db.sync_identity().unwrap();
    let a = Mock::new(ds.clone(), "token_a", db.storage_limit().unwrap());
    let b = Mock::new(ds.clone(), "token_b", 17);
    assert_ne!(account(&a.origin, &ds), account(&b.origin, &ds));
    let aid = a.add(&db, &ds, true);
    manager::sample(&db).unwrap();
    assert_eq!(a.run(&db, &aid, true).unwrap()["count"], 2);
    let bid = b.add(&db, &ds, false);
    assert_eq!(db.forget_unused(&aid, true).unwrap_err(), "used");
    assert_eq!(
        a.worker().probe(&ds, Some((&db, &bid))).unwrap_err(),
        "alias"
    );
    assert_eq!(db.check_location(&aid, None).unwrap_err(), "location");
    assert_eq!(
        db.check_location(&aid, Some(&"b".repeat(64))).unwrap_err(),
        "location"
    );
    let mut wrong = b.worker();
    wrong.token = a.secret.clone();
    assert!(wrong.head(&ds).is_err());
    assert_eq!(b.run(&db, &bid, true).unwrap_err(), "replay");
    manager::initialize(&db, &aid, &a.worker()).unwrap();
    db.select_upload(&aid, false).unwrap();
    let before = a.requests.load(Ordering::SeqCst);
    assert_eq!(b.run(&db, &bid, true).unwrap()["count"], 2);
    assert_eq!(a.requests.load(Ordering::SeqCst), before);
    assert_eq!(b.run(&db, &bid, true).unwrap()["action"], "empty");
    assert!(db.cloud_config(&bid).unwrap().last_sync.is_some());
    assert_eq!(db.sync_settings().unwrap().unwrap().origin, a.origin);
    assert_eq!(db.policy_revision().unwrap(), 1);
    let sites =
        std::collections::HashMap::from([(aid.clone(), a.worker()), (bid.clone(), b.worker())]);
    let preview = manager::preview(&db, Some(&bid), &sites).unwrap();
    manager::switch(&db, &preview, &sites, |_| true).unwrap();
    assert_eq!(db.sync_settings().unwrap().unwrap().origin, b.origin);
    assert_eq!(db.policy_revision().unwrap(), 0);
    for (first, second) in [(&a, &b), (&b, &a)] {
        let target = blank();
        let id = first.add(&target, &ds, true);
        assert_eq!(first.run(&target, &id, false).unwrap()["received"], 2);
        let other = second.add(&target, &ds, false);
        assert_eq!(second.run(&target, &other, true).unwrap_err(), "download");
        assert_eq!(second.run(&target, &other, false).unwrap()["received"], 0);
        assert_eq!(
            manager::pending_count(&target, &target.sync_connections().unwrap()[1]).unwrap(),
            0
        );
    }
    manager::remove(&db, &aid).unwrap();
    assert!(db.cloud_config(&aid).is_err());
    let fresh = a.add(&db, &ds, false);
    assert_ne!(aid, fresh);
    assert!(download::cursor(&db, &a.origin, &ds).unwrap().is_none());
    assert_eq!(a.run(&db, &fresh, false).unwrap()["received"], 0);
}

#[test]
fn sync_cloud_stop_rules() {
    for code in ["conflict", "pending", "download", "invalid"] {
        let failure = json!({"kind":"failed","code":code});
        assert!(halt_batch(true, &failure));
        assert!(!halt_batch(false, &failure));
    }
    assert!(!halt_batch(
        true,
        &json!({"kind":"failed","code":"transport"})
    ));
    assert!(halt_batch(false, &json!({"kind":"cancelled"})));
}

#[test]
fn sync_cloud_history_chat_usage_and_files() {
    content_restore(false)
}
#[cfg(windows)]
#[test]
fn sync_folder_content_restore() {
    content_restore(true)
}
fn content_restore(folder: bool) {
    use crate::local_db::files::{cloud_fixture, cloud_snapshot};
    let root = std::env::temp_dir().join(format!("impeller-cloud-{}", uuid::Uuid::new_v4()));
    let file = |name: &str| {
        let dir = root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("fixture.sqlite")
    };
    let source = cloud_fixture(&file("source"));
    let ds = source.sync_identity().unwrap();
    let site = |label: &str, percent| {
        if !folder {
            return Mock::new(ds.clone(), label, percent);
        }
        let path = file(label);
        let origin = folder::enroll(path.parent().unwrap(), &ds).unwrap();
        Mock {
            origin,
            secret: String::new(),
            requests: Arc::new(AtomicUsize::new(0)),
        }
    };
    let a = site("first", source.storage_limit().unwrap());
    let b = site("second", 30);
    let first = a.add(&source, &ds, !folder);
    let second = b.add(&source, &ds, false);
    let expected = cloud_snapshot(&source);
    for (remote, id, label) in [(&a, first, "A"), (&b, second, "B")] {
        let result = remote.run(&source, &id, true).unwrap();
        assert_eq!(result["action"], "uploaded", "{result}");
        if folder {
            use crate::local_db::sync_provider::Objects;
            let mut w = remote.worker();
            w.acceleration = false;
            let head = w.head(&ds).unwrap().unwrap();
            let bytes = download::build_checkpoint(&w, &ds, &head).unwrap();
            w.publish_checkpoint(&ds, &head, &bytes).unwrap();
            assert!(
                w.window(&ds, None, true, &head)
                    .unwrap()
                    .unwrap()
                    .checkpoint
                    .is_some()
            );
        }
        let restored = LocalStore::open(&file(label)).unwrap();
        let target = remote.add(&restored, &ds, !folder && label == "A");
        let result = remote.run(&restored, &target, false).unwrap();
        assert_eq!(result["incomplete"], false, "{result}");
        assert_eq!(cloud_snapshot(&restored), expected);
        let files = restored.active_files().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(
            restored.transfer_file(&files[0], None).unwrap(),
            b"fixture file bytes"
        );
        let indexes = restored.request(
            &format!("/api/workspaces/{}/indexes", files[0].workspace),
            "GET",
            None,
        );
        assert_eq!(indexes.body["status"], "ready");
        assert_eq!(indexes.body["wiki"], indexes.body["noteTotal"]);
    }
    drop(source);
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn sync_folder_mixed_reopen_retry_switch() {
    let dir = std::env::temp_dir().join(format!("impeller-mixed-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let path = dir.join("local.sqlite");
    let db = LocalStore::open(&path).unwrap();
    let ds = db.sync_identity().unwrap();
    let a = Mock::new(ds.clone(), "test", db.storage_limit().unwrap());
    let b = Mock {
        origin: folder::enroll(&dir, &ds).unwrap(),
        secret: String::new(),
        requests: Arc::new(AtomicUsize::new(0)),
    };
    let aid = a.add(&db, &ds, true);
    let bid = b.add(&db, &ds, false);
    manager::sample(&db).unwrap();
    let archive = dir.join("Impeller.sync");
    let offline = dir.join("offline");
    std::fs::rename(&archive, &offline).unwrap();
    assert_eq!(a.run(&db, &aid, true).unwrap()["count"], 2);
    assert_eq!(b.run(&db, &bid, true).unwrap_err(), "folder");
    db.select_upload(&aid, false).unwrap();
    drop(db);
    std::fs::rename(&offline, &archive).unwrap();
    let db = LocalStore::open(&path).unwrap();
    let sites = db.sync_connections().unwrap();
    assert!(!sites[0].selected && sites[1].selected);
    assert_eq!(sites[1].provider, "folder");
    let before = a.requests.load(Ordering::SeqCst);
    assert_eq!(b.run(&db, &bid, true).unwrap()["count"], 2);
    assert_eq!(before, a.requests.load(Ordering::SeqCst));
    let remotes =
        std::collections::HashMap::from([(aid.clone(), a.worker()), (bid.clone(), b.worker())]);
    for next in [&bid, &aid] {
        let preview = manager::preview(&db, Some(next), &remotes).unwrap();
        manager::switch(&db, &preview, &remotes, |_| true).unwrap();
        assert_eq!(db.sync_connections().unwrap()[0].connection_id, *next);
    }
    manager::remove(&db, &bid).unwrap();
    assert!(archive.exists());
    drop(db);
    std::fs::remove_dir_all(dir).unwrap();
}

#[cfg(windows)]
#[test]
fn sync_folder_shared_writer_contract() {
    use crate::local_db::sync_provider::{Commit, check_competing_writers};
    let dir = std::env::temp_dir().join(format!("impeller-contract-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let client = || {
        Mock {
            origin: folder::enroll(&dir, "ds").unwrap(),
            secret: String::new(),
            requests: Arc::new(AtomicUsize::new(0)),
        }
        .worker()
    };
    let (left, right) = (client(), client());
    check_competing_writers(&left, &right, |head, bytes| {
        assert!(matches!(
            left.commit("ds", Some(head), "lost", bytes),
            Ok(Commit::Accepted { .. })
        ));
    });
    std::fs::remove_file(dir.join("Impeller.sync")).unwrap();
    std::fs::remove_dir(dir).unwrap();
}

#[test]
fn sync_cloud_manual_upload_drains_primary_and_backup() {
    let db=LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let ds=db.sync_identity().unwrap();
    let a=Mock::new(ds.clone(),"token_a",db.storage_limit().unwrap());
    let b=Mock::new(ds.clone(),"token_b",17);
    let aid=a.add(&db,&ds,true);
    let bid=b.add(&db,&ds,false);
    for _ in 0..1050{manager::sample(&db).unwrap();}
    for (remote,id) in [(&a,&aid),(&b,&bid)]{
        let result=remote.run(&db,id,true).unwrap();
        assert_eq!(result["count"],2100,"{result}");
        let sites=db.sync_connections().unwrap();
        let site=sites.iter().find(|s|&s.connection_id==id).unwrap();
        assert_eq!(manager::pending_count(&db,site).unwrap(),0);
    }
}

#[test]
fn sync_cloud_manual_queue_excludes_later_edits(){
    let db=LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let ds=db.sync_identity().unwrap();
    let a=Mock::new(ds.clone(),"token_a",db.storage_limit().unwrap());
    a.add(&db,&ds,true);
    for _ in 0..130{manager::sample(&db).unwrap();}
    let mut q=transfer::UploadQueue::capture(&db,&ds,&a.origin).unwrap();
    let worker=a.worker();
    assert_eq!(q.next(&db,&worker,false).unwrap(),transfer::Outcome::Uploaded(256));
    manager::sample(&db).unwrap();
    assert_eq!(q.next(&db,&worker,false).unwrap(),transfer::Outcome::Uploaded(4));
    assert_eq!(q.len(),0);
    assert_eq!(manager::pending_count(&db,&db.sync_connections().unwrap()[0]).unwrap(),2);
}
