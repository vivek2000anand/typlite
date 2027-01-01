use crate::compiler::{BuildResult, CompileResult};
use crate::env_info::{build_with_system_cli, collect_env_info};
use crate::icon::{ICON_ICO_BYTES, ICON_SVG};
use crate::project::{
    expand_user_path, list_subdirectories, normalize_rel_path, safe_join, save_project_settings,
    scaffold_project, scan_project_tree, ProjectSettings,
};
use crate::state::{AppState, ProjectSnapshot, WsEvent};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Multipart, Path as AxumPath, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

const INDEX_HTML: &str = include_str!("../web/index.html");
const STYLE_CSS: &str = include_str!("../web/style.css");
const EDITOR_JS: &str = include_str!("../web/editor.js");
const MARKDOWN_EDITOR_JS: &str = include_str!("../web/markdown_editor.js");
const APP_JS: &str = include_str!("../web/app.js");

pub fn build_router(state: AppState) -> Router {
    Router::new()
        // Embedded static frontend
        .route("/", get(serve_index))
        .route("/style.css", get(serve_css))
        .route("/editor.js", get(serve_editor_js))
        .route("/markdown_editor.js", get(serve_markdown_editor_js))
        .route("/app.js", get(serve_app_js))
        .route("/icon.svg", get(serve_icon_svg))
        .route("/favicon.ico", get(serve_favicon))
        // Project & file APIs
        .route("/api/project", get(api_get_project))
        .route("/api/project/open", post(api_open_project))
        .route("/api/project/create", post(api_create_project))
        .route("/api/file", get(api_read_file))
        .route("/api/file", put(api_save_file))
        .route("/api/file", delete(api_delete_file))
        .route("/api/file/create", post(api_create_file))
        .route("/api/file/rename", post(api_rename_file))
        // Live buffer, compile, build, PDF & page SVGs
        .route("/api/buffer", post(api_update_buffer))
        .route("/api/compile", post(api_compile))
        .route("/api/build", post(api_build_pdf))
        .route("/api/pdf", get(api_get_pdf))
        .route("/api/page/{index}", get(api_get_page_svg))
        // Images & project assets
        .route("/api/asset/{*path}", get(api_get_asset))
        .route("/api/images/upload", post(api_upload_images))
        .route("/api/images/paste", post(api_paste_image))
        // Bidirectional jump & IDE autocomplete
        .route("/api/jump/to-preview", post(api_jump_to_preview))
        .route("/api/jump/to-source", post(api_jump_to_source))
        .route("/api/complete", post(api_complete))
        // Versions, environment, settings, folder browser & native dialogs
        .route("/api/env", get(api_get_env))
        .route("/api/settings", get(api_get_settings))
        .route("/api/settings", put(api_put_settings))
        .route("/api/fs/list", get(api_fs_list))
        .route("/api/dialog/open-folder", post(api_dialog_open_folder))
        .route("/api/dialog/new-project", post(api_dialog_new_project))
        .route("/api/dialog/add-images", post(api_dialog_add_images))
        .route("/api/reveal", post(api_reveal))
        // WebSocket live push
        .route("/ws", get(ws_handler))
        .with_state(state)
}

async fn serve_index() -> Html<&'static str> {
    Html(INDEX_HTML)
}

async fn serve_css() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/css; charset=utf-8")], STYLE_CSS)
}

async fn serve_editor_js() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "application/javascript; charset=utf-8")],
        EDITOR_JS,
    )
}

async fn serve_markdown_editor_js() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "application/javascript; charset=utf-8")],
        MARKDOWN_EDITOR_JS,
    )
}

async fn serve_app_js() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "application/javascript; charset=utf-8")],
        APP_JS,
    )
}

async fn serve_icon_svg() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "image/svg+xml")], ICON_SVG)
}

async fn serve_favicon() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "image/x-icon")], ICON_ICO_BYTES)
}

fn json_err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": msg.into() }))).into_response()
}

