#import "lib.typ": *

= Design & Taste Decisions <sec:decisions>

Running log of engineering and UX trade-offs made during Typlite development, along with the alternatives considered.

== 2026-12-29: Highlighting & Latency Overhaul

#decision(
  "1. Client-side mode-aware Typst lexer vs. Rust typst-syntax tokens",
  [Upgraded `web/editor.js` with a proper cross-line mode stack (`markup`, `code_brace`, `code_paren`, `markup_bracket`, `math`, `rawFence`, `blockComment`) using precompiled sticky regexes (`/pattern/y`) and per-line state caching.],
  [
    (a) Calling Rust `typst_syntax` over HTTP/WS on every keystroke for exact AST highlighting.
    (b) Keeping the flat regex tokenizer and just removing `and`/`or`/`in`/`not` from `TYPST_KEYWORDS`.
  ],
  [Option (a) adds network + serialization round-trip latency to every keystroke, hurting the exact responsiveness we are fixing. Option (b) leaves `if`, `for`, `as`, `let`, `set`, `show`, `true`, `false`, `none`, `auto`, `"quoted prose"`, `Note:`, and prose numbers falsely highlighted. A client-side mode stack fixes all of them at 0.20 ms/keystroke with zero round-trip latency.]
)

#decision(
  "2. Treating bare quotes, numbers, colons, and parentheses in prose as plain text",
  [In *markup* mode, only Typst markup syntax highlights (`= headings`, `*bold*`, `_italic_`, `$math$`, `` `raw` ``, `@refs`, `<labels>`, `//` / `/* */` comments, escapes, and `#code` introducers). Bare `"..."`, `2027`, `Note:`, and `model(s)` stay plain prose; they highlight only inside `#code` mode.],
  [Highlighting `"..."` or numbers everywhere as in the original tokenizer.],
  [Academic prose uses quotation marks, parentheticals like `model(s)`, colons (`Note:`), and years/counts (`2027`, `9/9`) constantly. Highlighting them as code strings/functions/parameters turns prose into visual noise and can bleed color across lines on an unmatched quote.]
)

#decision(
  "3. Surgical per-line DOM patching vs. replacing editor with CodeMirror 6",
  [Kept the zero-dependency layered `<textarea>` + `.editor-highlight` architecture, adding prefix/suffix line diffing, per-line state convergence early-exit, and O(1) active-line toggling.],
  [Embedding CodeMirror 6 or Monaco (adds JS bundler / Node build step or large vendored bundle).],
  [Typlite's core design principle is zero Node/bundler bloat and a flat, hackable codebase. Surgical DOM patching delivers 0.20 ms/key and 0.001 ms/click on a 672-line paper while preserving native WebView2 undo, IME, clipboard, and selection.]
)

#decision(
  "4. Paint-only active-line highlight via box-shadow",
  [Replaced negative-margin + padding shifts on `.hl-line.active-line` with `box-shadow: -11px 0 0 0 var(--editor-active-line), 18px 0 0 0 var(--editor-active-line)` and added `contain: style` on `.hl-line`.],
  [Keeping `margin-left: -11px; padding-left: 11px` or positioning a separate floating highlight `<div>` behind the text.],
  [Margin/padding changes on click trigger a browser layout reflow even when no DOM nodes are added. `box-shadow` renders the exact same full-bleed strip as a paint-only operation with zero layout recalculation and zero extra DOM sync code.]
)

#decision(
  "5. Debouncing & aborting click-to-preview sync (35 ms + AbortController)",
  [Kept automatic preview sync on click (`follow_cursor`), but deferred the `/api/jump/to-preview` fetch by 35 ms and cancelled any prior in-flight jump with `AbortController`.],
  [
    (a) Firing `/api/jump/to-preview` synchronously inside the click handler (original behavior).
    (b) Turning off `follow_cursor` by default and requiring `Ctrl+J`.
  ],
  [Preserves the full click-to-sync UX without changing defaults, while letting the browser paint the caret and active-line highlight on frame 0 before any network call or smooth scroll runs.]
)

#decision(
  "6. Lazy Frame-hashed SVG rendering on the Rust backend",
  [In `src/compiler.rs`, `do_compile` now hashes each page's `Frame` + `fill` (`DefaultHasher`) in microseconds instead of eagerly serializing all pages to SVG. `GetPageSvg` renders on demand and caches by hash (capped at 128 entries).],
  [
    (a) Eagerly rendering all pages to SVG on every compile (original behavior: 155 ms for 17 pages).
    (b) Parallelizing eager SVG rendering across threads with `rayon`.
  ],
  [On a 17-page paper with heavy vector figures (page 0 alone is 709 KB of SVG), off-screen pages are never viewed while typing. Lazy rendering cut compile time ~8x (155 ms to 19-32 ms) with zero new dependencies and avoids saturating CPU cores during rapid typing.]
)

