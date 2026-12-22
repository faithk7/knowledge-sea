use super::client::{encode_path_segment, Backend};
use super::output::{classify_job_failure_exit_code, emit_stream_event, CliError};
use crate::domain::{Job, JobLog, JobStatus};
use crate::harness::adapter_by_id;
use crate::services::lock::try_acquire_worker_lock;
use crate::worker::run_job_with_options;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug)]
pub struct WaitOptions {
    pub stream: bool,
    pub timeout_sec: Option<u64>,
    pub cancel_on_timeout: bool,
    pub no_sync: bool,
}

pub async fn wait_for_interrupt() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut term) = sigterm {
                    term.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

fn is_terminal(status: JobStatus) -> bool {
    matches!(
        status,
        JobStatus::Done | JobStatus::Failed | JobStatus::Cancelled
    )
}

fn job_status_str(status: JobStatus) -> &'static str {
    match status {
        JobStatus::Queued => "queued",
        JobStatus::Running => "running",
        JobStatus::Done => "done",
        JobStatus::Failed => "failed",
        JobStatus::Cancelled => "cancelled",
    }
}

fn emit_new_logs(logs: &[JobLog], last_log_id: &mut i64, stream: bool) {
    for log in logs {
        if log.id > *last_log_id {
            *last_log_id = log.id;
            if stream {
                emit_stream_event(&json!({
                    "event": "log",
                    "jobId": log.job_id,
                    "log": log,
                }));
            }
        }
    }
}

fn finish_job_result(
    job: &Job,
    logs: Vec<JobLog>,
    mode: &'static str,
    stream: bool,
) -> Result<Value, CliError> {
    let payload = json!({
        "ok": job.status == JobStatus::Done,
        "executionMode": mode,
        "job": job,
        "logs": logs,
    });
    match job.status {
        JobStatus::Done => {
            if stream {
                emit_stream_event(&json!({
                    "event": "done",
                    "executionMode": mode,
                    "job": job,
                }));
            }
            Ok(payload)
        }
        JobStatus::Failed => {
            let exit_code = classify_job_failure_exit_code(job.error.as_deref());
            let message = job
                .error
                .clone()
                .unwrap_or_else(|| format!("任务 {} 执行失败", job.id));
            if stream {
                emit_stream_event(&json!({
                    "event": "error",
                    "exitCode": exit_code,
                    "message": message,
                    "job": job,
                }));
            }
            let details = Some(json!({ "job": job, "logs": logs }));
            let err = if exit_code == super::output::EXIT_PROVIDER {
                CliError::provider(message, details)
            } else {
                CliError {
                    code: "job_failed",
                    exit_code,
                    message,
                    details,
                    emit_stdout: true,
                }
            };
            Err(if stream {
                err.without_stdout_envelope()
            } else {
                err
            })
        }
        JobStatus::Cancelled => {
            let message = format!("任务 {} 已取消", job.id);
            if stream {
                emit_stream_event(&json!({
                    "event": "cancelled",
                    "job": job,
                }));
            }
            let err = CliError::interrupted(
                message,
                Some(json!({ "job": job, "logs": logs })),
            );
            Err(if stream {
                err.without_stdout_envelope()
            } else {
                err
            })
        }
        _ => Err(CliError::runtime(format!(
            "任务 {} 处于非终态 {}",
            job.id,
            job_status_str(job.status)
        ))),
    }
}

pub async fn wait_for_job(
    backend: &Backend,
    job_id: &str,
    opts: &WaitOptions,
) -> Result<Value, CliError> {
    let deadline = opts
        .timeout_sec
        .map(|secs| Instant::now() + Duration::from_secs(secs));
    match backend {
        Backend::Http { client, .. } => {
            wait_http(client, job_id, opts, deadline).await
        }
        Backend::Direct { root, state } => {
            wait_direct(root, state, job_id, opts, deadline).await
        }
    }
}