#[derive(Serialize)]
struct ProjectWithCompile {
    project: ProjectSnapshot,
    compile: CompileResult,
}

async fn api_get_project(State(state): State<AppState>) -> impl IntoResponse {
    let snap = state.snapshot().await;
    let existing = { state.ctx.read().await.last_compile.clone() };
    let compile = match existing {
        Some(c) => c,
        None => {
            let c = state.engine.compile(None, false).await;
            let mut ctx = state.ctx.write().await;
            ctx.last_compile = Some(c.clone());
            c
        }
    };
    Json(ProjectWithCompile {
        project: snap,
        compile,
    })
}

#[derive(Deserialize)]
struct OpenProjectReq {
    path: String,
}

async fn api_open_project(
    State(state): State<AppState>,
    Json(req): Json<OpenProjectReq>,
) -> Response {
    let trimmed = req.path.trim();
    if trimmed.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "Folder path cannot be empty");
    }
    let p = expand_user_path(trimmed);
    match state.switch_project(p).await {
        Ok((project, compile)) => Json(ProjectWithCompile { project, compile }).into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct CreateProjectReq {
    path: String,
    #[serde(default = "default_template")]
    template: String,
}

fn default_template() -> String {
    "icml".to_string()
}

async fn api_create_project(
    State(state): State<AppState>,
    Json(req): Json<CreateProjectReq>,
) -> Response {
    let trimmed = req.path.trim();
    if trimmed.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "Project path cannot be empty");
    }
    let dir = expand_user_path(trimmed);
    if let Err(e) = scaffold_project(&dir, &req.template) {
        return json_err(StatusCode::BAD_REQUEST, e);
    }
    match state.switch_project(dir).await {
        Ok((project, compile)) => Json(ProjectWithCompile { project, compile }).into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct PathQuery {
    path: String,
}

async fn api_read_file(
    State(state): State<AppState>,
    Query(q): Query<PathQuery>,
) -> Response {
    let root = { state.ctx.read().await.root.clone() };
    let Some(norm) = normalize_rel_path(&q.path) else {
        return json_err(StatusCode::BAD_REQUEST, "Invalid relative path");
    };
    let full = root.join(&norm);
    match fs::read_to_string(&full) {
        Ok(content) => Json(serde_json::json!({
            "path": norm,
            "content": content,
        }))
        .into_response(),
        Err(e) => json_err(StatusCode::NOT_FOUND, format!("Failed to read {norm}: {e}")),
    }
}

#[derive(Deserialize)]
struct SaveFileReq {
    path: String,
    content: String,
}

async fn api_save_file(
    State(state): State<AppState>,
    Json(req): Json<SaveFileReq>,
) -> Response {
    let (root, auto_build, output_pdf) = {
        let ctx = state.ctx.read().await;
        (
            ctx.root.clone(),
            ctx.settings.auto_build_on_save,
            ctx.settings.resolved_output_pdf(),
        )
    };
    let Some(norm) = normalize_rel_path(&req.path) else {
        return json_err(StatusCode::BAD_REQUEST, "Invalid relative path");
    };
    let full = root.join(&norm);
    if let Some(parent) = full.parent() {
        let _ = fs::create_dir_all(parent);
    }
    state.write_guard.mark_written(&norm);
    if let Err(e) = fs::write(&full, &req.content) {
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("Write failed: {e}"));
    }
    // Keep overlay synced or cleared since disk now matches
    state.engine.clear_buffer(norm.clone()).await;
    let compile = state.engine.compile(None, false).await;
    {
        let mut ctx = state.ctx.write().await;
        ctx.last_compile = Some(compile.clone());
    }
    let _ = state.events.send(WsEvent::CompileResult {
        result: compile.clone(),
    });

    let build = if auto_build && compile.ok {
        Some(state.engine.build_pdf(output_pdf).await)
    } else {
        None
    };

    Json(serde_json::json!({
        "ok": true,
        "path": norm,
        "compile": compile,
        "build": build,
    }))
    .into_response()
}

