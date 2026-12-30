//! Immutable Google Drive packs. No cursor or note data is changed by the index.
//! Names bind the root, ordered label list and Drive's SHA-256 of the bytes.
use super::*;
use std::collections::BTreeSet;

const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_ITEMS: usize = 64;
const MAX_ENTRY: usize = 1024 * 1024;
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn name(prefix: &str, index: &str, checksum: &str) -> String {
    format!(
        "{prefix}{}",
        digest(format!("{index}:{checksum}").as_bytes())
    )
}

#[derive(Default)]
pub(crate) struct Batch {
    items: Vec<String>,
    bytes: Vec<u8>,
}
impl Batch {
    pub(crate) fn len(&self) -> usize {
        self.items.len()
    }
    pub(crate) fn fits(&self, n: usize) -> bool {
        self.len() < MAX_ITEMS
            && n <= MAX_ENTRY
            && self.bytes.len() + n + 4 + if self.len() == 0 { 4 } else { 0 } <= MAX_BYTES
    }
    pub(crate) fn push(&mut self, label: String, data: &[u8]) -> Result<()> {
        if !hex(&label) || data.is_empty() || !self.fits(data.len()) || self.items.contains(&label)
        {
            return Err(Error::Limit);
        }
        if self.len() == 0 {
            self.bytes.extend_from_slice(b"IVP1")
        }
        self.items.push(label);
        self.bytes
            .extend_from_slice(&(data.len() as u32).to_le_bytes());
        self.bytes.extend_from_slice(data);
        Ok(())
    }
}
struct Object {
    slot: String,
    labels: Vec<String>,
    checksum: String,
    legacy: bool,
}
#[derive(Default)]
pub(crate) struct Catalog {
    objects: Vec<Object>,
    locations: BTreeMap<String, usize>,
}
impl Catalog {
    pub(crate) fn find(&self, label: &str) -> Option<usize> {
        self.locations.get(label).copied()
    }
    pub(crate) fn legacy(&self, id: usize) -> bool {
        self.objects[id].legacy
    }
    pub(crate) fn matches_legacy(&self, id: usize, data: &[u8]) -> bool {
        let obj = &self.objects[id];
        let tail = Sha256::new()
            .chain_update(&obj.labels[0])
            .chain_update(data)
            .finalize();
        obj.checksum
            == format!(
                "{:x}",
                Sha256::new()
                    .chain_update(data)
                    .chain_update(tail)
                    .finalize()
            )
    }
}
impl<T: Transport> Drive<T> {
    fn pack_prefix(&self) -> String {
        format!("vp1-{}-", self.label_for("vector-pack", "1"))
    }
    pub(crate) fn vector_label(&self, key: &str) -> String {
        self.label_for("vector", key)
    }
    pub(crate) fn vector_catalog(&self, ds: &str, wanted: &BTreeSet<String>) -> Result<Catalog> {
        if self.backend != Backend::Google || self.dataset != ds {
            return Err(Error::Invalid);
        }
        self.verify_binding()?;
        let prefix = self.pack_prefix();
        let mut catalog = Catalog::default();
        api::vector_pages(&self.transport, |file| {
            let Some(label) = file["name"]
                .as_str()
                .and_then(|s| s.strip_prefix("impeller-"))
                .and_then(|s| s.strip_suffix(".bin"))
            else {
                return Ok(());
            };
            let legacy = hex(label);
            if !(if legacy {
                wanted.contains(label)
            } else {
                label.starts_with(&prefix)
            }) {
                return Ok(());
            }
            let slot = file["id"]
                .as_str()
                .filter(|s| valid_id(s))
                .ok_or(Error::Invalid)?
                .to_owned();
            let mut checksum = file["sha256Checksum"]
                .as_str()
                .unwrap_or_default()
                .to_ascii_lowercase();
            let labels = if legacy {
                vec![label.to_owned()]
            } else {
                let index = file["description"]
                    .as_str()
                    .filter(|s| s.len() <= MAX_ITEMS * 65)
                    .ok_or(Error::Invalid)?;
                let labels: Vec<_> = index.split(',').map(str::to_owned).collect();
                if labels.len() > MAX_ITEMS
                    || labels.iter().any(|s| !hex(s))
                    || labels.iter().collect::<HashSet<_>>().len() != labels.len()
                {
                    return Err(Error::Invalid);
                }
                if !labels.iter().any(|k| wanted.contains(k)) {
                    return Ok(());
                }
                if checksum.is_empty() {
                    checksum = digest(
                        &self
                            .backend
                            .read(&self.transport, &slot)?
                            .ok_or(Error::Invalid)?,
                    )
                }
                if !hex(&checksum) || name(&prefix, index, &checksum) != label {
                    return Err(Error::Invalid);
                }
                labels
            };
            let id = catalog.objects.len();
            for key in labels.iter().filter(|k| wanted.contains(*k)) {
                // Concurrent immutable packs may overlap. Prefer a pack to a legacy object.
                if let Some(old) = catalog.find(key) {
                    let prev = &catalog.objects[old];
                    if prev.legacy && legacy && prev.slot != slot {
                        return Err(Error::Conflict);
                    }
                    if !prev.legacy && (legacy || prev.slot <= slot) {
                        continue;
                    }
                }
                catalog.locations.insert(key.clone(), id);
            }
            catalog.objects.push(Object {
                slot,
                labels,
                checksum,
                legacy,
            });
            Ok(())
        })?;
        Ok(catalog)
    }
    pub(crate) fn put_vectors(&self, batch: &Batch) -> Result<()> {
        if self.backend != Backend::Google || batch.len() == 0 {
            return Err(Error::Invalid);
        }
        self.verify_binding()?;
        let index = batch.items.join(",");
        let label = name(&self.pack_prefix(), &index, &digest(&batch.bytes));
        let slot = self.backend.reserve(&self.transport)?;
        self.backend.create_described(
            &self.transport,
            &slot,
            &batch.bytes,
            &label,
            Some(&index),
        )?;
        if self.backend.read(&self.transport, &slot)?.as_deref() != Some(batch.bytes.as_slice()) {
            return Err(Error::Invalid);
        }
        Ok(())
    }
    pub(crate) fn read_vectors(
        &self,
        catalog: &Catalog,
        id: usize,
    ) -> Result<BTreeMap<String, Vec<u8>>> {
        let obj = catalog.objects.get(id).ok_or(Error::Invalid)?;
        let raw = self
            .backend
            .read(&self.transport, &obj.slot)?
            .ok_or(Error::Invalid)?;
        let mut out = BTreeMap::new();
        if obj.legacy {
            let (data, tail) = raw.split_at(raw.len().checked_sub(32).ok_or(Error::Invalid)?);
            if Sha256::new()
                .chain_update(&obj.labels[0])
                .chain_update(data)
                .finalize()[..]
                != *tail
            {
                return Err(Error::Invalid);
            }
            out.insert(obj.labels[0].clone(), data.to_vec());
        } else {
            if raw.len() > MAX_BYTES || digest(&raw) != obj.checksum {
                return Err(Error::Invalid);
            }
            let mut rest = raw.strip_prefix(b"IVP1").ok_or(Error::Invalid)?;
            for label in &obj.labels {
                let len = u32::from_le_bytes(
                    rest.get(..4)
                        .ok_or(Error::Invalid)?
                        .try_into()
                        .map_err(|_| Error::Invalid)?,
                ) as usize;
                if !(1..=MAX_ENTRY).contains(&len) || rest.len() < 4 + len {
                    return Err(Error::Invalid);
                }
                out.insert(label.clone(), rest[4..4 + len].to_vec());
                rest = &rest[4 + len..];
            }
            if !rest.is_empty() {
                return Err(Error::Invalid);
            }
        }
        Ok(out)
    }
}

