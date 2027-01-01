use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Component, Path, PathBuf};

pub const SETTINGS_FILENAME: &str = ".typlite.json";
pub const DEFAULT_LIVE_DEBOUNCE_MS: u64 = 500;
const LEGACY_LIVE_DEBOUNCE_MS: u64 = 120;
pub const CURRENT_SETTINGS_VERSION: u32 = 1;

fn legacy_settings_version() -> u32 {
    0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ProjectSettings {
    #[serde(default = "legacy_settings_version")]
    pub settings_version: u32,
    pub main_file: String,
    pub output_pdf: String,
    pub images_dir: String,
    pub live_debounce_ms: u64,
    pub auto_save: bool,
    pub auto_build_on_save: bool,
    pub follow_cursor: bool,
    pub word_wrap: bool,
    pub font_size: u32,
    pub theme: String,
    pub custom_font_paths: Vec<String>,
    pub system_typst_path: String,
}

impl Default for ProjectSettings {
    fn default() -> Self {
        Self {
            settings_version: CURRENT_SETTINGS_VERSION,
            main_file: "main.typ".to_string(),
            output_pdf: String::new(), // empty => <main_stem>.pdf
            images_dir: "images".to_string(),
            live_debounce_ms: DEFAULT_LIVE_DEBOUNCE_MS,
            auto_save: false,
            auto_build_on_save: false,
            follow_cursor: true,
            word_wrap: true,
            font_size: 14,
            theme: "light".to_string(),
            custom_font_paths: Vec::new(),
            system_typst_path: String::new(),
        }
    }
}

impl ProjectSettings {
    pub fn resolved_output_pdf(&self) -> String {
        if !self.output_pdf.trim().is_empty() {
            return normalize_rel_path(&self.output_pdf).unwrap_or_else(|| "main.pdf".to_string());
        }
        let stem = Path::new(&self.main_file)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("main");
        format!("{stem}.pdf")
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    pub last_project: Option<String>,
    pub recent_projects: Vec<String>,
}

pub fn app_config_path() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("typlite")
        .join("config.json")
}

pub fn load_app_config() -> AppConfig {
    let path = app_config_path();
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_app_config(cfg: &AppConfig) {
    let path = app_config_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(cfg) {
        let _ = fs::write(path, json);
    }
}

pub fn record_recent_project(project_root: &Path) -> AppConfig {
    let mut cfg = load_app_config();
    let norm = project_root.to_string_lossy().to_string();
    cfg.last_project = Some(norm.clone());
    #[cfg(any(windows, target_os = "macos"))]
    cfg.recent_projects.retain(|p| !p.eq_ignore_ascii_case(&norm));
    #[cfg(not(any(windows, target_os = "macos")))]
    cfg.recent_projects.retain(|p| p != &norm);
    cfg.recent_projects.insert(0, norm);
    cfg.recent_projects.truncate(10);
    save_app_config(&cfg);
    cfg
}

/// Expand leading `~` or `~/` / `~\` against the user's home directory, and strip
/// Windows extended-length `\\?\` prefix if present so paths remain readable in the UI.
pub fn expand_user_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    let expanded = if trimmed == "~" {
        dirs::home_dir().unwrap_or_else(|| PathBuf::from(trimmed))
    } else if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        match dirs::home_dir() {
            Some(home) => home.join(rest),
            None => PathBuf::from(trimmed),
        }
    } else {
        PathBuf::from(trimmed)
    };
    clean_display_path(expanded)
}

pub fn clean_display_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

#[derive(Debug, Clone, Serialize)]
pub struct DirListingEntry {
    pub name: String,
    pub path: String,
    pub has_typ: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DirListing {
    pub current: String,
    pub parent: Option<String>,
    pub home: Option<String>,
    pub project_root: String,
    pub roots: Vec<String>,
    pub dirs: Vec<DirListingEntry>,
}

/// List immediate subdirectories of `dir` for the in-browser folder picker.
pub fn list_subdirectories(
    dir: &Path,
    project_root: &Path,
    show_hidden: bool,
) -> Result<DirListing, String> {
    if !dir.is_dir() {
        return Err(format!("Folder does not exist: {}", dir.display()));
    }
    let resolved = clean_display_path(fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf()));
    let read = fs::read_dir(&resolved)
        .map_err(|e| format!("Cannot read {}: {e}", resolved.display()))?;