#[derive(Deserialize)]
struct CreateFileReq {
    path: String,
    #[serde(default)]
    is_dir: bool,
    #[serde(default)]
    content: String,
}

async fn api_create_file(
    State(state): State<AppState>,
    Json(req): Json<CreateFileReq>,
) -> Response {
    let root = { state.ctx.read().await.root.clone() };
    let Some(norm) = normalize_rel_path(&req.path) else {
        return json_err(StatusCode::BAD_REQUEST, "Invalid path");
    };
    let full = root.join(&norm);
    if full.exists() {
        return json_err(StatusCode::CONFLICT, format!("Already exists: {norm}"));
    }
    state.write_guard.mark_written(&norm);
    let res = if req.is_dir {
        fs::create_dir_all(&full)
    } else {
        if let Some(parent) = full.parent() {
            let _ = fs::create_dir_all(parent);
        }
        fs::write(&full, &req.content)
    };
    if let Err(e) = res {
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    let (files, images) = scan_project_tree(&root);
    Json(serde_json::json!({
        "ok": true,
        "path": norm,
        "files": files,
        "images": images,
    }))
    .into_response()
}

async fn api_delete_file(
    State(state): State<AppState>,
    Query(q): Query<PathQuery>,
) -> Response {
    let root = { state.ctx.read().await.root.clone() };
    let Some(norm) = normalize_rel_path(&q.path) else {
        return json_err(StatusCode::BAD_REQUEST, "Invalid path");
    };
    let full = root.join(&norm);
    if !full.exists() {
        return json_err(StatusCode::NOT_FOUND, "Path not found");
    }
    state.write_guard.mark_written(&norm);
    let res = if full.is_dir() {
        fs::remove_dir_all(&full)
    } else {
        fs::remove_file(&full)
    };
    if let Err(e) = res {
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    state.engine.clear_buffer(norm).await;
    let (files, images) = scan_project_tree(&root);
    Json(serde_json::json!({
        "ok": true,
        "files": files,
        "images": images,
    }))
    .into_response()
}

#[derive(Deserialize)]
struct RenameFileReq {
    from: String,
    to: String,
}

async fn api_rename_file(
    State(state): State<AppState>,
    Json(req): Json<RenameFileReq>,
) -> Response {
    let root = { state.ctx.read().await.root.clone() };
    let (Some(from_norm), Some(to_norm)) = (normalize_rel_path(&req.from), normalize_rel_path(&req.to)) else {
        return json_err(StatusCode::BAD_REQUEST, "Invalid path");
    };
    let from_full = root.join(&from_norm);
    let to_full = root.join(&to_norm);
    if !from_full.exists() {
        return json_err(StatusCode::NOT_FOUND, "Source path not found");
    }
    if let Some(parent) = to_full.parent() {
        let _ = fs::create_dir_all(parent);
    }
    state.write_guard.mark_written(&from_norm);
    state.write_guard.mark_written(&to_norm);
    if let Err(e) = fs::rename(&from_full, &to_full) {
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    state.engine.clear_buffer(from_norm).await;
    let (files, images) = scan_project_tree(&root);
    Json(serde_json::json!({
        "ok": true,
        "to": to_norm,
        "files": files,
        "images": images,
    }))
    .into_response()
}

#[derive(Deserialize)]
struct UpdateBufferReq {
    path: String,
    content: String,
    #[serde(default = "default_true")]
    compile: bool,
}

fn default_true() -> bool {
    true
}

async fn api_update_buffer(
    State(state): State<AppState>,
    Json(req): Json<UpdateBufferReq>,
) -> Response {
    let Some(norm) = normalize_rel_path(&req.path) else {
        return json_err(StatusCode::BAD_REQUEST, "Invalid path");
    };
    let result = state
        .engine
        .update_buffer(norm, req.content, req.compile)
        .await;
    if let Some(ref c) = result {
        let mut ctx = state.ctx.write().await;
        ctx.last_compile = Some(c.clone());
    }
    Json(serde_json::json!({
        "ok": true,
        "compile": result,
    }))
    .into_response()
}

async fn api_compile(State(state): State<AppState>) -> impl IntoResponse {
    let compile = state.engine.compile(None, true).await;
    {
        let mut ctx = state.ctx.write().await;
        ctx.last_compile = Some(compile.clone());
    }
    let _ = state.events.send(WsEvent::CompileResult {
        result: compile.clone(),
    });
    Json(compile)
}

#[derive(Deserialize, Default)]
struct BuildReq {
    #[serde(default)]
    use_system_cli: bool,
}

async fn api_build_pdf(
    State(state): State<AppState>,
    payload: Option<Json<BuildReq>>,
) -> impl IntoResponse {
    let use_cli = payload.map(|p| p.0.use_system_cli).unwrap_or(false);
    let (root, settings) = {
        let ctx = state.ctx.read().await;
        (ctx.root.clone(), ctx.settings.clone())
    };
    let output_rel = settings.resolved_output_pdf();
    state.write_guard.mark_written(&output_rel);

    if use_cli {
        let start = Instant::now();
        let root_clone = root.clone();
        let settings_clone = settings.clone();
        let cli_res =
            tokio::task::spawn_blocking(move || build_with_system_cli(&root_clone, &settings_clone))
                .await
                .unwrap_or_else(|e| Err(e.to_string()));
        let res = match cli_res {
            Ok((out_path, size_bytes)) => BuildResult {
                ok: true,
                output_path: out_path,
                size_bytes,
                page_count: 0,
                duration_ms: start.elapsed().as_millis() as u64,
                method: "system-cli".to_string(),
                error: None,
            },
            Err(err) => BuildResult {
                ok: false,
                output_path: output_rel,
                size_bytes: 0,
                page_count: 0,
                duration_ms: start.elapsed().as_millis() as u64,
                method: "system-cli".to_string(),
                error: Some(err),
            },
        };
        return Json(res);
    }

    let res = state.engine.build_pdf(output_rel).await;
    Json(res)
}

async fn api_get_pdf(State(state): State<AppState>) -> Response {
    let out_name = { state.ctx.read().await.settings.resolved_output_pdf() };
    match state.engine.latest_pdf_bytes().await {
        Ok(bytes) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "application/pdf".to_string()),
                (
                    header::CONTENT_DISPOSITION,
                    format!("inline; filename=\"{out_name}\""),
                ),
                (header::CACHE_CONTROL, "no-store".to_string()),
            ],
            bytes,
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct PageSvgQuery {
    #[serde(default)]
    h: Option<String>,
}

async fn api_get_page_svg(
    State(state): State<AppState>,
    AxumPath(index): AxumPath<usize>,
    Query(q): Query<PageSvgQuery>,
) -> Response {
    match state.engine.get_page_svg(index, q.h).await {
        Some((svg, hash)) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "image/svg+xml; charset=utf-8".to_string()),
                (header::ETAG, format!("\"{hash}\"")),
                (header::CACHE_CONTROL, "no-cache".to_string()),
            ],
            svg,
        )
            .into_response(),
        None => json_err(StatusCode::NOT_FOUND, "Page not rendered"),
    }
}

