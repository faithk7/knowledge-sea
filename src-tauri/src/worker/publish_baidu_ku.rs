use super::{io_err, prepare_staging, staging_dir, JobContext};
use crate::harness::HarnessError;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishPayload {
    pub slug: String,
    pub mode: String,
    pub doc_id: Option<String>,
    pub title: Option<String>,
    pub repo_id: Option<String>,
    pub parent_doc_id: Option<String>,
    pub username: Option<String>,
    pub notes: Option<Vec<Value>>,
    pub note_ids: Option<Vec<String>>,
    pub include_notes: Option<bool>,
    pub include_replies: Option<bool>,
    pub confirm_diagram_overwrite: Option<bool>,
    pub reuse_existing_images: Option<bool>,
    pub ku_bin_path: Option<String>,
}

pub fn validate_payload(value: &Value) -> Result<PublishPayload, HarnessError> {
    let payload: PublishPayload = serde_json::from_value(value.clone())
        .map_err(|e| HarnessError::permanent(format!("任务 payload 无效：{e}")))?;
    if payload.slug.trim().is_empty() {
        return Err(HarnessError::permanent("任务 payload 无效：缺少 slug"));
    }
    if payload.mode != "update" && payload.mode != "create" {
        return Err(HarnessError::permanent("mode 必须是 update 或 create"));
    }
    if payload.mode == "update" && payload.doc_id.as_deref().unwrap_or("").trim().is_empty() {
        return Err(HarnessError::permanent("更新发布缺少 docId"));
    }
    if payload.mode == "create" && payload.title.as_deref().unwrap_or("").trim().is_empty() {
        return Err(HarnessError::permanent("创建发布缺少标题"));
    }
    Ok(payload)
}

fn settings_default(settings: &std::collections::HashMap<String, String>, key: &str, current: &mut Option<String>) {
    if current.as_deref().unwrap_or("").trim().is_empty() {
        if let Some(value) = settings.get(key).filter(|value| !value.trim().is_empty()) {
            *current = Some(value.clone());
        }
    }
}

fn resolve_ku_bin(settings: &std::collections::HashMap<String, String>, explicit: Option<&str>) -> PathBuf {
    if let Some(path) = explicit.filter(|path| !path.trim().is_empty()) {
        return PathBuf::from(path);
    }
    if let Ok(path) = std::env::var("KU_BIN_PATH") {
        if !path.trim().is_empty() { return PathBuf::from(path); }
    }
    if let Ok(path) = std::env::var("KU_BIN") {
        if !path.trim().is_empty() { return PathBuf::from(path); }
    }
    if let Some(path) = settings.get("kuBinPath").filter(|path| !path.trim().is_empty()) {
        return PathBuf::from(path);
    }
    PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".agents/skills/ku-doc-manage/bin/ku")
}

fn quote_text(note: &Value) -> Option<String> {
    note.get("quoteRaw").and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty()).map(str::to_string)
        .or_else(|| note.get("quoteExact").and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty()).map(str::to_string))
}

fn append_note_markdown(parts: &mut Vec<String>, index: usize, note: &Value, include_replies: bool) {
    let kind = if note.get("kind").and_then(Value::as_str) == Some("question") { "问答" } else { "笔记" };
    let unresolved = note.get("status").and_then(Value::as_str).is_some_and(|status| status != "resolved");
    parts.push(format!("### {kind} {}{}", index + 1, if unresolved { "（未解决）" } else { "" }));
    parts.push(String::new());
    if let Some(quote) = quote_text(note) {
        let raw = note.get("quoteRaw").and_then(Value::as_str).map(str::trim).is_some_and(|v| !v.is_empty());
        let lang = note.get("snippetLanguage").and_then(Value::as_str).unwrap_or("");
        if raw && !lang.is_empty() {
            parts.push(format!("```{lang}\n{quote}\n```"));
        } else {
            parts.push(format!("> {quote}"));
        }
        parts.push(String::new());
    }
    parts.push(note.get("body").and_then(Value::as_str).unwrap_or("").trim().to_string());
    parts.push(String::new());
    if include_replies {
        if let Some(replies) = note.get("replies").and_then(Value::as_array) {
            for reply in replies {
                if reply.get("author").and_then(Value::as_str) != Some("assistant") { continue; }
                parts.push("**助手回复**".to_string());
                parts.push(String::new());
                parts.push(reply.get("body").and_then(Value::as_str).unwrap_or("").trim().to_string());
                parts.push(String::new());
            }
        }
    }
}

