#import "../lib.typ": *

= December 29th 2026

== Triggering Issues (Reported While Editing ICML 2027 Paper)

While opening and editing the 17-page ICML 2027 paper (`paper_icml2027/`) in Typlite, two usability problems showed up immediately:

1. *Prose keyword highlighting bug:* Common English words such as `not`, `and`, `in`, and `or` (plus `if`, `for`, `let`, `set`, `show`, `as`, `none`, `auto`, `true`, `false`, prose `"quotes"`, `Note:`, `model(s)`, and numbers) were highlighted as Typst code inside ordinary prose text.
2. *High typing & click-to-place-cursor latency:* Typing felt sluggish and clicking to move the cursor had noticeable lag, making sustained paper editing uncomfortable.

== Root-Cause Diagnosis

Inspection of `web/editor.js`, `web/app.js`, `web/style.css`, and `src/compiler.rs` revealed six compounding bottlenecks:

1. *Flat, mode-unaware tokenizer (`web/editor.js`):* `tokenizeDocument()` matched `TYPST_KEYWORDS` anywhere in the document without tracking whether the parser was in Typst markup mode (prose / `[...]` content blocks) vs. code mode (`#...`, `(...)`, `{...}`). It also allocated `line.slice(i)` substrings inside the inner character loop.
2. *Full-document DOM wipe on every keystroke AND every click (`web/editor.js`):* `click`, `keyup`, and `input` all called `scheduleRender()` -> `renderNow()`, which re-tokenized the entire file and overwrote `this.highlightEl.innerHTML` for every line. Because `.editor-highlight` shares `grid-area: 1 / 1` with `<textarea>`, destroying all line `<div>`s forced a full grid + word-wrap layout reflow on every single click and keystroke.
3. *Reflow-inducing `.active-line` CSS (`web/style.css`):* `.hl-line.active-line` mutated `margin-left`, `padding-left`, `margin-right`, `padding-right`, and `::before { left }`, forcing layout recalculation whenever the active line changed.
4. *Redundant frontend DOM churn on every keystroke (`web/app.js`):* `handleEditorInput` rebuilt the entire tab bar DOM (`renderEditorTabs()`) on every character even when `dirty` had not changed. Every compile result also triggered `editor.setDiagnostics()` (causing another full editor DOM rebuild even when diagnostics stayed empty) and rebuilt the Outline and Problems lists unconditionally.
5. *Unthrottled diagnostic hover & synchronous click jump (`web/editor.js`, `web/app.js`):* `mousemove` looped over every line calling `getBoundingClientRect()` whenever diagnostics existed; clicking fired `/api/jump/to-preview` immediately with no debounce or cancellation.
6. *Eager all-page SVG rendering & synchronous SVG injection (`src/compiler.rs`, `web/app.js`):* `CompilerWorker::do_compile()` eagerly ran `typst_svg::svg()` on all 17 pages sequentially (page 0 alone is 709 KB of SVG due to CeTZ Figure 1 + OpenMoji), and `app.js` fetched and injected all changed pages into the DOM simultaneously without viewport culling or single-flight compile coalescing.

== Changes Implemented

=== 1. Mode-Aware Incremental Editor (`web/editor.js` + `web/style.css`)
- Implemented a cross-line Typst lexer state machine tracking `(blockCommentDepth, rawFenceTicks, stack)` with modes `markup`, `code_brace`, `code_paren`, `markup_bracket`, and `math`, plus line-scoped `#stmt` code mode (`#let`, `#set`, `#show`, `#import`, `#include`, `#if`, `#for`, `#while`, `#context`, `#return`) and chained `#ident.field(...)[...]` handling.
- Replaced `line.slice(i).match(...)` with precompiled sticky regexes (`/pattern/y`) and fast prose word skipping.
- Added incremental per-line caching (`this._lines`) and `_patchDocument()`: prefix/suffix line diffing, delta `<div>` insertion/removal, early exit once cross-line lexer state converges, and a zero-overhead fast path in `renderLineHtml` when no diagnostics or search highlights intersect the line.
- Made clicking and arrow-key navigation O(1): binary search over `_lineStarts` + `_updateActiveLineDom()` toggling `.active-line` on only the old and new `<div>` elements (zero tokenization, zero `innerHTML`).
- Switched `.hl-line.active-line` in `web/style.css` to paint-only `box-shadow` with `contain: style` on `.hl-line`.
- Made `setDiagnostics()` and `setSearchMatches()` signature-diffed and surgical (`_patchOverlaysOnly`), and throttled diagnostic hover tooltips with `requestAnimationFrame` + binary search over `offsetTop`.

