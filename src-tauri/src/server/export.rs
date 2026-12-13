use super::{json_response, parse_json, ApiError};
use crate::app_state::AppState;
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::Response,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path as FsPath, PathBuf};

fn b64(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let n = ((chunk[0] as u32) << 16) | ((*chunk.get(1).unwrap_or(&0) as u32) << 8) | (*chunk.get(2).unwrap_or(&0) as u32);
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { TABLE[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[n as usize & 63] as char } else { '=' });
    }
    out
}

fn decode_percent(input: &str) -> Result<String, ApiError> {
    let bytes = input.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() { return Err(ApiError::bad("资源路径编码无效")); }
            let hex = |b: u8| -> Result<u8, ApiError> {
                match b {
                    b'0'..=b'9' => Ok(b - b'0'),
                    b'a'..=b'f' => Ok(b - b'a' + 10),
                    b'A'..=b'F' => Ok(b - b'A' + 10),
                    _ => Err(ApiError::bad("资源路径编码无效")),
                }
            };
            out.push(hex(bytes[i + 1])? * 16 + hex(bytes[i + 2])?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ApiError::bad("资源路径编码无效"))
}

fn normalize_path(path: &std::path::Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::RootDir => out.push(std::path::MAIN_SEPARATOR.to_string()),
            Component::Normal(part) => out.push(part),
            Component::ParentDir => { out.pop(); }
            Component::CurDir | Component::Prefix(_) => {}
        }
    }
    out
}

fn asset_file(article_dir: &FsPath, raw: &str) -> Result<Option<(String, PathBuf, &'static str)>, ApiError> {
    if raw.starts_with("http:") || raw.starts_with("https:") || raw.starts_with("data:") { return Ok(None); }
    let clean = raw.split(['?', '#']).next().unwrap_or("");
    let rel = decode_percent(clean)?.trim_start_matches("./").to_string();
    if rel.contains('\\') || rel.contains('\0') { return Err(ApiError::bad("资源路径含非法字符")); }
    let lexical_root = normalize_path(&article_dir.join("assets"));
    let lexical_file = normalize_path(&article_dir.join(&rel));
    if !lexical_file.starts_with(&lexical_root) { return Err(ApiError::bad("资源必须位于本文章的 assets/ 目录内")); }
    let assets_root = std::fs::canonicalize(&lexical_root).map_err(|_| ApiError::bad("文章目录下没有 assets/ 目录"))?;
    let file = std::fs::canonicalize(&lexical_file).map_err(|_| ApiError::bad("资源文件不存在"))?;
    if !file.starts_with(&assets_root) { return Err(ApiError::bad("资源必须位于本文章的 assets/ 目录内")); }
    if !file.is_file() { return Err(ApiError::bad("资源路径不能是目录")); }
    let ext = file.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => return Err(ApiError::bad("资源必须是 PNG/JPEG/GIF/WebP/SVG 图片")),
    };
    if ext == "svg" {
        let text = std::fs::read_to_string(&file).unwrap_or_default().to_lowercase();
        if text.contains("<script") || text.contains("javascript:") || regex::Regex::new(r"on[a-z]+\s*=").expect("svg regex").is_match(&text) {
            return Err(ApiError::bad("SVG 资源包含不安全的脚本内容"));
        }
    }
    Ok(Some((rel, file, mime)))
}

pub async fn prepare_wechat(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    _body: Bytes,
) -> Result<Response, ApiError> {
    let content = super::api::load_content(&state)?;
    let article = content.articles.iter().find(|item| item.slug == slug)
        .ok_or_else(|| ApiError::not_found("文章不存在"))?;
    let article_dir = state.workspace_root.join("content/articles").join(&slug);
    let image_re = regex::Regex::new(r#"!\[[^\]]*\]\((<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\)"#).expect("image regex");
    let mut assets = serde_json::Map::new();
    for capture in image_re.captures_iter(&article.markdown) {
        let raw = capture.get(1).map(|m| m.as_str()).unwrap_or("").trim_start_matches('<').trim_end_matches('>');
        if let Some((key, file, mime)) = asset_file(&article_dir, raw)? {
            let data = std::fs::read(&file).map_err(ApiError::internal)?;
            assets.insert(key, json!(format!("data:{mime};base64,{}", b64(&data))));
        }
    }
    let mermaid_re = regex::Regex::new(r"(?s)```mermaid\s*\n(.*?)```").expect("mermaid regex");
    let blocks = mermaid_re.captures_iter(&article.markdown).enumerate().map(|(index, capture)| {
        let source = capture.get(1).map(|m| m.as_str()).unwrap_or("");
        json!({"index": index, "source": source, "title": crate::content::mermaid::mermaid_title(source)})
    }).collect::<Vec<_>>();
    Ok(json_response(StatusCode::OK, json!({
        "document": {"slug": article.slug, "title": article.title, "markdown": article.markdown, "assets": assets},
        "mermaidBlocks": blocks,
    })))
}

async fn command_ok(program: &str, args: &[&str]) -> bool {
    tokio::process::Command::new(program).args(args).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status().await.is_ok_and(|s| s.success())
}

fn resolve_ku_bin(settings: &std::collections::HashMap<String, String>, explicit: Option<&str>) -> PathBuf {
    if let Some(path) = explicit.filter(|v| !v.trim().is_empty()) { return PathBuf::from(path); }
    for key in ["KU_BIN_PATH", "KU_BIN"] {
        if let Ok(path) = std::env::var(key) {
            if !path.trim().is_empty() { return PathBuf::from(path); }
        }
    }
    if let Some(path) = settings.get("kuBinPath").filter(|v| !v.trim().is_empty()) { return PathBuf::from(path); }
    PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".agents/skills/ku-doc-manage/bin/ku")
}