async fn api_get_asset(
    State(state): State<AppState>,
    AxumPath(rel): AxumPath<String>,
) -> Response {
    let root = { state.ctx.read().await.root.clone() };
    let Some(full) = safe_join(&root, &rel) else {
        return json_err(StatusCode::BAD_REQUEST, "Invalid asset path");
    };
    let Ok(bytes) = fs::read(&full) else {
        return json_err(StatusCode::NOT_FOUND, "Asset not found");
    };
    let mime = mime_guess::from_path(&full)
        .first_or_octet_stream()
        .essence_str()
        .to_string();
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, "no-cache".to_string()),
        ],
        bytes,
    )
        .into_response()
}

async fn api_upload_images(
    State(state): State<AppState>,
    mut multipart: Multipart,
) -> Response {
    let (root, images_dir) = {
        let ctx = state.ctx.read().await;
        (ctx.root.clone(), ctx.settings.images_dir.clone())
    };
    let target_dir = root.join(normalize_rel_path(&images_dir).unwrap_or_else(|| "images".to_string()));
    if let Err(e) = fs::create_dir_all(&target_dir) {
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }

    let mut saved = Vec::new();
    while let Ok(Some(field)) = multipart.next_field().await {
        let raw_name = field
            .file_name()
            .map(sanitize_filename)
            .unwrap_or_else(|| "image.png".to_string());
        let Ok(data) = field.bytes().await else {
            continue;
        };
        let dest_path = unique_dest_path(&target_dir, &raw_name);
        let rel = dest_path
            .strip_prefix(&root)
            .unwrap_or(&dest_path)
            .to_string_lossy()
            .replace('\\', "/");
        state.write_guard.mark_written(&rel);
        if fs::write(&dest_path, &data).is_ok() {
            saved.push(rel);
        }
    }

    let (files, images) = scan_project_tree(&root);
    Json(serde_json::json!({
        "ok": true,
        "saved": saved,
        "files": files,
        "images": images,
    }))
    .into_response()
}

