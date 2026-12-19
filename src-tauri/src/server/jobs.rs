use super::{json_response, parse_json, ApiError};
use crate::app_state::AppState;
use crate::domain::JobStatus;
use crate::store::db::{lock_db, now_iso};
use crate::worker::runner::sync_job_side_effects;
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::Response,
};
use serde::Deserialize;
use serde_json::json;

pub async fn list_jobs(State(state): State<AppState>) -> Result<Response, ApiError> {
    let jobs = state.queue.list_jobs(None)?;
    Ok(json_response(StatusCode::OK, json!({ "jobs": jobs })))
}

pub async fn get_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let Some(job) = state.queue.get_job(&id)? else {
        return Err(ApiError::not_found("任务不存在"));
    };
    let logs = state.queue.list_logs(&id)?;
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

fn status_name(status: JobStatus) -> String {
    serde_json::to_string(&status)
        .unwrap_or_else(|_| "\"unknown\"".into())
        .trim_matches('"')
        .to_string()
}

fn ensure_profile(state: &AppState, profile_id: &str) -> Result<(), ApiError> {
    if state.profiles()?.profiles.contains_key(profile_id) {
        Ok(())
    } else {
        Err(ApiError::bad(format!("未知 Harness Profile：{profile_id}")))
    }
}

fn update_generation_metadata(
    state: &AppState,
    job: &crate::domain::Job,
    prompt: Option<&str>,
    profile_id: Option<&str>,
) -> Result<(), ApiError> {
    if job.job_type != "generate_article" {
        return Ok(());
    }
    let payload: serde_json::Value = serde_json::from_str(&job.payload_json)?;
    let Some(topic_id) = payload.get("topicId").and_then(serde_json::Value::as_str) else {
        return Ok(());
    };
    if prompt.is_none() && profile_id.is_none() {
        return Ok(());
    }
    let conn = lock_db(&state.state.db)?;
    conn.execute(
        "UPDATE topics SET prompt = COALESCE(?, prompt), profile_id = COALESCE(?, profile_id), updated_at = ? WHERE id = ?",
        rusqlite::params![prompt, profile_id, now_iso(), topic_id],
    )?;
    Ok(())
}

pub async fn job_action(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: JobActionInput = parse_json(&body)?;
    let Some(job) = state.queue.get_job(&id)? else {
        return Err(ApiError::not_found("任务不存在"));
    };
    let updated = match input.action {
        JobAction::Delete => {
            if !state.queue.delete_finished_job(&id)? {
                return Err(ApiError::conflict("只能删除已结束的任务记录"));
            }
            return Ok(json_response(StatusCode::OK, json!({ "deleted": true })));
        }
        JobAction::Cancel => {
            if matches!(
                job.status,
                JobStatus::Done | JobStatus::Failed | JobStatus::Cancelled
            ) {
                return Err(ApiError::conflict(format!(
                    "当前状态 {} 不能取消",
                    status_name(job.status)
                )));
            }
            let job = state
                .queue
                .cancel_job(&id)?
                .ok_or_else(|| ApiError::not_found("任务不存在"))?;
            if job.status == JobStatus::Cancelled {
                sync_job_side_effects(&state.state, &job, job.status);
            }
            job
        }
        JobAction::Retry => {
            if !matches!(job.status, JobStatus::Failed | JobStatus::Cancelled) {
                return Err(ApiError::conflict(format!(
                    "当前状态 {} 不能重试",
                    status_name(job.status)
                )));
            }
            if let Some(profile_id) = &input.profile_id {
                ensure_profile(&state, profile_id)?;
            }
            let mut payload_json = None;
            if let Some(prompt) = input.prompt.as_deref() {
                if job.job_type != "generate_article" {
                    return Err(ApiError::bad("只有研究生成任务支持修改 prompt"));
                }
                let mut payload: serde_json::Value = serde_json::from_str(&job.payload_json)?;
                payload["prompt"] = serde_json::Value::String(prompt.to_string());
                payload_json = Some(payload.to_string());
            }
            let job = state
                .queue
                .retry_job(&id, input.profile_id.as_deref(), payload_json.as_deref())?
                .ok_or_else(|| ApiError::not_found("任务不存在"))?;
            update_generation_metadata(
                &state,
                &job,
                input.prompt.as_deref(),
                input.profile_id.as_deref(),
            )?;
            if job.status == JobStatus::Queued {
                sync_job_side_effects(&state.state, &job, job.status);
            }
            job
        }
        JobAction::Up | JobAction::Down => {
            if job.status != JobStatus::Queued {
                return Err(ApiError::conflict("只有排队中的任务才能调整优先级"));
            }
            let direction = if matches!(input.action, JobAction::Up) {
                "up"
            } else {
                "down"
            };
            state
                .queue
                .move_job(&id, direction)?
                .ok_or_else(|| ApiError::not_found("任务不存在"))?
        }
    };
    Ok(json_response(StatusCode::OK, json!({ "job": updated })))
}
