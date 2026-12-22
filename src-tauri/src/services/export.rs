use super::{ServiceError, ServiceResult};
use crate::app_state::AppState;
use crate::domain::{Job, PublishTargetRecord, ReplyAuthor};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path as FsPath, PathBuf};

fn b64(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let n = ((chunk[0] as u32) << 16)
            | ((*chunk.get(1).unwrap_or(&0) as u32) << 8)
            | (*chunk.get(2).unwrap_or(&0) as u32);
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

fn decode_percent(input: &str) -> ServiceResult<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(ServiceError::bad("资源路径编码无效"));
            }
            let hex = |b: u8| -> ServiceResult<u8> {
                match b {
                    b'0'..=b'9' => Ok(b - b'0'),
                    b'a'..=b'f' => Ok(b - b'a' + 10),
                    b'A'..=b'F' => Ok(b - b'A' + 10),
                    _ => Err(ServiceError::bad("资源路径编码无效")),
                }
            };
            out.push(hex(bytes[i + 1])? * 16 + hex(bytes[i + 2])?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ServiceError::bad("资源路径编码无效"))
}

fn normalize_path(path: &std::path::Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::RootDir => out.push(std::path::MAIN_SEPARATOR.to_string()),
            Component::Normal(part) => out.push(part),
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir | Component::Prefix(_) => {}
        }
    }
    out
}

fn asset_file(
    article_dir: &FsPath,
    raw: &str,
) -> ServiceResult<Option<(String, PathBuf, &'static str)>> {
    if raw.starts_with("http:") || raw.starts_with("https:") || raw.starts_with("data:") {
        return Ok(None);
    }
    let clean = raw.split(['?', '#']).next().unwrap_or("");
    let rel = decode_percent(clean)?.trim_start_matches("./").to_string();
    if rel.contains('\\') || rel.contains('\0') {
        return Err(ServiceError::bad("资源路径含非法字符"));
    }
    let lexical_root = normalize_path(&article_dir.join("assets"));
    let lexical_file = normalize_path(&article_dir.join(&rel));
    if !lexical_file.starts_with(&lexical_root) {
        return Err(ServiceError::bad("资源必须位于本文章的 assets/ 目录内"));
    }
    let assets_root = std::fs::canonicalize(&lexical_root)
        .map_err(|_| ServiceError::bad("文章目录下没有 assets/ 目录"))?;
    let file = std::fs::canonicalize(&lexical_file)
        .map_err(|_| ServiceError::bad("资源文件不存在"))?;
    if !file.starts_with(&assets_root) {
        return Err(ServiceError::bad("资源必须位于本文章的 assets/ 目录内"));
    }
    if !file.is_file() {
        return Err(ServiceError::bad("资源路径不能是目录"));
    }
    let ext = file
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => return Err(ServiceError::bad("资源必须是 PNG/JPEG/GIF/WebP/SVG 图片")),
    };
    if ext == "svg" {
        let text = std::fs::read_to_string(&file)
            .unwrap_or_default()
            .to_lowercase();
        if text.contains("<script")
            || text.contains("javascript:")
            || regex::Regex::new(r"on[a-z]+\s*=")
                .expect("svg regex")
                .is_match(&text)
        {
            return Err(ServiceError::bad("SVG 资源包含不安全的脚本内容"));
        }
    }
    Ok(Some((rel, file, mime)))
}

