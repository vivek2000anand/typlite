/**
 * Typlite frontend controller:
 * - Project file tree, Images gallery (SVG/PNG/JPEG), and Live Document Outline
 * - Multi-tab editor buffers + debounced live Typst compilation (like `typst watch`)
 * - Incremental SVG page diffing + built PDF iframe toggle
 * - Bidirectional click-to-jump (Preview <-> Source) via Rust `typst-ide`
 * - External-edit live reload (WebSocket + notify watcher for AI edits & regenerated plots)
 * - Clear Versions, Packages, Folders, Fonts & Git Environment inspector + Settings
 */

(function () {
  const state = {
    project: null,
    settings: null,
    openTabs: [], // array of relative paths
    activeFile: null,
    buffers: new Map(), // relPath -> { content, savedContent, dirty, externalChanged }
    pages: [], // PageMeta[]
    pageSvgHashes: new Map(), // index -> rendered hash
    diagnostics: [],
    outline: [],
    usedPackages: [],
    envInfo: null,
    zoomMode: "fit", // "fit" | "manual"
    zoomScale: 1.0,
    previewMode: "vector", // "vector" | "pdf"
    syncCursor: true,
    compileTimer: null,
    autoSaveTimer: null,
    suppressNextSourceJump: false,
    searchCase: false,
    searchMatches: [],
    searchIdx: -1,
    ws: null
  };

  const $ = (id) => document.getElementById(id);

  // ==================== API Helpers ====================
  async function api(url, opts = {}) {
    const res = await fetch(url, opts);
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j.error) msg = j.error;
      } catch (_) {}
      throw new Error(msg);
    }
    return res.json();
  }

  function toast(message, kind = "info", duration = 3200) {
    const el = document.createElement("div");
    el.className = "toast" + (kind === "error" ? " error" : kind === "warn" ? " warn" : "");
    el.textContent = message;
    $("toast-container").appendChild(el);
    setTimeout(() => el.remove(), duration);
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function fileExt(path) {
    const idx = path.lastIndexOf(".");
    return idx === -1 ? "" : path.slice(idx + 1).toLowerCase();
  }

  function isTextEditable(path) {
    const ext = fileExt(path);
    return !["png", "jpg", "jpeg", "webp", "gif", "bmp", "pdf", "ico", "ttf", "otf", "woff", "woff2"].includes(ext);
  }

  // ==================== Editor Instance ====================
  const editor = new window.TypliteEditor($("editor-mount"), {
    onChange: (newText) => handleEditorInput(newText),
    onCursor: (info) => handleCursorMove(info),
    onAutocomplete: (offset, explicit) => requestAutocomplete(offset, explicit),
    onPasteImage: (blob, mime) => handleClipboardImagePaste(blob, mime)
  });

  // ==================== Initialization ====================
  async function init() {
    bindToolbarAndModals();
    bindResizers();
    bindFindReplace();
    bindKeyboardShortcuts();
    bindPreviewEvents();
    connectWebSocket();

    try {
      const data = await api("/api/project");
      await loadProjectData(data.project, data.compile);
      refreshEnvSummary();
    } catch (e) {
      toast(`Startup error: ${e.message}`, "error", 6000);
    }
  }

  async function loadProjectData(project, compile) {
    state.project = project;
    state.settings = project.settings;
    state.openTabs = [];
    state.buffers.clear();
    state.pageSvgHashes.clear();
    $("pages-container").innerHTML = "";

    applySettingsToUi(state.settings);
    $("project-name").textContent = project.name;
    document.title = `Typlite — ${project.name}`;
    renderRecentProjects(project.recent_projects || []);
    renderFileTree(project.files || []);
    renderImagesGrid(project.images || []);

    if (compile) {
      applyCompileResult(compile);
    }

    const entry = project.initial_file || state.settings.main_file || "main.typ";
    await openFile(entry);
  }

  function applySettingsToUi(s) {
    const theme = s.theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", theme);
    $("icon-sun").classList.toggle("hidden", theme === "dark");
    $("icon-moon").classList.toggle("hidden", theme !== "dark");
    document.documentElement.style.setProperty("--editor-font-size", `${s.font_size || 14}px`);
    editor.setWordWrap(s.word_wrap !== false);
    $("btn-wrap").classList.toggle("active", s.word_wrap !== false);
    state.syncCursor = s.follow_cursor !== false;
    $("btn-sync-toggle").classList.toggle("active", state.syncCursor);
  }

  // ==================== WebSocket Live Updates ====================
  function connectWebSocket() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    state.ws = ws;

    ws.onmessage = async (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "compile_result") {
          applyCompileResult(msg.result);
        } else if (msg.type === "external_change") {
          await handleExternalChange(msg);
        } else if (msg.type === "project_switched") {
          await loadProjectData(msg.project, msg.compile);
          refreshEnvSummary();
        }
      } catch (err) {
        console.error("WS event error:", err);
      }
    };

    ws.onclose = () => {
      setTimeout(connectWebSocket, 1500);
    };
  }

  async function handleExternalChange(msg) {
    if (state.project) {
      state.project.files = msg.files || state.project.files;
      state.project.images = msg.images || state.project.images;
      renderFileTree(state.project.files);
      renderImagesGrid(state.project.images, true);
    }

    const changedPaths = msg.paths || [];
    for (const p of changedPaths) {
      const buf = state.buffers.get(p);
      if (!buf) continue;
      if (!buf.dirty) {
        try {
          const fresh = await api(`/api/file?path=${encodeURIComponent(p)}`);
          buf.content = fresh.content;
          buf.savedContent = fresh.content;
          buf.externalChanged = false;
          if (state.activeFile === p) {
            editor.setValue(fresh.content, fileExt(p), true);
            $("external-banner").classList.add("hidden");
          }
          toast(`Reloaded ${p} (updated on disk)`, "info", 2200);
        } catch (_) {}
      } else {
        buf.externalChanged = true;
        if (state.activeFile === p) {
          $("external-banner-msg").textContent = `"${p}" was modified externally (e.g., by an AI tool) while you have unsaved edits.`;
          $("external-banner").classList.remove("hidden");
        }
      }
    }
  }

  // ==================== File Management & Tabs ====================
  async function openFile(relPath) {
    if (!relPath) return;
    if (!isTextEditable(relPath)) {
      // Switch sidebar to Images if user clicked an image in the Files tree
      switchSidebarTab("images");
      toast(`Viewing asset ${relPath} in Images tab`);
      return;
    }

    let buf = state.buffers.get(relPath);
    if (!buf) {
      try {
        const res = await api(`/api/file?path=${encodeURIComponent(relPath)}`);
        buf = {
          content: res.content,
          savedContent: res.content,
          dirty: false,
          externalChanged: false
        };
        state.buffers.set(relPath, buf);
      } catch (e) {
        toast(`Could not open ${relPath}: ${e.message}`, "error");
        return;
      }
    }

    if (!state.openTabs.includes(relPath)) {
      state.openTabs.push(relPath);
    }
    state.activeFile = relPath;
    editor.setValue(buf.content, fileExt(relPath), false);
    $("external-banner").classList.toggle("hidden", !buf.externalChanged);
    $("active-file-main-tag").classList.toggle("hidden", relPath !== state.settings?.main_file);

    renderEditorTabs();
    highlightActiveTreeRow();
    updateSaveButton();
    syncDiagnosticsToActiveEditor();
    if (!$("find-bar").classList.contains("hidden")) {
      runSearch();
    }
  }

  function closeTab(relPath) {
    const idx = state.openTabs.indexOf(relPath);
    if (idx === -1) return;
    state.openTabs.splice(idx, 1);
    if (state.activeFile === relPath) {
      const next = state.openTabs[Math.max(0, idx - 1)] || state.settings?.main_file;
      if (next && next !== relPath) {
        openFile(next);
      } else {
        state.activeFile = null;
        editor.setValue("", "typ", false);
        renderEditorTabs();
      }
    } else {
      renderEditorTabs();
    }
  }

  function renderEditorTabs() {
    const host = $("editor-tabs");
    host.innerHTML = "";
    for (const path of state.openTabs) {
      const buf = state.buffers.get(path);
      const tab = document.createElement("div");
      tab.className = "editor-tab" + (path === state.activeFile ? " active" : "");
      const name = path.split("/").pop();
      tab.title = path;
      tab.innerHTML = `
        <span>${escapeHtml(name)}</span>
        ${buf && buf.dirty ? `<span class="dirty-dot"></span>` : ""}
        ${state.openTabs.length > 1 ? `<button class="tab-close" title="Close">×</button>` : ""}
      `;
      tab.addEventListener("click", (e) => {
        if (e.target.classList.contains("tab-close")) {
          closeTab(path);
        } else {
          openFile(path);
        }
      });
      host.appendChild(tab);
    }
  }

  function updateSaveButton() {
    const buf = state.activeFile ? state.buffers.get(state.activeFile) : null;
    $("save-dot").classList.toggle("hidden", !(buf && buf.dirty));
  }

  function handleEditorInput(newText) {
    const path = state.activeFile;
    if (!path) return;
    const buf = state.buffers.get(path);
    if (!buf) return;
    buf.content = newText;
    buf.dirty = buf.content !== buf.savedContent;
    updateSaveButton();
    renderEditorTabs();

    if (!$("find-bar").classList.contains("hidden")) {
      runSearch();
    }

    // Debounced live Typst compilation (like typst watch, zero disk thrash)
    clearTimeout(state.compileTimer);
    const delay = state.settings?.live_debounce_ms ?? 120;
    setCompileStatus("busy", "Compiling…");
    state.compileTimer = setTimeout(async () => {
      try {
        const res = await api("/api/buffer", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path, content: newText, compile: true })
        });
        if (res.compile) {
          applyCompileResult(res.compile);
        }
      } catch (e) {
        setCompileStatus("err", "Compile failed");
      }
    }, delay);

    // Optional auto-save after short pause
    if (state.settings?.auto_save) {
      clearTimeout(state.autoSaveTimer);
      state.autoSaveTimer = setTimeout(() => saveActiveFile(true), 1200);
    }
  }

  async function saveActiveFile(silent = false) {
    const path = state.activeFile;
    if (!path) return;
    const buf = state.buffers.get(path);
    if (!buf) return;
    try {
      const res = await api("/api/file", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, content: buf.content })
      });
      buf.savedContent = buf.content;
      buf.dirty = false;
      buf.externalChanged = false;
      $("external-banner").classList.add("hidden");
      updateSaveButton();
      renderEditorTabs();
      if (res.compile) applyCompileResult(res.compile);
      if (res.build && res.build.ok) {
        toast(`Saved & built ${res.build.output_path} (${formatBytes(res.build.size_bytes)})`);
      } else if (!silent) {
        toast(`Saved ${path}`, "info", 1800);
      }
    } catch (e) {
      toast(`Save failed: ${e.message}`, "error");
    }
  }

  async function buildPdf(useSystemCli = false) {
    // Save active dirty buffer first so PDF matches disk cleanly
    const buf = state.activeFile ? state.buffers.get(state.activeFile) : null;
    if (buf && buf.dirty) {
      await saveActiveFile(true);
    }
    setCompileStatus("busy", useSystemCli ? "Building via CLI…" : "Building PDF…");
    try {
      const res = await api("/api/build", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ use_system_cli: useSystemCli })
      });
      if (res.ok) {
        toast(
          `Built ${res.output_path} (${formatBytes(res.size_bytes)}, ${res.duration_ms} ms via ${res.method})`,
          "info",
          3600
        );
        setCompileStatus("ok", `PDF built · ${res.duration_ms} ms`);
        if (state.previewMode === "pdf") {
          refreshPdfIframe();
        }
      } else {
        toast(`Build failed: ${res.error || "Check compiler diagnostics"}`, "error", 5000);
        setCompileStatus("err", "Build error");
        $("problems-drawer").classList.remove("hidden");
      }
    } catch (e) {
      toast(`Build error: ${e.message}`, "error");
      setCompileStatus("err", "Build error");
    }
  }

  // ==================== Compile Results, Diagnostics & Outline ====================
  function setCompileStatus(kind, text) {
    const el = $("compile-status");
    el.className = `status-pill status-${kind}`;
    $("compile-status-text").textContent = text;
  }

  function applyCompileResult(result) {
    state.pages = result.pages || [];
    state.diagnostics = result.diagnostics || [];
    state.outline = result.outline || [];
    state.usedPackages = result.used_packages || [];

    const errCount = state.diagnostics.filter((d) => d.severity === "error").length;
    const warnCount = state.diagnostics.filter((d) => d.severity === "warning").length;

    if (!result.ok || errCount > 0) {
      setCompileStatus("err", `${errCount} error${errCount === 1 ? "" : "s"}`);
    } else if (warnCount > 0) {
      setCompileStatus("warn", `${warnCount} warning${warnCount === 1 ? "" : "s"} · ${result.duration_ms} ms`);
    } else {
      setCompileStatus("ok", `Synced · ${result.duration_ms} ms`);
    }

    renderProblems(errCount, warnCount);
    syncDiagnosticsToActiveEditor();
    renderOutline();
    renderPreviewPages(state.pages);

    if (state.previewMode === "pdf" && result.ok) {
      refreshPdfIframe();
    }
  }

  function syncDiagnosticsToActiveEditor() {
    const active = state.activeFile;
    const relevant = state.diagnostics.filter((d) => !d.package && d.file === active);
    editor.setDiagnostics(relevant);
  }

  function renderProblems(errCount, warnCount) {
    const badge = $("problems-badge");
    if (errCount > 0) {
      badge.className = "problems-badge err";
      badge.textContent = `${errCount} error${errCount === 1 ? "" : "s"}${warnCount ? `, ${warnCount} warn` : ""}`;
    } else if (warnCount > 0) {
      badge.className = "problems-badge warn";
      badge.textContent = `${warnCount} warning${warnCount === 1 ? "" : "s"}`;
    } else {
      badge.className = "problems-badge ok";
      badge.textContent = "0 problems";
    }

    const list = $("problems-list");
    list.innerHTML = "";
    if (state.diagnostics.length === 0) {
      list.innerHTML = `<div class="empty-note">No compiler errors or warnings.</div>`;
      return;
    }

    for (const d of state.diagnostics) {
      const row = document.createElement("div");
      row.className = `problem-item ${d.severity}`;
      const locLabel = d.package
        ? `${d.package}/${d.file || ""}:${d.line}:${d.col}`
        : `${d.file || "project"}:${d.line}:${d.col}`;
      let html = `
        <div class="problem-top">
          <span class="problem-msg">${escapeHtml(d.message)}</span>
          <span class="problem-loc">${escapeHtml(locLabel)}</span>
        </div>
      `;
      if (d.hints && d.hints.length) {
        html += `<div class="problem-hint">Hint: ${escapeHtml(d.hints.join(" · "))}</div>`;
      }
      if (d.trace && d.trace.length) {
        html += `<div class="problem-hint">Trace: ${escapeHtml(d.trace.join(" → "))}</div>`;
      }
      row.innerHTML = html;
      row.addEventListener("click", async () => {
        if (d.file && !d.package) {
          if (state.activeFile !== d.file) {
            await openFile(d.file);
          }
          editor.jumpToLineCol(d.line, d.col, true);
        }
      });
      list.appendChild(row);
    }
  }

  function renderOutline() {
    const host = $("outline-list");
    host.innerHTML = "";
    if (!state.outline.length) {
      host.innerHTML = `<div class="empty-note">No headings detected yet. Add <code>= Section</code> in your paper.</div>`;
      return;
    }
    for (const item of state.outline) {
      const el = document.createElement("div");
      el.className = "outline-item";
      el.style.paddingLeft = `${8 + (item.level - 1) * 14}px`;
      el.title = `${item.file}:${item.line}`;
      el.innerHTML = `
        <span class="outline-title">${escapeHtml(item.title)}</span>
        <span class="outline-line">:${item.line}</span>
      `;
      el.addEventListener("click", async () => {
        if (state.activeFile !== item.file) {
          await openFile(item.file);
        }
        editor.jumpToOffset(item.offset_utf16, true);
        jumpSourceToPreview(item.file, item.offset_utf16);
      });
      host.appendChild(el);
    }
  }

  // ==================== Sidebar: File Tree & Images ====================
  function switchSidebarTab(tabName) {
    document.querySelectorAll(".sidebar-tab").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tabName);
    });
    document.querySelectorAll(".sidebar-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `panel-${tabName}`);
    });
  }

  function renderFileTree(entries) {
    const host = $("file-tree");
    host.innerHTML = "";
    const renderLevel = (items, depth) => {
      for (const item of items) {
        const row = document.createElement("div");
        row.className = "tree-row";
        row.dataset.path = item.path;
        row.style.paddingLeft = `${8 + depth * 14}px`;

        const isMain = !item.is_dir && item.path === state.settings?.main_file;
        const icon = item.is_dir
          ? "▸"
          : item.ext === "typ"
          ? "𝐓"
          : item.ext === "bib"
          ? "❝"
          : ["svg", "png", "jpg", "jpeg", "webp", "gif"].includes(item.ext)
          ? "◫"
          : "·";

        row.innerHTML = `
          <span class="tree-icon">${icon}</span>
          <span class="tree-row-name">${escapeHtml(item.name)}</span>
          ${isMain ? `<span class="tree-main-badge">MAIN</span>` : ""}
          <span class="tree-row-actions">
            ${!item.is_dir && item.ext === "typ" && !isMain ? `<button class="tree-act" data-act="main" title="Set as main .typ">★</button>` : ""}
            <button class="tree-act" data-act="rename" title="Rename">✎</button>
            <button class="tree-act" data-act="delete" title="Delete">×</button>
          </span>
        `;

        row.addEventListener("click", async (e) => {
          const actBtn = e.target.closest(".tree-act");
          if (actBtn) {
            e.stopPropagation();
            const act = actBtn.dataset.act;
            if (act === "main") await setMainFile(item.path);
            else if (act === "rename") await promptRenameFile(item.path);
            else if (act === "delete") await promptDeleteFile(item.path);
            return;
          }
          if (!item.is_dir) {
            openFile(item.path);
          }
        });

        host.appendChild(row);
        if (item.is_dir && item.children && item.children.length) {
          renderLevel(item.children, depth + 1);
        }
      }
    };
    renderLevel(entries, 0);
    highlightActiveTreeRow();
  }

  function highlightActiveTreeRow() {
    document.querySelectorAll(".tree-row").forEach((r) => {
      r.classList.toggle("active", r.dataset.path === state.activeFile);
    });
  }

  async function setMainFile(relPath) {
    const updated = { ...state.settings, main_file: relPath };
    try {
      const res = await api("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updated)
      });
      state.settings = res.settings;
      if (res.compile) applyCompileResult(res.compile);
      renderFileTree(state.project.files);
      $("active-file-main-tag").classList.toggle("hidden", state.activeFile !== relPath);
      toast(`Main entry file set to ${relPath}`);
    } catch (e) {
      toast(`Failed to change main file: ${e.message}`, "error");
    }
  }

  async function promptCreateFile(isDir) {
    const label = isDir ? "New folder path (e.g. sections/appendix):" : "New file path (e.g. sections/related.typ):";
    const name = window.prompt(label, isDir ? "sections" : "sections/new.typ");
    if (!name || !name.trim()) return;
    try {
      const res = await api("/api/file/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: name.trim(), is_dir: isDir, content: "" })
      });
      state.project.files = res.files;
      state.project.images = res.images;
      renderFileTree(res.files);
      if (!isDir) await openFile(res.path);
      toast(`Created ${res.path}`);
    } catch (e) {
      toast(`Create failed: ${e.message}`, "error");
    }
  }

  async function promptRenameFile(oldPath) {
    const newPath = window.prompt("Rename / move path:", oldPath);
    if (!newPath || !newPath.trim() || newPath.trim() === oldPath) return;
    try {
      const res = await api("/api/file/rename", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: oldPath, to: newPath.trim() })
      });
      state.project.files = res.files;
      state.project.images = res.images;
      renderFileTree(res.files);
      renderImagesGrid(res.images);
      if (state.activeFile === oldPath) {
        closeTab(oldPath);
        await openFile(res.to);
      }
      toast(`Renamed to ${res.to}`);
    } catch (e) {
      toast(`Rename failed: ${e.message}`, "error");
    }
  }

  async function promptDeleteFile(path) {
    if (!window.confirm(`Delete "${path}" from disk?`)) return;
    try {
      const res = await api(`/api/file?path=${encodeURIComponent(path)}`, { method: "DELETE" });
      state.project.files = res.files;
      state.project.images = res.images;
      state.buffers.delete(path);
      closeTab(path);
      renderFileTree(res.files);
      renderImagesGrid(res.images);
      toast(`Deleted ${path}`);
    } catch (e) {
      toast(`Delete failed: ${e.message}`, "error");
    }
  }

  function renderImagesGrid(images, bustCache = false) {
    const host = $("image-grid");
    host.innerHTML = "";
    if (!images.length) {
      host.innerHTML = `<div class="empty-note">No images yet. Click <strong>+ Add Images</strong> or drop SVG/PNG/JPEG files above.</div>`;
      return;
    }
    const stamp = bustCache ? `?t=${Date.now()}` : "";
    for (const img of images) {
      const card = document.createElement("div");
      card.className = "image-card";
      const srcUrl = `/api/asset/${encodeURI(img.path)}${stamp}`;
      card.innerHTML = `
        <div class="image-thumb-wrap">
          <img src="${srcUrl}" alt="${escapeHtml(img.name)}" loading="lazy" />
        </div>
        <div class="image-card-meta">
          <div class="image-card-title">
            <span class="image-card-name" title="${escapeHtml(img.path)}">${escapeHtml(img.name)}</span>
            <span class="image-card-ext">${escapeHtml(img.ext)} · ${formatBytes(img.size)}</span>
          </div>
          <div class="image-card-btns">
            <button class="mini-btn mini-btn-accent" data-act="figure">Insert #figure</button>
            <button class="mini-btn" data-act="path">Path</button>
          </div>
        </div>
      `;
      card.querySelector('[data-act="figure"]').addEventListener("click", () => {
        const stem = img.name.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]+/g, "-");
        const snippet = `\n#figure(\n  image("${img.path}", width: 85%),\n  caption: [Description of ${stem}.],\n) <fig:${stem}>\n`;
        editor.insertAtCursor(snippet);
        toast(`Inserted figure for ${img.path}`);
      });
      card.querySelector('[data-act="path"]').addEventListener("click", () => {
        editor.insertAtCursor(`"${img.path}"`);
        toast(`Inserted "${img.path}"`);
      });
      host.appendChild(card);
    }
  }

  async function uploadImageFiles(fileList) {
    const form = new FormData();
    for (const f of fileList) {
      form.append("file", f, f.name);
    }
    try {
      const res = await api("/api/images/upload", { method: "POST", body: form });
      state.project.files = res.files;
      state.project.images = res.images;
      renderFileTree(res.files);
      renderImagesGrid(res.images, true);
      toast(`Added ${res.saved.length} image(s) to ${state.settings?.images_dir || "images"}/`);
    } catch (e) {
      toast(`Image upload failed: ${e.message}`, "error");
    }
  }

  async function handleClipboardImagePaste(blob, mime) {
    const ext = mime.includes("svg") ? "svg" : mime.includes("jpeg") ? "jpg" : mime.includes("webp") ? "webp" : "png";
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const res = await api("/api/images/paste", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            filename: `paste-${Date.now()}.${ext}`,
            data_base64: reader.result
          })
        });
        state.project.files = res.files;
        state.project.images = res.images;
        renderFileTree(res.files);
        renderImagesGrid(res.images, true);
        editor.insertAtCursor(`#figure(\n  image("${res.path}", width: 85%),\n  caption: [],\n)`);
        toast(`Pasted image saved to ${res.path}`);
      } catch (e) {
        toast(`Paste image failed: ${e.message}`, "error");
      }
    };
    reader.readAsDataURL(blob);
  }

  // ==================== Preview Rendering & Bidirectional Jump ====================
  function computePageDisplayWidth(pageMeta) {
    const scrollEl = $("preview-scroll");
    const avail = Math.max(240, scrollEl.clientWidth - 48);
    if (state.zoomMode === "fit") {
      return Math.min(avail, 860);
    }
    // 1pt = 96/72 CSS px at 100%
    return pageMeta.width_pt * (96 / 72) * state.zoomScale;
  }

  async function renderPreviewPages(pages) {
    const host = $("pages-container");
    // Remove extra cards if page count shrank
    while (host.children.length > pages.length) {
      const idx = host.children.length - 1;
      host.removeChild(host.lastElementChild);
      state.pageSvgHashes.delete(idx);
    }

    for (let i = 0; i < pages.length; i++) {
      const meta = pages[i];
      let card = host.children[i];
      if (!card) {
        card = document.createElement("div");
        card.className = "page-card";
        card.dataset.page = String(i);
        card.innerHTML = `<div class="page-svg-host"></div><span class="page-number-chip">Page ${i + 1}</span>`;
        attachPageClickHandler(card);
        host.appendChild(card);
      }

      card.dataset.widthPt = String(meta.width_pt);
      card.dataset.heightPt = String(meta.height_pt);
      sizePageCard(card, meta);

      if (state.pageSvgHashes.get(i) !== meta.hash) {
        state.pageSvgHashes.set(i, meta.hash);
        fetchAndInjectPageSvg(card, i, meta.hash);
      }
    }

    updateVisiblePageIndicator();
  }

  function sizePageCard(card, meta) {
    const w = computePageDisplayWidth(meta);
    const h = w * (meta.height_pt / Math.max(1, meta.width_pt));
    card.style.width = `${w}px`;
    card.style.height = `${h}px`;
  }

  function resizeAllPageCards() {
    const host = $("pages-container");
    for (let i = 0; i < state.pages.length; i++) {
      const card = host.children[i];
      if (card) sizePageCard(card, state.pages[i]);
    }
    $("zoom-label").textContent = state.zoomMode === "fit" ? "Fit" : `${Math.round(state.zoomScale * 100)}%`;
    $("btn-zoom-fit").classList.toggle("active", state.zoomMode === "fit");
  }

  async function fetchAndInjectPageSvg(card, pageIdx, expectedHash) {
    try {
      const res = await fetch(`/api/page/${pageIdx}?h=${encodeURIComponent(expectedHash)}`);
      if (!res.ok) return;
      const svgText = await res.text();
      if (state.pageSvgHashes.get(pageIdx) !== expectedHash) return;
      const svgHost = card.querySelector(".page-svg-host");
      if (svgHost) {
        svgHost.innerHTML = svgText;
      }
    } catch (_) {}
  }

  function attachPageClickHandler(card) {
    let downX = 0;
    let downY = 0;
    card.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      downX = e.clientX;
      downY = e.clientY;
    });
    card.addEventListener("mouseup", async (e) => {
      if (e.button !== 0) return;
      const dist = Math.hypot(e.clientX - downX, e.clientY - downY);
      if (dist > 4) return; // User dragged to select text
      const pageIdx = Number(card.dataset.page);
      const rect = card.getBoundingClientRect();
      const widthPt = Number(card.dataset.widthPt) || 612;
      const heightPt = Number(card.dataset.heightPt) || 792;
      const xPt = ((e.clientX - rect.left) / rect.width) * widthPt;
      const yPt = ((e.clientY - rect.top) / rect.height) * heightPt;
      await jumpPreviewToSource(pageIdx, xPt, yPt);
    });
  }

  async function jumpPreviewToSource(pageIdx, xPt, yPt) {
    try {
      const res = await api("/api/jump/to-source", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ page: pageIdx, x_pt: xPt, y_pt: yPt })
      });
      if (res.kind === "file" && res.file) {
        state.suppressNextSourceJump = true;
        if (state.activeFile !== res.file) {
          await openFile(res.file);
        }
        editor.jumpToOffset(res.offset_utf16 ?? 0, true);
        setTimeout(() => {
          state.suppressNextSourceJump = false;
        }, 200);
        showPreviewBeacon(pageIdx, xPt, yPt);
      } else if (res.kind === "position" && res.target) {
        scrollToPreviewTarget(res.target);
      } else if (res.kind === "package") {
        toast(`Element generated by package ${res.package} (${res.file || ""})`, "info", 2800);
      } else if (res.kind === "url" && res.url) {
        toast(`Link: ${res.url}`, "info", 3000);
      }
    } catch (_) {}
  }

  async function jumpSourceToPreview(file, offsetUtf16) {
    if (!file) return;
    if (state.previewMode !== "vector") {
      setPreviewMode("vector");
    }
    try {
      const res = await api("/api/jump/to-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file, offset_utf16: offsetUtf16 })
      });
      if (res.targets && res.targets.length > 0) {
        scrollToPreviewTarget(res.targets[0]);
      }
    } catch (_) {}
  }

  function scrollToPreviewTarget(target) {
    const card = $("pages-container").children[target.page];
    if (!card) return;
    const heightPt = Number(card.dataset.heightPt) || 792;
    const relY = Math.max(0, Math.min(1, target.y_pt / heightPt));
    const scrollEl = $("preview-scroll");
    const targetScrollTop = card.offsetTop + relY * card.offsetHeight - scrollEl.clientHeight * 0.35;
    scrollEl.scrollTo({ top: Math.max(0, targetScrollTop), behavior: "smooth" });
    showPreviewBeacon(target.page, target.x_pt, target.y_pt);
  }

  function showPreviewBeacon(pageIdx, xPt, yPt) {
    const card = $("pages-container").children[pageIdx];
    if (!card) return;
    card.querySelectorAll(".jump-beacon").forEach((b) => b.remove());
    const widthPt = Number(card.dataset.widthPt) || 612;
    const heightPt = Number(card.dataset.heightPt) || 792;
    const beacon = document.createElement("div");
    beacon.className = "jump-beacon";
    beacon.style.left = `${(xPt / widthPt) * 100}%`;
    beacon.style.top = `${(yPt / heightPt) * 100}%`;
    card.appendChild(beacon);
    setTimeout(() => beacon.remove(), 1700);
  }

  function handleCursorMove(info) {
    $("cursor-pos").textContent = `Ln ${info.line}, Col ${info.col}`;
    if (info.fromClick && state.syncCursor && !state.suppressNextSourceJump && state.activeFile) {
      if (fileExt(state.activeFile) === "typ") {
        jumpSourceToPreview(state.activeFile, info.offset);
      }
    }
  }

  async function requestAutocomplete(offsetUtf16, explicit) {
    if (!state.activeFile) return null;
    try {
      return await api("/api/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          file: state.activeFile,
          offset_utf16: offsetUtf16,
          explicit
        })
      });
    } catch (_) {
      return null;
    }
  }

  function setPreviewMode(mode) {
    state.previewMode = mode;
    $("mode-vector").classList.toggle("active", mode === "vector");
    $("mode-pdf").classList.toggle("active", mode === "pdf");
    $("preview-scroll").classList.toggle("hidden", mode !== "vector");
    $("pdf-view-container").classList.toggle("hidden", mode !== "pdf");
    if (mode === "pdf") {
      refreshPdfIframe();
    }
  }

  function refreshPdfIframe() {
    $("pdf-iframe").src = `/api/pdf?t=${Date.now()}#view=FitH`;
  }

  function updateVisiblePageIndicator() {
    const total = state.pages.length;
    if (total === 0) {
      $("page-indicator").textContent = "0 / 0";
      return;
    }
    const scrollEl = $("preview-scroll");
    const mid = scrollEl.scrollTop + scrollEl.clientHeight * 0.35;
    let current = 1;
    const cards = $("pages-container").children;
    for (let i = 0; i < cards.length; i++) {
      if (cards[i].offsetTop <= mid) {
        current = i + 1;
      }
    }
    $("page-indicator").textContent = `${current} / ${total}`;
  }

  function jumpToPageIndex(idx) {
    const cards = $("pages-container").children;
    if (!cards.length) return;
    const clamped = Math.max(0, Math.min(idx, cards.length - 1));
    $("preview-scroll").scrollTo({
      top: Math.max(0, cards[clamped].offsetTop - 16),
      behavior: "smooth"
    });
  }

  // ==================== Versions & Environment Modal ====================
  async function refreshEnvSummary() {
    try {
      const env = await api("/api/env");
      state.envInfo = env;
      const pkgCount = (env.project_packages || []).length;
      $("env-version-label").textContent = pkgCount
        ? `Typst ${env.embedded_typst_version} · ${pkgCount} pkg${pkgCount === 1 ? "" : "s"}`
        : `Typst ${env.embedded_typst_version}`;
      const gitChip = $("env-git-chip");
      if (env.git && env.git.is_repo && env.git.branch) {
        gitChip.textContent = `${env.git.branch}${env.git.dirty_count ? `*${env.git.dirty_count}` : ""}`;
        gitChip.classList.remove("hidden");
      } else {
        gitChip.classList.add("hidden");
      }
      renderEnvModal(env);
    } catch (_) {}
  }

  function renderEnvModal(env) {
    $("env-pkg-count").textContent = String((env.cached_packages || []).length);
    $("env-font-count").textContent = String((env.fonts?.families || []).length);

    const cliValue = env.system_cli.found
      ? env.system_cli.version || "Detected"
      : "Not detected";
    const cliSub = env.system_cli.found
      ? env.system_cli.path || ""
      : "Optional — Typlite includes a full embedded Typst compiler.";

    const gitValue = env.git.is_repo
      ? `${env.git.branch || "HEAD"} @ ${env.git.commit || "—"}`
      : "Not a Git repo";
    const gitSub = env.git.is_repo
      ? env.git.dirty_count
        ? `${env.git.dirty_count} uncommitted change(s) — manage with Git CLI / Desktop`
        : "Working tree clean"
      : "Run `git init` in the project folder to track paper revisions with Git.";

    $("envtab-overview").innerHTML = `
      <div class="info-grid">
        <div class="info-card">
          <div class="info-card-label">Embedded Typst Engine</div>
          <div class="info-card-value">v${escapeHtml(env.embedded_typst_version)}</div>
          <div class="info-card-sub">In-process compiler, SVG preview, PDF export &amp; bidirectional jump</div>
        </div>
        <div class="info-card">
          <div class="info-card-label">System Typst CLI</div>
          <div class="info-card-value">${escapeHtml(cliValue)}</div>
          <div class="info-card-sub">${escapeHtml(cliSub)}</div>
        </div>
        <div class="info-card">
          <div class="info-card-label">Git Status (Read-Only)</div>
          <div class="info-card-value">${escapeHtml(gitValue)}</div>
          <div class="info-card-sub">${escapeHtml(gitSub)}</div>
        </div>
      </div>

      <div class="section-heading">Imported by This Project (${(env.project_packages || []).length})</div>
      ${
        env.project_packages && env.project_packages.length
          ? env.project_packages
              .map(
                (p) => `
                <div class="pkg-row">
                  <div>
                    <div class="pkg-name">${escapeHtml(p.spec)}</div>
                    <div class="info-card-sub">${p.local_path ? escapeHtml(p.local_path) : "Will download from Typst Universe on compile"}</div>
                  </div>
                  <span class="ver-chip">${p.resolved ? "Cached locally" : "Remote"}</span>
                </div>`
              )
              .join("")
          : `<div class="empty-note" style="text-align:left;padding:6px 0">No <code>@preview/...</code> or <code>@local/...</code> packages imported in this project yet.</div>`
      }

      <div class="section-heading">Folders &amp; Paths</div>
      <table class="kv-table">
        <tr><td>Project Root</td><td><code>${escapeHtml(env.paths.project_root)}</code></td><td><button class="mini-btn" data-reveal-path="${escapeHtml(env.paths.project_root)}">Open</button></td></tr>
        <tr><td>Main Entry File</td><td><code>${escapeHtml(env.paths.main_file)}</code></td><td></td></tr>
        <tr><td>Images Folder</td><td><code>${escapeHtml(env.paths.images_dir)}</code></td><td><button class="mini-btn" data-reveal-target="images">Open</button></td></tr>
        <tr><td>Built PDF Output</td><td><code>${escapeHtml(env.paths.output_pdf)}</code></td><td><button class="mini-btn" data-reveal-target="pdf">Reveal</button></td></tr>
        <tr><td>Settings File</td><td><code>${escapeHtml(env.paths.settings_file)}</code></td><td></td></tr>
        <tr><td>Package Cache</td><td><code>${escapeHtml(env.paths.package_cache_dir || "None")}</code></td><td>${env.paths.package_cache_dir ? `<button class="mini-btn" data-reveal-path="${escapeHtml(env.paths.package_cache_dir)}">Open</button>` : ""}</td></tr>
        <tr><td>Local Packages</td><td><code>${escapeHtml(env.paths.package_data_dir || "None")}</code></td><td>${env.paths.package_data_dir ? `<button class="mini-btn" data-reveal-path="${escapeHtml(env.paths.package_data_dir)}">Open</button>` : ""}</td></tr>
      </table>
    `;

    $("envtab-overview").querySelectorAll("[data-reveal-path]").forEach((btn) => {
      btn.addEventListener("click", () => revealTarget("path", btn.dataset.revealPath));
    });
    $("envtab-overview").querySelectorAll("[data-reveal-target]").forEach((btn) => {
      btn.addEventListener("click", () => revealTarget(btn.dataset.revealTarget));
    });

    // Packages Tab
    const pkgPanel = $("envtab-packages");
    pkgPanel.innerHTML = `
      <input id="pkg-filter" class="pkg-filter-input" type="text" placeholder="Filter locally cached Typst packages (e.g. neurips, iclr, cetz, algo)…" />
      <div id="pkg-list"></div>
    `;
    const renderPkgList = (q = "") => {
      const ql = q.trim().toLowerCase();
      const filtered = (env.cached_packages || []).filter(
        (p) => !ql || p.name.toLowerCase().includes(ql) || p.namespace.toLowerCase().includes(ql)
      );
      const listEl = $("pkg-list");
      if (!filtered.length) {
        listEl.innerHTML = `<div class="empty-note">No matching cached packages found in standard Typst package directories.</div>`;
        return;
      }
      listEl.innerHTML = filtered
        .map((p) => {
          const latest = p.versions[p.versions.length - 1];
          const importLine = `#import "@${p.namespace}/${p.name}:${latest}": *`;
          return `
            <div class="pkg-row">
              <div>
                <div class="pkg-name">@${escapeHtml(p.namespace)}/${escapeHtml(p.name)}</div>
                <div class="pkg-versions">
                  ${p.versions.map((v) => `<span class="ver-chip">${escapeHtml(v)}</span>`).join("")}
                </div>
              </div>
              <button class="mini-btn mini-btn-accent" data-copy-import="${escapeHtml(importLine)}">Insert #import</button>
            </div>
          `;
        })
        .join("");
      listEl.querySelectorAll("[data-copy-import]").forEach((btn) => {
        btn.addEventListener("click", () => {
          editor.insertAtCursor(btn.dataset.copyImport + "\n");
          closeModal("modal-env");
          toast(`Inserted ${btn.dataset.copyImport}`);
        });
      });
    };
    renderPkgList();
    $("pkg-filter").addEventListener("input", (e) => renderPkgList(e.target.value));

    // Fonts Tab
    const fontPanel = $("envtab-fonts");
    fontPanel.innerHTML = `
      <p class="modal-subtitle" style="margin-bottom:10px">Loaded <strong>${env.fonts?.total_faces || 0}</strong> font faces across <strong>${(env.fonts?.families || []).length}</strong> families (system + embedded Typst + project fonts).</p>
      <input id="font-filter" class="pkg-filter-input" type="text" placeholder="Search font families (e.g. Libertinus, Times, Computer Modern, Inter)…" />
      <div id="font-chips" class="font-chips"></div>
    `;
    const renderFonts = (q = "") => {
      const ql = q.trim().toLowerCase();
      const fams = (env.fonts?.families || []).filter((f) => !ql || f.toLowerCase().includes(ql));
      $("font-chips").innerHTML = fams
        .map((f) => `<span class="font-chip">${escapeHtml(f)}</span>`)
        .join("");
    };
    renderFonts();
    $("font-filter").addEventListener("input", (e) => renderFonts(e.target.value));
  }

  // ==================== Settings Modal ====================
  function openSettingsModal() {
    const s = state.settings || {};
    const mainSel = $("set-main-file");
    mainSel.innerHTML = "";
    const typFiles = collectTypFiles(state.project?.files || []);
    if (!typFiles.includes(s.main_file) && s.main_file) typFiles.unshift(s.main_file);
    for (const f of typFiles) {
      const opt = document.createElement("option");
      opt.value = f;
      opt.textContent = f;
      if (f === s.main_file) opt.selected = true;
      mainSel.appendChild(opt);
    }
    $("set-output-pdf").value = s.output_pdf || "";
    $("set-images-dir").value = s.images_dir || "images";
    $("set-debounce").value = String(s.live_debounce_ms ?? 120);
    $("set-font-size").value = String(s.font_size ?? 14);
    $("set-theme").value = s.theme || "light";
    $("set-custom-fonts").value = (s.custom_font_paths || []).join("\n");
    $("set-cli-path").value = s.system_typst_path || "";
    $("set-follow-cursor").checked = s.follow_cursor !== false;
    $("set-word-wrap").checked = s.word_wrap !== false;
    $("set-auto-save").checked = Boolean(s.auto_save);
    $("set-auto-build").checked = Boolean(s.auto_build_on_save);
    openModal("modal-settings");
  }

  function collectTypFiles(entries, out = []) {
    for (const e of entries) {
      if (e.is_dir) collectTypFiles(e.children || [], out);
      else if (e.ext === "typ") out.push(e.path);
    }
    return out;
  }

  async function saveSettingsFromModal() {
    const customFonts = $("set-custom-fonts")
      .value.split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const next = {
      main_file: $("set-main-file").value || "main.typ",
      output_pdf: $("set-output-pdf").value.trim(),
      images_dir: $("set-images-dir").value.trim() || "images",
      live_debounce_ms: Math.max(40, Math.min(2000, Number($("set-debounce").value) || 120)),
      font_size: Math.max(11, Math.min(24, Number($("set-font-size").value) || 14)),
      theme: $("set-theme").value || "light",
      custom_font_paths: customFonts,
      system_typst_path: $("set-cli-path").value.trim(),
      follow_cursor: $("set-follow-cursor").checked,
      word_wrap: $("set-word-wrap").checked,
      auto_save: $("set-auto-save").checked,
      auto_build_on_save: $("set-auto-build").checked
    };
    try {
      const res = await api("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next)
      });
      state.settings = res.settings;
      applySettingsToUi(state.settings);
      if (res.compile) applyCompileResult(res.compile);
      renderFileTree(state.project.files);
      $("active-file-main-tag").classList.toggle("hidden", state.activeFile !== state.settings.main_file);
      closeModal("modal-settings");
      toast("Settings saved to .typlite.json");
      refreshEnvSummary();
    } catch (e) {
      toast(`Failed to save settings: ${e.message}`, "error");
    }
  }

  // ==================== Recent Projects & Dialogs ====================
  function renderRecentProjects(paths) {
    const host = $("recent-projects-list");
    host.innerHTML = "";
    if (!paths.length) {
      host.innerHTML = `<div class="empty-note" style="padding:6px 10px;text-align:left">No recent projects</div>`;
      return;
    }
    for (const p of paths) {
      const btn = document.createElement("button");
      btn.className = "menu-item";
      const base = p.split(/[\\/]/).filter(Boolean).pop() || p;
      btn.innerHTML = `<div><div>${escapeHtml(base)}</div><span class="recent-sub">${escapeHtml(p)}</span></div>`;
      btn.addEventListener("click", async () => {
        closeAllDropdowns();
        try {
          const data = await api("/api/project/open", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: p })
          });
          await loadProjectData(data.project, data.compile);
          refreshEnvSummary();
        } catch (e) {
          toast(`Could not open project: ${e.message}`, "error");
        }
      });
      host.appendChild(btn);
    }
  }

  async function revealTarget(target, path = null) {
    try {
      await api("/api/reveal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target, path })
      });
    } catch (e) {
      toast(e.message, "warn");
    }
  }

  // ==================== Find & Replace ====================
  function bindFindReplace() {
    $("btn-find").addEventListener("click", () => openFindBar(false));
    $("btn-find-close").addEventListener("click", closeFindBar);
    $("find-input").addEventListener("input", runSearch);
    $("find-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        stepSearch(e.shiftKey ? -1 : 1);
      } else if (e.key === "Escape") {
        closeFindBar();
      }
    });
    $("btn-find-next").addEventListener("click", () => stepSearch(1));
    $("btn-find-prev").addEventListener("click", () => stepSearch(-1));
    $("btn-find-case").addEventListener("click", () => {
      state.searchCase = !state.searchCase;
      $("btn-find-case").classList.toggle("active", state.searchCase);
      runSearch();
    });
    $("btn-replace-one").addEventListener("click", replaceOne);
    $("btn-replace-all").addEventListener("click", replaceAll);
  }

  function openFindBar(focusReplace) {
    $("find-bar").classList.remove("hidden");
    const target = focusReplace ? $("replace-input") : $("find-input");
    target.focus();
    target.select();
    runSearch();
  }

  function closeFindBar() {
    $("find-bar").classList.add("hidden");
    state.searchMatches = [];
    state.searchIdx = -1;
    editor.setSearchMatches([], -1);
    editor.textarea.focus();
  }

  function runSearch() {
    const query = $("find-input").value;
    if (!query) {
      state.searchMatches = [];
      state.searchIdx = -1;
      $("find-count").textContent = "0 / 0";
      editor.setSearchMatches([], -1);
      return;
    }
    const text = editor.getValue();
    const hay = state.searchCase ? text : text.toLowerCase();
    const needle = state.searchCase ? query : query.toLowerCase();
    const matches = [];
    let pos = 0;
    while ((pos = hay.indexOf(needle, pos)) !== -1) {
      matches.push({ start: pos, end: pos + needle.length });
      pos += Math.max(1, needle.length);
    }
    state.searchMatches = matches;
    state.searchIdx = matches.length ? 0 : -1;
    $("find-count").textContent = matches.length ? `1 / ${matches.length}` : "0 / 0";
    editor.setSearchMatches(matches, state.searchIdx);
  }

  function stepSearch(delta) {
    if (!state.searchMatches.length) return;
    state.searchIdx = (state.searchIdx + delta + state.searchMatches.length) % state.searchMatches.length;
    $("find-count").textContent = `${state.searchIdx + 1} / ${state.searchMatches.length}`;
    const m = state.searchMatches[state.searchIdx];
    editor.setSearchMatches(state.searchMatches, state.searchIdx);
    editor.jumpToOffset(m.start, false);
  }

  function replaceOne() {
    if (state.searchIdx < 0 || !state.searchMatches[state.searchIdx]) return;
    const m = state.searchMatches[state.searchIdx];
    const rep = $("replace-input").value;
    editor._execInsert(rep, m.start, m.end);
    runSearch();
  }

  function replaceAll() {
    const query = $("find-input").value;
    if (!query || !state.searchMatches.length) return;
    const rep = $("replace-input").value;
    const text = editor.getValue();
    let next = "";
    let last = 0;
    for (const m of state.searchMatches) {
      next += text.slice(last, m.start) + rep;
      last = m.end;
    }
    next += text.slice(last);
    editor._execInsert(next, 0, text.length);
    toast(`Replaced ${state.searchMatches.length} occurrence(s)`);
    runSearch();
  }

  // ==================== Event Wiring ====================
  function openModal(id) {
    $(id).classList.remove("hidden");
  }

  function closeModal(id) {
    $(id).classList.add("hidden");
  }

  function closeAllDropdowns() {
    document.querySelectorAll(".dropdown.open").forEach((d) => d.classList.remove("open"));
  }

  function bindToolbarAndModals() {
    // Sidebar toggle & tabs
    $("btn-toggle-sidebar").addEventListener("click", () => {
      $("sidebar").classList.toggle("collapsed");
      $("resizer-left").classList.toggle("hidden", $("sidebar").classList.contains("collapsed"));
      setTimeout(resizeAllPageCards, 20);
    });
    document.querySelectorAll(".sidebar-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchSidebarTab(btn.dataset.tab));
    });

    // Dropdown toggles
    $("btn-project-menu").addEventListener("click", (e) => {
      e.stopPropagation();
      const dd = $("project-dropdown");
      const wasOpen = dd.classList.contains("open");
      closeAllDropdowns();
      if (!wasOpen) dd.classList.add("open");
    });
    $("btn-build-menu").addEventListener("click", (e) => {
      e.stopPropagation();
      const dd = $("build-dropdown");
      const wasOpen = dd.classList.contains("open");
      closeAllDropdowns();
      if (!wasOpen) dd.classList.add("open");
    });
    document.addEventListener("click", () => closeAllDropdowns());

    // Project menu actions
    $("menu-open-folder").addEventListener("click", async () => {
      closeAllDropdowns();
      try {
        const res = await api("/api/dialog/open-folder", { method: "POST" });
        if (!res.cancelled && res.project) {
          await loadProjectData(res.project, res.compile);
          refreshEnvSummary();
        }
      } catch (e) {
        toast(`Open folder failed: ${e.message}`, "error");
      }
    });
    $("menu-new-project").addEventListener("click", () => {
      closeAllDropdowns();
      openModal("modal-new-project");
    });
    $("menu-reveal-project").addEventListener("click", () => {
      closeAllDropdowns();
      revealTarget("project");
    });

    // Template card toggle in New Project modal
    document.querySelectorAll(".template-card").forEach((card) => {
      card.addEventListener("click", () => {
        document.querySelectorAll(".template-card").forEach((c) => c.classList.remove("active"));
        card.classList.add("active");
        card.querySelector("input").checked = true;
      });
    });

    $("btn-create-project-confirm").addEventListener("click", async () => {
      const name = $("new-proj-name").value.trim();
      const tpl = document.querySelector('input[name="new-proj-tpl"]:checked')?.value || "icml";
      if (!name) {
        toast("Please enter a project folder name", "warn");
        return;
      }
      try {
        const res = await api("/api/dialog/new-project", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, template: tpl })
        });
        if (!res.cancelled && res.project) {
          closeModal("modal-new-project");
          await loadProjectData(res.project, res.compile);
          refreshEnvSummary();
          toast(`Created ${tpl.toUpperCase()} project "${name}"`);
        }
      } catch (e) {
        toast(`Create project failed: ${e.message}`, "error");
      }
    });

    // Save & Build buttons
    $("btn-save").addEventListener("click", () => saveActiveFile(false));
    $("btn-build").addEventListener("click", () => buildPdf(false));
    $("menu-build-embedded").addEventListener("click", () => { closeAllDropdowns(); buildPdf(false); });
    $("menu-build-cli").addEventListener("click", () => { closeAllDropdowns(); buildPdf(true); });
    $("menu-open-pdf").addEventListener("click", () => { closeAllDropdowns(); revealTarget("open_pdf"); });
    $("menu-reveal-pdf").addEventListener("click", () => { closeAllDropdowns(); revealTarget("pdf"); });

    // Environment modal
    $("btn-env").addEventListener("click", async () => {
      openModal("modal-env");
      await refreshEnvSummary();
    });
    $("btn-refresh-env").addEventListener("click", refreshEnvSummary);
    document.querySelectorAll(".modal-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        document.querySelectorAll(".modal-tab").forEach((t) => t.classList.remove("active"));
        document.querySelectorAll(".env-tab-panel").forEach((p) => p.classList.remove("active"));
        tab.classList.add("active");
        $(`envtab-${tab.dataset.envtab}`).classList.add("active");
      });
    });

    // Settings & Theme
    $("btn-settings").addEventListener("click", openSettingsModal);
    $("btn-save-settings").addEventListener("click", saveSettingsFromModal);
    $("btn-theme").addEventListener("click", async () => {
      if (!state.settings) return;
      const nextTheme = state.settings.theme === "dark" ? "light" : "dark";
      state.settings.theme = nextTheme;
      applySettingsToUi(state.settings);
      await api("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(state.settings)
      }).catch(() => {});
    });

    // Modal close buttons & backdrop clicks
    document.querySelectorAll(".modal-close").forEach((btn) => {
      btn.addEventListener("click", () => closeModal(btn.dataset.close));
    });
    document.querySelectorAll(".modal-backdrop").forEach((bd) => {
      bd.addEventListener("click", (e) => {
        if (e.target === bd) bd.classList.add("hidden");
      });
    });

    // Sidebar file & image buttons
    $("btn-new-file").addEventListener("click", () => promptCreateFile(false));
    $("btn-new-folder").addEventListener("click", () => promptCreateFile(true));
    $("btn-refresh-tree").addEventListener("click", async () => {
      const data = await api("/api/project");
      state.project.files = data.project.files;
      state.project.images = data.project.images;
      renderFileTree(data.project.files);
      renderImagesGrid(data.project.images, true);
      const comp = await api("/api/compile", { method: "POST" });
      applyCompileResult(comp);
      toast("Refreshed project & recompiled", "info", 1600);
    });

    $("btn-add-images").addEventListener("click", async () => {
      try {
        const res = await api("/api/dialog/add-images", { method: "POST" });
        if (!res.cancelled) {
          state.project.files = res.files;
          state.project.images = res.images;
          renderFileTree(res.files);
          renderImagesGrid(res.images, true);
          toast(`Added ${res.copied.length} image(s)`);
        }
      } catch (e) {
        toast(`Add images failed: ${e.message}`, "error");
      }
    });
    $("btn-reveal-images").addEventListener("click", () => revealTarget("images"));

    // Drag & drop images into Images dropzone
    const dz = $("image-dropzone");
    dz.addEventListener("dragover", (e) => {
      e.preventDefault();
      dz.classList.add("dragover");
    });
    dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
    dz.addEventListener("drop", (e) => {
      e.preventDefault();
      dz.classList.remove("dragover");
      if (e.dataTransfer?.files?.length) {
        uploadImageFiles(e.dataTransfer.files);
      }
    });

    // Editor controls
    $("btn-wrap").addEventListener("click", () => {
      const next = !editor.wordWrap;
      editor.setWordWrap(next);
      $("btn-wrap").classList.toggle("active", next);
      if (state.settings) state.settings.word_wrap = next;
    });
    $("btn-jump-preview").addEventListener("click", () => {
      if (state.activeFile) {
        jumpSourceToPreview(state.activeFile, editor.getCursorOffset());
      }
    });

    // External-edit banner buttons
    $("btn-reload-disk").addEventListener("click", async () => {
      const p = state.activeFile;
      if (!p) return;
      const fresh = await api(`/api/file?path=${encodeURIComponent(p)}`);
      const buf = state.buffers.get(p);
      if (buf) {
        buf.content = fresh.content;
        buf.savedContent = fresh.content;
        buf.dirty = false;
        buf.externalChanged = false;
      }
      editor.setValue(fresh.content, fileExt(p), true);
      $("external-banner").classList.add("hidden");
      updateSaveButton();
      renderEditorTabs();
    });
    $("btn-keep-local").addEventListener("click", () => {
      const buf = state.activeFile ? state.buffers.get(state.activeFile) : null;
      if (buf) buf.externalChanged = false;
      $("external-banner").classList.add("hidden");
    });

    // Diagnostics drawer toggles
    const toggleProblems = () => $("problems-drawer").classList.toggle("hidden");
    $("btn-toggle-problems").addEventListener("click", toggleProblems);
    $("compile-status").addEventListener("click", () => {
      $("problems-drawer").classList.remove("hidden");
    });
    $("btn-close-problems").addEventListener("click", () => {
      $("problems-drawer").classList.add("hidden");
    });
  }

  function bindPreviewEvents() {
    $("btn-page-prev").addEventListener("click", () => {
      const cur = parseInt($("page-indicator").textContent, 10) || 1;
      jumpToPageIndex(cur - 2);
    });
    $("btn-page-next").addEventListener("click", () => {
      const cur = parseInt($("page-indicator").textContent, 10) || 1;
      jumpToPageIndex(cur);
    });
    $("btn-zoom-in").addEventListener("click", () => adjustZoom(0.15));
    $("btn-zoom-out").addEventListener("click", () => adjustZoom(-0.15));
    $("btn-zoom-fit").addEventListener("click", () => {
      state.zoomMode = "fit";
      resizeAllPageCards();
    });
    $("btn-sync-toggle").addEventListener("click", () => {
      state.syncCursor = !state.syncCursor;
      $("btn-sync-toggle").classList.toggle("active", state.syncCursor);
      if (state.settings) state.settings.follow_cursor = state.syncCursor;
    });
    $("mode-vector").addEventListener("click", () => setPreviewMode("vector"));
    $("mode-pdf").addEventListener("click", () => setPreviewMode("pdf"));

    $("preview-scroll").addEventListener("scroll", updateVisiblePageIndicator, { passive: true });
    $("preview-scroll").addEventListener(
      "wheel",
      (e) => {
        if (e.ctrlKey) {
          e.preventDefault();
          adjustZoom(e.deltaY < 0 ? 0.1 : -0.1);
        }
      },
      { passive: false }
    );

    new ResizeObserver(() => {
      if (state.zoomMode === "fit") resizeAllPageCards();
    }).observe($("preview-scroll"));
  }

  function adjustZoom(delta) {
    if (state.zoomMode === "fit") {
      const first = state.pages[0];
      if (first) {
        const curW = computePageDisplayWidth(first);
        state.zoomScale = curW / (first.width_pt * (96 / 72));
      } else {
        state.zoomScale = 1.0;
      }
      state.zoomMode = "manual";
    }
    state.zoomScale = Math.max(0.45, Math.min(3.0, state.zoomScale + delta));
    resizeAllPageCards();
  }

  function bindResizers() {
    const setupDrag = (resizer, onMove) => {
      resizer.addEventListener("mousedown", (e) => {
        e.preventDefault();
        resizer.classList.add("dragging");
        const move = (ev) => onMove(ev);
        const up = () => {
          resizer.classList.remove("dragging");
          window.removeEventListener("mousemove", move);
          window.removeEventListener("mouseup", up);
        };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
      });
    };

    setupDrag($("resizer-left"), (e) => {
      const w = Math.max(170, Math.min(420, e.clientX));
      $("sidebar").style.width = `${w}px`;
      if (state.zoomMode === "fit") resizeAllPageCards();
    });

    setupDrag($("resizer-main"), (e) => {
      const sidebar = $("sidebar");
      const sidebarW = sidebar.classList.contains("collapsed") ? 0 : sidebar.offsetWidth + 4;
      const avail = window.innerWidth - sidebarW - 4;
      const editorW = Math.max(280, Math.min(avail - 280, e.clientX - sidebarW));
      const pct = (editorW / avail) * 100;
      $("editor-pane").style.flex = `0 0 ${pct}%`;
      $("preview-pane").style.flex = `1 1 auto`;
      if (state.zoomMode === "fit") resizeAllPageCards();
    });
  }

  function bindKeyboardShortcuts() {
    window.addEventListener("keydown", (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const k = e.key.toLowerCase();
      if (k === "s") {
        e.preventDefault();
        saveActiveFile(false);
      } else if (k === "b") {
        e.preventDefault();
        buildPdf(false);
      } else if (k === "j") {
        e.preventDefault();
        if (state.activeFile) {
          jumpSourceToPreview(state.activeFile, editor.getCursorOffset());
        }
      } else if (k === "f") {
        e.preventDefault();
        openFindBar(false);
      } else if (k === "h") {
        e.preventDefault();
        openFindBar(true);
      } else if (e.key === "\\") {
        e.preventDefault();
        $("btn-toggle-sidebar").click();
      } else if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        adjustZoom(0.15);
      } else if (e.key === "-") {
        e.preventDefault();
        adjustZoom(-0.15);
      } else if (e.key === "0") {
        e.preventDefault();
        state.zoomMode = "fit";
        resizeAllPageCards();
      }
    });
  }

  init();
})();
