use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

/// Suppresses self-initiated file writes from triggering external-change reload events.
#[derive(Clone, Default)]
pub struct SelfWriteGuard {
    inner: Arc<Mutex<HashMap<String, Instant>>>,
}

impl SelfWriteGuard {
    fn normalize_key(rel_path: &str) -> String {
        let normalized = rel_path.replace('\\', "/");
        #[cfg(any(windows, target_os = "macos"))]
        {
            normalized.to_ascii_lowercase()
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            normalized
        }
    }

    pub fn mark_written(&self, rel_path: &str) {
        if let Ok(mut map) = self.inner.lock() {
            map.insert(Self::normalize_key(rel_path), Instant::now());
        }
    }

    pub fn is_recent_self_write(&self, rel_path: &str) -> bool {
        let key = Self::normalize_key(rel_path);
        let Ok(mut map) = self.inner.lock() else {
            return false;
        };
        let now = Instant::now();
        map.retain(|_, t| now.duration_since(*t) < Duration::from_millis(1200));
        map.contains_key(&key)
    }
}

pub struct ProjectWatcher {
    _watcher: RecommendedWatcher,
}

impl ProjectWatcher {
    /// Watch `root` recursively and send debounced relative paths on external changes.
    pub fn start(
        root: PathBuf,
        guard: SelfWriteGuard,
        tx: mpsc::UnboundedSender<Vec<String>>,
    ) -> Result<Self, String> {
        let root_clone = root.clone();
        let (raw_tx, mut raw_rx) = mpsc::unbounded_channel::<String>();

        let mut watcher = RecommendedWatcher::new(
            move |res: notify::Result<Event>| {
                let Ok(event) = res else { return };
                match event.kind {
                    EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_) => {}
                    _ => return,
                }
                for path in event.paths {
                    if let Some(rel) = relative_if_interesting(&root_clone, &path) {
                        if !guard.is_recent_self_write(&rel) {
                            let _ = raw_tx.send(rel);
                        }
                    }
                }
            },
            Config::default(),
        )
        .map_err(|e| format!("Failed to initialize file watcher: {e}"))?;

        watcher
            .watch(&root, RecursiveMode::Recursive)
            .map_err(|e| format!("Failed to watch project directory: {e}"))?;

        // Debounce bursts (e.g. an AI tool writing 3 files or matplotlib rewriting an SVG)
        tokio::spawn(async move {
            let mut pending: Vec<String> = Vec::new();
            loop {
                if pending.is_empty() {
                    match raw_rx.recv().await {
                        Some(p) => pending.push(p),
                        None => break,
                    }
                }
                tokio::select! {
                    maybe = raw_rx.recv() => {
                        match maybe {
                            Some(p) => {
                                if !pending.contains(&p) {
                                    pending.push(p);
                                }
                            }
                            None => break,
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_millis(160)) => {
                        let batch = std::mem::take(&mut pending);
                        if !batch.is_empty() {
                            if tx.send(batch).is_err() {
                                break;
                            }
                        }
                    }
                }
            }
        });

        Ok(Self { _watcher: watcher })
    }
}

fn relative_if_interesting(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let rel_str = rel.to_string_lossy().replace('\\', "/");
    if rel_str.is_empty() {
        return None;
    }
    let lower = rel_str.to_ascii_lowercase();
    if lower.starts_with(".git/")
        || lower == ".git"
        || lower.starts_with("target/")
        || lower.starts_with("node_modules/")
        || lower == ".typlite.json"
        || lower.ends_with(".tmp")
        || lower.ends_with(".swp")
        || lower.ends_with('~')
        || lower.ends_with(".pdf")
    {
        return None;
    }
    Some(rel_str)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn self_write_guard_tracks_recent_writes() {
        let guard = SelfWriteGuard::default();
        assert!(!guard.is_recent_self_write("sections/method.typ"));
        guard.mark_written("sections\\method.typ");
        assert!(guard.is_recent_self_write("sections/method.typ"));
    }
}