async fn capabilities(settings: &std::collections::HashMap<String, String>, explicit: Option<&str>) -> (bool, bool, bool, PathBuf) {
    let python3 = command_ok("python3", &["--version"]).await;
    let ku_bin = resolve_ku_bin(settings, explicit);
    let auth = std::env::var_os("SANDBOX_USERNAME").is_some()
        || std::env::var_os("BAIDU_CC_USERNAME").is_some()
        || PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".ugate").exists();
    (python3, ku_bin.is_file(), auth, ku_bin)
}

pub async fn export_targets(State(state): State<AppState>) -> Result<Response, ApiError> {
    let settings = state.state.get_publish_settings()?;
    let (python3, ku_cli, auth_env, _) = capabilities(&settings, None).await;
    Ok(json_response(StatusCode::OK, json!({
        "targets": [
            {"id":"wechat-mp","label":"微信公众号","description":"生成带内联样式的 HTML，可复制到微信公众号编辑器或下载存档。","modes":["copy-html","download-html"],"supportsNotes":true,"requiresBrowser":true,"writesRemote":false,"usesCredentials":false},
            {"id":"baidu-ku","label":"如流知识库 (Ku)","description":"通过 vendored Ku MDSL 脚本与 ku CLI 覆盖发布并回读验证。","modes":["publish"],"supportsNotes":true,"requiresBrowser":false,"writesRemote":true,"usesCredentials":true}
        ],
        "capabilities": {"python3": python3, "kuCli": ku_cli, "authEnv": auth_env}
    })))
}

#[derive(Debug, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublishInput {
    mode: String,
    doc_id: Option<String>,
    title: Option<String>,
    repo_id: Option<String>,
    parent_doc_id: Option<String>,
    username: Option<String>,
    notes: Option<Vec<Value>>,
    note_ids: Option<Vec<String>>,
    include_notes: Option<bool>,
    include_replies: Option<bool>,
    confirm_diagram_overwrite: Option<bool>,
    reuse_existing_images: Option<bool>,
    ku_bin_path: Option<String>,
}

fn validate_publish(input: &PublishInput) -> Result<(), ApiError> {
    if input.mode != "update" && input.mode != "create" { return Err(ApiError::bad("mode 必须是 update 或 create")); }
    if input.mode == "update" && input.doc_id.as_deref().unwrap_or("").trim().is_empty() { return Err(ApiError::bad("更新发布缺少 docId")); }
    if input.mode == "create" && input.title.as_deref().unwrap_or("").trim().is_empty() { return Err(ApiError::bad("创建发布缺少标题")); }
    Ok(())
}

fn quote_text(note: &Value) -> Option<&str> {
    note.get("quoteRaw").and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty())
        .or_else(|| note.get("quoteExact").and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty()))
}

fn compose_notes(markdown: &str, notes: &[Value], include_replies: bool) -> String {
    if notes.is_empty() { return markdown.to_string(); }
    let mut parts = vec![markdown.trim_end().to_string(), String::new(), "## 附：笔记与问答".into(), String::new()];
    for (index, note) in notes.iter().enumerate() {
        let kind = if note.get("kind").and_then(Value::as_str) == Some("question") { "问答" } else { "笔记" };
        let unresolved = note.get("status").and_then(Value::as_str).is_some_and(|s| s != "resolved");
        parts.push(format!("### {kind} {}{}", index + 1, if unresolved { "（未解决）" } else { "" }));
        parts.push(String::new());
        if let Some(quote) = quote_text(note) {
            let lang = note.get("snippetLanguage").and_then(Value::as_str).unwrap_or("");
            if note.get("quoteRaw").and_then(Value::as_str).is_some() && !lang.is_empty() {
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
                for reply in replies.iter().filter(|r| r.get("author").and_then(Value::as_str) == Some("assistant")) {
                    parts.push("**助手回复**".into()); parts.push(String::new());
                    parts.push(reply.get("body").and_then(Value::as_str).unwrap_or("").trim().to_string());
                    parts.push(String::new());
                }
            }
        }
    }
    format!("{}\n", parts.join("\n").trim_end())
}

