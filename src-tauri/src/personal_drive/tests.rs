use super::api::{Request, Response};
use super::*;
use crate::local_db::sync_provider::check_competing_writers;
use reqwest::Method;
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{Arc, Barrier, Mutex},
};

#[derive(Default)]
struct Store {
    files: HashMap<String, Vec<u8>>,
    lose_reply: bool,
    status: Option<u16>,
    labels: HashMap<String, String>,
    writes: usize,
    requests: usize,
    descriptions: HashMap<String, String>,
    partial_listing: bool,
    no_checksum: bool,
}
#[derive(Clone, Default)]
pub(crate) struct Mock {
    store: Arc<Mutex<Store>>,
    other_account: bool,
    race: Option<Arc<Barrier>>,
}
fn reply(status: u16, body: Vec<u8>) -> Result<Response> {
    Ok(Response {
        status,
        body,
        location: None,
    })
}
fn metadata(v: Value) -> Result<Response> {
    reply(200, v.to_string().into_bytes())
}
fn read(store: &Store, id: &str) -> Result<Response> {
    match store.files.get(id) {
        Some(data) => reply(200, data.clone()),
        None => reply(404, vec![]),
    }
}
impl Transport for Mock {
    fn account(&self) -> &str {
        if self.other_account { "other" } else { "test" }
    }
    fn send(&self, r: Request<'_>) -> Result<Response> {
        let path = r.url.path();
        let host = r.url.host_str().unwrap();
        assert_eq!(r.bearer, host != "session.files.1drv.com");
        let mut store = self.store.lock().unwrap();
        store.requests += 1;
        if let Some(code) = store.status.take() {
            return reply(code, vec![]);
        }
        let mut label = None;
        let (id, data) = match (host, r.method) {
            ("www.googleapis.com", Method::DELETE) => {
                let id = path.strip_prefix("/drive/v3/files/").unwrap();
                assert!(store.files.remove(id).is_some());
                store.labels.remove(id);
                return reply(204, vec![]);
            }
            ("www.googleapis.com", Method::GET) => {
                if path == "/drive/v3/files" {
                    let q = r.url.query_pairs().find(|(k, _)| k == "q").unwrap().1;
                    let prefix = q.starts_with("trashed = false and (");
                    if prefix || q == "trashed = false and name contains 'impeller-'" {
                        let files=store.labels.iter().filter_map(|(id,name)|{
                            if prefix && !q.contains(&format!("name = '{name}'")) { return None; }
                            let bytes=store.files.get(id)?;
                            let mut file=json!({"id":id,"name":name,"description":store.descriptions.get(id)});
                            if !store.no_checksum{file["sha256Checksum"]=json!(format!("{:x}",Sha256::digest(bytes)));}
                            Some(file)
                        }).collect::<Vec<_>>();
                        return metadata(
                            json!({"files":files,"incompleteSearch":store.partial_listing}),
                        );
                    }
                    let files: Vec<_> = store
                        .labels
                        .iter()
                        .filter(|(_, name)| q == format!("trashed = false and name = '{name}'"))
                        .map(|(id, _)| json!({"id":id}))
                        .collect();
                    return metadata(json!({"files":files,"incompleteSearch":false}));
                }
                if path == "/drive/v3/files/generateIds" {
                    assert_eq!(r.url.query(), Some("count=1&space=appDataFolder"));
                    return metadata(json!({"ids":[uuid::Uuid::new_v4().to_string()]}));
                }
                assert_eq!(r.url.query(), Some("alt=media"));
                return read(&store, path.strip_prefix("/drive/v3/files/").unwrap());
            }
            ("www.googleapis.com", Method::POST) => {
                assert_eq!(path, "/upload/drive/v3/files");
                assert_eq!(r.url.query(), Some("uploadType=multipart"));
                let b = r
                    .content_type
                    .as_ref()
                    .unwrap()
                    .strip_prefix("multipart/related; boundary=")
                    .unwrap();
                let body = r
                    .body
                    .strip_prefix(
                        format!("--{b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n")
                            .as_bytes(),
                    )
                    .unwrap();
                let pos = body.iter().position(|&v| v == 13).unwrap();
                let v: Value = serde_json::from_slice(&body[..pos]).unwrap();
                assert_eq!(v["parents"], json!(["appDataFolder"]));
                let data = body[pos..]
                    .strip_prefix(
                        format!("\r\n--{b}\r\nContent-Type: application/octet-stream\r\n\r\n")
                            .as_bytes(),
                    )
                    .unwrap()
                    .strip_suffix(format!("\r\n--{b}--\r\n").as_bytes())
                    .unwrap();
                if let Some(index) = v["description"].as_str() {
                    store
                        .descriptions
                        .insert(v["id"].as_str().unwrap().to_owned(), index.to_owned());
                }
                label = Some(v["name"].as_str().unwrap().to_owned());
                (v["id"].as_str().unwrap().to_owned(), data)
            }
            ("graph.microsoft.com", method) => {
                let (id, action) = path
                    .strip_prefix("/v1.0/me/drive/special/approot:/impeller-")
                    .unwrap()
                    .split_once(".bin:/")
                    .unwrap();
                if method == Method::GET {
                    assert_eq!(action, "content");
                    if !store.files.contains_key(id) {
                        return reply(404, vec![]);
                    }
                    return Ok(Response {
                        status: 302,
                        location: Some(format!("https://session.files.1drv.com/{id}")),
                        body: vec![],
                    });
                }
                assert_eq!(method, Method::POST);
                assert_eq!(action, "createUploadSession");
                let v: Value = serde_json::from_slice(r.body).unwrap();
                assert_eq!(v["item"]["@microsoft.graph.conflictBehavior"], "fail");
                assert_eq!(v["item"]["name"], format!("impeller-{id}.bin"));
                return metadata(
                    json!({"uploadUrl":format!("https://session.files.1drv.com/{id}")}),
                );
            }
            ("session.files.1drv.com", Method::GET) => return read(&store, &path[1..]),
            ("session.files.1drv.com", Method::PUT) => {
                assert_eq!(
                    r.range,
                    Some(format!("bytes 0-{}/{}", r.body.len() - 1, r.body.len()))
                );
                (path[1..].to_owned(), r.body)
            }
            _ => panic!("unexpected route"),
        };
        if let Some(barrier) = &self.race {
            if !store.lose_reply {
                drop(store);
                barrier.wait();
                store = self.store.lock().unwrap();
            }
        }
        if store.files.contains_key(&id) {
            return reply(409, vec![]);
        }
        if let Some(name) = label {
            store.labels.insert(id.clone(), name);
        }
        store.files.insert(id, data.to_vec());
        store.writes += 1;
        if std::mem::take(&mut store.lose_reply) {
            return Err(Error::Unknown);
        }
        reply(201, vec![])
    }
}

