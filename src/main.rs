#![cfg_attr(all(not(debug_assertions), windows, feature = "desktop"), windows_subsystem = "windows")]

mod compiler;
mod env_info;
mod icon;
mod project;
mod server;
mod state;
mod watcher;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::mpsc;

#[cfg(all(windows, feature = "desktop"))]
use tao::dpi::LogicalSize;
#[cfg(all(windows, feature = "desktop"))]
use tao::event::{Event, WindowEvent};
#[cfg(all(windows, feature = "desktop"))]
use tao::event_loop::{ControlFlow, EventLoop};
#[cfg(all(windows, feature = "desktop"))]
use tao::window::WindowBuilder;
#[cfg(all(windows, feature = "desktop"))]
use wry::WebViewBuilder;

struct CliArgs {
    project_path: Option<PathBuf>,
    web_only: bool,
    no_open: bool,
    port: u16,
}

fn parse_args() -> CliArgs {
    let mut project_path = None;
    let mut web_only = !cfg!(all(windows, feature = "desktop"));
    let mut no_open = false;
    let mut port = 0u16;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--web" | "-w" => web_only = true,
            "--no-open" => no_open = true,
            "--port" | "-p" => {
                if let Some(val) = args.next() {
                    if let Ok(parsed) = val.parse::<u16>() {
                        port = parsed;
                    }
                }
            }
            "--help" | "-h" => {
                let default_mode = if cfg!(all(windows, feature = "desktop")) {
                    "native desktop window (or --web for browser mode)"
                } else {
                    "local browser mode (opens in your default browser)"
                };
                println!(
                    "typlite {} — Lightweight local Typst editor\n\
                     Default mode: {}\n\n\
                     USAGE:\n  typlite [PROJECT_DIR_OR_MAIN_TYP] [OPTIONS]\n\n\
                     OPTIONS:\n  --web, -w       Serve in your default web browser instead of native window\n  \
                     --port, -p <N>  Bind to a specific localhost port (default: ephemeral)\n  \
                     --no-open       In web mode, print the URL without auto-opening a browser tab\n  \
                     --help, -h      Show this help message",
                    env!("CARGO_PKG_VERSION"),
                    default_mode
                );
                std::process::exit(0);
            }
            other if !other.starts_with('-') && project_path.is_none() => {
                project_path = Some(PathBuf::from(other));
            }
            _ => {}
        }
    }

    CliArgs {
        project_path,
        web_only,
        no_open,
        port,
    }
}

fn main() {
    let args = parse_args();
    let runtime = state::RuntimeCapabilities::detect(args.web_only);

    // Cap Rayon's global pool before any threads spawn so Typst compilation never saturates
    // all logical cores and starves the native window or browser UI.
    if std::env::var_os("RAYON_NUM_THREADS").is_none() {
        let cores = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4);
        let rayon_threads = (cores / 2).clamp(1, 4);
        // SAFETY: invoked at process startup before spawning any background threads.
        unsafe {
            std::env::set_var("RAYON_NUM_THREADS", rayon_threads.to_string());
        }
    }

    let (project_root, main_override) = match project::resolve_startup_project(args.project_path) {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("typlite startup error: {err}");
            std::process::exit(1);
        }
    };

    #[cfg(all(windows, feature = "desktop"))]
    let project_name = project_root
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("Paper")
        .to_string();

    let (port_tx, port_rx) = mpsc::channel::<Result<SocketAddr, String>>();
    let bind_port = args.port;
    let is_web_mode = args.web_only;
    let server_runtime = runtime.clone();

    // Spin up local loopback Axum HTTP + WebSocket server on a background Tokio runtime
    let server_handle = std::thread::Builder::new()
        .name("typlite-server".to_string())
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .expect("failed to build Tokio runtime");

            rt.block_on(async move {
                let (app_state, watcher_rx) =
                    state::AppState::new(project_root, main_override, server_runtime);
                app_state.spawn_watcher_loop(watcher_rx);

                // Kick off initial warm compile immediately while window/browser initializes
                let warm_state = app_state.clone();
                tokio::spawn(async move {
                    let compile = warm_state.engine.compile(None, false).await;
                    let mut ctx = warm_state.ctx.write().await;
                    ctx.last_compile = Some(compile);
                });

                let router = server::build_router(app_state);
                let listener = match tokio::net::TcpListener::bind(("127.0.0.1", bind_port)).await {
                    Ok(l) => l,
                    Err(e) => {
                        let _ = port_tx.send(Err(format!("Failed to bind localhost:{bind_port}: {e}")));
                        return;
                    }
                };
                let addr = match listener.local_addr() {
                    Ok(a) => a,
                    Err(e) => {
                        let _ = port_tx.send(Err(e.to_string()));
                        return;
                    }
                };
                let _ = port_tx.send(Ok(addr));
                if is_web_mode {
                    let _ = axum::serve(listener, router)
                        .with_graceful_shutdown(async {
                            let _ = tokio::signal::ctrl_c().await;
                            println!("\nStopping Typlite server...");
                        })
                        .await;
                } else {
                    let _ = axum::serve(listener, router).await;
                }
            });
        })
        .expect("failed to spawn server thread");

    let addr = match port_rx.recv() {
        Ok(Ok(addr)) => addr,
        Ok(Err(err)) => {
            eprintln!("typlite server error: {err}");
            std::process::exit(1);
        }
        Err(_) => {
            eprintln!("typlite server exited unexpectedly");
            std::process::exit(1);
        }
    };

    let url = format!("http://{addr}/");
    println!("Typlite {} ({}) running at {url}", env!("CARGO_PKG_VERSION"), runtime.mode);

    if is_web_mode {
        println!("Press Ctrl+C to stop.");
        if !args.no_open {
            if let Err(err) = open::that(&url) {
                eprintln!("Could not auto-open browser ({err}). Open {url} manually in Chrome or Firefox.");
            }
        }
        let _ = server_handle.join();
        return;
    }

    #[cfg(all(windows, feature = "desktop"))]
    launch_native_window(&url, &format!("Typlite — {project_name}"));
}

#[cfg(all(windows, feature = "desktop"))]
fn launch_native_window(url: &str, title: &str) {
    let event_loop = EventLoop::new();
    let mut wb = WindowBuilder::new()
        .with_title(title)
        .with_inner_size(LogicalSize::new(1460.0, 920.0))
        .with_min_inner_size(LogicalSize::new(900.0, 600.0));

    if let Some(win_icon) = icon::load_window_icon() {
        wb = wb.with_window_icon(Some(win_icon));
    }

    let window = wb.build(&event_loop).expect("failed to create native window");

    // On Windows WebView2, store profile cache under %LOCALAPPDATA%\typlite\webview2
    let mut webview_builder = WebViewBuilder::new()
        .with_url(url)
        .with_devtools(cfg!(debug_assertions));

    #[cfg(windows)]
    {
        use wry::WebViewBuilderExtWindows;
        webview_builder = webview_builder.with_browser_accelerator_keys(false);
    }

    let _webview = webview_builder
        .build(&window)
        .expect("failed to initialize WebView2 — ensure Microsoft Edge WebView2 Runtime is installed");

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        if let Event::WindowEvent {
            event: WindowEvent::CloseRequested,
            ..
        } = event
        {
            *control_flow = ControlFlow::Exit;
        }
    });
}