    let mut dirs = Vec::new();
    for entry in read.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        let path = entry.path();
        let is_dir = ft.is_dir() || (ft.is_symlink() && path.is_dir());
        if !is_dir {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        let has_typ = dir_has_typ_file(&path);
        dirs.push(DirListingEntry {
            name,
            path: clean_display_path(path).to_string_lossy().to_string(),
            has_typ,
        });
    }
    dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));

    let parent = resolved
        .parent()
        .map(|p| clean_display_path(p.to_path_buf()).to_string_lossy().to_string())
        .filter(|p| !p.is_empty());

    let home = dirs::home_dir().map(|h| clean_display_path(h).to_string_lossy().to_string());
    let roots = filesystem_roots();

    Ok(DirListing {
        current: resolved.to_string_lossy().to_string(),
        parent,
        home,
        project_root: clean_display_path(project_root.to_path_buf())
            .to_string_lossy()
            .to_string(),
        roots,
        dirs,
    })
}

fn dir_has_typ_file(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten().take(64) {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("typ")) {
            return true;
        }
    }
    false
}

fn filesystem_roots() -> Vec<String> {
    #[cfg(windows)]
    {
        ('A'..='Z')
            .map(|c| format!("{c}:\\"))
            .filter(|root| Path::new(root).is_dir())
            .collect()
    }
    #[cfg(not(windows))]
    {
        vec!["/".to_string()]
    }
}

pub fn load_project_settings(root: &Path) -> ProjectSettings {
    let path = root.join(SETTINGS_FILENAME);
    let raw = fs::read_to_string(&path).ok();
    let had_file = raw.is_some();
    let mut settings: ProjectSettings = raw
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();

    // Migrate untouched legacy default debounce (120 ms) from pre-v1 `.typlite.json` files
    // to the new typing-idle default (500 ms), while preserving any custom value.
    if had_file && settings.settings_version == 0 && settings.live_debounce_ms == LEGACY_LIVE_DEBOUNCE_MS {
        settings.live_debounce_ms = DEFAULT_LIVE_DEBOUNCE_MS;
    }
    settings.settings_version = settings.settings_version.max(CURRENT_SETTINGS_VERSION);

    // If configured main_file doesn't exist, auto-detect a sensible `.typ` entry file.
    if !root.join(&settings.main_file).is_file() {
        if let Some(detected) = detect_main_typ(root) {
            settings.main_file = detected;
        }
    }
    settings
}

pub fn save_project_settings(root: &Path, settings: &ProjectSettings) -> Result<(), String> {
    let path = root.join(SETTINGS_FILENAME);
    let mut to_save = settings.clone();
    to_save.settings_version = to_save.settings_version.max(CURRENT_SETTINGS_VERSION);
    let json = serde_json::to_string_pretty(&to_save).map_err(|e| e.to_string())?;
    fs::write(path, json).map_err(|e| e.to_string())
}

fn detect_main_typ(root: &Path) -> Option<String> {
    for candidate in ["main.typ", "paper.typ", "manuscript.typ", "index.typ"] {
        if root.join(candidate).is_file() {
            return Some(candidate.to_string());
        }
    }
    let entries = fs::read_dir(root).ok()?;
    let mut typ_files: Vec<String> = entries
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.is_file() && p.extension().and_then(|x| x.to_str()) == Some("typ") {
                p.file_name().and_then(|n| n.to_str()).map(String::from)
            } else {
                None
            }
        })
        .collect();
    typ_files.sort();
    typ_files.into_iter().next()
}

