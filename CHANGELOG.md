# Changelog

All notable changes to **Typlite** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2027-01-01

### Added
- **Cross-platform local browser mode (Linux, macOS & Windows):** Made `tao`, `wry`, `rfd`, and `png` Windows-only optional dependencies behind the `desktop` Cargo feature (`default = ["desktop"]`). On Linux and macOS, plain `cargo build --release` now builds a pure-Rust single binary with zero WebKitGTK, GTK3, Cocoa, or native GUI dependencies that starts `127.0.0.1:<port>`, opens in your local browser (Chrome / Firefox), and shuts down cleanly on `Ctrl+C`. Windows retains the native Edge WebView2 desktop window by default and also supports pure web-only builds via `cargo build --release --no-default-features`.
- **In-browser Folder Browser modal & `/api/fs/list` endpoint:** Added a local directory browser (`GET /api/fs/list`) with `~` home-directory expansion, `.typ` folder badges, quick Home / Current / Root navigation, hidden-folder toggle, and direct path input so web mode can open existing projects and choose parent folders for new projects without native OS dialogs.
- **Browser-native image file picker:** In web mode (`--web` or non-desktop builds), `+ Add Images` opens the browser's `<input type="file">` picker and uploads directly to `POST /api/images/upload`.
- **Runtime capability reporting & OS-aware UI (`RuntimeCapabilities`):** Exposed `runtime: { mode, platform, native_dialogs }` on `GET /api/project` and displayed it in the Environment modal. UI copy and shortcuts automatically adapt to Windows (`Explorer`, `Ctrl`), macOS (`Finder`, `Cmd`, `open -R` reveal, `Cmd+/` comment toggle), and Linux (`File Manager`, `Ctrl`).
- **Cross-platform CI & Rust unit tests (`.github/workflows/ci.yml`):** Added unit tests in `src/project.rs` and `src/watcher.rs` plus a GitHub Actions matrix testing Linux (`ubuntu-latest`), macOS (`macos-latest`), and Windows (`windows-latest`, desktop + web-only) with live HTTP API and Typst compile verification.

### Changed
- **Cross-platform OS helpers (`src/env_info.rs`, `src/watcher.rs`, `src/project.rs`, `src/server.rs`, `build.rs`):** Added Unix system `typst` CLI search paths (`~/.cargo/bin/typst`, `~/.local/bin/typst`, `/opt/homebrew/bin/typst`, `/usr/local/bin/typst`), preserved case-sensitive path tracking on Linux in `SelfWriteGuard` and recent-projects deduplication, returned clean HTTP `501` JSON responses if `/api/dialog/*` is called in web mode, and updated `build.rs` to copy `WebView2Loader.dll` into `deps/` only when the `desktop` feature is active.

## [0.2.1] - 2027-01-01

