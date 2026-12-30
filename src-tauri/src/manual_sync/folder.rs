//! A dedicated exchange archive, never the application's live database.
//! Publish a fully initialized file without replacing a concurrent creator.
//! SQLite's rollback journal serializes compare-and-append and pack retirement.
use super::*;
use crate::local_db::sync_bundle::history_pack::{self, Decoded, Entry};
use reqwest::Url;
use rusqlite::{
    Connection, Error::InvalidQuery as Bad, OpenFlags, OptionalExtension, Result,
    TransactionBehavior, params,
};
use std::path::{Path, PathBuf};

const FILE: &str = "Impeller.sync";
fn hash(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}
fn path(dir: &Path) -> Result<PathBuf> {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let Some(Component::Prefix(prefix)) = dir.components().next() else {
            return Err(Bad);
        };
        let Prefix::Disk(letter) = prefix.kind() else {
            return Err(Bad);
        };
        let root = [letter as u16, 58, 92, 0];
        if !matches!(
            unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(root.as_ptr()) },
            2 | 3
        ) {
            return Err(Bad);
        }
    }
    if !cfg!(windows) || !dir.is_absolute() || !dir.is_dir() {
        return Err(Bad);
    }
    let canonical = dir.canonicalize().map_err(|_| Bad)?;
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let Some(Component::Prefix(prefix)) = canonical.components().next() else {
            return Err(Bad);
        };
        let Prefix::VerbatimDisk(letter) = prefix.kind() else {
            return Err(Bad);
        };
        let root = [letter as u16, 58, 92, 0];
        if !matches!(
            unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(root.as_ptr()) },
            2 | 3
        ) {
            return Err(Bad);
        }
    }
    Ok(canonical.join(FILE))
}
fn open(file: &Path) -> Result<Connection> {
    if !file.symlink_metadata().map_err(|_| Bad)?.is_file()
        || file.canonicalize().map_err(|_| Bad)? != file
    {
        return Err(Bad);
    }
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;")?;
    if db.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))? != "delete" {
        return Err(Bad);
    }
    Ok(db)
}
fn identity(db: &Connection, dataset: &str) -> Result<String> {
    db.query_row(
        "SELECT location FROM archive WHERE version=1 AND dataset=? AND length(location)=64",
        [dataset],
        |r| r.get(0),
    )
}
pub(super) fn enroll(dir: &Path, dataset: &str) -> Result<String> {
    let file = path(dir)?;
    if !file.try_exists().map_err(|_| Bad)? {
        let tmp = file.with_extension(uuid::Uuid::new_v4().to_string());
        std::fs::File::create_new(&tmp).map_err(|_| Bad)?;
        let result = (|| -> Result<()> {
            let db = open(&tmp)?;
            db.execute_batch("BEGIN IMMEDIATE;
 CREATE TABLE archive(version INTEGER,dataset TEXT,location TEXT,baseline TEXT);
 CREATE TABLE chain(seq INTEGER PRIMARY KEY,id TEXT UNIQUE,digest TEXT,size INTEGER,ops INTEGER,pack TEXT,off INTEGER);
 CREATE TABLE objects(kind TEXT,id TEXT,digest TEXT,data BLOB,PRIMARY KEY(kind,id));")?;
            db.execute(
                "INSERT INTO archive VALUES(1,?,?,NULL)",
                params![dataset, hash(uuid::Uuid::new_v4().as_bytes())],
            )?;
            db.execute_batch("COMMIT")?;
            drop(db);
            match std::fs::hard_link(&tmp, &file) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
                _ => Err(Bad),
            }
        })();
        let _ = std::fs::remove_file(tmp);
        result?;
    }
    let location = identity(&open(&file)?, dataset)?;
    if !location.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(Bad);
    }
    let mut url = Url::from_file_path(file).map_err(|_| Bad)?;
    url.set_fragment(Some(&location));
    Ok(url.into())
}
fn put(db: &Connection, kind: &str, id: &str, data: &[u8]) -> Result<()> {
    let digest = hash(data);
    if kind=="bootstrap/object" && (digest!=id || data.len()>2<<20) {return Err(Bad)}
    if kind == "files/object" && id.rsplit('/').next() != Some(&digest) {
        return Err(Bad);
    }
    db.execute(
        "INSERT OR IGNORE INTO objects VALUES(?,?,?,?)",
        params![kind, id, digest, data],
    )?;
    if get(db, kind, id)? != data {
        return Err(Bad);
    }
    Ok(())
}
fn get(db: &Connection, kind: &str, id: &str) -> Result<Vec<u8>> {
    let max = match kind {
        "files/object" => 30_000_000,
        "bootstrap/object" => 2 << 20,
        "vectors/object" => 1 << 20,
        "checkpoint" => 32 << 20,
        "pack" => 4 << 20,
        _ => 64 << 20,
    };
    let (digest, data): (String, Vec<u8>) = db.query_row(
        "SELECT digest,data FROM objects WHERE kind=? AND id=? AND length(data)<=?",
        params![kind, id, max],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if hash(&data) != digest {
        return Err(Bad);
    }
    Ok(data)
}
fn entry(r: &rusqlite::Row<'_>) -> Result<Entry> {
    Ok(Entry {
        id: r.get(0)?,
        hash: r.get(1)?,
        size: r.get(2)?,
        pack: r.get(3)?,
        offset: r.get(4)?,
    })
}
fn fetch(db: &Connection, e: &Entry) -> Result<Vec<u8>> {
    if let Some(pack) = &e.pack {
        return Ok(Decoded::open(&get(db, "pack", pack)?, pack)
            .map_err(|_| Bad)?
            .bundle(e)
            .map_err(|_| Bad)?
            .to_vec());
    }
    let data = get(db, "bundle", &e.id)?;
    if hash(&data) != e.hash || data.len() != e.size {
        return Err(Bad);
    }
    Ok(data)
}
fn plan(db: &Connection) -> Result<Vec<Entry>> {
    db.prepare("SELECT id,digest,size,pack,off FROM chain WHERE pack IS NULL AND size<=4194304 ORDER BY seq LIMIT 24")?.query_map([],entry)?.collect()
}
pub(super) fn request(
    url: &Url,
    op: &str,
    dataset: &str,
    key: Option<&str>,
    body: Option<(&[u8], Option<&str>)>,
) -> Result<Option<Vec<u8>>> {
    let file = url.to_file_path().map_err(|_| Bad)?;
    let file = path(file.parent().ok_or(Bad)?)?;
    let mut conn = open(&file)?;
    let db = conn.transaction_with_behavior(if body.is_some() || op == "files/delete" {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    })?;
    let location = identity(&db, dataset)?;
    if url.fragment() != Some(&location) {
        return Err(Bad);
    }
    let head: Option<String> = db
        .query_row("SELECT id FROM chain ORDER BY seq DESC LIMIT 1", [], |r| {
            r.get(0)
        })
        .optional()?;
    let id = key.unwrap_or_default();
    let present = |kind: &str, k: &str| {
        db.prepare("SELECT 1 FROM objects WHERE kind=? AND id=?")?
            .exists([kind, k])
    };
    let reply = match op {
        "head" => json!({"cursor":head,"locationId":location,"protocol":2,"localPacks":1}),
        "receipt" | "pack-receipt" | "raw" | "fetch" => {
            let e = db
                .query_row(
                    "SELECT id,digest,size,pack,off FROM chain WHERE id=?",
                    [id],
                    entry,
                )
                .optional()?;
            match op {
                "receipt" => json!({"cursor":e.map(|v|v.id)}),
                "pack-receipt" => json!({"pack":e.ok_or(Bad)?.pack}),
                _ => return Ok(Some(fetch(&db, &e.ok_or(Bad)?)?)),
            }
        }
        "commit" => {
            let (data, parent) = body.ok_or(Bad)?;
            if head.as_deref() != parent {
                return Ok(None);
            }
            let value: Value = serde_json::from_slice(data).map_err(|_| Bad)?;
            let count = value["operations"].as_array().ok_or(Bad)?.len();
            if value["datasetId"] != dataset
                || value["bundleId"] != id
                || value.get("parentCursor") != Some(&json!(parent))
                || !(1..=16384).contains(&count)
            {
                return Err(Bad);
            }
            put(&db, "bundle", id, data)?;
            db.execute(
                "INSERT INTO chain(id,digest,size,ops) VALUES(?,?,?,?)",
                params![id, hash(data), data.len(), count],
            )?;
            json!({"cursor":id})
        }
        "window" | "window-all" => {
            let baseline: Option<String> = if key.is_none() && op == "window" {
                db.query_row("SELECT baseline FROM archive", [], |r| r.get(0))?
            } else {
                None
            };
            let start = baseline.as_deref().or(key);
            let seq: i64 = match start {
                Some(k) => db.query_row("SELECT seq FROM chain WHERE id=?", [k], |r| r.get(0))?,
                None => 0,
            };
            let mut through = start.map(str::to_owned);
            let mut left = 64usize << 20;
            let mut ops = 16384usize;
            let mut q =
                db.prepare("SELECT id,size,ops FROM chain WHERE seq>? ORDER BY seq LIMIT 64")?;
            let mut rows = q.query([seq])?;
            while let Some(row) = rows.next()? {
                let Some(rest) = left.checked_sub(row.get(1)?) else {
                    break;
                };
                let Some(remaining) = ops.checked_sub(row.get(2)?) else {
                    break;
                };
                ops = remaining;
                left = rest;
                through = Some(row.get(0)?);
            }
            json!({"head":head,"baseline":baseline,"through":through})
        }
        "checkpoint" => {
            let Some((bytes, _)) = body else {
                return Ok(Some(get(&db, op, id)?));
            };
            if head.as_deref() != key {
                return Err(Bad);
            }
            put(&db, op, id, bytes)?;
            db.execute("UPDATE archive SET baseline=?", [id])?;
            json!({"cursor":id,"hash":hash(bytes)})
        }
        "files/check" => json!({"present":present("files/object",id)?}),
        "files/delete" => {
            db.execute(
                "DELETE FROM objects WHERE kind='files/object' AND id=?",
                [id],
            )?;
            json!({})
        }
        "vectors/check" => {
            let keys: Vec<String> = serde_json::from_slice(body.ok_or(Bad)?.0).map_err(|_| Bad)?;
            json!(
                keys.iter()
                    .map(|k| present("vectors/object", k))
                    .collect::<Result<Vec<_>>>()?
            )
        }
        "bootstrap/object" if body.is_none() && !present(op,id)? => return Ok(None),
        "bootstrap/object" | "files/object" | "vectors/object" => {
            let Some((data, _)) = body else {
                return Ok(Some(get(&db, op, id)?));
            };
            put(&db, op, id, data)?;
            json!({})
        }
        "pack-plan" | "pack-submit" => {
            let entries = plan(&db)?;
            let etag = hash(&serde_json::to_vec(&(&location, &head, &entries)).map_err(|_| Bad)?);
            if op == "pack-plan" {
                json!({"entries":entries,"etag":etag})
            } else {
                if etag != id {
                    return Err(Bad);
                }
                let c =
                    history_pack::build(&entries, |e| fetch(&db, e).map_err(|_| Error::Invalid))
                        .map_err(|_| Bad)?
                        .ok_or(Bad)?;
                if c.after >= c.before || body.ok_or(Bad)?.0 != c.bytes {
                    return Err(Bad);
                }
                let pack = hash(&c.bytes);
                put(&db, "pack", &pack, &c.bytes)?;
                for e in &c.entries {
                    db.execute(
                        "UPDATE chain SET pack=?,off=? WHERE id=?",
                        params![pack, e.offset, e.id],
                    )?;
                    let indexed = db.query_row(
                        "SELECT id,digest,size,pack,off FROM chain WHERE id=?",
                        [&e.id],
                        entry,
                    )?;
                    fetch(&db, &indexed)?;
                    db.execute("DELETE FROM objects WHERE kind='bundle' AND id=?", [&e.id])?;
                }
                json!({"count":c.entries.len(),"before":c.before,"after":c.after,"pack":pack})
            }
        }
        _ => return Err(Bad),
    };
    db.commit()?;
    Ok(Some(serde_json::to_vec(&reply).map_err(|_| Bad)?))
}

#[cfg(windows)]
pub(super) fn available(url: &Url) -> std::result::Result<u64, &'static str> {
    use std::os::windows::ffi::OsStrExt;
    let file = url.to_file_path().map_err(|_| "folder")?;
    let wide: Vec<u16> = file
        .parent()
        .ok_or("folder")?
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    let mut free = 0;
    if unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err("folder");
    }
    Ok(free)
}
#[cfg(not(windows))]
pub(super) fn available(_: &Url) -> std::result::Result<u64, &'static str> {
    Err("folder")
}

