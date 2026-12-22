use super::{read_text_source, CliContext};
use crate::cli::args::{
    NoteKindArg, NoteStatusArg, NotesArgs, NotesCommand, RewriteArgs, SnippetKindArg,
};
use crate::cli::client::{encode_path_segment, resolve_backend, Backend};
use crate::cli::output::{emit_result, emit_stream_event, CliError};
use crate::cli::wait::{wait_for_job, WaitOptions};
use crate::domain::{NoteKind, NoteStatus, SnippetKind};
use crate::services::articles::{self as articles_svc, RewriteInput};
use crate::services::notes::{self as notes_svc, NoteInput};
use serde_json::{json, Value};

fn map_note_kind(kind: NoteKindArg) -> NoteKind {
    match kind {
        NoteKindArg::Note => NoteKind::Note,
        NoteKindArg::Question => NoteKind::Question,
    }
}

fn map_note_status(status: NoteStatusArg) -> NoteStatus {
    match status {
        NoteStatusArg::Open => NoteStatus::Open,
        NoteStatusArg::Queued => NoteStatus::Queued,
        NoteStatusArg::Answered => NoteStatus::Answered,
        NoteStatusArg::Resolved => NoteStatus::Resolved,
    }
}

fn map_snippet_kind(kind: SnippetKindArg) -> SnippetKind {
    match kind {
        SnippetKindArg::Paragraph => SnippetKind::Paragraph,
        SnippetKindArg::Heading => SnippetKind::Heading,
        SnippetKindArg::Code => SnippetKind::Code,
        SnippetKindArg::Quote => SnippetKind::Quote,
        SnippetKindArg::ListItem => SnippetKind::ListItem,
        SnippetKindArg::Table => SnippetKind::Table,
    }
}

