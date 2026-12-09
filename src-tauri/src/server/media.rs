use super::spa::{file_response, safe_relative_path};
use crate::app_state::AppState;
use axum::{
    extract::State,
    http::{StatusCode, Uri},
    response::Response,
};
use std::path::{Path, PathBuf};

fn resolve_inside(root: &Path, relative: &Path) -> Option<PathBuf> {
    let root = std::fs::canonicalize(root).ok()?;
    let candidate = std::fs::canonicalize(root.join(relative)).ok()?;
    if candidate.starts_with(root) && candidate.is_file() {
        Some(candidate)
    } else {
        None
    }
}

pub async fn serve_media(State(state): State<AppState>, uri: Uri) -> Response {
    let raw = uri.path().strip_prefix("/media/").unwrap_or_default();
    let Some(relative) = safe_relative_path(raw) else {
        return super::json_error(StatusCode::BAD_REQUEST, "非法媒体路径");
    };
    for root in [
        state.workspace_root.join("public/media"),
        state.frontend_dir.join("media"),
    ] {
        if let Some(path) = resolve_inside(&root, &relative) {
            return file_response(&path, StatusCode::OK).await;
        }
    }
    super::json_error(StatusCode::NOT_FOUND, "媒体文件不存在")
}