#[derive(Deserialize)]
struct PasteImageReq {
    filename: Option<String>,
    data_base64: String,
}

async fn api_paste_image(
    State(state): State<AppState>,
    Json(req): Json<PasteImageReq>,
) -> Response {
    let (root, images_dir) = {
        let ctx = state.ctx.read().await;
        (ctx.root.clone(), ctx.settings.images_dir.clone())
    };
    let target_dir = root.join(normalize_rel_path(&images_dir).unwrap_or_else(|| "images".to_string()));
    if let Err(e) = fs::create_dir_all(&target_dir) {
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    let clean_b64 = req
        .data_base64
        .split_once(",")
        .map(|(_, b)| b)
        .unwrap_or(&req.data_base64);
    let Ok(bytes) = decode_base64(clean_b64) else {
        return json_err(StatusCode::BAD_REQUEST, "Invalid base64 image payload");
    };
    let fname = req
        .filename
        .map(|s| sanitize_filename(&s))
        .unwrap_or_else(|| {
            let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
            format!("paste-{stamp}.png")
        });
    let dest_path = unique_dest_path(&target_dir, &fname);
    let rel = dest_path
        .strip_prefix(&root)
        .unwrap_or(&dest_path)
        .to_string_lossy()
        .replace('\\', "/");
    state.write_guard.mark_written(&rel);
    if let Err(e) = fs::write(&dest_path, &bytes) {
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    let (files, images) = scan_project_tree(&root);
    Json(serde_json::json!({
        "ok": true,
        "path": rel,
        "files": files,
        "images": images,
    }))
    .into_response()
}

#[derive(Deserialize)]
struct JumpToPreviewReq {
    file: String,
    offset_utf16: usize,
}

async fn api_jump_to_preview(
    State(state): State<AppState>,
    Json(req): Json<JumpToPreviewReq>,
) -> impl IntoResponse {
    let targets = state
        .engine
        .jump_to_preview(req.file, req.offset_utf16)
        .await;
    Json(serde_json::json!({ "targets": targets }))
}

#[derive(Deserialize)]
struct JumpToSourceReq {
    page: usize,
    x_pt: f64,
    y_pt: f64,
}

async fn api_jump_to_source(
    State(state): State<AppState>,
    Json(req): Json<JumpToSourceReq>,
) -> impl IntoResponse {
    let res = state
        .engine
        .jump_to_source(req.page, req.x_pt, req.y_pt)
        .await;
    Json(res)
}

#[derive(Deserialize)]
struct CompleteReq {
    file: String,
    offset_utf16: usize,
    #[serde(default)]
    explicit: bool,
    #[serde(default)]
    content: Option<String>,
}

async fn api_complete(
    State(state): State<AppState>,
    Json(req): Json<CompleteReq>,
) -> impl IntoResponse {
    let res = state
        .engine
        .complete(req.file, req.offset_utf16, req.explicit, req.content)
        .await;
    Json(res)
}

async fn api_get_env(State(state): State<AppState>) -> impl IntoResponse {
    let (root, settings) = {
        let ctx = state.ctx.read().await;
        (ctx.root.clone(), ctx.settings.clone())
    };
    let fonts = state.engine.get_fonts().await;
    let used = state.engine.get_used_packages().await;
    let env = tokio::task::spawn_blocking(move || collect_env_info(&root, &settings, used, fonts))
        .await
        .expect("env info task panicked");
    Json(env)
}

async fn api_get_settings(State(state): State<AppState>) -> impl IntoResponse {
    let settings = { state.ctx.read().await.settings.clone() };
    Json(settings)
}

async fn api_put_settings(
    State(state): State<AppState>,
    Json(mut new_settings): Json<ProjectSettings>,
) -> Response {
    new_settings.settings_version = new_settings
        .settings_version
        .max(crate::project::CURRENT_SETTINGS_VERSION);
    let (root, main_changed, fonts_changed) = {
        let mut ctx = state.ctx.write().await;
        let main_changed = ctx.settings.main_file != new_settings.main_file;
        let fonts_changed = ctx.settings.custom_font_paths != new_settings.custom_font_paths;
        if let Err(e) = save_project_settings(&ctx.root, &new_settings) {
            return json_err(StatusCode::INTERNAL_SERVER_ERROR, e);
        }
        ctx.settings = new_settings.clone();
        (ctx.root.clone(), main_changed, fonts_changed)
    };

    if fonts_changed {
        let _ = state
            .engine
            .reload_fonts(new_settings.custom_font_paths.clone())
            .await;
    }

    let compile = if main_changed || fonts_changed {
        let c = state
            .engine
            .compile(Some(new_settings.main_file.clone()), false)
            .await;
        {
            let mut ctx = state.ctx.write().await;
            ctx.last_compile = Some(c.clone());
        }
        let _ = state.events.send(WsEvent::CompileResult { result: c.clone() });
        Some(c)
    } else {
        None
    };

    let _ = root;
    Json(serde_json::json!({
        "ok": true,
        "settings": new_settings,
        "compile": compile,
    }))
    .into_response()
}

#[derive(Deserialize)]
struct FsListQuery {
    path: Option<String>,
    #[serde(default)]
    show_hidden: bool,
}

async fn api_fs_list(State(state): State<AppState>, Query(q): Query<FsListQuery>) -> Response {
    let project_root = { state.ctx.read().await.root.clone() };
    let target = match q.path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => expand_user_path(raw),
        None => project_root
            .parent()
            .map(Path::to_path_buf)
            .filter(|p| p.is_dir())
            .unwrap_or_else(|| project_root.clone()),
    };
    match list_subdirectories(&target, &project_root, q.show_hidden) {
        Ok(listing) => Json(listing).into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e),
    }
}