/// Normalize a user-supplied relative path to clean forward-slash notation and reject traversal.
pub fn normalize_rel_path(rel: &str) -> Option<String> {
    let cleaned = rel.replace('\\', "/");
    let trimmed = cleaned.trim().trim_start_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(os) => {
                let s = os.to_str()?;
                if s.is_empty() || s.contains('\0') {
                    return None;
                }
                parts.push(s);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

pub fn safe_join(root: &Path, rel: &str) -> Option<PathBuf> {
    let norm = normalize_rel_path(rel)?;
    Some(root.join(norm))
}

#[derive(Debug, Clone, Serialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub ext: String,
    pub children: Vec<FileEntry>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImageAsset {
    pub name: String,
    pub path: String,
    pub ext: String,
    pub size: u64,
}

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".vscode",
    ".idea",
    "__pycache__",
];

const IMAGE_EXTS: &[&str] = &["svg", "png", "jpg", "jpeg", "webp", "gif", "bmp"];

pub fn is_image_ext(ext: &str) -> bool {
    IMAGE_EXTS.contains(&ext.to_ascii_lowercase().as_str())
}

pub fn scan_project_tree(root: &Path) -> (Vec<FileEntry>, Vec<ImageAsset>) {
    let mut images = Vec::new();
    let entries = scan_dir_recursive(root, root, &mut images, 0);
    images.sort_by(|a, b| a.path.cmp(&b.path));
    (entries, images)
}

fn scan_dir_recursive(
    root: &Path,
    dir: &Path,
    images: &mut Vec<ImageAsset>,
    depth: usize,
) -> Vec<FileEntry> {
    if depth > 8 {
        return Vec::new();
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry in rd.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name == SETTINGS_FILENAME || name == ".DS_Store" || name == "Thumbs.db" {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let rel = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");

        if meta.is_dir() {
            if IGNORED_DIRS.contains(&name.as_str()) {
                continue;
            }
            let children = scan_dir_recursive(root, &path, images, depth + 1);
            items.push(FileEntry {
                name,
                path: rel,
                is_dir: true,
                size: 0,
                ext: String::new(),
                children,
            });
        } else if meta.is_file() {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if is_image_ext(&ext) {
                images.push(ImageAsset {
                    name: name.clone(),
                    path: rel.clone(),
                    ext: ext.clone(),
                    size: meta.len(),
                });
            }
            items.push(FileEntry {
                name,
                path: rel,
                is_dir: false,
                size: meta.len(),
                ext,
                children: Vec::new(),
            });
        }
    }

    items.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });
    items
}

/// Scaffold a ready-to-compile Typst project (`icml` or `minimal`) with an `images/` folder.
pub fn scaffold_project(dir: &Path, template: &str) -> Result<(), String> {
    fs::create_dir_all(dir.join("images")).map_err(|e| e.to_string())?;

    match template {
        "minimal" => {
            fs::write(dir.join("main.typ"), TEMPLATE_MINIMAL_MAIN).map_err(|e| e.to_string())?;
            fs::write(dir.join("images").join("diagram.svg"), TEMPLATE_ARCH_SVG)
                .map_err(|e| e.to_string())?;
        }
        _ => {
            fs::create_dir_all(dir.join("sections")).map_err(|e| e.to_string())?;
            fs::write(dir.join("main.typ"), TEMPLATE_ICML_MAIN).map_err(|e| e.to_string())?;
            fs::write(dir.join("sections").join("method.typ"), TEMPLATE_ICML_METHOD)
                .map_err(|e| e.to_string())?;
            fs::write(dir.join("refs.bib"), TEMPLATE_ICML_BIB).map_err(|e| e.to_string())?;
            fs::write(dir.join("images").join("architecture.svg"), TEMPLATE_ARCH_SVG)
                .map_err(|e| e.to_string())?;
        }
    }

    let settings = ProjectSettings::default();
    save_project_settings(dir, &settings)?;
    Ok(())
}

/// Determine initial project root from CLI args, recent config, or a starter demo project.
pub fn resolve_startup_project(cli_path: Option<PathBuf>) -> Result<(PathBuf, Option<String>), String> {
    if let Some(p) = cli_path {
        let abs = if p.is_absolute() {
            p
        } else {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join(p)
        };
        if abs.is_file() {
            let parent = abs
                .parent()
                .ok_or_else(|| "Invalid file path".to_string())?
                .to_path_buf();
            let file_name = abs.file_name().and_then(|s| s.to_str()).map(String::from);
            return Ok((parent, file_name));
        }
        if abs.is_dir() {
            return Ok((abs, None));
        }
        return Err(format!("Path does not exist: {}", abs.display()));
    }

    let cfg = load_app_config();
    if let Some(last) = cfg.last_project {
        let last_path = PathBuf::from(&last);
        if last_path.is_dir() {
            return Ok((last_path, None));
        }
    }

    // Create a clean ICML starter paper in Documents/typlite-starter (or temp fallback).
    let base = dirs::document_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    let starter = base.join("typlite-starter-paper");
    if !starter.join("main.typ").is_file() {
        scaffold_project(&starter, "icml")?;
    }
    Ok((starter, None))
}

