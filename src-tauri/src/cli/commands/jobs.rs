use super::{read_text_source, CliContext};
use crate::cli::args::{JobsArgs, JobsCommand, MoveDirection};
use crate::cli::client::{encode_path_segment, resolve_backend, Backend};
use crate::cli::output::{emit_result, emit_stream_event, CliError, OutputFormat};
use crate::cli::wait::{wait_for_interrupt, wait_for_job, WaitOptions};
use crate::domain::{Job, JobLog, JobStatus};
use crate::services::jobs as jobs_svc;
use serde_json::{json, Value};
use std::time::Duration;

fn parse_job_status(raw: &str) -> Result<JobStatus, CliError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "queued" => Ok(JobStatus::Queued),
        "running" => Ok(JobStatus::Running),
        "done" => Ok(JobStatus::Done),
        "failed" => Ok(JobStatus::Failed),
        "cancelled" => Ok(JobStatus::Cancelled),
        other => Err(CliError::usage(format!("未知任务状态：{other}"))),
    }
}

fn is_terminal(status: JobStatus) -> bool {
    matches!(
        status,
        JobStatus::Done | JobStatus::Failed | JobStatus::Cancelled
    )
}

pub async fn run_jobs(ctx: &CliContext<'_>, args: &JobsArgs) -> Result<(), CliError> {
    let backend = resolve_backend(ctx.workspace, ctx.mode).await?;
    match &args.command {
        JobsCommand::List { status, limit } => {
            let status_filter = status.as_deref().map(parse_job_status).transpose()?;
            let jobs: Vec<Job> = match &backend {
                Backend::Http { client, .. } => {
                    let data = client.get_json("/api/jobs").await?;
                    let mut items: Vec<Job> = data
                        .get("jobs")
                        .cloned()
                        .map(serde_json::from_value)
                        .transpose()?
                        .unwrap_or_default();
                    if let Some(filter) = status_filter {
                        items.retain(|j| j.status == filter);
                    }
                    if let Some(limit) = limit {
                        items.truncate(*limit);
                    }
                    items
                }
                Backend::Direct { state, .. } => {
                    jobs_svc::list_jobs(state, status_filter, *limit)?
                }
            };
            let value = json!({ "ok": true, "jobs": jobs, "total": jobs.len() });
            emit_result(
                value,
                ctx.format,
                |v| {
                    let items = v["jobs"].as_array().cloned().unwrap_or_default();
                    if items.is_empty() {
                        return "No jobs found.".into();
                    }
                    items
                        .iter()
                        .map(|j| {
                            format!(
                                "{}  [{}]  {}  ({})",
                                j["id"].as_str().unwrap_or(""),
                                j["status"].as_str().unwrap_or(""),
                                j["type"].as_str().unwrap_or(""),
                                j["profileId"].as_str().unwrap_or("")
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                },
                |v| {
                    let items = v["jobs"].as_array().cloned().unwrap_or_default();
                    items
                        .iter()
                        .map(|j| {
                            format!(
                                "- `{}` [{}] `{}`",
                                j["id"].as_str().unwrap_or(""),
                                j["status"].as_str().unwrap_or(""),
                                j["type"].as_str().unwrap_or("")
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                },
            )
        }
        JobsCommand::Get { job_id } => {
            let (job, logs) = fetch_job_and_logs(&backend, job_id).await?;
            let value = json!({ "ok": true, "job": job, "logs": logs });
            emit_result(value, ctx.format, format_job_detail, format_job_detail)
        }
        JobsCommand::Logs {
            job_id,
            follow,
            since_id,
            limit,
        } => {
            if !follow {
                let (_, mut logs) = fetch_job_and_logs(&backend, job_id).await?;
                if let Some(since) = since_id {
                    logs.retain(|l| l.id > *since);
                }
                if let Some(limit) = limit {
                    logs.truncate(*limit);
                }
                let value = json!({ "ok": true, "jobId": job_id, "logs": logs });
                return emit_result(
                    value,
                    ctx.format,
                    |v| {
                        v["logs"]
                            .as_array()
                            .cloned()
                            .unwrap_or_default()
                            .iter()
                            .map(format_log_line)
                            .collect::<Vec<_>>()
                            .join("\n")
                    },
                    |v| {
                        v["logs"]
                            .as_array()
                            .cloned()
                            .unwrap_or_default()
                            .iter()
                            .map(format_log_line)
                            .collect::<Vec<_>>()
                            .join("\n")
                    },
                );
            }
            let mut cursor = since_id.unwrap_or(0);
            let mut remaining = *limit;
            let interrupt = tokio::spawn(wait_for_interrupt());
            let mut interrupt_handle = interrupt;
            loop {
                let (job, logs) = fetch_job_and_logs(&backend, job_id).await?;
                for log in logs {
                    if log.id <= cursor {
                        continue;
                    }
                    cursor = log.id;
                    if ctx.format.is_machine() {
                        emit_stream_event(&json!({ "event": "log", "jobId": job_id, "log": log }));
                    } else {
                        println!(
                            "[{}] {} {}: {}",
                            log.id, log.created_at, log.level, log.message
                        );
                    }
                    if let Some(left) = remaining.as_mut() {
                        *left = left.saturating_sub(1);
                        if *left == 0 {
                            interrupt_handle.abort();
                            return Ok(());
                        }
                    }
                }
                if is_terminal(job.status) {
                    interrupt_handle.abort();
                    if ctx.format == OutputFormat::Jsonl || ctx.format == OutputFormat::Json {
                        emit_stream_event(&json!({ "event": "done", "job": job }));
                    }
                    return Ok(());
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(500)) => {}
                    _ = &mut interrupt_handle => {
                        return Err(CliError::interrupted("日志跟踪被信号中断", None));
                    }
                }
            }
        }
        JobsCommand::Wait {
            job_id,
            stream,
            timeout,
            cancel_on_timeout,
            no_sync,
        } => {
            let waited = wait_for_job(
                &backend,
                job_id,
                &WaitOptions {
                    stream: *stream,
                    timeout_sec: *timeout,
                    cancel_on_timeout: *cancel_on_timeout,
                    no_sync: *no_sync,
                },
            )
            .await?;
            if *stream {
                return Ok(());
            }
            emit_result(waited, ctx.format, format_job_detail, format_job_detail)
        }
        JobsCommand::Cancel { job_id } => {
            let job = match &backend {
                Backend::Http { client, .. } => {
                    let data = client
                        .post_json(
                            &format!("/api/jobs/{}", encode_path_segment(job_id)),
                            &json!({ "action": "cancel" }),
                        )
                        .await?;
                    data.get("job").cloned().unwrap_or(Value::Null)
                }
                Backend::Direct { state, .. } => {
                    serde_json::to_value(jobs_svc::cancel_job(state, job_id)?)?
                }
            };
            emit_result(
                json!({ "ok": true, "job": job }),
                ctx.format,
                format_job_detail,
                format_job_detail,
            )
        }
        JobsCommand::Retry {
            job_id,
            profile,
            prompt,
            prompt_file,
            wait,
        } => {
            let prompt_text =
                read_text_source(prompt.as_deref(), prompt_file.as_deref(), false)?;
            let job = match &backend {
                Backend::Http { client, .. } => {
                    let mut body = serde_json::Map::new();
                    body.insert("action".into(), json!("retry"));
                    if let Some(p) = profile {
                        body.insert("profileId".into(), json!(p));
                    }
                    if let Some(pr) = &prompt_text {
                        body.insert("prompt".into(), json!(pr));
                    }
                    let data = client
                        .post_json(
                            &format!("/api/jobs/{}", encode_path_segment(job_id)),
                            &Value::Object(body),
                        )
                        .await?;
                    data.get("job").cloned().unwrap_or(Value::Null)
                }
                Backend::Direct { state, .. } => serde_json::to_value(jobs_svc::retry_job(
                    state,
                    job_id,
                    profile.as_deref(),
                    prompt_text.as_deref(),
                )?)?,
            };
            if wait.wait || wait.stream {
                if wait.stream {
                    emit_stream_event(&json!({ "event": "retried", "job": job }));
                }
                let waited = wait_for_job(
                    &backend,
                    job_id,
                    &WaitOptions {
                        stream: wait.stream,
                        timeout_sec: wait.timeout,
                        cancel_on_timeout: wait.cancel_on_timeout,
                        no_sync: wait.no_sync,
                    },
                )
                .await?;
                if wait.stream {
                    return Ok(());
                }
                return emit_result(waited, ctx.format, format_job_detail, format_job_detail);
            }
            emit_result(
                json!({ "ok": true, "job": job }),
                ctx.format,
                format_job_detail,
                format_job_detail,
            )
        }
        JobsCommand::Move { job_id, direction } => {
            let dir = match direction {
                MoveDirection::Up => "up",
                MoveDirection::Down => "down",
            };
            let job = match &backend {
                Backend::Http { client, .. } => {
                    let data = client
                        .post_json(
                            &format!("/api/jobs/{}", encode_path_segment(job_id)),
                            &json!({ "action": dir }),
                        )
                        .await?;
                    data.get("job").cloned().unwrap_or(Value::Null)
                }
                Backend::Direct { state, .. } => {
                    serde_json::to_value(jobs_svc::move_job(state, job_id, dir)?)?
                }
            };
            emit_result(
                json!({ "ok": true, "job": job }),
                ctx.format,
                format_job_detail,
                format_job_detail,
            )
        }
        JobsCommand::Delete { job_id, yes } => {
            if !yes {
                return Err(CliError::confirmation_required(
                    "删除任务记录需要显式传入 --yes",
                ));
            }
            match &backend {
                Backend::Http { client, .. } => {
                    client
                        .post_json(
                            &format!("/api/jobs/{}", encode_path_segment(job_id)),
                            &json!({ "action": "delete" }),
                        )
                        .await?;
                }
                Backend::Direct { state, .. } => {
                    jobs_svc::delete_job(state, job_id)?;
                }
            }
            emit_result(
                json!({ "ok": true, "deleted": true, "jobId": job_id }),
                ctx.format,
                |_| format!("Deleted job {job_id}"),
                |_| format!("Deleted job `{job_id}`"),
            )
        }
    }
}

async fn fetch_job_and_logs(backend: &Backend, job_id: &str) -> Result<(Job, Vec<JobLog>), CliError> {
    match backend {
        Backend::Http { client, .. } => {
            let data = client
                .get_json(&format!("/api/jobs/{}", encode_path_segment(job_id)))
                .await?;
            let job: Job = serde_json::from_value(
                data.get("job")
                    .cloned()
                    .ok_or_else(|| CliError::runtime("响应缺少 job 字段"))?,
            )?;
            let logs: Vec<JobLog> = data
                .get("logs")
                .cloned()
                .map(serde_json::from_value)
                .transpose()?
                .unwrap_or_default();
            Ok((job, logs))
        }
        Backend::Direct { state, .. } => Ok(jobs_svc::get_job(state, job_id)?),
    }
}

fn format_log_line(l: &Value) -> String {
    format!(
        "[{}] {} {}: {}",
        l["id"].as_i64().unwrap_or(0),
        l["createdAt"].as_str().unwrap_or(""),
        l["level"].as_str().unwrap_or(""),
        l["message"].as_str().unwrap_or("")
    )
}

fn format_job_detail(v: &Value) -> String {
    let job = v.get("job").unwrap_or(v);
    let mut lines = vec![format!(
        "Job {} [{}] type={} profile={}",
        job["id"].as_str().unwrap_or(""),
        job["status"].as_str().unwrap_or(""),
        job["type"].as_str().unwrap_or(""),
        job["profileId"].as_str().unwrap_or("")
    )];
    if let Some(err) = job.get("error").and_then(Value::as_str) {
        lines.push(format!("Error: {err}"));
    }
    if let Some(logs) = v.get("logs").and_then(Value::as_array) {
        for log in logs {
            lines.push(format_log_line(log));
        }
    }
    lines.join("\n")
}