#[cfg(all(windows, feature = "desktop"))]
async fn api_dialog_open_folder(State(state): State<AppState>) -> Response {
    if !state.runtime.native_dialogs {
        return json_err(
            StatusCode::NOT_IMPLEMENTED,
            "Native OS dialogs are disabled in web mode; use /api/fs/list and /api/project/open",
        );
    }
    let start_dir = { state.ctx.read().await.root.clone() };
    let picked = tokio::task::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_title("Open Typst Project Folder")
            .set_directory(start_dir)
            .pick_folder()
    })
    .await
    .ok()
    .flatten();

    let Some(folder) = picked else {
        return Json(serde_json::json!({ "cancelled": true })).into_response();
    };
    match state.switch_project(folder).await {
        Ok((project, compile)) => Json(serde_json::json!({
            "cancelled": false,
            "project": project,
            "compile": compile,
        }))
        .into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e),
    }
}

#[cfg(not(all(windows, feature = "desktop")))]
async fn api_dialog_open_folder() -> Response {
    json_err(
        StatusCode::NOT_IMPLEMENTED,
        "Native OS dialogs are unavailable in web-only builds; use /api/fs/list and /api/project/open",
    )
}

#[derive(Deserialize)]
#[cfg_attr(not(all(windows, feature = "desktop")), allow(dead_code))]
struct DialogNewProjectReq {
    name: String,
    #[serde(default = "default_template")]
    template: String,
}