fn compose_notes(markdown: &str, notes: &[Value], include_replies: bool) -> String {
    if notes.is_empty() { return markdown.to_string(); }
    let mut parts = vec![markdown.trim_end().to_string(), String::new(), "## 附：笔记与问答".to_string(), String::new()];
    for (index, note) in notes.iter().enumerate() {
        append_note_markdown(&mut parts, index, note, include_replies);
    }
    format!("{}\n", parts.join("\n").trim_end())
}

fn copy_dir_recursive(source: &Path, target: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(target)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let path = entry.path();
        let dest = target.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_recursive(&path, &dest)?;
        } else if entry.file_type()?.is_file() {
            std::fs::copy(&path, &dest)?;
        }
    }
    Ok(())
}

fn json_object(stdout: &str) -> Option<Value> {
    let start = stdout.find('{')?;
    serde_json::from_str(&stdout[start..]).ok()
}

fn auth_failure(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("401") || lower.contains("403") || lower.contains("unauthorized") || lower.contains("forbidden") || text.contains("认证") || text.contains("鉴权")
}

async fn command_output(program: &str, args: &[String], ctx: &JobContext) -> Result<(bool, String, String), HarnessError> {
    if ctx.cancellation.is_cancelled() {
        return Err(HarnessError::cancelled());
    }
    // shortcut: create/query are short-lived; the long-running publish bridge is cancellable.
    let output = std::process::Command::new(program)
        .args(args)
        .output()
        .map_err(|e| io_err(&format!("启动 {program} 失败"), e))?;
    Ok((output.status.success(), String::from_utf8_lossy(&output.stdout).to_string(), String::from_utf8_lossy(&output.stderr).to_string()))
}

async fn create_doc(ku_bin: &Path, payload: &PublishPayload, ctx: &JobContext) -> Result<(String, Option<String>), HarnessError> {
    let mut args = vec![
        ku_bin.to_string_lossy().to_string(),
        "create-doc".to_string(),
        "--create-mode=empty".to_string(),
        "--title".to_string(),
        payload.title.clone().unwrap_or_default(),
    ];
    if let Some(repo) = payload.repo_id.as_deref().filter(|v| !v.is_empty()) {
        args.push("--repo-id".to_string()); args.push(repo.to_string());
    }
    if let Some(parent) = payload.parent_doc_id.as_deref().filter(|v| !v.is_empty()) {
        args.push("--parent-doc-id".to_string()); args.push(parent.to_string());
    }
    let (ok, stdout, stderr) = command_output("bash", &args, ctx).await?;
    let text = format!("{stdout}\n{stderr}");
    if !ok {
        if auth_failure(&text) {
            return Err(HarnessError::permanent("知识库认证失败（401/403）。请通过 ugate-auth 重新登录后重试。"));
        }
        return Err(HarnessError::retryable(format!("创建知识库文档失败：{}", &text[text.len().saturating_sub(500)..])));
    }
    let parsed = json_object(&stdout).ok_or_else(|| HarnessError::retryable("创建知识库文档失败：返回不是 JSON"))?;
    let result = parsed.get("result").cloned().unwrap_or(Value::Null);
    let doc_id = result.get("docGuid").or_else(|| result.get("docId")).and_then(Value::as_str).unwrap_or("").to_string();
    if doc_id.is_empty() {
        return Err(HarnessError::retryable("创建知识库文档失败：返回中缺少 docGuid"));
    }
    Ok((doc_id, result.get("url").and_then(Value::as_str).map(str::to_string)))
}

