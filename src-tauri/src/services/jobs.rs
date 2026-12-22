use super::{ServiceError, ServiceResult};
use crate::app_state::AppState;
use crate::domain::{Job, JobLog, JobStatus};
use crate::store::db::{lock_db, now_iso};
use crate::worker::runner::sync_job_side_effects;

fn status_name(status: JobStatus) -> String {
    serde_json::to_string(&status)
        .unwrap_or_else(|_| "\"unknown\"".into())
        .trim_matches('"')
        .to_string()
}

fn ensure_profile(state: &AppState, profile_id: &str) -> ServiceResult<()> {
    if state.profiles()?.profiles.contains_key(profile_id) {
        Ok(())
    } else {
        Err(ServiceError::bad(format!(
            "未知 Harness Profile：{profile_id}"
        )))
    }
}

fn update_generation_metadata(
    state: &AppState,
    job: &Job,
    prompt: Option<&str>,
    profile_id: Option<&str>,
) -> ServiceResult<()> {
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

pub fn list_jobs(
    state: &AppState,
    status: Option<JobStatus>,
    limit: Option<usize>,
) -> ServiceResult<Vec<Job>> {
    let mut jobs = if status.is_some() {
        state.queue.list_jobs(Some(limit.unwrap_or(500).max(500)))?
    } else {
        state.queue.list_jobs(limit)?
    };
    if let Some(status) = status {
        jobs.retain(|job| job.status == status);
        if let Some(limit) = limit {
            jobs.truncate(limit);
        }
    }
    Ok(jobs)
}

pub fn get_job(state: &AppState, id: &str) -> ServiceResult<(Job, Vec<JobLog>)> {
    let Some(job) = state.queue.get_job(id)? else {
        return Err(ServiceError::not_found("任务不存在"));
    };
    let logs = state.queue.list_logs(id)?;
    Ok((job, logs))
}

pub fn list_job_logs(
    state: &AppState,
    id: &str,
    since_id: Option<i64>,
    limit: Option<usize>,
) -> ServiceResult<Vec<JobLog>> {
    if state.queue.get_job(id)?.is_none() {
        return Err(ServiceError::not_found("任务不存在"));
    }
    let mut logs = state.queue.list_logs(id)?;
    if let Some(since_id) = since_id {
        logs.retain(|log| log.id > since_id);
    }
    if let Some(limit) = limit {
        logs.truncate(limit);
    }
    Ok(logs)
}

pub fn delete_job(state: &AppState, id: &str) -> ServiceResult<()> {
    if state.queue.get_job(id)?.is_none() {
        return Err(ServiceError::not_found("任务不存在"));
    }
    if !state.queue.delete_finished_job(id)? {
        return Err(ServiceError::conflict("只能删除已结束的任务记录"));
    }
    Ok(())
}

pub fn cancel_job(state: &AppState, id: &str) -> ServiceResult<Job> {
    let Some(job) = state.queue.get_job(id)? else {
        return Err(ServiceError::not_found("任务不存在"));
    };
    if matches!(
        job.status,
        JobStatus::Done | JobStatus::Failed | JobStatus::Cancelled
    ) {
        return Err(ServiceError::conflict(format!(
            "当前状态 {} 不能取消",
            status_name(job.status)
        )));
    }
    let job = state
        .queue
        .cancel_job(id)?
        .ok_or_else(|| ServiceError::not_found("任务不存在"))?;
    if job.status == JobStatus::Cancelled {
        sync_job_side_effects(&state.state, &job, job.status);
    }
    Ok(job)
}

pub fn retry_job(
    state: &AppState,
    id: &str,
    profile_id: Option<&str>,
    prompt: Option<&str>,
) -> ServiceResult<Job> {
    let Some(job) = state.queue.get_job(id)? else {
        return Err(ServiceError::not_found("任务不存在"));
    };
    if !matches!(job.status, JobStatus::Failed | JobStatus::Cancelled) {
        return Err(ServiceError::conflict(format!(
            "当前状态 {} 不能重试",
            status_name(job.status)
        )));
    }
    if let Some(profile_id) = profile_id {
        ensure_profile(state, profile_id)?;
    }
    let mut payload_json = None;
    if let Some(prompt) = prompt {
        if job.job_type != "generate_article" {
            return Err(ServiceError::bad("只有研究生成任务支持修改 prompt"));
        }
        let mut payload: serde_json::Value = serde_json::from_str(&job.payload_json)?;
        payload["prompt"] = serde_json::Value::String(prompt.to_string());
        payload_json = Some(payload.to_string());
    }
    let job = state
        .queue
        .retry_job(id, profile_id, payload_json.as_deref())?
        .ok_or_else(|| ServiceError::not_found("任务不存在"))?;
    update_generation_metadata(state, &job, prompt, profile_id)?;
    if job.status == JobStatus::Queued {
        sync_job_side_effects(&state.state, &job, job.status);
    }
    Ok(job)
}

pub fn move_job(state: &AppState, id: &str, direction: &str) -> ServiceResult<Job> {
    let Some(job) = state.queue.get_job(id)? else {
        return Err(ServiceError::not_found("任务不存在"));
    };
    if job.status != JobStatus::Queued {
        return Err(ServiceError::conflict("只有排队中的任务才能调整优先级"));
    }
    if direction != "up" && direction != "down" {
        return Err(ServiceError::bad("direction 必须是 up 或 down"));
    }
    state
        .queue
        .move_job(id, direction)?
        .ok_or_else(|| ServiceError::not_found("任务不存在"))
}
