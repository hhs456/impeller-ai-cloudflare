use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf, sync::Mutex};
use tauri::{LogicalSize, WebviewWindow, WindowEvent};

#[derive(Serialize, Deserialize)]
struct State {
    width: f64,
    height: f64,
    maximized: bool,
}

impl State {
    fn fit(&self, available: LogicalSize<f64>) -> Option<LogicalSize<f64>> {
        if self.width < 1. || self.height < 1. || !self.width.is_finite() || !self.height.is_finite() {
            return None;
        }
        Some(LogicalSize::new(self.width.min(available.width), self.height.min(available.height)))
    }
}

pub fn install(window: WebviewWindow, path: PathBuf) {
    let mut state = State { width: 1280., height: 800., maximized: false };
    if let Some(saved) = fs::read(&path).ok().and_then(|b| serde_json::from_slice::<State>(&b).ok()) {
        if let Ok(Some(monitor)) = window.current_monitor() {
            let available = monitor.work_area().size.to_logical(monitor.scale_factor());
            if let Some(size) = saved.fit(available) {
                let _ = window.set_size(size);
                let _ = window.center();
                if saved.maximized {
                    let _ = window.maximize();
                }
                state = saved;
            }
        }
    }
    let state = Mutex::new(state);
    let handle = window.clone();
    window.on_window_event(move |event| {
        if !matches!(event, WindowEvent::Resized(_) | WindowEvent::CloseRequested { .. }) {
            return;
        }
        let Ok(mut state) = state.lock() else { return };
        if matches!(handle.is_minimized(), Ok(false)) && matches!(handle.is_fullscreen(), Ok(false)) {
            state.maximized = handle.is_maximized().unwrap_or(state.maximized);
            if !state.maximized {
                if let (Ok(size), Ok(scale)) = (handle.inner_size(), handle.scale_factor()) {
                    if size.width > 0 && size.height > 0 {
                        let size = size.to_logical::<f64>(scale);
                        state.width = size.width;
                        state.height = size.height;
                    }
                }
            }
        }
        if matches!(event, WindowEvent::CloseRequested { .. }) {
            if let Ok(data) = serde_json::to_vec(&*state) {
                let _ = fs::write(&path, data);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fits_monitor_and_rejects_invalid_size() {
        let mut state = State { width: 1440., height: 700., maximized: true };
        let area = LogicalSize::new(1024., 768.);
        assert_eq!(state.fit(area), Some(LogicalSize::new(1024., 700.)));
        state.width = 0.;
        assert_eq!(state.fit(area), None);
    }
}