async fn remote_diagram_count(ku_bin: &Path, doc_id: &str, ctx: &JobContext) -> Result<usize, HarnessError> {
    let args = vec![ku_bin.to_string_lossy().to_string(), "query-content".to_string(), "--doc-id".to_string(), doc_id.to_string(), "--protocol".to_string(), "json".to_string()];
    let (ok, stdout, _) = command_output("bash", &args, ctx).await?;
    if !ok { return Ok(0); }
    Ok(regex::Regex::new(r#""type"\s*:\s*"diagram""#).expect("diagram regex").find_iter(&stdout).count())
}

async fn run_bridge(args: Vec<String>, ctx: &JobContext) -> Result<Value, HarnessError> {
    let mut command = Command::new("python3");
    command
        .args(&args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    unsafe {
        command.pre_exec(|| {
            if libc::setpgid(0, 0) != 0 { return Err(std::io::Error::last_os_error()); }
            Ok(())
        });
    }
    let mut child = command.spawn()
        .map_err(|e| io_err("启动 Ku 发布桥接失败", e))?;
    let stdout = child.stdout.take().expect("stdout pipe");
    let stderr = child.stderr.take().expect("stderr pipe");
    let final_event = Arc::new(Mutex::new(Value::Null));
    let final_event2 = final_event.clone();
    let queue = ctx.queue.clone();
    let job_id = ctx.job.id.clone();
    let reader = tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if line.trim().is_empty() { continue; }
            if let Ok(event) = serde_json::from_str::<Value>(&line) {
                if event.get("type").and_then(Value::as_str) == Some("progress") {
                    let stage = event.get("stage").and_then(Value::as_str).unwrap_or("ku");
                    let message = event.get("message").and_then(Value::as_str).unwrap_or("");
                    let _ = queue.append_job_log(&job_id, "info", &format!("[{stage}] {message}"));
                } else if event.get("type").and_then(Value::as_str) == Some("result") {
                    *final_event2.lock().expect("final event") = event;
                }
            } else {
                let _ = queue.append_job_log(&job_id, "info", &line);
            }
        }
    });
    let stderr_reader = tokio::spawn(async move {
        let mut out = String::new();
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            out.push_str(&line); out.push('\n');
        }
        out
    });
    let child_pid = child.id();
    let wait = child.wait();
    tokio::pin!(wait);
    let status = tokio::select! {
        status = &mut wait => status.map_err(|e| io_err("等待 Ku 发布桥接失败", e))?,
        _ = ctx.cancellation.cancelled() => {
            ctx.log("warn", "收到取消请求，正在终止 Ku 发布子进程；若覆盖发布已开始，远端文档可能已被更新");
            if let Some(pid) = child_pid {
                #[cfg(unix)]
                unsafe {
                    let pid = pid as i32;
                    let _ = libc::kill(-pid, libc::SIGTERM);
                    tokio::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                        let _ = libc::kill(-pid, libc::SIGKILL);
                    });
                }
                #[cfg(not(unix))]
                let _ = std::process::Command::new("kill").arg(pid.to_string()).spawn();
            }
            let _ = reader.await;
            let _ = stderr_reader.await;
            return Err(HarnessError::cancelled());
        }
    };
    let _ = reader.await;
    let stderr = stderr_reader.await.unwrap_or_default();
    let final_event = final_event.lock().expect("final event").clone();
    if !status.success() || final_event.get("ok").and_then(Value::as_bool) != Some(true) {
        let error = final_event.get("error").and_then(Value::as_str).unwrap_or(&stderr).to_string();
        if auth_failure(&error) {
            return Err(HarnessError::permanent("知识库认证失败（401/403）。请通过 ugate-auth 重新登录后重试。"));
        }
        return Err(HarnessError::retryable(if error.trim().is_empty() { "Ku 发布桥接失败".to_string() } else { error }));
    }
    Ok(final_event)
}

