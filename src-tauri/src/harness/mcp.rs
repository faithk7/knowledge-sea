use super::rate_limit::retry_after_ms;
use super::HarnessError;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use tokio_util::sync::CancellationToken;

static COOLDOWNS: LazyLock<Mutex<HashMap<String, i64>>> = LazyLock::new(Default::default);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn sse_data(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for event in text.replace("\r\n", "\n").split("\n\n") {
        let data = event
            .lines()
            .filter(|line| line.starts_with("data:"))
            .map(|line| line[5..].trim_start())
            .collect::<Vec<_>>()
            .join("\n");
        if !data.is_empty() {
            out.push(data);
        }
    }
    out
}

pub fn parse_rpc_payload(text: &str, content_type: &str, id: u64) -> Result<Value, HarnessError> {
    let candidates = if content_type.contains("text/event-stream") {
        sse_data(text)
    } else if text.trim().is_empty() {
        Vec::new()
    } else {
        vec![text.to_string()]
    };
    for candidate in candidates {
        if let Ok(parsed) = serde_json::from_str::<Value>(&candidate) {
            if parsed.get("id").and_then(Value::as_u64) == Some(id) {
                return Ok(parsed);
            }
        }
    }
    Err(HarnessError::retryable(format!(
        "MCP 响应中没有 id={id} 的 JSON-RPC 结果"
    )))
}

async fn rpc(
    client: &reqwest::Client,
    url: &str,
    message: Value,
    cancellation: &CancellationToken,
    session_id: Option<&str>,
) -> Result<(Option<Value>, Option<String>), HarnessError> {
    let expected_id = message.get("id").and_then(Value::as_u64);
    if cancellation.is_cancelled() {
        return Err(HarnessError::cancelled());
    }
    let busy = "MCP 服务限流（429），暂时跳过";
    if COOLDOWNS
        .lock()
        .unwrap()
        .get(url)
        .is_some_and(|until| *until > chrono::Utc::now().timestamp_millis())
    {
        return Err(HarnessError::retryable(busy));
    }
    let mut request = client
        .post(url)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .json(&message);
    if let Some(session) = session_id {
        request = request.header("mcp-session-id", session);
    }
    let response = tokio::select! {
        response = request.send() => response.map_err(|e| HarnessError::retryable(format!("MCP 请求失败：{e}")))?,
        _ = cancellation.cancelled() => return Err(HarnessError::cancelled()),
    };
    let status = response.status();
    if status.as_u16() == 429 {
        let delay = response
            .headers()
            .get("retry-after")
            .and_then(|h| h.to_str().ok())
            .and_then(retry_after_ms)
            .unwrap_or(30_000);
        let until = chrono::Utc::now().timestamp_millis() + delay;
        COOLDOWNS
            .lock()
            .unwrap()
            .entry(url.to_owned())
            .and_modify(|old| *old = (*old).max(until))
            .or_insert(until);
        return Err(HarnessError::retryable(busy));
    }
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let next_session = response
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .or_else(|| session_id.map(str::to_string));
    let text = tokio::select! {
        text = response.text() => text.map_err(|e| HarnessError::retryable(format!("MCP 响应读取失败：{e}")))?,
        _ = cancellation.cancelled() => return Err(HarnessError::cancelled()),
    };
    if !status.is_success() {
        return Err(HarnessError::retryable(format!(
            "MCP HTTP {}: {}",
            status.as_u16(),
            text.chars().take(300).collect::<String>()
        )));
    }
    let Some(id) = expected_id else {
        return Ok((None, next_session));
    };
    let parsed = parse_rpc_payload(&text, &content_type, id)?;
    if let Some(error) = parsed.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("MCP JSON-RPC 错误");
        return Err(HarnessError::retryable(message));
    }
    Ok((Some(parsed), next_session))
}

pub async fn call_mcp_tool(
    url: &str,
    tool: &str,
    args: Value,
    cancellation: &CancellationToken,
) -> Result<String, HarnessError> {
    let client = reqwest::Client::new();
    let init_id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let init = rpc(&client, url, json!({
        "jsonrpc":"2.0","id":init_id,"method":"initialize",
        "params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"knowledge-sea","version":"0.1"}}
    }), cancellation, None).await?;
    let session = init.1;
    rpc(
        &client,
        url,
        json!({"jsonrpc":"2.0","method":"notifications/initialized","params":{}}),
        cancellation,
        session.as_deref(),
    )
    .await?;
    let call_id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let (result, _) = rpc(
        &client,
        url,
        json!({
            "jsonrpc":"2.0","id":call_id,"method":"tools/call",
            "params":{"name":tool,"arguments":args}
        }),
        cancellation,
        session.as_deref(),
    )
    .await?;
    let value = result.and_then(|v| v.get("result").cloned());
    let text = value
        .as_ref()
        .and_then(|v| v.get("structuredContent"))
        .and_then(|v| v.get("result"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            value
                .as_ref()
                .and_then(|v| v.get("content"))
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .map(|c| c.get("text").and_then(Value::as_str).unwrap_or(""))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default()
        });
    if value
        .as_ref()
        .and_then(|v| v.get("isError"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return Err(HarnessError::retryable(if text.is_empty() {
            format!("MCP 工具 {tool} 执行失败")
        } else {
            text
        }));
    }
    Ok(text)
}

pub fn repo_name_from_url(input: &str) -> Option<String> {
    let input = input.trim();
    if input.is_empty() {
        return None;
    }
    let bare_github = input
        .get(..11)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("github.com/"))
        || input
            .get(..15)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("www.github.com/"));
    let has_scheme = input.contains("://");
    if has_scheme || bare_github {
        let candidate = if bare_github {
            format!("https://{input}")
        } else {
            input.to_string()
        };
        let url = url::Url::parse(&candidate).ok()?;
        if !matches!(url.scheme(), "http" | "https")
            || !matches!(url.host_str()?, "github.com" | "www.github.com")
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return None;
        }
        let path = url.path();
        let parts = path.trim_start_matches('/').split('/').collect::<Vec<_>>();
        if parts.len() < 2 {
            return None;
        }
        let owner = parts[0];
        let mut repo = parts[1];
        if repo.len() >= 4 && repo.to_ascii_lowercase().ends_with(".git") {
            repo = &repo[..repo.len() - 4];
        }
        return validate_owner_repo(owner, repo);
    }

    // Strict `owner/repo` shorthand (optionally with trailing `/` or `.git`).
    if input.starts_with('/')
        || input.starts_with('.')
        || input.contains([':', '?', '#', '\\'])
        || input.chars().any(char::is_whitespace)
    {
        return None;
    }
    let trimmed = input.strip_suffix('/').unwrap_or(input);
    let mut parts = trimmed.split('/');
    let owner = parts.next()?;
    let mut repo = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if repo.len() >= 4 && repo.to_ascii_lowercase().ends_with(".git") {
        repo = &repo[..repo.len() - 4];
    }
    validate_owner_repo(owner, repo)
}

fn validate_owner_repo(owner: &str, repo: &str) -> Option<String> {
    let valid_owner = !owner.is_empty()
        && owner.len() <= 39
        && !owner.starts_with('-')
        && !owner.ends_with('-')
        && owner.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        && owner.is_ascii();
    let valid_repo = !repo.is_empty()
        && repo != "."
        && repo != ".."
        && repo.len() <= 100
        && repo
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        && repo.is_ascii();
    (valid_owner && valid_repo).then(|| format!("{owner}/{repo}").to_lowercase())
}
