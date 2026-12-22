use super::{answer_question, generate_article, publish_baidu_ku, rewrite_article, JobContext};
use crate::domain::{Job, JobStatus, NoteStatus, TopicStatus};
use crate::harness::{
    adapter_by_id,
    profiles::{resolve_profile, BackendConfig, HarnessDefaults, HarnessProfile, HarnessTools, ProfileKind, ReadUrlTool, WebSearchTool},
    HarnessError, HarnessRunner,
};
use crate::store::{queue::QueueStore, state::StateStore};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

pub fn sync_job_side_effects(state: &StateStore, job: &Job, status: JobStatus) {
    let payload: Value = serde_json::from_str(&job.payload_json).unwrap_or(Value::Null);
    match job.job_type.as_str() {
        "generate_article" => {
            if let Some(topic_id) = payload.get("topicId").and_then(Value::as_str) {
                let topic_status = match status {
                    JobStatus::Queued => Some(TopicStatus::Queued),
                    JobStatus::Failed | JobStatus::Cancelled => Some(TopicStatus::Failed),
                    _ => None,
                };
                if topic_status.is_some() {
                    let latest = if status == JobStatus::Queued {
                        Some(Some(job.id.as_str()))
                    } else {
                        None
                    };
                    let _ = state.update_topic(topic_id, topic_status, None, latest);
                }
            }
        }
        "answer_question" => {
            if let Some(note_id) = payload.get("noteId").and_then(Value::as_str) {
                let note_status = match status {
                    JobStatus::Queued => Some(NoteStatus::Queued),
                    JobStatus::Failed | JobStatus::Cancelled => Some(NoteStatus::Open),
                    _ => None,
                };
                if note_status.is_some() {
                    let _ = state.update_note(note_id, None, note_status);
                }
            }
        }
        _ => {}
    }
}


fn system_profile() -> HarnessProfile {
    HarnessProfile {
        id: "system".to_string(),
        adapter: "system".to_string(),
        backend: BackendConfig::OpenAiCompatible {
            id: "system".to_string(),
            base_url: "http://127.0.0.1".to_string(),
            api_key_env: "KNOWLEDGE_SEA_UNUSED".to_string(),
        },
        model: "system".to_string(),
        timeout_sec: 1800,
        idle_timeout_sec: None,
        thinking: false,
        context_budget_chars: 1,
        tools: HarnessTools {
            web_search: WebSearchTool { enabled: false, provider: "none".to_string() },
            read_url: ReadUrlTool { enabled: false },
            mcp_servers: vec![],
        },
        defaults: HarnessDefaults { language: "zh".to_string(), output_format: "system".to_string() },
    }
}

enum ParsedPayload {
    Generate(generate_article::GenerateArticlePayload),
    Answer(answer_question::AnswerQuestionPayload),
    Rewrite(rewrite_article::RewriteArticlePayload),
    Publish(publish_baidu_ku::PublishPayload),
}

fn validate_payload(job: &Job) -> Result<ParsedPayload, HarnessError> {
    let payload: Value = serde_json::from_str(&job.payload_json)
        .map_err(|e| HarnessError::permanent(format!("任务 payload 不是有效 JSON：{e}")))?;
    match job.job_type.as_str() {
        "generate_article" => Ok(ParsedPayload::Generate(generate_article::validate_payload(&payload)?)),
        "answer_question" => Ok(ParsedPayload::Answer(answer_question::validate_payload(&payload)?)),
        "rewrite_article" => Ok(ParsedPayload::Rewrite(rewrite_article::validate_payload(&payload)?)),
        "publish_baidu_ku" => Ok(ParsedPayload::Publish(publish_baidu_ku::validate_payload(&payload)?)),
        other => Err(HarnessError::permanent(format!("未知任务类型：{other}"))),
    }
}

async fn execute_payload(ctx: &JobContext, payload: &ParsedPayload) -> Result<Value, HarnessError> {
    match payload {
        ParsedPayload::Generate(payload) => generate_article::execute(ctx, payload).await,
        ParsedPayload::Answer(payload) => answer_question::execute(ctx, payload).await,
        ParsedPayload::Rewrite(payload) => rewrite_article::execute(ctx, payload).await,
        ParsedPayload::Publish(payload) => publish_baidu_ku::execute(ctx, payload).await,
    }
}

