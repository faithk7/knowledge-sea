use super::{io_err, prepare_staging, staging_dir, JobContext};
use crate::harness::{prompts, HarnessError, HarnessRequest};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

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

fn settings_default(
    settings: &std::collections::HashMap<String, String>,
    key: &str,
    current: &mut Option<String>,
) {
    if current.as_deref().unwrap_or("").trim().is_empty() {
        if let Some(value) = settings.get(key).filter(|value| !value.trim().is_empty()) {
            *current = Some(value.clone());
        }
    }
}

fn resolve_ku_bin(
    settings: &std::collections::HashMap<String, String>,
    explicit: Option<&str>,
) -> PathBuf {
    if let Some(path) = explicit.filter(|path| !path.trim().is_empty()) {
        return PathBuf::from(path);
    }
    if let Ok(path) = std::env::var("KU_BIN_PATH") {
        if !path.trim().is_empty() {
            return PathBuf::from(path);
        }
    }
    if let Ok(path) = std::env::var("KU_BIN") {
        if !path.trim().is_empty() {
            return PathBuf::from(path);
        }
    }
    if let Some(path) = settings.get("kuBinPath").filter(|path| !path.trim().is_empty()) {
        return PathBuf::from(path);
    }
    PathBuf::from(std::env::var("HOME").unwrap_or_default())
        .join(".agents/skills/ku-doc-manage/bin/ku")
}

fn quote_text(note: &Value) -> Option<String> {
    note.get("quoteRaw")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .or_else(|| {
            note.get("quoteExact")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
        })
}

