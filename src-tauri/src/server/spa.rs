use crate::app_state::AppState;
use axum::{
    body::Body,
    extract::State,
    http::{header, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use std::path::{Path, PathBuf};

pub fn safe_relative_path(raw: &str) -> Option<PathBuf> {
    let lower = raw.to_ascii_lowercase();
    if raw.contains('\\') || lower.contains("%2e") || lower.contains("%5c") {
        return None;
    }
    let decoded = percent_decode_str(raw).decode_utf8().ok()?;
    if decoded.contains('\\') || decoded.contains('\0') {
        return None;
    }
    let mut path = PathBuf::new();
    for segment in decoded.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return None;
        }
        path.push(segment);
    }
    Some(path)
}

fn resolve_inside(root: &Path, relative: &Path) -> Option<PathBuf> {
    let root = std::fs::canonicalize(root).ok()?;
    let candidate = std::fs::canonicalize(root.join(relative)).ok()?;
    if candidate.starts_with(root) && candidate.is_file() {
        Some(candidate)
    } else {
        None
    }
}

fn content_type(path: &Path) -> String {
    if path.extension().and_then(|value| value.to_str()) == Some("html") {
        return "text/html; charset=utf-8".into();
    }
    mime_guess::from_path(path)
        .first_or_octet_stream()
        .essence_str()
        .to_string()
}

pub async fn file_response(path: &Path, status: StatusCode) -> Response {
    match tokio::fs::read(path).await {
        Ok(bytes) => Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, content_type(path))
            .body(Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        Err(_) => super::json_error(StatusCode::NOT_FOUND, "文件不存在"),
    }
}

async fn named_file(state: &AppState, name: &str) -> Response {
    for root in [
        state.frontend_dir.clone(),
        state.workspace_root.join("public"),
    ] {
        let candidate = root.join(name);
        if candidate.is_file() {
            return file_response(&candidate, StatusCode::OK).await;
        }
    }
    super::json_error(StatusCode::NOT_FOUND, "文件不存在")
}

pub async fn mermaid_renderer(State(state): State<AppState>) -> Response {
    named_file(&state, "mermaid-renderer.js").await
}

pub async fn icon_svg(State(state): State<AppState>) -> Response {
    named_file(&state, "icon.svg").await
}

pub async fn spa_fallback(State(state): State<AppState>, method: Method, uri: Uri) -> Response {
    if uri.path() == "/api" || uri.path().starts_with("/api/") {
        return super::json_error(StatusCode::NOT_FOUND, "接口不存在");
    }
    if method != Method::GET && method != Method::HEAD {
        return super::json_error(StatusCode::NOT_FOUND, "接口不存在");
    }
    let raw = uri.path().trim_start_matches('/');
    if let Some(relative) = safe_relative_path(raw) {
        if !relative.as_os_str().is_empty() {
            if let Some(path) = resolve_inside(&state.frontend_dir, &relative) {
                return file_response(&path, StatusCode::OK).await;
            }
        }
    }
    let index = state.frontend_dir.join("index.html");
    if index.is_file() {
        file_response(&index, StatusCode::OK).await
    } else {
        super::json_error(StatusCode::NOT_FOUND, "前端资源不存在")
    }
}