fn permanent_failure(
    queue: &QueueStore,
    state: &StateStore,
    job: &Job,
    owner: &str,
    message: &str,
) -> bool {
    let _ = queue.finish_failed(&job.id, owner, message);
    if let Some(latest) = queue.get_job(&job.id).ok().flatten() {
        sync_job_side_effects(state, &latest, latest.status);
    }
    false
}

async fn sync_article(ctx: &JobContext) {
    let node = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
        .into_iter()
        .find(|path| std::path::Path::new(path).is_file())
        .unwrap_or("node");
    let output = tokio::process::Command::new(node)
        .current_dir(&ctx.root)
        .args(["scripts/sync-article.mjs", &ctx.job.id])
        .output()
        .await;
    match output {
        Ok(output) if !output.stdout.is_empty() => {
            let level = if output.status.success() {
                "info"
            } else {
                "warn"
            };
            (ctx.on_log)(level, String::from_utf8_lossy(&output.stdout).trim());
        }
        Ok(output) if !output.stderr.is_empty() => {
            let level = if output.status.success() {
                "info"
            } else {
                "warn"
            };
            (ctx.on_log)(level, String::from_utf8_lossy(&output.stderr).trim());
        }
        Ok(output) if output.status.success() => {
            (ctx.on_log)("info", "文章自动同步完成");
        }
        _ => (ctx.on_log)("warn", "文章已发布，自动同步失败，请检查 Node.js 和 Git"),
    }
}

pub async fn run_job(
    root: PathBuf,
    job: Job,
    queue: QueueStore,
    state: StateStore,
    adapter: Arc<dyn HarnessRunner>,
    owner: &str,
    worker_shutdown: CancellationToken,
) -> bool {
    run_job_with_options(root, job, queue, state, adapter, owner, worker_shutdown, true).await
}

