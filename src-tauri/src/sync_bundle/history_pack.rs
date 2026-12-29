//! Worker history-pack wire format. Keep the index separate from the Gzip
//! object: the server still owns publication and retirement decisions.
use super::{Digest, Error, Sha256};
use flate2::{Compression, bufread::GzDecoder, write::GzEncoder};
use std::io::{Read, Write};

const LIMIT: usize = 4 * 1024 * 1024;
const MAX_ENTRIES: usize = 24;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct Entry {
    pub id: String,
    pub hash: String,
    pub size: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pack: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<usize>,
}

pub(crate) struct Candidate {
    pub bytes: Vec<u8>,
    pub entries: Vec<Entry>,
    pub before: usize,
    pub after: usize,
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

// As in worker/history-pack.ts skip packed or oversized entries, but stop
// at the first eligible entry that would exceed the remaining space.
pub(crate) fn build(
    chain: &[Entry],
    mut fetch: impl FnMut(&Entry) -> Result<Vec<u8>, Error>,
) -> Result<Option<Candidate>, Error> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    let mut entries = vec![];
    let mut before = 0;
    for entry in chain {
        if entry.pack.is_some() || entry.size > LIMIT {
            continue;
        }
        if entries.len() == MAX_ENTRIES || entry.size > LIMIT - before {
            break;
        }
        if entry.offset.is_some() || entry.size == 0 || entry.id.is_empty() {
            return Err(Error::Invalid);
        }
        let bytes = fetch(entry)?;
        if bytes.len() != entry.size || digest(&bytes) != entry.hash {
            return Err(Error::Invalid);
        }
        encoder.write_all(&bytes).map_err(|_| Error::Invalid)?;
        let mut indexed = entry.clone();
        indexed.offset = Some(before);
        entries.push(indexed);
        before += bytes.len();
    }
    if entries.is_empty() {
        return Ok(None);
    }
    let bytes = encoder.finish().map_err(|_| Error::Invalid)?;
    let hash = digest(&bytes);
    let mut after = bytes.len();
    for entry in &mut entries {
        entry.pack = Some(hash.clone());
        // Only these two JSON fields are appended to each original index row.
        after += format!(
            r#","pack":"{}","offset":{}"#,
            hash,
            entry.offset.ok_or(Error::Invalid)?
        )
        .len();
    }
    Ok(Some(Candidate {
        bytes,
        entries,
        before,
        after,
    }))
}

pub(crate) struct Decoded {
    hash: String,
    raw: Vec<u8>,
}

impl Decoded {
    pub(crate) fn open(bytes: &[u8], expected: &str) -> Result<Self, Error> {
        if bytes.len() > LIMIT {
            return Err(Error::Limit);
        }
        if digest(bytes) != expected {
            return Err(Error::Invalid);
        }
        let mut reader = GzDecoder::new(bytes);
        let mut raw = Vec::new();
        reader
            .by_ref()
            .take((LIMIT + 1) as u64)
            .read_to_end(&mut raw)
            .map_err(|_| Error::Invalid)?;
        if raw.len() > LIMIT {
            return Err(Error::Limit);
        }
        if raw.is_empty() || !reader.into_inner().is_empty() {
            return Err(Error::Invalid);
        }
        Ok(Self {
            hash: expected.to_owned(),
            raw,
        })
    }