async fn wait_http(
    client: &super::client::DaemonClient,
    job_id: &str,
    opts: &WaitOptions,
    deadline: Option<Instant>,
) -> Result<Value, CliError> {
    let path = format!("/api/jobs/{}", encode_path_segment(job_id));
    let mut last_status: Option<JobStatus> = None;
    let mut last_log_id = 0i64;
    let mut interrupt_handle = tokio::spawn(wait_for_interrupt());
    loop {
        let data = client.get_json(&path).await?;
        let job: Job = serde_json::from_value(
            data.get("job")
                .cloned()
                .ok_or_else(|| CliError::runtime("守护进程响应缺少 job 字段"))?,
        )?;
        let logs: Vec<JobLog> = data
            .get("logs")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?
            .unwrap_or_default();

        if opts.stream && last_status != Some(job.status) {
            last_status = Some(job.status);
            emit_stream_event(&json!({
                "event": "status",
                "executionMode": "http-poll",
                "status": job.status,
                "job": job,
            }));
        }
        emit_new_logs(&logs, &mut last_log_id, opts.stream);

        if is_terminal(job.status) {
            interrupt_handle.abort();
            return finish_job_result(&job, logs, "http-poll", opts.stream);
        }
        if let Some(end) = deadline {
            if Instant::now() >= end {
                interrupt_handle.abort();
                if opts.cancel_on_timeout {
                    let _ = client.post_json(&path, &json!({ "action": "cancel" })).await;
                }
                let message = format!("等待任务 {job_id} 超时");
                if opts.stream {
                    emit_stream_event(&json!({
                        "event": "timeout",
                        "jobId": job_id,
                        "cancelled": opts.cancel_on_timeout,
                    }));
                }
                let err = CliError::timeout(
                    message,
                    Some(json!({ "job": job, "logs": logs })),
                );
                return Err(if opts.stream {
                    err.without_stdout_envelope()
                } else {
                    err
                });
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(500)) => {}
            _ = &mut interrupt_handle => {
                let _ = client.post_json(&path, &json!({ "action": "cancel" })).await;
                if opts.stream {
                    emit_stream_event(&json!({
                        "event": "cancelled",
                        "jobId": job_id,
                        "job": job,
                    }));
                }
                let err = CliError::interrupted(
                    format!("等待任务 {job_id} 被信号中断"),
                    Some(json!({ "job": job })),
                );
                return Err(if opts.stream {
                    err.without_stdout_envelope()
                } else {
                    err
                });
            }
        }
    }
}