pub fn prepare_article_export(state: &AppState, slug: &str) -> ServiceResult<Value> {
    let content = state.load_content()?;
    let article = content
        .articles
        .iter()
        .find(|item| item.slug == slug)
        .ok_or_else(|| ServiceError::not_found("文章不存在"))?;
    let article_dir = state.workspace_root.join("content/articles").join(slug);
    let image_re = regex::Regex::new(r#"!\[[^\]]*\]\((<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\)"#)
        .expect("image regex");
    let mut assets = serde_json::Map::new();
    for capture in image_re.captures_iter(&article.markdown) {
        let raw = capture
            .get(1)
            .map(|m| m.as_str())
            .unwrap_or("")
            .trim_start_matches('<')
            .trim_end_matches('>');
        if let Some((key, file, mime)) = asset_file(&article_dir, raw)? {
            let data = std::fs::read(&file).map_err(ServiceError::internal)?;
            assets.insert(key, json!(format!("data:{mime};base64,{}", b64(&data))));
        }
    }
    let mermaid_re = regex::Regex::new(r"(?s)```mermaid\s*\n(.*?)```").expect("mermaid regex");
    let blocks = mermaid_re
        .captures_iter(&article.markdown)
        .enumerate()
        .map(|(index, capture)| {
            let source = capture.get(1).map(|m| m.as_str()).unwrap_or("");
            json!({"index": index, "source": source, "title": crate::content::mermaid::mermaid_title(source)})
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "document": {"slug": article.slug, "title": article.title, "markdown": article.markdown, "assets": assets},
        "mermaidBlocks": blocks,
    }))
}

pub fn augmented_path() -> String {
    let existing = std::env::var("PATH").unwrap_or_default();
    let mut parts: Vec<String> = Vec::new();
    for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        if !existing.split(':').any(|item| item == dir) {
            parts.push(dir.to_string());
        }
    }
    if !existing.is_empty() {
        parts.push(existing);
    }
    parts.join(":")
}

pub fn resolve_python3() -> String {
    for candidate in [
        "/opt/homebrew/bin/python3",
        "/usr/local/bin/python3",
        "/usr/bin/python3",
    ] {
        if FsPath::new(candidate).is_file() {
            return candidate.to_string();
        }
    }
    "python3".to_string()
}

pub fn resolve_node() -> String {
    for candidate in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
        if FsPath::new(candidate).is_file() {
            return candidate.to_string();
        }
    }
    "node".to_string()
}

pub fn detect_local_uuap_username() -> Option<String> {
    for key in ["SANDBOX_USERNAME", "BAIDU_CC_USERNAME"] {
        if let Ok(value) = std::env::var(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    let home = PathBuf::from(std::env::var("HOME").unwrap_or_default());
    if !home.as_os_str().is_empty() {
        let re = regex::Regex::new(
            r#"^\s*(?:export\s+)?(?:SANDBOX_USERNAME|BAIDU_CC_USERNAME)\s*=\s*["']?([A-Za-z0-9._-]+)["']?"#,
        )
        .expect("shell username regex");
        for name in [".zshrc", ".zprofile", ".zshenv", ".bash_profile", ".bashrc"] {
            let file = home.join(name);
            if let Ok(text) = std::fs::read_to_string(&file) {
                let mut found = None;
                for line in text.lines() {
                    if let Some(cap) = re.captures(line) {
                        if let Some(m) = cap.get(1) {
                            found = Some(m.as_str().to_string());
                        }
                    }
                }
                if found.is_some() {
                    return found;
                }
            }
        }
        // Fallback: inspect only ugate token cache filenames (never read file contents).
        let uuap_dir = home.join(".config/uuap");
        if let Ok(entries) = std::fs::read_dir(&uuap_dir) {
            let mut latest: Option<(std::time::SystemTime, String)> = None;
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if let Some(user) = name.strip_prefix(".eac_ugate_token_") {
                    if !user.is_empty() {
                        let mtime = entry
                            .metadata()
                            .and_then(|m| m.modified())
                            .unwrap_or(std::time::UNIX_EPOCH);
                        if latest.as_ref().is_none_or(|(prev, _)| mtime > *prev) {
                            latest = Some((mtime, user.to_string()));
                        }
                    }
                }
            }
            if let Some((_, user)) = latest {
                return Some(user);
            }
        }
    }
    None
}

pub fn resolve_uuap_username(
    settings: &HashMap<String, String>,
    explicit: Option<&str>,
) -> Option<String> {
    explicit
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .or_else(|| {
            settings
                .get("uuapUsername")
                .map(|v| v.trim())
                .filter(|v| !v.is_empty())
                .map(str::to_string)
        })
        .or_else(detect_local_uuap_username)
}

pub fn has_ugate_cache(username: Option<&str>) -> bool {
    let home = PathBuf::from(std::env::var("HOME").unwrap_or_default());
    if home.as_os_str().is_empty() {
        return false;
    }
    if let Some(user) = username.filter(|v| !v.trim().is_empty()) {
        if home
            .join(format!(".config/uuap/.eac_ugate_token_{user}"))
            .is_file()
        {
            return true;
        }
    }
    if let Ok(entries) = std::fs::read_dir(home.join(".config/uuap")) {
        if entries
            .flatten()
            .any(|e| e.file_name().to_string_lossy().starts_with(".eac_ugate_token_"))
        {
            return true;
        }
    }
    home.join(".ugate").exists()
}

pub fn ku_bash_command(ku_bin: &FsPath, username: Option<&str>) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new("bash");
    cmd.arg(ku_bin);
    cmd.env("PATH", augmented_path());
    if let Some(user) = username.map(str::trim).filter(|v| !v.is_empty()) {
        if std::env::var_os("SANDBOX_USERNAME").is_none() {
            cmd.env("SANDBOX_USERNAME", user);
        }
    }
    cmd
}

