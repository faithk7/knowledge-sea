use super::{json_response, parse_json, validate_text, ApiError};
use crate::app_state::AppState;
use crate::content::{delete::delete_article_by_slug, recommend::RELATED_LIMIT};
use crate::domain::{Article, ArticleMeta};
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::Response,
};
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, HashSet};

fn article_meta(article: &Article) -> ArticleMeta {
    ArticleMeta {
        slug: article.slug.clone(),
        title: article.title.clone(),
        summary: article.summary.clone(),
        topics: article.topics.clone(),
        tags: article.tags.clone(),
        language: article.language,
        published_at: article.published_at.clone(),
        recommended: article.recommended,
        related: article.related.clone(),
        updated_at: article.updated_at.clone(),
        source: article.source.clone(),
        starred: None,
        plain_text: None,
    }
}

fn related_from_newest_index(article: &ArticleMeta, index: &[ArticleMeta]) -> Vec<ArticleMeta> {
    let by_slug: HashMap<&str, &ArticleMeta> = index
        .iter()
        .map(|item| (item.slug.as_str(), item))
        .collect();
    let mut chosen = Vec::new();
    let mut chosen_slugs = HashSet::new();
    for slug in &article.related {
        if let Some(candidate) = by_slug.get(slug.as_str()) {
            if candidate.slug != article.slug && chosen_slugs.insert(candidate.slug.clone()) {
                chosen.push((*candidate).clone());
            }
        }
    }

    let shared = |candidate: &ArticleMeta| {
        candidate
            .topics
            .iter()
            .filter(|topic| article.topics.contains(topic))
            .count()
            + candidate
                .tags
                .iter()
                .filter(|tag| article.tags.contains(tag))
                .count()
    };
    let mut filler = index
        .iter()
        .filter(|item| item.slug != article.slug && !chosen_slugs.contains(&item.slug))
        .map(|item| (shared(item), item.clone()))
        .filter(|(score, _)| *score > 0)
        .collect::<Vec<_>>();
    filler.sort_by(|(left, _), (right, _)| right.cmp(left));
    chosen.extend(filler.into_iter().map(|(_, item)| item));
    chosen.truncate(RELATED_LIMIT);
    chosen
}

pub async fn list_articles(State(state): State<AppState>) -> Result<Response, ApiError> {
    let content = super::api::load_content(&state)?;
    let starred = state.state.list_starred_slugs()?;
    let articles = content
        .articles
        .iter()
        .map(|article| {
            let mut meta = article_meta(article);
            meta.starred = Some(starred.contains(&article.slug));
            meta
        })
        .collect::<Vec<_>>();
    Ok(json_response(
        StatusCode::OK,
        json!({ "articles": articles, "redirects": content.redirects }),
    ))
}

pub async fn get_article(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Response, ApiError> {
    let content = super::api::load_content(&state)?;
    if let Some(to) = content.redirects.get(&slug) {
        return Ok(json_response(
            StatusCode::OK,
            json!({ "redirect": { "from": slug, "to": to } }),
        ));
    }
    let starred_slugs = state.state.list_starred_slugs()?;
    let index = content
        .articles
        .iter()
        .map(article_meta)
        .collect::<Vec<_>>();
    let Some(article) = content.articles.iter().find(|article| article.slug == slug) else {
        return Err(ApiError::not_found("文章不存在"));
    };
    let meta = article_meta(article);
    let mut related = related_from_newest_index(&meta, &index);
    for item in &mut related {
        item.starred = Some(starred_slugs.contains(&item.slug));
    }
    let starred = starred_slugs.contains(&article.slug);
    Ok(json_response(
        StatusCode::OK,
        json!({ "article": article, "related": related, "starred": starred }),
    ))
}

pub async fn delete_article(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Response, ApiError> {
    let result = delete_article_by_slug(&slug, &state.workspace_root, &state.state, &state.queue)?;
    state.remove_article_from_cache(&slug);
    Ok(json_response(StatusCode::OK, result))
}

#[derive(Debug, Deserialize)]
struct StarInput {
    starred: bool,
}

pub async fn star_article(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: StarInput = parse_json(&body)?;
    let content = super::api::load_content(&state)?;
    if !content.articles.iter().any(|article| article.slug == slug) {
        return Err(ApiError::not_found("文章不存在"));
    }
    state.state.set_starred(&slug, input.starred)?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "slug": slug, "starred": input.starred }),
    ))
}

fn rewrite_key(slug: &str) -> String {
    format!("rewrite-in-place:{slug}")
}

pub async fn get_rewrite(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Response, ApiError> {
    let job = state
        .queue
        .find_active_by_idempotency(&rewrite_key(&slug))?;
    Ok(json_response(StatusCode::OK, json!({ "job": job })))
}

fn default_true() -> bool {
    true
}
fn default_rewrite_profile() -> String {
    "deep-research-default".into()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RewriteInput {
    #[serde(default)]
    instruction: String,
    #[serde(default)]
    note_ids: Vec<String>,
    #[serde(default = "default_true")]
    include_replies: bool,
    #[serde(default = "default_true")]
    use_deep_wiki: bool,
    #[serde(default)]
    mark_notes_resolved: bool,
    #[serde(default)]
    clear_notes: bool,
    #[serde(default = "default_rewrite_profile")]
    profile_id: String,
}

pub async fn enqueue_rewrite(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: RewriteInput = parse_json(&body)?;
    let instruction = input.instruction.trim().to_string();
    if instruction.chars().count() > 20_000 {
        return Err(ApiError::bad("instruction 长度不能超过 20000"));
    }
    if input.note_ids.len() > 100 {
        return Err(ApiError::bad("noteIds 最多 100 项"));
    }
    let content = super::api::load_content(&state)?;
    if !content.articles.iter().any(|article| article.slug == slug) {
        return Err(ApiError::not_found("文章不存在或未发布"));
    }
    let profiles = state.profiles()?;
    if !profiles.profiles.contains_key(&input.profile_id) {
        return Err(ApiError::bad(format!(
            "未知 Harness Profile：{}",
            input.profile_id
        )));
    }
    let mut seen = std::collections::HashSet::new();
    let valid_note_ids = input
        .note_ids
        .iter()
        .filter(|id| seen.insert((*id).clone()))
        .filter(|id| {
            state
                .state
                .get_note(id)
                .ok()
                .flatten()
                .is_some_and(|note| note.slug == slug)
        })
        .cloned()
        .collect::<Vec<_>>();
    if instruction.is_empty() && !input.note_ids.is_empty() && valid_note_ids.is_empty() {
        return Err(ApiError::bad(
            "所选笔记或问答不可用，请重新选择或取消选择",
        ));
    }
    let payload = json!({
        "slug": slug,
        "instruction": instruction,
        "noteIds": valid_note_ids,
        "includeReplies": input.include_replies,
        "useDeepWiki": input.use_deep_wiki,
        "markNotesResolved": input.mark_notes_resolved,
        "clearNotes": input.clear_notes,
    });
    let (job, deduplicated) = state.queue.enqueue_job(
        "rewrite_article",
        &payload,
        &input.profile_id,
        Some(&rewrite_key(&slug)),
        None,
        None,
        None,
    )?;
    Ok(json_response(
        if deduplicated {
            StatusCode::OK
        } else {
            StatusCode::ACCEPTED
        },
        json!({ "job": job, "deduplicated": deduplicated }),
    ))
}

pub(crate) fn validate_body_text(value: &str) -> Result<String, ApiError> {
    validate_text(value, 10_000, "body")
}
