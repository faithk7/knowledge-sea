use super::{json_response, parse_json, ApiError};
use crate::app_state::AppState;
use crate::services::export::{self as export_svc, PublishInput, TargetInput};
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::Response,
};
use serde_json::{json, Value};

pub use crate::services::export::{
    augmented_path, detect_ku_environment, detect_local_uuap_username, ku_bash_command,
    query_ku_user_info, resolve_ku_bin, resolve_python3, resolve_uuap_username,
};

pub async fn prepare_wechat(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    _body: Bytes,
) -> Result<Response, ApiError> {
    let payload = export_svc::prepare_article_export(&state, &slug)?;
    Ok(json_response(StatusCode::OK, payload))
}

// X Articles intentionally uses the same local prepare payload as WeChat MP.
pub async fn prepare_x_article(
    state: State<AppState>,
    slug: Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    prepare_wechat(state, slug, body).await
}

pub async fn export_targets(State(state): State<AppState>) -> Result<Response, ApiError> {
    let payload = export_svc::export_targets(&state).await?;
    Ok(json_response(StatusCode::OK, payload))
}

pub async fn preflight_baidu_ku(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: PublishInput = parse_json(&body)?;
    let payload = export_svc::preflight_baidu_ku(&state, &slug, &input).await?;
    Ok(json_response(StatusCode::OK, payload))
}

pub async fn enqueue_baidu_ku(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: PublishInput = parse_json(&body)?;
    let (job, deduplicated) = export_svc::enqueue_baidu_ku(&state, &slug, input)?;
    Ok(json_response(
        if deduplicated {
            StatusCode::OK
        } else {
            StatusCode::ACCEPTED
        },
        json!({ "job": job, "deduplicated": deduplicated }),
    ))
}

pub async fn list_publish_targets(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Response, ApiError> {
    let targets = export_svc::list_publish_targets(&state, &slug)?;
    Ok(json_response(StatusCode::OK, json!({ "targets": targets })))
}

pub async fn put_publish_target(
    State(state): State<AppState>,
    Path((slug, target)): Path<(String, String)>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: TargetInput = parse_json(&body)?;
    let record = export_svc::put_publish_target(&state, &slug, &target, &input)?;
    Ok(json_response(StatusCode::OK, json!({ "target": record })))
}

pub async fn get_publish_settings(State(state): State<AppState>) -> Result<Response, ApiError> {
    let (settings, detected) = export_svc::get_publish_settings(&state).await?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "settings": settings, "detected": detected }),
    ))
}

pub async fn put_publish_settings(
    State(state): State<AppState>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: Value = parse_json(&body)?;
    let settings = input.get("settings").cloned().unwrap_or(Value::Null);
    let settings = export_svc::put_publish_settings(&state, &settings)?;
    Ok(json_response(StatusCode::OK, json!({ "settings": settings })))
}
