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

const DEFAULT_ANALYSIS_PROMPT: &str = r#"请深入分析所关联的 GitHub 仓库，写一篇面向开发者的「高密度可视化 + 可复现核心代码」源码导读，把篇幅主要用在整体架构与关键技术实现，让读者能看懂各组件为何这样划分，并能依据图与源码自行实现一个简化版本。用「图 + 表」讲清核心结构、交互与状态，避免大段纯文字堆砌；所有 Mermaid 图严守单张图节点 ≤ 8 个（超了就拆图）、优先 flowchart TD（纵向）、节点文案 ≤ 12 个汉字且不塞 <br/>/?/#/括号、分支标签 ≤ 6 个字、同一判断节点不挂 5 个以上分支、宁可拆图不拉长横向链。
1. 从典型场景提炼项目要解决的问题和设计约束。在「## 系统全景」先画系统架构总图，标清入口、依赖方向、进程或服务边界与外部依赖。用组件表补全各层，逐项列出职责、输入输出、状态归属与存储位置、源码目录或入口符号。结合图表解释项目划分职责的核心原则。
2. 在「## 核心组件逐一拆解」按全景表中的名称逐一讲解每个核心组件。先提出缺少它会遇到的具体问题，随即给出组件图解和对应的真实源码片段。对照图与代码解释接口、内部实现和设计取舍，把如何自己实现简化版融入讲解，不单列复刻章节。
3. 在「## 核心运行链路」从真实入口追踪几条独立的核心链路，沿用全景图的组件名，展示它们如何协作。证据充足时配 3–5 张 Mermaid 时序图（`sequenceDiagram`）或流程图（`flowchart TD`），分别呈现初始化、典型请求、流式事件/异步投递、工具回调与失败恢复等场景；遇到状态流转、占槽/超时与释放边界时配 `stateDiagram-v2` 并紧跟状态矩阵表，表/实体关系配 `erDiagram`，模块接口层级配 `classDiagram`；flowchart 使用语义形状与 :::entry/core/store/external/async/ok/warn/danger 角色。每张图旁附 1–2 段 8–30 行的真实核心源码片段（标明文件路径与符号，聚焦类型/协议/关键控制流），正文只用简短段落点出不变量与设计取舍。
4. 在「## 关键机制与设计取舍」深入解释最能体现项目取舍的两到四项机制，每项用「### 机制：名称」标题，并在小节开头放一张对应的 Mermaid 图或 text 文本图，紧接呈现核心数据结构、接口契约与关键实现片段（可直接供工程借鉴），再用短段说明设计选择、竞态边界及其影响。
5. 用接入图和最小可运行代码/配置片段串起上手所需的文件、配置和组件，用部署图标清运行边界。选型与排障分开画决策图，分别标出选择条件、可观察症状与下一步检查。在「## 实践建议与设计启示」结合已知限制，说明哪些设计原则值得迁移、在什么条件下可以简化。用 DeepWiki 寻找线索，再以关键源码、配置和仓库文档核对结论，严禁虚构不存在的 API，未核对之处明确写「材料未说明」。
6. 用 web_search 检索能深化本文核心机制的相关 GitHub 仓库、深度文章和官方资料，用 read_url 核验后再引用。文末「## 参考来源」只列「### 相关高星 GitHub 仓库」和「### 相关深度文章与官方资料」两组，每条说明它能帮助读者理解什么。不要为文末参考来源查找或罗列目标仓库内部文件，所需源码路径与符号随正文证据标注。"#;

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
        DEFAULT_ANALYSIS_PROMPT.to_string()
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
