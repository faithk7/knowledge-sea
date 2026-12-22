use super::{json_response, parse_json, ApiError};
use crate::app_state::AppState;
use crate::services::jobs as jobs_svc;
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::Response,
};
use serde::Deserialize;
use serde_json::json;

pub async fn list_jobs(State(state): State<AppState>) -> Result<Response, ApiError> {
    let jobs = jobs_svc::list_jobs(&state, None, None)?;
    Ok(json_response(StatusCode::OK, json!({ "jobs": jobs })))
}

pub async fn get_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let (job, logs) = jobs_svc::get_job(&state, &id)?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "job": job, "logs": logs }),
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum JobAction {
    Delete,
    Cancel,
    Retry,
    Up,
    Down,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobActionInput {
    action: JobAction,
    profile_id: Option<String>,
    prompt: Option<String>,
}

pub async fn job_action(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: JobActionInput = parse_json(&body)?;
    let updated = match input.action {
        JobAction::Delete => {
            jobs_svc::delete_job(&state, &id)?;
            return Ok(json_response(StatusCode::OK, json!({ "deleted": true })));
        }
        JobAction::Cancel => jobs_svc::cancel_job(&state, &id)?,
        JobAction::Retry => {
            jobs_svc::retry_job(&state, &id, input.profile_id.as_deref(), input.prompt.as_deref())?
        }
        JobAction::Up => jobs_svc::move_job(&state, &id, "up")?,
        JobAction::Down => jobs_svc::move_job(&state, &id, "down")?,
    };
    Ok(json_response(StatusCode::OK, json!({ "job": updated })))
}
