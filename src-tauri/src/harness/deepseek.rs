use super::mcp::{call_mcp_tool, repo_name_from_url};
use super::rate_limit::provider_failure;
use super::{
    HarnessCitation, HarnessError, HarnessRequest, HarnessResult, HarnessRunner, HarnessUsage,
};
use crate::harness::profiles::BackendConfig;
use crate::store::queue::ArticleDraft;
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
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
            let override_command = std::env::var("DEEPSEEK_HARNESS_COMMAND")
                .ok()
                .filter(|c| !c.trim().is_empty());
            let preflight_candidates = if override_command.is_none() {
                if let BackendConfig::Dsh { binary, .. } = &req.profile.backend {
                    let list = resolve_dsh_candidates(binary);
                    Some(select_healthy_dsh_candidates(binary, list, req).await?)
                } else {
                    None
                }
            } else {
                None
            };
            let wiki = deepwiki_context(req).await?;
            let user_prompt = if wiki.0.is_empty() {
                req.user_prompt.clone()
            } else {
                format!("{}\n\n## DeepWiki 仓库上下文\n{}", req.user_prompt, wiki.0)
            };
            let mut result = if let Some(command) = override_command {
                run_harness_command(&command, req, &user_prompt).await?
            } else {
                run_backend(req, &user_prompt, preflight_candidates).await?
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

enum SpawnError {
    NotFound {
        error: HarnessError,
        missing_cwd: bool,
    },
    PermissionDenied(HarnessError),
    Other(HarnessError),
}

impl SpawnError {
    fn into_harness_error(self) -> HarnessError {
        match self {
            Self::NotFound { error, .. } | Self::PermissionDenied(error) | Self::Other(error) => {
                error
            }
        }
    }
    fn can_failover_binary(&self) -> bool {
        matches!(
            self,
            Self::NotFound {
                missing_cwd: false,
                ..
            } | Self::PermissionDenied(_)
        )
    }
}

fn format_cwd(cwd: Option<&Path>) -> String {
    cwd.map(|dir| dir.display().to_string())
        .unwrap_or_else(|| "未指定".to_string())
}

async fn spawn_with_abort_inner(
    mut command: tokio::process::Command,
    cwd: Option<&Path>,
    stdin_text: &str,
    cancellation: &CancellationToken,
    on_stdout_line: Option<LineCallback>,
) -> Result<ChildOutput, SpawnError> {
    if cancellation.is_cancelled() {
        return Err(SpawnError::Other(HarnessError::cancelled()));
    }
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    let program = command.as_std().get_program().to_string_lossy().into_owned();
    let cwd_label = format_cwd(cwd);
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
    let mut child = command.spawn().map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => {
            if cwd.is_some_and(|dir| !dir.exists()) {
                SpawnError::NotFound {
                    missing_cwd: true,
                    error: HarnessError::permanent(format!(
                        "启动进程失败：工作目录不存在（cwd={cwd_label}, program={program}）：{e}"
                    )),
                }
            } else {
                SpawnError::NotFound {
                    missing_cwd: false,
                    error: HarnessError::permanent(format!(
                        "启动进程失败：找不到可执行文件（program={program}, cwd={cwd_label}）：{e}。请确认已安装 dsh 或设置 KNOWLEDGE_SEA_DSH"
                    )),
                }
            }
        }
        io::ErrorKind::PermissionDenied => SpawnError::PermissionDenied(HarnessError::permanent(
            format!("启动进程失败：无执行权限（program={program}, cwd={cwd_label}）：{e}"),
        )),
        _ => SpawnError::Other(HarnessError::retryable(format!(
            "启动进程失败（program={program}, cwd={cwd_label}）：{e}"
        ))),
    })?;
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
        status = child.wait() => status.map_err(|e| SpawnError::Other(HarnessError::retryable(format!("等待进程失败：{e}"))))?,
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
            return Err(SpawnError::Other(HarnessError::cancelled()));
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

async fn spawn_with_abort(
    command: tokio::process::Command,
    cwd: Option<&Path>,
    stdin_text: &str,
    cancellation: &CancellationToken,
    on_stdout_line: Option<LineCallback>,
) -> Result<ChildOutput, HarnessError> {
    spawn_with_abort_inner(command, cwd, stdin_text, cancellation, on_stdout_line)
        .await
        .map_err(SpawnError::into_harness_error)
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
        if let Some(error) = provider_failure(&output.stderr, None, None) {
            return Err(error);
        }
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

fn output_limit(job_type: Option<&str>) -> u32 {
    if matches!(
        job_type,
        Some("generate_article" | "rewrite_article" | "repair_diagrams")
    ) {
        65536
    } else {
        32768
    }
}

fn initial_reasoning(
    backend: &BackendConfig,
    thinking: bool,
    job_type: Option<&str>,
) -> crate::harness::profiles::Reasoning {
    use crate::harness::profiles::Reasoning;
    if !thinking {
        return Reasoning::Off;
    }
    let configured = match backend {
        BackendConfig::Dsh { reasoning, .. } => reasoning.unwrap_or(Reasoning::High),
        _ => Reasoning::High,
    };
    if job_type == Some("repair_diagrams") && configured == Reasoning::Max {
        Reasoning::High
    } else {
        configured
    }
}

fn step_down_reasoning(
    current: crate::harness::profiles::Reasoning,
) -> Option<crate::harness::profiles::Reasoning> {
    use crate::harness::profiles::Reasoning;
    match current {
        Reasoning::Max => Some(Reasoning::High),
        Reasoning::High => Some(Reasoning::Off),
        Reasoning::Off => None,
    }
}

fn reasoning_label(reasoning: crate::harness::profiles::Reasoning) -> &'static str {
    use crate::harness::profiles::Reasoning;
    match reasoning {
        Reasoning::Off => "off",
        Reasoning::High => "high",
        Reasoning::Max => "max",
    }
}