#decision(
  "7. Viewport-driven preview fetching + 1-page-per-frame SVG injection",
  [Added an `IntersectionObserver` (`rootMargin: "900px 0px"`) in `web/app.js` so only visible and adjacent pages fetch SVGs, plus a `requestAnimationFrame` queue injecting at most 1 page SVG per frame. `scrollToPreviewTarget` eagerly triggers a fetch for jump target pages.],
  [Fetching and injecting all changed pages synchronously after every compile.],
  [Parsing and inserting 700 KB+ SVG strings via `innerHTML` blocks the browser main thread. Limiting work to visible pages and pacing injection to 1 page per frame prevents preview updates from ever stalling keystrokes or cursor clicks.]
)

#decision(
  "8. Single-flight compile queue + Rust worker coalescing",
  [Frontend allows at most one `/api/buffer` compile in flight at a time (coalescing newer edits into `state.pendingBuffer`), and the Rust worker drains consecutive queued `UpdateBuffer` commands into a single compile. Fallback debounce raised from 120 ms to 180 ms when unset (existing `.typlite.json` values honored).],
  [Firing an independent `fetch("/api/buffer")` on every debounce expiry and letting requests pile up FIFO in the compiler channel.],
  [Prevents compile backlogs and stale out-of-order results during bursts of typing, and stops `JumpToPreview` or `Complete` requests from getting stuck behind a queue of obsolete compiles.]
)

#decision(
  "9. Self-contained Typst notebook inside typlite/notes/",
  [Created `notes/` inside the `typlite` repo itself as a zero-dependency Typst project (`main.typ`, `lib.typ`, `state.typ`, `architecture.typ`, `decisions.typ`, `days/YYYY-MM-DD.typ`, `build.ps1`) rather than plain Markdown or a separate git submodule.],
  [Plain Markdown docs in `docs/`, or a separate git submodule like Interactly's `Notes/`.],
  [A Typst notebook inside the repo means Typlite can dogfood itself on its own engineering notes (`typlite.exe notes`), stays version-locked with code commits without submodule ceremony, and mirrors the familiar `state.typ` + `days/` workflow.]
)

== 2026-12-29 (Part 2): Typing-Idle Compile & Preview Pause Gate

#decision(
  "10. 500 ms trailing idle compile delay + legacy .typlite.json migration",
  [Raised default `live_debounce_ms` from `120 ms` to `500 ms` (configurable `50-3000 ms` in Settings) and added `settings_version` (`0` when absent in legacy `.typlite.json`, `1` on save) so untouched pre-v1 `120 ms` defaults automatically migrate to `500 ms` without overriding intentionally customized values.],
  [
    (a) Keeping a short `180-250 ms` debounce (still triggers mid-sentence during normal human word/punctuation pauses).
    (b) Adaptive cadence-based debounce (harder to predict and does not map cleanly to the single Settings number).
    (c) Manual compile-on-save (`Ctrl+S`) only, sacrificing live unsaved math/layout preview.
  ],
  [At `120 ms`, normal typing micro-pauses between words triggered continuous compiles. Half a second (`500 ms`) keeps fast typing completely uninterrupted while still updating the preview almost immediately once the writer pauses and glances right.]
)

#decision(
  "11. Typing-always-wins gate (discard stale compiles, abort/pause SVG work)",
  [Tracked `editGeneration` and `lastInputAt` on every keystroke. Never fire `pendingBuffer` immediately in `finally` without checking the remaining idle window; discard stale compile responses if the user resumed typing mid-compile; abort in-flight `/api/page/{i}` fetches via `AbortController` and pause `drainSvgInjectQueue` on keystroke; check `reply.is_closed()` and `?h=<hash>` in Rust `CompilerWorker` to drop cancelled/stale SVG renders in 0 ms.],
  [Only increasing the debounce timer while letting already-started compiles and 700 KB+ SVG `innerHTML` injections finish mid-typing.],
  [Even with a `500 ms` delay, resuming typing just after a pause would previously trigger heavy SVG DOM parsing and back-to-back `finally` compiles right in the middle of the next sentence. Making typing immediately pre-empt preview work keeps raw typing feeling like a plain text editor.]
)

#decision(
  "12. Mode-aware debounced autocomplete + single-line caret measurement",
  [Stopped firing `/api/complete` on prose `.` in markup mode (dot now triggers only in `#code`, `$math$`, or `#ident.` chains, never inside comments/strings/raw), debounced implicit autocomplete (`140 ms` / `90 ms` while open) with `AbortController` + optional `content` overlay sync, and rewrote `_measureCaretCoords` to measure only the current line via `.hl-line.offsetTop` instead of copying `slice(0, offset)` of the entire document.],
  [Disabling automatic autocomplete entirely (requiring `Ctrl+Space`), or keeping un-debounced `.` triggers everywhere.],
  [Every prose period previously hit the single-threaded compiler worker and forced full-document mirror-div reflows when the popup positioned itself. Debouncing and scoping `.` preserves `#`/`@`/`<` IDE convenience with zero cost during fast prose writing.]
)

