use super::{read_text_source, CliContext};
use crate::cli::args::{GenerateArgs, IfExistsArg, TopicsArgs, TopicsCommand};
use crate::cli::client::{encode_path_segment, resolve_backend, Backend};
use crate::cli::output::{emit_result, emit_stream_event, CliError};
use crate::cli::wait::{wait_for_job, WaitOptions};
use crate::domain::{Topic, TopicStatus};
use crate::services::topics::{self as topics_svc, CreateTopicOutcome, IfExistsMode, TopicInput};
use serde_json::{json, Value};

fn parse_topic_status(raw: &str) -> Result<TopicStatus, CliError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "backlog" => Ok(TopicStatus::Backlog),
        "queued" => Ok(TopicStatus::Queued),
        "running" => Ok(TopicStatus::Running),
        "done" => Ok(TopicStatus::Done),
        "failed" => Ok(TopicStatus::Failed),
        other => Err(CliError::usage(format!("未知主题状态：{other}"))),
    }
}

pub async fn run_generate(ctx: &CliContext<'_>, args: &GenerateArgs) -> Result<(), CliError> {
    let prompt = read_text_source(
        args.prompt.as_deref(),
        args.prompt_file.as_deref(),
        args.prompt_stdin,
    )?
    .unwrap_or_default();
    let if_exists = match args.if_exists {
        IfExistsArg::Error => IfExistsMode::Error,
        IfExistsArg::Return => IfExistsMode::Return,
    };
    let input = TopicInput {
        title: args.title.clone().unwrap_or_default(),
        prompt,
        repos: args.repos.clone(),
        profile_id: args.profile.clone(),
        suggested_topics: args.topics.clone(),
        suggested_tags: args.tags.clone(),
        enqueue: !args.backlog,
        idempotency_key: args.idempotency_key.clone(),
        if_exists,
    };
    let backend = resolve_backend(ctx.workspace, ctx.mode).await?;
    let should_wait = (args.wait.wait || args.wait.stream) && !args.backlog;
    let payload = match &backend {
        Backend::Http { client, .. } => client.post_json("/api/topics", &input).await?,
        Backend::Direct { state, .. } => match topics_svc::create_topic(state, input)? {
            CreateTopicOutcome::Created {
                topic,
                job,
                deduplicated,
                ..
            } => {
                if deduplicated {
                    json!({ "ok": true, "topic": topic, "job": job, "deduplicated": true })
                } else {
                    json!({ "ok": true, "topic": topic, "job": job })
                }
            }
            CreateTopicOutcome::Existing {
                kind,
                duplicate_repo,
                existing_article,
                existing_job,
                existing_topic,
                topic,
                job,
            } => json!({
                "ok": true,
                "existed": true,
                "kind": kind,
                "duplicateRepo": duplicate_repo,
                "existingArticle": existing_article.unwrap_or(Value::Null),
                "existingJob": existing_job.unwrap_or(Value::Null),
                "existingTopic": existing_topic.unwrap_or(Value::Null),
                "topic": topic,
                "job": job,
            }),
        },
    };

    let job_id = payload
        .get("job")
        .and_then(|j| j.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string);

    if should_wait {
        if let Some(job_id) = job_id {
            if args.wait.stream {
                emit_stream_event(&json!({
                    "event": "enqueued",
                    "topic": payload.get("topic").cloned().unwrap_or(Value::Null),
                    "job": payload.get("job").cloned().unwrap_or(Value::Null),
                    "existed": payload.get("existed").and_then(Value::as_bool).unwrap_or(false),
                    "deduplicated": payload.get("deduplicated").and_then(Value::as_bool).unwrap_or(false),
                }));
            }
            let waited = wait_for_job(
                &backend,
                &job_id,
                &WaitOptions {
                    stream: args.wait.stream,
                    timeout_sec: args.wait.timeout,
                    cancel_on_timeout: args.wait.cancel_on_timeout,
                    no_sync: args.wait.no_sync,
                },
            )
            .await?;
            if args.wait.stream {
                return Ok(());
            }
            let mut merged = payload;
            if let Some(obj) = merged.as_object_mut() {
                obj.insert(
                    "executionMode".into(),
                    waited.get("executionMode").cloned().unwrap_or(Value::Null),
                );
                obj.insert("job".into(), waited.get("job").cloned().unwrap_or(Value::Null));
                obj.insert(
                    "logs".into(),
                    waited.get("logs").cloned().unwrap_or(Value::Array(vec![])),
                );
            }
            return emit_result(merged, ctx.format, format_topic_job_text, format_topic_job_md);
        }
    }

    let mut out = payload;
    if let Some(obj) = out.as_object_mut() {
        obj.entry("ok".to_string()).or_insert(Value::Bool(true));
    }
    emit_result(out, ctx.format, format_topic_job_text, format_topic_job_md)
}

