#import "lib.typ": *

= Architecture & Internals <sec:architecture>

Typlite is a self contained, single binary local Typst editor written in Rust with zero Node.js or Electron runtime dependencies. The frontend embeds statically into the binary via `include_str!` and runs over a local ephemeral loopback Axum HTTP and WebSocket server (`127.0.0.1:<port>`). On Windows, the default `desktop` feature opens the UI in a native `tao` + `wry` Edge WebView2 window. On macOS and Linux (and Windows with `--no-default-features` or `--web`), Typlite compiles with zero GUI crates and opens directly in a local browser (Chrome or Firefox).

== High-Level Data Flow

#table(
  columns: (auto, 1fr),
  stroke: (x: none, y: 0.5pt + border),
  inset: 6pt,
  [*Layer*], [*Responsibility*],
  [`src/main.rs`], [Parses CLI args (`--web`, `--port`, optional project/file path), caps Rayon/Tokio thread pools, binds `127.0.0.1` Axum server, spawns native `tao`/`wry` window.],
  [`src/compiler.rs`], [Dedicated 64 MiB stack background thread running `CompilerWorker` + `LocalWorld` (`typst` 0.15.1, `typst-ide`, `typst-kit`, `typst-svg`, `typst-pdf`). Coalesces queued buffer updates, compiles in memory, hashes page frames, renders SVGs lazily on demand with a hash-keyed cache, and handles bidirectional jump and autocomplete.],
  [`src/project.rs`], [Project file tree scanning, path normalization & traversal guards, `.typlite.json` persistence, recent projects list, and ICML/minimal project scaffolding.],
  [`src/watcher.rs`], [Filesystem watcher (`notify`) with debounce and self-write suppression so external edits (e.g., AI agents editing `.typ` or regenerating figures) reload clean buffers automatically.],
  [`src/server.rs`], [REST + WebSocket API (`/api/project`, `/api/file`, `/api/buffer`, `/api/compile`, `/api/page/{i}`, `/api/build`, `/api/jump/*`, `/api/complete`, `/api/env`, `/api/fs/list`, `/ws`). Native `rfd` dialog routes compile only under `all(windows, feature = "desktop")` and return HTTP `501` in web mode.],
  [`src/env_info.rs`], [Introspects embedded Typst version, optional system `typst` CLI, imported and cached packages (`%LOCALAPPDATA%\typst\packages`), loaded font families, and read-only Git branch/commit/dirty status.],
  [`web/editor.js`], [Zero-dependency layered `<textarea>` + highlighted line grid (`TypliteEditor`). Mode-aware incremental Typst lexer (`markup` vs `code` vs `math` vs `raw` vs `comment`), surgical per-line DOM patching, O(1) cursor-line highlight, throttled diagnostic tooltips, autocomplete popup, and smart indentation/pairing.],
  [`web/markdown_editor.js`], [Zero dependency Rich Text WYSIWYG Markdown editor (`TypliteMarkdownEditor`) shown only for `.md` and `.markdown` files in Rich mode, providing bidirectional Markdown/HTML conversion, formatting toolbar, live block shortcuts, and full buffer/save/reload sync.],
  [`web/app.js`], [Workspace controller: tabs, collapsible file tree (plus Collapse/Expand All), image gallery + clipboard paste, typing-idle compile scheduler with stale-result discard, `IntersectionObserver` viewport-center-first async-decoded `<img>` preview pump, debounced/abortable click-to-preview jump, find/replace, and modals.],
  [`web/style.css`], [Light Editorial and Dark Slate themes, exact grid alignment between `<textarea>` and highlight layer, and paint-only `.active-line` styling (zero layout reflow on cursor move).],
)

== Compiler Thread & Caching Model

Typst compilation requires deep recursion on complex documents, so `TypstEngine::spawn` runs `CompilerWorker` on a dedicated OS thread with a 64 MiB stack (`std::thread::Builder::stack_size`).

- *Overlay buffer (`LocalWorld`):* Unsaved editor buffers are stored in `overlays: HashMap<FileId, String>` and synced into cached `Source` entries without touching disk. Saving a file clears the overlay and relies on the filesystem copy.
- *Font priority (`build_font_store`):* Project-local `fonts/` is scanned first (matching `--font-path fonts`), followed by `custom_font_paths`, system fonts, and embedded Typst fonts.
- *Queue coalescing:* Before running `do_compile`, the worker drains all queued `CompilerCmd` items from the channel. Consecutive `UpdateBuffer` commands apply all overlays and drop superseded intermediate compiles, compiling once for the latest text.
- *Lazy SVG rendering:* `do_compile` hashes each page's `Frame` + `fill` (`DefaultHasher`, microseconds) rather than serializing every page to SVG. `GetPageSvg(index)` checks `svg_cache: HashMap<String, String>` (capped at 128 entries) and only invokes `typst_svg::svg` when the frontend actually requests a visible or near-visible page.

== Editor Rendering & Lexer Model

The editor overlays a transparent `<textarea>` over a `.editor-highlight` container in the same `grid-area: 1 / 1` cell so native text selection, IME, clipboard, and `Ctrl+Z` undo (`document.execCommand("insertText")`) work natively with exact wrap alignment.

- *Mode-aware Typst lexer:* Each line tracks incoming and outgoing cross-line state `(blockCommentDepth, rawFenceTicks, stack)` where `stack` contains `"code_brace"`, `"code_paren"`, `"markup_bracket"`, and `"math"`. Top-level text and `[...]` content blocks run in *markup* mode (where words like `and`, `or`, `in`, `not`, `"quotes"`, `Note:`, and numbers are plain prose). Only `#...` expressions, `#statement` lines, and `(...)`/`{...}` code delimiters enter *code* mode.
- *Incremental patching:* On each `input` event, `_patchDocument()` matches unchanged prefix and suffix lines, inserts or removes only delta `<div>` elements when the line count changes, and re-tokenizes from the first changed line until both the edit range ends and the outgoing lexer state converges with the cached state. Typical typing touches a single `<div>`.
- *O(1) cursor move:* Clicking or arrow-navigating binary-searches `_lineStarts` and toggles `.active-line` on only the previous and next line elements using paint-only `box-shadow` (no margin/padding changes, zero layout reflow).

== Build and Packaging

- *Windows (desktop):* `build-release.ps1` compiles with `cargo build --release` on `x86_64-pc-windows-gnu` (using pure Rust `crates/stacker-shim` and `tools/mini-dlltool.rs` to avoid external MinGW or C toolchains), embeds the multi resolution Windows `.ico` via `build.rs`, and packages `dist/typlite.exe` alongside `dist/WebView2Loader.dll`.
- *macOS, Linux, and Windows web builds:* Plain `cargo build --release` on macOS or Linux (and `cargo build --release --no-default-features` on Windows) skips `tao`, `wry`, `rfd`, and `png` completely and outputs a single standalone binary that serves `127.0.0.1` and opens in Chrome or Firefox.
