use super::{LocalStore, worker::Worker};
pub(super) fn clean(
    store: &LocalStore,
    worker: &Worker,
    dataset: &str,
) -> Result<(), &'static str> {
    for file in store
        .pending_files()?
        .into_iter()
        .filter(|f| matches!(f.state.as_str(), "delete" | "orphan"))
    {
        store.transfer_file(&file, None).map_err(|_| "storage")?;
        worker
            .request("files/delete", dataset, Some(&file.key()), None)
            .map_err(|_| worker.progress.error())?
            .ok_or("transport")?;
        store.file_done(&file)?;
    }
    Ok(())
}
pub(super) fn required(
    store: &LocalStore,
    worker: &Worker,
    dataset: &str,
) -> Result<u64, &'static str> {
    let mut bytes = 0u64;
    for file in store
        .pending_files()?
        .into_iter()
        .filter(|f| f.state == "local")
    {
        let response = worker
            .request("files/check", dataset, Some(&file.key()), None)
            .map_err(|_| worker.progress.error())?
            .ok_or("transport")?;
        let value: serde_json::Value =
            serde_json::from_slice(&response).map_err(|_| "transport")?;
        if value["present"].as_bool().ok_or("transport")? {
            store.file_done(&file)?;
        } else {
            bytes = bytes.checked_add(file.size).ok_or("capacity")?;
        }
    }
    Ok(bytes)
}
pub(super) fn exchange(
    store: &LocalStore,
    worker: &Worker,
    dataset: &str,
    upload: bool,
) -> Result<usize, &'static str> {
    let files: Vec<_> = store
        .pending_files()?
        .into_iter()
        .filter(|f| {
            matches!(
                (upload, f.state.as_str()),
                (true, "local") | (false, "missing") | (_, "cleanup")
            )
        })
        .collect();
    let total = files.len();
    let mut n = 0;
    for f in files {
        worker.progress.item(Some((n, total, f.name.clone())));
        let key = f.key();
        let error = || worker.progress.error();
        match (upload, f.state.as_str()) {
            (true, "local") => {
                let b = store.transfer_file(&f, None).map_err(|_| "invalid")?;
                worker
                    .request("files/object", dataset, Some(&key), Some((&b, None)))
                    .map_err(|_| error())?
                    .ok_or("transport")?;
            }
            (false, "missing") => {
                let bytes = worker
                    .request("files/object", dataset, Some(&key), None)
                    .map_err(|_| error())?
                    .ok_or("transport")?;
                store
                    .transfer_file(&f, Some(&bytes))
                    .map_err(|_| "invalid")?;
            }
            (_, "cleanup") => {
                store.transfer_file(&f, None).map_err(|_| "storage")?;
            }
            _ => continue,
        }
        store.file_done(&f)?;
        n += 1;
    }
    worker.progress.item(None);
    Ok(n)
}
