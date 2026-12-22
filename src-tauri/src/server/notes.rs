use super::{json_response, parse_json, ApiError};
use crate::app_state::AppState;
use crate::domain::NoteStatus;
use crate::services::notes::{self as notes_svc, NoteInput};
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::json;

pub async fn list_notes(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Response, ApiError> {
    let (notes, replies, repos) = notes_svc::list_notes(&state, &slug)?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "notes": notes, "replies": replies, "repos": repos }),
    ))
}

pub async fn create_note(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: NoteInput = parse_json(&body)?;
    let note = notes_svc::create_note(&state, &slug, input)?;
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
    let note = notes_svc::update_note(&state, &id, input.body.as_deref(), input.status)?;
    Ok(json_response(StatusCode::OK, json!({ "note": note })))
}

pub async fn delete_note(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    notes_svc::delete_note(&state, &id)?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OptionalProfileInput {
    profile_id: Option<String>,
}

fn parse_optional_profile(body: &Bytes) -> Result<Option<String>, ApiError> {
    if body.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(None);
    }
    let input: OptionalProfileInput = parse_json(body)?;
    Ok(input.profile_id)
}

pub async fn ask_note(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let profile_id = parse_optional_profile(&body)?;
    let (job, deduplicated) = notes_svc::ask_note(&state, &id, profile_id.as_deref())?;
    Ok(json_response(
        if deduplicated {
            StatusCode::OK
        } else {
            StatusCode::ACCEPTED
        },
        json!({ "job": job, "deduplicated": deduplicated }),
    ))
}

pub async fn commentary_note(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let profile_id = parse_optional_profile(&body)?;
    let (job, deduplicated) = notes_svc::commentary_note(&state, &id, profile_id.as_deref())?;
    Ok(json_response(
        if deduplicated {
            StatusCode::OK
        } else {
            StatusCode::ACCEPTED
        },
        json!({ "job": job, "deduplicated": deduplicated }),
    ))
}

pub async fn reanchor_note(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let note = notes_svc::reanchor_note(&state, &id)?;
    Ok(json_response(StatusCode::OK, json!({ "note": note })))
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
    let reply = notes_svc::create_reply(&state, &id, &input.body)?;
    Ok(json_response(
        StatusCode::CREATED,
        json!({ "reply": reply }),
    ))
}

pub async fn promote_note(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let profile_id = parse_optional_profile(&body)?;
    let (topic, job, deduplicated) = notes_svc::promote_note(&state, &id, profile_id.as_deref())?;
    Ok(json_response(
        if deduplicated {
            StatusCode::OK
        } else {
            StatusCode::ACCEPTED
        },
        json!({ "topic": topic, "job": job, "deduplicated": deduplicated }),
    ))
}
