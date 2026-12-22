use crate::content::blocks::{normalize_block_text, text_of};
use crate::content::markdown::is_mechanism_diagram;
use crate::content::mermaid::prepare_mermaid;
use crate::harness::{HarnessError, HarnessRequest, HarnessRunner};
use markdown::{mdast::Node, to_mdast, ParseOptions};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::sync::LazyLock;

const MAX_DIAGRAM_BATCH_SIZE: usize = 4;

#[derive(Clone, Serialize)]
struct Gap {
    line: usize,
    section: String,
    text: String,
}

fn diagram(node: &Node) -> bool {
    matches!(node, Node::Code(code) if code.lang.as_deref() == Some("mermaid")
        && matches!(code.value.split_whitespace().next(),
            Some("flowchart" | "sequenceDiagram" | "classDiagram" | "stateDiagram-v2" | "erDiagram"))
        && is_mechanism_diagram(code))
}

fn paragraph_gaps(body: &str) -> Result<Vec<Gap>, HarnessError> {
    let Node::Root(root) =
        to_mdast(body, &ParseOptions::gfm()).map_err(|e| HarnessError::permanent(e.to_string()))?
    else {
        return Err(HarnessError::permanent("无法检查正文图解"));
    };
    let sources =
        Regex::new("(?i)^(参考来源|参考资料|参考文献|延伸阅读|references|sources)$").unwrap();
    let technical =
        Regex::new("(?i)^(机制[^:]*:|mechanism[^:]*:|系统架构|核心运行链路|失败恢复|状态机)")
            .unwrap();
    let intro = Regex::new("(?i)^(导语|引言|前言|序言|introduction)$").unwrap();
    let terms = Regex::new("流程|状态|调用|依赖|重试").unwrap();
    let comparison = Regex::new("(?i)取舍|对比|权衡|trade.?off").unwrap();
    let steps = Regex::new("(?i)先.{1,80}(?:再|然后|随后)|->|→|依赖于|状态转换|状态迁移|失败后.{0,20}(重试|恢复|回滚)|超时后|调用.{1,40}返回|first .{1,80}then |on failure|state transition").unwrap();
    let mut gaps = Vec::new();
    let mut section = String::new();
    let mut references = 0;
    let mut first = false;
    let mut short_slots = 0;
    for (i, node) in root.children.iter().enumerate() {
        if let Node::Heading(h) = node {
            if references > 0 && h.depth > references {
                continue;
            }
            section = normalize_block_text(&text_of(node));
            references = if sources.is_match(&section) {
                h.depth
            } else {
                0
            };
            first = true;
            short_slots = 0;
            continue;
        }
        if references > 0 {
            continue;
        }
        if diagram(node) {
            short_slots = 2;
            first = false;
            continue;
        }
        let prev = i.checked_sub(1).map(|j| &root.children[j]);
        let next = root.children.get(i + 1);
        if short_slots == 2
            && matches!(node, Node::Table(_))
            && matches!(prev, Some(Node::Code(code)) if code.value.trim_start().starts_with("stateDiagram-v2"))
        {
            continue;
        }
        if !matches!(node, Node::Paragraph(_)) {
            short_slots = 0;
            continue;
        }
        let text = normalize_block_text(&text_of(node));
        let long = text.chars().filter(|c| !c.is_whitespace()).count() >= 150;
        let mechanism = first && technical.is_match(&section);
        first = false;
        let covered = short_slots == 2 || (!long && short_slots == 1);
        short_slots = if !long && short_slots == 2 { 1 } else { 0 };
        if text.is_empty() || covered {
            continue;
        }
        let has_steps = steps.is_match(&text);
        if !long && !has_steps && next.is_some_and(diagram) {
            continue;
        }
        if intro.is_match(&section) && !terms.is_match(&text) {
            continue;
        }
        if (comparison.is_match(&section) || comparison.is_match(&text))
            && (matches!(prev, Some(Node::Table(_))) || matches!(next, Some(Node::Table(_))))
        {
            continue;
        }
        if long || mechanism || has_steps {
            gaps.push(Gap {
                line: node.position().unwrap().start.line,
                section: section.clone(),
                text,
            });
        }
    }
    Ok(gaps)
}

