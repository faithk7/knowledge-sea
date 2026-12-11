use super::mcp::{call_mcp_tool, repo_name_from_url};
use super::{
    HarnessCitation, HarnessError, HarnessRequest, HarnessResult, HarnessRunner, HarnessUsage,
};
use crate::harness::profiles::BackendConfig;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio_util::sync::CancellationToken;

pub struct DeepSeekHarnessAdapter;
impl DeepSeekHarnessAdapter {
    pub const fn id_const() -> &'static str {
        "deepseek-harness"
    }
}

impl HarnessRunner for DeepSeekHarnessAdapter {
    fn id(&self) -> &str {
        Self::id_const()
    }
    fn run<'a>(&'a self, req: &'a HarnessRequest) -> super::HarnessFuture<'a> {
        Box::pin(async move {
            let started = Instant::now();
            let wiki = deepwiki_context(req).await?;
            let user_prompt = if wiki.0.is_empty() {
                req.user_prompt.clone()
            } else {
                format!("{}\n\n## DeepWiki 仓库上下文\n{}", req.user_prompt, wiki.0)
            };
            let mut result = if let Ok(command) = std::env::var("DEEPSEEK_HARNESS_COMMAND") {
                if command.trim().is_empty() {
                    run_backend(req, &user_prompt).await?
                } else {
                    run_harness_command(&command, req, &user_prompt).await?
                }
            } else {
                run_backend(req, &user_prompt).await?
            };
            let mut seen = HashSet::new();
            result.citations = wiki
                .1
                .into_iter()
                .chain(result.citations)
                .filter(|c| {
                    let key = format!(
                        "{}:{}",
                        c.source,
                        c.url.clone().unwrap_or_else(|| c.label.clone())
                    );
                    seen.insert(key)
                })
                .collect();
            let mut usage = result.usage.unwrap_or_default();
            usage.duration_ms = started.elapsed().as_millis() as u64;
            result.usage = Some(usage);
            Ok(result)
        })
    }
}

fn collect_citations(value: &Value, out: &mut Vec<HarnessCitation>) {
    match value {
        Value::Array(items) => {
            for item in items {
                collect_citations(item, out);
            }
        }
        Value::Object(map) => {
            if let Some(url) = map.get("url").and_then(Value::as_str) {
                if map.get("title").and_then(Value::as_str).is_some()
                    || map.get("cited_text").and_then(Value::as_str).is_some()
                {
                    out.push(HarnessCitation {
                        label: map
                            .get("title")
                            .or_else(|| map.get("cited_text"))
                            .and_then(Value::as_str)
                            .unwrap_or(url)
                            .to_string(),
                        url: Some(url.to_string()),
                        source: "deepseek-web".into(),
                    });
                }
            }
            for item in map.values() {
                collect_citations(item, out);
            }
        }
        _ => {}
    }
}

fn text_from_message(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.to_string();
    }
    if let Some(parts) = content.as_array() {
        return parts
            .iter()
            .map(|part| {
                if let Some(text) = part.as_str() {
                    text.to_string()
                } else {
                    part.get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string()
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
    }
    String::new()
}

struct ChildOutput {
    stdout: String,
    stderr: String,
    code: Option<i32>,
}

fn shell_command(command: &str) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new("/bin/sh");
    cmd.arg("-c").arg(command);
    cmd
}

fn direct_command(program: &str, args: &[String]) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args);
    cmd
}

type LineCallback = Arc<dyn Fn(&str) + Send + Sync>;

