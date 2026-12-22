use super::CliContext;
use crate::cli::args::{
    ExportArgs, ExportCommand, ExportTargetArg, KuPublishFlags, PublishArgs, PublishCommand,
    PublishKuCommand, PublishModeArg, PublishSettingsCommand, PublishTargetsCommand,
};
use crate::cli::client::{encode_path_segment, resolve_backend, Backend};
use crate::cli::output::{emit_raw_string, emit_result, emit_stream_event, CliError, OutputFormat};
use crate::cli::wait::{wait_for_job, WaitOptions};
use crate::services::export::{self as export_svc, PublishInput, TargetInput};
use serde_json::{json, Value};

fn write_output_file(path: &std::path::Path, content: &str) -> Result<(), CliError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    std::fs::write(path, content)?;
    Ok(())
}

pub async fn run_export(ctx: &CliContext<'_>, args: &ExportArgs) -> Result<(), CliError> {
    let backend = resolve_backend(ctx.workspace, ctx.mode).await?;
    match &args.command {
        ExportCommand::Targets => {
            let mut value = match &backend {
                Backend::Http { client, .. } => client.get_json("/api/export-targets").await?,
                Backend::Direct { state, .. } => export_svc::export_targets(state).await?,
            };
            if let Some(obj) = value.as_object_mut() {
                obj.insert("ok".into(), Value::Bool(true));
            }
            emit_result(
                value,
                ctx.format,
                |v| {
                    v["targets"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default()
                        .iter()
                        .map(|t| {
                            format!(
                                "{}  {} — {}",
                                t["id"].as_str().unwrap_or(""),
                                t["label"].as_str().unwrap_or(""),
                                t["description"].as_str().unwrap_or("")
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                },
                |v| {
                    v["targets"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default()
                        .iter()
                        .map(|t| {
                            format!(
                                "- `{}` ({}) — {}",
                                t["id"].as_str().unwrap_or(""),
                                t["label"].as_str().unwrap_or(""),
                                t["description"].as_str().unwrap_or("")
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                },
            )
        }
        ExportCommand::Prepare {
            slug,
            target,
            output,
        } => {
            let target_str = match target {
                ExportTargetArg::WechatMp => "wechat-mp",
                ExportTargetArg::XArticle => "x-article",
            };
            let mut payload = match &backend {
                Backend::Http { client, .. } => {
                    client
                        .post_empty(&format!(
                            "/api/articles/{}/export/{}/prepare",
                            encode_path_segment(slug),
                            target_str
                        ))
                        .await?
                }
                Backend::Direct { state, .. } => export_svc::prepare_article_export(state, slug)?,
            };
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("ok".into(), Value::Bool(true));
                obj.insert("target".into(), json!(target_str));
            }
            if let Some(path) = output {
                let text = serde_json::to_string_pretty(&payload)?;
                write_output_file(path, &text)?;
                return emit_result(
                    json!({
                        "ok": true,
                        "slug": slug,
                        "target": target_str,
                        "output": path.to_string_lossy(),
                        "mermaidBlockCount": payload["mermaidBlocks"].as_array().map(Vec::len).unwrap_or(0),
                        "assetCount": payload["document"]["assets"].as_object().map(|m| m.len()).unwrap_or(0),
                    }),
                    ctx.format,
                    |v| format!("Exported {slug} ({target_str}) -> {}", v["output"].as_str().unwrap_or("")),
                    |v| format!("Exported `{slug}` (`{target_str}`) -> `{}`", v["output"].as_str().unwrap_or("")),
                );
            }
            emit_result(
                payload,
                ctx.format,
                |v| {
                    format!(
                        "Prepared {} ({target_str}): {} assets, {} mermaid blocks",
                        slug,
                        v["document"]["assets"].as_object().map(|m| m.len()).unwrap_or(0),
                        v["mermaidBlocks"].as_array().map(Vec::len).unwrap_or(0),
                    )
                },
                |v| v["document"]["markdown"].as_str().unwrap_or("").to_string(),
            )
        }
        ExportCommand::Notes { slug, output } => {
            let exported = match &backend {
                Backend::Http { client, .. } => {
                    let slugs: Vec<String> = if let Some(slug) = slug {
                        vec![slug.clone()]
                    } else {
                        let data = client.get_json("/api/articles").await?;
                        data["articles"]
                            .as_array()
                            .cloned()
                            .unwrap_or_default()
                            .iter()
                            .filter_map(|a| a["slug"].as_str().map(str::to_string))
                            .collect()
                    };
                    let mut rows = Vec::new();
                    for s in slugs {
                        let data = client
                            .get_json(&format!("/api/articles/{}/notes", encode_path_segment(&s)))
                            .await?;
                        let notes = data["notes"].as_array().cloned().unwrap_or_default();
                        let replies = data["replies"].as_array().cloned().unwrap_or_default();
                        for mut note in notes {
                            let id = note["id"].as_str().unwrap_or("").to_string();
                            let note_replies = replies
                                .iter()
                                .filter(|r| r["noteId"].as_str() == Some(&id))
                                .map(|r| {
                                    let sources: Value = r["sourcesJson"]
                                        .as_str()
                                        .and_then(|s| serde_json::from_str(s).ok())
                                        .unwrap_or_else(|| json!([]));
                                    json!({
                                        "id": r["id"],
                                        "author": r["author"],
                                        "body": r["body"],
                                        "sources": sources,
                                        "jobId": r["jobId"],
                                        "createdAt": r["createdAt"],
                                    })
                                })
                                .collect::<Vec<_>>();
                            if let Some(obj) = note.as_object_mut() {
                                obj.insert("replies".into(), Value::Array(note_replies));
                            }
                            rows.push(note);
                        }
                    }
                    json!({ "exportedAt": crate::store::db::now_iso(), "notes": rows })
                }
                Backend::Direct { state, .. } => {
                    export_svc::export_notes(state, slug.as_deref())?
                }
            };
            let count = exported["notes"].as_array().map(Vec::len).unwrap_or(0);
            if let Some(path) = output {
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let rendered = if ext == "md" {
                    export_svc::format_notes_markdown(&exported)
                } else if ext == "yml" || ext == "yaml" {
                    serde_yaml::to_string(&exported)
                        .map_err(|e| CliError::runtime(format!("YAML 序列化失败：{e}")))?
                } else {
                    serde_json::to_string_pretty(&exported)?
                };
                write_output_file(path, &rendered)?;
                return emit_result(
                    json!({
                        "ok": true,
                        "count": count,
                        "output": path.to_string_lossy(),
                    }),
                    ctx.format,
                    |v| format!("Exported {count} notes -> {}", v["output"].as_str().unwrap_or("")),
                    |v| format!("Exported {count} notes -> `{}`", v["output"].as_str().unwrap_or("")),
                );
            }
            if ctx.format == OutputFormat::Md {
                emit_raw_string(&export_svc::format_notes_markdown(&exported));
                return Ok(());
            }
            let mut out = exported;
            if let Some(obj) = out.as_object_mut() {
                obj.insert("ok".into(), Value::Bool(true));
                obj.insert("count".into(), json!(count));
            }
            emit_result(
                out,
                ctx.format,
                |_| format!("Exported {count} notes."),
                |v| export_svc::format_notes_markdown(v),
            )
        }
    }
}

async fn build_publish_input(
    backend: &Backend,
    slug: &str,
    flags: &KuPublishFlags,
) -> Result<PublishInput, CliError> {
    let inferred_mode = match flags.publish_mode {
        Some(PublishModeArg::Create) => "create",
        Some(PublishModeArg::Update) => "update",
        None if flags.doc_id.is_some() => "update",
        None => "create",
    };
    let mut doc_id = flags.doc_id.clone();
    let mut title = flags.title.clone();
    if inferred_mode == "create" && title.as_deref().unwrap_or("").trim().is_empty() {
        let article_title = match backend {
            Backend::Http { client, .. } => client
                .get_json(&format!("/api/articles/{}", encode_path_segment(slug)))
                .await
                .ok()
                .and_then(|v| v["article"]["title"].as_str().map(str::to_string)),
            Backend::Direct { state, .. } => state
                .load_content()
                .ok()
                .and_then(|c| c.articles.iter().find(|a| a.slug == slug).map(|a| a.title.clone())),
        };
        title = article_title;
    }
    if inferred_mode == "update" && doc_id.as_deref().unwrap_or("").trim().is_empty() {
        let saved_doc_id = match backend {
            Backend::Http { client, .. } => client
                .get_json(&format!(
                    "/api/articles/{}/publish-targets",
                    encode_path_segment(slug)
                ))
                .await
                .ok()
                .and_then(|v| {
                    v["targets"].as_array().and_then(|items| {
                        items
                            .iter()
                            .find(|t| t["target"].as_str() == Some("baidu-ku"))
                            .and_then(|t| t["remoteId"].as_str().map(str::to_string))
                    })
                }),
            Backend::Direct { state, .. } => state
                .state
                .get_publish_target(slug, "baidu-ku")
                .ok()
                .flatten()
                .map(|r| r.remote_id),
        };
        doc_id = saved_doc_id;
    }
    Ok(PublishInput {
        mode: inferred_mode.to_string(),
        doc_id,
        title,
        repo_id: flags.repo_id.clone(),
        parent_doc_id: flags.parent_doc_id.clone(),
        username: flags.username.clone(),
        notes: None,
        note_ids: (!flags.note_ids.is_empty()).then(|| flags.note_ids.clone()),
        include_notes: Some(!flags.no_notes),
        include_replies: Some(!flags.no_replies),
        confirm_diagram_overwrite: flags.confirm_diagram_overwrite.then_some(true),
        reuse_existing_images: flags.reuse_existing_images.then_some(true),
        ku_bin_path: flags.ku_bin_path.clone(),
    })
}

pub async fn run_publish(ctx: &CliContext<'_>, args: &PublishArgs) -> Result<(), CliError> {
    let backend = resolve_backend(ctx.workspace, ctx.mode).await?;
    match &args.command {
        PublishCommand::Ku(ku_args) => match &ku_args.command {
            PublishKuCommand::Preflight { slug, flags } => {
                let input = build_publish_input(&backend, slug, flags).await?;
                let result = match &backend {
                    Backend::Http { client, .. } => {
                        client
                            .post_json(
                                &format!(
                                    "/api/articles/{}/publish/baidu-ku/preflight",
                                    encode_path_segment(slug)
                                ),
                                &input,
                            )
                            .await?
                    }
                    Backend::Direct { state, .. } => {
                        export_svc::preflight_baidu_ku(state, slug, &input).await?
                    }
                };
                emit_result(
                    result,
                    ctx.format,
                    |v| {
                        let can = v["canPublish"].as_bool().unwrap_or(false);
                        let warnings = v["warnings"].as_array().map(Vec::len).unwrap_or(0);
                        format!("Ku preflight ({slug}): canPublish={can}, warnings={warnings}")
                    },
                    |v| format!("```json\n{}\n```", serde_json::to_string_pretty(v).unwrap_or_default()),
                )
            }
            PublishKuCommand::Run {
                slug,
                flags,
                wait,
                stream,
                timeout,
                cancel_on_timeout,
            } => {
                let input = build_publish_input(&backend, slug, flags).await?;
                let mut payload = match &backend {
                    Backend::Http { client, .. } => {
                        client
                            .post_json(
                                &format!(
                                    "/api/articles/{}/publish/baidu-ku",
                                    encode_path_segment(slug)
                                ),
                                &input,
                            )
                            .await?
                    }
                    Backend::Direct { state, .. } => {
                        let (job, deduplicated) = export_svc::enqueue_baidu_ku(state, slug, input)?;
                        json!({ "ok": true, "job": job, "deduplicated": deduplicated })
                    }
                };
                if *wait || *stream {
                    let job_id = payload["job"]["id"]
                        .as_str()
                        .ok_or_else(|| CliError::runtime("响应缺少 job.id"))?
                        .to_string();
                    if *stream {
                        emit_stream_event(&json!({
                            "event": "enqueued",
                            "job": payload["job"],
                            "deduplicated": payload["deduplicated"].as_bool().unwrap_or(false),
                        }));
                    }
                    let waited = wait_for_job(
                        &backend,
                        &job_id,
                        &WaitOptions {
                            stream: *stream,
                            timeout_sec: *timeout,
                            cancel_on_timeout: *cancel_on_timeout,
                            no_sync: true,
                        },
                    )
                    .await?;
                    if *stream {
                        return Ok(());
                    }
                    if let Some(obj) = payload.as_object_mut() {
                        obj.entry("ok".to_string()).or_insert(Value::Bool(true));
                        obj.insert("executionMode".into(), waited["executionMode"].clone());
                        obj.insert("job".into(), waited["job"].clone());
                        obj.insert("logs".into(), waited["logs"].clone());
                    }
                } else if let Some(obj) = payload.as_object_mut() {
                    obj.entry("ok".to_string()).or_insert(Value::Bool(true));
                }
                emit_result(
                    payload,
                    ctx.format,
                    |v| {
                        format!(
                            "Ku publish job {} [{}]",
                            v["job"]["id"].as_str().unwrap_or(""),
                            v["job"]["status"].as_str().unwrap_or("")
                        )
                    },
                    |v| {
                        format!(
                            "Ku publish job `{}` [{}]",
                            v["job"]["id"].as_str().unwrap_or(""),
                            v["job"]["status"].as_str().unwrap_or("")
                        )
                    },
                )
            }
        },
        PublishCommand::Targets(targets_args) => match &targets_args.command {
            PublishTargetsCommand::Get { slug } => {
                let mut value = match &backend {
                    Backend::Http { client, .. } => {
                        client
                            .get_json(&format!(
                                "/api/articles/{}/publish-targets",
                                encode_path_segment(slug)
                            ))
                            .await?
                    }
                    Backend::Direct { state, .. } => {
                        let targets = export_svc::list_publish_targets(state, slug)?;
                        json!({ "targets": targets })
                    }
                };
                if let Some(obj) = value.as_object_mut() {
                    obj.insert("ok".into(), Value::Bool(true));
                }
                emit_result(
                    value,
                    ctx.format,
                    |v| {
                        let items = v["targets"].as_array().cloned().unwrap_or_default();
                        if items.is_empty() {
                            return "No publish targets saved.".into();
                        }
                        items
                            .iter()
                            .map(|t| {
                                format!(
                                    "{} -> {}",
                                    t["target"].as_str().unwrap_or(""),
                                    t["remoteId"].as_str().unwrap_or("")
                                )
                            })
                            .collect::<Vec<_>>()
                            .join("\n")
                    },
                    |v| format!("```json\n{}\n```", serde_json::to_string_pretty(v).unwrap_or_default()),
                )
            }
            PublishTargetsCommand::Set {
                slug,
                target,
                remote_id,
                remote_url,
                repo_id,
                parent_doc_id,
            } => {
                let input = TargetInput {
                    remote_id: remote_id.clone(),
                    remote_url: remote_url.clone(),
                    repo_id: repo_id.clone(),
                    parent_doc_id: parent_doc_id.clone(),
                };
                let mut value = match &backend {
                    Backend::Http { client, .. } => {
                        client
                            .put_json(
                                &format!(
                                    "/api/articles/{}/publish-targets/{}",
                                    encode_path_segment(slug),
                                    encode_path_segment(target)
                                ),
                                &json!({
                                    "remoteId": input.remote_id,
                                    "remoteUrl": input.remote_url,
                                    "repoId": input.repo_id,
                                    "parentDocId": input.parent_doc_id,
                                }),
                            )
                            .await?
                    }
                    Backend::Direct { state, .. } => {
                        let record = export_svc::put_publish_target(state, slug, target, &input)?;
                        json!({ "target": record })
                    }
                };
                if let Some(obj) = value.as_object_mut() {
                    obj.insert("ok".into(), Value::Bool(true));
                }
                emit_result(
                    value,
                    ctx.format,
                    |_| format!("Saved publish target {slug}/{target} -> {remote_id}"),
                    |_| format!("Saved publish target `{slug}/{target}` -> `{remote_id}`"),
                )
            }
        },
        PublishCommand::Settings(settings_args) => match &settings_args.command {
            PublishSettingsCommand::Get => {
                let mut value = match &backend {
                    Backend::Http { client, .. } => {
                        client.get_json("/api/publish-settings").await?
                    }
                    Backend::Direct { state, .. } => {
                        let (settings, detected) = export_svc::get_publish_settings(state).await?;
                        json!({ "settings": settings, "detected": detected })
                    }
                };
                if let Some(obj) = value.as_object_mut() {
                    obj.insert("ok".into(), Value::Bool(true));
                }
                emit_result(
                    value,
                    ctx.format,
                    |v| serde_json::to_string_pretty(v).unwrap_or_default(),
                    |v| format!("```json\n{}\n```", serde_json::to_string_pretty(v).unwrap_or_default()),
                )
            }
            PublishSettingsCommand::Set {
                uuap_username,
                ku_repo_id,
                ku_parent_doc_id,
                ku_bin_path,
                json_input,
            } => {
                let settings_obj = if let Some(raw) = json_input {
                    serde_json::from_str::<Value>(raw)
                        .map_err(|e| CliError::usage(format!("--json-input 不是有效 JSON：{e}")))?
                } else {
                    let mut existing = match &backend {
                        Backend::Http { client, .. } => {
                            let data = client.get_json("/api/publish-settings").await?;
                            data["settings"].as_object().cloned().unwrap_or_default()
                        }
                        Backend::Direct { state, .. } => state
                            .state
                            .get_publish_settings()?
                            .into_iter()
                            .map(|(k, v)| (k, Value::String(v)))
                            .collect(),
                    };
                    if let Some(v) = uuap_username {
                        existing.insert("uuapUsername".into(), json!(v));
                    }
                    if let Some(v) = ku_repo_id {
                        existing.insert("kuRepoId".into(), json!(v));
                    }
                    if let Some(v) = ku_parent_doc_id {
                        existing.insert("kuParentDocId".into(), json!(v));
                    }
                    if let Some(v) = ku_bin_path {
                        existing.insert("kuBinPath".into(), json!(v));
                    }
                    Value::Object(existing)
                };
                let mut value = match &backend {
                    Backend::Http { client, .. } => {
                        client
                            .put_json("/api/publish-settings", &json!({ "settings": settings_obj }))
                            .await?
                    }
                    Backend::Direct { state, .. } => {
                        let settings = export_svc::put_publish_settings(state, &settings_obj)?;
                        json!({ "settings": settings })
                    }
                };
                if let Some(obj) = value.as_object_mut() {
                    obj.insert("ok".into(), Value::Bool(true));
                }
                emit_result(
                    value,
                    ctx.format,
                    |v| serde_json::to_string_pretty(v).unwrap_or_default(),
                    |v| format!("```json\n{}\n```", serde_json::to_string_pretty(v).unwrap_or_default()),
                )
            }
        },
    }
}
