/**
 * Typlite Rich Markdown Editor (zero-dependency WYSIWYG Markdown editor)
 *
 * Only shown when editing `.md` / `.markdown` files and toggled to "Rich" mode.
 * - Converts Markdown -> clean semantic HTML (headings, bold/italic/strike, inline code,
 *   fenced code blocks, bullet/ordered/task lists, blockquotes, tables, links, images,
 *   horizontal rules, and preserved raw HTML blocks like centered README headers).
 * - Editable directly via contenteditable with a compact formatting toolbar and live
 *   Markdown shortcuts (# , ## , - , 1. , > , [] , ``` , ---).
 * - Converts DOM -> canonical Markdown on user edits without overwriting DOM mid-typing,
 *   preserving native browser undo/redo and cursor stability.
 */

(function (global) {
  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function resolveRelativePath(baseDir, relPath) {
    if (!relPath) return "";
    const trimmed = relPath.trim();
    if (/^(https?:|data:|mailto:|#|\/)/i.test(trimmed)) return trimmed;
    const clean = trimmed.replace(/\\/g, "/");
    const baseParts = baseDir ? baseDir.replace(/\\/g, "/").split("/").filter(Boolean) : [];
    const relParts = clean.split("/");
    const out = [...baseParts];
    for (const part of relParts) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (out.length) out.pop();
      } else {
        out.push(part);
      }
    }
    return `/api/asset/${encodeURI(out.join("/"))}`;
  }

  function rewriteHtmlAssetUrls(html, baseDir) {
    return html.replace(/(<img\b[^>]*?\bsrc=)(["'])([^"']+)\2/gi, (m, prefix, q, url) => {
      if (/^(https?:|data:|\/)/i.test(url.trim())) return m;
      return `${prefix}${q}${resolveRelativePath(baseDir, url)}${q}`;
    });
  }

  // ==================== Markdown -> HTML ====================
  function parseInline(text, baseDir) {
    if (!text) return "";

    // 1. Protect inline code spans first so formatting chars inside them stay literal
    const codeTokens = [];
    let s = String(text).replace(/(`+)([\s\S]*?)\1/g, (_, ticks, body) => {
      const idx = codeTokens.length;
      const trimmed = body.length >= 2 && body.startsWith(" ") && body.endsWith(" ") && /[^ ]/.test(body)
        ? body.slice(1, -1)
        : body;
      codeTokens.push(`<code>${escapeHtml(trimmed)}</code>`);
      return `\u0000CODE${idx}\u0000`;
    });

    // 2. Protect escaped punctuation
    const escTokens = [];
    s = s.replace(/\\([\\`*_{}\[\]()#+\-.!|>~])/g, (_, ch) => {
      const idx = escTokens.length;
      escTokens.push(escapeHtml(ch));
      return `\u0000ESC${idx}\u0000`;
    });

    // 3. Protect images ![alt](url "title")
    const mediaTokens = [];
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_, alt, rawUrl, title) => {
      const idx = mediaTokens.length;
      const resolved = resolveRelativePath(baseDir, rawUrl);
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      mediaTokens.push(
        `<img src="${escapeHtml(resolved)}" data-md-src="${escapeHtml(rawUrl)}" alt="${escapeHtml(alt)}"${titleAttr} />`
      );
      return `\u0000MEDIA${idx}\u0000`;
    });

    // 4. Protect links [label](url "title")
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_, label, rawUrl, title) => {
      const idx = mediaTokens.length;
      const inner = parseInlineFormattingOnly(escapeHtml(label));
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      mediaTokens.push(
        `<a href="${escapeHtml(rawUrl)}" data-md-href="${escapeHtml(rawUrl)}"${titleAttr}>${inner}</a>`
      );
      return `\u0000MEDIA${idx}\u0000`;
    });

    // 5. Autolinks <https://...>
    s = s.replace(/<(https?:\/\/[^\s>]+)>/g, (_, url) => {
      const idx = mediaTokens.length;
      mediaTokens.push(`<a href="${escapeHtml(url)}" data-md-href="${escapeHtml(url)}">${escapeHtml(url)}</a>`);
      return `\u0000MEDIA${idx}\u0000`;
    });

    // Escape remaining raw HTML characters in prose
    s = escapeHtml(s);

    // 6. Emphasis / strong / strikethrough
    s = parseInlineFormattingOnly(s);

    // 7. Restore protected tokens (loop MEDIA once for image-inside-link badges)
    for (let pass = 0; pass < 3 && /\u0000MEDIA\d+\u0000/.test(s); pass++) {
      s = s.replace(/\u0000MEDIA(\d+)\u0000/g, (_, i) => mediaTokens[Number(i)]);
    }
    s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeTokens[Number(i)]);
    s = s.replace(/\u0000ESC(\d+)\u0000/g, (_, i) => escTokens[Number(i)]);
    return s;
  }

  function parseInlineFormattingOnly(s) {
    // Bold + Italic
    s = s.replace(/\*\*\*(.+?)\*\*\*/g, "<strong><em>$1</em></strong>");
    // Bold
    s = s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[\s(])__(.+?)__(?=[\s).,;:!?]|$)/g, "$1<strong>$2</strong>");
    // Strikethrough
    s = s.replace(/~~(.+?)~~/g, "<del>$1</del>");
    // Italic (*text* or word-bounded _text_ so snake_case is preserved)
    s = s.replace(/\*([^*\n]+?)\*/g, "<em>$1</em>");
    s = s.replace(/(^|[\s(])_([^_\n]+?)_(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>");
    return s;
  }

  function splitTableRow(line) {
    let trimmed = line.trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
    const cells = [];
    let cur = "";
    for (let i = 0; i < trimmed.length; i++) {
      if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
        cur += "|";
        i++;
      } else if (trimmed[i] === "|") {
        cells.push(cur.trim());
        cur = "";
      } else {
        cur += trimmed[i];
      }
    }
    cells.push(cur.trim());
    return cells;
  }

  function parseTableSeparator(line) {
    if (!line || !line.includes("|")) return null;
    const cells = splitTableRow(line);
    if (!cells.length) return null;
    const aligns = [];
    for (const c of cells) {
      if (!/^:?-{2,}:?$/.test(c)) return null;
      const left = c.startsWith(":");
      const right = c.endsWith(":");
      aligns.push(left && right ? "center" : right ? "right" : "left");
    }
    return aligns;
  }

  function isHtmlBlockStart(line) {
    const t = line.trim();
    if (/^<!--/.test(t)) return true;
    return /^<(p|div|h[1-6]|table|details|summary|figure|center|section|article|header|footer|nav|aside|ul|ol|dl|pre|blockquote|hr|img)\b[^>]*>/i.test(t);
  }

  function isBlockBoundary(lines, i) {
    const line = lines[i];
    if (!line || !line.trim()) return true;
    if (/^\s*(`{3,}|~{3,})/.test(line)) return true;
    if (/^\s{0,3}#{1,6}(\s|$)/.test(line)) return true;
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true;
    if (/^\s{0,3}>\s?/.test(line)) return true;
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) return true;
    if (isHtmlBlockStart(line)) return true;
    if (line.includes("|") && i + 1 < lines.length && parseTableSeparator(lines[i + 1])) return true;
    return false;
  }

  function parseListBlock(lines, startIdx, baseDir) {
    const firstMatch = lines[startIdx].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (!firstMatch) return { html: "", nextIdx: startIdx };

    const baseIndent = firstMatch[1].replace(/\t/g, "  ").length;
    const isOrdered = /^\d/.test(firstMatch[2]);
    const tag = isOrdered ? "ol" : "ul";
    const items = [];
    let i = startIdx;

    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        // Peek ahead: if next non-empty line continues same list at same/deeper indent, keep going
        let j = i + 1;
        while (j < lines.length && !lines[j].trim()) j++;
        if (j < lines.length) {
          const nextM = lines[j].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
          const nextIndent = nextM ? nextM[1].replace(/\t/g, "  ").length : -1;
          const nextOrd = nextM ? /^\d/.test(nextM[2]) : false;
          if (nextM && (nextIndent > baseIndent || (nextIndent === baseIndent && nextOrd === isOrdered))) {
            i = j;
            continue;
          }
        }
        break;
      }

      const m = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
      if (!m) break;
      const indent = m[1].replace(/\t/g, "  ").length;
      const itemOrd = /^\d/.test(m[2]);

      if (indent < baseIndent) break;
      if (indent === baseIndent && itemOrd !== isOrdered) break;

      if (indent > baseIndent) {
        // Nested sublist attached to previous item
        const sub = parseListBlock(lines, i, baseDir);
        if (items.length) {
          items[items.length - 1].subHtml += sub.html;
        }
        i = sub.nextIdx;
        continue;
      }

      let content = m[3];
      i++;

      // Gather indented continuation lines belonging to this list item (non-list lines)
      while (i < lines.length && lines[i].trim()) {
        const contM = lines[i].match(/^(\s*)(.*)$/);
        const contIndent = contM[1].replace(/\t/g, "  ").length;
        if (/^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) break;
        if (contIndent >= baseIndent + 2) {
          content += " " + contM[2].trim();
          i++;
        } else {
          break;
        }
      }

      const taskM = !isOrdered ? content.match(/^\[([ xX])\]\s+(.*)$/) : null;
      items.push({
        isTask: Boolean(taskM),
        checked: taskM ? taskM[1].toLowerCase() === "x" : false,
        text: taskM ? taskM[2] : content,
        subHtml: ""
      });
    }

    const inner = items
      .map((it) => {
        if (it.isTask) {
          const chk = it.checked ? " checked" : "";
          return `<li class="md-task-item"><input type="checkbox" class="md-task-cb" contenteditable="false"${chk} /><span class="md-task-text">${parseInline(it.text, baseDir)}</span>${it.subHtml}</li>`;
        }
        return `<li>${parseInline(it.text, baseDir)}${it.subHtml}</li>`;
      })
      .join("");

    return { html: `<${tag}>${inner}</${tag}>`, nextIdx: i };
  }

  function markdownToHtml(md, baseDir = "") {
    const normalized = String(md ?? "").replace(/\r\n?/g, "\n");
    if (!normalized.trim()) {
      return "<p><br></p>";
    }
    const lines = normalized.split("\n");
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Blank lines
      if (!line.trim()) {
        i++;
        continue;
      }

      // 1. Fenced code block
      const fenceM = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`]*)\s*$/);
      if (fenceM) {
        const fenceChar = fenceM[1][0];
        const fenceLen = fenceM[1].length;
        const lang = fenceM[2] || "";
        const codeLines = [];
        i++;
        const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
        while (i < lines.length && !closeRe.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++; // consume closing fence
        const codeText = codeLines.join("\n");
        const langBadge = lang ? ` data-lang="${escapeHtml(lang)}"` : ` data-lang=""`;
        out.push(`<pre class="md-code-block"${langBadge}><code>${escapeHtml(codeText)}</code></pre>`);
        continue;
      }

      // 2. Raw HTML block (preserve verbatim for lossless round-trip on README headers, etc.)
      if (isHtmlBlockStart(line)) {
        const htmlLines = [line];
        i++;
        while (i < lines.length && lines[i].trim() !== "") {
          htmlLines.push(lines[i]);
          i++;
        }
        const rawHtml = htmlLines.join("\n");
        const previewHtml = rewriteHtmlAssetUrls(rawHtml, baseDir);
        out.push(
          `<div class="md-raw-html" contenteditable="false" data-raw-html="${escapeHtml(rawHtml)}" title="HTML block (switch to Raw mode to edit HTML directly)">${previewHtml}</div>`
        );
        continue;
      }

      // 3. ATX Heading
      const headingM = line.match(/^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/);
      if (headingM) {
        const lvl = headingM[1].length;
        const text = headingM[2] || "";
        out.push(`<h${lvl}>${parseInline(text, baseDir) || "<br>"}</h${lvl}>`);
        i++;
        continue;
      }

      // 4. Horizontal rule
      if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        out.push("<hr />");
        i++;
        continue;
      }

      // 5. Blockquote
      if (/^\s{0,3}>\s?/.test(line)) {
        const qLines = [];
        while (i < lines.length && (/^\s{0,3}>\s?/.test(lines[i]) || (lines[i].trim() && !isBlockBoundary(lines, i)))) {
          qLines.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
          i++;
        }
        out.push(`<blockquote>${markdownToHtml(qLines.join("\n"), baseDir)}</blockquote>`);
        continue;
      }

      // 6. GFM Table
      if (line.includes("|") && i + 1 < lines.length) {
        const aligns = parseTableSeparator(lines[i + 1]);
        if (aligns) {
          const headers = splitTableRow(line);
          i += 2;
          const rows = [];
          while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
            rows.push(splitTableRow(lines[i]));
            i++;
          }
          const colCount = Math.max(headers.length, aligns.length);
          const thead = `<thead><tr>${Array.from({ length: colCount }, (_, c) => {
            const al = aligns[c] || "left";
            return `<th data-align="${al}" style="text-align:${al}">${parseInline(headers[c] || "", baseDir)}</th>`;
          }).join("")}</tr></thead>`;
          const tbody = `<tbody>${rows
            .map(
              (r) =>
                `<tr>${Array.from({ length: colCount }, (_, c) => {
                  const al = aligns[c] || "left";
                  return `<td data-align="${al}" style="text-align:${al}">${parseInline(r[c] || "", baseDir)}</td>`;
                }).join("")}</tr>`
            )
            .join("")}</tbody>`;
          out.push(`<table class="md-table">${thead}${tbody}</table>`);
          continue;
        }
      }

      // 7. Lists
      if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
        const res = parseListBlock(lines, i, baseDir);
        out.push(res.html);
        i = res.nextIdx;
        continue;
      }

      // 8. Paragraph
      const pLines = [];
      while (i < lines.length && !isBlockBoundary(lines, i)) {
        pLines.push(lines[i]);
        i++;
      }
      if (!pLines.length) {
        pLines.push(lines[i]);
        i++;
      }
      let pHtml = "";
      for (let k = 0; k < pLines.length; k++) {
        const raw = pLines[k];
        const hardBreak = / {2}$/.test(raw);
        pHtml += parseInline(raw.replace(/ {2}$/, ""), baseDir);
        if (k < pLines.length - 1) {
          pHtml += hardBreak ? "<br />" : " ";
        }
      }
      out.push(`<p>${pHtml}</p>`);
    }

    return out.join("\n") || "<p><br></p>";
  }

  // ==================== HTML -> Markdown ====================
  function cleanText(s) {
    return String(s ?? "").replace(/\u00a0/g, " ");
  }

  function serializeInline(node) {
    if (!node) return "";
    if (node.nodeType === 3) {
      return cleanText(node.nodeValue);
    }
    if (node.nodeType !== 1) return "";

    const tag = node.tagName.toLowerCase();
    if (tag === "br") return "  \n";
    if (tag === "input") return "";
    if (tag === "img") {
      const alt = node.getAttribute("alt") || "";
      const src = node.getAttribute("data-md-src") || node.getAttribute("src") || "";
      const title = node.getAttribute("title");
      return title ? `![${alt}](${src} "${title}")` : `![${alt}](${src})`;
    }
    if (tag === "code") {
      const txt = cleanText(node.textContent || "");
      if (!txt) return "";
      const maxRun = (txt.match(/`+/g) || []).reduce((m, r) => Math.max(m, r.length), 0);
      const fence = "`".repeat(maxRun + 1);
      const pad = txt.startsWith("`") || txt.endsWith("`") ? " " : "";
      return `${fence}${pad}${txt}${pad}${fence}`;
    }

    let inner = "";
    for (const child of node.childNodes) {
      inner += serializeInline(child);
    }

    if (tag === "strong" || tag === "b") {
      const trimmed = inner.trim();
      if (!trimmed) return inner;
      const lead = inner.match(/^\s*/)[0];
      const trail = inner.match(/\s*$/)[0];
      return `${lead}**${trimmed}**${trail}`;
    }
    if (tag === "em" || tag === "i") {
      const trimmed = inner.trim();
      if (!trimmed) return inner;
      const lead = inner.match(/^\s*/)[0];
      const trail = inner.match(/\s*$/)[0];
      return `${lead}*${trimmed}*${trail}`;
    }
    if (tag === "del" || tag === "s" || tag === "strike") {
      const trimmed = inner.trim();
      if (!trimmed) return inner;
      const lead = inner.match(/^\s*/)[0];
      const trail = inner.match(/\s*$/)[0];
      return `${lead}~~${trimmed}~~${trail}`;
    }
    if (tag === "a") {
      const href = node.getAttribute("data-md-href") || node.getAttribute("href") || "";
      const title = node.getAttribute("title");
      const label = inner || href;
      if (!href) return label;
      return title ? `[${label}](${href} "${title}")` : `[${label}](${href})`;
    }
    return inner;
  }

  function trimInlineBlock(str) {
    // Strip browser trailing placeholder <br> at end of paragraph/heading
    return str.replace(/(?: {2}\n)+$/, "").replace(/^\n+|\n+$/g, "");
  }

  function serializeList(listEl, depth = 0) {
    const isOrdered = listEl.tagName.toLowerCase() === "ol";
    const indent = "  ".repeat(depth);
    const lines = [];
    let num = 1;

    for (const child of listEl.childNodes) {
      if (child.nodeType !== 1) continue;
      const tag = child.tagName.toLowerCase();
      if (tag === "ul" || tag === "ol") {
        lines.push(serializeList(child, depth + 1));
        continue;
      }
      if (tag !== "li") continue;

      const cb = Array.from(child.childNodes).find(
        (n) => n.nodeType === 1 && n.tagName.toLowerCase() === "input" && n.getAttribute("type") === "checkbox"
      ) || null;
      let textPart = "";
      const nestedBlocks = [];

      for (const grand of child.childNodes) {
        if (grand.nodeType === 1) {
          const gtag = grand.tagName.toLowerCase();
          if (gtag === "ul" || gtag === "ol") {
            nestedBlocks.push(serializeList(grand, depth + 1));
            continue;
          }
          if (gtag === "input" && grand.getAttribute("type") === "checkbox") {
            continue;
          }
        }
        textPart += serializeInline(grand);
      }

      const cleaned = trimInlineBlock(textPart).replace(/\s+/g, " ").trim();
      const bullet = isOrdered
        ? `${num++}. `
        : cb
        ? `- [${cb.checked ? "x" : " "}] `
        : "- ";
      lines.push(`${indent}${bullet}${cleaned}`);
      for (const nb of nestedBlocks) {
        if (nb) lines.push(nb);
      }
    }

    return lines.join("\n");
  }

  function serializeTable(tableEl) {
    const rows = Array.from(tableEl.querySelectorAll("tr"));
    if (!rows.length) return "";
    const grid = rows.map((tr) =>
      Array.from(tr.children).map((cell) => ({
        text: trimInlineBlock(serializeInline(cell)).replace(/\|/g, "\\|").replace(/\n/g, " ").trim(),
        align: cell.getAttribute("data-align") || "left"
      }))
    );
    const colCount = Math.max(...grid.map((r) => r.length));
    const padRow = (r) =>
      `| ${Array.from({ length: colCount }, (_, c) => (r[c] ? r[c].text : "")).join(" | ")} |`;
    const sepRow = `| ${Array.from({ length: colCount }, (_, c) => {
      const al = (grid[0][c] && grid[0][c].align) || "left";
      return al === "center" ? ":---:" : al === "right" ? "---:" : "---";
    }).join(" | ")} |`;

    const out = [padRow(grid[0]), sepRow];
    for (let r = 1; r < grid.length; r++) {
      out.push(padRow(grid[r]));
    }
    return out.join("\n");
  }

  function serializeBlocks(container) {
    const blocks = [];
    let inlineAcc = "";

    const flushInline = () => {
      const t = trimInlineBlock(inlineAcc).trim();
      if (t) blocks.push(t);
      inlineAcc = "";
    };

    for (const node of container.childNodes) {
      if (node.nodeType === 3) {
        const txt = cleanText(node.nodeValue);
        if (txt.trim() || inlineAcc) inlineAcc += txt;
        continue;
      }
      if (node.nodeType !== 1) continue;

      const tag = node.tagName.toLowerCase();

      // Preserved raw HTML block
      if (node.classList && node.classList.contains("md-raw-html")) {
        flushInline();
        const raw = node.getAttribute("data-raw-html");
        if (raw) blocks.push(raw);
        continue;
      }

      if (/^h[1-6]$/.test(tag)) {
        flushInline();
        const lvl = Number(tag[1]);
        const txt = trimInlineBlock(serializeInline(node)).trim();
        if (txt) blocks.push(`${"#".repeat(lvl)} ${txt}`);
        continue;
      }

      if (tag === "hr") {
        flushInline();
        blocks.push("---");
        continue;
      }

      if (tag === "pre") {
        flushInline();
        const lang = (node.getAttribute("data-lang") || "").trim();
        const codeEl = node.querySelector ? node.querySelector("code") : null;
        const rawCode = cleanText((codeEl || node).textContent || "").replace(/\r\n?/g, "\n").replace(/\n$/, "");
        const maxTicks = (rawCode.match(/`{3,}/g) || []).reduce((m, r) => Math.max(m, r.length), 0);
        const fence = "`".repeat(Math.max(3, maxTicks + 1));
        blocks.push(`${fence}${lang}\n${rawCode}\n${fence}`);
        continue;
      }

      if (tag === "blockquote") {
        flushInline();
        const inner = serializeBlocks(node);
        if (inner) {
          const quoted = inner
            .split("\n")
            .map((l) => (l.length ? `> ${l}` : ">"))
            .join("\n");
          blocks.push(quoted);
        }
        continue;
      }

      if (tag === "ul" || tag === "ol") {
        flushInline();
        const listMd = serializeList(node, 0);
        if (listMd) blocks.push(listMd);
        continue;
      }

      if (tag === "table") {
        flushInline();
        const tbl = serializeTable(node);
        if (tbl) blocks.push(tbl);
        continue;
      }

      if (tag === "p" || tag === "div") {
        flushInline();
        // Check if this div wraps nested block elements (e.g., pasted structure)
        const hasChildBlocks = Array.from(node.childNodes).some(
          (c) =>
            c.nodeType === 1 &&
            /^(p|div|h[1-6]|ul|ol|pre|blockquote|table|hr)$/i.test(c.tagName)
        );
        if (hasChildBlocks) {
          const nested = serializeBlocks(node);
          if (nested) blocks.push(nested);
        } else {
          const txt = trimInlineBlock(serializeInline(node)).trim();
          if (txt) blocks.push(txt);
        }
        continue;
      }

      // Inline node directly at root level
      inlineAcc += serializeInline(node);
    }

    flushInline();
    return blocks.join("\n\n");
  }

  function htmlToMarkdown(rootEl) {
    const md = serializeBlocks(rootEl);
    return md ? `${md}\n` : "";
  }

  // ==================== Interactive Rich Markdown Editor Widget ====================
  class TypliteMarkdownEditor {
    constructor(mountEl, opts = {}) {
      this.mountEl = mountEl;
      this.onChange = opts.onChange || (() => {});
      this.onPasteImage = opts.onPasteImage || null;
      this.baseDir = "";
      this._suppressEmit = false;
      this._lastMarkdown = "";

      this._buildDom();
      this._bindEvents();
    }

    _buildDom() {
      this.mountEl.innerHTML = `
        <div class="md-toolbar" role="toolbar" aria-label="Markdown formatting">
          <div class="md-tb-group">
            <button type="button" class="md-tb-btn" data-cmd="block" data-val="p" title="Paragraph">P</button>
            <button type="button" class="md-tb-btn" data-cmd="block" data-val="h1" title="Heading 1">H1</button>
            <button type="button" class="md-tb-btn" data-cmd="block" data-val="h2" title="Heading 2">H2</button>
            <button type="button" class="md-tb-btn" data-cmd="block" data-val="h3" title="Heading 3">H3</button>
          </div>
          <span class="md-tb-sep"></span>
          <div class="md-tb-group">
            <button type="button" class="md-tb-btn" data-cmd="bold" title="Bold (Ctrl+B)"><strong>B</strong></button>
            <button type="button" class="md-tb-btn" data-cmd="italic" title="Italic (Ctrl+I)"><em>I</em></button>
            <button type="button" class="md-tb-btn" data-cmd="strike" title="Strikethrough"><s>S</s></button>
            <button type="button" class="md-tb-btn" data-cmd="code" title="Inline code (Ctrl+\`)">&lt;/&gt;</button>
          </div>
          <span class="md-tb-sep"></span>
          <div class="md-tb-group">
            <button type="button" class="md-tb-btn" data-cmd="ul" title="Bullet list">• List</button>
            <button type="button" class="md-tb-btn" data-cmd="ol" title="Numbered list">1. List</button>
            <button type="button" class="md-tb-btn" data-cmd="task" title="Checklist item">☑</button>
            <button type="button" class="md-tb-btn" data-cmd="quote" title="Blockquote">❝</button>
            <button type="button" class="md-tb-btn" data-cmd="codeblock" title="Code block">{ }</button>
            <button type="button" class="md-tb-btn" data-cmd="hr" title="Horizontal rule">—</button>
            <button type="button" class="md-tb-btn" data-cmd="link" title="Insert link (Ctrl+K)">Link</button>
          </div>
        </div>
        <div class="md-rich-scroll">
          <div class="md-rich-body" contenteditable="true" spellcheck="true" data-placeholder="Start writing…"></div>
        </div>
      `;

      this.toolbarEl = this.mountEl.querySelector(".md-toolbar");
      this.scrollEl = this.mountEl.querySelector(".md-rich-scroll");
      this.bodyEl = this.mountEl.querySelector(".md-rich-body");
    }

    _bindEvents() {
      // Prevent toolbar buttons from stealing selection before command executes
      this.toolbarEl.addEventListener("mousedown", (e) => {
        if (e.target.closest(".md-tb-btn")) {
          e.preventDefault();
        }
      });

      this.toolbarEl.addEventListener("click", (e) => {
        const btn = e.target.closest(".md-tb-btn");
        if (!btn) return;
        this.bodyEl.focus();
        this._runCommand(btn.dataset.cmd, btn.dataset.val);
      });

      // Checkbox clicks inside task lists
      this.bodyEl.addEventListener("change", (e) => {
        if (e.target && e.target.classList && e.target.classList.contains("md-task-cb")) {
          this._emitChange();
        }
      });

      this.bodyEl.addEventListener("input", () => {
        if (this._suppressEmit) return;
        if (!this.bodyEl.innerHTML.trim()) {
          this.bodyEl.innerHTML = "<p><br></p>";
        }
        this._emitChange();
        this._updateToolbarState();
      });

      this.bodyEl.addEventListener("keydown", (e) => this._handleKeydown(e));

      // Paste handling: clipboard images -> Typlite images/ pipeline; plain text in code blocks
      this.bodyEl.addEventListener("paste", (e) => {
        const items = e.clipboardData?.items || [];
        for (const item of items) {
          if (item.type && item.type.startsWith("image/") && this.onPasteImage) {
            e.preventDefault();
            const blob = item.getAsFile();
            if (blob) this.onPasteImage(blob, item.type);
            return;
          }
        }
        const pre = this._closestTag("pre");
        if (pre) {
          e.preventDefault();
          const text = e.clipboardData?.getData("text/plain") || "";
          document.execCommand("insertText", false, text);
        }
      });

      // Clicking a link with Ctrl opens it; normal click lets you edit text freely
      this.bodyEl.addEventListener("click", (e) => {
        const link = e.target.closest("a");
        if (link && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          const href = link.getAttribute("data-md-href") || link.getAttribute("href");
          if (href && /^https?:\/\//i.test(href)) {
            window.open(href, "_blank", "noopener");
          }
        }
      });

      document.addEventListener("selectionchange", () => {
        if (document.activeElement === this.bodyEl) {
          this._updateToolbarState();
        }
      });
    }

    setValue(markdown, filePath = "", preserveScroll = false) {
      const prevScroll = preserveScroll ? this.scrollEl.scrollTop : 0;
      const parts = String(filePath || "").replace(/\\/g, "/").split("/");
      parts.pop();
      this.baseDir = parts.join("/");
      this._lastMarkdown = String(markdown ?? "");

      this._suppressEmit = true;
      this.bodyEl.innerHTML = markdownToHtml(this._lastMarkdown, this.baseDir);
      this._suppressEmit = false;
      this.scrollEl.scrollTop = prevScroll;
      this._updateToolbarState();
    }

    getValue() {
      return htmlToMarkdown(this.bodyEl);
    }

    focus() {
      this.bodyEl.focus();
    }

    insertImage(relPath, altText = "") {
      this.bodyEl.focus();
      const resolved = resolveRelativePath(this.baseDir, relPath);
      const html = `<img src="${escapeHtml(resolved)}" data-md-src="${escapeHtml(relPath)}" alt="${escapeHtml(altText)}" />`;
      document.execCommand("insertHTML", false, html);
      this._emitChange();
    }

    insertText(text) {
      this.bodyEl.focus();
      document.execCommand("insertText", false, text);
      this._emitChange();
    }

    _emitChange() {
      const md = htmlToMarkdown(this.bodyEl);
      if (md !== this._lastMarkdown) {
        this._lastMarkdown = md;
        this.onChange(md);
      }
    }

    _closestTag(tagName) {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return null;
      let node = sel.anchorNode;
      const target = tagName.toUpperCase();
      while (node && node !== this.bodyEl) {
        if (node.nodeType === 1 && node.tagName === target) return node;
        node = node.parentNode;
      }
      return null;
    }

    _currentBlock() {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return null;
      let node = sel.anchorNode;
      while (node && node !== this.bodyEl) {
        if (node.nodeType === 1 && /^(P|DIV|H[1-6]|LI|BLOCKQUOTE|PRE|TD|TH)$/.test(node.tagName)) {
          return node;
        }
        node = node.parentNode;
      }
      return null;
    }

    _placeCaretStart(el) {
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }

    _placeCaretEnd(el) {
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }

    _handleKeydown(e) {
      const mod = e.ctrlKey || e.metaKey;

      // Formatting shortcuts inside Rich Markdown mode (intercept Ctrl+B so it bolds instead of building PDF)
      if (mod && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === "b") {
          e.preventDefault();
          e.stopPropagation();
          this._runCommand("bold");
          return;
        }
        if (k === "i") {
          e.preventDefault();
          e.stopPropagation();
          this._runCommand("italic");
          return;
        }
        if (k === "k") {
          e.preventDefault();
          e.stopPropagation();
          this._runCommand("link");
          return;
        }
        if (e.key === "`") {
          e.preventDefault();
          e.stopPropagation();
          this._runCommand("code");
          return;
        }
      }

      // Inside fenced code block: Tab inserts 2 spaces; Enter inserts literal newline (or exits on Shift+Enter)
      const pre = this._closestTag("pre");
      if (pre) {
        if (e.key === "Tab") {
          e.preventDefault();
          document.execCommand("insertText", false, "  ");
          return;
        }
        if (e.key === "Enter" && e.shiftKey) {
          e.preventDefault();
          const p = document.createElement("p");
          p.innerHTML = "<br>";
          pre.insertAdjacentElement("afterend", p);
          this._placeCaretStart(p);
          this._emitChange();
          return;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          document.execCommand("insertText", false, "\n");
          return;
        }
        return;
      }

      // Space-triggered live Markdown block shortcuts (# , ## , - , 1. , > , [] )
      if (e.key === " " && !mod && !e.altKey) {
        if (this._trySpaceShortcut()) {
          e.preventDefault();
          return;
        }
      }

      // Enter-triggered shortcuts (```lang, ---) and clean heading exit
      if (e.key === "Enter" && !e.shiftKey && !mod) {
        if (this._tryEnterShortcut()) {
          e.preventDefault();
          return;
        }
      }
    }

    _trySpaceShortcut() {
      const sel = window.getSelection();
      if (!sel || !sel.isCollapsed || !sel.rangeCount) return false;
      const block = this._currentBlock();
      if (!block || !/^(P|DIV|LI)$/.test(block.tagName)) return false;

      const range = sel.getRangeAt(0);
      const preRange = range.cloneRange();
      preRange.selectNodeContents(block);
      preRange.setEnd(range.startContainer, range.startOffset);
      const prefix = preRange.toString();

      // Heading shortcut: # .. ######
      const hMatch = block.tagName !== "LI" && prefix.match(/^(#{1,6})$/);
      if (hMatch) {
        preRange.deleteContents();
        const h = document.createElement(`h${hMatch[1].length}`);
        while (block.firstChild) h.appendChild(block.firstChild);
        if (!h.innerHTML.trim()) h.innerHTML = "<br>";
        block.replaceWith(h);
        this._placeCaretStart(h);
        this._emitChange();
        this._updateToolbarState();
        return true;
      }

      // Blockquote shortcut: >
      if (block.tagName !== "LI" && prefix === ">") {
        preRange.deleteContents();
        const bq = document.createElement("blockquote");
        const p = document.createElement("p");
        while (block.firstChild) p.appendChild(block.firstChild);
        if (!p.innerHTML.trim()) p.innerHTML = "<br>";
        bq.appendChild(p);
        block.replaceWith(bq);
        this._placeCaretStart(p);
        this._emitChange();
        return true;
      }

      // Task checkbox shortcut: [] or [ ] or [x]
      const taskM = prefix.match(/^\[([ xX]?)\]$/);
      if (taskM) {
        preRange.deleteContents();
        const checked = taskM[1].toLowerCase() === "x";
        if (block.tagName === "LI") {
          block.classList.add("md-task-item");
          const rest = block.innerHTML.trim() || "<br>";
          block.innerHTML = `<input type="checkbox" class="md-task-cb" contenteditable="false"${checked ? " checked" : ""} /><span class="md-task-text">${rest}</span>`;
          this._placeCaretStart(block.querySelector(".md-task-text"));
        } else {
          const ul = document.createElement("ul");
          const li = document.createElement("li");
          li.className = "md-task-item";
          const rest = block.innerHTML.trim() || "<br>";
          li.innerHTML = `<input type="checkbox" class="md-task-cb" contenteditable="false"${checked ? " checked" : ""} /><span class="md-task-text">${rest}</span>`;
          ul.appendChild(li);
          block.replaceWith(ul);
          this._placeCaretStart(li.querySelector(".md-task-text"));
        }
        this._emitChange();
        return true;
      }

      // Bullet list shortcut: - or *
      if (block.tagName !== "LI" && (prefix === "-" || prefix === "*")) {
        preRange.deleteContents();
        const ul = document.createElement("ul");
        const li = document.createElement("li");
        while (block.firstChild) li.appendChild(block.firstChild);
        if (!li.innerHTML.trim()) li.innerHTML = "<br>";
        ul.appendChild(li);
        block.replaceWith(ul);
        this._placeCaretStart(li);
        this._emitChange();
        return true;
      }

      // Numbered list shortcut: 1.
      if (block.tagName !== "LI" && prefix === "1.") {
        preRange.deleteContents();
        const ol = document.createElement("ol");
        const li = document.createElement("li");
        while (block.firstChild) li.appendChild(block.firstChild);
        if (!li.innerHTML.trim()) li.innerHTML = "<br>";
        ol.appendChild(li);
        block.replaceWith(ol);
        this._placeCaretStart(li);
        this._emitChange();
        return true;
      }

      return false;
    }

    _tryEnterShortcut() {
      const sel = window.getSelection();
      if (!sel || !sel.isCollapsed || !sel.rangeCount) return false;
      const block = this._currentBlock();
      if (!block) return false;

      // Code block shortcut: ```lang + Enter
      if (/^(P|DIV)$/.test(block.tagName)) {
        const text = block.textContent.trim();
        const fenceM = text.match(/^```([a-zA-Z0-9_-]*)$/);
        if (fenceM) {
          const pre = document.createElement("pre");
          pre.className = "md-code-block";
          pre.setAttribute("data-lang", fenceM[1] || "");
          const code = document.createElement("code");
          code.innerHTML = "<br>";
          pre.appendChild(code);
          block.replaceWith(pre);
          this._placeCaretStart(code);
          this._emitChange();
          return true;
        }
        if (/^---+$/.test(text)) {
          const hr = document.createElement("hr");
          const p = document.createElement("p");
          p.innerHTML = "<br>";
          block.replaceWith(hr);
          hr.insertAdjacentElement("afterend", p);
          this._placeCaretStart(p);
          this._emitChange();
          return true;
        }
      }

      // Exiting a heading at end creates a clean <p> below
      if (/^H[1-6]$/.test(block.tagName)) {
        const range = sel.getRangeAt(0);
        const postRange = range.cloneRange();
        postRange.selectNodeContents(block);
        postRange.setStart(range.endContainer, range.endOffset);
        if (!postRange.toString().length) {
          const p = document.createElement("p");
          p.innerHTML = "<br>";
          block.insertAdjacentElement("afterend", p);
          this._placeCaretStart(p);
          this._emitChange();
          return true;
        }
      }

      return false;
    }

    _runCommand(cmd, val) {
      if (cmd === "bold") {
        document.execCommand("bold");
      } else if (cmd === "italic") {
        document.execCommand("italic");
      } else if (cmd === "strike") {
        document.execCommand("strikeThrough");
      } else if (cmd === "code") {
        this._toggleInlineCode();
      } else if (cmd === "block") {
        document.execCommand("formatBlock", false, `<${val}>`);
      } else if (cmd === "ul") {
        document.execCommand("insertUnorderedList");
      } else if (cmd === "ol") {
        document.execCommand("insertOrderedList");
      } else if (cmd === "quote") {
        const existing = this._closestTag("blockquote");
        if (existing) {
          document.execCommand("formatBlock", false, "<p>");
        } else {
          document.execCommand("formatBlock", false, "<blockquote>");
        }
      } else if (cmd === "task") {
        this._insertTaskItem();
      } else if (cmd === "codeblock") {
        this._insertCodeBlock();
      } else if (cmd === "hr") {
        document.execCommand("insertHorizontalRule");
      } else if (cmd === "link") {
        this._insertLink();
      }
      this._emitChange();
      this._updateToolbarState();
    }

    _toggleInlineCode() {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      const existing = this._closestTag("code");
      if (existing && !existing.closest("pre")) {
        const txt = document.createTextNode(existing.textContent);
        existing.replaceWith(txt);
        const r = document.createRange();
        r.selectNodeContents(txt);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
        return;
      }
      const range = sel.getRangeAt(0);
      const selected = range.toString();
      const code = document.createElement("code");
      code.textContent = selected || "code";
      range.deleteContents();
      range.insertNode(code);
      const next = document.createRange();
      next.selectNodeContents(code);
      if (selected) next.collapse(false);
      sel.removeAllRanges();
      sel.addRange(next);
    }

    _insertTaskItem() {
      const block = this._currentBlock();
      const ul = document.createElement("ul");
      const li = document.createElement("li");
      li.className = "md-task-item";
      li.innerHTML = `<input type="checkbox" class="md-task-cb" contenteditable="false" /><span class="md-task-text">Task item</span>`;
      ul.appendChild(li);
      if (block && block.parentNode === this.bodyEl) {
        block.insertAdjacentElement("afterend", ul);
      } else {
        this.bodyEl.appendChild(ul);
      }
      const span = li.querySelector(".md-task-text");
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(span);
      sel.removeAllRanges();
      sel.addRange(range);
    }

    _insertCodeBlock() {
      const block = this._currentBlock();
      const pre = document.createElement("pre");
      pre.className = "md-code-block";
      pre.setAttribute("data-lang", "");
      const code = document.createElement("code");
      code.innerHTML = "<br>";
      pre.appendChild(code);
      if (block && block.parentNode === this.bodyEl) {
        block.insertAdjacentElement("afterend", pre);
      } else {
        this.bodyEl.appendChild(pre);
      }
      this._placeCaretStart(code);
    }

    _insertLink() {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      const existing = this._closestTag("a");
      const currentHref = existing ? existing.getAttribute("data-md-href") || existing.getAttribute("href") : "https://";
      const url = window.prompt("Link URL:", currentHref);
      if (!url || !url.trim()) return;
      const cleanUrl = url.trim();
      if (existing) {
        existing.setAttribute("href", cleanUrl);
        existing.setAttribute("data-md-href", cleanUrl);
        return;
      }
      const selectedText = sel.toString();
      const label = selectedText || cleanUrl;
      document.execCommand(
        "insertHTML",
        false,
        `<a href="${escapeHtml(cleanUrl)}" data-md-href="${escapeHtml(cleanUrl)}">${escapeHtml(label)}</a>`
      );
    }

    _updateToolbarState() {
      const activeBlock = this._currentBlock();
      const blockTag = activeBlock ? activeBlock.tagName.toLowerCase() : "p";
      const inCode = Boolean(this._closestTag("code") && !this._closestTag("pre"));
      const inQuote = Boolean(this._closestTag("blockquote"));
      const inPre = Boolean(this._closestTag("pre"));
      const inUl = Boolean(this._closestTag("ul"));
      const inOl = Boolean(this._closestTag("ol"));

      const queryCmd = (c) => {
        try { return document.queryCommandState(c); } catch (_) { return false; }
      };

      this.toolbarEl.querySelectorAll(".md-tb-btn").forEach((btn) => {
        const cmd = btn.dataset.cmd;
        const val = btn.dataset.val;
        let on = false;
        if (cmd === "block") on = blockTag === val || (val === "p" && blockTag === "div");
        else if (cmd === "bold") on = queryCmd("bold");
        else if (cmd === "italic") on = queryCmd("italic");
        else if (cmd === "strike") on = queryCmd("strikeThrough");
        else if (cmd === "code") on = inCode;
        else if (cmd === "quote") on = inQuote;
        else if (cmd === "codeblock") on = inPre;
        else if (cmd === "ul") on = inUl;
        else if (cmd === "ol") on = inOl;
        btn.classList.toggle("active", on);
      });
    }
  }

  global.TypliteMarkdownEditor = TypliteMarkdownEditor;
  global.TypliteMarkdownCodec = { markdownToHtml, htmlToMarkdown, resolveRelativePath };
})(window);