    pub(crate) fn bundle(&self, entry: &Entry) -> Result<&[u8], Error> {
        if entry.pack.as_ref() != Some(&self.hash) || entry.size == 0 {
            return Err(Error::Invalid);
        }
        let start = entry.offset.ok_or(Error::Invalid)?;
        let end = start.checked_add(entry.size).ok_or(Error::Invalid)?;
        let bytes = self.raw.get(start..end).ok_or(Error::Invalid)?;
        if digest(bytes) != entry.hash {
            return Err(Error::Invalid);
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn row(id: &str, bytes: &[u8]) -> Entry {
        Entry {
            id: id.into(),
            hash: digest(bytes),
            size: bytes.len(),
            pack: None,
            offset: None,
        }
    }
    #[test]
    fn web_stream_gzip() {
        // Node CompressionStream("gzip") over the concatenation "firstsecond".
        let compressed = [
            31, 139, 8, 0, 0, 0, 0, 0, 0, 10, 75, 203, 44, 42, 46, 41, 78, 77, 206, 207, 75, 1, 0,
            255, 251, 100, 29, 11, 0, 0, 0,
        ];
        let hash = digest(&compressed);
        let pack = Decoded::open(&compressed, &hash).unwrap();
        let mut entry = row("2", b"second");
        entry.pack = Some(hash.clone());
        entry.offset = Some(5);
        assert_eq!(pack.bundle(&entry).unwrap(), b"second");
        for offset in [None, Some(0), Some(6), Some(usize::MAX)] {
            entry.offset = offset;
            assert!(pack.bundle(&entry).is_err());
        }
        assert!(Decoded::open(&compressed, "wrong").is_err());
        let mut corrupt = compressed;
        corrupt[23] ^= 1;
        assert!(Decoded::open(&corrupt, &digest(&corrupt)).is_err());
        let extra = compressed.repeat(2);
        assert!(Decoded::open(&extra, &digest(&extra)).is_err());
    }
    #[test]
    fn roundtrip_and_index_cost() {
        let bytes = vec![42; 1024];
        let mut chain = vec![row("skip", &bytes)];
        chain[0].size = LIMIT + 1;
        chain.extend((0..25).map(|n| row(&n.to_string(), &bytes)));
        let candidate = build(&chain, |_| Ok(bytes.clone())).unwrap().unwrap();
        assert_eq!(candidate.entries.len(), 24);
        assert_eq!(candidate.before, 24 * 1024);
        assert!(candidate.after < candidate.before);
        let old = serde_json::to_vec(&chain[1..25]).unwrap();
        let new = serde_json::to_vec(&candidate.entries).unwrap();
        assert_eq!(
            candidate.after,
            candidate.bytes.len() + new.len() - old.len()
        );
        let pack = Decoded::open(&candidate.bytes, &digest(&candidate.bytes)).unwrap();
        for (i, e) in candidate.entries.iter().enumerate() {
            assert_eq!(e.offset, Some(i * 1024));
            assert_eq!(pack.bundle(e).unwrap(), bytes);
        }
        assert!(build(&candidate.entries, |_| panic!()).unwrap().is_none());
        assert!(build(&chain, |_| Ok(vec![0; 1024])).is_err());
    }
    #[test]
    fn sync_pack_measurement() {
        use std::time::Instant;
        let text = b"synthetic note entry and history ".repeat(100_000);
        let mut state = 17u32;
        let noise: Vec<_> = (0..1024 * 1024)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                state as u8
            })
            .collect();
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&noise).unwrap();
        let attachment = encoder.finish().unwrap();
        for (name, raw) in [("text", text), ("compressed", attachment)] {
            let start = Instant::now();
            let c = build(&[row("test", &raw)], |_| Ok(raw.clone()))
                .unwrap()
                .unwrap();
            let encoded = start.elapsed();
            let decoded = Decoded::open(&c.bytes, &digest(&c.bytes)).unwrap();
            assert_eq!(decoded.bundle(&c.entries[0]).unwrap(), raw);
            println!(
                "measurement {name} {} -> {} bytes, encode {:?}, roundtrip {:?}",
                raw.len(),
                c.bytes.len(),
                encoded,
                start.elapsed()
            );
        }
    }
    #[test]
    fn rust_worker_fixture() {
        let raw = b"hello".repeat(500);
        let pack = build(&[row("a", &raw)], |_| Ok(raw.clone()))
            .unwrap()
            .unwrap();
        assert_eq!(
            Decoded::open(&pack.bytes, &digest(&pack.bytes))
                .unwrap()
                .bundle(&pack.entries[0])
                .unwrap(),
            raw
        );
    }
    #[test]
    fn bounded_inflate() {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(&vec![0; LIMIT + 1]).unwrap();
        let data = encoder.finish().unwrap();
        assert!(matches!(
            Decoded::open(&data, &digest(&data)),
            Err(Error::Limit)
        ));
        let bytes = vec![1; LIMIT];
        let candidate = build(&[row("full", &bytes), row("next", b"x")], |_| {
            Ok(bytes.clone())
        })
        .unwrap()
        .unwrap();
        assert_eq!(candidate.entries.len(), 1);
        assert!(Decoded::open(&candidate.bytes, &digest(&candidate.bytes)).is_ok());
    }
}
