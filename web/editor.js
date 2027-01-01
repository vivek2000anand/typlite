/**
 * Lightweight, zero-dependency Typst code editor with:
 * - Mode-aware Typst syntax highlighting (markup prose vs #code vs $math$ vs raw vs comments)
 *   so prose words like `and`, `or`, `in`, `not` never highlight outside Typst code mode
 * - Incremental per-line lexer cache & surgical DOM patching (O(1) click/cursor move, ~1 line on typing)
 * - BibTeX / JSON / TOML fallback highlighting
 * - Exact CSS-grid layered <textarea> + highlighted lines (zero scroll or wrap drift)
 * - Inline wavy error/warning diagnostic underlines + throttled hover popovers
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

  // Statement keywords that put the remainder of the statement (until `;` or EOL) into code mode.
  const TYPST_STMT_KEYWORDS = new Set([
    "let", "set", "show", "import", "include", "if", "else", "for", "while",
    "context", "return", "break", "continue"
  ]);

  const AUTO_CLOSE_PAIRS = {
    "(": ")",
    "[": "]",
    "{": "}",
    '"': '"',
    "$": "$"
  };

  // Precompiled sticky regexes (zero substring allocations per token)
  const RE_HEADING = /^\s*=+(?:\s.*)?$/;
  const RE_FENCE_OPEN = /^\s*(`{3,})[^`]*$/;
  const RE_HASH_IDENT = /#([A-Za-z_][A-Za-z0-9_-]*)/y;
  const RE_IDENT = /[A-Za-z_][A-Za-z0-9_-]*/y;
  const RE_LABEL = /<[A-Za-z0-9_.:-]+>/y;
  const RE_REF = /@[A-Za-z0-9_.:-]+/y;
  const RE_NUMBER = /\d+(?:\.\d+)?(?:pt|mm|cm|in|em|fr|deg|rad|%)?/y;
  const RE_BIB_ENTRY = /^(\s*)(@[A-Za-z]+)(\s*\{)([^,]*)/;
  const RE_BIB_KV = /^(\s*)([A-Za-z_-]+)(\s*=)(.*)$/;

  function escapeHtml(s) {
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function initialLexerState() {
    return {
      blockCommentDepth: 0,
      rawFenceTicks: 0,
      stack: [] // "code_brace" | "code_paren" | "markup_bracket" | "math"
    };
  }

  function cloneLexerState(st) {
    return {
      blockCommentDepth: st.blockCommentDepth,
      rawFenceTicks: st.rawFenceTicks,
      stack: st.stack.slice()
    };
  }

  function lexerStateKey(st) {
    return `${st.blockCommentDepth}|${st.rawFenceTicks}|${st.stack.join(",")}`;
  }

  function currentMode(stack, stmtCodeDepth) {
    if (stack.length === 0) {
      return stmtCodeDepth === 0 ? "code" : "markup";
    }
    const top = stack[stack.length - 1];
    if (top === "math") return "math";
    if (top === "code_brace" || top === "code_paren") return "code";
    // top === "markup_bracket"
    return stmtCodeDepth === stack.length ? "code" : "markup";
  }

  function isIdentChar(ch) {
    if (!ch) return false;
    const c = ch.charCodeAt(0);
    return (
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 95
    );
  }

  function isIdentStart(ch) {
    if (!ch) return false;
    const c = ch.charCodeAt(0);
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
  }

  function isDigit(ch) {
    if (!ch) return false;
    const c = ch.charCodeAt(0);
    return c >= 48 && c <= 57;
  }

  /**
   * Tokenize a single Typst line given the incoming cross-line lexer state.
   * Returns { tokens, endState, endStateKey }.
   */
  function tokenizeTypstLine(line, startState) {
    const st = cloneLexerState(startState);
    const toks = [];
    const len = line.length;
    let i = 0;

    // Statement-level code mode active at a specific stack depth (resets at EOL or `;`).
    let stmtCodeDepth = -1;
    // True right after `#ident` / `.field` / `(...)` / `[...]` in markup mode so chained calls work.
    let afterHashExpr = false;

    const push = (s, e, cls) => {
      if (e > s) toks.push({ start: s, end: e, cls });
    };

    // Continuation of fenced raw block ``` ... ```
    if (st.rawFenceTicks > 0) {
      const trimmed = line.trimStart();
      let ticks = 0;
      while (ticks < trimmed.length && trimmed[ticks] === "`") ticks++;
      if (ticks >= st.rawFenceTicks && trimmed.slice(ticks).trim() === "") {
        st.rawFenceTicks = 0;
      }
      push(0, len, "tok-raw");
      return {
      tokens: toks,
      endState: st,
      endStateKey: lexerStateKey(st),
      endMode: currentMode(st.stack, stmtCodeDepth)
    };
    }

    // Heading or fenced raw block start at top-level markup
    const startMode = currentMode(st.stack, stmtCodeDepth);
    if (st.blockCommentDepth === 0 && startMode === "markup") {
      if (RE_HEADING.test(line)) {
        push(0, len, "tok-heading");
        return {
      tokens: toks,
      endState: st,
      endStateKey: lexerStateKey(st),
      endMode: currentMode(st.stack, stmtCodeDepth)
    };
      }
      const fm = RE_FENCE_OPEN.exec(line);
      if (fm) {
        st.rawFenceTicks = fm[1].length;
        push(0, len, "tok-raw");
        return {
      tokens: toks,
      endState: st,
      endStateKey: lexerStateKey(st),
      endMode: currentMode(st.stack, stmtCodeDepth)
    };
      }
    }

    while (i < len) {
      // Nested /* ... */ block comments work in every mode
      if (st.blockCommentDepth > 0) {
        const start = i;
        while (i < len && st.blockCommentDepth > 0) {
          if (line[i] === "/" && line[i + 1] === "*") {
            st.blockCommentDepth++;
            i += 2;
          } else if (line[i] === "*" && line[i + 1] === "/") {
            st.blockCommentDepth--;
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

      // Line comment //
      if (ch === "/" && next === "/") {
        push(i, len, "tok-comment");
        break;
      }

      // Block comment start /*
      if (ch === "/" && next === "*") {
        const start = i;
        st.blockCommentDepth = 1;
        i += 2;
        while (i < len && st.blockCommentDepth > 0) {
          if (line[i] === "/" && line[i + 1] === "*") {
            st.blockCommentDepth++;
            i += 2;
          } else if (line[i] === "*" && line[i + 1] === "/") {
            st.blockCommentDepth--;
            i += 2;
          } else {
            i++;
          }
        }
        push(start, i, "tok-comment");
        continue;
      }

      const mode = currentMode(st.stack, stmtCodeDepth);

      // ==================== MATH MODE ($...$) ====================
      if (mode === "math") {
        if (ch === "$") {
          push(i, i + 1, "tok-math-delim");
          st.stack.pop();
          i++;
          continue;
        }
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
          RE_HASH_IDENT.lastIndex = i;
          const m = RE_HASH_IDENT.exec(line);
          if (m) {
            push(i, i + m[0].length, TYPST_KEYWORDS.has(m[1]) ? "tok-keyword" : "tok-func");
            i += m[0].length;
            continue;
          }
        }
        const start = i;
        while (
          i < len &&
          line[i] !== "$" &&
          line[i] !== '"' &&
          line[i] !== "#" &&
          !(line[i] === "/" && (line[i + 1] === "/" || line[i + 1] === "*"))
        ) {
          if (line[i] === "\\" && i + 1 < len) {
            i += 2;
          } else {
            i++;
          }
        }
        if (i === start) i++;
        push(start, i, "tok-math");
        continue;
      }

      // ==================== CODE MODE ====================
      if (mode === "code") {
        // Semicolon terminates line-scoped `#stmt` code mode at its own depth
        if (ch === ";") {
          if (stmtCodeDepth === st.stack.length) {
            stmtCodeDepth = -1;
          }
          i++;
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

        // Raw inline backticks inside code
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

        // Math inside code
        if (ch === "$") {
          push(i, i + 1, "tok-math-delim");
          st.stack.push("math");
          i++;
          continue;
        }

        // Delimiters in code mode
        if (ch === "{") {
          st.stack.push("code_brace");
          i++;
          continue;
        }
        if (ch === "(") {
          st.stack.push("code_paren");
          i++;
          continue;
        }
        if (ch === "[") {
          st.stack.push("markup_bracket");
          i++;
          continue;
        }
        if (ch === "}") {
          if (st.stack.length > 0 && st.stack[st.stack.length - 1] === "code_brace") {
            st.stack.pop();
            if (stmtCodeDepth > st.stack.length) stmtCodeDepth = -1;
          }
          i++;
          continue;
        }
        if (ch === ")") {
          if (st.stack.length > 0 && st.stack[st.stack.length - 1] === "code_paren") {
            st.stack.pop();
            if (stmtCodeDepth > st.stack.length) stmtCodeDepth = -1;
            // Allow trailing `[...]` content argument after `#func(...)` in markup mode
            if (currentMode(st.stack, stmtCodeDepth) === "markup") {
              afterHashExpr = true;
            }
          }
          i++;
          continue;
        }

        // Labels <fig:arch> in code mode (e.g. `cite(<key>)`)
        if (ch === "<") {
          RE_LABEL.lastIndex = i;
          const m = RE_LABEL.exec(line);
          if (m) {
            push(i, i + m[0].length, "tok-label");
            i += m[0].length;
            continue;
          }
        }

        // Numbers & Typst lengths (10pt, 0.72in, 100%, 1.5em, 2fr)
        if (isDigit(ch) && (i === 0 || !isIdentChar(line[i - 1]))) {
          RE_NUMBER.lastIndex = i;
          const m = RE_NUMBER.exec(line);
          if (m) {
            push(i, i + m[0].length, "tok-number");
            i += m[0].length;
            continue;
          }
        }

        // Identifiers (keywords, functions, named parameters)
        if (isIdentStart(ch)) {
          RE_IDENT.lastIndex = i;
          const m = RE_IDENT.exec(line);
          if (m) {
            const word = m[0];
            const end = i + word.length;
            const after = line[end] || "";
            const prev = i > 0 ? line[i - 1] : "";
            if (after === ":" && line[end + 1] !== ":" && prev !== ".") {
              push(i, end, "tok-param");
            } else if (TYPST_KEYWORDS.has(word) && prev !== ".") {
              push(i, end, "tok-keyword");
            } else if (after === "(") {
              push(i, end, "tok-func");
            }
            i = end;
            continue;
          }
        }

        i++;
        continue;
      }

      // ==================== MARKUP (PROSE) MODE ====================
      // Chained access / arguments immediately following `#ident` (e.g. `#foo.bar(x: 1)[body]`)
      if (afterHashExpr) {
        if (ch === "(") {
          afterHashExpr = false;
          st.stack.push("code_paren");
          i++;
          continue;
        }
        if (ch === "[") {
          afterHashExpr = false;
          st.stack.push("markup_bracket");
          i++;
          continue;
        }
        if (ch === "." && isIdentStart(next)) {
          RE_IDENT.lastIndex = i + 1;
          const m = RE_IDENT.exec(line);
          if (m) {
            push(i + 1, i + 1 + m[0].length, "tok-func");
            i = i + 1 + m[0].length;
            continue;
          }
        }
        afterHashExpr = false;
      }

      // Escape sequence
      if (ch === "\\" && i + 1 < len) {
        push(i, i + 2, "tok-punct");
        i += 2;
        continue;
      }

      // Nested `[` / closing `]` when inside a `[...]` markup content block
      if (ch === "[" && st.stack.length > 0 && st.stack[st.stack.length - 1] === "markup_bracket") {
        st.stack.push("markup_bracket");
        i++;
        continue;
      }
      if (ch === "]" && st.stack.length > 0 && st.stack[st.stack.length - 1] === "markup_bracket") {
        st.stack.pop();
        // If we returned to outer markup after `#func[body]`, allow chained `[body2]`
        if (currentMode(st.stack, stmtCodeDepth) === "markup") {
          afterHashExpr = true;
        }
        i++;
        continue;
      }

      // Math delimiter $
      if (ch === "$") {
        push(i, i + 1, "tok-math-delim");
        st.stack.push("math");
        i++;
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

      // Hash code introducer: #{ ... }, #( ... ), #keyword ..., #func(...)
      if (ch === "#") {
        if (next === "{") {
          push(i, i + 1, "tok-keyword");
          st.stack.push("code_brace");
          i += 2;
          continue;
        }
        if (next === "(") {
          push(i, i + 1, "tok-keyword");
          st.stack.push("code_paren");
          i += 2;
          continue;
        }
        RE_HASH_IDENT.lastIndex = i;
        const m = RE_HASH_IDENT.exec(line);
        if (m) {
          const word = m[1];
          const isKw = TYPST_KEYWORDS.has(word);
          push(i, i + m[0].length, isKw ? "tok-keyword" : "tok-func");
          i += m[0].length;
          if (TYPST_STMT_KEYWORDS.has(word)) {
            stmtCodeDepth = st.stack.length;
          } else {
            afterHashExpr = true;
          }
          continue;
        }
        push(i, i + 1, "tok-keyword");
        i++;
        continue;
      }

      // Labels <fig:arch>
      if (ch === "<") {
        RE_LABEL.lastIndex = i;
        const m = RE_LABEL.exec(line);
        if (m) {
          push(i, i + m[0].length, "tok-label");
          i += m[0].length;
          continue;
        }
      }

      // References & Citations @vaswani2017 or @fig:arch
      if (ch === "@" && (i === 0 || !isIdentChar(line[i - 1]))) {
        RE_REF.lastIndex = i;
        const m = RE_REF.exec(line);
        if (m) {
          push(i, i + m[0].length, "tok-ref");
          i += m[0].length;
          continue;
        }
      }

      // Strong *bold*
      if (ch === "*" && next !== " " && next !== "" && next !== "*") {
        const endIdx = line.indexOf("*", i + 1);
        if (endIdx > i + 1 && line[endIdx - 1] !== " ") {
          push(i, endIdx + 1, "tok-strong");
          i = endIdx + 1;
          continue;
        }
      }

      // Emphasis _italic_
      if (ch === "_" && (i === 0 || /[\s(\[{]/.test(line[i - 1])) && next !== " " && next !== "" && next !== "_") {
        const endIdx = line.indexOf("_", i + 1);
        if (endIdx > i + 1 && line[endIdx - 1] !== " ") {
          push(i, endIdx + 1, "tok-emph");
          i = endIdx + 1;
          continue;
        }
      }

      // Skip plain prose word runs in one jump (avoids per-char loop overhead on long paragraphs)
      if (isIdentChar(ch)) {
        i++;
        while (i < len && isIdentChar(line[i]) && line[i] !== "_") i++;
        continue;
      }

      i++;
    }

    return {
      tokens: toks,
      endState: st,
      endStateKey: lexerStateKey(st),
      endMode: currentMode(st.stack, stmtCodeDepth)
    };
  }

  function tokenizeBibLine(line) {
    const toks = [];
    const trimmed = line.trimStart();
    if (trimmed.startsWith("%")) {
      return [{ start: 0, end: line.length, cls: "tok-comment" }];
    }
    const entryMatch = RE_BIB_ENTRY.exec(line);
    if (entryMatch) {
      const p1 = entryMatch[1].length;
      const p2 = p1 + entryMatch[2].length;
      const p3 = p2 + entryMatch[3].length;
      toks.push({ start: p1, end: p2, cls: "tok-keyword" });
      toks.push({ start: p3, end: p3 + entryMatch[4].length, cls: "tok-label" });
      return toks;
    }
    const kv = RE_BIB_KV.exec(line);
    if (kv) {
      const kStart = kv[1].length;
      const kEnd = kStart + kv[2].length;
      const vStart = kEnd + kv[3].length;
      toks.push({ start: kStart, end: kEnd, cls: "tok-param" });
      toks.push({ start: vStart, end: line.length, cls: "tok-string" });
    }
    return toks;
  }

  /**
   * Merge base syntax tokens with diagnostic overlays and search matches on a single line.
   * Fast path when there are no diagnostics or search matches on the line (99% of lines).
   */
  function renderLineHtml(lineText, lineStartGlobal, baseTokens, diagSpans, searchSpans) {
    const len = lineText.length;
    if (len === 0) {
      return "<br>";
    }

    // Fast path: syntax tokens only (already non-overlapping and sorted)
    if (diagSpans.length === 0 && searchSpans.length === 0) {
      if (baseTokens.length === 0) {
        return escapeHtml(lineText);
      }
      let html = "";
      let pos = 0;
      for (let tIdx = 0; tIdx < baseTokens.length; tIdx++) {
        const t = baseTokens[tIdx];
        if (t.start > pos) {
          html += escapeHtml(lineText.slice(pos, t.start));
        }
        const s = Math.max(pos, t.start);
        const e = Math.min(len, t.end);
        if (e > s) {
          html += `<span class="${t.cls}">${escapeHtml(lineText.slice(s, e))}</span>`;
          pos = e;
        }
      }
      if (pos < len) {
        html += escapeHtml(lineText.slice(pos));
      }
      return html;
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
      this._diagSig = "";
      this.searchMatches = [];
      this.activeSearchIdx = -1;
      this._searchSig = "";
      this.activeLine = 1;
      this.activeCol = 1;
      this._activeLineEl = null;
      this.flashLine = -1;
      this._flashTimer = null;

      // Incremental line cache:
      // entries[i] = { text, startStateKey, endState, endStateKey, tokens, overlayKey }
      this._lines = [];
      this._lineStarts = [0];
      this._overlayDirtyLines = null; // null => full check if overlay changed, or Set<number>

      this.acItems = [];
      this.acSelected = 0;
      this.acReplaceStart = 0;
      this.acOpen = false;
      this._acTimer = null;
      this._acReqId = 0;
      this.wordWrap = true;
      this._renderQueued = false;
      this._forceFullRender = false;
      this._hoverRaf = 0;
      this._lastHoverEvent = null;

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
        this._patchDocument();
        this._syncActiveLine();
        this._updateActiveLineDom();
        if (this.opts.onChange) {
          this.opts.onChange(this.textarea.value);
        }
        this._maybeAutoComplete();
      });

      this.textarea.addEventListener("keydown", (e) => this._handleKeydown(e));

      // O(1) cursor placement on click — never re-tokenizes or rebuilds DOM
      this.textarea.addEventListener("click", () => {
        this.hideAutocomplete();
        this._syncActiveLine();
        this._updateActiveLineDom();
        this._emitCursor(true);
      });

      this.textarea.addEventListener("keyup", (e) => {
        if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(e.key)) {
          this._syncActiveLine();
          this._updateActiveLineDom();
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

      // Throttled hover tooltip for compiler errors/warnings (zero work when 0 diagnostics)
      this.scrollEl.addEventListener("mousemove", (e) => {
        if (!this.diagnostics.length) return;
        this._lastHoverEvent = e;
        if (!this._hoverRaf) {
          this._hoverRaf = requestAnimationFrame(() => {
            this._hoverRaf = 0;
            if (this._lastHoverEvent) {
              this._handleHoverDiag(this._lastHoverEvent);
            }
          });
        }
      }, { passive: true });
      this.scrollEl.addEventListener("mouseleave", () => {
        this._lastHoverEvent = null;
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

      // Ctrl+/ or Cmd+/ => toggle line comment
      if ((e.ctrlKey || e.metaKey) && e.key === "/") {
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
      this._updateActiveLineDom();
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

    _isDotAutocompleteContext() {
      const lineIdx = this.activeLine - 1;
      const entry = this._lines[lineIdx];
      if (!entry) return false;
      const lineBefore = entry.text.slice(0, Math.max(0, this.activeCol - 1));
      const startState = lineIdx > 0 && this._lines[lineIdx - 1]
        ? this._lines[lineIdx - 1].endState
        : initialLexerState();
      const partial = tokenizeTypstLine(lineBefore, startState);
      if (partial.endState.blockCommentDepth > 0 || partial.endState.rawFenceTicks > 0) {
        return false;
      }
      const lastTok = partial.tokens[partial.tokens.length - 1];
      if (lastTok && lastTok.end >= lineBefore.length && (lastTok.cls === "tok-comment" || lastTok.cls === "tok-raw" || lastTok.cls === "tok-string")) {
        return false;
      }
      if (partial.endMode === "code" || partial.endMode === "math") {
        return true;
      }
      // Chained access right after `#ident` (e.g. `#text.`, `#math.`)
      return /#[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*\.$/.test(lineBefore);
    }

    _maybeAutoComplete() {
      if (this.ext !== "typ" || !this.opts.onAutocomplete) return;
      clearTimeout(this._acTimer);
      this._acTimer = null;
      const pos = this.textarea.selectionStart;
      const val = this.textarea.value;
      const ch = val[pos - 1] || "";

      const shouldTrigger =
        ch === "#" ||
        ch === "@" ||
        ch === "<" ||
        (ch === "." && this._isDotAutocompleteContext());

      if (shouldTrigger) {
        // Debounce implicit autocomplete so fast typing never floods /api/complete
        this._acTimer = setTimeout(() => {
          this._acTimer = null;
          this.triggerAutocomplete(false);
        }, 140);
      } else if (this.acOpen) {
        if (/[A-Za-z0-9_:-]/.test(ch)) {
          this._acTimer = setTimeout(() => {
            this._acTimer = null;
            this.triggerAutocomplete(false);
          }, 90);
        } else {
          this.hideAutocomplete();
        }
      }
    }

    async triggerAutocomplete(explicit) {
      if (!this.opts.onAutocomplete) return;
      clearTimeout(this._acTimer);
      this._acTimer = null;
      const pos = this.textarea.selectionStart;
      const reqId = ++this._acReqId;
      const res = await this.opts.onAutocomplete(pos, explicit, this.textarea.value);
      // Drop stale response if user kept typing or moved caret while request was in flight
      if (reqId !== this._acReqId || this.textarea.selectionStart !== pos) {
        return;
      }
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
      clearTimeout(this._acTimer);
      this._acTimer = null;
      this._acReqId++;
      this.acOpen = false;
      this.acEl.classList.add("hidden");
    }

    _measureCaretCoords(offset) {
      const style = window.getComputedStyle(this.textarea);
      const lineIdx = Math.max(0, this.activeLine - 1);
      const lineEl = this.highlightEl.children[lineIdx] || null;
      const lineStart = this._lineStarts[lineIdx] || 0;
      const linePrefix = this.textarea.value.slice(lineStart, Math.max(lineStart, offset));

      const padLeft = parseFloat(style.paddingLeft) || 62;
      const padRight = parseFloat(style.paddingRight) || 18;
      const padTop = parseFloat(style.paddingTop) || 12;
      const contentWidth = lineEl
        ? lineEl.clientWidth
        : Math.max(100, this.textarea.clientWidth - padLeft - padRight);

      // Measure only the current line (O(line length)) instead of laying out the full document prefix
      const mirror = document.createElement("div");
      mirror.style.position = "absolute";
      mirror.style.visibility = "hidden";
      mirror.style.pointerEvents = "none";
      mirror.style.top = "0";
      mirror.style.left = "0";
      mirror.style.width = `${contentWidth}px`;
      mirror.style.fontFamily = style.fontFamily;
      mirror.style.fontSize = style.fontSize;
      mirror.style.lineHeight = style.lineHeight;
      mirror.style.whiteSpace = style.whiteSpace;
      mirror.style.overflowWrap = style.overflowWrap;
      mirror.style.wordBreak = style.wordBreak;
      mirror.style.tabSize = style.tabSize;

      mirror.textContent = linePrefix;
      const marker = document.createElement("span");
      marker.textContent = "\u200B";
      mirror.appendChild(marker);
      this.stageEl.appendChild(mirror);

      const left = padLeft + marker.offsetLeft;
      const top = (lineEl ? lineEl.offsetTop : padTop) + marker.offsetTop;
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
      if (!lines.length) return;
      const stageRect = this.stageEl.getBoundingClientRect();
      const relY = e.clientY - stageRect.top;

      // Binary search line elements by offsetTop (O(log N) instead of O(N) getBoundingClientRect)
      let lo = 0;
      let hi = lines.length - 1;
      let hoveredLine = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const el = lines[mid];
        const top = el.offsetTop;
        const bottom = top + el.offsetHeight;
        if (relY < top) {
          hi = mid - 1;
        } else if (relY > bottom) {
          lo = mid + 1;
        } else {
          hoveredLine = mid + 1;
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

    // O(log N) lookup via cached lineStarts table
    _syncActiveLine() {
      const pos = this.textarea.selectionStart;
      const starts = this._lineStarts;
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= pos) lo = mid;
        else hi = mid - 1;
      }
      this.activeLine = lo + 1;
      this.activeCol = pos - starts[lo] + 1;
    }

    // O(1) active-line highlight toggle (paint-only, zero reflow)
    _updateActiveLineDom() {
      const nextEl = this.highlightEl.children[this.activeLine - 1] || null;
      if (this._activeLineEl === nextEl) return;
      if (this._activeLineEl) {
        this._activeLineEl.classList.remove("active-line");
      }
      if (nextEl) {
        nextEl.classList.add("active-line");
      }
      this._activeLineEl = nextEl;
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
      this._lines = [];
      this._activeLineEl = null;
      this.renderFull();
      if (preserveCursor) {
        const clamped = Math.min(prevStart, text.length);
        this.textarea.setSelectionRange(clamped, clamped);
        this.scrollEl.scrollTop = prevScroll;
      } else {
        this.textarea.setSelectionRange(0, 0);
        this.scrollEl.scrollTop = 0;
      }
      this._syncActiveLine();
      this._updateActiveLineDom();
      this._emitCursor(false);
    }

    insertAtCursor(snippet) {
      const start = this.textarea.selectionStart;
      const end = this.textarea.selectionEnd;
      this._execInsert(snippet, start, end);
    }

    setDiagnostics(items) {
      const next = items || [];
      const sig = next
        .map((d) => `${d.severity}:${d.line}:${d.start_utf16}:${d.end_utf16}:${d.message}`)
        .join("|");
      if (sig === this._diagSig) return;
      this._diagSig = sig;
      this.diagnostics = next;
      if (!next.length) {
        this.tipEl.classList.add("hidden");
      }
      this._patchOverlaysOnly();
    }

    setSearchMatches(matches, activeIdx) {
      const next = matches || [];
      const sig = `${activeIdx}|${next.length}|${next.length ? next[0].start : ""}|${next.length ? next[next.length - 1].end : ""}`;
      if (sig === this._searchSig && next.length === this.searchMatches.length) return;
      this._searchSig = sig;
      this.searchMatches = next;
      this.activeSearchIdx = activeIdx;
      this._patchOverlaysOnly();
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
      this._updateActiveLineDom();
      if (flash) {
        this._triggerFlash(this.activeLine);
      }
      this.scrollLineIntoCenter(this.activeLine);
      this._emitCursor(false);
    }

    _triggerFlash(lineNum) {
      if (this._flashTimer) {
        clearTimeout(this._flashTimer);
        this._flashTimer = null;
      }
      if (this.flashLine > 0) {
        const prev = this.highlightEl.children[this.flashLine - 1];
        if (prev) prev.classList.remove("jump-flash");
      }
      this.flashLine = lineNum;
      const el = this.highlightEl.children[lineNum - 1];
      if (el) {
        el.classList.remove("jump-flash");
        void el.offsetWidth;
        el.classList.add("jump-flash");
      }
      this._flashTimer = setTimeout(() => {
        if (el) el.classList.remove("jump-flash");
        this.flashLine = -1;
        this._flashTimer = null;
      }, 1600);
    }

    jumpToLineCol(line, col = 1, flash = true) {
      const targetIdx = Math.max(0, Math.min(line - 1, this._lines.length - 1));
      const base = this._lineStarts[targetIdx] || 0;
      const lineLen = (this._lines[targetIdx]?.text || "").length;
      const off = base + Math.max(0, Math.min(col - 1, lineLen));
      this.jumpToOffset(off, flash);
    }

    scrollLineIntoCenter(lineNum) {
      const el = this.highlightEl.children[lineNum - 1];
      if (!el) return;
      const top = el.offsetTop;
      const target = Math.max(0, top - this.scrollEl.clientHeight * 0.42);
      this.scrollEl.scrollTo({ top: target, behavior: "smooth" });
    }

    _buildOverlayIndex() {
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
      return { diagByLine, diagSpans, searchSpans };
    }

    _tokenizeOneLine(lineText, startState) {
      if (this.ext === "bib") {
        const st = initialLexerState();
        return { tokens: tokenizeBibLine(lineText), endState: st, endStateKey: "0|0|" };
      }
      if (this.ext !== "typ" && this.ext !== "") {
        const st = initialLexerState();
        return { tokens: [], endState: st, endStateKey: "0|0|" };
      }
      return tokenizeTypstLine(lineText, startState);
    }

    _overlayForLine(lineNum, offset, lineEnd, overlayIdx) {
      const lineDiags = overlayIdx.diagSpans.length
        ? overlayIdx.diagSpans.filter((d) => d.start < lineEnd + 1 && d.end > offset)
        : [];
      const lineSearch = overlayIdx.searchSpans.length
        ? overlayIdx.searchSpans.filter((m) => m.start < lineEnd && m.end > offset)
        : [];
      const sev = overlayIdx.diagByLine.get(lineNum) || "";
      let key = sev;
      if (lineDiags.length) {
        key += "|D:" + lineDiags.map((d) => `${d.start - offset}:${d.end - offset}:${d.severity}`).join(",");
      }
      if (lineSearch.length) {
        key += "|S:" + lineSearch.map((m) => `${m.start - offset}:${m.end - offset}:${m.active ? 1 : 0}`).join(",");
      }
      return { lineDiags, lineSearch, sev, key };
    }

    _applyLineClass(el, lineNum, sev) {
      el.classList.toggle("active-line", lineNum === this.activeLine);
      el.classList.toggle("jump-flash", lineNum === this.flashLine);
      el.classList.toggle("has-err", sev === "error");
      el.classList.toggle("has-warn", sev === "warning");
    }

    /** Full initial build when switching files or reloading from disk. */
    renderFull() {
      const text = this.textarea.value;
      const rawLines = text.split("\n");
      const overlayIdx = this._buildOverlayIndex();

      const newEntries = new Array(rawLines.length);
      const newStarts = new Array(rawLines.length);
      const out = new Array(rawLines.length);

      let state = initialLexerState();
      let stateKey = lexerStateKey(state);
      let offset = 0;

      for (let i = 0; i < rawLines.length; i++) {
        const lineText = rawLines[i];
        const lineNum = i + 1;
        const lineEnd = offset + lineText.length;
        newStarts[i] = offset;

        const tokRes = this._tokenizeOneLine(lineText, state);
        const ov = this._overlayForLine(lineNum, offset, lineEnd, overlayIdx);

        newEntries[i] = {
          text: lineText,
          startStateKey: stateKey,
          endState: tokRes.endState,
          endStateKey: tokRes.endStateKey,
          tokens: tokRes.tokens,
          overlayKey: ov.key
        };

        const cls = ["hl-line"];
        if (lineNum === this.activeLine) cls.push("active-line");
        if (lineNum === this.flashLine) cls.push("jump-flash");
        if (ov.sev === "error") cls.push("has-err");
        else if (ov.sev === "warning") cls.push("has-warn");

        const inner = renderLineHtml(lineText, offset, tokRes.tokens, ov.lineDiags, ov.lineSearch);
        out[i] = `<div class="${cls.join(" ")}" data-ln="${lineNum}">${inner}</div>`;

        state = tokRes.endState;
        stateKey = tokRes.endStateKey;
        offset = lineEnd + 1;
      }

      this._lines = newEntries;
      this._lineStarts = newStarts;
      this.highlightEl.innerHTML = out.join("");
      this._activeLineEl = this.highlightEl.children[this.activeLine - 1] || null;
    }

    /**
     * Incremental patch on user input:
     * - Diffs old vs new line arrays (prefix + suffix match)
     * - Inserts/removes only the delta <div> elements if line count changed
     * - Re-tokenizes starting at the first changed line and stops as soon as cross-line lexer state converges
     */
    _patchDocument() {
      const text = this.textarea.value;
      const newLines = text.split("\n");
      const oldEntries = this._lines;
      const oldCount = oldEntries.length;
      const newCount = newLines.length;

      if (oldCount === 0 || this.highlightEl.children.length !== oldCount) {
        this.renderFull();
        return;
      }

      // Find first differing line
      let prefix = 0;
      const minLen = Math.min(oldCount, newCount);
      while (prefix < minLen && oldEntries[prefix].text === newLines[prefix]) {
        prefix++;
      }

      // Find unchanged suffix
      let oldSuffixEnd = oldCount - 1;
      let newSuffixEnd = newCount - 1;
      while (
        oldSuffixEnd >= prefix &&
        newSuffixEnd >= prefix &&
        oldEntries[oldSuffixEnd].text === newLines[newSuffixEnd]
      ) {
        oldSuffixEnd--;
        newSuffixEnd--;
      }

      // Rebuild lineStarts from `prefix` onward (fast numeric loop)
      const starts = this._lineStarts;
      starts.length = newCount;
      let offset = prefix === 0 ? 0 : starts[prefix - 1] + newLines[prefix - 1].length + 1;
      for (let i = prefix; i < newCount; i++) {
        starts[i] = offset;
        offset += newLines[i].length + 1;
      }

      // Adjust DOM node count and cached entries if lines were added/removed
      const oldMidCount = oldSuffixEnd - prefix + 1;
      const newMidCount = newSuffixEnd - prefix + 1;
      const delta = newMidCount - oldMidCount;

      if (delta > 0) {
        const frag = document.createDocumentFragment();
        const insertedEntries = new Array(delta);
        for (let k = 0; k < delta; k++) {
          const div = document.createElement("div");
          div.className = "hl-line";
          frag.appendChild(div);
          insertedEntries[k] = null;
        }
        const refNode = this.highlightEl.children[prefix + oldMidCount] || null;
        this.highlightEl.insertBefore(frag, refNode);
        oldEntries.splice(prefix + oldMidCount, 0, ...insertedEntries);
      } else if (delta < 0) {
        const removeCount = -delta;
        const removeStart = prefix + newMidCount;
        for (let k = 0; k < removeCount; k++) {
          const node = this.highlightEl.children[removeStart];
          if (node) {
            if (node === this._activeLineEl) this._activeLineEl = null;
            this.highlightEl.removeChild(node);
          }
        }
        oldEntries.splice(removeStart, removeCount);
      }

      // If line count shifted, update `data-ln` labels on shifted trailing lines
      if (delta !== 0) {
        const children = this.highlightEl.children;
        for (let i = prefix; i < newCount; i++) {
          const ln = String(i + 1);
          if (children[i].getAttribute("data-ln") !== ln) {
            children[i].setAttribute("data-ln", ln);
          }
        }
      }

      // Re-tokenize starting at `prefix` and stop as soon as past `newSuffixEnd` AND lexer state matches
      const overlayIdx = this._buildOverlayIndex();
      let state = prefix === 0 ? initialLexerState() : oldEntries[prefix - 1].endState;
      let stateKey = prefix === 0 ? lexerStateKey(state) : oldEntries[prefix - 1].endStateKey;
      const children = this.highlightEl.children;

      for (let i = prefix; i < newCount; i++) {
        const lineText = newLines[i];
        const lineNum = i + 1;
        const lineStart = starts[i];
        const lineEnd = lineStart + lineText.length;
        const prevEntry = oldEntries[i];
        const ov = this._overlayForLine(lineNum, lineStart, lineEnd, overlayIdx);

        // Early exit: beyond modified range, incoming state matches, and overlay unchanged
        if (
          i > newSuffixEnd &&
          prevEntry &&
          prevEntry.text === lineText &&
          prevEntry.startStateKey === stateKey &&
          prevEntry.overlayKey === ov.key
        ) {
          break;
        }

        const tokRes = this._tokenizeOneLine(lineText, state);
        oldEntries[i] = {
          text: lineText,
          startStateKey: stateKey,
          endState: tokRes.endState,
          endStateKey: tokRes.endStateKey,
          tokens: tokRes.tokens,
          overlayKey: ov.key
        };

        const el = children[i];
        if (el.getAttribute("data-ln") !== String(lineNum)) {
          el.setAttribute("data-ln", String(lineNum));
        }
        this._applyLineClass(el, lineNum, ov.sev);
        el.innerHTML = renderLineHtml(lineText, lineStart, tokRes.tokens, ov.lineDiags, ov.lineSearch);

        state = tokRes.endState;
        stateKey = tokRes.endStateKey;
      }

      this._activeLineEl = children[this.activeLine - 1] || null;
    }

    /**
     * Re-render ONLY lines whose diagnostics or search highlights changed (zero re-tokenization!).
     */
    _patchOverlaysOnly() {
      const entries = this._lines;
      const children = this.highlightEl.children;
      if (entries.length !== children.length) {
        this.renderFull();
        return;
      }
      const overlayIdx = this._buildOverlayIndex();
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const lineNum = i + 1;
        const lineStart = this._lineStarts[i];
        const lineEnd = lineStart + entry.text.length;
        const ov = this._overlayForLine(lineNum, lineStart, lineEnd, overlayIdx);
        if (entry.overlayKey === ov.key) continue;

        entry.overlayKey = ov.key;
        const el = children[i];
        this._applyLineClass(el, lineNum, ov.sev);
        el.innerHTML = renderLineHtml(entry.text, lineStart, entry.tokens, ov.lineDiags, ov.lineSearch);
      }
    }
  }

  window.TypliteEditor = TypliteEditor;
})();