const TEMPLATE_MINIMAL_MAIN: &str = r#"#set page(paper: "us-letter", margin: 1in)
#set text(font: ("Libertinus Serif", "New Computer Modern"), size: 11pt)
#set heading(numbering: "1.1")

= Welcome to Typlite

Start editing on the left and watch the live preview update on the right.
Click anywhere in the preview to jump to the exact line in your `.typ` file,
or click in the editor to highlight where that text appears on the page.

== Math & Figures

Consider the empirical risk minimization objective:
$ hat(theta) = arg min_(theta in Theta) 1 / n sum_(i=1)^n ell(f_theta (x_i), y_i) + lambda ||theta||_2^2. $

#figure(
  image("images/diagram.svg", width: 82%),
  caption: [Sample vector SVG graphic loaded from the `images/` folder.],
) <fig:sample>

See @fig:sample for an example vector figure.
"#;

const TEMPLATE_ICML_MAIN: &str = r#"// ICML-style Two-Column Conference Paper Template
// Tip: Swap in `@preview/bloated-neurips`, `@preview/clear-iclr`, or any
// Typst Universe conference template at any time — packages resolve automatically.

#set document(
  title: [Sparse Attention Routing for Efficient Long-Context Transformers],
  author: ("Anonymous Author(s)",),
)

#set page(
  paper: "us-letter",
  margin: (top: 0.85in, bottom: 0.9in, left: 0.72in, right: 0.72in),
  columns: 2,
  numbering: "1",
  header: context {
    if counter(page).get().first() > 1 [
      #set text(size: 8.5pt, fill: luma(110))
      #grid(
        columns: (1fr, auto),
        [*Sparse Attention Routing for Efficient Long-Context Transformers*],
        [Preprint · Under Review],
      )
      #v(-6pt)
      #line(length: 100%, stroke: 0.4pt + luma(190))
    ]
  },
)
#set columns(gutter: 0.28in)

#set text(font: ("Libertinus Serif", "Times New Roman", "New Computer Modern"), size: 9.5pt)
#set par(justify: true, leading: 0.58em, first-line-indent: 0pt, spacing: 0.75em)
#set heading(numbering: "1.1.")
#show heading.where(level: 1): it => {
  v(0.8em, weak: true)
  set text(size: 11pt, weight: "bold")
  block(it)
  v(0.35em, weak: true)
}
#show heading.where(level: 2): it => {
  v(0.6em, weak: true)
  set text(size: 10pt, weight: "bold")
  block(it)
  v(0.25em, weak: true)
}
#set math.equation(numbering: "(1)")
#show figure.caption: set text(size: 8.5pt, fill: luma(45))

// Full-width title & author block across both columns
#place(
  top + center,
  float: true,
  scope: "parent",
  clearance: 14pt,
  block(width: 100%)[
    #line(length: 100%, stroke: 1.4pt + luma(30))
    #v(6pt)
    #align(center)[
      #text(size: 15pt, weight: "bold")[
        Sparse Attention Routing for Efficient Long-Context Transformers
      ]
      #v(7pt)
      #text(size: 10pt, weight: "semibold")[Anonymous Authors] \
      #text(size: 8.8pt, style: "italic", fill: luma(80))[
        Anonymous Institution · Submitted to ICML 2026
      ]
    ]
    #v(6pt)
    #line(length: 100%, stroke: 0.6pt + luma(120))
  ],
)

