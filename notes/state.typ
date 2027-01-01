#import "lib.typ": *

= Current State <sec:state>

Living status of *Typlite* (`C:\Users\vanand37\Documents\personal_projects\typlite`, built on Typst 0.15.1 + Rust, running as a native WebView2 desktop app on Windows and a pure Rust local browser app on macOS and Linux).

== Measured Performance (17-Page ICML 2027 Paper)

Measured against `paper_icml2027/` (17 pages, 7 figures including CeTZ schematics and embedded SVGs; editor stress test over all 672 lines / 72,346 chars concatenated):

#metrics(
  metric("Keystroke patch", "0.20 ms", sub: "1 DOM line touched, 0 full rebuilds"),
  metric("Cursor click", "0.001 ms", sub: "O(1) class toggle, paint-only"),
  metric("17-page compile", "19-32 ms", sub: "Down from 155 ms (lazy SVG)"),
  metric("Preview jump", "2 ms", sub: "Debounced + abortable"),
)

== Established Capabilities

- *In-process Typst 0.15.1 compiler:* Live in-memory overlays (`POST /api/buffer`), queued-edit coalescing, frame-hash change detection, lazy hash-cached SVG rendering (`GET /api/page/{i}`), and one-click PDF export (`Ctrl+B`, embedded or optional system `typst` CLI).
- *Mode-aware Typst editor (`web/editor.js`):* Tracks `markup`, `code`, `math`, `raw`, and nested block-comment modes across lines so English prose (`and`, `or`, `in`, `not`, `"quotes"`, `Note:`, numbers) never falsely highlights as Typst code.
- *Opt in Rich Markdown editor (`web/markdown_editor.js`):* Shows a `Raw | Rich` toggle only on `.md` and `.markdown` files with bidirectional Markdown/HTML editing, a compact formatting toolbar, live block shortcuts, interactive checklists, GFM tables, and verbatim preservation of raw HTML blocks.
- *Low-latency editing & preview:* Surgical per-line DOM patching, paint-only `.active-line` highlight, typing-idle live compile gate (`500 ms` default delay after typing stops, stale-compile discard, and immediate abort/pause of preview work while typing), isolated async-decoded `<img class="page-svg-img">` preview pages (1 DOM node per page instead of 4,000+ inline SVG nodes/ShadowRoots, sequential viewport-center-first pumping), CSS `contain: layout style paint` pane isolation, background-priority compiler thread with capped Rayon/Tokio pools, debounced mode-aware autocomplete with single-line caret measurement, and signature-diffed Outline/Problems/Diagnostics updates.
- *AI-friendly external reload:* `notify` filesystem watcher reloads clean buffers automatically and surfaces a non-destructive conflict banner on dirty buffers.
- *Project & environment inspection:* Collapsible folders in the Files sidebar (click any folder to collapse/expand with nested state preservation + Collapse/Expand All toggle), project-local `fonts/` prioritized automatically, standard local `@preview` package cache reused, read-only Git branch/commit/dirty badge, and clipboard image paste (`Ctrl+V`).
- *Cross platform local browser mode (`v0.3.0`):* Desktop crates (`tao`, `wry`, `rfd`, `png`) live behind a Windows only `desktop` feature so Linux and macOS build a pure Rust single binary with zero GUI dependencies, opening in Chrome or Firefox with an in browser Folder Browser modal (`/api/fs/list`), `<input type="file">` image uploads, OS aware copy and shortcuts, and graceful `Ctrl+C` shutdown.

== Open Backlog / Future Ideas

- *Typst-native syntax highlighting via `typst-syntax`:* Currently the editor uses a fast client-side mode-aware lexer in `web/editor.js` (0.20 ms/key). For 100% grammar fidelity on exotic Typst code constructs (e.g., multiline string literals in code, complex chained `#if ... else` across lines), consider optionally serving semantic tokens from `typst-syntax` in Rust as a background pass.
- *Virtual scrolling for huge files (>3,000 lines):* Incremental line patching keeps typing O(1) on normal papers (~100-1,000 lines), though very large multi-thousand-line single files would eventually benefit from viewport windowing.
- *Multi-file `main.typ` auto-save / dirty indicator across tabs:* Currently `Ctrl+S` saves the active tab; a "Save All" shortcut (`Ctrl+Shift+S`) could be handy when editing several `sections/*.typ` files together.