=== 2. Lazy Viewport Preview & Single-Flight Scheduling (`web/app.js`)
- Added single-flight `/api/buffer` compilation (`compileInFlight` + `pendingBuffer` coalescing) so overlapping compiles never pile up.
- Guarded `renderEditorTabs()`, `renderOutline()`, and `renderProblems()` against unchanged state.
- Added `IntersectionObserver` (`rootMargin: "900px 0px"`) on `.page-card` elements so only visible and nearby pages fetch SVGs, with a `requestAnimationFrame` queue injecting at most 1 page SVG per frame.
- Deferred click-triggered `jumpSourceToPreview` by 35 ms and wired `AbortController` to cancel superseded jumps.
- Throttled `updateVisiblePageIndicator()` on preview scroll via `requestAnimationFrame`.

=== 3. Lazy SVG Caching & Coalesced Worker Loop (`src/compiler.rs`)
- Replaced eager all-page `typst_svg::svg` in `do_compile()` with fast `Frame` + `fill` hashing (`DefaultHasher`) and lazy on-demand SVG rendering in `get_or_render_page_svg()` backed by `svg_cache: HashMap<String, String>` (capped at 128 entries).
- Added channel draining in `TypstEngine::spawn` so back-to-back `UpdateBuffer` commands apply all overlays and compile once for the latest text.

== Verification & Measurements

#observation[
  All 14 mode-aware syntax assertions passed (confirming `not`, `and`, `or`, `in`, `"quotes"`, `Note:`, `model(s)`, and numbers do not highlight in top-level prose or inside `title: [...]` / `caption: [...]`, while `#let`, `#show`, `#{ ... }`, `image(..., width: 100%)`, `@refs`, `<labels>`, `*bold*`, `_italic_`, and `$math$` highlight properly).
]

Measured after rebuilding the release binary (`build-release.ps1`, 53.3 s clean compile):

#table(
  columns: (1.5fr, 1fr, 1fr),
  stroke: (x: none, y: 0.5pt + border),
  inset: 6pt,
  [*Benchmark*], [*Before*], [*After*],
  [17-page ICML compile (`do_compile`)], [155 ms (all 17 SVGs eager)], [19-20 ms cold / 32 ms edit],
  [Single visible page SVG (Page 0, 709 KB)], [Rendered inside every compile], [37.9 ms cold / 29.3 ms cached (on demand)],
  [Jump-to-preview (`/api/jump/to-preview`)], [Queued behind eager SVG compiles], [2 ms],
  [Editor keystroke (672 lines / 72 KB)], [Full re-tokenize + full `innerHTML`], [0.20 ms/key (1 line DOM-patched, 0 full rebuilds)],
  [Editor cursor click (672 lines)], [Full re-tokenize + full `innerHTML` + reflow], [0.001 ms/click (0 `innerHTML` writes, paint-only)],
)

== Cross-Provider Agent Documentation & Local Skill

- Added `AGENTS.md` (plus `@AGENTS.md` `CLAUDE.md` stub) to the `typlite` repo root capturing the build workflow, zero-Node invariant, responsiveness invariants, and `notes/` conventions.
- Installed a machine-local global `typlite` skill across all three provider roots (`~/.agents/skills/typlite/SKILL.md`, `~/.claude/skills/typlite/SKILL.md`, and `~/.gemini/config/skills/typlite/SKILL.md`) so any agent session in any workspace on this laptop knows what Typlite is, where the code/binary/notes live, and how to test or rebuild it.

== Follow-Up: Fast-Typing Hang Fix (Typing-Idle Compile Gate)

=== Reported Issue
Even after the first latency overhaul, sustained fast typing still felt slow or hung intermittently.

