<p align="center">
  <img src="assets/icon.svg" width="84" height="84" alt="Typlite logo" />
</p>

<h1 align="center">Typlite</h1>

<p align="center">
  A lightweight, self-contained local <a href="https://typst.app">Typst</a> editor written in Rust — built for writing academic papers (ICML / NeurIPS / ICLR templates) with live preview, bidirectional source↔preview jump, inline compiler diagnostics, and zero Node/Electron bloat.
</p>

---

## Features

- **In-Process Typst 0.15.1 Compiler (`typst`, `typst-ide`, `typst-kit`, `typst-svg`, `typst-pdf`)**
  - Compiles live in memory as you type (like `typst watch`, without thrashing disk).
  - Automatically reuses your standard local Typst package cache (`%LOCALAPPDATA%\typst\packages` and `%APPDATA%\typst\packages`) and downloads `@preview/...` packages from Typst Universe on demand.
  - One-click **Build PDF (`Ctrl+B`)**, plus an optional fallback action to build using an installed system `typst` CLI.
- **Bidirectional Source ↔ Preview Jump**
  - **Preview → Source:** click anywhere on a rendered page to jump directly to the exact file, line, and column (auto-opens `#include`d files like `sections/method.typ`). Click-and-drag still selects text normally.
  - **Source → Preview:** clicking in the editor (with `⇄ Sync` enabled, or `Ctrl+J` anytime) scrolls the preview and pulses a target beacon at the exact `(page, x, y)` location.
  - Switch between **Live** vector preview (per-page hash diffing for zero flicker) and **PDF** mode (inspect the actual compiled PDF bytes right in the same pane).
- **Syntax Highlighting, Compiler Diagnostics & Autocomplete**
  - Typst markup, headings, `$math$`, `#code`, units (`9.5pt`, `0.72in`), `<labels>`, `@citations`, comments, raw blocks, plus `.bib` highlighting.
  - Inline wavy red/amber squiggles with hover popovers + clickable **Problems** drawer showing Typst error hints and traces.
  - `Ctrl+Space` autocomplete powered directly by `typst_ide::autocomplete`.
- **AI-Friendly External Edit Reload**
  - Watches your project folder with `notify`. When an external AI tool edits `.typ`/`.bib` files or a script regenerates figures in `images/`, clean buffers auto-reload silently and recompile immediately; dirty buffers with unsaved edits show a non-destructive `[Reload from Disk]` / `[Keep My Edits]` banner.
- **First-Class `images/` Workflow**
  - Supports `.svg`, `.png`, `.jpg`/`.jpeg`, `.webp`, and `.gif`.
  - Sidebar thumbnail gallery, native file picker, drag-and-drop upload, `Ctrl+V` clipboard screenshot paste directly into `images/paste-*.png`, and one-click `Insert #figure`.
- **Built-in ICML Two-Column Paper Template**
  - Create a ready-to-compile two-column ML conference paper (`main.typ`, `sections/method.typ`, `refs.bib`, `images/architecture.svg`) or a minimal single-column starter in two clicks.
- **Clear Versions, Packages, Folders, Fonts & Git Inspector**
  - Inspect embedded Typst engine version, detected system `typst` CLI, project-imported packages, searchable locally cached packages (with one-click `Insert #import`), all project/cache folder paths, loaded font families, and read-only Git branch/commit/dirty status (so you can keep using Git separately without editor bloat).

---

## Quick Start

### Prerequisites (Windows)
- **Rust 1.92+** (`rustup`, works with either `x86_64-pc-windows-msvc` or stock `x86_64-pc-windows-gnu` — no Node.js, npm, or external MinGW C toolchain required).
- **Microsoft Edge WebView2 Runtime** (pre-installed on Windows 10/11).

### Build

```powershell
# Builds an optimized release binary + packages it into .\dist\
.\build-release.ps1
```

Or on `x86_64-pc-windows-msvc`, plain Cargo works directly:
```powershell
cargo build --release
```

### Run

```powershell
# Launch the desktop window (opens last project, or scaffolds an ICML starter paper on first run)
.\dist\typlite.exe

# Open a specific paper folder or .typ entry file
.\dist\typlite.exe C:\path\to\my-icml-paper

# Optional browser mode (handy for DevTools while customizing the UI)
.\dist\typlite.exe --web --port 4173
```

---

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+S` | Save current file |
| `Ctrl+B` | Build PDF to disk |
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
  "main_file": "main.typ",
  "output_pdf": "",
  "images_dir": "images",
  "live_debounce_ms": 120,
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
├── Cargo.toml                 # Dependencies & fast release profile
├── build.rs                   # Pure-Rust Windows .ico -> COFF .rsrc embedder + WebView2Loader copy
├── build-release.ps1          # One-command Windows release packager -> ./dist/
├── assets/                    # App icon (SVG, PNG, multi-resolution ICO)
├── crates/stacker-shim/       # Pure-Rust shim avoiding C/ASM build deps on stock windows-gnu
├── tools/mini-dlltool.rs      # Pure-Rust COFF import-lib helper for raw-dylib on stock windows-gnu
├── src/
│   ├── main.rs                # CLI args, loopback server startup, native tao+wry window
│   ├── compiler.rs            # Dedicated 64 MiB stack Typst World/IdeWorld, SVG/PDF, jump, outline, autocomplete
│   ├── project.rs             # Project tree, .typlite.json settings, ICML & minimal templates
│   ├── env_info.rs            # Typst version, system CLI probe, package cache scan, fonts, read-only Git info
│   ├── watcher.rs             # notify filesystem watcher with debounce & self-write suppression
│   ├── state.rs               # Shared async state & WebSocket event broadcast
│   ├── server.rs              # Axum JSON REST + WebSocket API & statically embedded web assets
│   └── icon.rs                # Runtime window icon decoder
└── web/                       # Zero-build-step frontend embedded into the binary via include_str!
    ├── index.html             # Layout & modals
    ├── style.css              # Light Editorial & Dark Slate themes
    ├── editor.js              # Zero-dependency Typst highlighted editor + diagnostics + autocomplete
    └── app.js                 # Workspace controller, SVG diffing, bidirectional jump, WebSocket sync
```

### Local HTTP & WebSocket API
All UI features communicate with the Rust backend over a local loopback `axum` server (`127.0.0.1:<ephemeral>`):
- `GET /api/project`, `POST /api/project/open`, `POST /api/project/create`
- `GET/PUT/DELETE /api/file`, `POST /api/file/create`, `POST /api/file/rename`
- `POST /api/buffer`, `POST /api/compile`, `POST /api/build`, `GET /api/pdf`, `GET /api/page/{index}`
- `GET /api/asset/{*path}`, `POST /api/images/upload`, `POST /api/images/paste`
- `POST /api/jump/to-preview`, `POST /api/jump/to-source`, `POST /api/complete`
- `GET /api/env`, `GET/PUT /api/settings`, `POST /api/reveal`, `WS /ws`

---

## License

MIT + NO CLAUDE License (`LicenseRef-MITNC-1.0`) — see [LICENSE](LICENSE).