fn append_note_markdown(parts: &mut Vec<String>, index: usize, note: &Value, include_replies: bool) {
    let kind = if note.get("kind").and_then(Value::as_str) == Some("question") {
        "问答"
    } else {
        "笔记"
    };
    let unresolved = note
        .get("status")
        .and_then(Value::as_str)
        .is_some_and(|status| status != "resolved");
    parts.push(format!(
        "### {kind} {}{}",
        index + 1,
        if unresolved { "（未解决）" } else { "" }
    ));
    parts.push(String::new());
    if let Some(quote) = quote_text(note) {
        let raw = note
            .get("quoteRaw")
            .and_then(Value::as_str)
            .map(str::trim)
            .is_some_and(|v| !v.is_empty());
        let lang = note
            .get("snippetLanguage")
            .and_then(Value::as_str)
            .unwrap_or("");
        if raw && !lang.is_empty() {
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
            for reply in replies {
                if reply.get("author").and_then(Value::as_str) != Some("assistant") {
                    continue;
                }
                parts.push("**助手回复**".to_string());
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

fn compose_notes(markdown: &str, notes: &[Value], include_replies: bool) -> String {
    if notes.is_empty() {
        return markdown.to_string();
    }
    let mut parts = vec![
        markdown.trim_end().to_string(),
        String::new(),
        "## 附：笔记与问答".to_string(),
        String::new(),
    ];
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

fn redact_secrets(text: &str) -> String {
    let kv = regex::Regex::new(
        r"(?i)((?:token|secret|password|passwd|cookie|ak|sk|access[_-]?key|secret[_-]?key)\s*[=:]\s*)[^\s,;]+",
    )
    .expect("secret kv regex");
    let query =
        regex::Regex::new(r"(?i)((?:token|secret|password|ak|sk)=)[^&\s]+").expect("secret query");
    let redacted = kv.replace_all(text, "${1}[redacted]");
    query.replace_all(&redacted, "${1}[redacted]").to_string()
}

fn auth_failure(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("401")
        || lower.contains("403")
        || lower.contains("unauthorized")
        || lower.contains("forbidden")
        || text.contains("认证")
        || text.contains("鉴权")
}

fn parse_dsh_json(output: &str) -> Option<Value> {
    let trimmed = output.trim();
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        if value.is_object() {
            return Some(value);
        }
    }
    let fence = regex::Regex::new(r"(?s)```(?:json)?\s*(\{.*?\})\s*```").ok()?;
    let mut matched = None;
    for cap in fence.captures_iter(trimmed) {
        if let Some(m) = cap.get(1) {
            if let Ok(value) = serde_json::from_str::<Value>(m.as_str()) {
                if value.is_object() {
                    matched = Some(value);
                }
            }
        }
    }
    if matched.is_some() {
        return matched;
    }
    // Fall back to scanning candidate JSON objects from the end.
    for (idx, _) in trimmed.rmatch_indices('{') {
        let mut de = serde_json::Deserializer::from_str(&trimmed[idx..]).into_iter::<Value>();
        if let Some(Ok(value)) = de.next() {
            if value.is_object() && (value.get("ok").is_some() || value.get("docId").is_some()) {
                return Some(value);
            }
        }
    }
    None
}

async fn remote_diagram_count(
    ku_bin: &Path,
    doc_id: &str,
    ctx: &JobContext,
) -> Result<usize, HarnessError> {
    if ctx.cancellation.is_cancelled() {
        return Err(HarnessError::cancelled());
    }
    let output = tokio::process::Command::new("bash")
        .args([
            ku_bin.to_string_lossy().as_ref(),
            "query-content",
            "--doc-id",
            doc_id,
            "--protocol",
            "json",
        ])
        .output()
        .await
        .map_err(|e| io_err("检查远端 Ku 文档流程图失败", e))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let combined = format!("{stdout}\n{stderr}");
    if !output.status.success() {
        if auth_failure(&combined) {
            return Err(HarnessError::permanent(
                "知识库认证失败（401/403）。请通过 ugate-auth 重新登录后重试。",
            ));
        }
        return Ok(0);
    }
    Ok(regex::Regex::new(r#""type"\s*:\s*"diagram""#)
        .expect("diagram regex")
        .find_iter(&stdout)
        .count())
}

#[allow(clippy::too_many_arguments)]
fn build_publish_prompt(
    payload: &PublishPayload,
    article_title: &str,
    staging: &Path,
    input: &Path,
    output: &Path,
    meta: &Path,
    cache: &Path,
    scripts_dir: &Path,
    ku_bin: &Path,
    wait_sec: &str,
    retries: &str,
) -> String {
    let md_to_ku = scripts_dir.join("md_to_ku.py");
    let verify = scripts_dir.join("ku_publish_verify.py");
    let reuse = payload.reuse_existing_images != Some(false);
    let allow_diagram = payload.confirm_diagram_overwrite == Some(true);
    let params = json!({
        "slug": payload.slug,
        "articleTitle": article_title,
        "mode": payload.mode,
        "docId": payload.doc_id,
        "title": payload.title.clone().unwrap_or_else(|| article_title.to_string()),
        "repoId": payload.repo_id,
        "parentDocId": payload.parent_doc_id,
        "username": payload.username,
        "reuseExistingImages": reuse,
        "confirmDiagramOverwrite": allow_diagram,
        "verifyWaitSec": wait_sec,
        "verifyRetries": retries,
        "paths": {
            "stagingDir": staging,
            "inputMarkdown": input,
            "outputMarkdown": output,
            "metaJson": meta,
            "imageCacheJson": cache,
            "mdToKuScript": md_to_ku,
            "verifyScript": verify,
            "kuBin": ku_bin,
        }
    });
    format!(
        "请按照 `ku-md-upload` 规范，将暂存目录中的文章发布到如流知识库（Ku）并完成 JSON 回读验证。\n\n任务参数：\n```json\n{}\n```\n\n执行要求：\n1. 仅读取和修改 stagingDir 下的 `inputMarkdown` 及产物文件，绝不修改原文章目录。\n2. 若 `mode == \"create\"`，先用 `bash <kuBin> create-doc --create-mode=empty --title ...`（可选 `--repo-id` / `--parent-doc-id`）创建空文档并获取 `docGuid` 与 `url`。\n3. 若 `mode == \"update\"`，先用 `bash <kuBin> query-content --doc-id <docId> --protocol json` 确认是否存在原生 `type: \"diagram\"`；若存在且 `confirmDiagramOverwrite != true`，立即中止并返回 `ok: false`。\n4. 先运行 `python3 <mdToKuScript> --input <inputMarkdown> --doc-id <docId> --output <outputMarkdown> --meta <metaJson> --ku-bin <kuBin> --dry`，根据规范直接修复 `inputMarkdown` 中的 Knowledge Sea 专属阅读标记（`==...==`、`::...::`）、粗体隐患（`bold_hazards`）、过长标题（`long_headings`）、JSX 裸 `<` 行警告及失效本地非图片链接，并在 `fixesApplied` 中简述修改。\n5. 再运行 `python3 <mdToKuScript>` 带 `--img-cache <imageCacheJson> --upload-images`{} 生成最终 `<outputMarkdown>` 和 `<metaJson>`。\n6. 最后运行 `python3 <verifyScript> --doc-id <docId> --username <username> --markdown <outputMarkdown> --meta <metaJson> --wait <verifyWaitSec> --retries <verifyRetries> --ku-bin <kuBin>`{}，必须等待退出码 0 且回读 `VERIFIED` 通过。\n7. 全程严禁打印或返回任何 token/AK/SK/cookie；最终仅输出约定的 JSON 对象。",
        serde_json::to_string_pretty(&params).unwrap_or_default(),
        if reuse { " --reuse-existing-images" } else { "" },
        if allow_diagram { " --allow-diagram-overwrite" } else { "" },
    )
}

pub async fn execute(ctx: &JobContext, payload: &PublishPayload) -> Result<Value, HarnessError> {
    let mut payload = payload.clone();
    let settings = ctx.state.get_publish_settings().map_err(HarnessError::from)?;
    settings_default(&settings, "uuapUsername", &mut payload.username);
    settings_default(&settings, "kuRepoId", &mut payload.repo_id);
    settings_default(&settings, "kuParentDocId", &mut payload.parent_doc_id);
    let ku_bin = resolve_ku_bin(&settings, payload.ku_bin_path.as_deref());
    if payload.username.as_deref().unwrap_or("").trim().is_empty() {
        return Err(HarnessError::permanent(
            "缺少 uuapUsername，请先填写发布设置",
        ));
    }
    if !ku_bin.is_file() {
        return Err(HarnessError::permanent(format!(
            "未找到 ku CLI：{}",
            ku_bin.display()
        )));
    }

    let content = ctx.load_for_job()?;
    let article = content
        .articles
        .iter()
        .find(|article| article.slug == payload.slug)
        .ok_or_else(|| HarnessError::permanent(format!("文章不存在：{}", payload.slug)))?;

    let mut notes = payload.notes.clone().unwrap_or_default();
    if notes.is_empty() && payload.include_notes != Some(false) {
        let wanted = payload.note_ids.clone().unwrap_or_default();
        let db_notes = ctx
            .state
            .list_notes(Some(&payload.slug))
            .map_err(HarnessError::from)?;
        let ids = db_notes
            .iter()
            .map(|note| note.id.clone())
            .collect::<Vec<_>>();
        let replies = ctx.state.list_replies(&ids).map_err(HarnessError::from)?;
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
                        "author": if matches!(reply.author, crate::domain::ReplyAuthor::Assistant) { "assistant" } else { "user" },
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
    let markdown = compose_notes(&article.markdown, &notes, payload.include_replies != Some(false));

    // Defense-in-depth native <diagram> guard before invoking DSH.
    if payload.mode == "update" {
        if let Some(doc_id) = payload.doc_id.as_deref() {
            let diagrams = remote_diagram_count(&ku_bin, doc_id, ctx).await?;
            if diagrams > 0 && payload.confirm_diagram_overwrite != Some(true) {
                return Err(HarnessError::permanent(format!(
                    "目标文档包含 {diagrams} 个原生流程图，覆盖发布将替换它们；请勾选确认覆盖流程图后重试"
                )));
            }
        }
    }

    let staging = prepare_staging(&ctx.root, &ctx.job.id)?;
    let result = async {
        let assets = ctx
            .root
            .join("content/articles")
            .join(&payload.slug)
            .join("assets");
        if assets.is_dir() {
            copy_dir_recursive(&assets, &staging.join("assets"))
                .map_err(|e| io_err("复制文章资源失败", e))?;
        }
        let input = staging.join("input.md");
        let converted = staging.join("ku-payload.md");
        let meta = staging.join("ku-meta.json");
        let cache = ctx.root.join(".data/ku-image-cache.json");
        std::fs::write(&input, &markdown).map_err(|e| io_err("写入发布 Markdown 失败", e))?;

        let scripts_dir = crate::workspace::resolve_publish_scripts_dir(&ctx.root);
        let wait_sec = std::env::var("KU_VERIFY_WAIT").unwrap_or_else(|_| "15".into());
        let retries = std::env::var("KU_VERIFY_RETRIES").unwrap_or_else(|_| "4".into());
        let user_prompt = build_publish_prompt(
            &payload,
            &article.title,
            &staging,
            &input,
            &converted,
            &meta,
            &cache,
            &scripts_dir,
            &ku_bin,
            &wait_sec,
            &retries,
        );
        let request = HarnessRequest {
            job_id: ctx.job.id.clone(),
            job_type: ctx.job.job_type.clone(),
            profile: ctx.profile.clone(),
            system_prompt: prompts::ku_publish_system_prompt_with_root(Some(&ctx.root)),
            user_prompt,
            article_title: Some(article.title.clone()),
            repos: vec![],
            working_dir: Some(staging.clone()),
            draft_store: None,
            workspace_root: Some(ctx.root.clone()),
            cancellation: ctx.cancellation.clone(),
            on_log: ctx.on_log.clone(),
        };
        let dsh_result = ctx.adapter.run(&request).await.map_err(|err| {
            let clean = redact_secrets(&err.message);
            if auth_failure(&clean) {
                HarnessError::permanent(
                    "知识库认证失败（401/403）。请通过 ugate-auth 重新登录后重试。",
                )
            } else if err.retryable {
                HarnessError::retryable(clean)
            } else {
                HarnessError::permanent(clean)
            }
        })?;
        if ctx.cancellation.is_cancelled() {
            return Err(HarnessError::cancelled());
        }

        let parsed = parse_dsh_json(&dsh_result.output_text).ok_or_else(|| {
            HarnessError::retryable(format!(
                "DSH 未返回可解析的 Ku 发布 JSON 结果：{}",
                redact_secrets(
                    &dsh_result
                        .output_text
                        .chars()
                        .take(300)
                        .collect::<String>()
                )
            ))
        })?;

        let ok = parsed.get("ok").and_then(Value::as_bool) == Some(true);
        let verified = parsed.get("verified").and_then(Value::as_bool) == Some(true);
        if !ok || !verified {
            let err_text = redact_secrets(
                parsed
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("DSH 发布未通过 Ku 回读验证"),
            );
            if auth_failure(&err_text) {
                return Err(HarnessError::permanent(
                    "知识库认证失败（401/403）。请通过 ugate-auth 重新登录后重试。",
                ));
            }
            if err_text.contains("原生流程图") || err_text.contains("diagram") {
                return Err(HarnessError::permanent(err_text));
            }
            return Err(HarnessError::retryable(err_text));
        }

        let doc_id = parsed
            .get("docId")
            .and_then(Value::as_str)
            .filter(|v| !v.trim().is_empty())
            .map(str::to_string)
            .or_else(|| payload.doc_id.clone().filter(|v| !v.trim().is_empty()))
            .ok_or_else(|| HarnessError::retryable("DSH 返回缺少 docId"))?;
        let doc_url = parsed
            .get("docUrl")
            .and_then(Value::as_str)
            .filter(|v| !v.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("https://ku.baidu-int.com/knowledge/{doc_id}"));

        let output_md = std::fs::read_to_string(&converted).unwrap_or_else(|_| markdown.clone());
        let payload_hash = format!("{:x}", Sha256::digest(output_md.as_bytes()));
        let meta_value = std::fs::read_to_string(&meta)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .or_else(|| parsed.get("meta").cloned())
            .unwrap_or_else(|| json!({}));

        let result_value = json!({
            "ok": true,
            "engine": "dsh",
            "docId": doc_id,
            "docUrl": doc_url,
            "verified": true,
            "verifiedCounts": parsed.get("verifiedCounts").cloned().unwrap_or_else(|| json!({})),
            "fixesApplied": parsed.get("fixesApplied").cloned().unwrap_or_else(|| json!([])),
            "warnings": parsed.get("warnings").cloned().unwrap_or_else(|| json!([])),
            "meta": meta_value,
            "payloadHash": payload_hash,
        });
        let verified_at = crate::store::db::now_iso();
        ctx.state
            .upsert_publish_target(
                &payload.slug,
                "baidu-ku",
                result_value["docId"].as_str().unwrap_or(""),
                result_value["docUrl"].as_str(),
                payload.repo_id.as_deref(),
                payload.parent_doc_id.as_deref(),
                Some(&ctx.job.id),
                result_value["payloadHash"].as_str(),
                Some(&verified_at),
            )
            .map_err(HarnessError::from)?;
        Ok(result_value)
    }
    .await;
    let _ = std::fs::remove_dir_all(staging_dir(&ctx.root, &ctx.job.id));
    result
}