async fn spawn_with_abort(
    mut command: tokio::process::Command,
    cwd: Option<&Path>,
    stdin_text: &str,
    cancellation: &CancellationToken,
    on_stdout_line: Option<LineCallback>,
) -> Result<ChildOutput, HarnessError> {
    if cancellation.is_cancelled() {
        return Err(HarnessError::cancelled());
    }
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    unsafe {
        command.pre_exec(|| {
            if libc::setpgid(0, 0) != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = command
        .spawn()
        .map_err(|e| HarnessError::retryable(format!("启动进程失败：{e}")))?;
    let pid = child.id().unwrap_or_default() as i32;
    if let Some(mut stdin) = child.stdin.take() {
        let text = stdin_text.to_string();
        tokio::spawn(async move {
            let _ = stdin.write_all(text.as_bytes()).await;
        });
    }
    let stdout = child.stdout.take().expect("piped stdout");
    let stdout_task = tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        let mut captured = String::new();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(callback) = &on_stdout_line {
                callback(&line);
            } else {
                captured.push_str(&line);
                captured.push('\n');
            }
        }
        captured
    });
    let stderr = child.stderr.take().expect("piped stderr");
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let mut stderr = stderr;
        let _ = stderr.read_to_end(&mut buf).await;
        String::from_utf8_lossy(&buf).to_string()
    });
    let status = tokio::select! {
        status = child.wait() => status.map_err(|e| HarnessError::retryable(format!("等待进程失败：{e}")))?,
        _ = cancellation.cancelled() => {
            #[cfg(unix)]
            unsafe {
                let _ = libc::kill(-pid, libc::SIGTERM);
                let killer_pid = pid;
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    let _ = libc::kill(-killer_pid, libc::SIGKILL);
                });
            }
            let _ = child.wait().await;
            let _ = stdout_task.await;
            let _ = stderr_task.await;
            return Err(HarnessError::cancelled());
        }
    };
    let stdout = stdout_task.await.unwrap_or_default();
    let stderr = stderr_task.await.unwrap_or_default();
    Ok(ChildOutput {
        stdout,
        stderr,
        code: status.code(),
    })
}

async fn run_harness_command(
    command: &str,
    req: &HarnessRequest,
    user_prompt: &str,
) -> Result<HarnessResult, HarnessError> {
    let input = json!({
        "jobId": req.job_id,
        "jobType": req.job_type,
        "profile": req.profile,
        "systemPrompt": req.system_prompt,
        "userPrompt": user_prompt,
    });
    let output = spawn_with_abort(
        shell_command(command),
        req.working_dir.as_deref(),
        &input.to_string(),
        &req.cancellation,
        None,
    )
    .await?;
    if output.code != Some(0) {
        let detail: String = output
            .stderr
            .chars()
            .rev()
            .take(1000)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        return Err(HarnessError::retryable(format!(
            "Harness 命令退出码 {}: {detail}",
            output
                .code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "null".into())
        )));
    }
    let stdout = output.stdout.trim().to_string();
    if let Ok(parsed) = serde_json::from_str::<Value>(&stdout) {
        return Ok(HarnessResult {
            output_text: parsed
                .get("outputText")
                .or_else(|| parsed.get("output_text"))
                .and_then(Value::as_str)
                .unwrap_or(&stdout)
                .to_string(),
            citations: serde_json::from_value(
                parsed
                    .get("citations")
                    .cloned()
                    .unwrap_or_else(|| json!([])),
            )
            .unwrap_or_default(),
            ..Default::default()
        });
    }
    Ok(HarnessResult {
        output_text: stdout,
        citations: vec![],
        ..Default::default()
    })
}