=== Root Causes Found
1. *120 ms debounce fired mid-sentence:* `ProjectSettings::default()` still defaulted `live_debounce_ms` to `120 ms` (so `app.js`'s `?? 180` fallback never activated), and any project that had ever saved `.typlite.json` (e.g. toggling theme) persisted `120 ms`. Normal 120-250 ms pauses between words/punctuation constantly fired compiles mid-typing.
2. *No idle check after an in-flight compile + mid-typing SVG injection:* `flushBufferCompile`'s `finally` block immediately fired `pendingBuffer` with zero wait for typing to stop, and `applyCompileResult` + `drainSvgInjectQueue` continued fetching and injecting 700 KB+ page SVGs via `innerHTML` right while the user was typing.
3. *Prose `.` autocomplete storms & full-document caret reflow:* `_maybeAutoComplete()` fired un-debounced, un-aborted `/api/complete` requests on every prose sentence period `.` (and every letter while open), and `_measureCaretCoords()` copied `textarea.value.slice(0, offset)` (up to 70 KB) into a temporary DOM node to measure caret position.
4. *Per-page preview layout thrashing:* `renderPreviewPages()` read `preview-scroll.clientWidth` inside the per-page loop after mutating `card.style.width/height`.

=== Changes Implemented
- *Idle compile scheduler & typing-always-wins gate (`web/app.js`, `src/project.rs`, `web/index.html`, `web/style.css`):* Raised default `live_debounce_ms` to `500 ms` (configurable `50-3000 ms`) with `settings_version` migration from legacy untouched `120 ms` configs. Every keystroke resets the idle timer, bumps `editGeneration`, shows a calm static `Waiting…` pill once per burst, aborts in-flight `/api/page/{i}` fetches via `AbortController`, and pauses `drainSvgInjectQueue`. Stale compile results (`reqGen !== editGeneration`) are discarded instead of mutating DOM mid-typing, and `finally` always waits for the full remaining idle window. Multi-tab unsynced buffers flush cleanly before compiling. Hoisted `clientWidth` reads out of `renderPreviewPages()` / `resizeAllPageCards()` and debounced Find-bar re-search (`120 ms`).
- *Rust worker cancellation & hash guard (`src/compiler.rs`, `src/server.rs`):* `CompilerWorker` now skips cancelled `GetPageSvg`, `JumpToPreview`, and `Complete` commands (`reply.is_closed()`), validates `?h=<hash>` before rendering SVGs, and accepts optional `content` on `POST /api/complete` so autocomplete stays accurate before the 500 ms compile fires.
- *Mode-aware debounced autocomplete & O(line) caret measurement (`web/editor.js`):* Scoped `.` auto-trigger to `#code`/`$math$`/`#ident.` contexts (never prose, comments, strings, or raw blocks), debounced implicit autocomplete (`140 ms` / `90 ms`) with stale-request dropping, and rewrote `_measureCaretCoords` to measure only the active line.

=== Verification
- Editor unit suite (`10/10` dot-context cases + prose burst test) and scheduler simulation suite (0 compiles during 900 ms continuous typing burst, 1 compile ~512 ms after stopping, mid-compile stale drop + full 513 ms re-wait, immediate `AbortController` cancellation of in-flight SVG fetches) all passed.
- Verified headlessly against `dist/typlite.exe --web`: default `500 ms` debounce, legacy `120 ms` `.typlite.json` auto-migration to `500 ms`, `?h=` hash validation (`200` on match / `404` on stale hash), and unsaved-overlay `/api/complete`.

== Follow-Up (Part 2): Zero-Freeze Typing During Active Compilation & Preview Update

=== Reported Issue
When pausing triggered compilation and the user resumed typing while compilation/preview update was running, typed characters did not appear on the raw editor until compilation finished, then appeared all at once.

=== Root Causes Found
1. *Inline `<svg>` DOM & ShadowRoot explosion:* Inspection of a single normal page of `notes/` showed `379 KB`, `4,008` SVG elements, `2,170` `<use>` tags (each creating a ShadowRoot in Chromium/WebView2), and `0` `<text>` elements. Injecting multi-hundred-KB pages via `svgHost.innerHTML` froze WebView2's single renderer main thread and left tens of thousands of live SVG nodes in the same document as the editor with no CSS containment.
2. *CPU saturation during compilation:* On a 16-core laptop, uncapped `rayon` (used inside `typst-library`/`typst-utils`) and Tokio spawned up to 32 normal-priority threads in the same process as the native window, competing with WebView2 input/paint while compiling.
3. *Concurrent multi-page SVG storms:* `rootMargin: "900px 0px"` fired 3-4 concurrent `/api/page/*` renders and back-to-back injections on consecutive frames without yielding.

=== Changes Implemented
- *Isolated `<img decoding="async">` preview + sequential viewport-center-first pump (`web/app.js`, `web/index.html`):* Replaced `svgHost.innerHTML = svgText` with `res.blob()` + `URL.createObjectURL` + `new Image()` + `await img.decode()` + atomic `svgHost.replaceChildren(img)` (1 DOM node per page, zero ShadowRoots in editor DOM, zero flash, automatic `URL.revokeObjectURL` cleanup). Reduced `IntersectionObserver` `rootMargin` to `300px 0px`, prioritized the page closest to viewport center, pumped 1 page at a time with a `24 ms` yield between pages, and aborted/discarded mid-decode if the user starts typing.
- *CSS containment & compositor isolation (`web/style.css`):* Added `contain: layout style paint` on `.editor-pane`, `.preview-pane`, and `.page-card`, and `will-change: scroll-position` on `.editor-scroll` and `.preview-scroll`.
- *Background compiler OS priority & thread caps (`src/main.rs`, `src/compiler.rs`):* Capped `RAYON_NUM_THREADS` to `clamp(cores / 2, 1, 4)` at startup, capped Tokio to `2` worker threads, and set the `typst-compiler` worker thread to `THREAD_PRIORITY_BELOW_NORMAL` on Windows.

== Follow-Up (Part 3): Collapsible Folders in Sidebar File Tree

=== Request
In the Files sidebar, every folder previously rendered permanently expanded with a static `▸` icon and clicking a folder did nothing, making multi-folder paper projects noisy to navigate.

=== Changes Implemented (`web/app.js`, `web/index.html`, `web/style.css`)
- *Click-to-collapse folders (`state.collapsedDirs`):* Wrapped each directory's nested rows in a `.tree-children` container and switched folder indicators to an inline SVG chevron (`.tree-chevron`) pointing down when open and right when closed. Clicking a folder toggles its `.collapsed` / `.tree-children.hidden` state in O(1) without rebuilding the tree or losing scroll position; re-opening restores the exact nested list (preserving subfolder states).
- *Collapse All / Expand All button (`#btn-toggle-all-dirs`):* Added a compact toggle button in the Files panel toolbar to collapse all folders at once or expand them all back.
- *State hygiene across tree mutations:* Preserves collapsed folders across external-edit reloads and refreshes, clears fold state on project switch, auto-expands ancestor folders when creating/renaming files inside a collapsed folder, and updates/prunes `collapsedDirs` on folder rename or delete.

=== Verification
- Verified all 7 DOM fold/unfold, nested-state preservation, file-click, and collapse-all/expand-all assertions against `web/app.js`, rebuilt `dist/typlite.exe` (`16.91 s`), and probed embedded assets via `dist/typlite.exe --web --no-open`.

== Follow-Up (Part 4): Rich Text Editing Mode for Markdown Files

=== Request
Provide an opt-in Rich Text editing mode exclusively for Markdown (`.md` / `.markdown`) files so users can edit Markdown visually without raw Markdown syntax, while leaving `.typ` and other source files unchanged.

=== Changes Implemented (`web/markdown_editor.js`, `src/server.rs`, `web/index.html`, `web/style.css`, `web/app.js`)
- *Zero-dependency Rich Markdown editor (`web/markdown_editor.js`, served at `/markdown_editor.js`):* Implemented bidirectional Markdown `<->` semantic HTML conversion (headings, bold/italic/strikethrough, inline code, `snake_case` protection, fenced code blocks with language tags, nested bullet/numbered lists, interactive task checklists, blockquotes, aligned GFM tables, links, project-relative images resolved via `/api/asset/`, horizontal rules, and verbatim preservation of raw HTML blocks such as centered README headers).
- *WYSIWYG toolbar & live Markdown shortcuts:* Added a compact formatting toolbar (`P`, `H1`-`H3`, `B`, `I`, `S`, `</> `, bullet/numbered/checklist, quote, code block, HR, link) with active-state tracking, `Ctrl+B`/`Ctrl+I`/`Ctrl+K`/#raw("Ctrl+`") formatting shortcuts (intercepting `Ctrl+B` only inside Rich Markdown mode), and live block shortcuts (`# `, `## `, `- `, `1. `, `> `, `[] `, #raw("```"), `---`).
- *Markdown-only `Raw | Rich` toggle (`web/index.html`, `web/app.js`):* Visible only when the active file is `.md`/`.markdown`; hidden automatically for `.typ`, `.bib`, and other files. Preserves user preference across `.md` tabs, syncs edits directly into the shared buffer/dirty/save pipeline (`Ctrl+S`), reloads cleanly on external disk edits, and inserts Markdown images on `Ctrl+V` paste or Images-panel clicks.

=== Verification
- Verified exact Markdown `<->` HTML round-tripping across all block/inline constructs + 7 Markdown-only `Raw | Rich` UI state-transition tests (`test_markdown_rich.js`), rebuilt `dist/typlite.exe` (`10.97 s`), and verified `/markdown_editor.js` and embedded UI assets via `--web --no-open`.
