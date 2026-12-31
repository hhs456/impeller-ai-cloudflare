use super::{take_matching, Session, Staged};
use std::{future::Future, sync::Mutex, time::Instant};

struct Reservation<'a> {
    slot: &'a Mutex<Option<Session>>,
    id: &'a str,
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        take_matching(&mut self.slot.lock().unwrap(), self.id);
    }
}

// Only native platform adapters may supply the prompt. Never expose its result via IPC.
#[allow(dead_code)]
pub(crate) async fn confirm(
    window: tauri::WebviewWindow,
    id: &str,
) -> Result<Option<Staged>, &'static str> {
    with_prompt(id, |message| async move {
        #[cfg(windows)]
        {
            let owner = window.hwnd().map_err(|_| "window")?.0 as usize;
            tauri::async_runtime::spawn_blocking(move || super::windows::confirm(owner, message))
                .await
                .map_err(|_| "worker")?
        }
        #[cfg(target_os = "android")]
        {
            super::android::confirm(window, message, false, false, false).await
        }
        #[cfg(not(any(windows, target_os = "android")))]
        {
            let _ = (window, message);
            Err("unsupported")
        }
    })
    .await
}

async fn with_prompt<F: Future<Output = Result<bool, &'static str>>>(
    id: &str,
    prompt: impl FnOnce(String) -> F,
) -> Result<Option<Staged>, &'static str> {
    let _exclusive = super::PICKING.try_lock().map_err(|_| "busy")?;
    request(&super::SESSION, id, prompt).await
}

async fn request<F: Future<Output = Result<bool, &'static str>>>(
    slot: &Mutex<Option<Session>>,
    id: &str,
    prompt: impl FnOnce(String) -> F,
) -> Result<Option<Staged>, &'static str> {
    let reservation = Reservation { slot, id };
    let message = {
        let guard = slot.lock().unwrap();
        let session = guard
            .as_ref()
            .filter(|s| s.id == id && Instant::now() < s.expires)
            .ok_or("preview_expired")?;
        let p = serde_json::to_value(&session.staged.preview).map_err(|_| "preview")?;
        format!("還原將取代本機所有工作區，未儲存的變更會遺失。還原成功後須結束並重新開啟程式，資料將保持離線。\n工作區 {}、筆記 {}、對話 {}\nSHA-256 {}\n確定還原？",
            p["workspaces"], p["notes"], p["conversations"], p["sha256"].as_str().ok_or("preview")?)
    };
    if !prompt(message).await? {
        return Ok(None);
    }
    let session = take_matching(&mut reservation.slot.lock().unwrap(), id)
        .filter(|s| Instant::now() < s.expires)
        .ok_or("preview_expired")?;
    Ok(Some(session.staged))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup_preview::inspect;

    #[tokio::test]
    async fn native_reservation() {
        let path = std::env::temp_dir().join(format!("confirm-{}.sqlite", uuid::Uuid::new_v4()));
        let store = crate::local_db::LocalStore::open(&path).unwrap();
        let mut bytes = Vec::new();
        crate::local_db::write_archive(&path, &mut bytes).unwrap();
        drop(store);
        std::fs::remove_file(path).unwrap();
        let slot = Mutex::new(None);
        let reset = || {
            let session = inspect(bytes.as_slice()).unwrap();
            let id = session.id.clone();
            *slot.lock().unwrap() = Some(session);
            id
        };
        let yes = |_: String| async { Ok(true) };
        let id = reset();
        assert_eq!(
            request(&slot, "old", yes).await.err(),
            Some("preview_expired")
        );
        let db = slot
            .lock()
            .unwrap()
            .as_ref()
            .map(|s| serde_json::json!(s.staged.preview));
        let expected = db.as_ref().unwrap()["sha256"].as_str().unwrap();
        let staged = request(&slot, &id, |message| async move {
            assert!(message.contains(expected));
            Ok(true)
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(serde_json::json!(staged.preview)["sha256"], expected);
        assert_eq!(
            request(&slot, &id, yes).await.err(),
            Some("preview_expired")
        );
        let id = reset();
        assert!(request(&slot, &id, |_| async { Ok(false) })
            .await
            .unwrap()
            .is_none());
        assert!(slot.lock().unwrap().is_none());
        let id = reset();
        assert_eq!(
            request(&slot, &id, |_| async {
                slot.lock().unwrap().as_mut().unwrap().expires = Instant::now();
                Ok(true)
            })
            .await
            .err(),
            Some("preview_expired")
        );
        let id = reset();
        assert_eq!(
            request(&slot, &id, |_| async {
                reset();
                Ok(true)
            })
            .await
            .err(),
            Some("preview_expired")
        );
        assert!(slot.lock().unwrap().is_some());
        let lock = super::super::PICKING.try_lock().unwrap();
        assert_eq!(with_prompt(&id, yes).await.err(), Some("busy"));
        drop(lock);
    }
}
