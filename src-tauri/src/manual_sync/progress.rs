use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex, Weak},
    time::Instant,
};

static CURRENT: Mutex<Weak<Progress>> = Mutex::new(Weak::new());
pub(crate) struct Progress {
    id: String,
    connection_id: Mutex<String>,
    started: Instant,
    state: Mutex<State>,
}
struct State {
    phase: &'static str,
    last: Instant,
    bytes: usize,
    total: Option<u64>,
    transferred: usize,
    count: usize,
    drive_requests: usize,
    vectors: bool,
    skip_vectors: bool,
    item: Option<(usize, usize, String)>,
    cancellable: bool,
    cancelled: bool,
    error: Option<&'static str>,
}
impl Progress {
    pub fn start(id: String, connection_id: String) -> Arc<Self> {
        let now = Instant::now();
        let p = Arc::new(Self {
            id,
            connection_id: Mutex::new(connection_id),
            started: now,
            state: Mutex::new(State {
                phase: "準備同步",
                last: now,
                bytes: 0,
                total: None,
                transferred: 0,
                count: 0,
                drive_requests: 0,
                vectors: false,
                skip_vectors: false,
                item: None,
                cancellable: true,
                cancelled: false,
                error: None,
            }),
        });
        *CURRENT.lock().unwrap() = Arc::downgrade(&p);
        p
    }
    #[cfg(debug_assertions)]
    pub fn site(&self, id: &str, position: usize, total: usize, name: String) {
        *self.connection_id.lock().unwrap() = id.to_owned();
        self.item(Some((position, total, name)));
    }
    pub fn phase(
        &self,
        phase: &'static str,
        total: Option<u64>,
        can_cancel: bool,
    ) -> Result<(), ()> {
        let mut s = self.state.lock().unwrap();
        if s.cancelled {
            return Err(());
        }
        s.phase = phase;
        s.last = Instant::now();
        s.bytes = 0;
        s.total = total;
        s.cancellable = can_cancel;
        Ok(())
    }
    pub fn begin_vectors(&self) {
        self.state.lock().unwrap().vectors = true;
    }
    fn skip_vectors(&self, site: &str) {
        let mut s = self.state.lock().unwrap();
        if s.vectors && !s.cancelled && self.connection_id.lock().unwrap().as_str() == site {
            s.skip_vectors = true;
        }
    }
    pub fn end_vectors(&self) -> bool {
        let mut s = self.state.lock().unwrap();
        s.vectors = false;
        std::mem::take(&mut s.skip_vectors)
    }
    pub fn drive_stopped(&self) -> bool {
        let s = self.state.lock().unwrap();
        s.cancelled || s.skip_vectors
    }
    pub fn drive_start(&self) -> Result<(), ()> {
        let mut s = self.state.lock().unwrap();
        if s.cancelled || s.skip_vectors {
            return Err(());
        }
        s.bytes = 0;
        s.total = None;
        Ok(())
    }
    pub fn drive_done(&self) {
        let mut s = self.state.lock().unwrap();
        s.last = Instant::now();
        s.drive_requests += 1;
    }
    pub fn add(&self, n: usize) {
        let mut s = self.state.lock().unwrap();
        if n > 0 {
            s.last = Instant::now();
            s.bytes += n;
            s.transferred += n;
        }
    }
    pub fn item(&self, item: Option<(usize, usize, String)>) {
        self.state.lock().unwrap().item = item;
    }
    pub fn finish_request(&self) {
        let mut s = self.state.lock().unwrap();
        s.phase = "等待伺服器確認";
        s.cancellable = false;
        s.last = Instant::now();
    }
    pub fn completed(&self) {
        self.state.lock().unwrap().count += 1;
    }
    pub fn stopped(&self) -> bool {
        self.state.lock().unwrap().cancelled
    }
    pub fn idle(&self) -> u64 {
        self.state.lock().unwrap().last.elapsed().as_secs()
    }
    pub fn fail(&self, error: &'static str) {
        self.state.lock().unwrap().error = Some(error);
    }
    pub fn error(&self) -> &'static str {
        let s = self.state.lock().unwrap();
        if s.cancelled {
            "cancelled"
        } else {
            s.error.unwrap_or("transport")
        }
    }
    pub fn snapshot(&self) -> Value {
        let s = self.state.lock().unwrap();
        json!({"id":self.id,"operationId":self.id,"connectionId":*self.connection_id.lock().unwrap(),"phase":s.phase,"bytes":s.bytes,"total":s.total,
        "canSkipVectors":s.vectors && !s.skip_vectors && !s.cancelled,"skippingVectors":s.skip_vectors,"driveRequests":s.drive_requests,"transferred":s.transferred,"count":s.count,"item":s.item,"elapsed":self.started.elapsed().as_millis() as u64,
        "idle":s.last.elapsed().as_secs(),"canCancel":s.cancellable && !s.cancelled,"cancelled":s.cancelled})
    }
    fn cancel(&self) {
        let mut s = self.state.lock().unwrap();
        if s.cancellable {
            s.cancelled = true;
        }
    }
}
#[tauri::command]
pub(crate) fn sync_progress(
    id: String,
    cancel: bool,
    skip_vectors_for: Option<String>,
) -> Option<Value> {
    let p = CURRENT.lock().ok()?.upgrade()?;
    if p.id != id {
        return None;
    }
    if cancel {
        p.cancel()
    } else if let Some(site) = skip_vectors_for {
        p.skip_vectors(&site)
    }
    Some(p.snapshot())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sync_drive_stop_vectors_only() {
        let p = Progress::start("transfer".into(), "one".into());
        p.skip_vectors("one");
        assert!(!p.drive_stopped());
        p.begin_vectors();
        p.skip_vectors("two");
        assert!(!p.drive_stopped());
        p.skip_vectors("one");
        assert!(p.drive_start().is_err());
        assert!(!p.stopped());
        assert!(p.end_vectors());
        assert!(p.drive_start().is_ok());
    }
    #[test]
    fn drive_progress_preserves_commit_boundary() {
        let p = Progress::start("drive".into(), "site".into());
        p.phase("commit", None, false).unwrap();
        p.drive_start().unwrap();
        p.add(19);
        p.drive_done();
        p.cancel();
        p.drive_start().unwrap();
        p.add(7);
        assert_eq!(p.snapshot()["transferred"], 26);
        assert_eq!(p.snapshot()["bytes"], 7);
        assert_eq!(p.snapshot()["driveRequests"], 1);
        p.phase("read", None, true).unwrap();
        p.cancel();
        assert!(p.drive_start().is_err());
    }
    #[test]
    fn phase_boundaries() {
        let p = Progress::start("test".into(), "site".into());
        p.phase("download", Some(100), true).unwrap();
        p.add(40);
        assert_eq!(p.snapshot()["bytes"], 40);
        p.phase("apply", None, false).unwrap();
        p.cancel();
        assert!(!p.stopped());
        assert_eq!(p.snapshot()["bytes"], 0);
        assert_eq!(p.snapshot()["transferred"], 40);
        p.phase("vectors", None, true).unwrap();
        p.cancel();
        assert!(p.phase("apply", None, false).is_err());
    }
}