#[derive(Deserialize)]
struct Spec {
    line: usize,
    title: String,
    kind: String,
    nodes: Vec<String>,
    edges: Vec<(usize, usize, String)>,
}

// Only KS emits fences and Mermaid syntax. Model output supplies labels and indexed edges.
fn render_diagram(spec: &Spec) -> Option<String> {
    static LABEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\p{L}\p{N} ._-]+$").unwrap());
    static TITLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}\p{P} ]+$").unwrap());
    let label = |s: &str| s.trim().encode_utf16().count() <= 12 && LABEL.is_match(s.trim());
    let title = spec.title.trim();
    if !TITLE.is_match(title)
        || title.encode_utf16().count() > 80
        || !(2..=8).contains(&spec.nodes.len())
        || !(1..=16).contains(&spec.edges.len())
    {
        return None;
    }
    let (header, arrow) = match spec.kind.as_str() {
        "sequence" => ("sequenceDiagram", "->>"),
        "class" => ("classDiagram", "..>"),
        "state" => ("stateDiagram-v2", "-->"),
        "activity" => ("flowchart TD", "-->"),
        _ => return None,
    };
    let mut source = format!("{header}\n  accTitle: {title}");
    let mut names = HashSet::new();
    for (i, name) in spec.nodes.iter().enumerate() {
        let name = name.trim();
        if !label(name) || !names.insert(name) {
            return None;
        }
        source.push_str(&match spec.kind.as_str() {
            "sequence" => format!("\n  participant N{i} as {name}"),
            "state" => format!("\n  state \"{name}\" as N{i}"),
            "class" => format!("\n  class N{i}[\"{name}\"]"),
            _ => format!("\n  N{i}[\"{name}\"]"),
        });
    }
    let mut linked = HashSet::new();
    for &(a, b, ref action) in &spec.edges {
        let action = action.trim();
        if a >= names.len() || b >= names.len() || !label(action) {
            return None;
        }
        linked.extend([a, b]);
        if spec.kind == "activity" {
            source.push_str(&format!("\n  N{a} -->|{action}| N{b}"));
        } else {
            source.push_str(&format!("\n  N{a} {arrow} N{b} : {action}"));
        }
    }
    if linked.len() != names.len() {
        return None;
    }
    prepare_mermaid(&source)
}

fn is_max_tokens_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    message.contains("输出 token 上限")
        || lower.contains("max-tokens")
        || lower.contains("max_tokens")
}

