//! IV01: magic, two hex fingerprints, LE width/count, ordered (SHA-256, f32le) records, SHA-256.
use super::*;
use sha2::{Digest, Sha256};

pub(crate) struct Candidate {
    note: String,
    pub key: String,
}

use rusqlite::Result as ResultCache;
fn invalid() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}

fn load(db: &Connection, id: &str) -> ResultCache<SemanticNote> {
    db.query_row("SELECT id,workspace_id,path,title,body,version,revision_id FROM notes n
        WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM sync_outbox WHERE resource_type='note' AND resource_id=n.id)",
        [id], |r| Ok(SemanticNote {
            id:r.get(0)?,workspace_id:r.get(1)?,path:r.get(2)?,title:r.get(3)?,body:r.get(4)?,version:r.get(5)?,revision_id:r.get(6)?
        }))
}

fn fingerprint(n: &SemanticNote, s: &Settings, chunks: &[String]) -> String {
    let model = Sha256::digest(json!([s.provider, s.model, s.chunker]).to_string());
    let mut hash = Sha256::new();
    hash.update(json!([n.workspace_id, n.id, n.revision_id, n.version]).to_string());
    for text in chunks {
        hash.update(Sha256::digest(text.as_bytes()));
    }
    format!("{model:x}{:x}", hash.finalize())
}

pub(crate) fn candidates(store: &LocalStore, upload: bool) -> ResultCache<Vec<Candidate>> {
    let db = store.connection.lock().map_err(|_| invalid())?;
    let s = settings(&db)?;
    if s.chunker != CURRENT_CHUNKER {
        return Err(invalid());
    }
    let mut stmt = db.prepare(&format!(
        "SELECT n.id FROM notes n WHERE
        EXISTS(SELECT 1 FROM note_embedding_chunks c WHERE {CURRENT_VECTOR})=?1
        AND NOT EXISTS(SELECT 1 FROM sync_outbox WHERE resource_type='note' AND resource_id=n.id)
        ORDER BY n.id"
    ))?;
    stmt.query_map(
        params![upload, s.provider, s.model, s.dimensions, s.chunker],
        |r| r.get::<_, String>(0),
    )?
    .map(|row| {
        let note = row?;
        let n = load(&db, &note)?;
        Ok(Candidate {
            note,
            key: fingerprint(&n, &s, &chunk_note(&n)),
        })
    })
    .collect()
}

pub(crate) fn pending(store: &LocalStore) -> ResultCache<usize> {
    let db = store.connection.lock().map_err(|_| invalid())?;
    let s = settings(&db)?;
    db.query_row(&format!("SELECT count(*) FROM notes n WHERE NOT EXISTS(SELECT 1 FROM note_embedding_chunks c WHERE {CURRENT_VECTOR})"),
        params![rusqlite::types::Null,s.provider,s.model,s.dimensions,s.chunker],|r|r.get(0))
}

fn current(
    db: &Connection,
    item: &Candidate,
) -> ResultCache<(SemanticNote, Settings, Vec<String>)> {
    let n = load(db, &item.note)?;
    let s = settings(db)?;
    let chunks = chunk_note(&n);
    if s.chunker != CURRENT_CHUNKER
        || chunks.is_empty()
        || chunks.len() > MAX_CHUNKS
        || fingerprint(&n, &s, &chunks) != item.key
    {
        return Err(invalid());
    }
    Ok((n, s, chunks))
}

pub(crate) fn export(store: &LocalStore, item: &Candidate) -> ResultCache<Vec<u8>> {
    let db = store.connection.lock().map_err(|_| invalid())?;
    let (n, s, chunks) = current(&db, item)?;
    if !(2..=4096).contains(&s.dimensions) {
        return Err(invalid());
    }
    let mut bytes = format!("IV01{}", item.key).into_bytes();
    bytes.extend((s.dimensions as u32).to_le_bytes());
    bytes.extend((chunks.len() as u32).to_le_bytes());
    let mut stmt = db.prepare(&format!(
        "SELECT c.chunk_index,c.chunk_text,c.vector FROM note_embedding_chunks c
        JOIN notes n ON {CURRENT_VECTOR} WHERE n.id=?1 ORDER BY c.chunk_index"
    ))?;
    let mut rows = stmt.query(params![n.id, s.provider, s.model, s.dimensions, s.chunker])?;
    for (i, text) in chunks.iter().enumerate() {
        let row = rows.next()?.ok_or_else(invalid)?;
        let vector: Vec<u8> = row.get(2)?;
        if row.get::<_, usize>(0)? != i
            || row.get::<_, String>(1)? != *text
            || decode_vector(&vector, s.dimensions).is_none()
        {
            return Err(invalid());
        }
        bytes.extend(Sha256::digest(text.as_bytes()));
        bytes.extend(vector);
    }
    if rows.next()?.is_some() {
        return Err(invalid());
    }
    bytes.extend(Sha256::digest(&bytes));
    Ok(bytes)
}