pub fn build_dsh_patch_yaml(
    backend: &BackendConfig,
    model: &str,
    thinking: bool,
    job_type: Option<&str>,
    workspace_root: &Path,
) -> Result<String, HarnessError> {
    let BackendConfig::Dsh {
        provider,
        api,
        base_url,
        api_key_env,
        use_dsh_credentials,
        reasoning,
        ..
    } = backend
    else {
        return Err(HarnessError::permanent(
            "build_dsh_patch_yaml 需要 dsh backend",
        ));
    };
    let reasoning = if thinking {
        reasoning.unwrap_or(crate::harness::profiles::Reasoning::High)
    } else {
        crate::harness::profiles::Reasoning::Off
    };
    let reasoning_text = serde_json::to_value(reasoning)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "off".into());
    let mut entries = Vec::new();
    if *use_dsh_credentials {
        entries.push(json!({"id":"credentials","disabled":false}));
    }
    let mut provider_config = json!({
        "displayName": format!("{provider} ({model})"),
        "apiKeyEnv": api_key_env,
        "api": serde_json::to_value(api).unwrap_or(Value::Null),
        "baseURL": base_url,
        "models": [{
            "id": model,
            "name": model,
            "contextWindow": 512000,
            "maxTokens": 32768,
            "input": ["text", "image"],
            "reasoningEfforts": {"off": null, "high": "high", "max": "max"}
        }]
    });
    if reasoning_text != "off" {
        provider_config["reasoning"] = json!(reasoning_text);
    }
    entries.push(json!({"id":"agent-default-model","config":{"provider":provider,"model":model}}));
    let mut providers = serde_json::Map::new();
    providers.insert(provider.clone(), provider_config);
    entries.push(json!({"id":"llm-pi-ai","config":{"providers":providers}}));
    if matches!(job_type, Some("generate_article" | "rewrite_article")) {
        entries.push(json!({"id":"skill-filesystem","config":{"includeDefaultRoots":false,"customSkillDirs":[workspace_root.join("config/dsh-skills").to_string_lossy()]}}));
        entries.push(json!({"id":"subagent","config":{"maxDepth":1,"maxActiveSubagents":3}}));
        entries.push(json!({"id":"workflow-ptc","config":{"maxConcurrentAgents":3,"maxTotalAgents":8}}));
        entries.push(json!({"id":"tool-workflow","config":{"enableRunInBackground":false}}));
    } else if job_type == Some("answer_question") {
        entries.push(json!({"id":"tool-workflow","disabled":true}));
        entries.push(json!({"id":"tool-subagent","disabled":true}));
        entries.push(json!({"id":"tool-subagent-fork","disabled":true}));
    }
    serde_yaml::to_string(&entries).map_err(|e| HarnessError::retryable(e.to_string()))
}

#[derive(Default)]
pub struct DshEventParser {
    calls: HashMap<String, String>,
    pub output_text: String,
}

fn sanitize_display_label(value: &str, max_chars: usize) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

fn sanitized_field<'a>(value: Option<&'a Value>, max_chars: usize) -> Option<String> {
    let text = value.and_then(Value::as_str)?;
    let sanitized = sanitize_display_label(text, max_chars);
    (!sanitized.is_empty()).then_some(sanitized)
}

fn workflow_call_message(input: Option<&Value>) -> String {
    let meta = input.and_then(|value| value.get("meta"));
    let Some(name) = sanitized_field(meta.and_then(|value| value.get("name")), 60) else {
        return "DSH：调用工具 workflow".into();
    };
    let phases = meta
        .and_then(|value| value.get("phases"))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|phase| sanitized_field(phase.get("title"), 24))
                .take(6)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if phases.is_empty() {
        format!("DSH：启动动态工作流「{name}」")
    } else {
        format!("DSH：启动动态工作流「{name}」（阶段：{}）", phases.join(" → "))
    }
}

fn subagent_call_message(input: Option<&Value>, tool: &str) -> String {
    for key in ["name", "description", "label"] {
        if let Some(label) = sanitized_field(input.and_then(|value| value.get(key)), 60) {
            return format!("DSH：委派子代理（{label}）");
        }
    }
    format!("DSH：调用工具 {tool}")
}

fn agents_started_from_structured(value: &Value) -> Option<u64> {
    value
        .get("agentsStarted")
        .and_then(Value::as_u64)
        .or_else(|| {
            value
                .get("result")
                .and_then(Value::as_object)
                .and_then(|nested| nested.get("agentsStarted"))
                .and_then(Value::as_u64)
        })
}

