# AGENTS.md — Typlite

Lightweight, zero-Node, single-binary local Typst editor written in Rust (`typst` 0.15.1 + `axum`, with native `tao`/`wry` WebView2 desktop on Windows and pure-Rust local browser mode on macOS and Linux). Read `notes/state.typ`, `notes/architecture.typ`, and `notes/decisions.typ` before making structural changes.

## Build & Verify

- Close any running `typlite.exe` before building (`dist/typlite.exe` is locked while open).
- Build and package the release binary (`dist/typlite.exe` + `dist/WebView2Loader.dll`):
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\build-release.ps1
  ```
- Frontend files in `web/` are statically embedded into the Rust binary via `include_str!` in `src/server.rs` — any `web/` edit requires rebuilding.
- Verify headlessly with `--web --port <port> <project_dir>` and probe `/api/project`, `/api/compile`, `/api/buffer`, `/api/page/0`, and `/api/jump/to-preview`.

## Design Invariants

- **Zero Node/bundler bloat:** Keep `web/` plain, modular HTML/CSS/JS with no build step.
- **Editor responsiveness (`web/editor.js`, `web/style.css`):** Never re-tokenize or rebuild `.editor-highlight.innerHTML` on cursor click/arrow move; keep `.active-line` paint-only (`box-shadow`, no margin/padding reflow); keep the Typst lexer mode-aware (`markup` prose vs `#code` vs `$math$`) and incrementally patched per line.
- **Preview & compiler (`src/compiler.rs`, `web/app.js`):** Keep `/api/buffer` single-flight + worker-coalesced; keep `do_compile()` Frame-hashed with lazy on-demand SVG rendering (`svg_cache`) and `IntersectionObserver` viewport loading.

## Engineering Notes (`notes/`)

- Self-contained Typst notebook (zero `@preview` deps; openable in Typlite itself).
- Log meaningful changes and benchmarks in `notes/days/YYYY-MM-DD.typ`, update `notes/state.typ` and `notes/decisions.typ` when behavior or design changes, and rebuild via `notes/build.ps1`.
