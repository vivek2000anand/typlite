#import "../lib.typ": *

= January 1st 2027

== Cross Platform Local Browser Edition (Linux, macOS, and Windows)

Typlite previously required `tao`, `wry`, `rfd`, and `png` on every target OS. Building on Linux or macOS would have forced system WebKitGTK, GTK3, or Cocoa dependencies and introduced untested WebKit rendering differences in `contenteditable` and native menus.

We extended Typlite to Linux and macOS as a pure Rust single binary that runs the local loopback server (`127.0.0.1`) and opens in Chrome or Firefox, while keeping the Windows native Edge WebView2 desktop window unchanged.

== Changes Implemented

=== 1. Windows Only Optional Desktop Dependencies (`Cargo.toml`, `build.rs`, `src/icon.rs`, `src/main.rs`)
- Moved `tao`, `wry`, `rfd`, and `png` under `[target.'cfg(windows)'.dependencies]` behind the `desktop` feature (`default = ["desktop"]`).
- Plain `cargo build --release` on Linux and macOS pulls zero GUI or WebView crates and defaults directly to local browser mode with graceful `Ctrl+C` shutdown via `tokio::signal::ctrl_c()`.
- Windows keeps the native WebView2 desktop build by default and supports pure web builds via `cargo build --release --no-default-features`.
- Updated `build.rs` so `WebView2Loader.dll` copies only when `CARGO_FEATURE_DESKTOP` is set, and also mirrors the DLL into `deps/` so `cargo test --release` passes on `windows-gnu`.

=== 2. Folder Browser API and Cross Platform OS Helpers (`src/project.rs`, `src/server.rs`, `src/state.rs`, `src/env_info.rs`, `src/watcher.rs`)
- Added `RuntimeCapabilities` (`mode`, `platform`, `native_dialogs`) to `AppState` and `GET /api/project`.
- Added `GET /api/fs/list` backed by `list_subdirectories()` with leading `~` expansion, alphabetical sorting, hidden folder filtering, `.typ` project badges, and OS filesystem root discovery.
- Wired `expand_user_path()` into `POST /api/project/open` and `POST /api/project/create`, and returned clean HTTP `501` JSON errors from `/api/dialog/*` when running in web mode.
- Added macOS Finder selection (`open -R`) in `/api/reveal`, Unix `typst` CLI search paths in `src/env_info.rs`, and case sensitive path tracking on Linux in `SelfWriteGuard` and `record_recent_project`.

=== 3. Browser Mode UI and OS Aware Labels (`web/index.html`, `web/style.css`, `web/app.js`, `web/editor.js`)
- Added a reusable Folder Browser modal (`#modal-folder-browser`) for opening projects and choosing parent folders in web mode, plus a hidden `<input type="file">` image picker for `+ Add Images`.
- Added `applyRuntimeCapabilitiesToUi()` to adapt file manager copy (`Explorer`, `Finder`, `File Manager`), shortcut labels (`Ctrl` vs `Cmd` on macOS, keeping `Ctrl+Space` for autocomplete), CLI and font placeholders, and the Environment modal Runtime Mode card.
- Enabled `Cmd+/` alongside `Ctrl+/` in `web/editor.js` and added topmost modal dismissal on `Escape`.

=== 4. Automated Cross Platform CI (`.github/workflows/ci.yml`)
- Added a GitHub Actions matrix testing Linux (`ubuntu-latest`), macOS (`macos-latest`), and Windows (`windows-latest`, desktop and web builds) with `cargo test` and live loopback API plus Typst compile verification.

== Verification and Measurements

#table(
  columns: (1.6fr, 1fr),
  stroke: (x: none, y: 0.5pt + border),
  inset: 6pt,
  [*Check*], [*Result*],
  [`cargo test --release` (desktop)], [5/5 passed (`0.02 s`)],
  [`cargo test --release --no-default-features` (web)], [5/5 passed (`0.02 s`)],
  [JS syntax and DOM ID audit (`node`)], [All 3 files valid, 132 DOM IDs and 3 OS profiles verified],
  [Standalone web binary E2E (no `WebView2Loader.dll`, no `--web` flag)], [PASS, 14 pages compiled in `4 ms`, `/api/fs/list`, create/open, multipart SVG upload, jump, HTTP `501` dialog guards],
  [Desktop binary `--web` mode E2E], [PASS, 14 pages compiled in `7 ms`, `native_dialogs=false`],
)