// Abstract
#block(
  inset: (x: 8pt, y: 6pt),
  width: 100%,
)[
  #align(center)[#text(size: 10pt, weight: "bold")[Abstract]]
  #v(3pt)
  #set text(size: 9pt)
  Quadratic attention complexity remains the dominant bottleneck when scaling
  Transformer models to long scientific documents and multi-step reasoning traces.
  We introduce *Adaptive Landmark Routing (ALR)*, a lightweight top-$k$ block
  routing mechanism that preserves full recall on high-salience tokens while
  reducing wall-clock latency by $3.4 times$ at 64k context length. Across
  long-context language modeling and retrieval benchmarks, ALR matches dense
  self-attention accuracy within $0.1$ perplexity using under $18%$ of the FLOPs.
]

= Introduction

Transformer architectures @vaswani2017 rely on scaled dot-product attention
whose memory and compute requirements scale as $O(L^2 d)$ with sequence length
$L$. While hardware-aware kernels @dao2022flashattention eliminate intermediate
HBM materialization, the underlying asymptotic cost still limits interactive
inference and long-horizon optimization.

In this paper, we make three concrete contributions:
+ We formulate *Adaptive Landmark Routing* (`ALR`), a differentiable block
  router requiring fewer than $0.4%$ additional parameters (@fig:arch).
+ We prove an approximation bound showing that top-$k$ landmark selection
  preserves attention output norm under power-law attention decay.
+ We empirically validate ALR across 8k–64k sequence lengths, achieving
  near-lossless perplexity (@tab:results) with substantial latency reductions.

#figure(
  image("images/architecture.svg", width: 98%),
  caption: [Overview of Adaptive Landmark Routing. Incoming tokens are grouped into blocks, scored by a lightweight linear router, and merged with a sliding local window.],
) <fig:arch>

#include "sections/method.typ"

= Experiments

We evaluate ALR on long-context language modeling and needle-in-a-haystack
retrieval against dense FlashAttention-2 and fixed sliding-window baselines.

#figure(
  table(
    columns: (1.5fr, 1fr, 1fr, 1fr),
    align: (left, right, right, right),
    stroke: (x, y) => (
      top: if y == 0 { 1pt } else if y == 1 { 0.6pt } else { 0pt },
      bottom: 0.8pt,
    ),
    inset: (x: 5pt, y: 4.5pt),
    [*Method*], [*PPL ↓*], [*Recall ↑*], [*Latency*],
    [Dense Attention], [11.42], [99.1%], [1.00×],
    [Sliding Window], [12.38], [61.4%], [0.24×],
    [*ALR (Ours)*], [*11.49*], [*98.6%*], [*0.29×*],
  ),
  caption: [Comparison at 32k context length. Lower perplexity (PPL) and latency are better; higher retrieval recall is better.],
) <tab:results>

As summarized in @tab:results, ALR recovers $99.5%$ of dense retrieval recall
while running over $3 times$ faster than dense attention. Click any sentence,
equation, or table cell in the preview to jump directly to its source line!

= Conclusion

We presented Adaptive Landmark Routing, demonstrating that dynamic block-level
sparsity bridges the gap between local window efficiency and full-context
expressivity without custom CUDA kernels.

#bibliography("refs.bib", style: "ieee", title: "References")
"#;

const TEMPLATE_ICML_METHOD: &str = r##"= Method

Given queries $Q in RR^(L times d)$, keys $K in RR^(L times d)$, and values
$V in RR^(L times d)$, we partition the sequence into $M = ceil(L / B)$
contiguous blocks of size $B$. Each block $j$ is summarized by a normalized
landmark vector $bar(k)_j = 1 / B sum_(t in cal(B)_j) k_t$.

== Differentiable Top-$k$ Routing

For query block $i$, the router computes block-level affinity logits
$s_(i,j) = (bar(q)_i^top bar(k)_j) / sqrt(d)$ and selects the active set
$cal(S)_i = "TopK"(s_(i, dot), k) union {i - 1, i}$:

$ "ALR"(Q, K, V)_i = sum_(j in cal(S)_i) "softmax"((Q_i K_j^top) / sqrt(d)) V_j. $ <eq:alr>

Because every block always attends to itself and its immediate predecessor,
@eq:alr guarantees strict causal locality while dynamically routing long-range
dependencies to informative historical blocks.

