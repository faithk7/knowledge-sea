use super::{json_response, parse_json, ApiError};
use crate::app_state::AppState;
use crate::services::topics::{self as topics_svc, CreateTopicOutcome, TopicInput};
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::Response,
};
use serde_json::{json, Value};

pub async fn list_topics(State(state): State<AppState>) -> Result<Response, ApiError> {
    let (topics, jobs) = topics_svc::list_topics(&state, None)?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "topics": topics, "jobs": jobs }),
    ))
}

pub async fn create_topic(
    State(state): State<AppState>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: TopicInput = parse_json(&body)?;
    match topics_svc::create_topic(&state, input)? {
        CreateTopicOutcome::Created {
            status,
            topic,
            job,
            deduplicated,
        } => {
            let status_code = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
            let payload = if deduplicated {
                json!({ "topic": topic, "job": job, "deduplicated": true })
            } else {
                json!({ "topic": topic, "job": job })
            };
            Ok(json_response(status_code, payload))
        }
        CreateTopicOutcome::Existing {
            kind,
            duplicate_repo,
            existing_article,
            existing_job,
            existing_topic,
            topic,
            job,
        } => Ok(json_response(
            StatusCode::OK,
            json!({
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
        )),
    }
}

pub async fn enqueue_topic(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let (topic, job, deduplicated) = topics_svc::enqueue_topic(&state, &id)?;
    Ok(json_response(
        if deduplicated {
            StatusCode::OK
        } else {
            StatusCode::ACCEPTED
        },
        json!({ "topic": topic, "job": job, "deduplicated": deduplicated }),
    ))
}