fn drive(backend: Backend, transport: Mock, binding: &Binding, ds: &str) -> Drive<Mock> {
    Drive {
        backend,
        transport,
        pin: Continuity::open(rusqlite::Connection::open_in_memory().unwrap()).unwrap(),
        index: Mutex::default(),
        staged: Mutex::default(),
        dataset: ds.into(),
        binding: binding.clone(),
    }
}
fn contract(backend: Backend) {
    let mut t = Mock::default();
    let binding = Binding::reserve(backend, &t).unwrap();
    let first = drive(backend, t.clone(), &binding, "ds");
    assert_eq!(first.head("ds"), Err(Error::Invalid));
    first.initialize().unwrap();
    t.race = Some(Arc::new(Barrier::new(2)));
    let open = |transport| drive(backend, transport, &binding, "ds");
    let a = open(t.clone());
    let b = open(t.clone());
    check_competing_writers(&a, &b, |head, bytes| {
        t.store.lock().unwrap().lose_reply = true;
        assert!(matches!(
            a.commit("ds", Some(head), "lost", bytes),
            Err(Error::Unknown)
        ));
    });
    assert_eq!(t.store.lock().unwrap().writes, 4);
    let reopened = open(t.clone());
    assert!(matches!(
        reopened.receipt("ds", "lost"),
        Ok(Receipt::Committed { .. })
    ));
    assert_eq!(open(Mock::default()).head("ds"), Err(Error::Invalid));
    assert_eq!(reopened.head("other"), Err(Error::Invalid));
    for (code, error) in [
        (401, Error::Authorization),
        (403, Error::Authorization),
        (429, Error::Retry),
        (503, Error::Retry),
    ] {
        t.store.lock().unwrap().status = Some(code);
        assert_eq!(reopened.head("ds"), Err(error));
    }
    t.store
        .lock()
        .unwrap()
        .files
        .get_mut(&binding.first)
        .unwrap()[0] ^= 1;
    assert_eq!(reopened.head("ds"), Err(Error::Invalid));
}
#[test]
fn sync_drive_google() {
    contract(Backend::Google)
}
#[test]
fn sync_drive_onedrive() {
    contract(Backend::OneDrive)
}

