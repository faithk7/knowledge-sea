use super::{json_response, parse_json, ApiError};
use crate::app_state::AppState;
use crate::services::articles::{self as articles_svc, GetArticleResult, RewriteInput};
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::Response,
};
use serde::Deserialize;
use serde_json::json;

pub async fn list_articles(State(state): State<AppState>) -> Result<Response, ApiError> {
    let (articles, redirects) = articles_svc::list_articles(&state)?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "articles": articles, "redirects": redirects }),
    ))
}

pub async fn list_collections(State(state): State<AppState>) -> Result<Response, ApiError> {
    Ok(json_response(
        StatusCode::OK,
        json!({ "collections": state.state.collections()? }),
    ))
}

#[derive(Deserialize)]
struct CreateCollection {
    name: String,
    slug: Option<String>,
}

#[derive(Deserialize)]
struct CollectionArticle {
    name: String,
    slug: String,
    included: bool,
}

fn collection_name(state: &AppState, name: &str, slug: Option<&str>) -> Result<String, ApiError> {
    let name = super::validate_text(name, 80, "合集名称")?;
    if name.chars().any(char::is_control) {
        return Err(ApiError::bad("合集名称不能包含控制字符"));
    }
    if let Some(slug) = slug {
        if !state
            .load_content()?
            .articles
            .iter()
            .any(|a| a.slug == slug)
        {
            return Err(ApiError::not_found("文章不存在"));
        }
    }
    Ok(name)
}

pub async fn create_collection(
    State(state): State<AppState>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: CreateCollection = parse_json(&body)?;
    let name = collection_name(&state, &input.name, input.slug.as_deref())?;
    state
        .state
        .create_collection(&name, input.slug.as_deref())?;
    Ok(json_response(StatusCode::CREATED, json!({ "name": name })))
}

pub async fn set_collection_article(
    State(state): State<AppState>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: CollectionArticle = parse_json(&body)?;
    let name = collection_name(
        &state,
        &input.name,
        input.included.then_some(input.slug.as_str()),
    )?;
    state
        .state
        .set_collection_article(&name, &input.slug, input.included)?;
    Ok(json_response(StatusCode::OK, json!({ "name": name })))
}

pub async fn get_article(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Response, ApiError> {
    match articles_svc::get_article(&state, &slug)? {
        GetArticleResult::Redirect { from, to } => Ok(json_response(
            StatusCode::OK,
            json!({ "redirect": { "from": from, "to": to } }),
        )),
        GetArticleResult::Found {
            article,
            related,
            starred,
        } => Ok(json_response(
            StatusCode::OK,
            json!({ "article": article, "related": related, "starred": starred }),
        )),
    }
}

pub async fn delete_article(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Response, ApiError> {
    let result = articles_svc::delete_article(&state, &slug)?;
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
    articles_svc::star_article(&state, &slug, input.starred)?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "slug": slug, "starred": input.starred }),
    ))
}

pub async fn get_rewrite(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Response, ApiError> {
    let job = articles_svc::get_rewrite(&state, &slug)?;
    Ok(json_response(StatusCode::OK, json!({ "job": job })))
}

pub async fn enqueue_rewrite(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: RewriteInput = parse_json(&body)?;
    let (job, deduplicated) = articles_svc::enqueue_rewrite(&state, &slug, input)?;
    Ok(json_response(
        if deduplicated {
            StatusCode::OK
        } else {
            StatusCode::ACCEPTED
        },
        json!({ "job": job, "deduplicated": deduplicated }),
    ))
}
