use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};

// Windows limits the size of one credential. Publish a new set of fragments
// only after all writes succeed. The small manifest is itself in the keyring.
fn parts(raw: &str) -> Result<(Uuid, usize), String> {
    let (id, count) = raw.split_once(':').ok_or(ERROR)?;
    let id = Uuid::parse_str(id).map_err(|_| ERROR)?;
    let count = count.parse::<usize>().map_err(|_| ERROR)?;
    if !(1..=64).contains(&count) {
        return Err(ERROR.into());
    }
    Ok((id, count))
}
fn slot(account: &str, id: Uuid, n: usize) -> String {
    format!("{account}.{id}.{n}")
}
pub(super) async fn read(app: AppHandle, account: String) -> Result<Option<String>, String> {
    let Some(raw) = read_credential(app.clone(), account.clone()).await? else {
        return Ok(None);
    };
    let (id, count) = parts(&raw)?;
    let mut value = Vec::new();
    for n in 0..count {
        let part = read_credential(app.clone(), slot(&account, id, n))
            .await?
            .ok_or(ERROR)?;
        value.extend(URL_SAFE_NO_PAD.decode(part).map_err(|_| ERROR)?);
    }
    Ok(Some(String::from_utf8(value).map_err(|_| ERROR)?))
}
pub(super) async fn clear(app: &AppHandle, account: &str) -> Result<(), String> {
    if let Some(raw) = read_credential(app.clone(), account.into()).await? {
        let (id, count) = parts(&raw)?;
        for n in 0..count {
            credentials::delete_credential(app.clone(), slot(account, id, n)).await?;
        }
    }
    Ok(())
}
pub(super) fn replace(app: &AppHandle, account: &str, secret: &str) -> bool {
    let ring = app.keyring();
    let Ok(old) = ring.store.get_password(account) else {
        return false;
    };
    let id = Uuid::new_v4();
    let chunks = secret.as_bytes().chunks(768);
    let count = chunks.len();
    let mut saved = 0;
    for part in chunks {
        if ring
            .store
            .set_password(&slot(account, id, saved), &URL_SAFE_NO_PAD.encode(part))
            .is_err()
        {
            break;
        }
        saved += 1;
    }
    if saved != count
        || ring
            .store
            .set_password(account, &format!("{id}:{count}"))
            .is_err()
    {
        for n in 0..saved {
            let _ = ring.store.delete(&slot(account, id, n));
        }
        return false;
    }
    if let Some((old_id, len)) = old.and_then(|v| parts(&v).ok()) {
        for n in 0..len {
            let _ = ring.store.delete(&slot(account, old_id, n));
        }
    }
    true
}
#[test]
fn bounded_manifest() {
    let id = Uuid::new_v4();
    assert_eq!(parts(&format!("{id}:2")).unwrap(), (id, 2));
    assert!(parts(&format!("{id}:999999")).is_err());
    assert!(parts("untrusted:2").is_err());
}
