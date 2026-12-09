use super::{json_response, parse_json, ApiError};
use crate::app_state::AppState;
use crate::content::blocks::extract_blocks;
use crate::domain::{NoteKind, NoteStatus, ReplyAuthor, TopicStatus};
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};

fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub async fn list_notes(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Response, ApiError> {
    let notes = state.state.list_notes(Some(&slug))?;
    let ids = notes.iter().map(|note| note.id.clone()).collect::<Vec<_>>();
    let replies = state.state.list_replies(&ids)?;
    let content = super::api::load_content(&state)?;
    let repos = content
        .articles
        .iter()
        .find(|article| article.slug == slug)
        .and_then(|article| article.source.as_ref())
        .map(|source| source.repos.clone())
        .unwrap_or_default();
    Ok(json_response(
        StatusCode::OK,
        json!({ "notes": notes, "replies": replies, "repos": repos }),
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoteInput {
    kind: NoteKind,
    body: String,
    block_id: Option<String>,
    quote_exact: Option<String>,
    quote_prefix: Option<String>,
    quote_suffix: Option<String>,
}

pub async fn create_note(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: NoteInput = parse_json(&body)?;
    let body = super::articles::validate_body_text(&input.body)?;
    let content = super::api::load_content(&state)?;
    let Some(article) = content.articles.iter().find(|article| article.slug == slug) else {
        return Err(ApiError::not_found("文章不存在"));
    };
    if let Some(block_id) = &input.block_id {
        if !extract_blocks(&article.markdown)
            .iter()
            .any(|block| &block.id == block_id)
        {
            return Err(ApiError::bad("blockId 在当前文章中不存在"));
        }
    }
    let note = state.state.create_note(
        &slug,
        input.kind,
        &body,
        input.block_id.as_deref(),
        input.quote_exact.as_deref(),
        input.quote_prefix.as_deref(),
        input.quote_suffix.as_deref(),
        None,
    )?;
    Ok(json_response(StatusCode::CREATED, json!({ "note": note })))
}

#[derive(Debug, Deserialize)]
struct PatchNoteInput {
    body: Option<String>,
    status: Option<NoteStatus>,
}

pub async fn patch_note(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: PatchNoteInput = parse_json(&body)?;
    let body = input
        .body
        .as_deref()
        .map(super::articles::validate_body_text)
        .transpose()?;
    let Some(note) = state
        .state
        .update_note(&id, body.as_deref(), input.status)?
    else {
        return Err(ApiError::not_found("笔记不存在"));
    };
    Ok(json_response(StatusCode::OK, json!({ "note": note })))
}

pub async fn delete_note(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    if state.state.delete_note(&id)? {
        Ok(StatusCode::NO_CONTENT.into_response())
    } else {
        Err(ApiError::not_found("笔记不存在"))
    }
}

pub async fn ask_note(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    if state.state.get_note(&id)?.is_none() {
        return Err(ApiError::not_found("笔记不存在"));
    }
    let key = sha256_hex(&format!("answer:{id}"));
    let payload = json!({ "noteId": id });
    let (job, deduplicated) = state.queue.enqueue_job(
        "answer_question",
        &payload,
        "repo-qa-default",
        Some(&key),
        None,
        None,
        None,
    )?;
    state
        .state
        .update_note(&id, None, Some(NoteStatus::Queued))?;
    Ok(json_response(
        if deduplicated {
            StatusCode::OK
        } else {
            StatusCode::ACCEPTED
        },
        json!({ "job": job, "deduplicated": deduplicated }),
    ))
}

#[derive(Debug, Deserialize)]
struct ReplyInput {
    body: String,
}

pub async fn create_reply(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: ReplyInput = parse_json(&body)?;
    let body = super::articles::validate_body_text(&input.body)?;
    if state.state.get_note(&id)?.is_none() {
        return Err(ApiError::not_found("笔记不存在"));
    }
    let reply = state
        .state
        .create_reply(&id, ReplyAuthor::User, &body, None, None)?;
    Ok(json_response(
        StatusCode::CREATED,
        json!({ "reply": reply }),
    ))
}

fn compact_title_body(body: &str) -> String {
    body.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(70)
        .collect()
}

pub async fn promote_note(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let Some(note) = state.state.get_note(&id)? else {
        return Err(ApiError::not_found("笔记不存在"));
    };
    let content = super::api::load_content(&state)?;
    let article = content
        .articles
        .iter()
        .find(|article| article.slug == note.slug);
    let replies = state.state.list_replies(std::slice::from_ref(&id))?;
    let thread = std::iter::once(note.body.clone())
        .chain(replies.iter().map(|reply| {
            format!(
                "{}：{}",
                if reply.author == ReplyAuthor::User {
                    "追问"
                } else {
                    "回答"
                },
                reply.body
            )
        }))
        .collect::<Vec<_>>()
        .join("\n\n");
    let title = format!("深入研究：{}", compact_title_body(&note.body));
    let article_title = article
        .map(|article| article.title.as_str())
        .unwrap_or(&note.slug);
    let prompt = format!(
        "来源文章：{article_title}\n\n将以下问答线程扩展成一篇结构完整的深度研究文章。保留问题意识，但补充背景、机制、实践建议和参考来源。\n\n{thread}"
    );
    let key = sha256_hex(&format!("promote:{id}"));
    if let Some(active) = state.queue.find_active_by_idempotency(&key)? {
        let payload: serde_json::Value = serde_json::from_str(&active.payload_json)?;
        let topic = payload
            .get("topicId")
            .and_then(serde_json::Value::as_str)
            .and_then(|topic_id| state.state.get_topic(topic_id).ok().flatten());
        return Ok(json_response(
            StatusCode::OK,
            json!({ "topic": topic, "job": active, "deduplicated": true }),
        ));
    }
    let repos = article
        .and_then(|article| article.source.as_ref())
        .map(|source| source.repos.clone())
        .unwrap_or_default();
    let suggested_topics = article
        .map(|article| article.topics.clone())
        .unwrap_or_default();
    let suggested_tags = article
        .map(|article| article.tags.clone())
        .unwrap_or_default();
    let topic = state.state.create_topic(
        &title,
        &prompt,
        &repos,
        "deep-research-default",
        Some(TopicStatus::Queued),
        &suggested_topics,
        &suggested_tags,
    )?;
    let payload = json!({
        "topicId": topic.id,
        "title": title,
        "prompt": prompt,
        "repos": topic.repos,
        "suggestedTopics": topic.suggested_topics,
        "suggestedTags": topic.suggested_tags,
    });
    let (job, deduplicated) = state.queue.enqueue_job(
        "generate_article",
        &payload,
        &topic.profile_id,
        Some(&key),
        None,
        None,
        None,
    )?;
    let topic = state
        .state
        .update_topic(&topic.id, None, None, Some(Some(&job.id)))?
        .ok_or_else(|| ApiError::not_found("主题不存在"))?;
    Ok(json_response(
        if deduplicated {
            StatusCode::OK
        } else {
            StatusCode::ACCEPTED
        },
        json!({ "topic": topic, "job": job, "deduplicated": deduplicated }),
    ))
}