#[cfg(all(test, windows))]
#[test]
fn sync_folder_competition_recovery_and_integrity() {
    use std::sync::{Arc, Barrier};
    let root = std::env::temp_dir().join(format!("impeller-測試 {}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root).unwrap();
    fn payload(id: &str, parent: Option<&str>) -> Vec<u8> {
        serde_json::to_vec(&json!({"datasetId":"ds","bundleId":id,"parentCursor":parent,"operations":["a".repeat(2048)]})).unwrap()
    }
    let race = |parent: Option<&'static str>| {
        let barrier = Arc::new(Barrier::new(2));
        let handles = ["a", "b"].map(|s| {
            let dir = root.clone();
            let wait = barrier.clone();
            std::thread::spawn(move || {
                wait.wait();
                let origin = enroll(&dir, "ds").unwrap();
                let url = Url::parse(&origin).unwrap();
                let id = format!("{}{s}", parent.unwrap_or_default());
                let accepted = request(
                    &url,
                    "commit",
                    "ds",
                    Some(&id),
                    Some((&payload(&id, parent), parent)),
                )
                .unwrap()
                .is_some();
                (origin, id, accepted)
            })
        });
        let [a, b] = handles.map(|h| h.join().unwrap());
        assert_eq!(a.0, b.0);
        assert_ne!(a.2, b.2);
        if a.2 { a } else { b }
    };
    let (origin, first, _) = race(None);
    let url = Url::parse(&origin).unwrap();
    let (_, last, _) = race(Some(if first == "a" { "a" } else { "b" }));
    assert!(enroll(&root, "wrong").is_err());
    let call = |op: &str, id: Option<&str>, data: Option<&[u8]>| {
        request(&url, op, "ds", id, data.map(|b| (b, None)))
            .unwrap()
            .unwrap()
    };
    let value =
        |op: &str, id: Option<&str>| serde_json::from_slice::<Value>(&call(op, id, None)).unwrap();
    assert_eq!(value("receipt", Some(&first))["cursor"], first);
    let file = path(&root).unwrap();
    {
        let mut db = open(&file).unwrap();
        put(&db, "bundle", "orphan", b"x").unwrap();
        let tx = db.transaction().unwrap();
        tx.execute("DELETE FROM chain", []).unwrap();
    }
    assert_eq!(value("receipt", Some("orphan"))["cursor"], Value::Null);
    assert_eq!(value("head", None)["cursor"], last);
    call("vectors/object", Some("v"), Some(b"vector"));
    assert_eq!(call("vectors/object", Some("v"), None), b"vector");
    let plan = value("pack-plan", None);
    let tag = plan["etag"].as_str();
    let entries: Vec<Entry> = serde_json::from_value(plan["entries"].clone()).unwrap();
    let c = history_pack::build(&entries, |e| Ok(call("raw", Some(&e.id), None)))
        .unwrap()
        .unwrap();
    assert!(request(&url, "pack-submit", "ds", tag, Some((b"broken", None))).is_err());
    assert_eq!(call("raw", Some(&first), None), payload(&first, None));
    call("pack-submit", tag, Some(&c.bytes));
    assert_eq!(call("raw", Some(&last), None), payload(&last, Some(&first)));
    assert!(request(&url, "pack-submit", "ds", tag, Some((&c.bytes, None))).is_err());
    open(&file)
        .unwrap()
        .execute("UPDATE objects SET data=x'01' WHERE kind='pack'", [])
        .unwrap();
    assert!(request(&url, "raw", "ds", Some(&first), None).is_err());
    std::fs::rename(&file, root.join("old")).unwrap();
    assert!(request(&url, "head", "ds", None, None).is_err());
    assert_ne!(enroll(&root, "ds").unwrap(), origin);
    assert!(request(&url, "head", "ds", None, None).is_err());
    std::fs::remove_dir_all(root).unwrap();
}