#[cfg(all(windows, feature = "desktop"))]
async fn api_dialog_new_project(
    State(state): State<AppState>,
    Json(req): Json<DialogNewProjectReq>,
) -> Response {
    if !state.runtime.native_dialogs {
        return json_err(
            StatusCode::NOT_IMPLEMENTED,
            "Native OS dialogs are disabled in web mode; use /api/project/create",
        );
    }
    let safe_name = sanitize_filename(&req.name);
    if safe_name.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "Project name cannot be empty");
    }
    let start_dir = {
        state
            .ctx
            .read()
            .await
            .root
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."))
    };
    let picked = tokio::task::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_title("Choose Parent Folder for New Typst Paper")
            .set_directory(start_dir)
            .pick_folder()
    })
    .await
    .ok()
    .flatten();

    let Some(parent) = picked else {
        return Json(serde_json::json!({ "cancelled": true })).into_response();
    };
    let project_dir = parent.join(&safe_name);
    if let Err(e) = scaffold_project(&project_dir, &req.template) {
        return json_err(StatusCode::BAD_REQUEST, e);
    }
    match state.switch_project(project_dir).await {
        Ok((project, compile)) => Json(serde_json::json!({
            "cancelled": false,
            "project": project,
            "compile": compile,
        }))
        .into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e),
    }
}

#[cfg(not(all(windows, feature = "desktop")))]
async fn api_dialog_new_project(Json(_req): Json<DialogNewProjectReq>) -> Response {
    json_err(
        StatusCode::NOT_IMPLEMENTED,
        "Native OS dialogs are unavailable in web-only builds; use /api/project/create",
    )
}

#[cfg(all(windows, feature = "desktop"))]
async fn api_dialog_add_images(State(state): State<AppState>) -> Response {
    if !state.runtime.native_dialogs {
        return json_err(
            StatusCode::NOT_IMPLEMENTED,
            "Native OS dialogs are disabled in web mode; use /api/images/upload",
        );
    }
    let (root, images_dir) = {
        let ctx = state.ctx.read().await;
        (ctx.root.clone(), ctx.settings.images_dir.clone())
    };
    let picked = tokio::task::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_title("Add Images to Project")
            .add_filter(
                "Images (SVG, PNG, JPEG, WebP, GIF)",
                &["svg", "png", "jpg", "jpeg", "webp", "gif", "bmp"],
            )
            .pick_files()
    })
    .await
    .ok()
    .flatten();

    let Some(files_picked) = picked else {
        return Json(serde_json::json!({ "cancelled": true })).into_response();
    };

    let target_dir = root.join(normalize_rel_path(&images_dir).unwrap_or_else(|| "images".to_string()));
    let _ = fs::create_dir_all(&target_dir);

    let mut copied = Vec::new();
    for src in files_picked {
        let fname = src
            .file_name()
            .and_then(|n| n.to_str())
            .map(sanitize_filename)
            .unwrap_or_else(|| "image.png".to_string());
        let dest = unique_dest_path(&target_dir, &fname);
        let rel = dest
            .strip_prefix(&root)
            .unwrap_or(&dest)
            .to_string_lossy()
            .replace('\\', "/");
        state.write_guard.mark_written(&rel);
        if fs::copy(&src, &dest).is_ok() {
            copied.push(rel);
        }
    }

    let (files, images) = scan_project_tree(&root);
    Json(serde_json::json!({
        "cancelled": false,
        "copied": copied,
        "files": files,
        "images": images,
    }))
    .into_response()
}