async fn wait_direct(
    root: &std::path::Path,
    state: &crate::app_state::AppState,
    job_id: &str,
    opts: &WaitOptions,
    deadline: Option<Instant>,
) -> Result<Value, CliError> {
    if state.queue.get_job(job_id)?.is_none() {
        return Err(CliError::not_found("任务不存在"));
    }

    let mut last_status: Option<JobStatus> = None;
    let mut last_log_id = 0i64;
    let shutdown = CancellationToken::new();
    let signal_shutdown = shutdown.clone();
    let signal_queue = state.queue.clone();
    let signal_job_id = job_id.to_string();
    let signal_task = tokio::spawn(async move {
        wait_for_interrupt().await;
        let _ = signal_queue.cancel_job(&signal_job_id);
        signal_shutdown.cancel();
    });

    let mut execution_mode = "sqlite-poll";
    let owner = format!("cli-inline-{}", uuid::Uuid::new_v4());

    let result = loop {
        let Some(job) = state.queue.get_job(job_id)? else {
            break Err(CliError::not_found("任务不存在"));
        };
        let logs = state.queue.list_logs(job_id)?;
        if opts.stream && last_status != Some(job.status) {
            last_status = Some(job.status);
            emit_stream_event(&json!({
                "event": "status",
                "executionMode": execution_mode,
                "status": job.status,
                "job": job,
            }));
        }
        emit_new_logs(&logs, &mut last_log_id, opts.stream);

        if is_terminal(job.status) {
            break finish_job_result(&job, logs, execution_mode, opts.stream);
        }

        if shutdown.is_cancelled() {
            let _ = state.queue.cancel_job(job_id);
            let latest = state.queue.get_job(job_id)?;
            if opts.stream {
                emit_stream_event(&json!({
                    "event": "cancelled",
                    "jobId": job_id,
                    "job": latest,
                }));
            }
            let err = CliError::interrupted(
                format!("任务 {job_id} 被信号中断"),
                Some(json!({ "job": latest, "logs": logs })),
            );
            break Err(if opts.stream {
                err.without_stdout_envelope()
            } else {
                err
            });
        }

        if let Some(end) = deadline {
            if Instant::now() >= end {
                if opts.cancel_on_timeout {
                    let _ = state.queue.cancel_job(job_id);
                }
                if opts.stream {
                    emit_stream_event(&json!({
                        "event": "timeout",
                        "jobId": job_id,
                        "cancelled": opts.cancel_on_timeout,
                    }));
                }
                let err = CliError::timeout(
                    format!("等待任务 {job_id} 超时"),
                    Some(json!({ "job": job, "logs": logs })),
                );
                break Err(if opts.stream {
                    err.without_stdout_envelope()
                } else {
                    err
                });
            }
        }

        // Try acquiring the cross-process worker lock for inline execution.
        // If another worker (e.g. KS.app or `ks serve`) holds it, fall back seamlessly to polling.
        if let Ok(Some(worker_lock)) = try_acquire_worker_lock(root) {
            // Reclaim stale leases safely because we exclusively hold worker.lock.
            let _ = state.queue.recover_stale_jobs(None, None);
            if let Some(claimed) = state.queue.claim_job(job_id, &owner, Some(60_000))? {
                execution_mode = "inline";
                if opts.stream {
                    emit_stream_event(&json!({
                        "event": "status",
                        "executionMode": "inline",
                        "status": claimed.status,
                        "job": claimed,
                    }));
                    last_status = Some(claimed.status);
                }
                let adapter = adapter_by_id("deepseek-harness")
                    .map_err(|e| CliError::runtime(e.message))?;
                let job_shutdown = shutdown.clone();
                let timeout_stop = CancellationToken::new();
                let linked_shutdown = CancellationToken::new();
                let link_a = linked_shutdown.clone();
                let link_b = timeout_stop.clone();
                let link_c = job_shutdown.clone();
                let linker = tokio::spawn(async move {
                    tokio::select! {
                        _ = link_b.cancelled() => link_a.cancel(),
                        _ = link_c.cancelled() => link_a.cancel(),
                    }
                });
                let log_tail_stop = CancellationToken::new();
                let log_tail_queue = state.queue.clone();
                let log_tail_job = job_id.to_string();
                let mut tail_last_id = last_log_id;
                let stream_logs = opts.stream;
                let tail_stop = log_tail_stop.clone();
                let tailer = tokio::spawn(async move {
                    loop {
                        if let Ok(entries) = log_tail_queue.list_logs(&log_tail_job) {
                            emit_new_logs(&entries, &mut tail_last_id, stream_logs);
                        }
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
                            _ = tail_stop.cancelled() => {
                                if let Ok(entries) = log_tail_queue.list_logs(&log_tail_job) {
                                    emit_new_logs(&entries, &mut tail_last_id, stream_logs);
                                }
                                break;
                            }
                        }
                    }
                    tail_last_id
                });

                let auto_sync = !opts.no_sync;
                let mut timed_out = false;
                let job_fut = run_job_with_options(
                    root.to_path_buf(),
                    claimed.clone(),
                    state.queue.clone(),
                    state.state.clone(),
                    adapter,
                    &owner,
                    linked_shutdown.clone(),
                    auto_sync,
                );
                tokio::pin!(job_fut);
                if let Some(end) = deadline {
                    let remaining = end.saturating_duration_since(Instant::now());
                    tokio::select! {
                        _ = &mut job_fut => {}
                        _ = tokio::time::sleep(remaining) => {
                            timed_out = true;
                            if opts.cancel_on_timeout {
                                let _ = state.queue.cancel_job(job_id);
                            }
                            timeout_stop.cancel();
                            // Allow run_job_with_options to kill spawned child processes and finalize SQLite state.
                            let _ = tokio::time::timeout(Duration::from_secs(3), &mut job_fut).await;
                        }
                    }
                } else {
                    job_fut.await;
                }
                log_tail_stop.cancel();
                if let Ok(updated_last_id) = tailer.await {
                    last_log_id = updated_last_id;
                }
                timeout_stop.cancel();
                let _ = linker.await;
                drop(worker_lock);

                if timed_out {
                    let latest = state.queue.get_job(job_id)?;
                    let final_logs = state.queue.list_logs(job_id)?;
                    if opts.stream {
                        emit_stream_event(&json!({
                            "event": "timeout",
                            "jobId": job_id,
                            "cancelled": opts.cancel_on_timeout,
                        }));
                    }
                    let err = CliError::timeout(
                        format!("等待任务 {job_id} 超时"),
                        Some(json!({ "job": latest, "logs": final_logs })),
                    );
                    break Err(if opts.stream {
                        err.without_stdout_envelope()
                    } else {
                        err
                    });
                }
                continue;
            }
            drop(worker_lock);
        } else {
            execution_mode = "sqlite-poll";
        }

        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(500)) => {}
            _ = shutdown.cancelled() => {}
        }
    };

    signal_task.abort();
    result
}