pub async fn run_notes(ctx: &CliContext<'_>, args: &NotesArgs) -> Result<(), CliError> {
    let backend = resolve_backend(ctx.workspace, ctx.mode).await?;
    match &args.command {
        NotesCommand::List { slug } => {
            let value = match &backend {
                Backend::Http { client, .. } => {
                    let mut data = client
                        .get_json(&format!(
                            "/api/articles/{}/notes",
                            encode_path_segment(slug)
                        ))
                        .await?;
                    if let Some(obj) = data.as_object_mut() {
                        obj.insert("ok".into(), Value::Bool(true));
                    }
                    data
                }
                Backend::Direct { state, .. } => {
                    let (notes, replies, repos) = notes_svc::list_notes(state, slug)?;
                    json!({ "ok": true, "notes": notes, "replies": replies, "repos": repos })
                }
            };
            emit_result(
                value,
                ctx.format,
                |v| {
                    let notes = v["notes"].as_array().cloned().unwrap_or_default();
                    if notes.is_empty() {
                        return "No notes found.".into();
                    }
                    notes
                        .iter()
                        .map(|n| {
                            format!(
                                "{}  [{}|{}]  {}",
                                n["id"].as_str().unwrap_or(""),
                                n["kind"].as_str().unwrap_or(""),
                                n["status"].as_str().unwrap_or(""),
                                n["body"].as_str().unwrap_or("").replace('\n', " ")
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                },
                |v| {
                    let notes = v["notes"].as_array().cloned().unwrap_or_default();
                    notes
                        .iter()
                        .map(|n| {
                            format!(
                                "- `{}` ({}/{}) {}",
                                n["id"].as_str().unwrap_or(""),
                                n["kind"].as_str().unwrap_or(""),
                                n["status"].as_str().unwrap_or(""),
                                n["body"].as_str().unwrap_or("")
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                },
            )
        }
        NotesCommand::Create {
            slug,
            kind,
            body,
            body_file,
            body_stdin,
            block_id,
            quote_exact,
            quote_prefix,
            quote_suffix,
            quote_raw,
            snippet_kind,
            snippet_language,
            block_index,
        } => {
            let body_text = read_text_source(body.as_deref(), body_file.as_deref(), *body_stdin)?
                .ok_or_else(|| CliError::usage("需要提供 --body、--body-file 或 --body-stdin"))?;
            let input = NoteInput {
                kind: map_note_kind(*kind),
                body: body_text,
                block_id: block_id.clone(),
                quote_exact: quote_exact.clone(),
                quote_prefix: quote_prefix.clone(),
                quote_suffix: quote_suffix.clone(),
                quote_raw: quote_raw.clone(),
                snippet_kind: snippet_kind.map(map_snippet_kind),
                snippet_language: snippet_language.clone(),
                block_index: *block_index,
            };
            let note = match &backend {
                Backend::Http { client, .. } => {
                    let payload = json!({
                        "kind": input.kind,
                        "body": input.body,
                        "blockId": input.block_id,
                        "quoteExact": input.quote_exact,
                        "quotePrefix": input.quote_prefix,
                        "quoteSuffix": input.quote_suffix,
                        "quoteRaw": input.quote_raw,
                        "snippetKind": input.snippet_kind,
                        "snippetLanguage": input.snippet_language,
                        "blockIndex": input.block_index,
                    });
                    let data = client
                        .post_json(
                            &format!("/api/articles/{}/notes", encode_path_segment(slug)),
                            &payload,
                        )
                        .await?;
                    data.get("note").cloned().unwrap_or(Value::Null)
                }
                Backend::Direct { state, .. } => {
                    serde_json::to_value(notes_svc::create_note(state, slug, input)?)?
                }
            };
            emit_result(
                json!({ "ok": true, "note": note }),
                ctx.format,
                |v| format!("Created note {}", v["note"]["id"].as_str().unwrap_or("")),
                |v| format!("Created note `{}`", v["note"]["id"].as_str().unwrap_or("")),
            )
        }
        NotesCommand::Update {
            note_id,
            body,
            body_file,
            status,
        } => {
            let body_text = read_text_source(body.as_deref(), body_file.as_deref(), false)?;
            let mapped_status = status.map(map_note_status);
            if body_text.is_none() && mapped_status.is_none() {
                return Err(CliError::usage("至少需要提供 --body/--body-file 或 --status"));
            }
            let note = match &backend {
                Backend::Http { client, .. } => {
                    let mut payload = serde_json::Map::new();
                    if let Some(b) = &body_text {
                        payload.insert("body".into(), json!(b));
                    }
                    if let Some(s) = mapped_status {
                        payload.insert("status".into(), serde_json::to_value(s)?);
                    }
                    let data = client
                        .patch_json(
                            &format!("/api/notes/{}", encode_path_segment(note_id)),
                            &Value::Object(payload),
                        )
                        .await?;
                    data.get("note").cloned().unwrap_or(Value::Null)
                }
                Backend::Direct { state, .. } => serde_json::to_value(notes_svc::update_note(
                    state,
                    note_id,
                    body_text.as_deref(),
                    mapped_status,
                )?)?,
            };
            emit_result(
                json!({ "ok": true, "note": note }),
                ctx.format,
                |v| format!("Updated note {}", v["note"]["id"].as_str().unwrap_or("")),
                |v| format!("Updated note `{}`", v["note"]["id"].as_str().unwrap_or("")),
            )
        }
        NotesCommand::Reply {
            note_id,
            body,
            body_file,
        } => {
            let body_text = read_text_source(body.as_deref(), body_file.as_deref(), false)?
                .ok_or_else(|| CliError::usage("需要提供 --body 或 --body-file"))?;
            let reply = match &backend {
                Backend::Http { client, .. } => {
                    let data = client
                        .post_json(
                            &format!("/api/notes/{}/replies", encode_path_segment(note_id)),
                            &json!({ "body": body_text }),
                        )
                        .await?;
                    data.get("reply").cloned().unwrap_or(Value::Null)
                }
                Backend::Direct { state, .. } => {
                    serde_json::to_value(notes_svc::create_reply(state, note_id, &body_text)?)?
                }
            };
            emit_result(
                json!({ "ok": true, "reply": reply }),
                ctx.format,
                |v| format!("Created reply {}", v["reply"]["id"].as_str().unwrap_or("")),
                |v| format!("Created reply `{}`", v["reply"]["id"].as_str().unwrap_or("")),
            )
        }
        NotesCommand::Reanchor { note_id } => {
            let note = match &backend {
                Backend::Http { client, .. } => {
                    let data = client
                        .post_empty(&format!(
                            "/api/notes/{}/reanchor",
                            encode_path_segment(note_id)
                        ))
                        .await?;
                    data.get("note").cloned().unwrap_or(Value::Null)
                }
                Backend::Direct { state, .. } => {
                    serde_json::to_value(notes_svc::reanchor_note(state, note_id)?)?
                }
            };
            emit_result(
                json!({ "ok": true, "note": note }),
                ctx.format,
                |v| {
                    format!(
                        "Reanchored note {} -> {}",
                        v["note"]["id"].as_str().unwrap_or(""),
                        v["note"]["blockId"].as_str().unwrap_or("")
                    )
                },
                |v| {
                    format!(
                        "Reanchored `{}` -> `{}`",
                        v["note"]["id"].as_str().unwrap_or(""),
                        v["note"]["blockId"].as_str().unwrap_or("")
                    )
                },
            )
        }
        NotesCommand::Delete { note_id, yes } => {
            if !yes {
                return Err(CliError::confirmation_required(
                    "删除笔记需要显式传入 --yes",
                ));
            }
            match &backend {
                Backend::Http { client, .. } => {
                    client
                        .delete_json(&format!("/api/notes/{}", encode_path_segment(note_id)))
                        .await?;
                }
                Backend::Direct { state, .. } => {
                    notes_svc::delete_note(state, note_id)?;
                }
            }
            emit_result(
                json!({ "ok": true, "deleted": true, "noteId": note_id }),
                ctx.format,
                |_| format!("Deleted note {note_id}"),
                |_| format!("Deleted note `{note_id}`"),
            )
        }
        NotesCommand::Ask {
            note_id,
            question,
            commentary,
            profile,
            wait,
            stream,
            timeout,
            cancel_on_timeout,
        } => {
            if let Some(q) = question.as_deref().filter(|s| !s.trim().is_empty()) {
                match &backend {
                    Backend::Http { client, .. } => {
                        client
                            .post_json(
                                &format!("/api/notes/{}/replies", encode_path_segment(note_id)),
                                &json!({ "body": q }),
                            )
                            .await?;
                    }
                    Backend::Direct { state, .. } => {
                        notes_svc::create_reply(state, note_id, q)?;
                    }
                }
            }
            let payload = match &backend {
                Backend::Http { client, .. } => {
                    let route = if *commentary {
                        format!("/api/notes/{}/commentary", encode_path_segment(note_id))
                    } else {
                        format!("/api/notes/{}/ask", encode_path_segment(note_id))
                    };
                    if let Some(pid) = profile.as_deref() {
                        client.post_json(&route, &json!({ "profileId": pid })).await?
                    } else {
                        client.post_empty(&route).await?
                    }
                }
                Backend::Direct { state, .. } => {
                    let (job, deduplicated) = if *commentary {
                        notes_svc::commentary_note(state, note_id, profile.as_deref())?
                    } else {
                        notes_svc::ask_note(state, note_id, profile.as_deref())?
                    };
                    json!({ "ok": true, "job": job, "deduplicated": deduplicated })
                }
            };
            finish_enqueued(
                ctx,
                &backend,
                payload,
                *wait || *stream,
                WaitOptions {
                    stream: *stream,
                    timeout_sec: *timeout,
                    cancel_on_timeout: *cancel_on_timeout,
                    no_sync: true,
                },
            )
            .await
        }
        NotesCommand::Promote {
            note_id,
            profile,
            wait,
            stream,
            timeout,
            cancel_on_timeout,
        } => {
            let payload = match &backend {
                Backend::Http { client, .. } => {
                    let route = format!("/api/notes/{}/promote", encode_path_segment(note_id));
                    if let Some(pid) = profile.as_deref() {
                        client.post_json(&route, &json!({ "profileId": pid })).await?
                    } else {
                        client.post_empty(&route).await?
                    }
                }
                Backend::Direct { state, .. } => {
                    let (topic, job, deduplicated) =
                        notes_svc::promote_note(state, note_id, profile.as_deref())?;
                    json!({ "ok": true, "topic": topic, "job": job, "deduplicated": deduplicated })
                }
            };
            finish_enqueued(
                ctx,
                &backend,
                payload,
                *wait || *stream,
                WaitOptions {
                    stream: *stream,
                    timeout_sec: *timeout,
                    cancel_on_timeout: *cancel_on_timeout,
                    no_sync: false,
                },
            )
            .await
        }
    }
}

pub async fn run_rewrite(ctx: &CliContext<'_>, args: &RewriteArgs) -> Result<(), CliError> {
    let instruction = read_text_source(
        args.instruction.as_deref(),
        args.instruction_file.as_deref(),
        args.instruction_stdin,
    )?
    .unwrap_or_default();
    let input = RewriteInput {
        instruction,
        note_ids: args.note_ids.clone(),
        include_replies: !args.no_replies,
        use_deep_wiki: !args.no_deepwiki,
        mark_notes_resolved: args.resolve_notes,
        clear_notes: args.clear_notes,
        profile_id: args.profile.clone(),
    };
    let backend = resolve_backend(ctx.workspace, ctx.mode).await?;
    let payload = match &backend {
        Backend::Http { client, .. } => {
            let body = json!({
                "instruction": input.instruction,
                "noteIds": input.note_ids,
                "includeReplies": input.include_replies,
                "useDeepWiki": input.use_deep_wiki,
                "markNotesResolved": input.mark_notes_resolved,
                "clearNotes": input.clear_notes,
                "profileId": input.profile_id,
            });
            client
                .post_json(
                    &format!("/api/articles/{}/rewrite", encode_path_segment(&args.slug)),
                    &body,
                )
                .await?
        }
        Backend::Direct { state, .. } => {
            let (job, deduplicated) = articles_svc::enqueue_rewrite(state, &args.slug, input)?;
            json!({ "ok": true, "job": job, "deduplicated": deduplicated })
        }
    };
    finish_enqueued(
        ctx,
        &backend,
        payload,
        args.wait.wait || args.wait.stream,
        WaitOptions {
            stream: args.wait.stream,
            timeout_sec: args.wait.timeout,
            cancel_on_timeout: args.wait.cancel_on_timeout,
            no_sync: args.wait.no_sync,
        },
    )
    .await
}

async fn finish_enqueued(
    ctx: &CliContext<'_>,
    backend: &Backend,
    mut payload: Value,
    should_wait: bool,
    wait_opts: WaitOptions,
) -> Result<(), CliError> {
    if should_wait {
        let job_id = payload
            .get("job")
            .and_then(|j| j.get("id"))
            .and_then(Value::as_str)
            .ok_or_else(|| CliError::runtime("入队响应缺少 job.id"))?
            .to_string();
        if wait_opts.stream {
            emit_stream_event(&json!({
                "event": "enqueued",
                "job": payload.get("job").cloned().unwrap_or(Value::Null),
                "topic": payload.get("topic").cloned().unwrap_or(Value::Null),
                "deduplicated": payload.get("deduplicated").and_then(Value::as_bool).unwrap_or(false),
            }));
        }
        let waited = wait_for_job(backend, &job_id, &wait_opts).await?;
        if wait_opts.stream {
            return Ok(());
        }
        if let Some(obj) = payload.as_object_mut() {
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
    } else if let Some(obj) = payload.as_object_mut() {
        obj.entry("ok".to_string()).or_insert(Value::Bool(true));
    }
    emit_result(
        payload,
        ctx.format,
        |v| {
            let job = &v["job"];
            format!(
                "Job {} [{}] type={}",
                job["id"].as_str().unwrap_or(""),
                job["status"].as_str().unwrap_or(""),
                job["type"].as_str().unwrap_or("")
            )
        },
        |v| {
            let job = &v["job"];
            format!(
                "Job `{}` [{}] `{}`",
                job["id"].as_str().unwrap_or(""),
                job["status"].as_str().unwrap_or(""),
                job["type"].as_str().unwrap_or("")
            )
        },
    )
}
