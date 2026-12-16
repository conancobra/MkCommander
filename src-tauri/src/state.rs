//! Shared application state.

use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use crate::archive::ArchiveSession;
use crate::remote::RemoteConnection;
use crate::settings::Settings;
use crate::terminal::TerminalSession;

#[derive(Clone)]
pub struct AppState {
    pub settings: Arc<Mutex<Settings>>,
    pub remote: Arc<Mutex<Option<RemoteConnection>>>,
    pub archives: Arc<Mutex<HashMap<String, ArchiveSession>>>,
    pub cancellations: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    /// Live terminal sessions by id - one independent PTY per pane half
    /// (left and right terminals run side by side).
    pub terminal: Arc<Mutex<HashMap<String, TerminalSession>>>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            settings: Arc::new(Mutex::new(crate::settings::load())),
            remote: Arc::new(Mutex::new(None)),
            archives: Arc::new(Mutex::new(HashMap::new())),
            cancellations: Arc::new(Mutex::new(HashMap::new())),
            terminal: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn cancellation(&self, id: &str) -> Arc<AtomicBool> {
        let mut map = self.cancellations.lock().unwrap();
        map.entry(id.to_string())
            .or_insert_with(|| Arc::new(AtomicBool::new(false)))
            .clone()
    }

    pub fn cancel(&self, id: &str) {
        if let Some(flag) = self.cancellations.lock().unwrap().get(id) {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    pub fn clear_cancellation(&self, id: &str) {
        self.cancellations.lock().unwrap().remove(id);
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}