pub fn build_dsh_patch_yaml(
    backend: &BackendConfig,
    model: &str,
    thinking: bool,
    job_type: Option<&str>,
    workspace_root: &Path,
) -> Result<String, HarnessError> {
    dsh_patch(
        backend,
        model,
        initial_reasoning(backend, thinking, job_type),
        job_type,
        workspace_root,
        output_limit(job_type),
    )
}

fn dsh_patch(
    backend: &BackendConfig,
    model: &str,
    effective_reasoning: crate::harness::profiles::Reasoning,
    job_type: Option<&str>,
    workspace_root: &Path,
    max_tokens: u32,
) -> Result<String, HarnessError> {
    let BackendConfig::Dsh {
        provider,
        api,
        base_url,
        api_key_env,
        use_dsh_credentials,
        ..
    } = backend
    else {
        return Err(HarnessError::permanent(
            "build_dsh_patch_yaml 需要 dsh backend",
        ));
    };
    let reasoning_text = reasoning_label(effective_reasoning);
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
            "maxTokens": max_tokens,
            "input": ["text", "image"],
            "reasoningEfforts": {"off": null, "high": "high", "max": "max"}
        }]
    });
    if reasoning_text != "off" {
        provider_config["reasoning"] = json!(reasoning_text);
    }
    let article = matches!(job_type, Some("generate_article" | "rewrite_article"));
    // KS owns rate-limit retries so other jobs can observe the same cooldown.
    provider_config["retryPolicy"] = serde_json::from_str(if article {
        include_str!("../../../config/dsh-article-retry.json")
    } else {
        include_str!("../../../config/dsh-default-retry.json")
    })?;
    entries.push(json!({"id":"agent-default-model","config":{"provider":provider,"model":model}}));
    let mut providers = serde_json::Map::new();
    providers.insert(provider.clone(), provider_config);
    entries.push(json!({"id":"llm-pi-ai","config":{"providers":providers}}));
    if article {
        entries.push(json!({"id":"skill-filesystem","config":{"includeDefaultRoots":false,"customSkillDirs":[workspace_root.join("config/dsh-skills").to_string_lossy()]}}));
        entries.extend(serde_json::from_str::<Vec<Value>>(include_str!(
            "../../../config/dsh-article-tools.json"
        ))?);
    } else if job_type == Some("publish_baidu_ku") {
        entries.push(json!({"id":"skill-filesystem","config":{"includeDefaultRoots":false,"customSkillDirs":[workspace_root.join("config/dsh-skills").to_string_lossy()]}}));
        entries.push(json!({"id":"tool-workflow","disabled":true}));
        entries.push(json!({"id":"tool-subagent","disabled":true}));
        entries.push(json!({"id":"tool-subagent-fork","disabled":true}));
    } else if matches!(job_type, Some("answer_question" | "repair_diagrams")) {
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
    session_id: String,
    reason: String,
    diagnostic: String,
    tool_started: bool,
    pub last_progress: bool,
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
        self.last_progress = false;
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            return vec![];
        };
        let mut logs = Vec::new();
        let kind = event.get("type").and_then(Value::as_str);
        if matches!(kind, Some("session" | "final")) {
            if let Some(id) = event["sessionId"].as_str().filter(|s| {
                s.len() <= 128
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
            }) {
                self.session_id = id.into();
            }
        }
        if kind == Some("final") || (kind == Some("status") && event["phase"] == "turn_end") {
            if let Some(reason) = event["reason"]["kind"].as_str() {
                self.reason = reason.into();
                if let Some(error) = event["reason"].get("error") {
                    self.diagnostic.push_str(&error.to_string());
                }
            }
        }
        match kind {
            Some("error") => {
                self.reason = "error".into();
                self.diagnostic.push_str(line);
                self.last_progress = true;
            }
            Some("session") => {
                self.last_progress = true;
                logs.push(("info".into(), "DSH：会话已启动".into()));
            }
            Some("status") if event.get("phase").and_then(Value::as_str) == Some("step_start") => {
                if let Some(step) = event.get("step").and_then(Value::as_i64) {
                    self.last_progress = true;
                    logs.push(("info".into(), format!("DSH：开始分析步骤 {step}")));
                }
            }
            Some("tool_call") => {
                self.last_progress = true;
                self.tool_started = true;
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
                self.last_progress = true;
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
                    if !text.trim().is_empty() {
                        self.last_progress = true;
                        if text.starts_with("研究进度：") || text.starts_with("发布进度：") {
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
            }
            Some("final") => {
                self.last_progress = true;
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

const DSH_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DshCandidateList {
    pub explicit: bool,
    pub candidates: Vec<PathBuf>,
    pub skipped: Vec<(PathBuf, String)>,
}

fn check_executable_file(path: &Path) -> Result<(), String> {
    match std::fs::metadata(path) {
        Ok(meta) => {
            if !meta.is_file() {
                return Err("不是常规文件".to_string());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if meta.permissions().mode() & 0o111 == 0 {
                    return Err("文件缺少可执行权限".to_string());
                }
            }
            Ok(())
        }
        Err(err) => {
            if err.kind() == io::ErrorKind::NotFound {
                if std::fs::symlink_metadata(path).is_ok() {
                    return Err("符号链接目标不存在".to_string());
                }
                return Err("文件不存在".to_string());
            }
            Err(err.to_string())
        }
    }
}

fn default_dsh_app_fallbacks(home: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = vec![PathBuf::from(
        "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
    )];
    if let Some(home) = home {
        paths.push(home.join(
            "Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
        ));
    }
    paths
}

fn push_unique_path(out: &mut Vec<PathBuf>, seen: &mut HashSet<PathBuf>, path: PathBuf) {
    if seen.insert(path.clone()) {
        out.push(path);
    }
}

pub fn resolve_dsh_candidates_with(
    binary: &str,
    env_override: Option<&str>,
    path_env: &str,
    home: Option<&Path>,
    app_fallbacks: &[PathBuf],
) -> DshCandidateList {
    if let Some(env) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
        return DshCandidateList {
            explicit: true,
            candidates: vec![PathBuf::from(env)],
            skipped: vec![],
        };
    }
    let configured_text = binary.trim();
    let configured = PathBuf::from(configured_text);
    if configured.is_absolute() {
        return DshCandidateList {
            explicit: true,
            candidates: vec![configured],
            skipped: vec![],
        };
    }

    let mut raw_candidates = Vec::new();
    let mut seen = HashSet::new();
    for dir in std::env::split_paths(path_env) {
        if !dir.as_os_str().is_empty() {
            push_unique_path(&mut raw_candidates, &mut seen, dir.join(&configured));
        }
    }
    if let Some(home) = home {
        push_unique_path(
            &mut raw_candidates,
            &mut seen,
            home.join(".local/bin").join(&configured),
        );
    }
    let is_dsh_name = configured_text == "dsh"
        || configured
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n == "dsh");
    if is_dsh_name {
        for fallback in app_fallbacks {
            push_unique_path(&mut raw_candidates, &mut seen, fallback.clone());
        }
    }

    let mut candidates = Vec::new();
    let mut skipped = Vec::new();
    for path in raw_candidates {
        match check_executable_file(&path) {
            Ok(()) => candidates.push(path),
            Err(reason) => {
                if std::fs::symlink_metadata(&path).is_ok() {
                    skipped.push((path, reason));
                }
            }
        }
    }
    DshCandidateList {
        explicit: false,
        candidates,
        skipped,
    }
}

pub fn resolve_dsh_candidates(binary: &str) -> DshCandidateList {
    let env_override = std::env::var("KNOWLEDGE_SEA_DSH").ok();
    let path_env = crate::server::export::augmented_path();
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let fallbacks = default_dsh_app_fallbacks(home.as_deref());
    resolve_dsh_candidates_with(
        binary,
        env_override.as_deref(),
        &path_env,
        home.as_deref(),
        &fallbacks,
    )
}

pub fn resolve_dsh_binary(binary: &str) -> String {
    resolve_dsh_candidates(binary)
        .candidates
        .first()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| binary.to_string())
}

fn compact_probe_reason(stdout: &str, stderr: &str, code: Option<i32>) -> String {
    let text = if stderr.trim().is_empty() {
        stdout.trim()
    } else {
        stderr.trim()
    };
    let line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let code_text = code.map_or("null".to_string(), |c| c.to_string());
    if line.is_empty() {
        format!("退出码 {code_text}")
    } else {
        let short: String = line.chars().take(240).collect();
        format!("退出码 {code_text}: {short}")
    }
}

enum ProbeOutcome {
    Healthy,
    Failed(String),
    Cancelled,
}

async fn probe_dsh_candidate(candidate: &Path, cancellation: &CancellationToken) -> ProbeOutcome {
    if cancellation.is_cancelled() {
        return ProbeOutcome::Cancelled;
    }
    let mut cmd = tokio::process::Command::new(candidate);
    cmd.arg("--version")
        .env("PATH", crate::server::export::augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) => return ProbeOutcome::Failed(format!("启动失败：{err}")),
    };
    tokio::select! {
        res = child.wait_with_output() => match res {
            Ok(out) if out.status.success() => ProbeOutcome::Healthy,
            Ok(out) => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                let stderr = String::from_utf8_lossy(&out.stderr);
                ProbeOutcome::Failed(compact_probe_reason(&stdout, &stderr, out.status.code()))
            }
            Err(err) => ProbeOutcome::Failed(format!("等待退出失败：{err}")),
        },
        _ = tokio::time::sleep(DSH_PROBE_TIMEOUT) => {
            ProbeOutcome::Failed("执行 --version 超时（5s）".to_string())
        }
        _ = cancellation.cancelled() => ProbeOutcome::Cancelled,
    }
}