async fn command_ok(program: &str, args: &[&str]) -> bool {
    tokio::process::Command::new(program)
        .args(args)
        .env("PATH", augmented_path())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .await
        .is_ok_and(|s| s.success())
}

pub fn resolve_ku_bin(settings: &HashMap<String, String>, explicit: Option<&str>) -> PathBuf {
    if let Some(path) = explicit.filter(|v| !v.trim().is_empty()) {
        return PathBuf::from(path);
    }
    for key in ["KU_BIN_PATH", "KU_BIN"] {
        if let Ok(path) = std::env::var(key) {
            if !path.trim().is_empty() {
                return PathBuf::from(path);
            }
        }
    }
    if let Some(path) = settings.get("kuBinPath").filter(|v| !v.trim().is_empty()) {
        return PathBuf::from(path);
    }
    let home = PathBuf::from(std::env::var("HOME").unwrap_or_default());
    for rel in [
        ".agents/skills/ku-doc-manage/bin/ku",
        ".gemini/skills/ku-doc-manage/bin/ku",
        ".skillshub/ku-doc-manage/bin/ku",
    ] {
        let candidate = home.join(rel);
        if candidate.is_file() {
            return candidate;
        }
    }
    home.join(".agents/skills/ku-doc-manage/bin/ku")
}

async fn capabilities(
    settings: &HashMap<String, String>,
    explicit: Option<&str>,
    username: Option<&str>,
) -> (bool, bool, bool, PathBuf, Option<String>) {
    let python3 = command_ok(&resolve_python3(), &["--version"]).await;
    let ku_bin = resolve_ku_bin(settings, explicit);
    let resolved_user = resolve_uuap_username(settings, username);
    let auth = resolved_user.is_some() || has_ugate_cache(resolved_user.as_deref());
    (python3, ku_bin.is_file(), auth, ku_bin, resolved_user)
}