fn agents_started_from_text(text: &str) -> Option<u64> {
    if let Ok(parsed) = serde_json::from_str::<Value>(text) {
        if let Some(count) = agents_started_from_structured(&parsed) {
            return Some(count);
        }
    }
    Regex::new(r##"(?m)^workflow "[^"\r\n]+" completed \((\d+) agents?\)\."##)
        .ok()?
        .captures(text)?
        .get(1)?
        .as_str()
        .parse()
        .ok()
}

fn agents_started_from_result(result: Option<&Value>) -> Option<u64> {
    match result? {
        Value::String(text) => agents_started_from_text(text),
        value if value.is_object() => agents_started_from_structured(value),
        _ => None,
    }
}

impl DshEventParser {
    pub fn parse_line(&mut self, line: &str) -> Vec<(String, String)> {
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            return vec![];
        };
        let mut logs = Vec::new();
        match event.get("type").and_then(Value::as_str) {
            Some("session") => logs.push(("info".into(), "DSH：会话已启动".into())),
            Some("status") if event.get("phase").and_then(Value::as_str) == Some("step_start") => {
                if let Some(step) = event.get("step").and_then(Value::as_i64) {
                    logs.push(("info".into(), format!("DSH：开始分析步骤 {step}")));
                }
            }
            Some("tool_call") => {
                let call_id = event.get("callId").and_then(Value::as_str).unwrap_or("");
                let tool = event.get("tool").and_then(Value::as_str).unwrap_or("");
                if !call_id.is_empty()
                    && !tool.is_empty()
                    && Regex::new(r"(?i)^[a-z0-9_.:-]{1,100}$")
                        .ok()
                        .is_some_and(|re| re.is_match(tool))
                {
                    self.calls.insert(call_id.to_string(), tool.to_string());
                    let input = event.get("input");
                    let message = match tool {
                        "workflow" => workflow_call_message(input),
                        "subagent" | "subagent_fork" => subagent_call_message(input, tool),
                        _ => format!("DSH：调用工具 {tool}"),
                    };
                    logs.push(("info".into(), message));
                }
            }
            Some("tool_result") => {
                if let Some(call_id) = event.get("callId").and_then(Value::as_str) {
                    if let Some(tool) = self.calls.remove(call_id) {
                        let error = event.get("status").and_then(Value::as_str) == Some("error");
                        let message = if error {
                            format!("DSH：工具 {tool} 失败")
                        } else if tool == "workflow" {
                            agents_started_from_result(event.get("result"))
                                .map(|count| format!("DSH：动态工作流完成（子代理数：{count}）"))
                                .unwrap_or_else(|| "DSH：工具 workflow 完成".into())
                        } else {
                            format!("DSH：工具 {tool} 完成")
                        };
                        logs.push(((if error { "warn" } else { "info" }).into(), message));
                    }
                }
            }
            Some("text") => {
                if let Some(text) = event.get("text").and_then(Value::as_str) {
                    if text.starts_with("研究进度：") {
                        logs.push((
                            "info".into(),
                            text.lines()
                                .next()
                                .unwrap_or("")
                                .chars()
                                .take(240)
                                .collect(),
                        ));
                    }
                }
            }
            Some("final") => {
                if let Some(text) = event.get("text").and_then(Value::as_str) {
                    self.output_text = text.trim().to_string();
                }
            }
            _ => {}
        }
        logs
    }
}

fn backend_provider(backend: &BackendConfig) -> &str {
    match backend {
        BackendConfig::Dsh { provider, .. } => provider,
        _ => backend.id(),
    }
}

fn resolve_dsh_binary(binary: &str) -> String {
    if let Ok(env) = std::env::var("KNOWLEDGE_SEA_DSH") {
        if !env.trim().is_empty() {
            return env;
        }
    }
    let configured = PathBuf::from(binary);
    if configured.is_absolute() {
        return binary.to_string();
    }
    for candidate in ["/opt/homebrew/bin/dsh", "/usr/local/bin/dsh"] {
        if Path::new(candidate).exists() {
            return candidate.to_string();
        }
    }
    "dsh".to_string()
}

