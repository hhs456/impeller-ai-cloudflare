use super::*;
use crate::local_db::{
    sync_bundle::history_pack::{Entry, build},
    sync_provider::Provider,
};
use worker::Worker;

// Native, single-use preview. Even switching back to the same mode requires a new preview.
static PREVIEW: std::sync::Mutex<Option<(String, bool, String)>> = std::sync::Mutex::new(None);
pub(super) fn invalidate_preview() -> Result<(), &'static str> {
    *PREVIEW.lock().map_err(|_| "busy")? = None;
    Ok(())
}

pub(super) fn compact(
    worker: &Worker,
    dataset: &str,
    site: &str,
    token: &str,
) -> Result<Value, &'static str> {
    let previous = PREVIEW.lock().map_err(|_| "busy")?.take();
    if !token.is_empty() && previous != Some((site.into(), worker.acceleration, token.into())) {
        return Err("stalePack");
    }
    let result: Value = if let Some(d)=&worker.drive {
        match d.preview(dataset).map_err(|_|"drive")? {
            None if token.is_empty()=>json!({"count":0,"before":0,"after":0}),
            Some((proof,c)) if token.is_empty()=>json!({"count":c.entries.len(),"token":proof,"before":c.before,"after":c.after}),
            Some((proof,c)) if token==proof=>{d.archive(dataset,token).map_err(|_|"drive")?;json!({"count":c.entries.len(),"before":c.before,"after":c.after,"copyOnly":true})},
            _=>return Err("stalePack"),
        }
    } else if worker.acceleration {
        let bytes = worker
            .request(
                "compact",
                dataset,
                (!token.is_empty()).then_some(token),
                None,
            )
            .map_err(|_| worker.progress.error())?
            .ok_or("transport")?;
        serde_json::from_slice(&bytes).map_err(|_| "invalid")?
    } else {
        local(worker, dataset, token)?
    };
    if token.is_empty()
        && let Some(next) = result["token"].as_str()
    {
        *PREVIEW.lock().map_err(|_| "busy")? =
            Some((site.into(), worker.acceleration, next.into()));
    }
    Ok(result)
}

#[derive(serde::Deserialize)]
struct Plan {
    etag: String,
    entries: Vec<Entry>,
}
fn local(worker: &Worker, dataset: &str, token: &str) -> Result<Value, &'static str> {
    let bytes = worker
        .request("pack-plan", dataset, None, None)
        .map_err(|_| worker.progress.error())?
        .ok_or("transport")?;
    let plan: Plan = serde_json::from_slice(&bytes).map_err(|_| "invalid")?;
    let Some(candidate) = build(&plan.entries, |e| {
        worker.fetch(dataset, &e.id).map_err(|_| Error::Transport)
    })
    .map_err(|e| {
        if matches!(e, Error::Transport) {
            worker.progress.error()
        } else {
            status(e)
        }
    })?
    else {
        return if token.is_empty() {
            Ok(json!({"count":0,"before":0,"after":0}))
        } else {
            Err("stalePack")
        };
    };
    let pack = candidate.entries[0].pack.as_ref().ok_or("invalid")?;
    let proof = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(dataset, &plan.etag, pack)).map_err(|_| "invalid")?)
    );
    if token.is_empty() {
        return Ok(
            json!({"token":proof,"count":candidate.entries.len(),"before":candidate.before,"after":candidate.after}),
        );
    }
    if token != proof || candidate.after >= candidate.before {
        return Err("stalePack");
    }
    let reply = match worker.request(
        "pack-submit",
        dataset,
        Some(&plan.etag),
        Some((&candidate.bytes, None)),
    ) {
        Ok(Some(reply)) => reply,
        _ => {
            let failure = worker.progress.error();
            if !matches!(failure, "transport" | "timeout") || worker.progress.stopped() {
                return Err(failure);
            }
            // A stored object alone isn't a receipt. Verify the original cursors in the current or archived chain.
            for e in &candidate.entries {
                let raw = worker
                    .request("pack-receipt", dataset, Some(&e.id), None)
                    .map_err(|_| failure)?
                    .ok_or(failure)?;
                let receipt: Value = serde_json::from_slice(&raw).map_err(|_| failure)?;
                if receipt["pack"] != *pack {
                    return Err(failure);
                }
            }
            worker
                .fetch(dataset, &candidate.entries[0].id)
                .map_err(|_| failure)?;
            return Ok(
                json!({"count":candidate.entries.len(),"before":candidate.before,"after":candidate.after,"recovered":true}),
            );
        }
    };
    let ack: Value = serde_json::from_slice(&reply).map_err(|_| "invalid")?;
    if ack["count"] != candidate.entries.len()
        || ack["before"] != candidate.before
        || ack["after"] != candidate.after
        || ack["pack"] != *pack
    {
        return Err("invalid");
    }
    Ok(ack)
}

#[test]
fn sync_local_pack_lost_response_and_mode_switch() {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let mut worker = Worker {
        object_protocol: Default::default(),
        drive:None,
        origin: reqwest::Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap(),
        client: reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
        revision: 0,
        token: "synthetic".into(),
        progress: progress::Progress::start("pack".into(), "A".into()),
        upload: false,
        acceleration: true,
    };
    let raw = b"hello".repeat(500);
    let original = raw.clone();
    let server = std::thread::spawn(move || {
        let hash = format!("{:x}", Sha256::digest(&raw));
        let entry = Entry {
            id: "a".into(),
            size: raw.len(),
            hash: hash.clone(),
            pack: None,
            offset: None,
        };
        let plan = json!({"etag":"v1","entries":[entry]}).to_string();
        let candidate = build(&[entry], |_| Ok(raw.clone())).unwrap().unwrap();
        let meta = serde_json::to_string(&candidate.entries[0]).unwrap();
        let receipt = json!({"pack":candidate.entries[0].pack}).to_string();
        for path in [
            "fetch",
            "pack-plan",
            "raw",
            "pack-plan",
            "raw",
            "pack-submit",
            "pack-receipt",
            "packed",
            "fetch",
        ] {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(&mut socket);
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert!(reader.read_line(&mut headers).unwrap() > 0);
            }
            let route = if path == "packed" { "raw" } else { path };
            assert!(headers.contains(&format!(" /{route}?dataset=test")));
            let (body, extra) = match path {
                "pack-plan" => (plan.as_bytes(), String::new()),
                "pack-submit" => {
                    assert!(
                        headers
                            .to_ascii_lowercase()
                            .contains("x-source-version: v1")
                    );
                    let mut sent = vec![0; candidate.bytes.len()];
                    reader.read_exact(&mut sent).unwrap();
                    assert_eq!(sent, candidate.bytes);
                    continue;
                }
                "pack-receipt" => (receipt.as_bytes(), String::new()),
                "packed" => (
                    candidate.bytes.as_slice(),
                    format!("x-pack-entry: {meta}\r\n"),
                ),
                _ => (raw.as_slice(), format!("x-bundle-sha256: {hash}\r\n")),
            };
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n{extra}\r\n",
                body.len()
            )
            .unwrap();
            socket.write_all(body).unwrap();
        }
    });
    assert_eq!(worker.fetch("test", "a").unwrap(), original);
    worker.acceleration = false;
    let preview = compact(&worker, "test", "A", "").unwrap();
    let token = preview["token"].as_str().unwrap();
    assert_eq!(
        compact(&worker, "test", "A", token).unwrap()["recovered"],
        true
    );
    assert_eq!(compact(&worker, "test", "A", token), Err("stalePack"));
    worker.acceleration = true;
    assert_eq!(worker.fetch("test", "a").unwrap(), original);
    server.join().unwrap();
}