#[test]
fn sync_drive_sqlite_restore() {
    use crate::local_db::{
        LocalStore,
        files::{cloud_fixture, cloud_snapshot},
        sync_bundle::{download, transfer},
        sync_provider::Objects,
    };
    let tmp = std::env::temp_dir().join(format!("impeller-drive-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&tmp).unwrap();
    for backend in [Backend::Google, Backend::OneDrive] {
        let dir = tmp.join(format!("{backend:?}"));
        let target = dir.join("restore");
        std::fs::create_dir_all(&target).unwrap();
        let source = cloud_fixture(&dir.join("source.sqlite"));
        let ds = source.sync_identity().unwrap();
        let transport = Mock::default();
        let binding = Binding::reserve(backend, &transport).unwrap();
        let open = || drive(backend, transport.clone(), &binding, &ds);
        open().initialize().unwrap();
        let sender = open();
        for f in source.active_files().unwrap() {
            let bytes = source.transfer_file(&f, None).unwrap();
            assert!(sender.file(&ds, &f.key(), Some(b"corrupt")).is_err());
            sender.file(&ds, &f.key(), Some(&bytes)).unwrap();
            assert_eq!(sender.file(&ds, &f.key(), None).unwrap(), bytes);
            assert!(!open().has_file(&ds, &f.key()).unwrap());
        }
        let transfer::Outcome::Uploaded(n) = transfer::upload(&source, "test", &sender).unwrap()
        else {
            panic!()
        };
        let receiver = open();
        let head = receiver.head(&ds).unwrap().unwrap();
        let replay = LocalStore::open(&target.join("replay.sqlite")).unwrap();
        assert_eq!(
            download::download(&replay, "test", &receiver, &ds, None).unwrap(),
            n
        );
        assert_eq!(cloud_snapshot(&replay), cloud_snapshot(&source));
        let snapshot = download::build_checkpoint(&receiver, &ds, &head).unwrap();
        assert!(sender.publish_checkpoint(&ds, "wrong", &snapshot).is_err());
        sender.publish_checkpoint(&ds, &head, &snapshot).unwrap();
        assert!(receiver.window(&ds, None, true, &head).unwrap().is_some());
        assert!(receiver.window(&ds, None, false, &head).unwrap().is_none());
        let restored = LocalStore::open(&target.join("target.sqlite")).unwrap();
        assert_eq!(
            download::download(&restored, "test", &receiver, &ds, None).unwrap(),
            serde_json::from_slice::<Value>(&snapshot).unwrap()["rows"]
                .as_array()
                .unwrap()
                .len()
        );
        assert_eq!(
            download::cursor(&restored, "test", &ds).unwrap(),
            Some(head)
        );
        assert_eq!(cloud_snapshot(&restored), cloud_snapshot(&source));
        let files = restored.active_files().unwrap();
        assert_eq!(files.len(), 1);
        for f in files {
            assert!(receiver.has_file(&ds, &f.key()).unwrap());
            let bytes = receiver.file(&ds, &f.key(), None).unwrap();
            restored.transfer_file(&f, Some(&bytes)).unwrap();
            assert_eq!(
                restored.transfer_file(&f, None).unwrap(),
                b"fixture file bytes"
            );
        }
        assert_eq!(
            transfer::upload(&restored, "test", &receiver).unwrap(),
            transfer::Outcome::Empty
        );
    }
    std::fs::remove_dir_all(tmp).unwrap();
}

#[test]
fn sync_drive_pairing() {
    for backend in [Backend::Google, Backend::OneDrive] {
        let mut t = Mock::default();
        let mut binding = Binding::reserve(backend, &t).unwrap();
        t.race = Some(Arc::new(Barrier::new(2)));
        let create = || drive(backend, t.clone(), &binding, "ds").initialize();
        std::thread::scope(|s| {
            let first = s.spawn(create);
            create().unwrap();
            first.join().unwrap().unwrap();
        });
        t.race = None;
        assert_eq!(t.store.lock().unwrap().writes, 1);
        let site = drive(backend, t.clone(), &binding, "ds");
        assert_eq!(site.head("ds"), Ok(None));
        assert_eq!(
            drive(backend, t.clone(), &binding, "wrong").initialize(),
            Err(Error::Invalid)
        );
        let wrong = Mock {
            other_account: true,
            ..t.clone()
        };
        assert_eq!(
            drive(backend, wrong, &binding, "ds").head("ds"),
            Err(Error::Authorization)
        );
        binding.first = "replacement".into();
        assert_eq!(
            drive(backend, t.clone(), &binding, "ds").initialize(),
            Err(Error::Invalid)
        );
        t.store.lock().unwrap().files.clear();
        assert_eq!(site.head("ds"), Err(Error::Invalid));
        assert_eq!(t.store.lock().unwrap().writes, 1);
    }
}

fn memory_pin() -> Continuity {
    Continuity::open(rusqlite::Connection::open_in_memory().unwrap()).unwrap()
}
#[test]
fn sync_drive_independent_devices() {
    let mut t = Mock::default();
    t.race = Some(Arc::new(Barrier::new(2)));
    let open = || Drive::connect(Backend::OneDrive, t.clone(), "ds", true, memory_pin()).unwrap();
    std::thread::scope(|s| {
        let a = s.spawn(open);
        let b = open();
        assert_eq!(a.join().unwrap().binding.first, b.binding.first);
    });
    assert_eq!(t.store.lock().unwrap().writes, 1);
}
#[test]
fn sync_drive_reinstall_and_rollback() {
    for backend in [Backend::Google, Backend::OneDrive] {
        let t = Mock::default();
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let disk = || Continuity::open(rusqlite::Connection::open(&path).unwrap()).unwrap();
        let marker = (backend == Backend::Google).then(|| backend.reserve(&t).unwrap());
        let open = |create, pin| {
            Drive::open_root(backend, t.clone(), "ds", create, marker.as_deref(), pin)
        };
        assert!(open(false, memory_pin()).is_err());
        let a = open(true, disk()).unwrap();
        let bundle =
            br#"{"datasetId":"ds","bundleId":"a","parentCursor":null,"operations":["test"]}"#;
        assert!(matches!(
            a.commit("ds", None, "a", bundle),
            Ok(Commit::Accepted { .. })
        ));
        let b = open(false, memory_pin()).unwrap();
        assert_eq!(a.binding.marker, b.binding.marker);
        assert_eq!(b.fetch("ds", "a").unwrap(), bundle);
        drop(a);
        let key = b.binding.first.clone();
        let old = t.store.lock().unwrap().files.remove(&key).unwrap();
        assert!(open(false, disk()).is_err());
        assert!(b.before_apply().is_err());
        let (h, _) = decode(&old).unwrap();
        let changed = encode(
            &h,
            String::from_utf8_lossy(bundle)
                .replace("test", "evil")
                .as_bytes(),
        )
        .unwrap();
        t.store.lock().unwrap().files.insert(key.clone(), changed);
        assert!(open(false, disk()).is_err());
        t.store.lock().unwrap().files.insert(key, old);
        assert!(open(false, disk()).is_ok());
        if backend == Backend::Google {
            let mut store = t.store.lock().unwrap();
            let label = store.labels[&b.binding.marker].clone();
            store.labels.insert("duplicate".into(), label);
            drop(store);
            assert_eq!(b.head("ds"), Err(Error::Conflict));
        }
        t.store.lock().unwrap().files.clear();
        t.store.lock().unwrap().labels.clear();
        assert!(open(true, disk()).is_err());
        std::fs::remove_file(path).unwrap();
    }
}
#[test]
fn sync_drive_google_concurrent_creation_blocks_ambiguous_root() {
    let t = Mock {
        race: Some(Arc::new(Barrier::new(2))),
        ..Mock::default()
    };
    let backend = Backend::Google;
    assert!(matches!(
        Drive::connect(backend, t.clone(), "ds", true, memory_pin()),
        Err(Error::Conflict)
    ));
    let marker = backend.reserve(&t).unwrap();
    let open =
        || Drive::open_root(backend, t.clone(), "ds", true, Some(&marker), memory_pin()).unwrap();
    std::thread::scope(|s| {
        let a = s.spawn(open);
        let b = open();
        assert_eq!(a.join().unwrap().binding.first, b.binding.first);
    });
    assert_eq!(t.store.lock().unwrap().writes, 1);
    assert!(matches!(
        Drive::open_root(backend, t.clone(), "ds", true, Some("wrong"), memory_pin()),
        Err(Error::Conflict)
    ));
    assert_eq!(
        Drive::connect(backend, t.clone(), "ds", false, memory_pin())
            .unwrap()
            .binding
            .marker,
        marker
    );
}
#[test]
fn sync_drive_missing_staged_attachment() {
    use crate::local_db::sync_provider::Objects;
    for backend in [Backend::Google, Backend::OneDrive] {
        let t = Mock::default();
        let marker = (backend == Backend::Google).then(|| backend.reserve(&t).unwrap());
        let d = Drive::open_root(
            backend,
            t.clone(),
            "ds",
            true,
            marker.as_deref(),
            memory_pin(),
        )
        .unwrap();
        let key = format!("file/{:x}", Sha256::digest(b"bytes"));
        let index = d.upload_index("ds").unwrap();
        assert!(!index.contains(&key));
        assert_eq!(index.transfer(&key, Some(b"bytes")).unwrap(), b"bytes");
        let slot = d.staged.lock().unwrap()[&key].clone();
        t.store.lock().unwrap().files.remove(&slot);
        let bundle =
            br#"{"datasetId":"ds","bundleId":"a","parentCursor":null,"operations":["test"]}"#;
        assert!(d.commit("ds", None, "a", bundle).is_err());
        assert_eq!(d.head("ds"), Ok(None));
        let retry =
            Drive::open_root(backend, t, "ds", false, marker.as_deref(), memory_pin()).unwrap();
        retry.file("ds", &key, Some(b"bytes")).unwrap();
        retry.commit("ds", None, "a", bundle).unwrap();
        let index = retry.upload_index("ds").unwrap();
        assert!(index.contains(&key));
        assert_eq!(index.transfer(&key, None).unwrap(), b"bytes");
    }
}

#[test]
fn sync_drive_derived() {
    use crate::local_db::sync_provider::Vectors;
    for backend in [Backend::Google, Backend::OneDrive] {
        let t = Mock::default();
        let marker = (backend == Backend::Google).then(|| backend.reserve(&t).unwrap());
        let d = Drive::open_root(
            backend,
            t.clone(),
            "ds",
            true,
            marker.as_deref(),
            memory_pin(),
        )
        .unwrap();
        assert_eq!(d.check("ds", &["k"]).unwrap(), Some(vec![false]));
        d.object("ds", "k", Some(b"synthetic")).unwrap();
        assert_eq!(d.object("ds", "k", None).unwrap(), b"synthetic");
        assert!(d.object("wrong", "k", None).is_err());
        assert!(d.object("ds", "k", Some(b"other")).is_err());
        let bytes=serde_json::to_vec(&json!({"datasetId":"ds","bundleId":"a","parentCursor":null,"operations":["test".repeat(2048)]})).unwrap();
        d.commit("ds", None, "a", &bytes).unwrap();
        let (proof, _) = d.preview("ds").unwrap().unwrap();
        assert!(d.archive("ds", "wrong").is_err());
        d.archive("ds", &proof).unwrap();
        assert_eq!(d.fetch("ds", "a").unwrap(), bytes);
    }
}

impl wire::Wire for Mock {
    fn execute(&self, r: reqwest::Request, limit: usize) -> Result<Response> {
        let header = |name: &str| {
            r.headers()
                .get(name)
                .map(|h| h.to_str().unwrap().to_string())
        };
        let auth = header("authorization");
        if let Some(value) = &auth {
            assert_eq!(value, "Bearer fake")
        }
        let response = self.send(Request {
            method: r.method().clone(),
            url: r.url().clone(),
            bearer: auth.is_some(),
            range: header("content-range"),
            content_type: header("content-type"),
            body: r.body().map(|b| b.as_bytes().unwrap()).unwrap_or_default(),
        })?;
        assert!(response.body.len() <= limit);
        Ok(response)
    }
}
#[test]
fn sync_drive_session_provider() {
    for backend in [Backend::Google, Backend::OneDrive] {
        let t = Mock::default();
        let marker = (backend == Backend::Google).then(|| backend.reserve(&t).unwrap());
        let session = || wire::Session {
            backend,
            wire: t.clone(),
            identity: "test".into(),
            access: "fake".into(),
        };
        let a = session()
            .open_site("ds", true, marker.as_deref(), memory_pin())
            .unwrap();
        let bytes =
            br#"{"datasetId":"ds","bundleId":"x","parentCursor":null,"operations":["test"]}"#;
        assert!(matches!(
            a.commit("ds", None, "x", bytes),
            Ok(Commit::Accepted { .. })
        ));
        let b = session()
            .open_site("ds", false, None, memory_pin())
            .unwrap();
        assert_eq!(b.fetch("ds", "x").unwrap(), bytes);
    }
}

fn google_pack_site(t: &Mock, ds: &str) -> Drive<Mock> {
    let marker = Backend::Google.reserve(t).unwrap();
    Drive::open_root(
        Backend::Google,
        t.clone(),
        ds,
        true,
        Some(&marker),
        memory_pin(),
    )
    .unwrap()
}
#[test]
fn sync_drive_bootstrap_and_restore() {
    use crate::local_db::{LocalStore,sync_bundle::{bootstrap,download,manager,transfer},sync_provider::fake::Remote};
    let blank=||LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let db=blank();
    let ds=db.sync_identity().unwrap();
    let origin=Remote::at(&ds,"user","a");
    manager::sample(&db).unwrap();
    transfer::upload(&db,"a",&origin).unwrap();
    let t=Mock::default();
    let d=google_pack_site(&t,&ds);
    assert_eq!(bootstrap::initialize(&db,&ds,"b",&d).unwrap(),Some(2));
    let copy=blank();
    assert_eq!(download::download(&copy,"b",&d,&ds,None).unwrap(),2);
    assert_eq!(download::download(&copy,"b",&d,&ds,None).unwrap(),0);
}
#[test]
fn sync_drive_pack_roundtrip_and_request_budget() {
    use crate::local_db::sync_provider::Vectors;
    let t = Mock::default();
    let d = google_pack_site(&t, "ds");
    let labels: Vec<_> = (0..64).map(|i| d.vector_label(&format!("k{i}"))).collect();
    let wanted = labels.iter().cloned().collect();
    let mut batch = vector_pack::Batch::default();
    for (i, label) in labels.iter().enumerate() {
        batch.push(label.clone(), &[i as u8; 220]).unwrap();
    }
    assert!(!batch.fits(220));
    assert!(!vector_pack::Batch::default().fits(1024 * 1024 + 1));
    let count = || t.store.lock().unwrap().requests;
    let start = count();
    for i in 0..64 {
        d.object("ds", &format!("k{i}"), Some(&[i as u8; 220]))
            .unwrap();
    }
    let single = count() - start;
    let old = d.vector_catalog("ds", &wanted).unwrap();
    assert!(old.legacy(old.find(&labels[0]).unwrap()));
    assert!(old.matches_legacy(old.find(&labels[0]).unwrap(), &[0; 220]));
    assert_eq!(
        d.read_vectors(&old, old.find(&labels[0]).unwrap()).unwrap()[&labels[0]],
        vec![0; 220]
    );
    let start = count();
    d.vector_catalog("ds", &wanted).unwrap();
    d.put_vectors(&batch).unwrap();
    let packed = count() - start;
    let start = count();
    let catalog = d.vector_catalog("ds", &wanted).unwrap();
    let again = count() - start;
    println!("64 entries: single={single}, pack including listing={packed}, repeat={again}");
    assert!(packed <= 10 && single > packed * 20 && again <= 4);
    let id = catalog.find(&labels[0]).unwrap();
    assert!(!catalog.legacy(id));
    let data = d.read_vectors(&catalog, id).unwrap();
    for (i, label) in labels.iter().enumerate() {
        assert_eq!(catalog.find(label), Some(id));
        assert_eq!(data[label], vec![i as u8; 220]);
    }
    assert!(d.vector_catalog("other", &wanted).is_err());
    t.store.lock().unwrap().no_checksum = true;
    assert!(d.vector_catalog("ds", &wanted).is_ok());
    t.store.lock().unwrap().partial_listing = true;
    assert!(d.vector_catalog("ds", &wanted).is_err());
    {
        let mut store = t.store.lock().unwrap();
        store.partial_listing = false;
        store.no_checksum = false;
        let slot = store.descriptions.keys().next().unwrap().clone();
        store.files.get_mut(&slot).unwrap()[8] ^= 1;
    }
    assert!(d.read_vectors(&catalog, id).is_err());
    assert!(d.vector_catalog("ds", &wanted).is_err());
}
#[tokio::test]
async fn sync_drive_vector_pack_resume_after_lost_response() {
    use crate::local_db::semantic::cache;
    let (a, b, _) = cache::tests::pair().await;
    let ds = a.sync_identity().unwrap();
    let t = Mock::default();
    let d = google_pack_site(&t, &ds);
    let sync = |store, upload| d.exchange_vectors(store, &ds, upload, |_, _, _| true);
    let before = t.store.lock().unwrap().writes;
    assert!(d.exchange_vectors(&a, &ds, true, |_, _, _| false).1);
    assert_eq!(before, t.store.lock().unwrap().writes);
    t.store.lock().unwrap().lose_reply = true;
    assert!(sync(&a, true).1);
    let (report, failed) = sync(&a, true);
    assert!(!failed && report.contains("略過 1 篇"), "{report}");
    assert_eq!(before + 1, t.store.lock().unwrap().writes);
    let (report, failed) = sync(&b, false);
    assert!(!failed && report.contains("重用 1 篇"), "{report}");
    assert_eq!(cache::pending(&b).unwrap(), 0);
}

#[test]
fn sync_drive_manual_queue_resume_and_lost_reply() {
    use crate::local_db::{
        LocalStore, SyncSettings,
        sync_bundle::{
            manager,
            transfer::{Outcome, UploadQueue},
        },
    };
    let db = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let ds = db.sync_identity().unwrap();
    let endpoint = format!("google:{}", "a".repeat(64));
    db.save_cloud(
        None,
        "drive",
        &SyncSettings {
            origin: endpoint.clone(),
            dataset: ds.clone(),
            vectors: false,
            acceleration: false,
            last_sync: None,
        },
    )
    .unwrap();
    let t = Mock::default();
    let d = google_pack_site(&t, &ds);
    for _ in 0..270 {
        manager::sample(&db).unwrap();
    }
    let capture = || UploadQueue::capture(&db, &ds, &endpoint).unwrap();
    let mut queue = capture();
    let before = t.store.lock().unwrap().writes;
    assert_eq!(queue.len(), 540);
    assert_eq!(queue.next(&db, &d, false).unwrap(), Outcome::Uploaded(256));
    // Ending a manual run between batches keeps only verified progress.
    drop(queue);
    let mut queue = capture();
    assert_eq!(queue.len(), 284);
    t.store.lock().unwrap().status = Some(503);
    assert!(queue.next(&db, &d, false).is_err());
    assert_eq!(capture().len(), 284);
    t.store.lock().unwrap().lose_reply = true;
    assert_eq!(queue.next(&db, &d, false).unwrap(), Outcome::Uploaded(256));
    assert_eq!(queue.next(&db, &d, false).unwrap(), Outcome::Uploaded(28));
    assert_eq!(capture().len(), 0);
    assert_eq!(t.store.lock().unwrap().writes, before + 3);
}

#[test]
fn sync_drive_history_budget() {
    let t = Mock::default();
    let d = google_pack_site(&t, "ds");
    let mut parent = None;
    for i in 0..32 {
        let id = format!("b{i}");
        let raw = serde_json::to_vec(&json!({"bundleId":id,"datasetId":"ds","parentCursor":parent,"operations":[1]})).unwrap();
        d.commit("ds", parent.as_deref(), &id, &raw).unwrap();
        parent = Some(id);
    }
    t.store.lock().unwrap().requests = 0;
    assert_eq!(d.head("ds").unwrap(), parent);
    for i in 0..32 {
        d.fetch("ds", &format!("b{i}")).unwrap();
    }
    d.before_apply().unwrap();
    let requests = t.store.lock().unwrap().requests;
    assert_eq!(d.probe_index("ds"), Ok(()));
    assert!(matches!(d.receipt("ds", "b31"), Ok(Receipt::Committed { .. })));
    assert_eq!(t.store.lock().unwrap().requests, requests);
    assert!(requests <= 40);
    // Drop the in-memory index and reopen using the device-local continuity DB.
    let marker = d.binding.marker.clone();
    let d = Drive::open_root(Backend::Google, t.clone(), "ds", false, Some(&marker), d.pin).unwrap();
    let start = t.store.lock().unwrap().requests;
    assert_eq!(d.head("ds").unwrap(), parent);
    assert_eq!(t.store.lock().unwrap().requests - start, 4);
    let raw = serde_json::to_vec(&json!({"bundleId":"added","datasetId":"ds","parentCursor":parent,"operations":[1]})).unwrap();
    let other = drive(Backend::Google, t.clone(), &d.binding, "ds");
    other.commit("ds", parent.as_deref(), "added", &raw).unwrap();
    let start = t.store.lock().unwrap().requests;
    let parent = Some("added".to_owned());
    assert_eq!(d.head("ds").unwrap(), parent);
    assert_eq!(t.store.lock().unwrap().requests - start, 5);
    t.store.lock().unwrap().partial_listing = true;
    assert_eq!(d.head("ds"), Err(Error::Conflict));
    t.store.lock().unwrap().partial_listing = false;
    t.store.lock().unwrap().no_checksum = true;
    assert_eq!(d.head("ds").unwrap(), parent);
    t.store.lock().unwrap().no_checksum = false;
    t.store.lock().unwrap().files.get_mut(&d.binding.first).unwrap()[0] ^= 1;
    assert_eq!(d.fetch("ds", "b0"), Err(Error::Invalid));
    assert!(d.before_apply().is_err());
}

pub(crate) fn google_test_site(ds: &str) -> Drive<Mock> {
    google_pack_site(&Mock::default(), ds)
}

#[test]
fn sync_drive_cold_warm_and_incremental() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct Meter {
        inner: Mock,
        calls: AtomicUsize,
        sent: AtomicUsize,
        received: AtomicUsize,
    }
    impl Transport for Meter {
        fn account(&self) -> &str { self.inner.account() }
        fn send(&self, req: Request<'_>) -> Result<Response> {
            self.calls.fetch_add(1, Ordering::Relaxed);
            self.sent.fetch_add(req.body.len(), Ordering::Relaxed);
            std::thread::sleep(std::time::Duration::from_millis(2));
            let reply = self.inner.send(req)?;
            self.received.fetch_add(reply.body.len(), Ordering::Relaxed);
            Ok(reply)
        }
    }
    let t = Mock::default();
    let writer = google_pack_site(&t, "ds");
    let append = |i: usize| {
        let parent = i.checked_sub(1).map(|n| format!("b{n}"));
        let id = format!("b{i}");
        let raw = serde_json::to_vec(&json!({"bundleId":id,"datasetId":"ds","parentCursor":parent,"operations":["x".repeat(16384)]})).unwrap();
        writer.commit("ds", parent.as_deref(), &id, &raw).unwrap();
    };
    for i in 0..32 { append(i); }
    let path = std::env::temp_dir().join(format!("drive-{}.sqlite", uuid::Uuid::new_v4()));
    let open = || Drive {
        backend: Backend::Google, binding: writer.binding.clone(), dataset: "ds".into(),
        transport: Meter { inner: t.clone(), calls: Default::default(), sent: Default::default(), received: Default::default() },
        pin: Continuity::open(rusqlite::Connection::open(&path).unwrap()).unwrap(),
        index: Mutex::default(), staged: Mutex::default(),
    };
    for (stage, expected, count) in [("cold", "b31", 35), ("warm", "b31", 4), ("increment", "b32", 5)] {
        if stage == "increment" { append(32); }
        let d = open();
        let start = std::time::Instant::now();
        assert_eq!(d.head("ds").unwrap().as_deref(), Some(expected));
        let m = &d.transport;
        assert_eq!(m.calls.load(Ordering::Relaxed), count);
        eprintln!("{stage}: {count} requests, {:?}, sent={} received={} body bytes, sidecar={} bytes",
            start.elapsed(), m.sent.load(Ordering::Relaxed), m.received.load(Ordering::Relaxed),
            std::fs::metadata(&path).unwrap().len());
    }
    rusqlite::Connection::open(&path).unwrap().execute("UPDATE drive_prefix SET data=x'00'", []).unwrap();
    let d = open();
    assert_eq!(d.head("ds").unwrap().as_deref(), Some("b32"));
    assert_eq!(d.transport.calls.load(Ordering::Relaxed), 36);
    drop(d);
    std::fs::remove_file(path).unwrap();
}