#[allow(clippy::too_many_arguments)]
async fn run_dsh_backend(
    binary: &str,
    dsh_profile: &str,
    approval_policy: crate::harness::profiles::ApprovalPolicy,
    permission_mode: Option<&str>,
    patch_path: Option<&str>,
    backend: &BackendConfig,
    req: &HarnessRequest,
    user_prompt: &str,
) -> Result<HarnessResult, HarnessError> {
    let root = req
        .workspace_root
        .clone()
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let patch_file = std::env::temp_dir().join(format!(
        "ks-dsh-patch-{}-{}.yml",
        req.job_id,
        uuid::Uuid::new_v4()
    ));
    let patch_yaml = build_dsh_patch_yaml(
        backend,
        &req.profile.model,
        req.profile.thinking,
        Some(&req.job_type),
        &root,
    )?;
    std::fs::write(&patch_file, patch_yaml)?;
    let approval = serde_json::to_value(approval_policy)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "never".into());
    let mut args = vec![
        "--profile".into(),
        dsh_profile.into(),
        "--patch".into(),
        patch_file.to_string_lossy().to_string(),
    ];
    if let Some(path) = patch_path {
        args.extend(["--patch".into(), path.into()]);
    }
    if let Some(mode) = permission_mode {
        args.extend(["--permission-mode".into(), mode.into()]);
    }
    args.extend([
        "--approval-policy".into(),
        approval,
        "--json".into(),
        "-".into(),
    ]);
    let combined = [req.system_prompt.trim(), "---", user_prompt.trim(), "---", "需要调用研究工具时，可以先用一行以「研究进度：」开头的说明，概述正在核对的内容或已确认的事实。", "请直接输出最终结果正文，不要附加过程性寒暄或解释。"].join("\n\n");
    let resolved_binary = resolve_dsh_binary(binary);
    req.log("info", &format!("调用 DeepSeek Harness ({resolved_binary} --profile {dsh_profile}, provider={}, model={})", backend_provider(backend), req.profile.model));
    let parser = std::sync::Arc::new(std::sync::Mutex::new(DshEventParser::default()));
    let log_fn = req.on_log.clone();
    let parser_callback = parser.clone();
    let callback = Arc::new(move |line: &str| {
        let events = parser_callback.lock().expect("dsh parser").parse_line(line);
        for (level, message) in events {
            log_fn(&level, &message);
        }
    });
    let result = spawn_with_abort(
        direct_command(&resolved_binary, &args),
        req.working_dir.as_deref().or(Some(&root)),
        &combined,
        &req.cancellation,
        Some(callback),
    )
    .await;
    let _ = std::fs::remove_file(&patch_file);
    let output = result?;
    if output.code != Some(0) {
        let detail = output
            .stderr
            .trim()
            .chars()
            .rev()
            .take(1500)
            .collect::<String>()
            .chars()
            .rev()
            .collect::<String>();
        let retryable =
            !Regex::new(r"(?i)401|402|403|insufficient_balance|invalid_api_key|model_not_found")
                .expect("regex")
                .is_match(&detail);
        return Err(HarnessError::new(
            format!(
                "dsh 退出码 {}: {detail}",
                output
                    .code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "null".into())
            ),
            retryable,
        ));
    }
    let output_text = parser.lock().expect("dsh parser").output_text.clone();
    if output_text.is_empty() {
        let suffix: String = output
            .stderr
            .chars()
            .rev()
            .take(500)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        return Err(HarnessError::retryable(format!(
            "dsh 返回了空内容{}",
            if suffix.is_empty() {
                String::new()
            } else {
                format!("：{suffix}")
            }
        )));
    }
    req.log("info", "DSH：已收到最终结果");
    Ok(HarnessResult {
        output_text,
        citations: vec![],
        ..Default::default()
    })
}

