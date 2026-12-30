use super::{LocalStore, worker::Worker};
use crate::local_db::semantic::cache;

use crate::local_db::sync_provider::Vectors as Remote;
impl Remote for Worker {
    fn check(&self, dataset: &str, keys: &[&str]) -> Result<Option<Vec<bool>>, ()> {
        if let Some(d) = &self.drive {
            self.progress.phase("檢查語意向量", None, true)?;
            return d
                .check(dataset, keys)
                .map_err(|_| self.progress.fail("drive"));
        }
        let body = serde_json::to_vec(keys).map_err(|_| ())?;
        self.request("vectors/check", dataset, None, Some((&body, None)))?
            .map(|data| serde_json::from_slice(&data).map_err(|_| ()))
            .transpose()
    }
    fn object(&self, dataset: &str, key: &str, bytes: Option<&[u8]>) -> Result<Vec<u8>, ()> {
        if let Some(d) = &self.drive {
            self.progress.phase("傳輸語意向量", None, true)?;
            return d
                .object(dataset, key, bytes)
                .map_err(|_| self.progress.fail("drive"));
        }
        self.request(
            "vectors/object",
            dataset,
            Some(key),
            bytes.map(|b| (b, None)),
        )?
        .ok_or(())
    }
}

pub(super) fn exchange(
    store: &LocalStore,
    worker: &Worker,
    dataset: &str,
    upload: bool,
) -> (String, bool) {
    let p = &worker.progress;
    let Some(d) = &worker.drive else {
        return (run(store, worker, dataset, upload), false);
    };
    if p.phase("準備語意向量", None, true).is_err() {
        return (String::new(), true);
    }
    let result = if d.uses_vector_packs() {
        p.begin_vectors();
        let mut previous = "";
        let result = d.exchange_vectors(store, dataset, upload, |phase, n, total| {
            if p.drive_stopped() {
                return false;
            }
            if previous != phase {
                if p.phase(phase, None, true).is_err() {
                    return false;
                }
                previous = phase;
            }
            p.item(Some((n, total, "語意向量".into())));
            true
        });
        if p.end_vectors() {
            (
                "已停止本站向量同步，保留已完成的資料。下次手動同步會重新核對向量包。".into(),
                true,
            )
        } else {
            result
        }
    } else {
        (
            run_with_progress(store, worker, dataset, upload, Some(p)),
            false,
        )
    };
    p.item(None);
    result
}

pub(crate) fn run(store: &LocalStore, remote: &impl Remote, dataset: &str, upload: bool) -> String {
    run_with_progress(store, remote, dataset, upload, None)
}
fn run_with_progress(
    store: &LocalStore,
    remote: &impl Remote,
    dataset: &str,
    upload: bool,
    progress: Option<&super::progress::Progress>,
) -> String {
    let Ok(items) = cache::candidates(store, upload) else {
        return "向量清單讀取失敗。".into();
    };
    let (mut done, mut skipped, mut failed) = (0, 0, 0);
    let mut warning = "";
    'batches: for batch in items.chunks(32) {
        if let Some(p) = progress {
            p.item(Some((done + skipped, items.len(), "語意向量".into())));
        }
        let keys: Vec<_> = batch.iter().map(|item| item.key.as_str()).collect();
        let exists = match remote.check(dataset, &keys) {
            Ok(Some(flags)) if flags.len() == batch.len() => flags,
            Ok(None) => {
                warning = "伺服器尚未支援向量共享。";
                break;
            }
            _ => {
                warning = "向量查詢失敗，可再次同步。";
                break;
            }
        };
        for (item, exists) in batch.iter().zip(exists) {
            if let Some(p) = progress {
                p.item(Some((done + skipped, items.len(), "語意向量".into())));
            }
            if exists == upload {
                skipped += 1;
                continue;
            }
            let bytes = if upload {
                match cache::export(store, item) {
                    Ok(bytes) => Some(bytes),
                    Err(_) => {
                        failed += 1;
                        continue;
                    }
                }
            } else {
                None
            };
            let Ok(data) = remote.object(dataset, &item.key, bytes.as_deref()) else {
                failed += 1;
                warning = "向量傳輸中斷，可再次同步。";
                break 'batches;
            };
            if upload {
                done += 1
            } else {
                match cache::import(store, item, &data) {
                    Ok(true) => done += 1,
                    Ok(false) => skipped += 1,
                    Err(_) => failed += 1,
                }
            }
        }
    }
    let action = if upload { "上傳" } else { "重用" };
    let remaining = items.len() - done - skipped - failed;
    let pending = cache::pending(store)
        .map(|n| n.to_string())
        .unwrap_or_else(|_| "未知".into());
    format!(
        "向量{action} {done} 篇，略過 {skipped} 篇，失敗 {failed} 篇，未處理 {remaining} 篇，待建立 {pending} 篇。{warning}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    #[derive(Default)]
    struct Fake {
        object: RefCell<Option<(String, Vec<u8>)>>,
        interrupt: Cell<bool>,
    }

    impl Remote for Fake {
        fn check(&self, _: &str, keys: &[&str]) -> Result<Option<Vec<bool>>, ()> {
            Ok(Some(
                keys.iter()
                    .map(|key| self.object.borrow().as_ref().is_some_and(|(k, _)| k == key))
                    .collect(),
            ))
        }
        fn object(&self, _: &str, key: &str, bytes: Option<&[u8]>) -> Result<Vec<u8>, ()> {
            if self.interrupt.replace(false) {
                return Err(());
            }
            if let Some(bytes) = bytes {
                assert!(
                    self.object
                        .replace(Some((key.into(), bytes.to_vec())))
                        .is_none()
                );
                Ok(vec![])
            } else {
                Ok(self.object.borrow().as_ref().unwrap().1.clone())
            }
        }
    }

    #[tokio::test]
    async fn vector_cache_resume() {
        let (a, b, _) = cache::tests::pair().await;
        let ds = a.sync_identity().unwrap();
        let sites = ["A", "B"]
            .map(|name| crate::local_db::sync_provider::fake::Remote::at(&ds, "user", name));
        for site in &sites {
            assert!(run(&a, site, &ds, true).contains("上傳 1 篇"));
            assert!(run(&a, site, &ds, true).contains("略過 1 篇"));
            assert!(site.check("wrong", &[]).is_err());
        }
        let remote = Fake::default();
        let dataset = a.sync_identity().unwrap();
        assert!(run(&a, &remote, &dataset, true).contains("上傳 1 篇"));
        assert!(run(&a, &remote, &dataset, true).contains("略過 1 篇"));
        remote.interrupt.set(true);
        assert!(run(&b, &remote, &dataset, false).contains("中斷"));
        assert_eq!(cache::pending(&b).unwrap(), 1);
        assert!(run(&b, &remote, &dataset, false).contains("重用 1 篇"));
        assert_eq!(cache::pending(&b).unwrap(), 0);
    }
}