#[allow(clippy::too_many_arguments)]
pub async fn run_job_with_options(
    root: PathBuf,
    job: Job,
    queue: QueueStore,
    state: StateStore,
    adapter: Arc<dyn HarnessRunner>,
    owner: &str,
    worker_shutdown: CancellationToken,
    auto_sync: bool,
) -> bool {
    let payload = match validate_payload(&job) {
        Ok(payload) => payload,
        Err(error) => return permanent_failure(&queue, &state, &job, owner, &error.message),
    };
    let requested_profile = if job.job_type == "publish_baidu_ku" && job.profile_id == "system" {
        "ku-publish-default"
    } else {
        job.profile_id.as_str()
    };
    let system_job = requested_profile == "system";
    let profile = if system_job {
        system_profile()
    } else {
        match resolve_profile(
            &root,
            Some(requested_profile),
            ProfileKind::for_job_type(&job.job_type),
        ) {
            Ok(profile) if profile.adapter == adapter.id() => profile,
            Ok(profile) => {
                return permanent_failure(
                    &queue,
                    &state,
                    &job,
                    owner,
                    &format!("未知 Harness adapter：{}", profile.adapter),
                )
            }
            Err(error) => return permanent_failure(&queue, &state, &job, owner, &error.to_string()),
        }
    };
    let origin = url::Url::parse(profile.backend.base_url())
        .map(|url| url.origin().ascii_serialization())
        .unwrap_or_else(|_| profile.backend.id().to_owned());
    let defer_if_limited = |rejection| match queue.apply_provider_limit(&job, &origin, rejection) {
        Ok(Some(deferred)) => {
            sync_job_side_effects(&state, &job, deferred.status);
            if deferred.status == JobStatus::Queued {
                let _ = queue.append_log(
                    &job.id,
                    "warn",
                    &format!("模型服务限流（429），将在 {} 后重试", deferred.run_after),
                );
            } else if let Some(message) = deferred.error {
                let _ = queue.append_log(&job.id, "error", &message);
            }
            true
        }
        Ok(None) => false,
        Err(error) => {
            tracing::warn!(%error, "provider cooldown check failed");
            let _ = queue.schedule_retry(&job, &error.to_string());
            true
        }
    };
    if !system_job && defer_if_limited(None) {
        return false;
    }
    let hard = profile.timeout_sec;
    let idle = profile.idle_timeout_sec;
    match queue.start_attempt(&job.id, owner, hard, idle) {
        Ok(true) => {}
        Ok(false) => return false,
        Err(error) => {
            let _ = queue.schedule_retry(&job, &error.to_string());
            return false;
        }
    }
    let started = tokio::time::Instant::now();
    let deadline = started + Duration::from_secs(hard);
    let activity = Arc::new(Mutex::new(started));
    let pending_activity = Arc::new(Mutex::new(None::<String>));
    let cancellation = CancellationToken::new();
    let mark_activity: crate::harness::ActivityCallback = {
        let activity = activity.clone();
        let pending_activity = pending_activity.clone();
        let stopped = cancellation.clone();
        Arc::new(move || {
            if stopped.is_cancelled() {
                return;
            }
            *activity.lock().expect("activity clock") = tokio::time::Instant::now();
            *pending_activity.lock().expect("pending activity") = Some(crate::store::db::now_iso());
        })
    };
    let queue_cancelled = Arc::new(AtomicBool::new(false));
    let heartbeat_stop = CancellationToken::new();

    let heartbeat_task = {
        let queue = queue.clone();
        let job_id = job.id.clone();
        let owner = owner.to_string();
        let cancellation = cancellation.clone();
        let queue_cancelled = queue_cancelled.clone();
        let stop = heartbeat_stop.clone();
        let pending_activity = pending_activity.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(1));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = interval.tick() => {
                        let activity_at = pending_activity.lock().expect("pending activity").take();
                        let warning = match queue.heartbeat(&job_id, &owner, activity_at.as_deref(), Some(60_000)) {
                            Ok(Some(current)) if !current.cancel_requested => None,
                            Ok(Some(_)) => Some("收到取消请求，正在停止任务"),
                            Ok(None) | Err(_) => Some("任务租约已丢失，正在停止本地执行"),
                        };
                        if let Some(message) = warning {
                            let _ = queue.append_log(&job_id, "warn", message);
                            queue_cancelled.store(true, Ordering::SeqCst);
                            cancellation.cancel();
                            break;
                        }
                    }
                    _ = stop.cancelled() => break,
                }
            }
        })
    };
    let shutdown_link = {
        let cancellation = cancellation.clone();
        let stop = heartbeat_stop.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = worker_shutdown.cancelled() => cancellation.cancel(),
                _ = stop.cancelled() => {}
            }
        })
    };

    let log_queue = queue.clone();
    let log_job = job.id.clone();
    let stopped = cancellation.clone();
    let log_activity = mark_activity.clone();
    let on_log: crate::harness::LogCallback = Arc::new(move |level, message| {
        let interruption = message.starts_with("任务超时")
            || message.starts_with("收到取消请求")
            || message.starts_with("任务租约已丢失")
            || message.starts_with("任务已取消");
        if (level == "info" || (level == "warn" && !interruption)) && !stopped.is_cancelled() {
            log_activity();
        }
        let _ = log_queue.append_log(&log_job, level, message);
    });
    let ctx = JobContext {
        root: root.clone(),
        job: job.clone(),
        profile: profile.clone(),
        cancellation: cancellation.clone(),
        state: state.clone(),
        queue: queue.clone(),
        adapter,
        on_log,
        on_activity: mark_activity,
    };
    let idle_hint = idle.map(|s| format!("，无进展上限 {s}s")).unwrap_or_default();
    ctx.log("info", &format!("任务开始执行（profile={}，本次上限 {hard}s{idle_hint}）", profile.id));

    let mut execution = Box::pin(execute_payload(&ctx, &payload));
    let mut timeout_error = None;
    let outcome = loop {
        let now = tokio::time::Instant::now();
        let idle_deadline = idle.map(|s| *activity.lock().expect("activity clock") + Duration::from_secs(s));
        if now >= deadline || idle_deadline.is_some_and(|end| now >= end) {
            let reason = if now >= deadline {
                format!("任务超时（本次执行达到 {hard}s 上限）")
            } else {
                format!("任务超时（连续 {}s 无进展）", idle.unwrap())
            };
            let _ = queue.append_log(&job.id, "warn", &reason);
            timeout_error = Some(reason);
            cancellation.cancel();
            break execution.await;
        }
        tokio::select! {
            result = &mut execution => break result,
            _ = tokio::time::sleep_until(idle_deadline.unwrap_or(deadline).min(deadline)) => {}
        }
    };
    heartbeat_stop.cancel();
    let _ = heartbeat_task.await;
    let _ = shutdown_link.await;

    match outcome {
        Ok(result) => match queue.complete_job(&job.id, owner, &result) {
            Ok(true) => {
                ctx.log("info", "任务完成");
                if auto_sync && job.job_type == "generate_article" && root.join(".git").exists() {
                    sync_article(&ctx).await;
                }
                true
            }
            _ => {
                let _ = queue.finish_cancelled(&job.id, owner);
                if let Ok(Some(latest)) = queue.get_job(&job.id) {
                    sync_job_side_effects(&state, &latest, latest.status);
                }
                false
            }
        },
        Err(error) => {
            let cancelled = queue_cancelled.load(Ordering::SeqCst)
                || queue.is_cancel_requested(&job.id).unwrap_or(false);
            let message = timeout_error.as_deref().unwrap_or(&error.message);
            if cancelled {
                let _ = queue.finish_cancelled(&job.id, owner);
                let _ = queue.append_log(&job.id, "warn", "任务已取消");
                if let Ok(Some(latest)) = queue.get_job(&job.id) {
                    sync_job_side_effects(&state, &latest, latest.status);
                }
            } else {
                if let Some(limit) = error.rate_limit.filter(|_| timeout_error.is_none()) {
                    defer_if_limited(Some(limit));
                } else {
                    if timeout_error.is_none() {
                        ctx.log("error", &format!("任务失败：{message}"));
                    }
                    let _ = queue.fail_or_retry_job(&job.id, owner, message, timeout_error.is_some() || error.retryable);
                    if let Ok(Some(latest)) = queue.get_job(&job.id) {
                        if matches!(latest.status, JobStatus::Failed | JobStatus::Cancelled) {
                            sync_job_side_effects(&state, &latest, latest.status);
                        }
                    }
                }
                if matches!(
                    job.job_type.as_str(),
                    "generate_article" | "rewrite_article"
                ) {
                    let _ = std::fs::remove_dir_all(super::staging_dir(&root, &job.id));
                }
            }
            false
        }
    }
}