fn copy_dir(source: &FsPath, target: &FsPath) -> std::io::Result<()> {
    std::fs::create_dir_all(target)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let path = entry.path();
        let dest = target.join(entry.file_name());
        if entry.file_type()?.is_dir() { copy_dir(&path, &dest)?; }
        else if entry.file_type()?.is_file() { std::fs::copy(&path, &dest)?; }
    }
    Ok(())
}

fn findings(value: Option<&Value>) -> Vec<Value> {
    value.and_then(Value::as_array).cloned().unwrap_or_default().into_iter().map(|item| {
        if let Some(array) = item.as_array() {
            json!({"line": array.first().and_then(Value::as_u64), "message": array.get(1).and_then(Value::as_str).unwrap_or(&item.to_string()), "excerpt": array.get(1).and_then(Value::as_str)})
        } else if item.is_object() { item } else { json!({"message": item.as_str().unwrap_or(&item.to_string())}) }
    }).collect()
}

fn count_diagrams(value: &Value) -> usize {
    match value {
        Value::Array(items) => items.iter().map(count_diagrams).sum(),
        Value::Object(obj) => usize::from(obj.get("type").and_then(Value::as_str) == Some("diagram")) + obj.values().map(count_diagrams).sum::<usize>(),
        _ => 0,
    }
}

