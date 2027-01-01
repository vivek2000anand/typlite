<p align="center">
  <img src="assets/icon.svg" width="84" height="84" alt="Typlite logo" />
</p>

<h1 align="center">Typlite</h1>

<p align="center">
  A lightweight, self-contained local <a href="https://typst.app">Typst</a> editor written in Rust — built for writing academic papers (ICML / NeurIPS / ICLR templates) with live preview, bidirectional source↔preview jump, inline compiler diagnostics, and zero Node/Electron bloat. Runs as a native Edge WebView2 desktop app on Windows and as a pure-Rust local browser app (Chrome / Firefox) on macOS and Linux.
</p>

---

## Features

- **In-Process Typst 0.15.1 Compiler (`typst`, `typst-ide`, `typst-kit`, `typst-svg`, `typst-pdf`)**
  - Compiles live in memory after a configurable typing-idle pause (`500 ms` default) without thrashing disk or stalling keystrokes.
  - Background-priority compiler thread with capped Rayon/Tokio pools, queued edit coalescing, and lazy Frame-hashed SVG caching so multi-page papers recompile in ~20–30 ms.
  - Automatically reuses your standard local Typst package cache (`%LOCALAPPDATA%\typst\packages` and `%APPDATA%\typst\packages`) and downloads `@preview/...` packages from Typst Universe on demand.
  - One-click **Build PDF (`Ctrl+B`)**, plus an optional fallback action to build using an installed system `typst` CLI.
- **Bidirectional Source ↔ Preview Jump**
  - **Preview → Source:** click anywhere on a rendered page to jump directly to the exact file, line, and column (auto-opens `#include`d files like `sections/method.typ`).
  - **Source → Preview:** clicking in the editor (with `⇄ Sync` enabled, or `Ctrl+J` anytime) scrolls the preview and pulses a target beacon at the exact `(page, x, y)` location.
  - Switch between **Live** vector preview (lazy viewport-driven async-decoded `<img>` pages for crisp zero-freeze zooming and updates) and **PDF** mode (inspect the actual compiled PDF bytes and select text right in the same pane).
- **Mode-Aware Syntax Highlighting, Compiler Diagnostics & Autocomplete**
  - Mode-aware incremental Typst lexer separating `markup` prose from `#code`, `$math$`, raw blocks, and nested comments — English prose words, quotes, and numbers stay clean while Typst syntax highlights with surgical per-line DOM patching.
  - Inline wavy red/amber squiggles with hover popovers + clickable **Problems** drawer showing Typst error hints and traces.
  - Mode-aware debounced autocomplete (`Ctrl+Space` or `#`/`@`/`<` triggers) powered directly by `typst_ide::autocomplete`.
- **Opt-In Rich Text Mode for Markdown (`.md` / `.markdown`)**
  - Toggle `Raw | Rich` directly in the editor header when viewing Markdown files (hidden automatically for `.typ` and other files) for visual editing with a compact formatting toolbar, live Markdown block shortcuts, interactive checklists, GFM tables, project-relative images, and verbatim preservation of raw HTML blocks.
- **Organized Project Sidebar (Collapsible Folders, Images & Live Outline)**
  - **Files:** Collapsible nested folders (click any folder to collapse/expand, plus a **Collapse All / Expand All** toolbar toggle), create/rename/delete, and one-click `MAIN` entry-file switching.
  - **Images:** Supports `.svg`, `.png`, `.jpg`/`.jpeg`, `.webp`, and `.gif` with thumbnail gallery, native file picker, drag-and-drop upload, `Ctrl+V` clipboard screenshot paste directly into `images/paste-*.png`, and one-click `Insert #figure`.
  - **Outline:** Live heading tree with click-to-jump across multi-file projects.
- **AI-Friendly External Edit Reload**
  - Watches your project folder with `notify`. When an external AI tool edits `.typ`/`.bib` files or a script regenerates figures in `images/`, clean buffers auto-reload silently and recompile immediately; dirty buffers with unsaved edits show a non-destructive `[Reload from Disk]` / `[Keep My Edits]` banner.
- **Built-in ICML Two-Column Paper Template**
  - Create a ready-to-compile two-column ML conference paper (`main.typ`, `sections/method.typ`, `refs.bib`, `images/architecture.svg`) or a minimal single-column starter in two clicks.
- **Clear Versions, Packages, Folders, Fonts & Git Inspector**
  - Inspect embedded Typst engine version, detected system `typst` CLI, project-imported packages, searchable locally cached packages (with one-click `Insert #import`), all project/cache folder paths, loaded font families, and read-only Git branch/commit/dirty status (so you can keep using Git separately without editor bloat).

---

## Quick Start

### Prerequisites
- **Rust 1.92+** (`rustup`, no Node.js or npm required).
- **Windows (native desktop window):** Works with `x86_64-pc-windows-msvc` or stock `x86_64-pc-windows-gnu` (no external MinGW C toolchain required) and Microsoft Edge WebView2 Runtime (pre-installed on Windows 10/11).
- **Linux & macOS (local browser mode):** Pure-Rust build with **zero** WebKitGTK, GTK3, or Cocoa dependencies — just Rust and Chrome or Firefox.

### Build

**Windows (native desktop window):**
```powershell
# Builds an optimized release binary + packages it into .\dist\
.\build-release.ps1
```

Or plain Cargo (`x86_64-pc-windows-msvc`):
```powershell
cargo build --release
# Optional pure web-only binary on Windows (no WebView2/tao/wry/rfd):
cargo build --release --no-default-features
```

**Linux & macOS (local browser mode):**
```bash
cargo build --release
```

### Run

