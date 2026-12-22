use tokio::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

// One live database per process, including the separate export reader.
// Fail fast so an old request can never queue behind a database replacement.
pub(crate) static GATE: Gate = Gate(RwLock::const_new(Availability::Ready));

#[derive(Debug, Default, PartialEq)]
pub(crate) enum Availability {
    #[default]
    Ready,
    Offline,
    RestartRequired,
}

#[derive(Default)]
pub(crate) struct Gate(RwLock<Availability>);

impl Gate {
    pub(crate) fn operation(&self) -> Result<RwLockReadGuard<'_, Availability>, &'static str> {
        let state = self.0.try_read().map_err(|_| "restore_in_progress")?;
        match *state {
            Availability::Ready => Ok(state),
            Availability::Offline => Err("database_offline"),
            Availability::RestartRequired => Err("restart_required"),
        }
    }

    // The replacement coordinator must keep this guard through reopen or rollback.
    pub(crate) fn begin_restore(&self) -> Result<RwLockWriteGuard<'_, Availability>, &'static str> {
        let state = self.0.try_write().map_err(|_| "database_busy")?;
        match *state {
            Availability::Ready => Ok(state),
            Availability::Offline => Err("database_offline"),
            Availability::RestartRequired => Err("restart_required"),
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn exclusive_until_release() {
        let gate = Gate::default();
        let first = gate.operation().unwrap();
        let second = gate.operation().unwrap();
        drop(first);
        tokio::task::yield_now().await;
        assert_eq!(gate.begin_restore().unwrap_err(), "database_busy");
        drop(second);
        let restore = gate.begin_restore().unwrap();
        assert_eq!(gate.operation().unwrap_err(), "restore_in_progress");
        assert_eq!(gate.begin_restore().unwrap_err(), "database_busy");
        drop(restore);
        assert!(gate.operation().is_ok());
    }
}