pub struct WorkerHandle {
    stop: CancellationToken,
    task: Option<JoinHandle<()>>,
    concurrency: usize,
    _lock: Option<crate::services::lock::FileLock>,
}
impl WorkerHandle {
    pub fn is_active(&self) -> bool {
        self.task.is_some()
    }

    pub fn concurrency(&self) -> usize {
        self.concurrency
    }

    pub async fn shutdown(mut self) {
        self.stop.cancel();
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
        drop(self._lock.take());
    }
}

pub const DEFAULT_WORKER_CONCURRENCY: usize = 5;

pub fn configured_concurrency() -> usize {
    std::env::var("KNOWLEDGE_SEA_WORKER_CONCURRENCY")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(DEFAULT_WORKER_CONCURRENCY)
        .clamp(1, 32)
}

fn recover_stale_jobs_with_side_effects(
    queue: &QueueStore,
    state: &StateStore,
    active: &HashSet<String>,
) {
    if let Ok(jobs) = queue.recover_stale_jobs(None, Some(active)) {
        for job in jobs {
            if matches!(job.status, JobStatus::Failed | JobStatus::Cancelled) {
                sync_job_side_effects(state, &job, job.status);
            }
        }
    }
}

fn cleanup_orphan_staging(root: &std::path::Path, queue: &QueueStore, active: &HashSet<String>) {
    let research = root.join(".data/research");
    if !research.is_symlink() {
        if let Ok(entries) = std::fs::read_dir(research) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if uuid::Uuid::parse_str(&name).is_ok() && !active.contains(&name)
                    && entry.file_type().is_ok_and(|t| t.is_dir())
                    && matches!(queue.keep_research(&name), Ok(false))
                {
                    let _ = std::fs::remove_dir_all(entry.path());
                }
            }
        }
    }
    let staging_root = root.join(".data/staging");
    let Ok(entries) = std::fs::read_dir(&staging_root) else {
        return;
    };
    let queued_or_running = queue.active_job_ids().unwrap_or_default();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !queued_or_running.contains(&name) && !active.contains(&name) && entry.path().is_dir() {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

pub fn start_worker(
    root: PathBuf,
    state: StateStore,
    queue: QueueStore,
    shutdown: CancellationToken,
) -> WorkerHandle {
    let lock = match crate::services::lock::try_acquire_worker_lock(&root) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            tracing::warn!(
                workspace = %root.display(),
                "另一个 worker 实例已持有 .data/worker.lock，跳过启动内嵌 worker"
            );
            return WorkerHandle {
                stop: CancellationToken::new(),
                task: None,
                concurrency: 0,
                _lock: None,
            };
        }
        Err(error) => {
            tracing::warn!(error = %error, "获取 worker.lock 失败，跳过启动内嵌 worker");
            return WorkerHandle {
                stop: CancellationToken::new(),
                task: None,
                concurrency: 0,
                _lock: None,
            };
        }
    };
    let adapter = adapter_by_id("deepseek-harness").expect("built-in adapter");
    let mut handle = start_worker_with_adapter(
        root,
        state,
        queue,
        shutdown,
        adapter,
        configured_concurrency(),
        Duration::from_secs(2),
    );
    handle._lock = Some(lock);
    handle
}

