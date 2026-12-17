pub mod api;
pub mod articles;
pub mod export;
pub mod jobs;
pub mod media;
pub mod notes;
pub mod spa;
pub mod topics;

use crate::app_state::AppState;
use crate::domain::DomainError;
use axum::{
    body::Bytes,
    extract::Request,
    http::{Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Json, Response},
    routing::{get, patch, post, MethodRouter},
    Router,
};
use serde::Serialize;
use std::net::{Ipv4Addr, SocketAddr};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
}

impl ApiError {
    pub fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
    pub fn bad(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, message)
    }
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, message)
    }
    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, message)
    }
    pub fn internal(error: impl std::fmt::Display) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
    }
}

impl From<serde_json::Error> for ApiError {
    fn from(value: serde_json::Error) -> Self {
        Self::internal(value)
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(value: rusqlite::Error) -> Self {
        Self::internal(value)
    }
}

impl From<DomainError> for ApiError {
    fn from(value: DomainError) -> Self {
        Self::new(
            StatusCode::from_u16(value.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            value.to_string(),
        )
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        json_error(self.status, self.message)
    }
}

pub fn json_error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": message.into() }))).into_response()
}

pub fn json_response(status: StatusCode, value: impl Serialize) -> Response {
    (status, Json(value)).into_response()
}

pub fn parse_json<T: serde::de::DeserializeOwned>(bytes: &Bytes) -> Result<T, ApiError> {
    let value: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| ApiError::bad("请求体必须是 JSON"))?;
    serde_json::from_value(value).map_err(|error| ApiError::bad(error.to_string()))
}

pub fn validate_text(value: &str, max_chars: usize, field: &str) -> Result<String, ApiError> {
    let trimmed = value.trim();
    let len = trimmed.chars().count();
    if len == 0 {
        return Err(ApiError::bad(format!("{field} 不能为空")));
    }
    if len > max_chars {
        return Err(ApiError::bad(format!("{field} 长度不能超过 {max_chars}")));
    }
    Ok(trimmed.to_string())
}

async fn mutation_guard(request: Request, next: Next) -> Response {
    let mutation = matches!(
        request.method(),
        &Method::POST | &Method::PUT | &Method::PATCH | &Method::DELETE
    );
    if mutation
        && request.uri().path().starts_with("/api/")
        && request
            .headers()
            .get("x-knowledge-sea-mutation")
            .and_then(|value| value.to_str().ok())
            != Some("1")
    {
        return json_error(StatusCode::FORBIDDEN, "缺少本地变更请求头");
    }
    next.run(request).await
}

fn pair(router: Router<AppState>, path: &str, method: MethodRouter<AppState>) -> Router<AppState> {
    router
        .route(path, method.clone())
        .route(&format!("{path}/"), method)
}

pub fn router(state: AppState) -> Router {
    let mut router = Router::new();
    router = pair(router, "/api/profiles", get(api::profiles));
    router = pair(router, "/api/taxonomy", get(api::taxonomy));
    router = pair(router, "/api/search", get(api::search));
    router = pair(router, "/api/articles", get(articles::list_articles));
    router = pair(
        router,
        "/api/articles/{slug}",
        get(articles::get_article).delete(articles::delete_article),
    );
    router = pair(
        router,
        "/api/articles/{slug}/star",
        post(articles::star_article),
    );
    router = pair(
        router,
        "/api/articles/{slug}/notes",
        get(notes::list_notes).post(notes::create_note),
    );
    router = pair(
        router,
        "/api/articles/{slug}/rewrite",
        get(articles::get_rewrite).post(articles::enqueue_rewrite),
    );
    router = pair(
        router,
        "/api/notes/{id}",
        patch(notes::patch_note).delete(notes::delete_note),
    );
    router = pair(router, "/api/notes/{id}/ask", post(notes::ask_note));
    router = pair(
        router,
        "/api/notes/{id}/commentary",
        post(notes::commentary_note),
    );
    router = pair(
        router,
        "/api/notes/{id}/reanchor",
        post(notes::reanchor_note),
    );
    router = pair(router, "/api/notes/{id}/replies", post(notes::create_reply));
    router = pair(router, "/api/notes/{id}/promote", post(notes::promote_note));
    router = pair(
        router,
        "/api/topics",
        get(topics::list_topics).post(topics::create_topic),
    );
    router = pair(
        router,
        "/api/topics/{id}/enqueue",
        post(topics::enqueue_topic),
    );
    router = pair(router, "/api/export-targets", get(export::export_targets));
    router = pair(
        router,
        "/api/articles/{slug}/export/wechat-mp/prepare",
        post(export::prepare_wechat),
    );
    router = pair(
        router,
        "/api/articles/{slug}/export/x-article/prepare",
        post(export::prepare_x_article),
    );
    router = pair(
        router,
        "/api/articles/{slug}/publish/baidu-ku/preflight",
        post(export::preflight_baidu_ku),
    );
    router = pair(
        router,
        "/api/articles/{slug}/publish/baidu-ku",
        post(export::enqueue_baidu_ku),
    );
    router = pair(
        router,
        "/api/articles/{slug}/publish-targets",
        get(export::list_publish_targets),
    );
    router = pair(
        router,
        "/api/articles/{slug}/publish-targets/{target}",
        axum::routing::put(export::put_publish_target),
    );
    router = pair(
        router,
        "/api/publish-settings",
        get(export::get_publish_settings).put(export::put_publish_settings),
    );
    router = pair(router, "/api/jobs", get(jobs::list_jobs));
    router = pair(
        router,
        "/api/jobs/{id}",
        get(jobs::get_job).post(jobs::job_action),
    );

    router
        .route("/media/{*path}", get(media::serve_media))
        .route("/mermaid-renderer.js", get(spa::mermaid_renderer))
        .route("/icon.svg", get(spa::icon_svg))
        .fallback(spa::spa_fallback)
        .layer(middleware::from_fn(mutation_guard))
        .with_state(state)
}

pub fn configured_port() -> u16 {
    std::env::var("KNOWLEDGE_SEA_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(0)
}

pub struct ServerHandle {
    pub addr: SocketAddr,
    shutdown: CancellationToken,
    task: JoinHandle<()>,
}

impl ServerHandle {
    pub async fn shutdown(self) {
        self.shutdown.cancel();
        let _ = self.task.await;
    }
}

pub async fn start_server(
    state: AppState,
    shutdown: CancellationToken,
) -> Result<ServerHandle, DomainError> {
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, state.port)).await?;
    let addr = listener.local_addr()?;
    let server_shutdown = shutdown.clone();
    let refresh = state.clone();
    let stop = shutdown.clone();
    tokio::spawn(async move {
        let mut results = String::new();
        loop {
            tokio::select! {
                _ = stop.cancelled() => break,
                _ = tokio::time::sleep(std::time::Duration::from_secs(2)) => {}
            }
            let app = refresh.clone();
            let previous = results.clone();
            match tokio::task::spawn_blocking(move || app.refresh_workspace(&previous)).await {
                Ok(Ok(current)) => results = current,
                Ok(Err(error)) => tracing::warn!(%error, "刷新本地文章与生成记录失败"),
                Err(error) => tracing::warn!(%error, "后台刷新任务中断"),
            }
        }
    });
    let task = tokio::spawn(async move {
        let result = axum::serve(listener, router(state))
            .with_graceful_shutdown(async move {
                server_shutdown.cancelled().await;
            })
            .await;
        if let Err(error) = result {
            tracing::error!(error = %error, "embedded HTTP server failed");
        }
    });
    Ok(ServerHandle {
        addr,
        shutdown,
        task,
    })
}