**Windows:**
```powershell
# Launch the desktop window (opens last project, or scaffolds an ICML starter paper on first run)
.\dist\typlite.exe

# Open a specific paper folder or .typ entry file
.\dist\typlite.exe C:\path\to\my-icml-paper

# Local browser mode (uses the same in-browser folder & file pickers as Linux/macOS)
.\dist\typlite.exe --web --port 4173
```

**Linux & macOS:**
```bash
# Starts a local loopback server (127.0.0.1) and opens Typlite in your default browser (Chrome/Firefox recommended)
./target/release/typlite ~/papers/my-icml-paper

# Bind a fixed port or print the URL without auto-opening a browser tab
./target/release/typlite --port 4173 --no-open ~/papers/my-icml-paper
```

---

## Keyboard Shortcuts

*(Use `Cmd` instead of `Ctrl` on macOS, except `Ctrl+Space` for autocomplete.)*

| Shortcut | Action |
|---|---|
| `Ctrl+S` | Save current file |
| `Ctrl+B` | Build PDF to disk (or Bold in Rich Markdown mode) |
| `Ctrl+J` | Locate editor cursor in preview |
| `Ctrl+F` / `Ctrl+H` | Find / Find & Replace |
| `Ctrl+Space` | Trigger Typst autocomplete |
| `Ctrl+/` | Toggle line comment |
| `Ctrl+\` | Toggle left sidebar |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | Zoom preview in / out / Fit Width |
| `Ctrl+V` (with image on clipboard) | Save screenshot into `images/` and insert `#figure` |

---

## Project Settings (`.typlite.json`)

Each project folder stores a small, human-readable `.typlite.json` (editable from the Settings modal or directly):

```json
{
  "settings_version": 1,
  "main_file": "main.typ",
  "output_pdf": "",
  "images_dir": "images",
  "live_debounce_ms": 500,
  "auto_save": false,
  "auto_build_on_save": false,
  "follow_cursor": true,
  "word_wrap": true,
  "font_size": 14,
  "theme": "light",
  "custom_font_paths": [],
  "system_typst_path": ""
}
```

---

## Architecture (Built to Be Easy to Extend)

Typlite is intentionally flat, small, and Node-free so it is easy to hack on and extend without breaking things:

```text
typlite/
├── Cargo.toml                 # Dependencies, Windows-only `desktop` feature & fast release profile
├── CHANGELOG.md               # Versioned release notes
├── AGENTS.md                  # Build workflow & responsiveness invariants for coding agents
├── .github/workflows/ci.yml   # Cross-platform CI (Linux, macOS, Windows desktop + web-only)
├── build.rs                   # Pure-Rust Windows .ico -> COFF .rsrc embedder + WebView2Loader copy
├── build-release.ps1          # One-command Windows release packager -> ./dist/
├── assets/                    # App icon (SVG, PNG, multi-resolution ICO)
├── crates/stacker-shim/       # Pure-Rust shim avoiding C/ASM build deps on stock windows-gnu
├── tools/mini-dlltool.rs      # Pure-Rust COFF import-lib helper for raw-dylib on stock windows-gnu
├── notes/                     # Self-contained Typst engineering notebook (openable in Typlite)
├── src/
│   ├── main.rs                # CLI args, thread caps, loopback server startup, native tao+wry window
│   ├── compiler.rs            # Background-priority 64 MiB stack Typst World/IdeWorld, lazy SVG cache, PDF, jump, outline, autocomplete
│   ├── project.rs             # Project tree, .typlite.json settings + migration, ICML & minimal templates
│   ├── env_info.rs            # Typst version, system CLI probe, package cache scan, fonts, read-only Git info
│   ├── watcher.rs             # notify filesystem watcher with debounce & self-write suppression
│   ├── state.rs               # Shared async state & WebSocket event broadcast
│   ├── server.rs              # Axum JSON REST + WebSocket API & statically embedded web assets
│   └── icon.rs                # Runtime window icon decoder
└── web/                       # Zero-build-step frontend embedded into the binary via include_str!
    ├── index.html             # Layout, collapsible tree toolbar & modals
    ├── style.css              # Light Editorial & Dark Slate themes, paint-only active line & pane containment
    ├── editor.js              # Zero-dependency mode-aware incremental Typst editor + diagnostics + autocomplete
    ├── markdown_editor.js     # Zero-dependency opt-in Rich Text WYSIWYG editor for .md / .markdown files
    └── app.js                 # Workspace controller, collapsible tree, typing-idle scheduler, async <img> preview, jump & WS sync
```

### Local HTTP & WebSocket API
All UI features communicate with the Rust backend over a local loopback `axum` server (`127.0.0.1:<ephemeral>`):
- `GET /api/project`, `POST /api/project/open`, `POST /api/project/create`
- `GET/PUT/DELETE /api/file`, `POST /api/file/create`, `POST /api/file/rename`
- `POST /api/buffer`, `POST /api/compile`, `POST /api/build`, `GET /api/pdf`, `GET /api/page/{index}`
- `GET /api/asset/{*path}`, `POST /api/images/upload`, `POST /api/images/paste`
- `POST /api/jump/to-preview`, `POST /api/jump/to-source`, `POST /api/complete`
- `GET /api/env`, `GET/PUT /api/settings`, `GET /api/fs/list`, `POST /api/reveal`, `WS /ws`

---

## Documentation & Changelog

- See [CHANGELOG.md](CHANGELOG.md) for release notes and version history.
- See [notes/README.md](notes/README.md) for the Typst engineering notebook covering architecture, design decisions, and latency benchmarks.

---

## License

MIT + NO CLAUDE License (`LicenseRef-MITNC-1.0`) — see [LICENSE](LICENSE).