async fn publish_markdown(state: &AppState, slug: &str, input: &PublishInput) -> Result<String, ApiError> {
    let content = super::api::load_content(state)?;
    let article = content.articles.iter().find(|item| item.slug == slug)
        .ok_or_else(|| ApiError::not_found("文章不存在或未发布"))?;
    let mut notes = input.notes.clone().unwrap_or_default();
    if notes.is_empty() && input.include_notes != Some(false) {
        let wanted = input.note_ids.clone().unwrap_or_default();
        let db_notes = state.state.list_notes(Some(slug))?;
        let ids = db_notes.iter().map(|note| note.id.clone()).collect::<Vec<_>>();
        let replies = state.state.list_replies(&ids)?;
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
    Ok(compose_notes(&article.markdown, &notes, input.include_replies != Some(false)))
}

pub async fn preflight_baidu_ku(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: PublishInput = parse_json(&body)?;
    validate_publish(&input)?;
    let settings = state.state.get_publish_settings()?;
    let (python3, ku_cli, auth_env, ku_bin) = capabilities(&settings, input.ku_bin_path.as_deref()).await;
    let mut warnings = Vec::<String>::new();
    let mut diagram_count = 0usize;
    if input.mode == "update" && ku_cli {
        if let Some(doc_id) = input.doc_id.as_deref() {
            let output = tokio::process::Command::new("bash")
                .arg(&ku_bin).args(["query-content", "--doc-id", doc_id, "--protocol", "json"])
                .output().await;
            match output {
                Ok(output) if output.status.success() => {
                    let stdout = String::from_utf8_lossy(&output.stdout);
                    if let Some(start) = stdout.find('{') {
                        if let Ok(parsed) = serde_json::from_str::<Value>(&stdout[start..]) { diagram_count = count_diagrams(&parsed); }
                    }
                }
                _ => warnings.push("无法读取远端文档，已跳过流程图安全检查".into()),
            }
        }
    } else if input.mode == "update" {
        warnings.push("未找到 ku CLI，本次仅执行离线格式审计".into());
    }

    let run_id = uuid::Uuid::new_v4().to_string();
    let staging = state.workspace_root.join(".data/preflight").join(&run_id);
    std::fs::create_dir_all(&staging).map_err(ApiError::internal)?;
    let result = async {
        let markdown = publish_markdown(&state, &slug, &input).await?;
        let assets = state.workspace_root.join("content/articles").join(&slug).join("assets");
        if assets.is_dir() { copy_dir(&assets, &staging.join("assets")).map_err(ApiError::internal)?; }
        let input_file = staging.join("input.md");
        let output_file = staging.join("output.md");
        let meta_file = staging.join("meta.json");
        std::fs::write(&input_file, markdown).map_err(ApiError::internal)?;
        let converted = if python3 {
            tokio::process::Command::new("python3")
                .arg(crate::workspace::resolve_publish_scripts_dir(&state.workspace_root).join("md_to_ku.py"))
                .args(["--input"]).arg(&input_file)
                .args(["--doc-id", input.doc_id.as_deref().unwrap_or("draft")])
                .arg("--output").arg(&output_file)
                .arg("--meta").arg(&meta_file)
                .args(["--offline", "--dry", "--ku-bin"]).arg(&ku_bin)
                .output().await.map_err(ApiError::internal)?
        } else {
            return Err(ApiError::bad("python3 不可用"));
        };
        let meta = std::fs::read_to_string(&meta_file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).unwrap_or_else(|| json!({}));
        let hard = diagram_count > 0 && input.confirm_diagram_overwrite != Some(true);
        let stderr = String::from_utf8_lossy(&converted.stderr).trim().to_string();
        if let Some(items) = meta.get("warnings").and_then(Value::as_array) {
            warnings.extend(items.iter().filter_map(Value::as_str).map(str::to_string));
        }
        if !converted.status.success() && !stderr.is_empty() { warnings.push(stderr); }
        Ok(json!({
            "ok": true,
            "canPublish": python3 && ku_cli && converted.status.success() && !hard,
            "capabilities": {"python3": python3, "kuCli": ku_cli, "authEnv": auth_env},
            "diagramCount": diagram_count,
            "hardBlock": if hard { Value::String(format!("目标文档包含 {diagram_count} 个原生流程图，覆盖发布将替换它们")) } else { Value::Null },
            "boldHazards": findings(meta.get("bold_hazards")),
            "jsxWarnings": findings(meta.get("jsx_line_warnings")),
            "nonImageLocalLinks": findings(meta.get("non_image_local_links")),
            "longHeadings": findings(meta.get("long_headings")),
            "warnings": warnings,
            "meta": meta,
        }))
    }.await;
    let _ = std::fs::remove_dir_all(&staging);
    Ok(json_response(StatusCode::OK, result?))
}

pub async fn enqueue_baidu_ku(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: PublishInput = parse_json(&body)?;
    validate_publish(&input)?;
    if input.username.as_deref().unwrap_or("").trim().is_empty() {
        return Err(ApiError::bad("请填写 UUAP username"));
    }
    let content = super::api::load_content(&state)?;
    if !content.articles.iter().any(|item| item.slug == slug) {
        return Err(ApiError::not_found("文章不存在或未发布"));
    }
    let mut payload = serde_json::to_value(&input)?;
    payload.as_object_mut().expect("payload object").insert("slug".into(), json!(slug.clone()));
    let doc = if input.mode == "create" { "create" } else { input.doc_id.as_deref().unwrap_or("missing") };
    let key = format!("{:x}", Sha256::digest(format!("publish:baidu-ku:{slug}:{doc}").as_bytes()));
    let (job, deduplicated) = state.queue.enqueue_job("publish_baidu_ku", &payload, "ku-publish-default", Some(&key), None, None, None)?;
    Ok(json_response(if deduplicated { StatusCode::OK } else { StatusCode::ACCEPTED }, json!({"job": job, "deduplicated": deduplicated})))
}

pub async fn list_publish_targets(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Result<Response, ApiError> {
    Ok(json_response(StatusCode::OK, json!({"targets": state.state.list_publish_targets(&slug)?})))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TargetInput {
    remote_id: String,
    remote_url: Option<String>,
    repo_id: Option<String>,
    parent_doc_id: Option<String>,
}

pub async fn put_publish_target(
    State(state): State<AppState>,
    Path((slug, target)): Path<(String, String)>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let input: TargetInput = parse_json(&body)?;
    if input.remote_id.trim().is_empty() { return Err(ApiError::bad("remoteId 不能为空")); }
    let record = state.state.upsert_publish_target(
        &slug,
        &target,
        input.remote_id.trim(),
        input.remote_url.as_deref(),
        input.repo_id.as_deref(),
        input.parent_doc_id.as_deref(),
        None,
        None,
        None,
    )?;
    Ok(json_response(StatusCode::OK, json!({"target": record})))
}

pub async fn get_publish_settings(State(state): State<AppState>) -> Result<Response, ApiError> {
    Ok(json_response(StatusCode::OK, json!({"settings": state.state.get_publish_settings()?})))
}

pub async fn put_publish_settings(State(state): State<AppState>, body: Bytes) -> Result<Response, ApiError> {
    let input: Value = parse_json(&body)?;
    let settings = input.get("settings").cloned().unwrap_or(Value::Null);
    let settings = state.state.set_publish_settings(&settings)?;
    Ok(json_response(StatusCode::OK, json!({"settings": settings})))
}