pub async fn execute(ctx: &JobContext, payload: &PublishPayload) -> Result<Value, HarnessError> {
    let mut payload = payload.clone();
    let settings = ctx.state.get_publish_settings().map_err(HarnessError::from)?;
    settings_default(&settings, "uuapUsername", &mut payload.username);
    settings_default(&settings, "kuRepoId", &mut payload.repo_id);
    settings_default(&settings, "kuParentDocId", &mut payload.parent_doc_id);
    let ku_bin = resolve_ku_bin(&settings, payload.ku_bin_path.as_deref());
    if payload.username.as_deref().unwrap_or("").trim().is_empty() {
        return Err(HarnessError::permanent("缺少 uuapUsername，请先填写发布设置"));
    }
    if !ku_bin.is_file() {
        return Err(HarnessError::permanent(format!("未找到 ku CLI：{}", ku_bin.display())));
    }

    let content = ctx.load_for_job()?;
    let article = content.articles.iter().find(|article| article.slug == payload.slug)
        .ok_or_else(|| HarnessError::permanent(format!("文章不存在：{}", payload.slug)))?;

    let mut notes = payload.notes.clone().unwrap_or_default();
    if notes.is_empty() && payload.include_notes != Some(false) {
        let wanted = payload.note_ids.clone().unwrap_or_default();
        let db_notes = ctx.state.list_notes(Some(&payload.slug)).map_err(HarnessError::from)?;
        let ids = db_notes.iter().map(|note| note.id.clone()).collect::<Vec<_>>();
        let replies = ctx.state.list_replies(&ids).map_err(HarnessError::from)?;
        for note in db_notes.into_iter().filter(|note| wanted.is_empty() || wanted.contains(&note.id)) {
            let note_replies = replies.iter().filter(|reply| reply.note_id == note.id).map(|reply| json!({
                "id": reply.id,
                "author": if matches!(reply.author, crate::domain::ReplyAuthor::Assistant) { "assistant" } else { "user" },
                "body": reply.body,
                "createdAt": reply.created_at,
            })).collect::<Vec<_>>();
            notes.push(json!({
                "id": note.id,
                "kind": note.kind,
                "status": note.status,
                "body": note.body,
                "quoteExact": note.quote_exact,
                "quoteRaw": note.quote_raw,
                "snippetLanguage": note.snippet_language,
                "createdAt": note.created_at,
                "replies": note_replies,
            }));
        }
    }
    let markdown = compose_notes(&article.markdown, &notes, payload.include_replies != Some(false));

    if payload.mode == "update" {
        if let Some(doc_id) = payload.doc_id.as_deref() {
            let diagrams = remote_diagram_count(&ku_bin, doc_id, ctx).await?;
            if diagrams > 0 && payload.confirm_diagram_overwrite != Some(true) {
                return Err(HarnessError::permanent(format!("目标文档包含 {diagrams} 个原生流程图，覆盖发布将替换它们；请勾选确认覆盖流程图后重试")));
            }
        }
    }

    let staging = prepare_staging(&ctx.root, &ctx.job.id)?;
    let result = async {
        let assets = ctx.root.join("content/articles").join(&payload.slug).join("assets");
        if assets.is_dir() {
            copy_dir_recursive(&assets, &staging.join("assets")).map_err(|e| io_err("复制文章资源失败", e))?;
        }
        let input = staging.join("input.md");
        let converted = staging.join("ku-payload.md");
        let meta = staging.join("ku-meta.json");
        let cache = ctx.root.join(".data/ku-image-cache.json");
        std::fs::write(&input, &markdown).map_err(|e| io_err("写入发布 Markdown 失败", e))?;
        let mut doc_id = payload.doc_id.clone().unwrap_or_default();
        let mut create_url = None;
        if payload.mode == "create" {
            ctx.log("info", "创建空知识库文档");
            let (created, url) = create_doc(&ku_bin, &payload, ctx).await?;
            doc_id = created;
            create_url = url;
            ctx.log("info", &format!("已创建知识库文档：{doc_id}"));
        }
        let bridge = crate::workspace::resolve_publish_scripts_dir(&ctx.root).join("ku_bridge.py");
        let mut prepare_args = vec![
            bridge.to_string_lossy().to_string(), "prepare".into(),
            "--input".into(), input.to_string_lossy().to_string(),
            "--doc-id".into(), doc_id.clone(),
            "--output".into(), converted.to_string_lossy().to_string(),
            "--meta".into(), meta.to_string_lossy().to_string(),
            "--img-cache".into(), cache.to_string_lossy().to_string(),
            "--upload-images".into(),
            "--ku-bin".into(), ku_bin.to_string_lossy().to_string(),
        ];
        if payload.reuse_existing_images != Some(false) { prepare_args.push("--reuse-existing-images".into()); }
        run_bridge(prepare_args, ctx).await?;
        let mut publish_args = vec![
            bridge.to_string_lossy().to_string(), "publish".into(),
            "--doc-id".into(), doc_id.clone(),
            "--username".into(), payload.username.clone().unwrap_or_default(),
            "--markdown".into(), converted.to_string_lossy().to_string(),
            "--meta".into(), meta.to_string_lossy().to_string(),
            "--wait".into(), std::env::var("KU_VERIFY_WAIT").unwrap_or_else(|_| "15".into()),
            "--retries".into(), std::env::var("KU_VERIFY_RETRIES").unwrap_or_else(|_| "4".into()),
            "--ku-bin".into(), ku_bin.to_string_lossy().to_string(),
        ];
        if payload.confirm_diagram_overwrite == Some(true) { publish_args.push("--allow-diagram-overwrite".into()); }
        let published = run_bridge(publish_args, ctx).await?;
        let output = std::fs::read_to_string(&converted).unwrap_or_else(|_| markdown.clone());
        let payload_hash = format!("{:x}", Sha256::digest(output.as_bytes()));
        let mut result = published.as_object().cloned().unwrap_or_default();
        result.insert("docId".into(), json!(doc_id));
        result.insert("docUrl".into(), json!(create_url.or_else(|| published.get("docUrl").and_then(Value::as_str).map(str::to_string))));
        result.insert("payloadHash".into(), json!(payload_hash.clone()));
        let result_value = Value::Object(result);
        let remote_url = result_value.get("docUrl").and_then(Value::as_str);
        let verified_at = crate::store::db::now_iso();
        ctx.state.upsert_publish_target(
            &payload.slug,
            "baidu-ku",
            &doc_id,
            remote_url,
            payload.repo_id.as_deref(),
            payload.parent_doc_id.as_deref(),
            Some(&ctx.job.id),
            Some(&payload_hash),
            Some(&verified_at),
        ).map_err(HarnessError::from)?;
        Ok(result_value)
    }.await;
    let _ = std::fs::remove_dir_all(staging_dir(&ctx.root, &ctx.job.id));
    result
}