### Added
- **Rich Text editing mode for Markdown files (`web/markdown_editor.js`):** Added an opt-in `Raw | Rich` toggle in the editor header when editing `.md` / `.markdown` files (hidden automatically for `.typ`, `.bib`, and other source files). Includes a zero-dependency bidirectional Markdown/HTML editor supporting headings, inline formatting, inline/fenced code blocks, nested lists, interactive task checklists, blockquotes, GFM tables, links, project-relative images via `/api/asset/`, preserved raw HTML blocks, formatting toolbar, `Ctrl+B`/`Ctrl+I`/`Ctrl+K`/`Ctrl+\`` shortcuts, live block shortcuts (`# `, `- `, `1. `, `> `, `[] `, ```` ``` ````, `---`), clipboard image paste, and full sync with buffer dirty state, `Ctrl+S` save, and external disk reload.

## [0.2.0] - 2026-12-29

### Added
- **Collapsible folders in the Files sidebar:** Click any folder row to collapse or expand its contents with an animated chevron (`▾` / `▸`). Nested folder states are preserved across parent toggles, refreshes, and external-edit reloads, reset cleanly on project switch, auto-expand when creating or renaming files inside collapsed folders, and stay synced on folder rename/delete.
- **Collapse All / Expand All toolbar button:** One-click toggle in the Files panel header to collapse or expand every folder in the project tree.
- **Mode-aware Typst syntax lexer (`web/editor.js`):** Tracks cross-line `markup`, `code`, `math`, `raw`, and nested `/* ... */` block-comment modes so ordinary English prose words (`and`, `or`, `in`, `not`, `if`, `for`, `let`, `set`, `show`, `as`, `none`, `auto`, `true`, `false`), `"quoted prose"`, `Note:`, `model(s)`, and prose numbers stay plain text while Typst `#code` and `$math$` highlight accurately.
- **Typing-idle live compile gate:** Raised default `live_debounce_ms` from `120 ms` to `500 ms` (configurable `50–3000 ms` in Settings) with automatic `settings_version` migration of untouched legacy `120 ms` `.typlite.json` files. Added a static `Waiting…` compile status indicator during typing bursts.
- **Self-contained engineering notes (`notes/`) & agent guide (`AGENTS.md`):** Added a zero-dependency Typst engineering notebook (`notes/main.typ`, `state.typ`, `architecture.typ`, `decisions.typ`, `days/`) openable directly in Typlite.

### Changed
- **Zero-freeze isolated vector preview (`web/app.js`, `web/style.css`):** Replaced inline `<svg>` DOM injection (4,000+ DOM nodes and 2,000+ `<use>` ShadowRoots per page) with double-buffered, async-decoded `<img class="page-svg-img" decoding="async">` backed by `Blob` object URLs (1 DOM node per page, zero flash, automatic `URL.revokeObjectURL` cleanup). Added sequential viewport-center-first page pumping with `IntersectionObserver` (`300px` margin), CSS `contain: layout style paint` pane isolation, and immediate `AbortController` pause/cancel whenever the user resumes typing.
- **Lazy Frame-hashed SVG rendering (`src/compiler.rs`, `src/server.rs`):** `do_compile()` now hashes each page's `Frame` + `fill` in microseconds instead of eagerly serializing every page to SVG, cutting 17-page ICML paper compile time ~8x (`155 ms` → `19–32 ms`). Page SVGs render lazily on demand with an LRU-capped hash cache (`128` entries), `?h=<hash>` staleness validation, queued `UpdateBuffer` coalescing, and `reply.is_closed()` cancellation checks.
- **Surgical incremental editor rendering (`web/editor.js`, `web/style.css`):** Replaced full-document re-tokenization and `innerHTML` rebuilds with prefix/suffix line diffing (`0.20 ms`/keystroke on a 672-line paper), O(1) cursor-line toggling (`0.001 ms`/click) using paint-only `box-shadow` for `.active-line`, signature-diffed Outline/Problems/Diagnostics updates, and O(line) caret coordinate measurement.
- **Mode-aware debounced autocomplete & click-to-preview sync:** Scoped `.` autocomplete triggers to `#code`/`$math$`/`#ident.` contexts (never prose, comments, strings, or raw blocks), debounced implicit autocomplete (`140 ms` / `90 ms`) with unsaved buffer overlay sync on `POST /api/complete`, and debounced/aborted click-to-preview jumps (`35 ms` + `AbortController`).
- **Background compiler OS priority & thread caps (`src/main.rs`, `src/compiler.rs`):** Capped `RAYON_NUM_THREADS` to `clamp(cores / 2, 1, 4)` when unset, capped Tokio loopback server workers to `2`, and lowered the `typst-compiler` worker thread priority to `THREAD_PRIORITY_BELOW_NORMAL` on Windows so compilation never starves WebView2 input/paint.

### Fixed
- Eliminated false keyword/string/number syntax highlighting in academic prose.
- Fixed typing and cursor-click sluggishness on large multi-page Typst papers.
- Fixed intermittent input freezes when resuming typing during an in-flight compile or preview update.

## [0.1.0] - 2026-12-28

### Added
- Initial release of Typlite: single-binary local Typst 0.15.1 desktop editor (`tao`/`wry` WebView2 + loopback `axum` server) with zero Node/Electron dependencies.
- Live in-memory compilation, one-click PDF build (`Ctrl+B`) with optional system `typst` CLI fallback, and Live vector / PDF preview toggle.
- Bidirectional Source ↔ Preview jump via `typst-ide`, inline diagnostics + Problems drawer, live Document Outline, and `Ctrl+Space` autocomplete.
- Project file tree, `images/` gallery with drag-and-drop upload and `Ctrl+V` clipboard screenshot paste, ICML two-column and minimal starter templates, `notify` external-edit auto-reload, and Versions/Packages/Fonts/Git Environment inspector.
- Light Editorial and Dark Slate themes and per-project `.typlite.json` settings.
