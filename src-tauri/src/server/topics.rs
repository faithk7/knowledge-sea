use super::{json_response, parse_json, ApiError};
use crate::app_state::AppState;
use crate::domain::{Article, Job, JobStatus, Topic, TopicStatus};
use crate::harness::mcp::repo_name_from_url;
use crate::store::db::lock_db;
use crate::store::queue::{
    enqueue_job_conn, find_active_by_idempotency_conn, list_active_jobs_conn,
};
use crate::store::state::{
    create_topic_conn, get_topic_conn, list_topics_conn, update_topic_conn,
};
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::Response,
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

const DEFAULT_ANALYSIS_PROMPT: &str = include_str!("../../../config/prompts/default-analysis.md");

fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn default_enqueue() -> bool {
    true
}
fn default_profile() -> String {
    "deep-research-default".into()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TopicInput {
    #[serde(default)]
    title: String,
    #[serde(default)]
    prompt: String,
    #[serde(default)]
    repos: Vec<String>,
    #[serde(default = "default_profile")]
    profile_id: String,
    #[serde(default)]
    suggested_topics: Vec<String>,
    #[serde(default)]
    suggested_tags: Vec<String>,
    #[serde(default = "default_enqueue")]
    enqueue: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TopicKey<'a> {
    title: &'a str,
    prompt: &'a str,
    repos: &'a [String],
    profile_id: &'a str,
    suggested_topics: &'a [String],
    suggested_tags: &'a [String],
    enqueue: bool,
}

pub async fn list_topics(State(state): State<AppState>) -> Result<Response, ApiError> {
    let topics = state.state.list_topics()?;
    let jobs = state.queue.list_jobs(Some(200))?;
    Ok(json_response(
        StatusCode::OK,
        json!({ "topics": topics, "jobs": jobs }),
    ))
}

fn validate_profile(state: &AppState, profile_id: &str) -> Result<(), ApiError> {
    let profiles = state.profiles()?;
    if profiles.profiles.contains_key(profile_id) {
        Ok(())
    } else {
        Err(ApiError::bad(format!("未知 Harness Profile：{profile_id}")))
    }
}

struct ArticleRepoConflict {
    repo_name: String,
    slug: String,
    title: String,
}

struct JobRepoConflict {
    repo_name: String,
    id: String,
    status: JobStatus,
}

struct TopicRepoConflict {
    repo_name: String,
    id: String,
    title: String,
}

fn canonical_repo_url(name: &str) -> String {
    format!("https://github.com/{name}")
}

fn normalize_repo_names(repos: &[String]) -> Vec<String> {
    let mut names = Vec::new();
    for repo in repos {
        if let Some(name) = repo_name_from_url(repo) {
            if !names.contains(&name) {
                names.push(name);
            }
        }
    }
    names
}

fn overlap(wanted: &[String], candidates: &[String]) -> Option<String> {
    wanted
        .iter()
        .find(|name| candidates.contains(*name))
        .cloned()
}

fn find_published_article_repo_conflict(
    articles: &[Article],
    repos: &[String],
) -> Option<ArticleRepoConflict> {
    let wanted = normalize_repo_names(repos);
    if wanted.is_empty() {
        return None;
    }
    for article in articles {
        let candidates = article
            .source
            .as_ref()
            .map(|source| normalize_repo_names(&source.repos))
            .unwrap_or_default();
        if let Some(repo_name) = overlap(&wanted, &candidates) {
            return Some(ArticleRepoConflict {
                repo_name,
                slug: article.slug.clone(),
                title: article.title.clone(),
            });
        }
    }
    None
}

fn job_payload_repos(payload_json: &str) -> Vec<String> {
    serde_json::from_str::<serde_json::Value>(payload_json)
        .ok()
        .and_then(|payload| {
            payload
                .get("repos")
                .and_then(serde_json::Value::as_array)
                .map(|repos| {
                    repos
                        .iter()
                        .filter_map(serde_json::Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
        })
        .unwrap_or_default()
}

fn job_payload_topic_id(payload_json: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(payload_json)
        .ok()
        .and_then(|payload| {
            payload
                .get("topicId")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
}

fn find_active_generate_job_repo_conflict(
    jobs: &[Job],
    repos: &[String],
    exclude_topic_id: Option<&str>,
) -> Option<JobRepoConflict> {
    let wanted = normalize_repo_names(repos);
    if wanted.is_empty() {
        return None;
    }
    for job in jobs {
        if job.job_type != "generate_article"
            || !matches!(job.status, JobStatus::Queued | JobStatus::Running)
        {
            continue;
        }
        if exclude_topic_id
            .is_some_and(|topic_id| job_payload_topic_id(&job.payload_json).as_deref() == Some(topic_id))
        {
            continue;
        }
        let candidates = normalize_repo_names(&job_payload_repos(&job.payload_json));
        if let Some(repo_name) = overlap(&wanted, &candidates) {
            return Some(JobRepoConflict {
                repo_name,
                id: job.id.clone(),
                status: job.status,
            });
        }
    }
    None
}

fn find_backlog_topic_repo_conflict(topics: &[Topic], repos: &[String]) -> Option<TopicRepoConflict> {
    let wanted = normalize_repo_names(repos);
    if wanted.is_empty() {
        return None;
    }
    for topic in topics {
        if topic.status != TopicStatus::Backlog {
            continue;
        }
        let candidates = normalize_repo_names(&topic.repos);
        if let Some(repo_name) = overlap(&wanted, &candidates) {
            return Some(TopicRepoConflict {
                repo_name,
                id: topic.id.clone(),
                title: topic.title.clone(),
            });
        }
    }
    None
}

fn article_conflict_response(conflict: ArticleRepoConflict) -> Response {
    json_response(
        StatusCode::CONFLICT,
        json!({
            "error": format!("仓库 {} 已生成文章《{}》，请直接阅读或使用改写功能", conflict.repo_name, conflict.title),
            "duplicateRepo": canonical_repo_url(&conflict.repo_name),
            "existingArticle": { "slug": conflict.slug, "title": conflict.title },
        }),
    )
}

fn job_status_name(status: JobStatus) -> &'static str {
    match status {
        JobStatus::Queued => "queued",
        JobStatus::Running => "running",
        JobStatus::Done => "done",
        JobStatus::Failed => "failed",
        JobStatus::Cancelled => "cancelled",
    }
}

fn job_conflict_response(conflict: JobRepoConflict) -> Response {
    json_response(
        StatusCode::CONFLICT,
        json!({
            "error": format!("仓库 {} 已在生成队列中（任务状态：{}），请查看队列任务", conflict.repo_name, job_status_name(conflict.status)),
            "duplicateRepo": canonical_repo_url(&conflict.repo_name),
            "existingJob": { "id": conflict.id, "status": conflict.status },
        }),
    )
}

fn topic_conflict_response(conflict: TopicRepoConflict) -> Response {
    json_response(
        StatusCode::CONFLICT,
        json!({
            "error": format!("仓库 {} 已在待研究主题《{}》中，请勿重复保存", conflict.repo_name, conflict.title),
            "duplicateRepo": canonical_repo_url(&conflict.repo_name),
            "existingTopic": { "id": conflict.id, "title": conflict.title },
        }),
    )
}

fn in_transaction<T>(
    conn: &Connection,
    operation: impl FnOnce(&Connection) -> Result<T, ApiError>,
) -> Result<T, ApiError> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    match operation(conn) {
        Ok(value) => {
            conn.execute_batch("COMMIT")?;
            Ok(value)
        }
        Err(error) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

fn published_article_conflict_response(
    state: &AppState,
    repos: &[String],
) -> Result<Option<Response>, ApiError> {
    if repos.is_empty() {
        return Ok(None);
    }
    let content = crate::content::load::load_content(&state.workspace_root);
    Ok(find_published_article_repo_conflict(&content.articles, repos).map(article_conflict_response))
}

pub async fn create_topic(
    State(state): State<AppState>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: TopicInput = parse_json(&body)?;
    if input.title.trim().chars().count() > 160 {
        return Err(ApiError::bad("title 长度不能超过 160"));
    }
    if input.prompt.trim().chars().count() > 20_000 {
        return Err(ApiError::bad("prompt 长度不能超过 20000"));
    }
    if input.repos.len() > 5 {
        return Err(ApiError::bad("repos 最多 5 项"));
    }
    if input.suggested_topics.len() > 3 {
        return Err(ApiError::bad("suggestedTopics 最多 3 项"));
    }
    if input.suggested_tags.len() > 5 {
        return Err(ApiError::bad("suggestedTags 最多 5 项"));
    }

    let mut names = Vec::<String>::new();
    for url in &input.repos {
        let Some(name) = repo_name_from_url(url) else {
            return Err(ApiError::bad("请使用包含 owner/repo 的 GitHub 仓库 URL"));
        };
        if !names.contains(&name) {
            names.push(name);
        }
    }
    let primary_repo = names.first().cloned().unwrap_or_default();
    let title = input.title.trim();
    let prompt = input.prompt.trim();
    if primary_repo.is_empty() && (title.is_empty() || prompt.is_empty()) {
        return Err(ApiError::bad(
            "请输入 GitHub 仓库 URL，或填写研究主题和研究要求",
        ));
    }
    let title = if title.is_empty() {
        primary_repo.chars().take(120).collect::<String>()
    } else {
        title.to_string()
    };
    let prompt = if prompt.is_empty() {
        DEFAULT_ANALYSIS_PROMPT.trim().to_string()
    } else {
        prompt.to_string()
    };
    let repos = names
        .iter()
        .map(|name| format!("https://github.com/{name}"))
        .collect::<Vec<_>>();
    validate_profile(&state, &input.profile_id)?;

    let taxonomy =
        crate::content::publish::taxonomy_summary(&state.workspace_root).map_err(ApiError::from)?;
    for topic in &input.suggested_topics {
        if !taxonomy.topics.iter().any(|term| &term.id == topic) {
            return Err(ApiError::bad(format!("建议主题「{topic}」不存在")));
        }
    }
    for tag in &input.suggested_tags {
        if !taxonomy.tags.iter().any(|term| &term.id == tag) {
            return Err(ApiError::bad(format!("建议标签「{tag}」不存在")));
        }
    }

    if let Some(response) = published_article_conflict_response(&state, &repos)? {
        return Ok(response);
    }

    if !input.enqueue {
        let conn = lock_db(&state.state.db)?;
        return in_transaction(&conn, |conn| -> Result<Response, ApiError> {
            let jobs = list_active_jobs_conn(conn)?;
            if let Some(conflict) = find_active_generate_job_repo_conflict(&jobs, &repos, None) {
                return Ok(job_conflict_response(conflict));
            }
            let topics = list_topics_conn(conn)?;
            if let Some(conflict) = find_backlog_topic_repo_conflict(&topics, &repos) {
                return Ok(topic_conflict_response(conflict));
            }
            let topic = create_topic_conn(
                conn,
                &title,
                &prompt,
                &repos,
                &input.profile_id,
                Some(TopicStatus::Backlog),
                &input.suggested_topics,
                &input.suggested_tags,
            )?;
            Ok(json_response(
                StatusCode::CREATED,
                json!({ "topic": topic, "job": serde_json::Value::Null }),
            ))
        });
    }

    let key_input = TopicKey {
        title: &title,
        prompt: &prompt,
        repos: &repos,
        profile_id: &input.profile_id,
        suggested_topics: &input.suggested_topics,
        suggested_tags: &input.suggested_tags,
        enqueue: input.enqueue,
    };
    let canonical = serde_json::to_string(&key_input)?;
    let key = sha256_hex(&format!("generate:{canonical}"));
    let conn = lock_db(&state.state.db)?;
    in_transaction(&conn, |conn| -> Result<Response, ApiError> {
        if let Some(active) = find_active_by_idempotency_conn(conn, &key)? {
            let payload: serde_json::Value = serde_json::from_str(&active.payload_json)?;
            let topic = payload
                .get("topicId")
                .and_then(serde_json::Value::as_str)
                .and_then(|topic_id| get_topic_conn(conn, topic_id).ok().flatten());
            return Ok(json_response(
                StatusCode::OK,
                json!({ "topic": topic, "job": active, "deduplicated": true }),
            ));
        }
        let jobs = list_active_jobs_conn(conn)?;
        if let Some(conflict) = find_active_generate_job_repo_conflict(&jobs, &repos, None) {
            return Ok(job_conflict_response(conflict));
        }

        let topic = create_topic_conn(
            conn,
            &title,
            &prompt,
            &repos,
            &input.profile_id,
            Some(TopicStatus::Queued),
            &input.suggested_topics,
            &input.suggested_tags,
        )?;
        let payload = json!({
            "topicId": topic.id,
            "title": title,
            "prompt": prompt,
            "repos": repos,
            "suggestedTopics": input.suggested_topics,
            "suggestedTags": input.suggested_tags,
        });
        let (job, _) = enqueue_job_conn(
            conn,
            "generate_article",
            &payload,
            &input.profile_id,
            Some(&key),
            None,
            None,
            None,
        )?;
        let topic = update_topic_conn(conn, &topic.id, None, None, Some(Some(&job.id)))?
            .ok_or_else(|| ApiError::not_found("主题不存在"))?;
        Ok(json_response(
            StatusCode::ACCEPTED,
            json!({ "topic": topic, "job": job }),
        ))
    })
}

pub async fn enqueue_topic(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let Some(topic) = state.state.get_topic(&id)? else {
        return Err(ApiError::not_found("主题不存在"));
    };
    if !matches!(topic.status, TopicStatus::Backlog | TopicStatus::Failed) {
        let status = serde_json::to_string(&topic.status)
            .unwrap_or_else(|_| "\"unknown\"".into())
            .trim_matches('"')
            .to_string();
        return Err(ApiError::conflict(format!(
            "当前状态 {status} 不能直接入队"
        )));
    }
    if let Some(response) = published_article_conflict_response(&state, &topic.repos)? {
        return Ok(response);
    }
    let key = sha256_hex(&format!("topic:{id}"));
    let payload = json!({
        "topicId": topic.id,
        "title": topic.title,
        "prompt": topic.prompt,
        "repos": topic.repos,
        "suggestedTopics": topic.suggested_topics,
        "suggestedTags": topic.suggested_tags,
    });
    let conn = lock_db(&state.state.db)?;
    in_transaction(&conn, |conn| -> Result<Response, ApiError> {
        if find_active_by_idempotency_conn(conn, &key)?.is_none() {
            let jobs = list_active_jobs_conn(conn)?;
            if let Some(conflict) =
                find_active_generate_job_repo_conflict(&jobs, &topic.repos, Some(&topic.id))
            {
                return Ok(job_conflict_response(conflict));
            }
        }
        let (job, deduplicated) = enqueue_job_conn(
            conn,
            "generate_article",
            &payload,
            &topic.profile_id,
            Some(&key),
            None,
            None,
            None,
        )?;
        let topic = update_topic_conn(
            conn,
            &id,
            Some(TopicStatus::Queued),
            None,
            Some(Some(&job.id)),
        )?
        .ok_or_else(|| ApiError::not_found("主题不存在"))?;
        Ok(json_response(
            if deduplicated {
                StatusCode::OK
            } else {
                StatusCode::ACCEPTED
            },
            json!({ "topic": topic, "job": job, "deduplicated": deduplicated }),
        ))
    })
}
