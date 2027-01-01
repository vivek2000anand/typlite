use crate::compiler::{CompileResult, TypstEngine};
use crate::project::{
    load_project_settings, record_recent_project, scan_project_tree, FileEntry, ImageAsset,
    ProjectSettings,
};
use crate::watcher::{ProjectWatcher, SelfWriteGuard};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{broadcast, mpsc, RwLock};

#[derive(Debug, Clone, Serialize)]
pub struct RuntimeCapabilities {
    pub mode: String,         // "desktop" | "web"
    pub platform: String,     // "windows" | "macos" | "linux"
    pub native_dialogs: bool, // true only in native Windows desktop mode
}

impl RuntimeCapabilities {
    pub fn detect(web_mode: bool) -> Self {
        let platform = if cfg!(target_os = "macos") {
            "macos"
        } else if cfg!(windows) {
            "windows"
        } else {
            "linux"
        };
        let has_native_desktop = cfg!(all(windows, feature = "desktop")) && !web_mode;
        Self {
            mode: if has_native_desktop { "desktop" } else { "web" }.to_string(),
            platform: platform.to_string(),
            native_dialogs: has_native_desktop,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ProjectSnapshot {
    pub root: String,
    pub name: String,
    pub settings: ProjectSettings,
    pub files: Vec<FileEntry>,
    pub images: Vec<ImageAsset>,
    pub recent_projects: Vec<String>,
    pub initial_file: String,
    pub runtime: RuntimeCapabilities,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsEvent {
    CompileResult {
        result: CompileResult,
    },
    ExternalChange {
        paths: Vec<String>,
        files: Vec<FileEntry>,
        images: Vec<ImageAsset>,
    },
    ProjectSwitched {
        project: ProjectSnapshot,
        compile: CompileResult,
    },
}

pub struct ProjectContext {
    pub root: PathBuf,
    pub settings: ProjectSettings,
    pub recent_projects: Vec<String>,
    pub last_compile: Option<CompileResult>,
    pub watcher: Option<ProjectWatcher>,
}

#[derive(Clone)]
pub struct AppState {
    pub engine: TypstEngine,
    pub ctx: Arc<RwLock<ProjectContext>>,
    pub write_guard: SelfWriteGuard,
    pub events: broadcast::Sender<WsEvent>,
    pub watcher_tx: mpsc::UnboundedSender<Vec<String>>,
    pub runtime: RuntimeCapabilities,
}

impl AppState {
    pub fn new(
        root: PathBuf,
        initial_main_override: Option<String>,
        runtime: RuntimeCapabilities,
    ) -> (Self, mpsc::UnboundedReceiver<Vec<String>>) {
        let mut settings = load_project_settings(&root);
        if let Some(ov) = initial_main_override {
            if root.join(&ov).is_file() {
                settings.main_file = ov;
            }
        }
        let cfg = record_recent_project(&root);
        let engine = TypstEngine::spawn(root.clone(), &settings);
        let write_guard = SelfWriteGuard::default();
        let (events, _) = broadcast::channel(64);
        let (watcher_tx, watcher_rx) = mpsc::unbounded_channel();

        let watcher = ProjectWatcher::start(root.clone(), write_guard.clone(), watcher_tx.clone()).ok();

        let ctx = ProjectContext {
            root,
            settings,
            recent_projects: cfg.recent_projects,
            last_compile: None,
            watcher,
        };

        let state = Self {
            engine,
            ctx: Arc::new(RwLock::new(ctx)),
            write_guard,
            events,
            watcher_tx,
            runtime,
        };

        (state, watcher_rx)
    }

    pub async fn snapshot(&self) -> ProjectSnapshot {
        let ctx = self.ctx.read().await;
        let (files, images) = scan_project_tree(&ctx.root);
        let name = ctx
            .root
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("project")
            .to_string();
        ProjectSnapshot {
            root: ctx.root.to_string_lossy().to_string(),
            name,
            settings: ctx.settings.clone(),
            files,
            images,
            recent_projects: ctx.recent_projects.clone(),
            initial_file: ctx.settings.main_file.clone(),
            runtime: self.runtime.clone(),
        }
    }

    pub async fn switch_project(&self, new_root: PathBuf) -> Result<(ProjectSnapshot, CompileResult), String> {
        if !new_root.is_dir() {
            return Err(format!("Folder does not exist: {}", new_root.display()));
        }
        let settings = load_project_settings(&new_root);
        let cfg = record_recent_project(&new_root);
        let new_watcher = ProjectWatcher::start(
            new_root.clone(),
            self.write_guard.clone(),
            self.watcher_tx.clone(),
        )
        .ok();

        let compile = self
            .engine
            .set_project(
                new_root.clone(),
                settings.main_file.clone(),
                settings.custom_font_paths.clone(),
            )
            .await;

        {
            let mut ctx = self.ctx.write().await;
            ctx.root = new_root;
            ctx.settings = settings;
            ctx.recent_projects = cfg.recent_projects;
            ctx.last_compile = Some(compile.clone());
            ctx.watcher = new_watcher;
        }

        let snap = self.snapshot().await;
        let _ = self.events.send(WsEvent::ProjectSwitched {
            project: snap.clone(),
            compile: compile.clone(),
        });
        Ok((snap, compile))
    }

    pub fn spawn_watcher_loop(&self, mut rx: mpsc::UnboundedReceiver<Vec<String>>) {
        let state = self.clone();
        tokio::spawn(async move {
            while let Some(paths) = rx.recv().await {
                let root = { state.ctx.read().await.root.clone() };
                let (files, images) = scan_project_tree(&root);
                let _ = state.events.send(WsEvent::ExternalChange {
                    paths,
                    files,
                    images,
                });

                // Trigger background recompile after external edit (e.g. AI edit or new figure)
                let compile = state.engine.compile(None, true).await;
                {
                    let mut ctx = state.ctx.write().await;
                    ctx.last_compile = Some(compile.clone());
                }
                let _ = state.events.send(WsEvent::CompileResult { result: compile });
            }
        });
    }
}
