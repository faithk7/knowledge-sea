use super::{json_response, ApiError};
use crate::app_state::AppState;
use crate::content::load::Content;
use crate::services::articles as articles_svc;
use crate::store::search::SearchQuery;
use axum::{
    extract::State,
    http::{StatusCode, Uri},
    response::Response,
};
use serde_json::json;
use std::sync::Arc;

pub fn load_content(state: &AppState) -> Result<Arc<Content>, ApiError> {
    state.load_content().map_err(ApiError::from)
}

pub async fn profiles(State(state): State<AppState>) -> Result<Response, ApiError> {
    let profiles = state.profiles()?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "profiles": profiles.profiles.values().collect::<Vec<_>>() }),
    ))
}

pub async fn taxonomy(State(state): State<AppState>) -> Result<Response, ApiError> {
    let taxonomy = articles_svc::taxonomy(&state)?;
    Ok(json_response(StatusCode::OK, &taxonomy))
}

pub async fn search(State(state): State<AppState>, uri: Uri) -> Result<Response, ApiError> {
    let mut query = SearchQuery::default();
    for (key, value) in url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes()) {
        match key.as_ref() {
            "q" => query.q = Some(value.chars().take(80).collect()),
            "topic" => query.topics.push(value.into_owned()),
            "tag" => query.tags.push(value.into_owned()),
            "starred" => query.starred = value == "1",
            "notes" => query.include_notes = value == "1",
            "page" => query.page = value.parse::<usize>().ok().filter(|page| *page > 0),
            "pageSize" => {
                query.page_size = value
                    .parse::<usize>()
                    .ok()
                    .filter(|size| *size > 0)
                    .map(|size| size.min(200))
            }
            _ => {}
        }
    }
    let results = articles_svc::search(&state, &query)?;
    Ok(json_response(
        StatusCode::OK,
        json!({
            "items": results.items,
            "total": results.total,
            "page": results.page,
            "pageCount": results.page_count,
        }),
    ))
}