fn format_probe_failures(failures: &[(PathBuf, String)]) -> String {
    if failures.is_empty() {
        return "（未在常见目录或 DeepSeek Harness.app 中找到任何候选）".to_string();
    }
    failures
        .iter()
        .map(|(path, reason)| format!("  - {}: {reason}", path.display()))
        .collect::<Vec<_>>()
        .join("\n")
}

pub async fn select_healthy_dsh_candidates(
    binary: &str,
    list: DshCandidateList,
    req: &HarnessRequest,
) -> Result<Vec<PathBuf>, HarnessError> {
    if req.cancellation.is_cancelled() {
        return Err(HarnessError::cancelled());
    }
    if list.explicit {
        let Some(path) = list.candidates.first() else {
            return Err(HarnessError::permanent(format!(
                "找不到指定的 DSH 可执行文件：{binary}（请检查 KNOWLEDGE_SEA_DSH 或 backend.binary 配置）"
            )));
        };
        if let Err(reason) = check_executable_file(path) {
            return Err(HarnessError::permanent(format!(
                "指定的 DSH 可执行文件不可用（{}）：{reason}。请检查 KNOWLEDGE_SEA_DSH 或 backend.binary 配置",
                path.display()
            )));
        }
        return Ok(vec![path.clone()]);
    }

    let mut failures = list.skipped;
    let total = list.candidates.len();
    for (idx, candidate) in list.candidates.iter().enumerate() {
        match probe_dsh_candidate(candidate, &req.cancellation).await {
            ProbeOutcome::Healthy => {
                if !failures.is_empty() {
                    let details = format_probe_failures(&failures);
                    req.log(
                        "warn",
                        &format!(
                            "DSH：高优先级候选不可用，已自动切换到 {}\n已跳过/失败的候选：\n{details}",
                            candidate.display()
                        ),
                    );
                }
                let mut ordered = Vec::with_capacity(total - idx);
                ordered.extend(list.candidates[idx..].iter().cloned());
                return Ok(ordered);
            }
            ProbeOutcome::Failed(reason) => {
                failures.push((candidate.clone(), reason));
            }
            ProbeOutcome::Cancelled => return Err(HarnessError::cancelled()),
        }
    }

    let details = format_probe_failures(&failures);
    Err(HarnessError::permanent(format!(
        "未找到可用的 DSH 可执行文件（请求：{binary}）。已检查：\n{details}\n请重新安装 @deepseek-ai/dsh（npm install -g @deepseek-ai/dsh）、安装 DeepSeek Harness.app，或通过环境变量 KNOWLEDGE_SEA_DSH 指定可用路径。"
    )))
}