#decision(
  "13. Isolated async-decoded <img> page preview vs. inline <svg> DOM or raster PNG",
  [Replaced inline `svgHost.innerHTML = svgText` with double-buffered `<img class="page-svg-img" decoding="async">` backed by `res.blob()` + `URL.createObjectURL` + `await img.decode()`, pumped sequentially (1 visible page at a time, closest to viewport center first) with a `24 ms` yield between pages and `contain: layout style paint` + `will-change: scroll-position` isolating editor and preview panes.],
  [
    (a) Keeping inline `<svg>` via `innerHTML` (inserts 4,000-15,000 DOM nodes and 2,000+ `<use>` ShadowRoots per page into the editor's live document, freezing WebView2 during swap and polluting document style/layout).
    (b) Adding `typst-render` (`tiny-skia`) to rasterize pages to PNG in Rust (adds a new raster pipeline and requires re-rendering on zoom changes).
    (c) Moving the preview pane into a separate cross-origin/sandboxed `<iframe>` (adds IPC complexity for scroll/zoom/click-to-jump sync).
  ],
  [Inspection showed `typst_svg::svg` emits `0` `<text>` elements (all glyphs are `<use>` path references) and `0` external URLs, so inline `<svg>` offered zero text-selection benefit while creating thousands of ShadowRoots in the editor's DOM. Isolated `<img>` keeps vector sharpness at any zoom, uses 1 DOM node per page, avoids V8 UTF-16 string allocation via `Blob`, and double-buffers with zero flash.]
)

#decision(
  "14. Background OS thread priority & capped Rayon/Tokio thread pools",
  [Set `RAYON_NUM_THREADS` at startup (if unset) to `clamp(cores / 2, 1, 4)`, capped Tokio's loopback server to `2` worker threads, and lowered the `typst-compiler` thread on Windows to `THREAD_PRIORITY_BELOW_NORMAL` via `kernel32::SetThreadPriority`.],
  [
    (a) Leaving Rayon and Tokio uncapped at default normal priority (spawns 16+16 = 32 normal-priority threads on a 16-core laptop, competing directly with WebView2 and the Win32 window during compiles).
    (b) Spawning a separate child OS process for every compile (higher startup/IPC overhead and loses warm `comemo` incremental memoization).
  ],
  [Leaves >70% of CPU cores and scheduler priority exclusively available to WebView2 and the editor UI during compilation while preserving fast in-process incremental Typst compilation.]
)

== 2027-01-01: Cross Platform Local Browser Mode

#decision(
  "15. Pure Rust local browser mode on Linux and macOS vs. cross platform tao/wry",
  [Placed `tao`, `wry`, `rfd`, and `png` under `[target.'cfg(windows)'.dependencies]` behind the `desktop` feature so Linux and macOS compile with zero GUI libraries and launch in Chrome or Firefox via the local loopback server.],
  [
    (a) Compiling `tao`/`wry`/`rfd` natively on macOS (WKWebView) and Linux (WebKitGTK) without hardware to test WebKit quirks, macOS menu bar shortcuts, or Gatekeeper signing.
    (b) Making `default = []` so Windows requires `--features desktop`.
  ],
  [Targeting Chrome and Firefox avoids untested WebKit `contenteditable` bugs and Linux GTK3 packaging friction, while keeping plain `cargo build --release` effortless on every OS (native desktop on Windows, pure web binary on Linux and macOS).]
)

#decision(
  "16. Server side Folder Browser modal vs. plain text path prompts in web mode",
  [Added `GET /api/fs/list` and a compact Folder Browser modal (`#modal-folder-browser`) with `~` expansion, `.typ` badges, quick jumps, and an editable path input, while routing `+ Add Images` through a hidden `<input type="file">`.],
  [
    (a) Bare `window.prompt()` text inputs for project paths.
    (b) Keeping `rfd` enabled in web mode (breaks on macOS inside `spawn_blocking` and drags in GTK3 on Linux).
  ],
  [Browsers hide real local directory paths from `<input webkitdirectory>`, so a lightweight loopback directory browser gives users clickable navigation plus instant path pasting without any OS GUI library.]
)

#decision(
  "17. Using browser pickers in Windows --web mode too (`native_dialogs = false`)",
  [Set `RuntimeCapabilities::native_dialogs` to `false` whenever running in web mode (including `typlite.exe --web` on Windows) and returned HTTP `501` on `/api/dialog/*`.],
  [Keeping Win32 `rfd` popups active during Windows `--web` runs.],
  [Matching behavior across Windows `--web` and Linux/macOS web builds lets Windows development verify the exact cross platform browser UX directly in Chrome and Firefox.]
)