pub(crate) fn import(store: &LocalStore, item: &Candidate, data: &[u8]) -> ResultCache<bool> {
    if !(212..=1024 * 1024).contains(&data.len())
        || !data.starts_with(format!("IV01{}", item.key).as_bytes())
    {
        return Err(invalid());
    }
    let (body, digest) = data.split_at(data.len() - 32);
    if &Sha256::digest(body)[..] != digest {
        return Err(invalid());
    }
    let width = u32::from_le_bytes(body[132..136].try_into().unwrap()) as usize;
    let count = u32::from_le_bytes(body[136..140].try_into().unwrap()) as usize;
    if !(2..=4096).contains(&width)
        || !(1..=MAX_CHUNKS).contains(&count)
        || body.len() != 140 + count * (32 + 4 * width)
    {
        return Err(invalid());
    }
    let mut db = store.connection.lock().map_err(|_| invalid())?;
    let tx = db.transaction()?;
    let (n, mut s, chunks) = current(&tx, item)?;
    if s.dimensions != models::UNKNOWN && s.dimensions != width {
        return Ok(false);
    }
    if chunks.len() != count {
        return Err(invalid());
    }
    let mut vectors = Vec::with_capacity(count);
    for (text, record) in chunks.iter().zip(body[140..].chunks_exact(32 + 4 * width)) {
        if Sha256::digest(text.as_bytes())[..] != record[..32]
            || decode_vector(&record[32..], width).is_none()
        {
            return Err(invalid());
        }
        vectors.push(record[32..].to_vec());
    }
    if s.dimensions == models::UNKNOWN {
        tx.execute(
            "UPDATE semantic_preferences SET dimensions=?1 WHERE id=1",
            [width],
        )?;
        s.dimensions = width;
    }
    write_chunks(&tx, &n, &s, &chunks, &vectors)?;
    tx.commit()?;
    Ok(true)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::super::{
        index_next, settings_request,
        tests::{create, fixed, note},
    };
    use super::*;
    use crate::local_db::{
        sync_bundle::{download, transfer},
        sync_provider::fake::Remote,
    };
    use std::path::Path;

    pub(crate) async fn pair() -> (LocalStore, LocalStore, String) {
        let a = LocalStore::open(Path::new(":memory:")).unwrap();
        let b = LocalStore::open(Path::new(":memory:")).unwrap();
        let workspace = create(&a, "workspace", json!({"name":"test"}));
        let id = note(&a, &workspace, "alpha", &"private text ".repeat(200));
        settings_request(&a, &workspace, Some(true));
        let provider = fixed();
        index_next(&a, &workspace, &provider).await.unwrap();
        assert!(candidates(&a, true).unwrap().is_empty());
        let dataset = a.sync_identity().unwrap();
        // Both fixtures exercise the process-wide single-transfer gate.
        static FIXTURE: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = FIXTURE.lock().unwrap();
        let remote = Remote::new(&dataset);
        transfer::upload(&a, "test", &remote).unwrap();
        assert_eq!(
            transfer::upload(&a, "test", &remote).unwrap(),
            transfer::Outcome::Empty
        );
        download::download(&b, "test", &remote, &dataset, None).unwrap();
        assert_eq!(provider.calls.borrow().len(), 1);
        (a, b, id)
    }

    #[tokio::test]
    async fn vector_cache_exchange() {
        let (a, b, id) = pair().await;
        let source = candidates(&a, true).unwrap().pop().unwrap();
        let item = candidates(&b, false).unwrap().pop().unwrap();
        assert_eq!(source.key, item.key);
        let bytes = export(&a, &source).unwrap();
        assert!(!bytes.windows(12).any(|w| w == b"private text"));
        assert!(import(&b, &item, &bytes[..bytes.len() - 1]).is_err());
        let mut corrupt = bytes.clone();
        corrupt[150] ^= 1;
        assert!(import(&b, &item, &corrupt).is_err());
        let sql = |query: &str| b.connection.lock().unwrap().execute_batch(query).unwrap();
        sql("UPDATE semantic_preferences SET dimensions=3");
        assert!(!import(&b, &item, &bytes).unwrap());
        sql("UPDATE semantic_preferences SET dimensions=1, model_id='other'");
        assert!(import(&b, &item, &bytes).is_err());
        sql("UPDATE semantic_preferences SET model_id='openai/text-embedding-3-small';
          CREATE TEMP TRIGGER fail_chunk BEFORE INSERT ON note_embedding_chunks WHEN NEW.chunk_index=1 BEGIN SELECT RAISE(ABORT,'stop'); END;");
        assert!(import(&b, &item, &bytes).is_err());
        assert_eq!(pending(&b).unwrap(), 1);
        sql("DROP TRIGGER fail_chunk");
        assert!(import(&b, &item, &bytes).unwrap());
        assert_eq!(pending(&b).unwrap(), 0);
        assert_eq!(export(&b, &item).unwrap(), bytes);
        assert!(candidates(&b, false).unwrap().is_empty());
        b.connection
            .lock()
            .unwrap()
            .execute("UPDATE notes SET version=version+1 WHERE id=?1", [id])
            .unwrap();
        assert!(import(&b, &item, &bytes).is_err());
        assert_eq!(pending(&b).unwrap(), 1);
    }
}
