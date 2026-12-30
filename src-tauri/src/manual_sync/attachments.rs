use super::{LocalStore, worker::Worker};
use crate::local_db::sync_provider::Objects;
use std::collections::HashSet;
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
) -> Result<(u64, HashSet<String>), &'static str> {
    let mut present = HashSet::new();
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
                present.insert(file.key());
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
    Ok((bytes, present))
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
    present: &HashSet<String>,
) -> Result<usize, &'static str> {
    let mut sent = 0;
    let files = store.active_files()?;
    for (i, file) in files.iter().enumerate() {
        worker
            .progress
            .item(Some((i, files.len(), file.name.clone())));
        let key = file.key();
        let bytes = store.transfer_file(file, None).map_err(|_| "missingFile")?;
        // Reuse the capacity pass only as a hint. Always verify the readback.
        if !present.contains(&key) {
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

pub(super) fn drive_upload(
    store: &LocalStore,
    worker: &Worker,
    dataset: &str,
    primary: bool,
    capacity: u64,
) -> Result<usize, &'static str> {
    let files = store.active_files()?;
    if files.is_empty() {
        return Ok(0);
    }
    let p = &worker.progress;
    let error = |_| if p.stopped() { "cancelled" } else { "drive" };
    p.phase("核對雲端附件清單", None, true).map_err(error)?;
    let index = worker
        .drive
        .as_ref()
        .ok_or("scope")?
        .upload_index(dataset)
        .map_err(error)?;
    let required = files
        .iter()
        .filter(|f| !index.contains(&f.key()))
        .try_fold(0u64, |n, f| n.checked_add(f.size).ok_or("capacity"))?;
    if required > capacity {
        return Err("capacity");
    }
    let mut sent = 0;
    for (i, file) in files.iter().enumerate() {
        let key = file.key();
        let exists = index.contains(&key);
        p.phase(
            if exists {
                "驗證雲端附件"
            } else {
                "上傳並驗證附件"
            },
            None,
            true,
        )
        .map_err(error)?;
        p.item(Some((i, files.len(), file.name.clone())));
        let bytes = store.transfer_file(file, None).map_err(|_| "missingFile")?;
        if index
            .transfer(&key, Some(bytes.as_slice()))
            .map_err(error)?
            != bytes
        {
            return Err("invalid");
        }
        if !exists {
            sent += 1
        }
        if primary && file.state == "local" {
            store.file_done(file)?;
        }
    }
    p.item(None);
    Ok(sent)
}
