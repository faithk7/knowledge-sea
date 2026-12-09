use serde_json::Value;
use std::collections::HashSet;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

use super::mcp::repo_name_from_url;

fn github_token() -> Option<String> {
    let token = std::env::var("GITHUB_TOKEN")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("GH_TOKEN")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        });
    token
}

async fn fetch_repo_topics(
    client: reqwest::Client,
    repo_name: String,
    token: Option<String>,
) -> Vec<String> {
    let mut request = client
        .get(format!("https://api.github.com/repos/{repo_name}"))
        .header("accept", "application/vnd.github+json")
        .header("user-agent", "knowledge-sea");
    if let Some(token) = token {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    let Ok(response) = request.send().await else {
        return Vec::new();
    };
    if !response.status().is_success() {
        return Vec::new();
    }
    let Ok(value) = response.json::<Value>().await else {
        return Vec::new();
    };
    value
        .get("topics")
        .and_then(Value::as_array)
        .map(|topics| {
            topics
                .iter()
                .filter_map(|topic| topic.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

pub async fn fetch_github_repo_topics(
    repos: &[String],
    cancellation: &CancellationToken,
) -> Vec<String> {
    if repos.is_empty()
        || std::env::var("KNOWLEDGE_SEA_SKIP_GITHUB_TOPICS")
            .ok()
            .as_deref()
            == Some("1")
    {
        return Vec::new();
    }
    let mut seen_names = HashSet::new();
    let repo_names = repos
        .iter()
        .filter_map(|repo| repo_name_from_url(repo))
        .filter(|name| seen_names.insert(name.clone()))
        .collect::<Vec<_>>();
    if repo_names.is_empty() {
        return Vec::new();
    }
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
    else {
        return Vec::new();
    };
    let token = github_token();
    let repo_count = repo_names.len();
    let mut tasks = tokio::task::JoinSet::new();
    for (index, repo_name) in repo_names.into_iter().enumerate() {
        let client = client.clone();
        let token = token.clone();
        tasks.spawn(async move { (index, fetch_repo_topics(client, repo_name, token).await) });
    }
    let mut results = vec![Vec::new(); repo_count];
    loop {
        let joined = tokio::select! {
            joined = tasks.join_next() => joined,
            _ = cancellation.cancelled() => {
                tasks.abort_all();
                return Vec::new();
            }
        };
        let Some(joined) = joined else {
            break;
        };
        let Ok((index, topics)) = joined else {
            continue;
        };
        results[index] = topics;
    }
    let mut seen = HashSet::new();
    results
        .into_iter()
        .flatten()
        .filter(|topic| seen.insert(topic.clone()))
        .collect()
}