async fn run_http_backend(
    base_url_config: &str,
    api_key_env: &str,
    backend_id: &str,
    backend_type: &str,
    req: &HarnessRequest,
    user_prompt: &str,
) -> Result<HarnessResult, HarnessError> {
    let key = std::env::var(api_key_env).ok().filter(|v| !v.is_empty()).ok_or_else(|| HarnessError::permanent(format!("缺少 {api_key_env}（backend={backend_id}）；也可切换到 type: dsh 后端或设置 DEEPSEEK_HARNESS_COMMAND")))?;
    let base_url = std::env::var("DEEPSEEK_BASE_URL")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| base_url_config.to_string())
        .trim_end_matches('/')
        .to_string();
    let endpoint = if base_url.ends_with("/chat/completions") {
        base_url
    } else {
        format!("{base_url}/chat/completions")
    };
    let native = backend_type == "deepseek-api";
    let mut tools = Vec::new();
    if native && req.profile.tools.web_search.enabled {
        tools.push(json!({"type":"deepseek_web_search"}));
    }
    if native && req.profile.tools.read_url.enabled {
        tools.push(json!({"type":"deepseek_read_url"}));
    }
    req.log(
        "info",
        &format!(
            "调用 HTTP 后端 {backend_id} ({} @ {endpoint})",
            req.profile.model
        ),
    );
    let mut body = json!({
        "model": req.profile.model,
        "messages": [{"role":"system","content":req.system_prompt},{"role":"user","content":user_prompt}],
        "stream": false
    });
    if native {
        body["thinking"] =
            json!({"type": if req.profile.thinking { "enabled" } else { "disabled" }});
    }
    if !tools.is_empty() {
        body["tools"] = Value::Array(tools);
    }
    let client = reqwest::Client::new();
    let response = tokio::select! {
        response = client.post(&endpoint).header("content-type","application/json").bearer_auth(key).json(&body).send() => response.map_err(|e| HarnessError::retryable(format!("后端 {backend_id} 请求失败：{e}")))?,
        _ = req.cancellation.cancelled() => return Err(HarnessError::cancelled()),
    };
    let status = response.status();
    let raw = tokio::select! {
        text = response.text() => text.map_err(|e| HarnessError::retryable(format!("后端 {backend_id} 响应读取失败：{e}")))?,
        _ = req.cancellation.cancelled() => return Err(HarnessError::cancelled()),
    };
    if !status.is_success() {
        let retryable = ![400, 401, 402, 403, 404, 422].contains(&status.as_u16());
        return Err(HarnessError::new(
            format!(
                "后端 {backend_id} HTTP {}: {}",
                status.as_u16(),
                raw.chars().take(1000).collect::<String>()
            ),
            retryable,
        ));
    }
    let data: Value = serde_json::from_str(&raw)?;
    let content = data
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))
        .cloned()
        .unwrap_or(Value::Null);
    let output_text = text_from_message(&content);
    if output_text.trim().is_empty() {
        return Err(HarnessError::retryable(format!(
            "后端 {backend_id} 返回了空内容"
        )));
    }
    let mut citations = Vec::new();
    collect_citations(&data, &mut citations);
    let usage = data.get("usage").map(|u| HarnessUsage {
        input_tokens: u
            .get("input_tokens")
            .or_else(|| u.get("prompt_tokens"))
            .and_then(Value::as_u64),
        output_tokens: u
            .get("output_tokens")
            .or_else(|| u.get("completion_tokens"))
            .and_then(Value::as_u64),
        duration_ms: 0,
    });
    Ok(HarnessResult {
        output_text,
        citations,
        usage,
        ..Default::default()
    })
}

