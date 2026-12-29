use super::{LocalStore, worker::Worker};
use crate::local_db::sync_provider::Objects;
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
        if !store.can_retire_file(&file)? {
            continue;
        }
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
    multi: bool,
) -> Result<u64, &'static str> {
    let mut bytes = 0u64;
    let files = if multi {
        store.active_files()?
    } else {
        store.pending_files()?
    };
    for file in files.into_iter().filter(|f| multi || f.state == "local") {
        if worker
            .has_file(dataset, &file.key())
            .map_err(|_| worker.progress.error())?
        {
            if multi {
                continue;
            }
            let bytes = worker
                .file(dataset, &file.key(), None)
                .map_err(|_| worker.progress.error())?;
            if bytes != store.transfer_file(&file, None).map_err(|_| "invalid")? {
                return Err("invalid");
            }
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
                worker.file(dataset, &key, Some(&b)).map_err(|_| error())?;
                if worker.file(dataset, &key, None).map_err(|_| error())? != b {
                    return Err("invalid");
                }
            }
            (false, "missing") => {
                let bytes = worker.file(dataset, &key, None).map_err(|_| error())?;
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

// Local file state alone cannot prove a second destination has the bytes.
pub(super) fn send_active(
    store: &LocalStore,
    worker: &Worker,
    dataset: &str,
    primary: bool,
) -> Result<usize, &'static str> {
    let mut sent = 0;
    let files = store.active_files()?;
    for (i, file) in files.iter().enumerate() {
        worker
            .progress
            .item(Some((i, files.len(), file.name.clone())));
        let key = file.key();
        let bytes = store.transfer_file(file, None).map_err(|_| "missingFile")?;
        if !worker
            .has_file(dataset, &key)
            .map_err(|_| worker.progress.error())?
        {
            sent += 1;
            worker
                .file(dataset, &key, Some(&bytes))
                .map_err(|_| worker.progress.error())?;
        }
        if worker
            .file(dataset, &key, None)
            .map_err(|_| worker.progress.error())?
            != bytes
        {
            return Err("invalid");
        }
        if primary && file.state == "local" {
            store.file_done(file)?;
        }
    }
    worker.progress.item(None);
    Ok(sent)
}
