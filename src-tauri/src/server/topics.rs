use super::{json_response, parse_json, ApiError};
use crate::app_state::AppState;
use crate::domain::TopicStatus;
use crate::harness::mcp::repo_name_from_url;
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::Response,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

const DEFAULT_ANALYSIS_PROMPT: &str = r#"请深入分析所关联的 GitHub 仓库，写一篇面向开发者的「高密度可视化 + 可复现核心代码」源码导读，把篇幅主要用在整体架构与关键技术实现，让读者既能一眼看懂系统原理，也能参考文中的图与代码实现类似机制。用「图 + 表」讲清核心结构、交互与状态，避免大段纯文字堆砌；所有 Mermaid 图严守单张图节点 ≤ 8 个（超了就拆图）、优先 flowchart TD（纵向）、节点文案 ≤ 12 个汉字且不塞 <br/>/?/#/括号、分支标签 ≤ 6 个字、同一判断节点不挂 5 个以上分支、宁可拆图不拉长横向链。
1. 用一小段说明项目解决的问题和典型场景，随后给出系统架构总图（超过 8 个节点则按层级拆图，并可配简洁 ASCII 目录树或结构线框）。把关键目录和包映射到实际运行的组件，标注入口、模块职责、依赖方向、进程或服务边界、状态与存储位置，以及外部依赖。
2. 从真实入口追踪几条独立的核心链路。证据充足时配 3–5 张 Mermaid 时序图（`sequenceDiagram`）或流程图（`flowchart TD`），分别呈现初始化、典型请求、流式事件/异步投递、工具回调与失败恢复等场景；遇到状态流转、占槽/超时与释放边界时配 `stateDiagram-v2` 并紧跟状态矩阵表，表/实体关系配 `erDiagram`，模块接口层级配 `classDiagram`；flowchart 使用语义形状与 :::entry/core/store/external/async/ok/warn/danger 角色。每张图旁附 1–2 段 8–30 行的真实核心源码片段（标明文件路径与符号，聚焦类型/协议/关键控制流），正文只用简短段落点出不变量与设计取舍。
3. 深入解释最能体现项目取舍的两到四项机制，每项用「### 机制：名称」标题，并在小节开头放一张对应的 Mermaid 图或 text 文本图，紧接呈现核心数据结构、接口契约与关键实现片段（可直接供工程借鉴），再用短段说明设计选择、竞态边界及其影响。
4. 用接入图和最小可运行代码/配置片段串起上手所需的文件、配置和组件，用部署图标清运行边界。选型与排障分开画决策图，分别标出选择条件、可观察症状与下一步检查。末尾简述已知限制与架构级可复用要点。用 DeepWiki 寻找线索，再以关键源码、配置和仓库文档核对结论，严禁虚构不存在的 API，未核对之处明确写「材料未说明」。
5. 检索并核验外部参考来源：除目标仓库外，使用 web_search 主动检索同类高星 GitHub 仓库（生态上下游、竞品对照、参考实现）与 2–5 篇深度技术文章/官方规范，并用 read_url 核验真实 URL 与内容后再引用。文末「## 参考来源」不能只罗列目标仓库内部文件路径，必须分组为「### 目标仓库与核心源码」「### 相关高星 GitHub 仓库」「### 相关深度文章与官方资料」，每条给真实可点击链接和一句话价值说明；重要外部 URL 同步填入 frontmatter source.references。未检索或核验的细节写「材料未说明」，严禁编造 URL、star 数或结论。"#;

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

    if !input.enqueue {
        let topic = state.state.create_topic(
            &title,
            &prompt,
            &repos,
            &input.profile_id,
            Some(TopicStatus::Backlog),
            &input.suggested_topics,
            &input.suggested_tags,
        )?;
        return Ok(json_response(
            StatusCode::CREATED,
            json!({ "topic": topic, "job": serde_json::Value::Null }),
        ));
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

    let topic = state.state.create_topic(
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
    let (job, _) = state.queue.enqueue_job(
        "generate_article",
        &payload,
        &input.profile_id,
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
        StatusCode::ACCEPTED,
        json!({ "topic": topic, "job": job }),
    ))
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
    let key = sha256_hex(&format!("topic:{id}"));
    let payload = json!({
        "topicId": topic.id,
        "title": topic.title,
        "prompt": topic.prompt,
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
        .update_topic(&id, Some(TopicStatus::Queued), None, Some(Some(&job.id)))?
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