#block(
  fill: rgb("#F4F7F9"),
  stroke: (left: 2.5pt + rgb("#0F766E")),
  inset: (x: 8pt, y: 6pt),
  radius: 2pt,
  width: 100%,
)[
  *Proposition 1 (Approximation Error).* _Suppose the sorted attention mass
  decays as $p_((r)) <= C r^(-alpha)$ with $alpha > 1$. Then retaining the top
  $k$ landmark blocks yields output error_
  #set math.equation(numbering: none)
  $ ||"ALR"_i - "Attn"_i||_2 <= (2 C) / (alpha - 1) k^(1 - alpha) ||V||_oo. $
]
"##;

const TEMPLATE_ICML_BIB: &str = r#"@inproceedings{vaswani2017,
  title={Attention is All You Need},
  author={Vaswani, Ashish and Shazeer, Noam and Parmar, Niki and Uszkoreit, Jakob and Jones, Llion and Gomez, Aidan N. and Kaiser, {\L}ukasz and Polosukhin, Illia},
  booktitle={Advances in Neural Information Processing Systems (NeurIPS)},
  year={2017}
}

@inproceedings{dao2022flashattention,
  title={FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness},
  author={Dao, Tri and Fu, Daniel Y. and Ermon, Stefano and Rudra, Atri and R{\'e}, Christopher},
  booktitle={Advances in Neural Information Processing Systems (NeurIPS)},
  year={2022}
}
"#;

const TEMPLATE_ARCH_SVG: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 560 190" width="560" height="190">
  <defs>
    <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#334155"/>
    </marker>
  </defs>
  <rect x="4" y="4" width="552" height="182" rx="10" fill="#F8FAFC" stroke="#CBD5E1" stroke-width="1.2"/>
  <!-- Input Tokens -->
  <rect x="22" y="58" width="96" height="74" rx="7" fill="#FFFFFF" stroke="#0F766E" stroke-width="1.5"/>
  <text x="70" y="88" font-family="sans-serif" font-size="11.5" font-weight="700" fill="#0F172A" text-anchor="middle">Input Blocks</text>
  <text x="70" y="106" font-family="sans-serif" font-size="9.5" fill="#475569" text-anchor="middle">Q, K, V (B=64)</text>

  <!-- Arrow to Router & Local -->
  <path d="M 118 82 L 160 56" stroke="#334155" stroke-width="1.4" fill="none" marker-end="url(#arrow)"/>
  <path d="M 118 108 L 160 134" stroke="#334155" stroke-width="1.4" fill="none" marker-end="url(#arrow)"/>

  <!-- Top-k Landmark Router -->
  <rect x="166" y="24" width="144" height="58" rx="7" fill="#CCFBF1" stroke="#0F766E" stroke-width="1.5"/>
  <text x="238" y="49" font-family="sans-serif" font-size="11" font-weight="700" fill="#134E4A" text-anchor="middle">Landmark Router</text>
  <text x="238" y="66" font-family="sans-serif" font-size="9.5" fill="#0F766E" text-anchor="middle">Top-k Block Selection</text>

  <!-- Local Sliding Window -->
  <rect x="166" y="108" width="144" height="58" rx="7" fill="#E0F2FE" stroke="#0369A1" stroke-width="1.5"/>
  <text x="238" y="133" font-family="sans-serif" font-size="11" font-weight="700" fill="#0C4A6E" text-anchor="middle">Local Window</text>
  <text x="238" y="150" font-family="sans-serif" font-size="9.5" fill="#0369A1" text-anchor="middle">Causal Neighbors</text>

  <!-- Arrows to Sparse Attention -->
  <path d="M 310 53 L 352 82" stroke="#334155" stroke-width="1.4" fill="none" marker-end="url(#arrow)"/>
  <path d="M 310 137 L 352 108" stroke="#334155" stroke-width="1.4" fill="none" marker-end="url(#arrow)"/>

  <!-- Sparse Attention Core -->
  <rect x="358" y="54" width="102" height="82" rx="7" fill="#0F2D3A" stroke="#0F2D3A" stroke-width="1.5"/>
  <text x="409" y="88" font-family="sans-serif" font-size="11" font-weight="700" fill="#F8FAFC" text-anchor="middle">Sparse</text>
  <text x="409" y="104" font-family="sans-serif" font-size="11" font-weight="700" fill="#2DD4BF" text-anchor="middle">Attention</text>
  <text x="409" y="122" font-family="sans-serif" font-size="9" fill="#CBD5E1" text-anchor="middle">O(k·L·d)</text>

  <!-- Output -->
  <path d="M 460 95 L 490 95" stroke="#334155" stroke-width="1.4" fill="none" marker-end="url(#arrow)"/>
  <rect x="496" y="64" width="46" height="62" rx="7" fill="#FFFFFF" stroke="#64748B" stroke-width="1.4"/>
  <text x="519" y="99" font-family="sans-serif" font-size="11" font-weight="700" fill="#0F172A" text-anchor="middle">Out</text>
</svg>
"##;

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("typlite_test_{label}_{}_{nanos}", std::process::id()));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn normalize_rel_path_blocks_traversal_and_normalizes_slashes() {
        assert_eq!(normalize_rel_path("sections\\method.typ").as_deref(), Some("sections/method.typ"));
        assert_eq!(normalize_rel_path("./main.typ").as_deref(), Some("main.typ"));
        assert_eq!(normalize_rel_path("../secret.txt"), None);
        assert_eq!(normalize_rel_path("a/../../escape"), None);
        assert_eq!(normalize_rel_path(""), None);
    }

    #[test]
    fn expand_user_path_handles_tilde() {
        let home = dirs::home_dir().expect("home dir available");
        assert_eq!(expand_user_path("~"), clean_display_path(home.clone()));
        assert_eq!(
            expand_user_path("~/papers/icml"),
            clean_display_path(home.join("papers/icml"))
        );
    }

    #[test]
    fn list_subdirectories_sorts_filters_hidden_and_flags_typ_dirs() {
        let root = unique_temp_dir("fs_list");
        let z_dir = root.join("zeta_paper");
        let a_dir = root.join("alpha_notes");
        let hidden = root.join(".hidden_dir");
        fs::create_dir_all(&z_dir).unwrap();
        fs::create_dir_all(&a_dir).unwrap();
        fs::create_dir_all(&hidden).unwrap();
        fs::write(z_dir.join("main.typ"), "= Hello").unwrap();
        fs::write(root.join("plain_file.txt"), "not a dir").unwrap();

        let visible = list_subdirectories(&root, &z_dir, false).expect("list visible");
        let names: Vec<&str> = visible.dirs.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, vec!["alpha_notes", "zeta_paper"]);
        assert!(!visible.dirs[0].has_typ);
        assert!(visible.dirs[1].has_typ);
        assert!(!visible.roots.is_empty());

        let with_hidden = list_subdirectories(&root, &z_dir, true).expect("list with hidden");
        assert!(with_hidden.dirs.iter().any(|d| d.name == ".hidden_dir"));

        let missing = list_subdirectories(&root.join("does_not_exist"), &z_dir, false);
        assert!(missing.is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn legacy_settings_120ms_migrates_to_500ms_but_custom_value_preserved() {
        let legacy_dir = unique_temp_dir("legacy_cfg");
        fs::write(legacy_dir.join("main.typ"), "= Paper").unwrap();
        fs::write(
            legacy_dir.join(SETTINGS_FILENAME),
            r#"{"main_file":"main.typ","live_debounce_ms":120}"#,
        )
        .unwrap();
        let migrated = load_project_settings(&legacy_dir);
        assert_eq!(migrated.live_debounce_ms, DEFAULT_LIVE_DEBOUNCE_MS);
        assert_eq!(migrated.settings_version, CURRENT_SETTINGS_VERSION);

        let custom_dir = unique_temp_dir("custom_cfg");
        fs::write(custom_dir.join("main.typ"), "= Paper").unwrap();
        fs::write(
            custom_dir.join(SETTINGS_FILENAME),
            r#"{"main_file":"main.typ","live_debounce_ms":250}"#,
        )
        .unwrap();
        let preserved = load_project_settings(&custom_dir);
        assert_eq!(preserved.live_debounce_ms, 250);

        let _ = fs::remove_dir_all(&legacy_dir);
        let _ = fs::remove_dir_all(&custom_dir);
    }
}