async fn run_backend(
    req: &HarnessRequest,
    user_prompt: &str,
) -> Result<HarnessResult, HarnessError> {
    match &req.profile.backend {
        BackendConfig::Dsh {
            binary,
            dsh_profile,
            approval_policy,
            permission_mode,
            patch_path,
            ..
        } => {
            run_dsh_backend(
                binary,
                dsh_profile,
                *approval_policy,
                permission_mode.as_deref(),
                patch_path.as_deref(),
                &req.profile.backend,
                req,
                user_prompt,
            )
            .await
        }
        BackendConfig::DeepseekApi {
            id,
            base_url,
            api_key_env,
        } => run_http_backend(base_url, api_key_env, id, "deepseek-api", req, user_prompt).await,
        BackendConfig::OpenAiCompatible {
            id,
            base_url,
            api_key_env,
        } => {
            run_http_backend(
                base_url,
                api_key_env,
                id,
                "openai-compatible",
                req,
                user_prompt,
            )
            .await
        }
    }
}

const GENERATE_WIKI_QUESTION: &str = "为技术文章「{title}」梳理系统整体架构与关键实现。先给出组件职责、目录到运行组件的映射、依赖方向、进程或服务边界、状态与存储及外部依赖。再按场景从真实入口追踪多条独立的跨组件链路，涵盖适用的初始化、请求响应、流式事件、工具回调或失败恢复。逐条列出参与组件、关键函数、调用与返回顺序、跨边界数据和状态变化。指出关键机制所用的协议或数据结构及有证据的设计取舍。为主要关系附上源码路径、符号、关键类型/函数签名或 5–20 行的核心源码摘录及文档链接，标明不确定之处。用中文给出可用于绘制架构图、时序图或状态图并撰写源码级解析的证据要点。";

async fn deepwiki_context(
    req: &HarnessRequest,
) -> Result<(String, Vec<HarnessCitation>), HarnessError> {
    let Some(server) = req
        .profile
        .tools
        .mcp_servers
        .iter()
        .find(|s| s.enabled && s.name == "deepwiki")
    else {
        return Ok((String::new(), vec![]));
    };
    let repos = req
        .repos
        .iter()
        .filter_map(|r| repo_name_from_url(r))
        .take(3)
        .collect::<Vec<_>>();
    if repos.is_empty() {
        return Ok((String::new(), vec![]));
    }
    let mut handles = Vec::new();
    for repo in repos.clone() {
        req.log("info", &format!("DeepWiki：读取 {repo} 仓库上下文"));
        let url = server.url.clone();
        let cancellation = req.cancellation.clone();
        let question = if req.job_type == "generate_article" {
            GENERATE_WIKI_QUESTION.replace("{title}", req.article_title.as_deref().unwrap_or(&repo))
        } else {
            req.user_prompt.chars().take(2000).collect()
        };
        handles.push((
            repo.clone(),
            tokio::spawn(async move {
                call_mcp_tool(
                    &url,
                    "ask_wiki_question",
                    json!({"repoName": repo, "question": question}),
                    &cancellation,
                )
                .await
            }),
        ));
    }
    let mut chunks = Vec::new();
    let mut citations = Vec::new();
    for (repo, handle) in handles {
        match handle.await {
            Ok(Ok(text)) if !text.trim().is_empty() => {
                chunks.push(format!("### {repo}\n{text}"));
                citations.push(HarnessCitation {
                    label: format!("DeepWiki: {repo}"),
                    url: Some(format!("https://deepwiki.com/{repo}")),
                    source: "deepwiki".into(),
                });
            }
            Ok(Ok(_)) => {}
            Ok(Err(error)) => {
                if req.cancellation.is_cancelled() {
                    return Err(error);
                }
                req.log("warn", &format!("DeepWiki {repo} 上下文获取失败：{error}"));
            }
            Err(error) => req.log("warn", &format!("DeepWiki {repo} 上下文获取失败：{error}")),
        }
    }
    Ok((chunks.join("\n\n"), citations))
}