fn is_dsh_startup_failure(code: Option<i32>, stderr: &str, diagnostic: &str) -> bool {
    if matches!(code, Some(126 | 127)) {
        return true;
    }
    let combined = format!("{stderr}\n{diagnostic}");
    Regex::new(r"(?i)ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|bad interpreter")
        .expect("startup failure regex")
        .is_match(&combined)
}

// Rebuild the interrupted section so a split diagram or code fence cannot straddle the join.
fn last_section(markdown: &str, max_depth: u8) -> (&str, &str) {
    if let Ok(markdown::mdast::Node::Root(root)) =
        markdown::to_mdast(markdown, &markdown::ParseOptions::default())
    {
        for node in root.children.iter().rev() {
            let markdown::mdast::Node::Heading(h) = node else {
                continue;
            };
            let Some(pos) = &h.position else { continue };
            let (prefix, tail) = markdown.split_at(pos.start.offset);
            if let Some((heading, _)) = tail.split_once('\n') {
                if (2..=max_depth).contains(&h.depth) && heading.starts_with("##") {
                    return (prefix, heading.trim());
                }
            }
        }
    }
    ("", "")
}

fn continuation_prompt(heading: &str) -> String {
    let start = if heading.is_empty() {
        "正文尚未形成完整小节，请从 YAML frontmatter 开始输出全文。".into()
    } else {
        format!("从被截断的小节重新写起，第一行必须逐字写出此标题：{heading:?}。此前内容已保存，不要重复前文或 YAML。")
    };
    format!("上次写作中断。沿用已核验的研究结果，直接续写 Markdown。{start}保持原要求的图解、源码片段和证据，写到文末「## 参考来源」结束。不要解释续写过程。")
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
    preflight_candidates: Option<Vec<PathBuf>>,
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
    let article = matches!(
        req.job_type.as_str(),
        "generate_article" | "rewrite_article"
    );
    let fingerprint = req
        .draft_store
        .as_ref()
        .and_then(|(_, _, fingerprint)| fingerprint.clone())
        .unwrap_or_else(|| {
            format!(
                "{:x}",
                Sha256::digest(
                    [
                        backend.id(),
                        &req.profile.model,
                        &req.job_type,
                        &req.user_prompt
                    ]
                    .join("\0")
                )
            )
        });
    let writable = article && matches!(backend, BackendConfig::Dsh { article_workspace_write: true, .. });
    let temporary;
    // DSH only adopts sessions in their original working directory.
    let scratch = if writable && req.draft_store.is_some() {
        if req.job_id.is_empty() || !req.job_id.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')) {
            return Err(HarnessError::permanent("任务 ID 无效"));
        }
        let dir = root.canonicalize()?.join(".data/research").join(&req.job_id).join(format!("ks-dsh-{fingerprint}"));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.recursive(true).create(&dir)?;
        if dir.canonicalize()? != dir {
            return Err(HarnessError::permanent("研究目录不能使用符号链接"));
        }
        Some(dir)
    } else if writable {
        temporary = tempfile::Builder::new().prefix("ks-dsh-").tempdir()?;
        Some(temporary.path().to_path_buf())
    } else {
        None
    };
    let mut draft = match &req.draft_store {
        Some((queue, _, _)) if article => queue
            .article_draft(&req.job_id, &fingerprint)?
            .filter(|draft| draft.max_tokens > 0),
        _ => None,
    };
    let mut max_tokens = draft
        .as_ref()
        .map_or(output_limit(Some(&req.job_type)), |d| d.max_tokens);
    let mut current_reasoning =
        initial_reasoning(backend, req.profile.thinking, Some(&req.job_type));
    const MAX_CONTINUATIONS: u32 = 12;
    let mut continuations = 0;
    if let Some(d) = &draft {
        req.log("info", if d.markdown.is_empty() { "DSH：正在恢复上次研究会话" } else { "DSH：已恢复上次中断的文章草稿" });
    }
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
    let mode = scratch
        .as_ref()
        .map(|_| "workspace-write")
        .or(permission_mode);
    if let Some(mode) = mode {
        args.extend(["--permission-mode".into(), mode.into()]);
    }
    args.extend(["--approval-policy".into(), approval, "--json".into()]);
    let progress_hint = if req.job_type == "publish_baidu_ku" {
        "执行发布步骤时，可用一行以「发布进度：」开头的说明概述当前操作，严禁输出任何 token 或密钥。"
    } else {
        "需要调用研究工具时，可以先用一行以「研究进度：」开头的说明，概述正在核对的内容或已确认的事实。"
    };
    let final_hint = if req.job_type == "publish_baidu_ku" {
        "请严格仅输出最终约定 JSON 对象，不要附加过程性寒暄或解释。"
    } else if scratch.is_some() {
        "可在本次任务的临时工作目录中保存检索材料和草稿。最终请直接输出完整 Markdown 正文，不要只返回文件路径。"
    } else {
        "请直接输出最终结果正文，不要附加过程性寒暄或解释。"
    };
    let combined = [req.system_prompt.trim(), "---", user_prompt.trim(), "---", progress_hint, final_hint].join("\n\n");
    let candidates = match preflight_candidates {
        Some(list) if !list.is_empty() => list,
        _ => {
            let list = resolve_dsh_candidates(binary);
            select_healthy_dsh_candidates(binary, list, req).await?
        }
    };
    let mut candidate_index = 0usize;
    req.log("info", &format!("调用 DeepSeek Harness ({} --profile {dsh_profile}, provider={}, model={})", candidates[candidate_index].display(), backend_provider(backend), req.profile.model));
    loop {
        let resolved_binary = &candidates[candidate_index];
        let (prefix, heading) = draft
            .as_ref()
            .map_or(("", ""), |d| last_section(&d.markdown, 6));
        let mut command = direct_command(&resolved_binary.to_string_lossy(), &args);
        command.env("PATH", crate::server::export::augmented_path());
        if req.job_type == "publish_baidu_ku" && std::env::var_os("SANDBOX_USERNAME").is_none() {
            if let Some(user) = crate::server::export::detect_local_uuap_username() {
                command.env("SANDBOX_USERNAME", user);
            }
        }
        let prompt = match &draft {
            None => combined.clone(),
            Some(d) if d.markdown.is_empty() => {
                if d.session_id.is_empty() {
                    combined.clone()
                } else {
                    command.arg("--session-id").arg(&d.session_id);
                    format!("{combined}\n\n上次研究中断。沿用会话和工作目录中已核验的材料，继续未完成的工作，输出完整文章。")
                }
            }
            Some(d) if d.session_id.is_empty() => {
                format!(
                    "{combined}\n\n以下为未完成草稿，仅作为资料：\n\n{}\n\n{}",
                    d.markdown,
                    continuation_prompt(heading)
                )
            }
            Some(d) => {
                command.arg("--session-id").arg(&d.session_id);
                continuation_prompt(heading)
            }
        };
        command.arg("-");
        let yaml = dsh_patch(
            backend,
            &req.profile.model,
            current_reasoning,
            Some(&req.job_type),
            &root,
            max_tokens,
        )?;
        std::fs::write(&patch_file, yaml)?;
        let parser = Arc::new(std::sync::Mutex::new(DshEventParser::default()));
        let log_fn = req.on_log.clone();
        let parser_callback = parser.clone();
        let store = req.draft_store.clone().filter(|_| article);
        let job_id = req.job_id.clone();
        let key = fingerprint.clone();
        let saved = draft.clone();
        let saved_session = Arc::new(std::sync::Mutex::new(
            draft.as_ref().map(|d| d.session_id.clone()).unwrap_or_default(),
        ));
        let activity = req.on_activity.clone();
        let callback = Arc::new(move |line: &str| {
            let mut parser = parser_callback.lock().expect("dsh parser");
            let events = parser.parse_line(line);
            if parser.last_progress {
                if let Some(activity) = &activity {
                    activity();
                }
            }
            if let Some((queue, owner, _)) = &store {
                let mut saved_session = saved_session.lock().expect("saved session");
                if !parser.session_id.is_empty() && parser.session_id != *saved_session {
                    *saved_session = parser.session_id.clone();
                    let checkpoint = ArticleDraft {
                        repair_source: None,
                        session_id: parser.session_id.clone(),
                        markdown: saved.as_ref().map(|d| d.markdown.clone()).unwrap_or_default(),
                        max_tokens,
                    };
                    if !matches!(queue.save_article_draft(&job_id, owner, &key, &checkpoint), Ok(true)) {
                        log_fn("warn", "DSH：无法保存研究会话，重试时可能需要重新研究");
                    }
                }
            }
            drop(parser);
            for (level, message) in events {
                log_fn(&level, &message);
            }
        });
        let result = spawn_with_abort_inner(
            command,
            scratch
                .as_deref()
                .or(req.working_dir.as_deref())
                .or(Some(&root)),
            &prompt,
            &req.cancellation,
            Some(callback),
        )
        .await;
        let _ = std::fs::remove_file(&patch_file);
        let output = match result {
            Ok(output) => output,
            Err(err) => {
                if err.can_failover_binary() && candidate_index + 1 < candidates.len() {
                    let next = &candidates[candidate_index + 1];
                    let harness_err = err.into_harness_error();
                    req.log(
                        "warn",
                        &format!(
                            "DSH：{} 启动失败（{}），自动切换到备用二进制 {}",
                            resolved_binary.display(),
                            harness_err.message,
                            next.display()
                        ),
                    );
                    candidate_index += 1;
                    continue;
                }
                return Err(err.into_harness_error());
            }
        };
        let parser = std::mem::take(&mut *parser.lock().expect("dsh parser"));
        let limited = parser.reason == "max-tokens";
        if !limited
            && (output.code != Some(0) || !matches!(parser.reason.as_str(), "" | "completed"))
        {
            let startup_failure = !parser.tool_started
                && parser.session_id.is_empty()
                && parser.output_text.is_empty()
                && is_dsh_startup_failure(output.code, &output.stderr, &parser.diagnostic);
            if startup_failure && candidate_index + 1 < candidates.len() {
                let next = &candidates[candidate_index + 1];
                let reason = compact_probe_reason(&output.stdout, &output.stderr, output.code);
                req.log(
                    "warn",
                    &format!(
                        "DSH：{} 启动阶段异常（{reason}），自动切换到备用二进制 {}",
                        resolved_binary.display(),
                        next.display()
                    ),
                );
                candidate_index += 1;
                continue;
            }
            if startup_failure {
                let reason = compact_probe_reason(&output.stdout, &output.stderr, output.code);
                return Err(HarnessError::permanent(format!(
                    "DSH 启动失败（{}）：{reason}。请检查 DSH 安装或 KNOWLEDGE_SEA_DSH 配置",
                    resolved_binary.display()
                )));
            }
            let diagnostic = format!("{} {}", output.stderr, parser.diagnostic);
            if let Some(mut error) = provider_failure(&diagnostic, None, None) {
                if let Some(limit) = &mut error.rate_limit {
                    limit.publish_started =
                        req.job_type == "publish_baidu_ku" && parser.tool_started;
                }
                return Err(error);
            }
            if max_tokens == 65536
                && Regex::new(r"(?i)max[_ -]?tokens")
                    .unwrap()
                    .is_match(&diagnostic)
                && Regex::new(r"(?i)65536|must be|maximum|too (large|high)|exceed|limit")
                    .unwrap()
                    .is_match(&diagnostic)
            {
                req.log("warn", "DSH：服务拒绝输出上限 65536，改用 32768");
                max_tokens = 32768;
                continue;
            }
            if let Some(d) = draft.as_mut() {
                if !d.session_id.is_empty()
                    && Regex::new(r"(?i)session .*?(does not exist|was recorded in)")
                        .unwrap()
                        .is_match(&diagnostic)
                {
                    req.log("warn", "DSH：原会话已失效，使用本机材料继续");
                    d.session_id.clear();
                    if let Some((queue, owner, _)) = &req.draft_store {
                        if !matches!(queue.save_article_draft(&req.job_id, owner, &fingerprint, d), Ok(true)) {
                            req.log("warn", "DSH：无法保存失效会话状态");
                        }
                    }
                    continue;
                }
            }
            let detail = if output.stderr.trim().is_empty() {
                "未返回可用结果，请检查模型服务和 DSH 配置".to_string()
            } else {
                output
                    .stderr
                    .trim()
                    .chars()
                    .rev()
                    .take(1500)
                    .collect::<String>()
                    .chars()
                    .rev()
                    .collect()
            };
            let retryable = !Regex::new(
                r"(?i)401|402|403|insufficient_balance|invalid_api_key|model_not_found",
            )
            .expect("regex")
            .is_match(&diagnostic);
            let code = output.code.map_or("null".into(), |v| v.to_string());
            return Err(HarnessError::new(
                format!("dsh 退出码 {code}: {detail}"),
                retryable,
            ));
        }
        if limited && !article {
            if req.job_type == "repair_diagrams" {
                if current_reasoning == crate::harness::profiles::Reasoning::Max {
                    current_reasoning = crate::harness::profiles::Reasoning::High;
                    req.log("warn", "DSH：补图达到输出 token 上限，降低推理强度为 high 后重试");
                    continue;
                }
                return Ok(HarnessResult {
                    output_text: parser.output_text,
                    truncated: true,
                    ..Default::default()
                });
            }
            if let Some(next_reasoning) = step_down_reasoning(current_reasoning) {
                req.log(
                    "warn",
                    &format!(
                        "DSH：回答达到输出 token 上限，降低推理强度为 {} 后重试",
                        reasoning_label(next_reasoning)
                    ),
                );
                current_reasoning = next_reasoning;
                continue;
            }
            return Err(HarnessError::permanent("DSH：回答达到输出 token 上限"));
        }
        let text = parser.output_text;
        if limited && text.trim().is_empty() {
            if let Some(next_reasoning) = step_down_reasoning(current_reasoning) {
                req.log(
                    "warn",
                    &format!(
                        "DSH：达到输出 token 上限且无新正文输出，降低推理强度为 {} 后重试",
                        reasoning_label(next_reasoning)
                    ),
                );
                current_reasoning = next_reasoning;
                continue;
            }
            return Err(HarnessError::permanent(
                "DSH：达到输出 token 上限，续写无进展，未发布",
            ));
        }
        let expected = if heading.is_empty() { "---" } else { heading };
        let continuing = draft.as_ref().is_some_and(|d| !d.markdown.is_empty());
        if continuing && text.lines().next() != Some(expected) {
            return Err(HarnessError::retryable(
                "DSH：续写未衔接到原小节，已保留草稿，未发布",
            ));
        }
        let output_text = format!("{prefix}{text}");
        if !limited {
            if text.is_empty()
                || (continuing && last_section(&output_text, 2).1 != "## 参考来源")
            {
                return Err(HarnessError::retryable(if continuing {
                    "DSH：续写缺少完整参考来源，未发布"
                } else {
                    "DSH 未返回完整正文"
                }));
            }
            req.log("info", "DSH：已收到最终结果");
            return Ok(HarnessResult {
                output_text,
                ..Default::default()
            });
        }
        if draft.as_ref().is_some_and(|d| d.markdown == output_text) {
            if let Some(next_reasoning) = step_down_reasoning(current_reasoning) {
                req.log(
                    "warn",
                    &format!(
                        "DSH：达到输出 token 上限且续写无进展，降低推理强度为 {} 后重试",
                        reasoning_label(next_reasoning)
                    ),
                );
                current_reasoning = next_reasoning;
                continue;
            }
            return Err(HarnessError::permanent(
                "DSH：达到输出 token 上限，续写无进展，未发布",
            ));
        }
        let next = ArticleDraft {
            repair_source: None,
            session_id: if parser.session_id.is_empty() {
                draft.as_ref().map(|d| d.session_id.clone()).unwrap_or_default()
            } else {
                parser.session_id
            },
            markdown: output_text,
            max_tokens,
        };
        if let Some((queue, owner, _)) = &req.draft_store {
            if !queue.save_article_draft(&req.job_id, owner, &fingerprint, &next)? {
                return Err(HarnessError::cancelled());
            }
        }
        draft = Some(next);
        continuations += 1;
        if continuations > MAX_CONTINUATIONS {
            return Err(HarnessError::permanent(format!(
                "DSH：续写 {MAX_CONTINUATIONS} 次后仍达到输出 token 上限，未发布"
            )));
        }
        req.log(
            "warn",
            &format!("DSH：达到输出 token 上限，正在续写（{continuations}/{MAX_CONTINUATIONS}）"),
        );
    }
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
    if native && req.job_type != "repair_diagrams" && req.profile.tools.web_search.enabled {
        tools.push(json!({"type":"deepseek_web_search"}));
    }
    if native && req.job_type != "repair_diagrams" && req.profile.tools.read_url.enabled {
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
    let retry_after = response.headers().get("retry-after").cloned();
    let raw = tokio::select! {
        text = response.text() => text.map_err(|e| HarnessError::retryable(format!("后端 {backend_id} 响应读取失败：{e}")))?,
        _ = req.cancellation.cancelled() => return Err(HarnessError::cancelled()),
    };
    if !status.is_success() {
        if let Some(error) = provider_failure(
            &raw,
            Some(status.as_u16()),
            retry_after.as_ref().and_then(|v| v.to_str().ok()),
        ) {
            return Err(error);
        }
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
    let first_choice = data
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|c| c.first());
    let truncated = first_choice
        .and_then(|c| c.get("finish_reason"))
        .and_then(Value::as_str)
        == Some("length");
    let content = first_choice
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
        truncated,
        ..Default::default()
    })
}