#[cfg(not(all(windows, feature = "desktop")))]
async fn api_dialog_add_images() -> Response {
    json_err(
        StatusCode::NOT_IMPLEMENTED,
        "Native OS dialogs are unavailable in web-only builds; use /api/images/upload",
    )
}

#[derive(Deserialize)]
struct RevealReq {
    target: String, // "project" | "images" | "pdf" | "path" | "open_pdf"
    path: Option<String>,
}

async fn api_reveal(State(state): State<AppState>, Json(req): Json<RevealReq>) -> Response {
    let (root, settings) = {
        let ctx = state.ctx.read().await;
        (ctx.root.clone(), ctx.settings.clone())
    };

    let target_path: PathBuf = match req.target.as_str() {
        "project" => root,
        "images" => {
            let p = root.join(&settings.images_dir);
            let _ = fs::create_dir_all(&p);
            p
        }
        "pdf" | "open_pdf" => root.join(settings.resolved_output_pdf()),
        "path" => match req.path {
            Some(p) => {
                let pb = PathBuf::from(&p);
                if pb.is_absolute() {
                    pb
                } else {
                    root.join(p)
                }
            }
            None => root,
        },
        _ => root,
    };

    if !target_path.exists() {
        return json_err(
            StatusCode::NOT_FOUND,
            format!("Path does not exist yet: {}", target_path.display()),
        );
    }

    let open_res = if req.target == "open_pdf" {
        open::that(&target_path).map_err(|e| e.to_string())
    } else if target_path.is_file() {
        #[cfg(windows)]
        {
            std::process::Command::new("explorer.exe")
                .arg(format!("/select,{}", target_path.display()))
                .spawn()
                .map(|_| ())
                .map_err(|e| e.to_string())
        }
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .arg("-R")
                .arg(&target_path)
                .spawn()
                .map(|_| ())
                .map_err(|e| e.to_string())
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            open::that(target_path.parent().unwrap_or(&target_path)).map_err(|e| e.to_string())
        }
    } else {
        open::that(&target_path).map_err(|e| e.to_string())
    };

    match open_res {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn ws_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(|socket| handle_ws(socket, state))
}

async fn handle_ws(socket: WebSocket, state: AppState) {
    let (mut sender, mut receiver) = socket.split();
    let mut rx = state.events.subscribe();

    let send_task = tokio::spawn(async move {
        while let Ok(evt) = rx.recv().await {
            if let Ok(text) = serde_json::to_string(&evt) {
                if sender.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
        }
    });

    while let Some(Ok(msg)) = receiver.next().await {
        if matches!(msg, Message::Close(_)) {
            break;
        }
    }
    send_task.abort();
}

fn sanitize_filename(name: &str) -> String {
    let base = Path::new(name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    base.chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect::<String>()
        .trim()
        .to_string()
}

fn unique_dest_path(dir: &Path, filename: &str) -> PathBuf {
    let initial = dir.join(filename);
    if !initial.exists() {
        return initial;
    }
    let stem = Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("image");
    let ext = Path::new(filename)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    for i in 1..1000 {
        let cand = if ext.is_empty() {
            dir.join(format!("{stem}-{i}"))
        } else {
            dir.join(format!("{stem}-{i}.{ext}"))
        };
        if !cand.exists() {
            return cand;
        }
    }
    initial
}

/// Tiny zero-dependency RFC 4648 base64 decoder for clipboard image pastes.
fn decode_base64(input: &str) -> Result<Vec<u8>, ()> {
    let bytes: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if bytes.len() % 4 != 0 {
        return Err(());
    }
    let val = |b: u8| -> Result<u8, ()> {
        match b {
            b'A'..=b'Z' => Ok(b - b'A'),
            b'a'..=b'z' => Ok(b - b'a' + 26),
            b'0'..=b'9' => Ok(b - b'0' + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err(()),
        }
    };
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for chunk in bytes.chunks_exact(4) {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3])?;
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}
