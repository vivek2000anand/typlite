use crate::project::{normalize_rel_path, ProjectSettings};
use chrono::{Datelike, Local, Timelike};
use ecow::EcoString;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::hash::{Hash, Hasher};
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Sender};
use std::sync::Mutex;
use std::thread;
use std::time::Instant;
use tokio::sync::oneshot;

use typst::diag::{FileError, FileResult, Severity, SourceDiagnostic};
use typst::foundations::{Bytes, Datetime, Duration};
use typst::introspection::PagedPosition;
use typst::layout::{Abs, Point};
use typst_layout::PagedDocument;
use typst::syntax::{
    DiagSpanKind, FileId, RootedPath, Source, SyntaxKind, SyntaxNode, VirtualPath, VirtualRoot,
};
use typst::text::{Font, FontBook};
use typst::utils::LazyHash;
use typst::{Library, LibraryExt, World};
use typst_ide::{CompletionKind, IdeWorld, Jump};
use typst_kit::downloader::SystemDownloader;
use typst_kit::files::FsRoot;
use typst_kit::fonts::FontStore;
use typst_kit::packages::SystemPackages;
use typst_pdf::PdfOptions;
use typst_svg::SvgOptions;

#[derive(Debug, Clone, Serialize)]
pub struct PageMeta {
    pub index: usize,
    pub width_pt: f64,
    pub height_pt: f64,
    pub hash: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiagnosticItem {
    pub severity: String, // "error" | "warning"
    pub file: Option<String>,
    pub package: Option<String>,
    pub message: String,
    pub hints: Vec<String>,
    pub line: usize,       // 1-indexed
    pub col: usize,        // 1-indexed
    pub end_line: usize,   // 1-indexed
    pub end_col: usize,    // 1-indexed
    pub start_utf16: usize,
    pub end_utf16: usize,
    pub trace: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OutlineItem {
    pub level: usize,
    pub title: String,
    pub file: String,
    pub line: usize,
    pub offset_utf16: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct CompileResult {
    pub ok: bool,
    pub duration_ms: u64,
    pub page_count: usize,
    pub pages: Vec<PageMeta>,
    pub diagnostics: Vec<DiagnosticItem>,
    pub outline: Vec<OutlineItem>,
    pub used_packages: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BuildResult {
    pub ok: bool,
    pub output_path: String,
    pub size_bytes: u64,
    pub page_count: usize,
    pub duration_ms: u64,
    pub method: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PreviewTarget {
    pub page: usize, // 0-indexed
    pub x_pt: f64,
    pub y_pt: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct SourceJumpResult {
    pub kind: String, // "file" | "package" | "url" | "position" | "none"
    pub file: Option<String>,
    pub package: Option<String>,
    pub line: Option<usize>,
    pub col: Option<usize>,
    pub offset_utf16: Option<usize>,
    pub url: Option<String>,
    pub target: Option<PreviewTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompletionItem {
    pub kind: String,
    pub label: String,
    pub apply: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CompletionResponse {
    pub replace_start_utf16: usize,
    pub items: Vec<CompletionItem>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FontSummary {
    pub total_faces: usize,
    pub families: Vec<String>,
}

enum CompilerCmd {
    SetProject {
        root: PathBuf,
        main_file: String,
        custom_font_paths: Vec<String>,
        reply: oneshot::Sender<CompileResult>,
    },
    UpdateBuffer {
        rel_path: String,
        content: String,
        compile: bool,
        reply: oneshot::Sender<Option<CompileResult>>,
    },
    ClearBuffer {
        rel_path: String,
        reply: oneshot::Sender<()>,
    },
    Compile {
        main_file: Option<String>,
        invalidate_disk: bool,
        reply: oneshot::Sender<CompileResult>,
    },
    GetPageSvg {
        index: usize,
        expected_hash: Option<String>,
        reply: oneshot::Sender<Option<(String, String)>>, // (svg, hash)
    },
    BuildPdf {
        output_rel: String,
        reply: oneshot::Sender<BuildResult>,
    },
    GetLatestPdfBytes {
        reply: oneshot::Sender<Result<Vec<u8>, String>>,
    },
    JumpToPreview {
        rel_path: String,
        offset_utf16: usize,
        reply: oneshot::Sender<Vec<PreviewTarget>>,
    },
    JumpToSource {
        page: usize,
        x_pt: f64,
        y_pt: f64,
        reply: oneshot::Sender<SourceJumpResult>,
    },
    Complete {
        rel_path: String,
        offset_utf16: usize,
        explicit: bool,
        content: Option<String>,
        reply: oneshot::Sender<Option<CompletionResponse>>,
    },
    GetFonts {
        reply: oneshot::Sender<FontSummary>,
    },
    GetUsedPackages {
        reply: oneshot::Sender<Vec<String>>,
    },
    ReloadFonts {
        custom_font_paths: Vec<String>,
        reply: oneshot::Sender<FontSummary>,
    },
}

#[cfg(windows)]
fn lower_current_thread_priority() {
    const THREAD_PRIORITY_BELOW_NORMAL: i32 = -1;
    unsafe extern "system" {
        fn GetCurrentThread() -> isize;
        fn SetThreadPriority(thread: isize, priority: i32) -> i32;
    }
    unsafe {
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    }
}

#[cfg(not(windows))]
fn lower_current_thread_priority() {}

/// Thread-safe handle to the background Typst compiler worker (64 MiB stack).
#[derive(Clone)]
pub struct TypstEngine {
    tx: Sender<CompilerCmd>,
}

impl TypstEngine {
    pub fn spawn(root: PathBuf, settings: &ProjectSettings) -> Self {
        let (tx, rx) = mpsc::channel::<CompilerCmd>();
        let main_file = settings.main_file.clone();
        let custom_fonts = settings.custom_font_paths.clone();

        thread::Builder::new()
            .name("typst-compiler".to_string())
            .stack_size(64 * 1024 * 1024)
            .spawn(move || {
                lower_current_thread_priority();
                let mut worker = CompilerWorker::new(root, main_file, custom_fonts);
                let mut pending: std::collections::VecDeque<CompilerCmd> =
                    std::collections::VecDeque::new();
                loop {
                    let cmd = match pending.pop_front() {
                        Some(c) => c,
                        None => match rx.recv() {
                            Ok(c) => c,
                            Err(_) => break,
                        },
                    };
                    // Drain queued commands so bursts of UpdateBuffer coalesce into one compile
                    // and aborted client requests (SVG/jump/autocomplete) are dropped immediately.
                    while let Ok(more) = rx.try_recv() {
                        pending.push_back(more);
                    }
                    pending.retain(|c| !c.is_cancelled());
                    if cmd.is_cancelled() {
                        continue;
                    }
                    if let CompilerCmd::UpdateBuffer {
                        rel_path,
                        content,
                        compile,
                        reply,
                    } = cmd
                    {
                        worker.world.set_overlay(&rel_path, content);
                        let mut want_compile = compile;
                        let mut last_reply = reply;
                        while let Some(CompilerCmd::UpdateBuffer { .. }) = pending.front() {
                            if let Some(CompilerCmd::UpdateBuffer {
                                rel_path: next_path,
                                content: next_content,
                                compile: next_compile,
                                reply: next_reply,
                            }) = pending.pop_front()
                            {
                                // Superseded intermediate update: drop its compile and reply None.
                                let _ = last_reply.send(None);
                                worker.world.set_overlay(&next_path, next_content);
                                want_compile = want_compile || next_compile;
                                last_reply = next_reply;
                            }
                        }
                        let res = if want_compile && !last_reply.is_closed() {
                            Some(worker.do_compile(false))
                        } else {
                            None
                        };
                        let _ = last_reply.send(res);
                    } else {
                        worker.handle(cmd);
                    }
                }
            })
            .expect("failed to spawn Typst compiler worker thread");

        Self { tx }
    }

    pub async fn set_project(
        &self,
        root: PathBuf,
        main_file: String,
        custom_font_paths: Vec<String>,
    ) -> CompileResult {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(CompilerCmd::SetProject {
            root,
            main_file,
            custom_font_paths,
            reply,
        });
        rx.await.unwrap_or_else(|_| empty_error("Compiler thread stopped"))
    }

    pub async fn update_buffer(
        &self,
        rel_path: String,
        content: String,
        compile: bool,
    ) -> Option<CompileResult> {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(CompilerCmd::UpdateBuffer {
            rel_path,
            content,
            compile,
            reply,
        });
        rx.await.ok().flatten()
    }

    pub async fn clear_buffer(&self, rel_path: String) {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(CompilerCmd::ClearBuffer { rel_path, reply });
        let _ = rx.await;
    }

    pub async fn compile(&self, main_file: Option<String>, invalidate_disk: bool) -> CompileResult {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(CompilerCmd::Compile {
            main_file,
            invalidate_disk,
            reply,
        });
        rx.await.unwrap_or_else(|_| empty_error("Compiler thread stopped"))
    }

    pub async fn get_page_svg(
        &self,
        index: usize,
        expected_hash: Option<String>,
    ) -> Option<(String, String)> {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(CompilerCmd::GetPageSvg {
            index,
            expected_hash,
            reply,
        });
        rx.await.ok().flatten()
    }

    pub async fn build_pdf(&self, output_rel: String) -> BuildResult {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(CompilerCmd::BuildPdf { output_rel, reply });
        rx.await.unwrap_or_else(|_| BuildResult {
            ok: false,
            output_path: String::new(),
            size_bytes: 0,
            page_count: 0,
            duration_ms: 0,
            method: "embedded".to_string(),
            error: Some("Compiler thread stopped".to_string()),
        })
    }

    pub async fn latest_pdf_bytes(&self) -> Result<Vec<u8>, String> {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(CompilerCmd::GetLatestPdfBytes { reply });
        rx.await.unwrap_or_else(|_| Err("Compiler thread stopped".to_string()))
    }

    pub async fn jump_to_preview(&self, rel_path: String, offset_utf16: usize) -> Vec<PreviewTarget> {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(CompilerCmd::JumpToPreview {
            rel_path,
            offset_utf16,
            reply,
        });
        rx.await.unwrap_or_default()
    }

    pub async fn jump_to_source(&self, page: usize, x_pt: f64, y_pt: f64) -> SourceJumpResult {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(CompilerCmd::JumpToSource {
            page,
            x_pt,
            y_pt,
            reply,
        });
        rx.await.unwrap_or_else(|_| SourceJumpResult::none())
    }

    pub async fn complete(
        &self,
        rel_path: String,
        offset_utf16: usize,
        explicit: bool,
        content: Option<String>,
    ) -> Option<CompletionResponse> {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(CompilerCmd::Complete {
            rel_path,
            offset_utf16,
            explicit,
            content,
            reply,
        });
        rx.await.ok().flatten()
    }

    pub async fn get_fonts(&self) -> FontSummary {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(CompilerCmd::GetFonts { reply });
        rx.await.unwrap_or(FontSummary {
            total_faces: 0,
            families: Vec::new(),
        })
    }

    pub async fn get_used_packages(&self) -> Vec<String> {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(CompilerCmd::GetUsedPackages { reply });
        rx.await.unwrap_or_default()
    }

    pub async fn reload_fonts(&self, custom_font_paths: Vec<String>) -> FontSummary {
        let (reply, rx) = oneshot::channel();
        let _ = self.tx.send(CompilerCmd::ReloadFonts {
            custom_font_paths,
            reply,
        });
        rx.await.unwrap_or(FontSummary {
            total_faces: 0,
            families: Vec::new(),
        })
    }
}

impl CompilerCmd {
    fn is_cancelled(&self) -> bool {
        match self {
            CompilerCmd::GetPageSvg { reply, .. } => reply.is_closed(),
            CompilerCmd::JumpToPreview { reply, .. } => reply.is_closed(),
            CompilerCmd::Complete { reply, .. } => reply.is_closed(),
            _ => false,
        }
    }
}

impl SourceJumpResult {
    fn none() -> Self {
        Self {
            kind: "none".to_string(),
            file: None,
            package: None,
            line: None,
            col: None,
            offset_utf16: None,
            url: None,
            target: None,
        }
    }
}

fn empty_error(msg: &str) -> CompileResult {
    CompileResult {
        ok: false,
        duration_ms: 0,
        page_count: 0,
        pages: Vec::new(),
        diagnostics: vec![DiagnosticItem {
            severity: "error".to_string(),
            file: None,
            package: None,
            message: msg.to_string(),
            hints: Vec::new(),
            line: 1,
            col: 1,
            end_line: 1,
            end_col: 1,
            start_utf16: 0,
            end_utf16: 0,
            trace: Vec::new(),
        }],
        outline: Vec::new(),
        used_packages: Vec::new(),
    }
}

struct PageSummary {
    hash: String,
    width_pt: f64,
    height_pt: f64,
}

struct CompilerWorker {
    world: LocalWorld,
    last_doc: Option<PagedDocument>,
    pages: Vec<PageSummary>,
    svg_cache: HashMap<String, String>,
    last_pdf_dirty: bool,
    last_pdf_bytes: Option<Vec<u8>>,
}

impl CompilerWorker {
    fn new(root: PathBuf, main_file: String, custom_font_paths: Vec<String>) -> Self {
        let world = LocalWorld::new(root, main_file, &custom_font_paths);
        Self {
            world,
            last_doc: None,
            pages: Vec::new(),
            svg_cache: HashMap::new(),
            last_pdf_dirty: true,
            last_pdf_bytes: None,
        }
    }

    fn handle(&mut self, cmd: CompilerCmd) {
        match cmd {
            CompilerCmd::SetProject {
                root,
                main_file,
                custom_font_paths,
                reply,
            } => {
                self.world.switch_project(root, main_file, &custom_font_paths);
                self.last_doc = None;
                self.pages.clear();
                self.svg_cache.clear();
                self.last_pdf_bytes = None;
                self.last_pdf_dirty = true;
                let res = self.do_compile(false);
                let _ = reply.send(res);
            }
            CompilerCmd::UpdateBuffer {
                rel_path,
                content,
                compile,
                reply,
            } => {
                self.world.set_overlay(&rel_path, content);
                let res = if compile {
                    Some(self.do_compile(false))
                } else {
                    None
                };
                let _ = reply.send(res);
            }
            CompilerCmd::ClearBuffer { rel_path, reply } => {
                self.world.clear_overlay(&rel_path);
                let _ = reply.send(());
            }
            CompilerCmd::Compile {
                main_file,
                invalidate_disk,
                reply,
            } => {
                if let Some(mf) = main_file {
                    self.world.set_main_file(&mf);
                }
                let res = self.do_compile(invalidate_disk);
                let _ = reply.send(res);
            }
            CompilerCmd::GetPageSvg {
                index,
                expected_hash,
                reply,
            } => {
                if reply.is_closed() {
                    return;
                }
                let res = self.get_or_render_page_svg(index, expected_hash.as_deref());
                let _ = reply.send(res);
            }
            CompilerCmd::BuildPdf { output_rel, reply } => {
                let res = self.do_build_pdf(&output_rel);
                let _ = reply.send(res);
            }
            CompilerCmd::GetLatestPdfBytes { reply } => {
                let res = self.ensure_pdf_bytes();
                let _ = reply.send(res);
            }
            CompilerCmd::JumpToPreview {
                rel_path,
                offset_utf16,
                reply,
            } => {
                if reply.is_closed() {
                    return;
                }
                let targets = self.do_jump_to_preview(&rel_path, offset_utf16);
                let _ = reply.send(targets);
            }
            CompilerCmd::JumpToSource {
                page,
                x_pt,
                y_pt,
                reply,
            } => {
                let res = self.do_jump_to_source(page, x_pt, y_pt);
                let _ = reply.send(res);
            }
            CompilerCmd::Complete {
                rel_path,
                offset_utf16,
                explicit,
                content,
                reply,
            } => {
                if reply.is_closed() {
                    return;
                }
                if let Some(text) = content {
                    self.world.set_overlay(&rel_path, text);
                }
                let res = self.do_complete(&rel_path, offset_utf16, explicit);
                let _ = reply.send(res);
            }
            CompilerCmd::GetFonts { reply } => {
                let _ = reply.send(self.world.font_summary());
            }
            CompilerCmd::GetUsedPackages { reply } => {
                let _ = reply.send(self.world.used_packages_list());
            }
            CompilerCmd::ReloadFonts {
                custom_font_paths,
                reply,
            } => {
                self.world.reload_fonts(&custom_font_paths);
                let _ = reply.send(self.world.font_summary());
            }
        }
    }

    fn do_compile(&mut self, invalidate_disk: bool) -> CompileResult {
        let start = Instant::now();
        if invalidate_disk {
            self.world.invalidate_disk_caches();
        }
        self.world.reset_compile_tracking();
        comemo::evict(15);

        let warned = typst::compile::<PagedDocument>(&self.world);
        let mut diagnostics = Vec::new();

        for w in &warned.warnings {
            diagnostics.push(self.world.format_diagnostic(w));
        }

        let ok = match warned.output {
            Ok(doc) => {
                // Hash each page frame cheaply in-memory; defer SVG serialization until a page
                // is actually requested by the viewport (saves rendering all off-screen pages).
                let mut new_pages = Vec::with_capacity(doc.pages().len());
                let mut active_hashes = HashSet::with_capacity(doc.pages().len());
                for page in doc.pages() {
                    let hash = hash_page_frame(page);
                    active_hashes.insert(hash.clone());
                    new_pages.push(PageSummary {
                        hash,
                        width_pt: page.frame.width().to_pt(),
                        height_pt: page.frame.height().to_pt(),
                    });
                }
                // Evict stale SVGs if cache grows large, keeping all active document pages warm.
                if self.svg_cache.len() > 128 {
                    self.svg_cache.retain(|h, _| active_hashes.contains(h));
                }
                self.pages = new_pages;
                self.last_doc = Some(doc);
                self.last_pdf_dirty = true;
                true
            }
            Err(errors) => {
                for err in &errors {
                    diagnostics.push(self.world.format_diagnostic(err));
                }
                false
            }
        };

        let pages_meta: Vec<PageMeta> = self
            .pages
            .iter()
            .enumerate()
            .map(|(index, p)| PageMeta {
                index,
                width_pt: p.width_pt,
                height_pt: p.height_pt,
                hash: p.hash.clone(),
            })
            .collect();

        let outline = self.world.extract_outline();
        let used_packages = self.world.used_packages_list();
        let duration_ms = start.elapsed().as_millis() as u64;

        CompileResult {
            ok,
            duration_ms,
            page_count: pages_meta.len(),
            pages: pages_meta,
            diagnostics,
            outline,
            used_packages,
        }
    }

    fn get_or_render_page_svg(
        &mut self,
        index: usize,
        expected_hash: Option<&str>,
    ) -> Option<(String, String)> {
        let hash = self.pages.get(index)?.hash.clone();
        if let Some(exp) = expected_hash {
            if !exp.is_empty() && exp != hash {
                return None;
            }
        }
        if let Some(svg) = self.svg_cache.get(&hash) {
            return Some((svg.clone(), hash));
        }
        let page = self.last_doc.as_ref()?.pages().get(index)?;
        let svg = typst_svg::svg(page, &SvgOptions::default());
        self.svg_cache.insert(hash.clone(), svg.clone());
        Some((svg, hash))
    }

    fn ensure_pdf_bytes(&mut self) -> Result<Vec<u8>, String> {
        if !self.last_pdf_dirty {
            if let Some(ref bytes) = self.last_pdf_bytes {
                return Ok(bytes.clone());
            }
        }
        if self.last_doc.is_none() {
            let res = self.do_compile(false);
            if !res.ok {
                let first_err = res
                    .diagnostics
                    .first()
                    .map(|d| d.message.clone())
                    .unwrap_or_else(|| "Compilation failed".to_string());
                return Err(first_err);
            }
        }
        let doc = self
            .last_doc
            .as_ref()
            .ok_or_else(|| "No compiled document available".to_string())?;
        let pdf_bytes = typst_pdf::pdf(doc, &PdfOptions::default()).map_err(|errs| {
            errs.iter()
                .map(|e| e.message.to_string())
                .collect::<Vec<_>>()
                .join("; ")
        })?;
        self.last_pdf_bytes = Some(pdf_bytes.clone());
        self.last_pdf_dirty = false;
        Ok(pdf_bytes)
    }

    fn do_build_pdf(&mut self, output_rel: &str) -> BuildResult {
        let start = Instant::now();
        // Fresh compile to ensure latest disk + overlays are built
        let compile_res = self.do_compile(false);
        if !compile_res.ok {
            let err_msg = compile_res
                .diagnostics
                .iter()
                .find(|d| d.severity == "error")
                .map(|d| d.message.clone())
                .unwrap_or_else(|| "Compilation failed".to_string());
            return BuildResult {
                ok: false,
                output_path: output_rel.to_string(),
                size_bytes: 0,
                page_count: 0,
                duration_ms: start.elapsed().as_millis() as u64,
                method: "embedded".to_string(),
                error: Some(err_msg),
            };
        }

        match self.ensure_pdf_bytes() {
            Ok(bytes) => {
                let norm = normalize_rel_path(output_rel).unwrap_or_else(|| "main.pdf".to_string());
                let full_path = self.world.root.join(&norm);
                if let Some(parent) = full_path.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                match fs::write(&full_path, &bytes) {
                    Ok(()) => BuildResult {
                        ok: true,
                        output_path: norm,
                        size_bytes: bytes.len() as u64,
                        page_count: self.pages.len(),
                        duration_ms: start.elapsed().as_millis() as u64,
                        method: "embedded".to_string(),
                        error: None,
                    },
                    Err(e) => BuildResult {
                        ok: false,
                        output_path: norm,
                        size_bytes: 0,
                        page_count: 0,
                        duration_ms: start.elapsed().as_millis() as u64,
                        method: "embedded".to_string(),
                        error: Some(format!("Failed to write PDF: {e}")),
                    },
                }
            }
            Err(err) => BuildResult {
                ok: false,
                output_path: output_rel.to_string(),
                size_bytes: 0,
                page_count: 0,
                duration_ms: start.elapsed().as_millis() as u64,
                method: "embedded".to_string(),
                error: Some(err),
            },
        }
    }

    fn do_jump_to_preview(&self, rel_path: &str, offset_utf16: usize) -> Vec<PreviewTarget> {
        let Some(ref doc) = self.last_doc else {
            return Vec::new();
        };
        let Some(id) = project_file_id(rel_path) else {
            return Vec::new();
        };
        let Ok(source) = self.world.source(id) else {
            return Vec::new();
        };
        let lines = source.lines();
        let clamped_utf16 = offset_utf16.min(lines.len_utf16());
        let byte_idx = lines.utf16_to_byte(clamped_utf16).unwrap_or(0);

        let positions = typst_ide::jump_from_cursor(doc, &source, byte_idx);
        if !positions.is_empty() {
            return positions
                .into_iter()
                .map(|p| PreviewTarget {
                    page: p.page.get().saturating_sub(1),
                    x_pt: p.point.x.to_pt(),
                    y_pt: p.point.y.to_pt(),
                })
                .collect();
        }

        // Smart fallback: if cursor sits on whitespace/punctuation/EOL, probe nearby chars on same line
        if let Some(line_idx) = lines.byte_to_line(byte_idx) {
            if let Some(line_range) = lines.line_to_range(line_idx) {
                let text = source.text();
                let mut candidates = Vec::new();
                // Probe left then right within the same line
                let slice_left = &text[line_range.start..byte_idx.min(line_range.end)];
                for (rel_off, ch) in slice_left.char_indices().rev() {
                    if !ch.is_whitespace() {
                        candidates.push(line_range.start + rel_off);
                        if candidates.len() >= 4 {
                            break;
                        }
                    }
                }
                let slice_right = &text[byte_idx.min(line_range.end)..line_range.end];
                for (rel_off, ch) in slice_right.char_indices() {
                    if !ch.is_whitespace() {
                        candidates.push(byte_idx.min(line_range.end) + rel_off);
                        if candidates.len() >= 8 {
                            break;
                        }
                    }
                }
                for cand in candidates {
                    let pos = typst_ide::jump_from_cursor(doc, &source, cand);
                    if !pos.is_empty() {
                        return pos
                            .into_iter()
                            .map(|p| PreviewTarget {
                                page: p.page.get().saturating_sub(1),
                                x_pt: p.point.x.to_pt(),
                                y_pt: p.point.y.to_pt(),
                            })
                            .collect();
                    }
                }
            }
        }

        Vec::new()
    }

    fn do_jump_to_source(&self, page: usize, x_pt: f64, y_pt: f64) -> SourceJumpResult {
        let Some(ref doc) = self.last_doc else {
            return SourceJumpResult::none();
        };
        let Some(page_num) = NonZeroUsize::new(page + 1) else {
            return SourceJumpResult::none();
        };
        if page >= doc.pages().len() {
            return SourceJumpResult::none();
        }

        let try_point = |dx: f64, dy: f64| -> Option<Jump> {
            let pos = PagedPosition {
                page: page_num,
                point: Point::new(Abs::pt((x_pt + dx).max(0.0)), Abs::pt((y_pt + dy).max(0.0))),
            };
            typst_ide::jump_from_click(&self.world, doc, &pos)
        };

        // First try exact click point, then small tolerance rings for whitespace/between-lines clicks
        let mut jump = try_point(0.0, 0.0);
        if jump.is_none() {
            const OFFSETS: &[(f64, f64)] = &[
                (0.0, -2.5),
                (0.0, 2.5),
                (-3.0, 0.0),
                (3.0, 0.0),
                (-3.0, -3.0),
                (3.0, 3.0),
                (0.0, -5.5),
                (0.0, 5.5),
                (-6.0, 0.0),
                (6.0, 0.0),
            ];
            for &(dx, dy) in OFFSETS {
                if let Some(found) = try_point(dx, dy) {
                    jump = Some(found);
                    break;
                }
            }
        }

        match jump {
            Some(Jump::File(id, byte_offset)) => match id.root() {
                VirtualRoot::Project => {
                    let rel = id.vpath().get_without_slash().to_string();
                    let (line, col, utf16) = self
                        .world
                        .source(id)
                        .ok()
                        .map(|src| {
                            let lines = src.lines();
                            let b = byte_offset.min(lines.len_bytes());
                            let (l, c) = lines.byte_to_line_column(b).unwrap_or((0, 0));
                            let u16_off = lines.byte_to_utf16(b).unwrap_or(0);
                            (l + 1, c + 1, u16_off)
                        })
                        .unwrap_or((1, 1, 0));
                    SourceJumpResult {
                        kind: "file".to_string(),
                        file: Some(rel),
                        package: None,
                        line: Some(line),
                        col: Some(col),
                        offset_utf16: Some(utf16),
                        url: None,
                        target: None,
                    }
                }
                VirtualRoot::Package(spec) => SourceJumpResult {
                    kind: "package".to_string(),
                    file: Some(id.vpath().get_without_slash().to_string()),
                    package: Some(spec.to_string()),
                    line: None,
                    col: None,
                    offset_utf16: None,
                    url: None,
                    target: None,
                },
            },
            Some(Jump::Url(url)) => SourceJumpResult {
                kind: "url".to_string(),
                file: None,
                package: None,
                line: None,
                col: None,
                offset_utf16: None,
                url: Some(url.as_str().to_string()),
                target: None,
            },
            Some(Jump::Position(pos)) => SourceJumpResult {
                kind: "position".to_string(),
                file: None,
                package: None,
                line: None,
                col: None,
                offset_utf16: None,
                url: None,
                target: Some(PreviewTarget {
                    page: pos.page.get().saturating_sub(1),
                    x_pt: pos.point.x.to_pt(),
                    y_pt: pos.point.y.to_pt(),
                }),
            },
            None => SourceJumpResult::none(),
        }
    }

    fn do_complete(
        &self,
        rel_path: &str,
        offset_utf16: usize,
        explicit: bool,
    ) -> Option<CompletionResponse> {
        let id = project_file_id(rel_path)?;
        let source = self.world.source(id).ok()?;
        let lines = source.lines();
        let byte_idx = lines.utf16_to_byte(offset_utf16.min(lines.len_utf16()))?;

        let (start_byte, completions) = typst_ide::autocomplete(
            &self.world,
            self.last_doc.as_ref(),
            &source,
            byte_idx,
            explicit,
        )?;

        let replace_start_utf16 = lines.byte_to_utf16(start_byte).unwrap_or(offset_utf16);
        let typed_prefix = source
            .text()
            .get(start_byte..byte_idx)
            .unwrap_or("")
            .to_ascii_lowercase();

        let mut scored: Vec<(u8, CompletionItem)> = completions
            .into_iter()
            .filter_map(|c| {
                let label_lower = c.label.to_ascii_lowercase();
                let score = if typed_prefix.is_empty() {
                    1
                } else if label_lower.starts_with(&typed_prefix) {
                    0
                } else if label_lower.contains(&typed_prefix) {
                    2
                } else {
                    return None;
                };
                Some((
                    score,
                    CompletionItem {
                        kind: completion_kind_str(&c.kind),
                        label: c.label.to_string(),
                        apply: c.apply.map(|a| a.to_string()),
                        detail: c.detail.map(|d| d.to_string()),
                    },
                ))
            })
            .collect();

        scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.label.cmp(&b.1.label)));
        let items = scored.into_iter().take(40).map(|(_, it)| it).collect();

        Some(CompletionResponse {
            replace_start_utf16,
            items,
        })
    }
}

fn completion_kind_str(kind: &CompletionKind) -> String {
    match kind {
        CompletionKind::Syntax => "syntax",
        CompletionKind::Func => "func",
        CompletionKind::Type => "type",
        CompletionKind::Param => "param",
        CompletionKind::Constant => "const",
        CompletionKind::Path => "path",
        CompletionKind::Package => "pkg",
        CompletionKind::Label => "label",
        CompletionKind::Font => "font",
        CompletionKind::Symbol(_) => "sym",
    }
    .to_string()
}

fn project_file_id(rel_path: &str) -> Option<FileId> {
    let norm = normalize_rel_path(rel_path)?;
    let vpath = VirtualPath::new(&norm).ok()?;
    Some(FileId::new(RootedPath::new(VirtualRoot::Project, vpath)))
}

fn hash_page_frame(page: &typst_layout::Page) -> String {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    page.frame.hash(&mut hasher);
    page.fill.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

/// Custom Typst `World` + `IdeWorld` backed by local filesystem + live unsaved overlays.
struct LocalWorld {
    root: PathBuf,
    fs_root: FsRoot,
    main_id: FileId,
    library: LazyHash<Library>,
    fonts: FontStore,
    packages: SystemPackages,
    overlays: HashMap<FileId, String>,
    sources: Mutex<HashMap<FileId, Source>>,
    files: Mutex<HashMap<FileId, Bytes>>,
    used_packages: Mutex<BTreeSet<String>>,
}

impl LocalWorld {
    fn new(root: PathBuf, main_file: String, custom_font_paths: &[String]) -> Self {
        let fonts = build_font_store(&root, custom_font_paths);
        let downloader = SystemDownloader::new("typlite/0.1.0");
        let packages = SystemPackages::new(downloader);
        let main_id = project_file_id(&main_file)
            .unwrap_or_else(|| project_file_id("main.typ").expect("valid default main.typ"));

        Self {
            fs_root: FsRoot::new(root.clone()),
            root,
            main_id,
            library: LazyHash::new(Library::default()),
            fonts,
            packages,
            overlays: HashMap::new(),
            sources: Mutex::new(HashMap::new()),
            files: Mutex::new(HashMap::new()),
            used_packages: Mutex::new(BTreeSet::new()),
        }
    }

    fn switch_project(&mut self, root: PathBuf, main_file: String, custom_font_paths: &[String]) {
        self.root = root.clone();
        self.fs_root = FsRoot::new(root.clone());
        self.set_main_file(&main_file);
        self.overlays.clear();
        if let Ok(mut s) = self.sources.lock() {
            s.clear();
        }
        if let Ok(mut f) = self.files.lock() {
            f.clear();
        }
        if let Ok(mut p) = self.used_packages.lock() {
            p.clear();
        }
        self.fonts = build_font_store(&self.root, custom_font_paths);
    }

    fn set_main_file(&mut self, main_file: &str) {
        if let Some(id) = project_file_id(main_file) {
            self.main_id = id;
        }
    }

    fn reload_fonts(&mut self, custom_font_paths: &[String]) {
        self.fonts = build_font_store(&self.root, custom_font_paths);
    }

    fn set_overlay(&mut self, rel_path: &str, content: String) {
        if let Some(id) = project_file_id(rel_path) {
            self.overlays.insert(id, content.clone());
            if let Ok(mut sources) = self.sources.lock() {
                if let Some(existing) = sources.get_mut(&id) {
                    existing.replace(&content);
                } else {
                    sources.insert(id, Source::new(id, content.clone()));
                }
            }
            if let Ok(mut files) = self.files.lock() {
                files.insert(id, Bytes::from_string(content));
            }
        }
    }

    fn clear_overlay(&mut self, rel_path: &str) {
        if let Some(id) = project_file_id(rel_path) {
            self.overlays.remove(&id);
            if let Ok(mut sources) = self.sources.lock() {
                sources.remove(&id);
            }
            if let Ok(mut files) = self.files.lock() {
                files.remove(&id);
            }
        }
    }

    fn invalidate_disk_caches(&mut self) {
        if let Ok(mut sources) = self.sources.lock() {
            sources.retain(|id, _| {
                self.overlays.contains_key(id) || matches!(id.root(), VirtualRoot::Package(_))
            });
        }
        if let Ok(mut files) = self.files.lock() {
            files.retain(|id, _| {
                self.overlays.contains_key(id) || matches!(id.root(), VirtualRoot::Package(_))
            });
        }
    }

    fn reset_compile_tracking(&self) {
        if let Ok(mut p) = self.used_packages.lock() {
            p.clear();
        }
    }

    fn used_packages_list(&self) -> Vec<String> {
        self.used_packages
            .lock()
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default()
    }

    fn font_summary(&self) -> FontSummary {
        let book = self.fonts.book();
        let mut families = BTreeSet::new();
        let mut total_faces = 0usize;
        for (name, _) in book.families() {
            families.insert(name.to_string());
        }
        // Count total faces cleanly by iterating indices
        while book.info(total_faces).is_some() {
            total_faces += 1;
        }
        FontSummary {
            total_faces,
            families: families.into_iter().collect(),
        }
    }

    fn load_bytes_uncached(&self, id: FileId) -> FileResult<Bytes> {
        if let Some(text) = self.overlays.get(&id) {
            return Ok(Bytes::from_string(text.clone()));
        }
        match id.root() {
            VirtualRoot::Project => self.fs_root.load(id.vpath()),
            VirtualRoot::Package(spec) => {
                if let Ok(mut used) = self.used_packages.lock() {
                    used.insert(spec.to_string());
                }
                let pkg_root = self
                    .packages
                    .obtain(spec)
                    .map_err(|err| FileError::Package(err))?;
                pkg_root.load(id.vpath())
            }
        }
    }

    fn format_diagnostic(&self, diag: &SourceDiagnostic) -> DiagnosticItem {
        let severity = match diag.severity {
            Severity::Error => "error",
            Severity::Warning => "warning",
        }
        .to_string();

        let (file, package, range, src_opt) = self.resolve_diag_span(diag.span);

        let (line, col, end_line, end_col, start_utf16, end_utf16) =
            if let (Some(r), Some(src)) = (range, src_opt) {
                let lines = src.lines();
                let s = r.start.min(lines.len_bytes());
                let e = r.end.min(lines.len_bytes()).max(s);
                let (sl, sc) = lines.byte_to_line_column(s).unwrap_or((0, 0));
                let (el, ec) = lines.byte_to_line_column(e).unwrap_or((sl, sc));
                let su16 = lines.byte_to_utf16(s).unwrap_or(0);
                let eu16 = lines.byte_to_utf16(e).unwrap_or(su16);
                (sl + 1, sc + 1, el + 1, ec + 1, su16, eu16)
            } else {
                (1, 1, 1, 1, 0, 0)
            };

        let hints = diag.hints.iter().map(|h| h.v.to_string()).collect();
        let trace = diag
            .trace
            .iter()
            .map(|t| {
                let where_str = t
                    .span
                    .id()
                    .and_then(|id| {
                        let rel = id.vpath().get_without_slash();
                        let line_num = self
                            .source(id)
                            .ok()
                            .and_then(|src| {
                                let node = src.find(t.span)?;
                                src.lines().byte_to_line(node.offset())
                            })
                            .map(|l| l + 1);
                        Some(match line_num {
                            Some(ln) => format!("{rel}:{ln}"),
                            None => rel.to_string(),
                        })
                    })
                    .unwrap_or_default();
                if where_str.is_empty() {
                    format!("{}", t.v)
                } else {
                    format!("{} ({where_str})", t.v)
                }
            })
            .collect();

        DiagnosticItem {
            severity,
            file,
            package,
            message: diag.message.to_string(),
            hints,
            line,
            col,
            end_line,
            end_col,
            start_utf16,
            end_utf16,
            trace,
        }
    }

    fn resolve_diag_span(
        &self,
        span: typst::syntax::DiagSpan,
    ) -> (Option<String>, Option<String>, Option<std::ops::Range<usize>>, Option<Source>) {
        match span.get() {
            DiagSpanKind::Detached => (None, None, None, None),
            DiagSpanKind::Number { id, num, sub_range } => {
                let (file, pkg) = file_id_labels(id);
                let src = self.source(id).ok();
                let range = src.as_ref().and_then(|s| s.range(num, sub_range));
                (file, pkg, range, src)
            }
            DiagSpanKind::Range { id, range } => {
                let (file, pkg) = file_id_labels(id);
                let src = self.source(id).ok();
                (file, pkg, Some(range), src)
            }
        }
    }

    fn extract_outline(&self) -> Vec<OutlineItem> {
        let mut items = Vec::new();
        let mut visited = HashSet::new();
        self.collect_outline_for_file(self.main_id, &mut visited, &mut items);
        items
    }

    fn collect_outline_for_file(
        &self,
        id: FileId,
        visited: &mut HashSet<FileId>,
        out: &mut Vec<OutlineItem>,
    ) {
        if !visited.insert(id) {
            return;
        }
        let Ok(src) = self.source(id) else {
            return;
        };
        let rel = id.vpath().get_without_slash().to_string();
        let mut includes = Vec::new();
        walk_outline_node(src.root(), 0, &src, &rel, out, &mut includes);
        for inc_path in includes {
            // Resolve relative to current file's parent directory
            let resolved = id
                .vpath()
                .parent()
                .and_then(|p| p.join(&inc_path).ok())
                .or_else(|| VirtualPath::new(&inc_path).ok());
            if let Some(vp) = resolved {
                let child_id = FileId::new(RootedPath::new(VirtualRoot::Project, vp));
                self.collect_outline_for_file(child_id, visited, out);
            }
        }
    }
}

fn file_id_labels(id: FileId) -> (Option<String>, Option<String>) {
    match id.root() {
        VirtualRoot::Project => (Some(id.vpath().get_without_slash().to_string()), None),
        VirtualRoot::Package(spec) => (
            Some(id.vpath().get_without_slash().to_string()),
            Some(spec.to_string()),
        ),
    }
}

fn walk_outline_node(
    node: &SyntaxNode,
    offset: usize,
    src: &Source,
    rel: &str,
    out: &mut Vec<OutlineItem>,
    includes: &mut Vec<String>,
) {
    match node.kind() {
        SyntaxKind::Heading => {
            let mut level = 1usize;
            let mut title_parts = Vec::new();
            for child in node.children() {
                if child.kind() == SyntaxKind::HeadingMarker {
                    level = child.leaf_text().trim().len().max(1);
                } else {
                    title_parts.push(child.full_text().to_string());
                }
            }
            let title = title_parts.join("").trim().to_string();
            if !title.is_empty() {
                let lines = src.lines();
                let line = lines.byte_to_line(offset).unwrap_or(0) + 1;
                let offset_utf16 = lines.byte_to_utf16(offset).unwrap_or(0);
                out.push(OutlineItem {
                    level,
                    title,
                    file: rel.to_string(),
                    line,
                    offset_utf16,
                });
            }
        }
        SyntaxKind::ModuleInclude => {
            for child in node.children() {
                if child.kind() == SyntaxKind::Str {
                    let s = child.leaf_text().trim_matches('"');
                    if !s.starts_with('@') && s.ends_with(".typ") {
                        includes.push(s.to_string());
                    }
                }
            }
        }
        _ => {}
    }

    let mut cur = offset;
    for child in node.children() {
        walk_outline_node(child, cur, src, rel, out, includes);
        cur += child.len();
    }
}

fn build_font_store(project_root: &Path, custom_font_paths: &[String]) -> FontStore {
    let mut store = FontStore::new();
    // Project-local fonts/ folder gets priority if present
    let local_fonts = project_root.join("fonts");
    if local_fonts.is_dir() {
        store.extend(typst_kit::fonts::scan(&local_fonts));
    }
    for custom in custom_font_paths {
        let p = PathBuf::from(custom);
        let resolved = if p.is_absolute() {
            p
        } else {
            project_root.join(p)
        };
        if resolved.exists() {
            store.extend(typst_kit::fonts::scan(&resolved));
        }
    }
    store.extend(typst_kit::fonts::system());
    store.extend(typst_kit::fonts::embedded());
    store
}

impl World for LocalWorld {
    fn library(&self) -> &LazyHash<Library> {
        &self.library
    }

    fn book(&self) -> &LazyHash<FontBook> {
        self.fonts.book()
    }

    fn main(&self) -> FileId {
        self.main_id
    }

    fn source(&self, id: FileId) -> FileResult<Source> {
        if let Ok(cache) = self.sources.lock() {
            if let Some(src) = cache.get(&id) {
                return Ok(src.clone());
            }
        }
        let bytes = self.load_bytes_uncached(id)?;
        let text = std::str::from_utf8(&bytes)
            .map_err(|_| FileError::InvalidUtf8)?
            .trim_start_matches('\u{feff}')
            .to_string();
        let src = Source::new(id, text);
        if let Ok(mut cache) = self.sources.lock() {
            cache.insert(id, src.clone());
        }
        Ok(src)
    }

    fn file(&self, id: FileId) -> FileResult<Bytes> {
        if let Ok(cache) = self.files.lock() {
            if let Some(bytes) = cache.get(&id) {
                return Ok(bytes.clone());
            }
        }
        let bytes = self.load_bytes_uncached(id)?;
        if let Ok(mut cache) = self.files.lock() {
            cache.insert(id, bytes.clone());
        }
        Ok(bytes)
    }

    fn font(&self, index: usize) -> Option<Font> {
        self.fonts.font(index)
    }

    fn today(&self, offset: Option<Duration>) -> Option<Datetime> {
        let now = Local::now();
        let dt = match offset {
            None => now.naive_local(),
            Some(dur) => {
                let secs = dur.seconds() as i64;
                let utc = now.naive_utc();
                utc + chrono::Duration::seconds(secs)
            }
        };
        Datetime::from_ymd_hms(
            dt.year(),
            dt.month().try_into().ok()?,
            dt.day().try_into().ok()?,
            dt.hour().try_into().ok()?,
            dt.minute().try_into().ok()?,
            dt.second().try_into().ok()?,
        )
    }
}

impl IdeWorld for LocalWorld {
    fn upcast(&self) -> &dyn World {
        self
    }

    fn files(&self) -> Vec<FileId> {
        let mut out = Vec::new();
        collect_project_file_ids(&self.root, &self.root, &mut out, 0);
        out
    }
}

fn collect_project_file_ids(root: &Path, dir: &Path, out: &mut Vec<FileId>, depth: usize) {
    if depth > 6 {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".git" || name == "target" || name == "node_modules" {
            continue;
        }
        if path.is_dir() {
            collect_project_file_ids(root, &path, out, depth + 1);
        } else if path.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if let Some(id) = project_file_id(&rel_str) {
                    out.push(id);
                }
            }
        }
    }
}

/// Statically scan `#import "@namespace/name:version"` statements in project `.typ` files
/// so packages are visible even if a file hasn't compiled yet.
pub fn scan_declared_packages(root: &Path) -> Vec<String> {
    let mut found = BTreeMap::<String, ()>::new();
    scan_packages_recursive(root, &mut found, 0);
    found.into_keys().collect()
}

fn scan_packages_recursive(dir: &Path, found: &mut BTreeMap<String, ()>, depth: usize) {
    if depth > 6 {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".git" || name == "target" || name == "node_modules" {
            continue;
        }
        if path.is_dir() {
            scan_packages_recursive(&path, found, depth + 1);
        } else if path.extension().and_then(|e| e.to_str()) == Some("typ") {
            if let Ok(text) = fs::read_to_string(&path) {
                for line in text.lines() {
                    let trimmed = line.trim();
                    if let Some(idx) = trimmed.find("\"@") {
                        let rest = &trimmed[idx + 1..];
                        if let Some(end) = rest.find('"') {
                            let spec = &rest[..end];
                            if spec.contains('/') && spec.contains(':') {
                                found.insert(spec.to_string(), ());
                            }
                        }
                    }
                }
            }
        }
    }
}

pub fn embedded_typst_version() -> EcoString {
    typst::utils::version().raw().into()
}
