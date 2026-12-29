/**
 * Lightweight, zero-dependency Typst code editor with:
 * - Full Typst syntax highlighting (markup, math $...$, code #..., headings, labels, refs, comments)
 * - BibTeX / JSON / TOML fallback highlighting
 * - Exact CSS-grid layered <textarea> + highlighted lines (zero scroll or wrap drift)
 * - Inline wavy error/warning diagnostic underlines + hover popovers
 * - Search & replace match highlights
 * - Jump-to-line flash animation
 * - Autocomplete popup powered by Rust `typst_ide::autocomplete`
 * - Smart Tab/Shift+Tab, Enter auto-indent, bracket/math auto-close, Ctrl+/ comment toggle, image paste
 */

(function () {
  const TYPST_KEYWORDS = new Set([
    "let", "set", "show", "import", "include", "if", "else", "for", "while",
    "in", "return", "context", "break", "continue", "not", "and", "or", "as",
    "none", "auto", "true", "false"
  ]);

  const AUTO_CLOSE_PAIRS = {
    "(": ")",
    "[": "]",
    "{": "}",
    '"': '"',
    "$": "$"
  };

  function escapeHtml(s) {
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  /**
   * Tokenize a Typst source document into an array of per-line token lists:
   * linesTokens[lineIdx] = Array<{ start, end, cls }> (offsets relative to line start, UTF-16).
   */
  function tokenizeDocument(text, ext) {
    const rawLines = text.split("\n");
    if (ext === "bib") {
      return rawLines.map(tokenizeBibLine);
    }
    if (ext !== "typ" && ext !== "") {
      return rawLines.map(tokenizePlainLine);
    }

    const result = [];
    let blockCommentDepth = 0;
    let inRawFence = false;
    let rawFenceTicks = 3;
    let inMath = false;

    for (let li = 0; li < rawLines.length; li++) {
      const line = rawLines[li];
      const toks = [];
      const len = line.length;
      let i = 0;

      const push = (s, e, cls) => {
        if (e > s) toks.push({ start: s, end: e, cls });
      };

      // Handle continuation of fenced raw code block
      if (inRawFence) {
        const closeRe = new RegExp("^\\s*`{" + rawFenceTicks + ",}");
        if (closeRe.test(line)) {
          push(0, len, "tok-raw");
          inRawFence = false;
        } else {
          push(0, len, "tok-raw");
        }
        result.push(toks);
        continue;
      }

      // Check heading at start of line (only when not inside block comment / math)
      if (blockCommentDepth === 0 && !inMath) {
        const hm = line.match(/^(\s*)(=+)(\s+.*)?$/);
        if (hm) {
          push(0, len, "tok-heading");
          result.push(toks);
          continue;
        }
        // Check fenced code block start ```
        const fm = line.match(/^(\s*)(`{3,})([^`]*)$/);
        if (fm) {
          push(0, len, "tok-raw");
          inRawFence = true;
          rawFenceTicks = fm[2].length;
          result.push(toks);
          continue;
        }
      }

      while (i < len) {
        // Inside nested /* ... */ block comment
        if (blockCommentDepth > 0) {
          const start = i;
          while (i < len && blockCommentDepth > 0) {
            if (line[i] === "/" && line[i + 1] === "*") {
              blockCommentDepth++;
              i += 2;
            } else if (line[i] === "*" && line[i + 1] === "/") {
              blockCommentDepth--;
              i += 2;
            } else {
              i++;
            }
          }
          push(start, i, "tok-comment");
          continue;
        }

        const ch = line[i];
        const next = line[i + 1] || "";

        // Escape sequence
        if (ch === "\\" && i + 1 < len) {
          push(i, i + 2, "tok-punct");
          i += 2;
          continue;
        }

        // Line comment //
        if (ch === "/" && next === "/") {
          push(i, len, "tok-comment");
          break;
        }

        // Block comment /*
        if (ch === "/" && next === "*") {
          const start = i;
          blockCommentDepth = 1;
          i += 2;
          while (i < len && blockCommentDepth > 0) {
            if (line[i] === "/" && line[i + 1] === "*") {
              blockCommentDepth++;
              i += 2;
            } else if (line[i] === "*" && line[i + 1] === "/") {
              blockCommentDepth--;
              i += 2;
            } else {
              i++;
            }
          }
          push(start, i, "tok-comment");
          continue;
        }

        // Math delimiter $
        if (ch === "$") {
          push(i, i + 1, "tok-math-delim");
          inMath = !inMath;
          i++;
          continue;
        }

        // Inside math mode $...$
        if (inMath) {
          if (ch === '"') {
            const start = i++;
            while (i < len && line[i] !== '"') {
              if (line[i] === "\\") i++;
              i++;
            }
            if (i < len) i++;
            push(start, i, "tok-string");
            continue;
          }
          if (ch === "#") {
            const m = line.slice(i).match(/^#[A-Za-z_][A-Za-z0-9_-]*/);
            if (m) {
              push(i, i + m[0].length, "tok-func");
              i += m[0].length;
              continue;
            }
          }
          const start = i;
          while (i < len && line[i] !== "$" && line[i] !== '"' && !(line[i] === "/" && (line[i + 1] === "/" || line[i + 1] === "*"))) {
            if (line[i] === "\\" && i + 1 < len) {
              i += 2;
            } else {
              i++;
            }
          }
          push(start, i, "tok-math");
          continue;
        }

        // Inline raw `...`
        if (ch === "`") {
          const start = i;
          let ticks = 0;
          while (i < len && line[i] === "`") {
            ticks++;
            i++;
          }
          const closer = "`".repeat(ticks);
          const closeIdx = line.indexOf(closer, i);
          if (closeIdx !== -1) {
            i = closeIdx + ticks;
            push(start, i, "tok-raw");
          } else {
            push(start, len, "tok-raw");
            break;
          }
          continue;
        }

        // Strings "..."
        if (ch === '"') {
          const start = i++;
          while (i < len && line[i] !== '"') {
            if (line[i] === "\\") i++;
            i++;
          }
          if (i < len) i++;
          push(start, i, "tok-string");
          continue;
        }

        // Hash code starter #keyword or #func or #ident
        if (ch === "#") {
          const m = line.slice(i).match(/^#([A-Za-z_][A-Za-z0-9_-]*)/);
          if (m) {
            const word = m[1];
            const cls = TYPST_KEYWORDS.has(word) ? "tok-keyword" : "tok-func";
            push(i, i + m[0].length, cls);
            i += m[0].length;
            continue;
          }
          push(i, i + 1, "tok-keyword");
          i++;
          continue;
        }

        // Labels <fig:arch>
        if (ch === "<") {
          const m = line.slice(i).match(/^<[A-Za-z0-9_.:-]+>/);
          if (m) {
            push(i, i + m[0].length, "tok-label");
            i += m[0].length;
            continue;
          }
        }

        // References & Citations @vaswani2017 or @fig:arch
        if (ch === "@" && (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]))) {
          const m = line.slice(i).match(/^@[A-Za-z0-9_.:-]+/);
          if (m) {
            push(i, i + m[0].length, "tok-ref");
            i += m[0].length;
            continue;
          }
        }

        // Numbers & Typst lengths (10pt, 0.72in, 100%, 1.5em, 2fr)
        if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z_]/.test(line[i - 1]))) {
          const m = line.slice(i).match(/^\d+(?:\.\d+)?(?:pt|mm|cm|in|em|fr|deg|rad|%)?/);
          if (m) {
            push(i, i + m[0].length, "tok-number");
            i += m[0].length;
            continue;
          }
        }

        // Identifiers (keywords, function calls, named parameters)
        if (/[A-Za-z_]/.test(ch)) {
          const m = line.slice(i).match(/^[A-Za-z_][A-Za-z0-9_-]*/);
          if (m) {
            const word = m[0];
            const after = line[i + word.length] || "";
            if (TYPST_KEYWORDS.has(word) && (i === 0 || /[\s({[,;:]/.test(line[i - 1]))) {
              push(i, i + word.length, "tok-keyword");
            } else if (after === "(") {
              push(i, i + word.length, "tok-func");
            } else if (after === ":" && line[i + word.length + 1] !== ":") {
              push(i, i + word.length, "tok-param");
            }
            i += word.length;
            continue;
          }
        }

        // Strong *bold*
        if (ch === "*" && next !== " " && next !== "") {
          const endIdx = line.indexOf("*", i + 1);
          if (endIdx > i + 1 && line[endIdx - 1] !== " ") {
            push(i, endIdx + 1, "tok-strong");
            i = endIdx + 1;
            continue;
          }
        }

        // Emphasis _italic_
        if (ch === "_" && (i === 0 || /[\s(\[{]/.test(line[i - 1])) && next !== " " && next !== "") {
          const endIdx = line.indexOf("_", i + 1);
          if (endIdx > i + 1 && line[endIdx - 1] !== " ") {
            push(i, endIdx + 1, "tok-emph");
            i = endIdx + 1;
            continue;
          }
        }

        i++;
      }

      result.push(toks);
    }

    return result;
  }

  function tokenizeBibLine(line) {
    const toks = [];
    const trimmed = line.trimStart();
    if (trimmed.startsWith("%")) {
      return [{ start: 0, end: line.length, cls: "tok-comment" }];
    }
    const entryMatch = line.match(/^(\s*)(@[A-Za-z]+)(\s*\{)([^,]*)/);
    if (entryMatch) {
      const p1 = entryMatch[1].length;
      const p2 = p1 + entryMatch[2].length;
      const p3 = p2 + entryMatch[3].length;
      toks.push({ start: p1, end: p2, cls: "tok-keyword" });
      toks.push({ start: p3, end: p3 + entryMatch[4].length, cls: "tok-label" });
      return toks;
    }
    const kv = line.match(/^(\s*)([A-Za-z_-]+)(\s*=)(.*)$/);
    if (kv) {
      const kStart = kv[1].length;
      const kEnd = kStart + kv[2].length;
      const vStart = kEnd + kv[3].length;
      toks.push({ start: kStart, end: kEnd, cls: "tok-param" });
      toks.push({ start: vStart, end: line.length, cls: "tok-string" });
    }
    return toks;
  }

  function tokenizePlainLine() {
    return [];
  }

  /**
   * Merge base syntax tokens with diagnostic overlays and search matches on a single line.
   */
  function renderLineHtml(lineText, lineStartGlobal, baseTokens, diagSpans, searchSpans) {
    const len = lineText.length;
    if (len === 0) {
      return "<br>";
    }

    const cuts = new Set([0, len]);
    for (const t of baseTokens) {
      cuts.add(Math.max(0, Math.min(len, t.start)));
      cuts.add(Math.max(0, Math.min(len, t.end)));
    }
    for (const d of diagSpans) {
      cuts.add(Math.max(0, Math.min(len, d.start - lineStartGlobal)));
      cuts.add(Math.max(0, Math.min(len, d.end - lineStartGlobal)));
    }
    for (const m of searchSpans) {
      cuts.add(Math.max(0, Math.min(len, m.start - lineStartGlobal)));
      cuts.add(Math.max(0, Math.min(len, m.end - lineStartGlobal)));
    }

    const sorted = Array.from(cuts).sort((a, b) => a - b);
    let html = "";
    for (let k = 0; k < sorted.length - 1; k++) {
      const a = sorted[k];
      const b = sorted[k + 1];
      if (b <= a) continue;
      const gA = lineStartGlobal + a;
      const gB = lineStartGlobal + b;

      const classes = [];
      for (const t of baseTokens) {
        if (t.start <= a && t.end >= b) {
          classes.push(t.cls);
          break;
        }
      }
      for (const d of diagSpans) {
        if (d.start < gB && d.end > gA) {
          classes.push(d.severity === "warning" ? "diag-warn" : "diag-err");
          break;
        }
      }
      for (const m of searchSpans) {
        if (m.start < gB && m.end > gA) {
          classes.push(m.active ? "find-match-active" : "find-match");
          break;
        }
      }

      const chunk = escapeHtml(lineText.slice(a, b));
      if (classes.length > 0) {
        html += `<span class="${classes.join(" ")}">${chunk}</span>`;
      } else {
        html += chunk;
      }
    }
    return html;
  }

  class TypliteEditor {
    constructor(mountEl, opts = {}) {
      this.mountEl = mountEl;
      this.opts = opts;
      this.ext = "typ";
      this.diagnostics = [];
      this.searchMatches = [];
      this.activeSearchIdx = -1;
      this.activeLine = 1;
      this.flashLine = -1;
      this.lineStarts = [0];
      this.acItems = [];
      this.acSelected = 0;
      this.acReplaceStart = 0;
      this.acOpen = false;
      this.wordWrap = true;
      this._renderQueued = false;

      this._buildDom();
      this._bindEvents();
    }

    _buildDom() {
      this.mountEl.innerHTML = "";

      this.scrollEl = document.createElement("div");
      this.scrollEl.className = "editor-scroll";

      this.stageEl = document.createElement("div");
      this.stageEl.className = "editor-stage";

      this.highlightEl = document.createElement("div");
      this.highlightEl.className = "editor-highlight";
      this.highlightEl.setAttribute("aria-hidden", "true");

      this.textarea = document.createElement("textarea");
      this.textarea.className = "editor-input";
      this.textarea.setAttribute("spellcheck", "false");
      this.textarea.setAttribute("autocapitalize", "off");
      this.textarea.setAttribute("autocomplete", "off");
      this.textarea.setAttribute("autocorrect", "off");

      this.stageEl.appendChild(this.highlightEl);
      this.stageEl.appendChild(this.textarea);
      this.scrollEl.appendChild(this.stageEl);
      this.mountEl.appendChild(this.scrollEl);

      // Autocomplete popup
      this.acEl = document.createElement("div");
      this.acEl.className = "ac-popup hidden";
      this.mountEl.appendChild(this.acEl);

      // Hover diagnostic tooltip
      this.tipEl = document.createElement("div");
      this.tipEl.className = "diag-hover-tip hidden";
      this.mountEl.appendChild(this.tipEl);
    }

    _bindEvents() {
      this.textarea.addEventListener("input", () => {
        this._syncActiveLine();
        this.scheduleRender();
        if (this.opts.onChange) {
          this.opts.onChange(this.textarea.value);
        }
        this._maybeAutoComplete();
      });

      this.textarea.addEventListener("keydown", (e) => this._handleKeydown(e));

      this.textarea.addEventListener("click", () => {
        this.hideAutocomplete();
        this._syncActiveLine();
        this.scheduleRender();
        this._emitCursor(true);
      });

      this.textarea.addEventListener("keyup", (e) => {
        if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(e.key)) {
          this._syncActiveLine();
          this.scheduleRender();
          this._emitCursor(false);
        }
      });

      this.textarea.addEventListener("blur", () => {
        setTimeout(() => this.hideAutocomplete(), 150);
      });

      // Clipboard image paste -> saves to images/ folder
      this.textarea.addEventListener("paste", (e) => {
        if (!e.clipboardData || !this.opts.onPasteImage) return;
        for (const item of e.clipboardData.items) {
          if (item.type && item.type.startsWith("image/")) {
            const blob = item.getAsFile();
            if (blob) {
              e.preventDefault();
              this.opts.onPasteImage(blob, item.type);
              return;
            }
          }
        }
      });

      // Hover tooltip for compiler errors/warnings
      this.scrollEl.addEventListener("mousemove", (e) => this._handleHoverDiag(e));
      this.scrollEl.addEventListener("mouseleave", () => {
        this.tipEl.classList.add("hidden");
      });
    }

    _handleKeydown(e) {
      // Autocomplete navigation
      if (this.acOpen) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          this.acSelected = (this.acSelected + 1) % this.acItems.length;
          this._renderAc();
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          this.acSelected = (this.acSelected - 1 + this.acItems.length) % this.acItems.length;
          this._renderAc();
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          this._applyAc(this.acItems[this.acSelected]);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          this.hideAutocomplete();
          return;
        }
      }

      // Ctrl+Space => explicit autocomplete
      if (e.ctrlKey && e.code === "Space") {
        e.preventDefault();
        this.triggerAutocomplete(true);
        return;
      }

      // Ctrl+/ => toggle line comment
      if (e.ctrlKey && e.key === "/") {
        e.preventDefault();
        this._toggleComment();
        return;
      }

      // Tab / Shift+Tab indent
      if (e.key === "Tab") {
        e.preventDefault();
        this._handleTab(e.shiftKey);
        return;
      }

      // Enter auto-indent
      if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) {
        const start = this.textarea.selectionStart;
        const end = this.textarea.selectionEnd;
        const val = this.textarea.value;
        const lineStart = val.lastIndexOf("\n", start - 1) + 1;
        const lineBefore = val.slice(lineStart, start);
        const indentMatch = lineBefore.match(/^(\s*)/);
        let indent = indentMatch ? indentMatch[1] : "";
        const trimmedBefore = lineBefore.trimEnd();
        const charAfter = val[end] || "";
        if (
          (trimmedBefore.endsWith("{") || trimmedBefore.endsWith("[") || trimmedBefore.endsWith("(")) &&
          (charAfter === "}" || charAfter === "]" || charAfter === ")")
        ) {
          e.preventDefault();
          const insert = "\n" + indent + "  \n" + indent;
          this._execInsert(insert, start, end, start + 1 + indent.length + 2);
          return;
        }
        if (trimmedBefore.endsWith("{") || trimmedBefore.endsWith("[") || trimmedBefore.endsWith("(")) {
          indent += "  ";
        }
        if (indent.length > 0) {
          e.preventDefault();
          this._execInsert("\n" + indent, start, end);
        }
        return;
      }

      // Smart auto-close brackets, quotes, and math $
      if (!e.ctrlKey && !e.altKey && !e.metaKey && AUTO_CLOSE_PAIRS[e.key]) {
        const open = e.key;
        const close = AUTO_CLOSE_PAIRS[open];
        const start = this.textarea.selectionStart;
        const end = this.textarea.selectionEnd;
        const val = this.textarea.value;

        // If typing closing quote/$ right before an identical char, skip over it
        if (start === end && open === close && val[start] === close) {
          e.preventDefault();
          this.textarea.setSelectionRange(start + 1, start + 1);
          return;
        }
        // Wrap selection
        if (start !== end) {
          e.preventDefault();
          const selected = val.slice(start, end);
          this._execInsert(open + selected + close, start, end, start + 1, end + 1);
          return;
        }
        // Only auto-close when next char is whitespace/closing/EOL
        const nextChar = val[start] || "";
        if (nextChar === "" || /[\s)\]}.,;:]/.test(nextChar)) {
          e.preventDefault();
          this._execInsert(open + close, start, end, start + 1);
        }
      }
    }

    _execInsert(text, start, end, caretStart = null, caretEnd = null) {
      this.textarea.focus();
      this.textarea.setSelectionRange(start, end);
      // execCommand keeps native Ctrl+Z undo history intact in Chromium/WebView2
      const ok = document.execCommand("insertText", false, text);
      if (!ok) {
        this.textarea.setRangeText(text, start, end, "end");
        this.textarea.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (caretStart !== null) {
        this.textarea.setSelectionRange(caretStart, caretEnd ?? caretStart);
      }
      this._syncActiveLine();
      this.scheduleRender();
    }

    _handleTab(dedent) {
      const val = this.textarea.value;
      const start = this.textarea.selectionStart;
      const end = this.textarea.selectionEnd;
      if (!dedent && start === end) {
        this._execInsert("  ", start, end);
        return;
      }
      const lineStart = val.lastIndexOf("\n", start - 1) + 1;
      const lineEndIdx = val.indexOf("\n", end);
      const blockEnd = lineEndIdx === -1 ? val.length : lineEndIdx;
      const block = val.slice(lineStart, blockEnd);
      const lines = block.split("\n");
      const updated = lines.map((l) => {
        if (dedent) {
          if (l.startsWith("  ")) return l.slice(2);
          if (l.startsWith("\t") || l.startsWith(" ")) return l.slice(1);
          return l;
        }
        return "  " + l;
      });
      const joined = updated.join("\n");
      this._execInsert(joined, lineStart, blockEnd, lineStart, lineStart + joined.length);
    }

    _toggleComment() {
      const val = this.textarea.value;
      const start = this.textarea.selectionStart;
      const end = this.textarea.selectionEnd;
      const lineStart = val.lastIndexOf("\n", start - 1) + 1;
      const lineEndIdx = val.indexOf("\n", end);
      const blockEnd = lineEndIdx === -1 ? val.length : lineEndIdx;
      const lines = val.slice(lineStart, blockEnd).split("\n");
      const prefix = this.ext === "bib" ? "% " : "// ";
      const rawPrefix = this.ext === "bib" ? "%" : "//";
      const allCommented = lines.every((l) => l.trim() === "" || l.trimStart().startsWith(rawPrefix));
      const updated = lines.map((l) => {
        if (l.trim() === "") return l;
        if (allCommented) {
          return l.replace(new RegExp("^(\\s*)" + (rawPrefix === "//" ? "\\/\\/ ?" : "% ?")), "$1");
        }
        return prefix + l;
      });
      const joined = updated.join("\n");
      this._execInsert(joined, lineStart, blockEnd, lineStart, lineStart + joined.length);
    }

    _maybeAutoComplete() {
      if (this.ext !== "typ" || !this.opts.onAutocomplete) return;
      const pos = this.textarea.selectionStart;
      const val = this.textarea.value;
      const ch = val[pos - 1] || "";
      if (ch === "#" || ch === "@" || ch === "<" || ch === ".") {
        this.triggerAutocomplete(false);
      } else if (this.acOpen) {
        if (/[A-Za-z0-9_:-]/.test(ch)) {
          this.triggerAutocomplete(false);
        } else {
          this.hideAutocomplete();
        }
      }
    }

    async triggerAutocomplete(explicit) {
      if (!this.opts.onAutocomplete) return;
      const pos = this.textarea.selectionStart;
      const res = await this.opts.onAutocomplete(pos, explicit);
      if (!res || !res.items || res.items.length === 0) {
        this.hideAutocomplete();
        return;
      }
      this.acReplaceStart = res.replace_start_utf16;
      this.acItems = res.items;
      this.acSelected = 0;
      this.acOpen = true;
      this._positionAc(pos);
      this._renderAc();
    }

    _positionAc(offset) {
      const coords = this._measureCaretCoords(offset);
      const mountRect = this.mountEl.getBoundingClientRect();
      let left = coords.left - this.scrollEl.scrollLeft;
      let top = coords.top - this.scrollEl.scrollTop + coords.lineHeight + 4;
      if (left + 280 > mountRect.width) left = Math.max(8, mountRect.width - 290);
      if (top + 210 > mountRect.height) top = Math.max(8, top - 230);
      this.acEl.style.left = `${left}px`;
      this.acEl.style.top = `${top}px`;
      this.acEl.classList.remove("hidden");
    }

    _renderAc() {
      this.acEl.innerHTML = "";
      this.acItems.forEach((item, idx) => {
        const row = document.createElement("div");
        row.className = "ac-item" + (idx === this.acSelected ? " selected" : "");
        row.innerHTML = `
          <span class="ac-kind">${escapeHtml(item.kind)}</span>
          <span class="ac-label">${escapeHtml(item.label)}</span>
          ${item.detail ? `<span class="ac-detail">${escapeHtml(item.detail)}</span>` : ""}
        `;
        row.addEventListener("mousedown", (e) => {
          e.preventDefault();
          this._applyAc(item);
        });
        this.acEl.appendChild(row);
      });
      const sel = this.acEl.querySelector(".ac-item.selected");
      if (sel) sel.scrollIntoView({ block: "nearest" });
    }

    _applyAc(item) {
      if (!item) return;
      const raw = item.apply != null ? item.apply : item.label;
      // Handle Typst snippet placeholders like `image(${})` -> insert `image()` with caret inside
      const phMatch = raw.match(/\$\{[^}]*\}/);
      let finalText = raw;
      let caretDelta = raw.length;
      if (phMatch && phMatch.index !== undefined) {
        finalText = raw.replace(/\$\{([^}]*)\}/, "$1");
        caretDelta = phMatch.index + phMatch[1].length;
      }
      const start = Math.min(this.acReplaceStart, this.textarea.selectionStart);
      const end = this.textarea.selectionEnd;
      this._execInsert(finalText, start, end, start + caretDelta);
      this.hideAutocomplete();
    }

    hideAutocomplete() {
      this.acOpen = false;
      this.acEl.classList.add("hidden");
    }

    _measureCaretCoords(offset) {
      const style = window.getComputedStyle(this.textarea);
      const mirror = document.createElement("div");
      mirror.style.position = "absolute";
      mirror.style.visibility = "hidden";
      mirror.style.pointerEvents = "none";
      mirror.style.top = "0";
      mirror.style.left = "0";
      mirror.style.width = `${this.textarea.clientWidth}px`;
      mirror.style.fontFamily = style.fontFamily;
      mirror.style.fontSize = style.fontSize;
      mirror.style.lineHeight = style.lineHeight;
      mirror.style.padding = style.padding;
      mirror.style.whiteSpace = style.whiteSpace;
      mirror.style.overflowWrap = style.overflowWrap;
      mirror.style.tabSize = style.tabSize;

      const textBefore = this.textarea.value.slice(0, offset);
      mirror.textContent = textBefore;
      const marker = document.createElement("span");
      marker.textContent = "\u200B";
      mirror.appendChild(marker);
      this.stageEl.appendChild(mirror);

      const left = marker.offsetLeft;
      const top = marker.offsetTop;
      const lineHeight = parseFloat(style.lineHeight) || 22;
      this.stageEl.removeChild(mirror);
      return { left, top, lineHeight };
    }

    _handleHoverDiag(e) {
      if (!this.diagnostics.length) {
        this.tipEl.classList.add("hidden");
        return;
      }
      const lines = this.highlightEl.children;
      let hoveredLine = -1;
      for (let i = 0; i < lines.length; i++) {
        const rect = lines[i].getBoundingClientRect();
        if (e.clientY >= rect.top && e.clientY <= rect.bottom) {
          hoveredLine = i + 1;
          break;
        }
      }
      if (hoveredLine === -1) {
        this.tipEl.classList.add("hidden");
        return;
      }
      const match = this.diagnostics.find(
        (d) => hoveredLine >= d.line && hoveredLine <= (d.end_line || d.line)
      );
      if (!match) {
        this.tipEl.classList.add("hidden");
        return;
      }
      const mountRect = this.mountEl.getBoundingClientRect();
      this.tipEl.className = "diag-hover-tip" + (match.severity === "warning" ? " warn" : "");
      let html = `<div><strong>${match.severity === "warning" ? "Warning" : "Error"}</strong> (Ln ${match.line}:${match.col}): ${escapeHtml(match.message)}</div>`;
      if (match.hints && match.hints.length) {
        html += `<div class="diag-hover-hint">Hint: ${escapeHtml(match.hints.join(" · "))}</div>`;
      }
      this.tipEl.innerHTML = html;
      const left = Math.min(Math.max(12, e.clientX - mountRect.left + 12), mountRect.width - 360);
      const top = Math.max(8, e.clientY - mountRect.top - 58);
      this.tipEl.style.left = `${left}px`;
      this.tipEl.style.top = `${top}px`;
    }

    _syncActiveLine() {
      const pos = this.textarea.selectionStart;
      const val = this.textarea.value;
      let line = 1;
      let lastNl = -1;
      for (let i = 0; i < pos && i < val.length; i++) {
        if (val.charCodeAt(i) === 10) {
          line++;
          lastNl = i;
        }
      }
      this.activeLine = line;
      this.activeCol = pos - lastNl;
    }

    _emitCursor(fromClick) {
      if (this.opts.onCursor) {
        this.opts.onCursor({
          offset: this.textarea.selectionStart,
          line: this.activeLine,
          col: this.activeCol || 1,
          fromClick
        });
      }
    }

    getValue() {
      return this.textarea.value;
    }

    getCursorOffset() {
      return this.textarea.selectionStart;
    }

    setValue(text, ext = "typ", preserveCursor = false) {
      const prevStart = this.textarea.selectionStart;
      const prevScroll = this.scrollEl.scrollTop;
      this.ext = ext;
      this.textarea.value = text;
      if (preserveCursor) {
        const clamped = Math.min(prevStart, text.length);
        this.textarea.setSelectionRange(clamped, clamped);
        this.scrollEl.scrollTop = prevScroll;
      } else {
        this.textarea.setSelectionRange(0, 0);
        this.scrollEl.scrollTop = 0;
      }
      this._syncActiveLine();
      this.renderNow();
      this._emitCursor(false);
    }

    insertAtCursor(snippet) {
      const start = this.textarea.selectionStart;
      const end = this.textarea.selectionEnd;
      this._execInsert(snippet, start, end);
    }

    setDiagnostics(items) {
      this.diagnostics = items || [];
      this.scheduleRender();
    }

    setSearchMatches(matches, activeIdx) {
      this.searchMatches = matches || [];
      this.activeSearchIdx = activeIdx;
      this.scheduleRender();
    }

    setWordWrap(enabled) {
      this.wordWrap = enabled;
      this.scrollEl.classList.toggle("nowrap", !enabled);
    }

    jumpToOffset(offsetUtf16, flash = true) {
      const val = this.textarea.value;
      const clamped = Math.max(0, Math.min(offsetUtf16, val.length));
      this.textarea.focus();
      this.textarea.setSelectionRange(clamped, clamped);
      this._syncActiveLine();
      if (flash) {
        this.flashLine = this.activeLine;
      }
      this.renderNow();
      this.scrollLineIntoCenter(this.activeLine);
      this._emitCursor(false);
      if (flash) {
        setTimeout(() => {
          this.flashLine = -1;
        }, 1600);
      }
    }

    jumpToLineCol(line, col = 1, flash = true) {
      const lines = this.textarea.value.split("\n");
      let off = 0;
      const targetLine = Math.max(1, Math.min(line, lines.length));
      for (let i = 0; i < targetLine - 1; i++) {
        off += lines[i].length + 1;
      }
      const lineLen = (lines[targetLine - 1] || "").length;
      off += Math.max(0, Math.min(col - 1, lineLen));
      this.jumpToOffset(off, flash);
    }

    scrollLineIntoCenter(lineNum) {
      const el = this.highlightEl.children[lineNum - 1];
      if (!el) return;
      const top = el.offsetTop;
      const target = Math.max(0, top - this.scrollEl.clientHeight * 0.42);
      this.scrollEl.scrollTo({ top: target, behavior: "smooth" });
    }

    scheduleRender() {
      if (this._renderQueued) return;
      this._renderQueued = true;
      requestAnimationFrame(() => {
        this._renderQueued = false;
        this.renderNow();
      });
    }

    renderNow() {
      const text = this.textarea.value;
      const lines = text.split("\n");
      const tokenLines = tokenizeDocument(text, this.ext);

      // Map diagnostics per line and prepare global UTF-16 spans
      const diagByLine = new Map();
      const diagSpans = [];
      for (const d of this.diagnostics) {
        const s = d.start_utf16 || 0;
        const e = Math.max(s + 1, d.end_utf16 || s + 1);
        diagSpans.push({ start: s, end: e, severity: d.severity });
        const prev = diagByLine.get(d.line);
        if (!prev || d.severity === "error") {
          diagByLine.set(d.line, d.severity);
        }
      }

      const searchSpans = this.searchMatches.map((m, idx) => ({
        start: m.start,
        end: m.end,
        active: idx === this.activeSearchIdx
      }));

      let offset = 0;
      const out = [];
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i];
        const lineNum = i + 1;
        const lineEnd = offset + lineText.length;

        const lineDiags = diagSpans.filter((d) => d.start < lineEnd + 1 && d.end > offset);
        const lineSearch = searchSpans.filter((m) => m.start < lineEnd && m.end > offset);

        const cls = ["hl-line"];
        if (lineNum === this.activeLine) cls.push("active-line");
        if (lineNum === this.flashLine) cls.push("jump-flash");
        const sev = diagByLine.get(lineNum);
        if (sev === "error") cls.push("has-err");
        else if (sev === "warning") cls.push("has-warn");

        const inner = renderLineHtml(lineText, offset, tokenLines[i] || [], lineDiags, lineSearch);
        out.push(`<div class="${cls.join(" ")}" data-ln="${lineNum}">${inner}</div>`);
        offset = lineEnd + 1;
      }

      this.highlightEl.innerHTML = out.join("");
    }
  }

  window.TypliteEditor = TypliteEditor;
})();