pub async fn run_topics(ctx: &CliContext<'_>, args: &TopicsArgs) -> Result<(), CliError> {
    match &args.command {
        TopicsCommand::List { status } => {
            let status_filter = status.as_deref().map(parse_topic_status).transpose()?;
            let backend = resolve_backend(ctx.workspace, ctx.mode).await?;
            let topics: Vec<Topic> = match &backend {
                Backend::Http { client, .. } => {
                    let data = client.get_json("/api/topics").await?;
                    let mut items: Vec<Topic> = data
                        .get("topics")
                        .cloned()
                        .map(serde_json::from_value)
                        .transpose()?
                        .unwrap_or_default();
                    if let Some(filter) = status_filter {
                        items.retain(|t| t.status == filter);
                    }
                    items
                }
                Backend::Direct { state, .. } => {
                    topics_svc::list_topics(state, status_filter)?.0
                }
            };
            let value = json!({ "ok": true, "topics": topics, "total": topics.len() });
            emit_result(
                value,
                ctx.format,
                |v| {
                    let items = v["topics"].as_array().cloned().unwrap_or_default();
                    if items.is_empty() {
                        return "No topics found.".into();
                    }
                    items
                        .iter()
                        .map(|t| {
                            format!(
                                "{}  [{}]  {}",
                                t["id"].as_str().unwrap_or(""),
                                t["status"].as_str().unwrap_or(""),
                                t["title"].as_str().unwrap_or("")
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                },
                |v| {
                    let items = v["topics"].as_array().cloned().unwrap_or_default();
                    items
                        .iter()
                        .map(|t| {
                            format!(
                                "- `{}` ({}) — {}",
                                t["id"].as_str().unwrap_or(""),
                                t["status"].as_str().unwrap_or(""),
                                t["title"].as_str().unwrap_or("")
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                },
            )
        }
        TopicsCommand::Enqueue { topic_id, wait } => {
            let backend = resolve_backend(ctx.workspace, ctx.mode).await?;
            let payload = match &backend {
                Backend::Http { client, .. } => {
                    client
                        .post_empty(&format!(
                            "/api/topics/{}/enqueue",
                            encode_path_segment(topic_id)
                        ))
                        .await?
                }
                Backend::Direct { state, .. } => {
                    let (topic, job, deduplicated) = topics_svc::enqueue_topic(state, topic_id)?;
                    json!({ "ok": true, "topic": topic, "job": job, "deduplicated": deduplicated })
                }
            };
            let should_wait = wait.wait || wait.stream;
            if should_wait {
                let job_id = payload
                    .get("job")
                    .and_then(|j| j.get("id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| CliError::runtime("入队响应缺少 job.id"))?
                    .to_string();
                if wait.stream {
                    emit_stream_event(&json!({
                        "event": "enqueued",
                        "topic": payload.get("topic").cloned().unwrap_or(Value::Null),
                        "job": payload.get("job").cloned().unwrap_or(Value::Null),
                        "deduplicated": payload.get("deduplicated").and_then(Value::as_bool).unwrap_or(false),
                    }));
                }
                let waited = wait_for_job(
                    &backend,
                    &job_id,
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
                let mut merged = payload;
                if let Some(obj) = merged.as_object_mut() {
                    obj.entry("ok".to_string()).or_insert(Value::Bool(true));
                    obj.insert(
                        "executionMode".into(),
                        waited.get("executionMode").cloned().unwrap_or(Value::Null),
                    );
                    obj.insert("job".into(), waited.get("job").cloned().unwrap_or(Value::Null));
                    obj.insert(
                        "logs".into(),
                        waited.get("logs").cloned().unwrap_or(Value::Array(vec![])),
                    );
                }
                return emit_result(merged, ctx.format, format_topic_job_text, format_topic_job_md);
            }
            let mut out = payload;
            if let Some(obj) = out.as_object_mut() {
                obj.entry("ok".to_string()).or_insert(Value::Bool(true));
            }
            emit_result(out, ctx.format, format_topic_job_text, format_topic_job_md)
        }
    }
}

fn format_topic_job_text(v: &Value) -> String {
    if v.get("existed").and_then(Value::as_bool) == Some(true) {
        let kind = v["kind"].as_str().unwrap_or("existing");
        let repo = v["duplicateRepo"].as_str().unwrap_or("");
        return format!("Already exists ({kind}): {repo}");
    }
    let mut lines = Vec::new();
    if let Some(topic) = v.get("topic").filter(|t| t.is_object()) {
        lines.push(format!(
            "Topic: {} [{}] {}",
            topic["id"].as_str().unwrap_or(""),
            topic["status"].as_str().unwrap_or(""),
            topic["title"].as_str().unwrap_or("")
        ));
    }
    if let Some(job) = v.get("job").filter(|j| j.is_object()) {
        lines.push(format!(
            "Job: {} [{}] (profile={})",
            job["id"].as_str().unwrap_or(""),
            job["status"].as_str().unwrap_or(""),
            job["profileId"].as_str().unwrap_or("")
        ));
    }
    if lines.is_empty() {
        "OK".into()
    } else {
        lines.join("\n")
    }
}

fn format_topic_job_md(v: &Value) -> String {
    format_topic_job_text(v)
}