pub fn start_worker_with_adapter(
    root: PathBuf,
    state: StateStore,
    queue: QueueStore,
    shutdown: CancellationToken,
    adapter: Arc<dyn HarnessRunner>,
    concurrency: usize,
    poll_interval: Duration,
) -> WorkerHandle {
    let stop = CancellationToken::new();
    let loop_stop = stop.clone();
    let owner = format!("rust-worker-{}", uuid::Uuid::new_v4());
    let concurrency = concurrency.clamp(1, 32);
    let task = tokio::spawn(async move {
        let active_ids = Arc::new(Mutex::new(HashSet::<String>::new()));
        let mut tasks: HashMap<String, JoinHandle<bool>> = HashMap::new();
        loop {
            tasks.retain(|_, handle| !handle.is_finished());
            if shutdown.is_cancelled() || loop_stop.is_cancelled() {
                break;
            }
            let active_snapshot = active_ids.lock().expect("active").clone();
            recover_stale_jobs_with_side_effects(&queue, &state, &active_snapshot);
            cleanup_orphan_staging(&root, &queue, &active_snapshot);
            let active_count = active_ids.lock().expect("active").len();
            if active_count < concurrency {
                match queue.claim_next(&owner, Some(60_000)) {
                    Ok(Some(job)) => {
                        let id = job.id.clone();
                        active_ids.lock().expect("active").insert(id.clone());
                        let root = root.clone();
                        let queue2 = queue.clone();
                        let state = state.clone();
                        let adapter = adapter.clone();
                        let owner = owner.clone();
                        let job_shutdown = loop_stop.clone();
                        let active = active_ids.clone();
                        let id2 = id.clone();
                        let handle = tokio::spawn(async move {
                            let result =
                                run_job(root, job, queue2, state, adapter, &owner, job_shutdown)
                                    .await;
                            active.lock().expect("active").remove(&id2);
                            result
                        });
                        tasks.insert(id, handle);
                        continue;
                    }
                    Ok(None) => {}
                    Err(error) => tracing::warn!(error = %error, "worker claim failed"),
                }
            }
            tokio::select! {
                _ = tokio::time::sleep(poll_interval) => {}
                _ = shutdown.cancelled() => break,
                _ = loop_stop.cancelled() => break,
            }
        }
        loop_stop.cancel();
        for (_, handle) in tasks {
            let _ = handle.await;
        }
    });
    WorkerHandle {
        stop,
        task: Some(task),
        concurrency,
        _lock: None,
    }
}