/// Extract diagram spec JSON objects from model output, tolerating markdown fences,
/// surrounding prose, and truncated trailing arrays.
fn extract_spec_values(raw: &str) -> Vec<serde_json::Value> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```JSON"))
        .or_else(|| trimmed.strip_prefix("```"))
        .map(str::trim_start)
        .map(|s| s.strip_suffix("```").unwrap_or(s).trim())
        .unwrap_or(trimmed);
    if let Ok(items) = serde_json::from_str::<Vec<serde_json::Value>>(stripped) {
        return items;
    }
    let mut items = Vec::new();
    let mut in_string = false;
    let mut escape = false;
    let mut depth = 0usize;
    let mut obj_start: Option<usize> = None;
    for (idx, ch) in stripped.char_indices() {
        if in_string {
            if escape {
                escape = false;
            } else if ch == '\\' {
                escape = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => {
                if depth == 0 {
                    obj_start = Some(idx);
                }
                depth += 1;
            }
            '}' => {
                if depth > 0 {
                    depth -= 1;
                    if depth == 0 {
                        if let Some(start) = obj_start.take() {
                            if let Ok(val) =
                                serde_json::from_str::<serde_json::Value>(&stripped[start..=idx])
                            {
                                if val.is_object() {
                                    items.push(val);
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    items
}

fn update_repair_checkpoint_markdown(source: &str, markdown: &str) -> String {
    if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(source) {
        if let Some(obj) = value.as_object_mut() {
            obj.insert(
                "markdown".to_string(),
                serde_json::Value::String(markdown.to_string()),
            );
            if let Ok(serialized) = serde_json::to_string(&value) {
                return serialized;
            }
        }
    }
    source.to_string()
}

fn apply_batch_replies(
    replies: Vec<serde_json::Value>,
    batch_lines: &HashSet<usize>,
    wanted: &mut HashSet<usize>,
    seen: &mut HashSet<String>,
    existing_body: &str,
    lines: &mut [String],
) -> usize {
    let mut inserted = 0usize;
    for item in replies {
        let Ok(spec) = serde_json::from_value::<Spec>(item) else {
            continue;
        };
        if !batch_lines.contains(&spec.line) || !wanted.contains(&spec.line) {
            continue;
        }
        if spec.line == 0 || spec.line > lines.len() {
            continue;
        }
        let Some(chart) = render_diagram(&spec) else {
            continue;
        };
        let key = chart.lines().skip(2).collect::<Vec<_>>().join("\n");
        if existing_body.contains(&key) || !seen.insert(key) {
            continue;
        }
        wanted.remove(&spec.line);
        lines[spec.line - 1].insert_str(0, &format!("```mermaid\n{chart}\n```\n\n"));
        inserted += 1;
    }
    inserted
}

pub(super) async fn illustrate(
    adapter: &dyn HarnessRunner,
    request: &HarnessRequest,
    markdown: String,
    previous: Option<&str>,
    source: &str,
) -> Result<String, HarnessError> {
    let (header, body) = markdown
        .split_once("\n---\n")
        .ok_or_else(|| HarnessError::permanent("缺少正文边界"))?;
    let original = previous
        .map(paragraph_gaps)
        .transpose()?
        .unwrap_or_default();
    let missing = |body: &str| -> Result<Vec<Gap>, HarnessError> {
        let mut unchanged: Vec<_> = original.iter().collect();
        let mut gaps = paragraph_gaps(body)?;
        gaps.retain(|gap| {
            if let Some(i) = unchanged
                .iter()
                .position(|old| old.section == gap.section && old.text == gap.text)
            {
                unchanged.swap_remove(i);
                false
            } else {
                true
            }
        });
        Ok(gaps)
    };
    let mut gaps = missing(body)?;
    if gaps.is_empty() {
        return Ok(markdown);
    }
    let mut current_source = source.to_string();
    if let Some((queue, owner, Some(fingerprint))) = &request.draft_store {
        queue.save_repair_source(&request.job_id, owner, fingerprint, &current_source)?;
    }
    let mut body = body.to_string();
    let mut repair = request.clone();
    repair.job_type = "repair_diagrams".into();
    repair.system_prompt = include_str!("../../../config/prompts/paragraph-diagrams.md").into();
    repair.repos.clear();
    repair.draft_store = None;
    let mut seen = HashSet::new();
    for pass in 1..=2 {
        if repair.cancellation.is_cancelled() {
            return Err(HarnessError::cancelled());
        }
        let mut lines: Vec<_> = body.split('\n').map(str::to_owned).collect();
        let mut wanted: HashSet<_> = gaps.iter().map(|g| g.line).collect();
        let mut pending: VecDeque<Vec<Gap>> = gaps
            .chunks(MAX_DIAGRAM_BATCH_SIZE)
            .map(|chunk| chunk.to_vec())
            .collect();
        let initial_batches = pending.len();
        if initial_batches > 1 {
            repair.log(
                "info",
                &format!(
                    "第 {pass} 轮补图，{} 个段落缺少图解（分 {initial_batches} 批）",
                    gaps.len()
                ),
            );
        } else {
            repair.log(
                "info",
                &format!("第 {pass} 轮补图，{} 个段落缺少图解", gaps.len()),
            );
        }
        let mut batch_index = 0usize;
        while let Some(batch) = pending.pop_front() {
            if repair.cancellation.is_cancelled() {
                return Err(HarnessError::cancelled());
            }
            batch_index += 1;
            if initial_batches > 1 {
                repair.log(
                    "info",
                    &format!("补图批次 {batch_index}（{} 个段落）", batch.len()),
                );
            }
            let batch_lines: HashSet<usize> = batch.iter().map(|g| g.line).collect();
            let mut batch_req = repair.clone();
            batch_req.user_prompt = serde_json::to_string(&batch)?;
            let (output_text, truncated) = match adapter.run(&batch_req).await {
                Ok(result) => (result.output_text, result.truncated),
                Err(err) if is_max_tokens_error(&err.message) => (String::new(), true),
                Err(err) => return Err(err),
            };
            if repair.cancellation.is_cancelled() {
                return Err(HarnessError::cancelled());
            }
            let replies = extract_spec_values(&output_text);
            let inserted = apply_batch_replies(
                replies,
                &batch_lines,
                &mut wanted,
                &mut seen,
                &body,
                &mut lines,
            );
            if inserted > 0 {
                let updated_markdown = format!("{header}\n---\n{}", lines.join("\n"));
                current_source =
                    update_repair_checkpoint_markdown(&current_source, &updated_markdown);
                if let Some((queue, owner, Some(fingerprint))) = &request.draft_store {
                    let _ = queue.save_repair_source(
                        &request.job_id,
                        owner,
                        fingerprint,
                        &current_source,
                    );
                }
            }
            if truncated {
                let remaining: Vec<Gap> = batch
                    .into_iter()
                    .filter(|g| wanted.contains(&g.line))
                    .collect();
                if !remaining.is_empty() {
                    if remaining.len() > 1 {
                        let mid = remaining.len() / 2;
                        let (left, right) = remaining.split_at(mid);
                        repair.log(
                            "warn",
                            &format!(
                                "补图批次达到输出上限，拆分为 {} + {} 个段落继续（保持高思考）",
                                left.len(),
                                right.len()
                            ),
                        );
                        pending.push_front(right.to_vec());
                        pending.push_front(left.to_vec());
                    } else if batch_req.profile.thinking {
                        repair.log(
                            "warn",
                            "单段补图达到输出上限，改用关闭思考重试该段落",
                        );
                        let mut fallback_req = batch_req.clone();
                        fallback_req.profile.thinking = false;
                        fallback_req.user_prompt = serde_json::to_string(&remaining)?;
                        match adapter.run(&fallback_req).await {
                            Ok(result) => {
                                if repair.cancellation.is_cancelled() {
                                    return Err(HarnessError::cancelled());
                                }
                                let fallback_replies = extract_spec_values(&result.output_text);
                                let fallback_lines: HashSet<usize> =
                                    remaining.iter().map(|g| g.line).collect();
                                let fallback_inserted = apply_batch_replies(
                                    fallback_replies,
                                    &fallback_lines,
                                    &mut wanted,
                                    &mut seen,
                                    &body,
                                    &mut lines,
                                );
                                if fallback_inserted > 0 {
                                    let updated_markdown =
                                        format!("{header}\n---\n{}", lines.join("\n"));
                                    current_source = update_repair_checkpoint_markdown(
                                        &current_source,
                                        &updated_markdown,
                                    );
                                    if let Some((queue, owner, Some(fingerprint))) =
                                        &request.draft_store
                                    {
                                        let _ = queue.save_repair_source(
                                            &request.job_id,
                                            owner,
                                            fingerprint,
                                            &current_source,
                                        );
                                    }
                                }
                            }
                            Err(err) if is_max_tokens_error(&err.message) => {}
                            Err(err) => return Err(err),
                        }
                    }
                }
            }
        }
        body = lines.join("\n");
        gaps = missing(&body)?;
        if gaps.is_empty() {
            return Ok(format!("{header}\n---\n{body}"));
        }
    }
    if let Some((queue, owner, _)) = &request.draft_store {
        queue.clear_repair_source(&request.job_id, owner)?;
    }
    let lines = gaps
        .iter()
        .map(|g| g.line.to_string())
        .collect::<Vec<_>>()
        .join("、");
    Err(HarnessError::permanent(format!(
        "补图后正文第 {lines} 行仍缺少图解，未发布"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagram_scope_respects_visible_text_and_markdown_boundaries() {
        let short = "字".repeat(149);
        let long = format!("{short} 字");
        let chart = "```mermaid\nsequenceDiagram\n  accTitle: 提交请求\n  A->>B: 请求\n```";
        let body = format!("**{short}**\n\n{long}\n\n{chart}\n\n{long}\n\n{long}");
        let gaps = paragraph_gaps(&body).unwrap();
        assert_eq!(gaps.iter().map(|g| g.line).collect::<Vec<_>>(), [3, 13]);
        let body = format!("{chart}\n\n先读再写。\n\n超时后回滚。\n\n失败后重试。\n\n> {long}\n\n~~~ts\n{long}\n~~~\n\n## 参考来源\n\n### 仓库\n\n{long}");
        let gaps = paragraph_gaps(&body).unwrap();
        assert_eq!(gaps.len(), 1);
        assert_eq!(gaps[0].text, "失败后重试。");
    }

    #[test]
    fn extract_spec_values_salvages_prose_and_truncated_arrays() {
        let raw = "说明文字：\n```json\n[{\"line\":3,\"kind\":\"sequence\",\"title\":\"第一步\",\"nodes\":[\"A\",\"B\"],\"edges\":[[0,1,\"发\"]]},{\"line\":9,\"kind\":\"state\",\"title\":\"第二步\",\"nodes\":[\"X\",\"Y\"],\"edges\":[[0,1,\"转\"]]},{\"line\":15,\"kind\":\"act";
        let specs = extract_spec_values(raw);
        assert_eq!(specs.len(), 2);
        assert_eq!(specs[0]["line"], 3);
        assert_eq!(specs[1]["line"], 9);
    }

    struct FnAdapter<F>(F);
    impl<F> HarnessRunner for FnAdapter<F>
    where
        F: Fn(&HarnessRequest) -> Result<crate::harness::HarnessResult, HarnessError> + Send + Sync,
    {
        fn id(&self) -> &str {
            "fn-adapter"
        }
        fn run<'a>(&'a self, req: &'a HarnessRequest) -> crate::harness::HarnessFuture<'a> {
            let res = (self.0)(req);
            Box::pin(async move { res })
        }
    }

    fn test_request() -> HarnessRequest {
        use crate::harness::profiles::{
            ApprovalPolicy, BackendConfig, DshApi, HarnessDefaults, HarnessProfile, HarnessTools,
            ReadUrlTool, Reasoning, WebSearchTool,
        };
        HarnessRequest {
            job_id: "job-1".into(),
            job_type: "generate_article".into(),
            profile: HarnessProfile {
                id: "deep-research-default".into(),
                adapter: "deepseek-harness".into(),
                backend: BackendConfig::Dsh {
                    id: "dsh-oneapi".into(),
                    binary: "dsh".into(),
                    dsh_profile: "headless".into(),
                    approval_policy: ApprovalPolicy::Never,
                    permission_mode: Some("read-only".into()),
                    article_workspace_write: true,
                    provider: "oneapi-comate".into(),
                    api: DshApi::AnthropicMessages,
                    base_url: "https://example.invalid".into(),
                    api_key_env: "TEST_KEY".into(),
                    use_dsh_credentials: false,
                    reasoning: Some(Reasoning::Max),
                    patch_path: None,
                },
                model: "test-model".into(),
                timeout_sec: 120,
                idle_timeout_sec: None,
                thinking: true,
                context_budget_chars: 10000,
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
                    output_format: "knowledge-sea-article-v1".into(),
                },
            },
            system_prompt: String::new(),
            user_prompt: String::new(),
            article_title: None,
            repos: vec![],
            working_dir: None,
            draft_store: None,
            workspace_root: None,
            cancellation: tokio_util::sync::CancellationToken::new(),
            on_log: std::sync::Arc::new(|_, _| {}),
            on_activity: None,
        }
    }

    fn unique_spec(line: usize, idx: usize) -> serde_json::Value {
        serde_json::json!({
            "line": line,
            "kind": "sequence",
            "title": format!("第{idx}段链路"),
            "nodes": [format!("组件A{idx}"), format!("组件B{idx}")],
            "edges": [[0, 1, format!("步骤{idx}")]]
        })
    }

    #[tokio::test]
    async fn illustrate_batches_bisects_at_high_thinking_and_falls_back_only_on_single_gap() {
        let mut sections = Vec::new();
        for i in 1..=6 {
            sections.push(format!(
                "## 机制{i}：模块{i}\n\n第{i}个模块先校验输入再调度执行并写入持久化状态。"
            ));
        }
        let markdown = format!("---\nslug: test\n---\n\n{}", sections.join("\n\n"));
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(usize, bool)>::new()));
        let calls_ref = calls.clone();
        let adapter = FnAdapter(move |req: &HarnessRequest| {
            let gaps: Vec<serde_json::Value> = serde_json::from_str(&req.user_prompt).unwrap();
            calls_ref
                .lock()
                .unwrap()
                .push((gaps.len(), req.profile.thinking));
            // Simulate first 4-gap batch truncating after 1 complete JSON object:
            // should salvage gap 0 and bisect remaining 3 -> (1, 2) while keeping thinking = true.
            if gaps.len() == 4 {
                let first = unique_spec(gaps[0]["line"].as_u64().unwrap() as usize, 1);
                return Ok(crate::harness::HarnessResult {
                    output_text: format!("[{first},{{\"line\":999,\"kind\":\"seq"),
                    truncated: true,
                    ..Default::default()
                });
            }
            // Simulate single-gap batch hitting max-tokens at thinking = true -> should retry with thinking = false.
            if gaps.len() == 1
                && req.profile.thinking
                && gaps[0]["section"]
                    .as_str()
                    .is_some_and(|s| s.contains("模块2"))
            {
                return Ok(crate::harness::HarnessResult {
                    output_text: String::new(),
                    truncated: true,
                    ..Default::default()
                });
            }
            let out: Vec<serde_json::Value> = gaps
                .iter()
                .map(|g| {
                    let line = g["line"].as_u64().unwrap() as usize;
                    unique_spec(line, line)
                })
                .collect();
            Ok(crate::harness::HarnessResult {
                output_text: serde_json::to_string(&out).unwrap(),
                ..Default::default()
            })
        });

        let result = illustrate(&adapter, &test_request(), markdown, None, "{}")
            .await
            .expect("should repair all 6 gaps");
        assert!(paragraph_gaps(result.split_once("\n---\n").unwrap().1)
            .unwrap()
            .is_empty());
        let recorded = calls.lock().unwrap().clone();
        // Batch 1 (4, thinking=true) truncated after salvaging 1 -> bisected into (1, true) + (2, true);
        // the 1-gap batch (机制2) truncated -> retried as (1, false); then Batch 2 (2, true).
        assert_eq!(
            recorded,
            vec![(4, true), (1, true), (1, false), (2, true), (2, true)]
        );
    }
}
