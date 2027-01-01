use crate::compiler::{embedded_typst_version, scan_declared_packages, FontSummary};
use crate::project::{ProjectSettings, SETTINGS_FILENAME};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use typst_kit::packages::FsPackages;

#[derive(Debug, Clone, Serialize)]
pub struct CachedPackage {
    pub namespace: String,
    pub name: String,
    pub versions: Vec<String>,
    pub source: String, // "cache" | "data"
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProjectPackage {
    pub spec: String,
    pub resolved: bool,
    pub local_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SystemCliInfo {
    pub found: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GitInfo {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub commit: Option<String>,
    pub dirty_count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct PathsInfo {
    pub project_root: String,
    pub main_file: String,
    pub images_dir: String,
    pub output_pdf: String,
    pub settings_file: String,
    pub package_cache_dir: Option<String>,
    pub package_data_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct EnvironmentInfo {
    pub app_name: String,
    pub app_version: String,
    pub embedded_typst_version: String,
    pub system_cli: SystemCliInfo,
    pub project_packages: Vec<ProjectPackage>,
    pub cached_packages: Vec<CachedPackage>,
    pub fonts: FontSummary,
    pub paths: PathsInfo,
    pub git: GitInfo,
}

pub fn collect_env_info(
    project_root: &Path,
    settings: &ProjectSettings,
    runtime_used_packages: Vec<String>,
    fonts: FontSummary,
) -> EnvironmentInfo {
    let cache_dir = FsPackages::system_cache().map(|p| p.path().to_path_buf());
    let data_dir = FsPackages::system_data().map(|p| p.path().to_path_buf());

    let mut all_specs = BTreeSet::new();
    for s in runtime_used_packages {
        all_specs.insert(s);
    }
    for s in scan_declared_packages(project_root) {
        all_specs.insert(s);
    }

    let project_packages = all_specs
        .into_iter()
        .map(|spec| {
            let local_path = resolve_pkg_disk_path(&spec, cache_dir.as_deref(), data_dir.as_deref());
            ProjectPackage {
                resolved: local_path.is_some(),
                local_path: local_path.map(|p| p.to_string_lossy().to_string()),
                spec,
            }
        })
        .collect();

    let mut cached_packages = Vec::new();
    if let Some(ref dir) = cache_dir {
        scan_package_root(dir, "cache", &mut cached_packages);
    }
    if let Some(ref dir) = data_dir {
        if cache_dir.as_deref() != Some(dir.as_path()) {
            scan_package_root(dir, "data", &mut cached_packages);
        }
    }
    cached_packages.sort_by(|a, b| {
        a.namespace
            .cmp(&b.namespace)
            .then_with(|| a.name.cmp(&b.name))
    });

    let system_cli = probe_system_typst(&settings.system_typst_path);
    let git = probe_git(project_root);

    let paths = PathsInfo {
        project_root: project_root.to_string_lossy().to_string(),
        main_file: project_root
            .join(&settings.main_file)
            .to_string_lossy()
            .to_string(),
        images_dir: project_root
            .join(&settings.images_dir)
            .to_string_lossy()
            .to_string(),
        output_pdf: project_root
            .join(settings.resolved_output_pdf())
            .to_string_lossy()
            .to_string(),
        settings_file: project_root
            .join(SETTINGS_FILENAME)
            .to_string_lossy()
            .to_string(),
        package_cache_dir: cache_dir.map(|p| p.to_string_lossy().to_string()),
        package_data_dir: data_dir.map(|p| p.to_string_lossy().to_string()),
    };

    EnvironmentInfo {
        app_name: "Typlite".to_string(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        embedded_typst_version: embedded_typst_version().to_string(),
        system_cli,
        project_packages,
        cached_packages,
        fonts,
        paths,
        git,
    }
}

fn resolve_pkg_disk_path(
    spec: &str,
    cache_dir: Option<&Path>,
    data_dir: Option<&Path>,
) -> Option<PathBuf> {
    let stripped = spec.strip_prefix('@')?;
    let (ns, rest) = stripped.split_once('/')?;
    let (name, ver) = rest.split_once(':')?;
    for base in [data_dir, cache_dir].into_iter().flatten() {
        let candidate = base.join(ns).join(name).join(ver);
        if candidate.is_dir() {
            return Some(candidate);
        }
    }
    None
}

fn scan_package_root(root: &Path, source: &str, out: &mut Vec<CachedPackage>) {
    let Ok(namespaces) = fs::read_dir(root) else {
        return;
    };
    for ns_entry in namespaces.flatten() {
        let ns_path = ns_entry.path();
        if !ns_path.is_dir() {
            continue;
        }
        let ns_name = ns_entry.file_name().to_string_lossy().to_string();
        let Ok(pkgs) = fs::read_dir(&ns_path) else {
            continue;
        };
        for pkg_entry in pkgs.flatten() {
            let pkg_path = pkg_entry.path();
            if !pkg_path.is_dir() {
                continue;
            }
            let pkg_name = pkg_entry.file_name().to_string_lossy().to_string();
            let mut versions_map = BTreeMap::<String, ()>::new();
            if let Ok(vers) = fs::read_dir(&pkg_path) {
                for v_entry in vers.flatten() {
                    if v_entry.path().is_dir() {
                        versions_map.insert(v_entry.file_name().to_string_lossy().to_string(), ());
                    }
                }
            }
            if !versions_map.is_empty() {
                out.push(CachedPackage {
                    namespace: ns_name.clone(),
                    name: pkg_name,
                    versions: versions_map.into_keys().collect(),
                    source: source.to_string(),
                    path: pkg_path.to_string_lossy().to_string(),
                });
            }
        }
    }
}

pub fn probe_system_typst(configured_path: &str) -> SystemCliInfo {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if !configured_path.trim().is_empty() {
        candidates.push(PathBuf::from(configured_path.trim()));
    }
    candidates.push(PathBuf::from("typst"));
    #[cfg(windows)]
    if let Some(home) = dirs::home_dir() {
        candidates.push(home.join("tools").join("typst.exe"));
        candidates.push(home.join(".cargo").join("bin").join("typst.exe"));
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = dirs::home_dir() {
            candidates.push(home.join(".cargo").join("bin").join("typst"));
            candidates.push(home.join(".local").join("bin").join("typst"));
            candidates.push(home.join("tools").join("typst"));
        }
        candidates.push(PathBuf::from("/opt/homebrew/bin/typst"));
        candidates.push(PathBuf::from("/usr/local/bin/typst"));
    }

    for cand in candidates {
        let output = run_hidden(&cand, &["--version"]);
        if let Ok(out) = output {
            if out.status.success() {
                let ver = String::from_utf8_lossy(&out.stdout).trim().to_string();
                let resolved = if cand.as_os_str() == "typst" {
                    which_typst().unwrap_or_else(|| "typst".to_string())
                } else {
                    cand.to_string_lossy().to_string()
                };
                return SystemCliInfo {
                    found: true,
                    path: Some(resolved),
                    version: Some(ver),
                };
            }
        }
    }

    SystemCliInfo {
        found: false,
        path: None,
        version: None,
    }
}

fn which_typst() -> Option<String> {
    #[cfg(windows)]
    let out = run_hidden(Path::new("where.exe"), &["typst"]).ok()?;
    #[cfg(not(windows))]
    let out = run_hidden(Path::new("which"), &["typst"]).ok()?;

    if out.status.success() {
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .next()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    } else {
        None
    }
}

pub fn build_with_system_cli(
    project_root: &Path,
    settings: &ProjectSettings,
) -> Result<(String, u64), String> {
    let cli = probe_system_typst(&settings.system_typst_path);
    let bin = cli
        .path
        .ok_or_else(|| "System `typst` CLI not found on PATH or in settings".to_string())?;
    let out_rel = settings.resolved_output_pdf();
    let main_path = project_root.join(&settings.main_file);
    let out_path = project_root.join(&out_rel);

    let mut cmd = Command::new(&bin);
    cmd.current_dir(project_root)
        .arg("compile")
        .arg("--root")
        .arg(project_root)
        .arg(&main_path)
        .arg(&out_path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let output = cmd.output().map_err(|e| format!("Failed to invoke `{bin}`: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("System typst exited with status {}", output.status)
        } else {
            stderr
        });
    }
    let size = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
    Ok((out_rel, size))
}

fn probe_git(project_root: &Path) -> GitInfo {
    let branch = run_git(project_root, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let Some(branch_name) = branch else {
        return GitInfo {
            is_repo: false,
            branch: None,
            commit: None,
            dirty_count: 0,
        };
    };
    let commit = run_git(project_root, &["rev-parse", "--short", "HEAD"]);
    let dirty_count = run_git(project_root, &["status", "--porcelain"])
        .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count())
        .unwrap_or(0);

    GitInfo {
        is_repo: true,
        branch: Some(branch_name),
        commit,
        dirty_count,
    }
}

fn run_git(dir: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new("git");
    cmd.current_dir(dir).args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn run_hidden(bin: &Path, args: &[&str]) -> std::io::Result<std::process::Output> {
    let mut cmd = Command::new(bin);
    cmd.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.output()
}
