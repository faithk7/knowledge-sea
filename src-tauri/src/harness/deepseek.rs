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
    if matches!(job_type, Some("generate_article" | "rewrite_article")) {
        65536
    } else {
        32768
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
        thinking,
        job_type,
        workspace_root,
        output_limit(job_type),
    )
}

fn dsh_patch(
    backend: &BackendConfig,
    model: &str,
    thinking: bool,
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
    let resolved_binary = resolve_dsh_binary(binary);
    req.log("info", &format!("调用 DeepSeek Harness ({resolved_binary} --profile {dsh_profile}, provider={}, model={})", backend_provider(backend), req.profile.model));
    loop {
        let (prefix, heading) = draft
            .as_ref()
            .map_or(("", ""), |d| last_section(&d.markdown, 6));
        let mut command = direct_command(&resolved_binary, &args);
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
            req.profile.thinking,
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
        let result = spawn_with_abort(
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
        let output = result?;
        let parser = std::mem::take(&mut *parser.lock().expect("dsh parser"));
        let limited = parser.reason == "max-tokens";
        if !limited
            && (output.code != Some(0) || !matches!(parser.reason.as_str(), "" | "completed"))
        {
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
            return Err(HarnessError::permanent("DSH：回答达到输出 token 上限"));
        }
        let text = parser.output_text;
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