pub async fn query_ku_user_info(ku_bin: &FsPath, username: Option<&str>) -> Option<Value> {
    if !ku_bin.is_file() {
        return None;
    }
    let mut cmd = ku_bash_command(ku_bin, username);
    cmd.arg("query-user-info");
    if let Some(user) = username.map(str::trim).filter(|v| !v.is_empty()) {
        cmd.args(["--username", user]);
    }
    let output = tokio::time::timeout(std::time::Duration::from_secs(5), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let start = stdout.find('{')?;
    let parsed: Value = serde_json::from_str(&stdout[start..]).ok()?;
    parsed.get("result").cloned()
}

pub async fn detect_ku_environment(settings: &HashMap<String, String>) -> Value {
    let ku_bin = resolve_ku_bin(settings, None);
    let ku_cli = ku_bin.is_file();
    let username = resolve_uuap_username(settings, None);
    let info = if ku_cli && username.is_some() {
        query_ku_user_info(&ku_bin, username.as_deref()).await
    } else {
        None
    };
    let detected_user = info
        .as_ref()
        .and_then(|v| v.get("username").and_then(Value::as_str))
        .map(str::to_string)
        .or(username);
    let nickname = info
        .as_ref()
        .and_then(|v| v.get("nickname").and_then(Value::as_str))
        .map(str::to_string);
    let repo = info.as_ref().and_then(|v| v.get("userPersonalRepo"));
    let repo_id = repo
        .and_then(|v| v.get("repositoryGuid").and_then(Value::as_str))
        .map(str::to_string);
    let repo_name = repo
        .and_then(|v| v.get("name").and_then(Value::as_str))
        .map(str::to_string);
    let repo_url = repo
        .and_then(|v| v.get("url").and_then(Value::as_str))
        .map(str::to_string);
    let auth_ready = info.is_some() || has_ugate_cache(detected_user.as_deref());
    json!({
        "uuapUsername": detected_user,
        "nickname": nickname,
        "kuRepoId": repo_id,
        "kuRepoName": repo_name,
        "kuRepoUrl": repo_url,
        "kuBinPath": if ku_cli { Some(ku_bin.to_string_lossy().to_string()) } else { None },
        "defaultParentHint": "智能体创作空间",
        "authReady": auth_ready,
    })
}

pub async fn export_targets(state: &AppState) -> ServiceResult<Value> {
    let settings = state.state.get_publish_settings()?;
    let (python3, ku_cli, auth_env, _, _) = capabilities(&settings, None, None).await;
    Ok(json!({
        "targets": [
            {"id":"wechat-mp","label":"微信公众号","description":"生成带内联样式的 HTML，可复制到微信公众号编辑器或下载存档。","modes":["copy-html","download-html"],"supportsNotes":true,"requiresBrowser":true,"writesRemote":false,"usesCredentials":false},
            {"id":"x-article","label":"X Articles","description":"生成适配 X Articles 编辑器的富文本 HTML 与栅格化图表 PNG，可一键复制标题/正文并逐张复制或下载图片。","modes":["copy-html","download-html"],"supportsNotes":true,"requiresBrowser":true,"writesRemote":false,"usesCredentials":false},
            {"id":"baidu-ku","label":"如流知识库 (Ku)","description":"通过 DSH 按 ku-md-upload 规范自动修复格式隐患、发布并完成回读验证。","modes":["publish"],"supportsNotes":true,"requiresBrowser":false,"writesRemote":true,"usesCredentials":true}
        ],
        "capabilities": {"python3": python3, "kuCli": ku_cli, "authEnv": auth_env}
    }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishInput {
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

pub fn validate_publish(input: &PublishInput) -> ServiceResult<()> {
    if input.mode != "update" && input.mode != "create" {
        return Err(ServiceError::bad("mode 必须是 update 或 create"));
    }
    if input.mode == "update" && input.doc_id.as_deref().unwrap_or("").trim().is_empty() {
        return Err(ServiceError::bad("更新发布缺少 docId"));
    }
    if input.mode == "create" && input.title.as_deref().unwrap_or("").trim().is_empty() {
        return Err(ServiceError::bad("创建发布缺少标题"));
    }
    Ok(())
}

fn quote_text(note: &Value) -> Option<&str> {
    note.get("quoteRaw")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .or_else(|| {
            note.get("quoteExact")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
        })
}

fn compose_notes(markdown: &str, notes: &[Value], include_replies: bool) -> String {
    if notes.is_empty() {
        return markdown.to_string();
    }
    let mut parts = vec![
        markdown.trim_end().to_string(),
        String::new(),
        "## 附：笔记与问答".into(),
        String::new(),
    ];
    for (index, note) in notes.iter().enumerate() {
        let kind = if note.get("kind").and_then(Value::as_str) == Some("question") {
            "问答"
        } else {
            "笔记"
        };
        let unresolved = note
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|s| s != "resolved");
        parts.push(format!(
            "### {kind} {}{}",
            index + 1,
            if unresolved { "（未解决）" } else { "" }
        ));
        parts.push(String::new());
        if let Some(quote) = quote_text(note) {
            let lang = note
                .get("snippetLanguage")
                .and_then(Value::as_str)
                .unwrap_or("");
            if note.get("quoteRaw").and_then(Value::as_str).is_some() && !lang.is_empty() {
                parts.push(format!("```{lang}\n{quote}\n```"));
            } else {
                parts.push(format!("> {quote}"));
            }
            parts.push(String::new());
        }
        parts.push(
            note.get("body")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string(),
        );
        parts.push(String::new());
        if include_replies {
            if let Some(replies) = note.get("replies").and_then(Value::as_array) {
                for reply in replies
                    .iter()
                    .filter(|r| r.get("author").and_then(Value::as_str) == Some("assistant"))
                {
                    parts.push("**助手回复**".into());
                    parts.push(String::new());
                    parts.push(
                        reply
                            .get("body")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim()
                            .to_string(),
                    );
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
        if entry.file_type()?.is_dir() {
            copy_dir(&path, &dest)?;
        } else if entry.file_type()?.is_file() {
            std::fs::copy(&path, &dest)?;
        }
    }
    Ok(())
}

fn findings(value: Option<&Value>) -> Vec<Value> {
    value
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|item| {
            if let Some(array) = item.as_array() {
                json!({
                    "line": array.first().and_then(Value::as_u64),
                    "message": array.get(1).and_then(Value::as_str).unwrap_or(&item.to_string()),
                    "excerpt": array.get(1).and_then(Value::as_str),
                })
            } else if item.is_object() {
                item
            } else {
                json!({"message": item.as_str().unwrap_or(&item.to_string())})
            }
        })
        .collect()
}

fn count_diagrams(value: &Value) -> usize {
    match value {
        Value::Array(items) => items.iter().map(count_diagrams).sum(),
        Value::Object(obj) => {
            usize::from(obj.get("type").and_then(Value::as_str) == Some("diagram"))
                + obj.values().map(count_diagrams).sum::<usize>()
        }
        _ => 0,
    }
}

async fn publish_markdown(
    state: &AppState,
    slug: &str,
    input: &PublishInput,
) -> ServiceResult<String> {
    let content = state.load_content()?;
    let article = content
        .articles
        .iter()
        .find(|item| item.slug == slug)
        .ok_or_else(|| ServiceError::not_found("文章不存在或未发布"))?;
    let mut notes = input.notes.clone().unwrap_or_default();
    if notes.is_empty() && input.include_notes != Some(false) {
        let wanted = input.note_ids.clone().unwrap_or_default();
        let db_notes = state.state.list_notes(Some(slug))?;
        let ids = db_notes.iter().map(|note| note.id.clone()).collect::<Vec<_>>();
        let replies = state.state.list_replies(&ids)?;
        for note in db_notes
            .into_iter()
            .filter(|note| wanted.is_empty() || wanted.contains(&note.id))
        {
            let note_replies = replies
                .iter()
                .filter(|reply| reply.note_id == note.id)
                .map(|reply| {
                    json!({
                        "id": reply.id,
                        "author": if matches!(reply.author, ReplyAuthor::Assistant) { "assistant" } else { "user" },
                        "body": reply.body,
                        "createdAt": reply.created_at,
                    })
                })
                .collect::<Vec<_>>();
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
    Ok(compose_notes(
        &article.markdown,
        &notes,
        input.include_replies != Some(false),
    ))
}

pub async fn preflight_baidu_ku(
    state: &AppState,
    slug: &str,
    input: &PublishInput,
) -> ServiceResult<Value> {
    validate_publish(input)?;
    let settings = state.state.get_publish_settings()?;
    let (python3, ku_cli, auth_env, ku_bin, resolved_user) =
        capabilities(&settings, input.ku_bin_path.as_deref(), input.username.as_deref()).await;
    let mut warnings = Vec::<String>::new();
    let mut diagram_count = 0usize;
    if input.mode == "update" && ku_cli {
        if let Some(doc_id) = input.doc_id.as_deref() {
            let output = ku_bash_command(&ku_bin, resolved_user.as_deref())
                .args(["query-content", "--doc-id", doc_id, "--protocol", "json"])
                .output()
                .await;
            match output {
                Ok(output) if output.status.success() => {
                    let stdout = String::from_utf8_lossy(&output.stdout);
                    if let Some(start) = stdout.find('{') {
                        if let Ok(parsed) = serde_json::from_str::<Value>(&stdout[start..]) {
                            diagram_count = count_diagrams(&parsed);
                        }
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
    std::fs::create_dir_all(&staging).map_err(ServiceError::internal)?;
    let result = async {
        let markdown = publish_markdown(state, slug, input).await?;
        let assets = state
            .workspace_root
            .join("content/articles")
            .join(slug)
            .join("assets");
        if assets.is_dir() {
            copy_dir(&assets, &staging.join("assets")).map_err(ServiceError::internal)?;
        }
        let input_file = staging.join("input.md");
        let output_file = staging.join("output.md");
        let meta_file = staging.join("meta.json");
        std::fs::write(&input_file, markdown).map_err(ServiceError::internal)?;
        let converted = if python3 {
            tokio::process::Command::new(resolve_python3())
                .env("PATH", augmented_path())
                .arg(
                    crate::workspace::resolve_publish_scripts_dir(&state.workspace_root)
                        .join("md_to_ku.py"),
                )
                .args(["--input"])
                .arg(&input_file)
                .args(["--doc-id", input.doc_id.as_deref().unwrap_or("draft")])
                .arg("--output")
                .arg(&output_file)
                .arg("--meta")
                .arg(&meta_file)
                .args(["--offline", "--dry", "--ku-bin"])
                .arg(&ku_bin)
                .output()
                .await
                .map_err(ServiceError::internal)?
        } else {
            return Err(ServiceError::bad("python3 不可用"));
        };
        let meta = std::fs::read_to_string(&meta_file)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .unwrap_or_else(|| json!({}));
        let hard = diagram_count > 0 && input.confirm_diagram_overwrite != Some(true);
        let stderr = String::from_utf8_lossy(&converted.stderr).trim().to_string();
        if let Some(items) = meta.get("warnings").and_then(Value::as_array) {
            warnings.extend(items.iter().filter_map(Value::as_str).map(str::to_string));
        }
        if !converted.status.success() && !stderr.is_empty() {
            warnings.push(stderr);
        }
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
    }
    .await;
    let _ = std::fs::remove_dir_all(&staging);
    result
}

pub fn enqueue_baidu_ku(
    state: &AppState,
    slug: &str,
    mut input: PublishInput,
) -> ServiceResult<(Job, bool)> {
    validate_publish(&input)?;
    let settings = state.state.get_publish_settings()?;
    let resolved_user = resolve_uuap_username(&settings, input.username.as_deref())
        .ok_or_else(|| ServiceError::bad("未检测到本机 UUAP 账号，请填写 UUAP username"))?;
    input.username = Some(resolved_user);
    let content = state.load_content()?;
    if !content.articles.iter().any(|item| item.slug == slug) {
        return Err(ServiceError::not_found("文章不存在或未发布"));
    }
    let mut payload = serde_json::to_value(&input)?;
    payload
        .as_object_mut()
        .expect("payload object")
        .insert("slug".into(), json!(slug));
    let doc = if input.mode == "create" {
        "create"
    } else {
        input.doc_id.as_deref().unwrap_or("missing")
    };
    let key = format!(
        "{:x}",
        Sha256::digest(format!("publish:baidu-ku:{slug}:{doc}").as_bytes())
    );
    Ok(state.queue.enqueue_job(
        "publish_baidu_ku",
        &payload,
        "ku-publish-default",
        Some(&key),
        None,
        None,
        None,
    )?)
}

pub fn list_publish_targets(
    state: &AppState,
    slug: &str,
) -> ServiceResult<Vec<PublishTargetRecord>> {
    Ok(state.state.list_publish_targets(slug)?)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetInput {
    pub remote_id: String,
    pub remote_url: Option<String>,
    pub repo_id: Option<String>,
    pub parent_doc_id: Option<String>,
}

pub fn put_publish_target(
    state: &AppState,
    slug: &str,
    target: &str,
    input: &TargetInput,
) -> ServiceResult<PublishTargetRecord> {
    if input.remote_id.trim().is_empty() {
        return Err(ServiceError::bad("remoteId 不能为空"));
    }
    Ok(state.state.upsert_publish_target(
        slug,
        target,
        input.remote_id.trim(),
        input.remote_url.as_deref(),
        input.repo_id.as_deref(),
        input.parent_doc_id.as_deref(),
        None,
        None,
        None,
    )?)
}

pub async fn get_publish_settings(state: &AppState) -> ServiceResult<(HashMap<String, String>, Value)> {
    let settings = state.state.get_publish_settings()?;
    let detected = detect_ku_environment(&settings).await;
    Ok((settings, detected))
}

pub fn put_publish_settings(state: &AppState, settings: &Value) -> ServiceResult<HashMap<String, String>> {
    Ok(state.state.set_publish_settings(settings)?)
}

pub fn export_notes(state: &AppState, slug: Option<&str>) -> ServiceResult<Value> {
    let notes = state.state.list_notes(slug)?;
    let ids = notes.iter().map(|n| n.id.clone()).collect::<Vec<_>>();
    let replies = state.state.list_replies(&ids)?;
    let rows = notes
        .into_iter()
        .map(|note| {
            let note_replies = replies
                .iter()
                .filter(|r| r.note_id == note.id)
                .map(|r| {
                    let sources: Value = r
                        .sources_json
                        .as_deref()
                        .and_then(|s| serde_json::from_str(s).ok())
                        .unwrap_or_else(|| json!([]));
                    json!({
                        "id": r.id,
                        "author": r.author,
                        "body": r.body,
                        "sources": sources,
                        "jobId": r.job_id,
                        "createdAt": r.created_at,
                    })
                })
                .collect::<Vec<_>>();
            let mut val = serde_json::to_value(&note).unwrap_or_else(|_| json!({}));
            if let Some(obj) = val.as_object_mut() {
                obj.insert("replies".into(), Value::Array(note_replies));
            }
            val
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "exportedAt": crate::store::db::now_iso(),
        "notes": rows,
    }))
}

pub fn format_notes_markdown(exported: &Value) -> String {
    let notes = exported
        .get("notes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let sections = notes
        .iter()
        .map(|note| {
            let kind = if note.get("kind").and_then(Value::as_str) == Some("question") {
                "问题"
            } else {
                "笔记"
            };
            let body = note.get("body").and_then(Value::as_str).unwrap_or("");
            let slug = note.get("slug").and_then(Value::as_str).unwrap_or("");
            let status = note.get("status").and_then(Value::as_str).unwrap_or("");
            let created_at = note.get("createdAt").and_then(Value::as_str).unwrap_or("");
            let mut parts = vec![
                format!("## {kind}：{body}"),
                format!("- 文章：{slug}"),
                format!("- 状态：{status}"),
                format!("- 创建：{created_at}"),
            ];
            if let Some(quote) = note.get("quoteExact").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                parts.push(format!("> {quote}"));
            }
            if let Some(replies) = note.get("replies").and_then(Value::as_array) {
                for reply in replies {
                    let author = if reply.get("author").and_then(Value::as_str) == Some("user") {
                        "用户"
                    } else {
                        "AI"
                    };
                    let r_created = reply.get("createdAt").and_then(Value::as_str).unwrap_or("");
                    let r_body = reply.get("body").and_then(Value::as_str).unwrap_or("");
                    parts.push(format!("\n**{author}**（{r_created}）\n\n{r_body}"));
                }
            }
            parts.join("\n\n")
        })
        .collect::<Vec<_>>()
        .join("\n\n---\n\n");
    format!("# Knowledge Sea 笔记导出\n\n{sections}\n")
}