use crate::local_db::{LocalStore, semantic::cache};

#[derive(Default)]
struct Report {
    done: usize,
    skipped: usize,
    failed: usize,
    total: usize,
}
impl Report {
    fn processed(&self) -> usize {
        self.done + self.skipped + self.failed
    }
}
impl<T: Transport> Drive<T> {
    pub(crate) fn uses_vector_packs(&self) -> bool {
        self.backend == Backend::Google
    }
    pub(crate) fn exchange_vectors(
        &self,
        store: &LocalStore,
        ds: &str,
        upload: bool,
        mut progress: impl FnMut(&'static str, usize, usize) -> bool,
    ) -> (String, bool) {
        let mut r = Report::default();
        let result = self.sync_vectors(store, ds, upload, &mut r, &mut progress);
        let action = if upload { "上傳" } else { "重用" };
        let warning = match result {
            Ok(()) if r.failed == 0 => "",
            Ok(()) => "部分向量已變更或無法驗證，請再次手動同步。",
            Err(Error::Invalid | Error::Conflict) => {
                "向量清單或內容核對失敗，已停止，請保留原始資料。"
            }
            Err(Error::Limit) => "向量或清單超過限制，已停止。",
            Err(_) => "向量傳輸中斷，下次手動同步會核對已完成的批次。",
        };
        let summary = format!(
            "向量{action} {} 篇，略過 {} 篇，失敗 {} 篇，未處理 {} 篇。{warning}",
            r.done,
            r.skipped,
            r.failed,
            r.total - r.processed()
        );
        (summary, result.is_err() || r.failed > 0)
    }
    fn sync_vectors(
        &self,
        store: &LocalStore,
        ds: &str,
        upload: bool,
        r: &mut Report,
        progress: &mut impl FnMut(&'static str, usize, usize) -> bool,
    ) -> Result<()> {
        let items = cache::candidates(store, upload).map_err(|_| Error::Invalid)?;
        r.total = items.len();
        if items.is_empty() {
            return Ok(());
        }
        let mut tick = |phase: &'static str, r: &Report| {
            if progress(phase, r.processed(), r.total) {
                Ok(())
            } else {
                Err(Error::Unknown)
            }
        };
        tick("核對向量清單", r)?;
        let labels: Vec<_> = items
            .iter()
            .map(|item| self.vector_label(&item.key))
            .collect();
        let catalog = self.vector_catalog(ds, &labels.iter().cloned().collect())?;
        let mut downloads = BTreeMap::<usize, Vec<usize>>::new();
        let mut batch = Batch::default();
        for (i, label) in labels.iter().enumerate() {
            tick(
                if upload {
                    "整理待傳向量"
                } else {
                    "比對向量清單"
                },
                r,
            )?;
            let location = catalog.find(label);
            if !upload {
                if let Some(id) = location {
                    downloads.entry(id).or_default().push(i)
                } else {
                    r.skipped += 1
                }
                continue;
            }
            if location.is_some_and(|id| !catalog.legacy(id)) {
                r.skipped += 1;
                continue;
            }
            let Ok(bytes) = cache::export(store, &items[i]) else {
                r.failed += 1;
                continue;
            };
            if let Some(id) = location {
                if !catalog.matches_legacy(id, &bytes) {
                    self.read_vectors(&catalog, id)?;
                }
                r.skipped += 1;
                continue;
            }
            if !batch.fits(bytes.len()) && batch.len() > 0 {
                tick("上傳並驗證向量包", r)?;
                self.put_vectors(&batch)?;
                r.done += batch.len();
                batch = Batch::default();
            }
            batch.push(label.clone(), &bytes)?;
        }
        if batch.len() > 0 {
            tick("上傳並驗證向量包", r)?;
            self.put_vectors(&batch)?;
            r.done += batch.len();
        }
        for (id, indices) in downloads {
            tick("下載並核對向量包", r)?;
            let data = self.read_vectors(&catalog, id)?;
            for i in indices {
                tick("匯入語意向量", r)?;
                match cache::import(
                    store,
                    &items[i],
                    data.get(&labels[i]).ok_or(Error::Invalid)?,
                ) {
                    Ok(true) => r.done += 1,
                    Ok(false) => r.skipped += 1,
                    Err(_) => r.failed += 1,
                }
            }
        }
        Ok(())
    }
}