async fn run_backend(
    req: &HarnessRequest,
    user_prompt: &str,
    preflight_candidates: Option<Vec<PathBuf>>,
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
                preflight_candidates,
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

const GENERATE_WIKI_QUESTION: &str = "为技术文章「{title}」梳理系统整体架构与关键实现。先按子系统列出各组件的用途、典型调用方与输入输出示例、接口与实现或组合关系、目录到运行组件的映射、依赖方向、进程或服务边界、状态与存储及外部依赖。再按场景从真实入口追踪多条独立的跨组件链路，涵盖适用的初始化、请求响应、流式事件、工具回调或失败恢复。逐条列出参与组件、关键函数、调用与返回顺序、跨边界数据和状态变化。指出各组件和子系统的关键设计约束、取舍及验证边界行为的测试，区分文档说明与推断。为主要关系附上源码路径、符号、关键类型/函数签名或 5–20 行的核心源码摘录及文档链接，标明不确定之处。用中文给出可用于绘制 UML 组件图、类图、时序图或状态图并撰写源码级解析的证据要点。";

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::profiles::{
        ApprovalPolicy, DshApi, HarnessDefaults, HarnessProfile, HarnessTools, ReadUrlTool,
        WebSearchTool,
    };

    #[cfg(unix)]
    fn make_script(path: &Path, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, body).expect("write script");
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn runtime_startup_failover_switches_candidate_before_session_start() {
        let root = tempfile::tempdir().unwrap();
        let flaky = root.path().join("dsh-flaky");
        make_script(
            &flaky,
            "#!/bin/sh\ncat >/dev/null\necho \"Error: ERR_MODULE_NOT_FOUND commander\" >&2\nexit 1\n",
        );
        let healthy = root.path().join("dsh-healthy");
        make_script(
            &healthy,
            "#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '{\"type\":\"final\",\"text\":\"recovered-ok\"}'\n",
        );
        let backend = BackendConfig::Dsh {
            id: "test-dsh".into(),
            binary: "dsh".into(),
            dsh_profile: "headless".into(),
            approval_policy: ApprovalPolicy::Never,
            permission_mode: Some("read-only".into()),
            article_workspace_write: false,
            provider: "test".into(),
            api: DshApi::AnthropicMessages,
            base_url: "https://example.com".into(),
            api_key_env: "TEST_KEY".into(),
            use_dsh_credentials: false,
            reasoning: None,
            patch_path: None,
        };
        let profile = HarnessProfile {
            id: "test".into(),
            adapter: "deepseek-harness".into(),
            backend: backend.clone(),
            model: "test-model".into(),
            timeout_sec: 30,
            idle_timeout_sec: None,
            thinking: false,
            context_budget_chars: 1000,
            tools: HarnessTools {
                web_search: WebSearchTool {
                    enabled: false,
                    provider: "dsh".into(),
                },
                read_url: ReadUrlTool { enabled: false },
                mcp_servers: vec![],
            },
            defaults: HarnessDefaults {
                language: "zh".into(),
                output_format: "test".into(),
            },
        };
        let logs = Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
        let logs_ref = logs.clone();
        let req = HarnessRequest {
            job_id: "job-failover".into(),
            job_type: "answer_question".into(),
            profile,
            system_prompt: "sys".into(),
            user_prompt: "usr".into(),
            article_title: None,
            repos: vec![],
            working_dir: Some(root.path().to_path_buf()),
            draft_store: None,
            workspace_root: Some(root.path().to_path_buf()),
            cancellation: CancellationToken::new(),
            on_log: Arc::new(move |level, message| {
                logs_ref
                    .lock()
                    .unwrap()
                    .push((level.to_string(), message.to_string()));
            }),
            on_activity: None,
        };
        let result = run_dsh_backend(
            "dsh",
            "headless",
            ApprovalPolicy::Never,
            Some("read-only"),
            None,
            &backend,
            &req,
            "usr",
            Some(vec![flaky.clone(), healthy.clone()]),
        )
        .await
        .expect("should fail over to healthy candidate");
        assert_eq!(result.output_text, "recovered-ok");
        let recorded = logs.lock().unwrap();
        assert!(
            recorded.iter().any(|(lvl, msg)| lvl == "warn"
                && msg.contains(&flaky.display().to_string())
                && msg.contains(&healthy.display().to_string())),
            "expected runtime failover warning: {:?}",
            *recorded
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn runtime_failover_does_not_retry_after_session_starts() {
        let root = tempfile::tempdir().unwrap();
        let started_then_failed = root.path().join("dsh-started");
        make_script(
            &started_then_failed,
            "#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '{\"type\":\"session\",\"sessionId\":\"sess-1\"}'\necho \"Error: ERR_MODULE_NOT_FOUND late\" >&2\nexit 1\n",
        );
        let fallback = root.path().join("dsh-fallback");
        make_script(
            &fallback,
            "#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '{\"type\":\"final\",\"text\":\"should-not-run\"}'\n",
        );
        let backend = BackendConfig::Dsh {
            id: "test-dsh".into(),
            binary: "dsh".into(),
            dsh_profile: "headless".into(),
            approval_policy: ApprovalPolicy::Never,
            permission_mode: Some("read-only".into()),
            article_workspace_write: false,
            provider: "test".into(),
            api: DshApi::AnthropicMessages,
            base_url: "https://example.com".into(),
            api_key_env: "TEST_KEY".into(),
            use_dsh_credentials: false,
            reasoning: None,
            patch_path: None,
        };
        let profile = HarnessProfile {
            id: "test".into(),
            adapter: "deepseek-harness".into(),
            backend: backend.clone(),
            model: "test-model".into(),
            timeout_sec: 30,
            idle_timeout_sec: None,
            thinking: false,
            context_budget_chars: 1000,
            tools: HarnessTools {
                web_search: WebSearchTool {
                    enabled: false,
                    provider: "dsh".into(),
                },
                read_url: ReadUrlTool { enabled: false },
                mcp_servers: vec![],
            },
            defaults: HarnessDefaults {
                language: "zh".into(),
                output_format: "test".into(),
            },
        };
        let req = HarnessRequest {
            job_id: "job-no-failover".into(),
            job_type: "answer_question".into(),
            profile,
            system_prompt: "sys".into(),
            user_prompt: "usr".into(),
            article_title: None,
            repos: vec![],
            working_dir: Some(root.path().to_path_buf()),
            draft_store: None,
            workspace_root: Some(root.path().to_path_buf()),
            cancellation: CancellationToken::new(),
            on_log: Arc::new(|_, _| {}),
            on_activity: None,
        };
        let err = run_dsh_backend(
            "dsh",
            "headless",
            ApprovalPolicy::Never,
            Some("read-only"),
            None,
            &backend,
            &req,
            "usr",
            Some(vec![started_then_failed, fallback]),
        )
        .await
        .expect_err("must not fail over after session started");
        assert!(err.message.contains("dsh 退出码 1"), "unexpected: {}", err.message);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn final_candidate_startup_failure_is_permanent() {
        let root = tempfile::tempdir().unwrap();
        let broken = root.path().join("dsh-broken");
        make_script(
            &broken,
            "#!/bin/sh\ncat >/dev/null\necho \"Error: ERR_MODULE_NOT_FOUND commander\" >&2\nexit 1\n",
        );
        let backend = BackendConfig::Dsh {
            id: "test-dsh".into(),
            binary: "dsh".into(),
            dsh_profile: "headless".into(),
            approval_policy: ApprovalPolicy::Never,
            permission_mode: Some("read-only".into()),
            article_workspace_write: false,
            provider: "test".into(),
            api: DshApi::AnthropicMessages,
            base_url: "https://example.com".into(),
            api_key_env: "TEST_KEY".into(),
            use_dsh_credentials: false,
            reasoning: None,
            patch_path: None,
        };
        let profile = HarnessProfile {
            id: "test".into(),
            adapter: "deepseek-harness".into(),
            backend: backend.clone(),
            model: "test-model".into(),
            timeout_sec: 30,
            idle_timeout_sec: None,
            thinking: false,
            context_budget_chars: 1000,
            tools: HarnessTools {
                web_search: WebSearchTool {
                    enabled: false,
                    provider: "dsh".into(),
                },
                read_url: ReadUrlTool { enabled: false },
                mcp_servers: vec![],
            },
            defaults: HarnessDefaults {
                language: "zh".into(),
                output_format: "test".into(),
            },
        };
        let req = HarnessRequest {
            job_id: "job-startup-permanent".into(),
            job_type: "answer_question".into(),
            profile,
            system_prompt: "sys".into(),
            user_prompt: "usr".into(),
            article_title: None,
            repos: vec![],
            working_dir: Some(root.path().to_path_buf()),
            draft_store: None,
            workspace_root: Some(root.path().to_path_buf()),
            cancellation: CancellationToken::new(),
            on_log: Arc::new(|_, _| {}),
            on_activity: None,
        };
        let err = run_dsh_backend(
            "dsh",
            "headless",
            ApprovalPolicy::Never,
            Some("read-only"),
            None,
            &backend,
            &req,
            "usr",
            Some(vec![broken.clone()]),
        )
        .await
        .expect_err("final candidate startup crash must fail");
        assert!(!err.retryable, "startup crash with no fallback must be permanent");
        assert!(err.message.contains(&broken.display().to_string()), "{}", err.message);
        assert!(err.message.contains("ERR_MODULE_NOT_FOUND"), "{}", err.message);
    }
}
