use crate::content::blocks::{normalize_block_text, text_of};
use crate::content::markdown::is_mechanism_diagram;
use crate::content::mermaid::validate_mermaid;
use crate::harness::{HarnessError, HarnessRequest, HarnessRunner};
use markdown::{mdast::Node, to_mdast, ParseOptions};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::LazyLock;

const MAX_DIAGRAM_BATCH_SIZE: usize = 4;
const MAX_LABEL_UTF16: usize = 20;
const MAX_TITLE_UTF16: usize = 80;

#[derive(Clone, Serialize)]
pub(crate) struct Gap {
    pub(crate) line: usize,
    pub(crate) section: String,
    pub(crate) text: String,
    #[serde(rename = "previousError", skip_serializing_if = "Option::is_none")]
    pub(crate) previous_error: Option<String>,
}

fn is_guidepost(text: &str) -> bool {
    static LEAD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:^|[。！？；][ \t]*)(?:读图(?:时|目标|提示|顺序)?|下面(?:按|沿|用|四个|四项|三个|三项|几项|几个)?|下文(?:用|按|从|先)?|以下(?:几|三|四|五)?节|这一节|本节|每个(?:组件|机制|模块|子系统|环节)先|每条链路先|每项先|先按.{0,12}(?:分组|展开))").unwrap()
    });
    static META: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?:展开|拆解|拆开|读图|配图|放图|给.{0,6}图|用图解释|源码(?:证据|路径)|小节|章节|边界说明|设计与实践|小结|迁移的决策|结构—组件|职责和边界|看成同步|先看.{0,20}再看|先判断什么值得保留|贯穿用例)").unwrap()
    });
    static CODE_CALL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"[A-Za-z_][A-Za-z0-9_.]*\(").unwrap()
    });
    !CODE_CALL.is_match(text) && LEAD.is_match(text) && META.is_match(text)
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
    static SOURCES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new("(?i)^(参考来源|参考资料|参考文献|延伸阅读|references|sources)$").unwrap()
    });
    static TECHNICAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new("(?i)^(机制[^:]*:|mechanism[^:]*:|系统架构|核心运行链路|失败恢复|状态机)")
            .unwrap()
    });
    static INTRO: LazyLock<Regex> =
        LazyLock::new(|| Regex::new("(?i)^(导语|引言|前言|序言|introduction)$").unwrap());
    static TERMS: LazyLock<Regex> = LazyLock::new(|| Regex::new("流程|状态|调用|依赖|重试").unwrap());
    static COMPARISON: LazyLock<Regex> =
        LazyLock::new(|| Regex::new("(?i)取舍|对比|权衡|trade.?off").unwrap());
    static STEPS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new("(?i)先.{1,80}(?:再|然后|随后)|->|→|依赖于|状态转换|状态迁移|失败后.{0,20}(重试|恢复|回滚)|超时后|调用.{1,40}返回|first .{1,80}then |on failure|state transition").unwrap()
    });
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
            references = if SOURCES.is_match(&section) {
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
        let guidepost = !long && is_guidepost(&text);
        let mechanism = first && TECHNICAL.is_match(&section) && !guidepost;
        first = false;
        let covered = short_slots == 2 || (!long && short_slots == 1);
        short_slots = if !long && short_slots == 2 { 1 } else { 0 };
        if text.is_empty() || covered {
            continue;
        }
        let has_steps = STEPS.is_match(&text);
        if !long && (!has_steps || guidepost) && next.is_some_and(diagram) {
            continue;
        }
        if guidepost {
            continue;
        }
        if INTRO.is_match(&section) && !TERMS.is_match(&text) {
            continue;
        }
        if (COMPARISON.is_match(&section) || COMPARISON.is_match(&text))
            && (matches!(prev, Some(Node::Table(_))) || matches!(next, Some(Node::Table(_))))
        {
            continue;
        }
        if long || mechanism || has_steps {
            gaps.push(Gap {
                line: node.position().unwrap().start.line,
                section: section.clone(),
                text,
                previous_error: None,
            });
        }
    }
    Ok(gaps)
}

#[derive(Deserialize)]
pub(crate) struct Spec {
    pub(crate) line: usize,
    pub(crate) title: String,
    pub(crate) kind: String,
    pub(crate) nodes: Vec<String>,
    pub(crate) edges: Vec<(usize, usize, String)>,
}

fn check_label(raw: &str, role: &str) -> Result<String, String> {
    static LABEL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[\p{L}\p{N} ._,\-/:：()+（）—–、]+$").unwrap());
    let s = raw.trim();
    if s.is_empty() {
        return Err(format!("label_empty: {role}不能为空"));
    }
    let len = s.encode_utf16().count();
    if len > MAX_LABEL_UTF16 {
        return Err(format!(
            "label_too_long: {role}「{s}」长度 {len} 超过 {MAX_LABEL_UTF16} 字"
        ));
    }
    if !LABEL.is_match(s) {
        return Err(format!(
            "label_bad_char: {role}「{s}」含不允许的字符（禁止换行/引号/尖括号/方括号/花括号/反引号/分号/井号/竖线）"
        ));
    }
    Ok(s.to_string())
}

fn check_title(raw: &str) -> Result<String, String> {
    static TITLE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}\p{P}\p{S} ]+$").unwrap());
    const FORBIDDEN: &[char] = &['\r', '\n', '`', '"', '<', '>', '#', ';'];
    let s = raw.trim();
    if s.is_empty() {
        return Err("title_empty: 标题不能为空".into());
    }
    let len = s.encode_utf16().count();
    if len > MAX_TITLE_UTF16 {
        return Err(format!(
            "title_too_long: 标题长度 {len} 超过 {MAX_TITLE_UTF16} 字"
        ));
    }
    if s.chars().any(|c| FORBIDDEN.contains(&c)) || !TITLE.is_match(s) {
        return Err(format!("title_bad_char: 标题「{s}」含不允许的字符"));
    }
    Ok(s.to_string())
}

// Only KS emits fences and Mermaid syntax. Model output supplies labels and indexed edges.
pub(crate) fn render_diagram_detailed(spec: &Spec) -> Result<String, String> {
    let title = check_title(&spec.title)?;
    if !(2..=8).contains(&spec.nodes.len()) {
        return Err(format!(
            "node_count: 节点数 {} 须在 2–8 之间",
            spec.nodes.len()
        ));
    }
    if !(1..=16).contains(&spec.edges.len()) {
        return Err(format!(
            "edge_count: 连线数 {} 须在 1–16 之间",
            spec.edges.len()
        ));
    }
    let (header, arrow) = match spec.kind.as_str() {
        "sequence" => ("sequenceDiagram", "->>"),
        "class" => ("classDiagram", "..>"),
        "state" => ("stateDiagram-v2", "-->"),
        "activity" => ("flowchart TD", "-->"),
        other => {
            return Err(format!(
                "invalid_kind: 不支持的图类型「{other}」，须为 sequence/class/state/activity"
            ))
        }
    };
    let mut source = format!("{header}\n  accTitle: {title}");
    let mut names = HashSet::new();
    for (i, raw_name) in spec.nodes.iter().enumerate() {
        let name = check_label(raw_name, &format!("节点[{i}]"))?;
        if !names.insert(name.clone()) {
            return Err(format!("duplicate_node: 节点「{name}」重复"));
        }
        source.push_str(&match spec.kind.as_str() {
            "sequence" => format!("\n  participant N{i} as \"{name}\""),
            "state" => format!("\n  state \"{name}\" as N{i}"),
            "class" => format!("\n  class N{i}[\"{name}\"]"),
            _ => format!("\n  N{i}[\"{name}\"]"),
        });
    }
    let mut linked = HashSet::new();
    for (idx, &(a, b, ref raw_action)) in spec.edges.iter().enumerate() {
        let action = check_label(raw_action, &format!("动作[{idx}]"))?;
        if a >= names.len() || b >= names.len() {
            return Err(format!(
                "edge_oob: 连线[{idx}] 下标 ({a}, {b}) 超出节点范围 0..{}",
                names.len().saturating_sub(1)
            ));
        }
        linked.extend([a, b]);
        if spec.kind == "activity" {
            source.push_str(&format!("\n  N{a} -->|\"{action}\"| N{b}"));
        } else {
            source.push_str(&format!("\n  N{a} {arrow} N{b} : {action}"));
        }
    }
    if linked.len() != names.len() {
        let unlinked: Vec<_> = (0..names.len())
            .filter(|i| !linked.contains(i))
            .map(|i| i.to_string())
            .collect();
        return Err(format!(
            "disconnected_node: 存在未连线节点下标 {}",
            unlinked.join(",")
        ));
    }
    validate_mermaid(&source).map_err(|err| format!("mermaid_invalid: {}", err.message))
}

#[cfg(test)]
fn render_diagram(spec: &Spec) -> Option<String> {
    render_diagram_detailed(spec).ok()
}

fn is_max_tokens_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    message.contains("输出 token 上限")
        || lower.contains("max-tokens")
        || lower.contains("max_tokens")
}

/// Extract diagram spec JSON objects from model output, tolerating markdown fences,
/// surrounding prose, and truncated trailing arrays.
pub(crate) fn extract_spec_values(raw: &str) -> Vec<serde_json::Value> {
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

pub(crate) fn update_repair_checkpoint_markdown(source: &str, markdown: &str) -> String {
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

struct BatchOutcome {
    inserted: usize,
    skipped: HashMap<usize, String>,
    rejections: HashMap<usize, String>,
    general_errors: Vec<String>,
}

fn apply_batch_replies(
    replies: Vec<serde_json::Value>,
    batch_lines: &HashSet<usize>,
    wanted: &mut HashSet<usize>,
    seen: &mut HashSet<String>,
    existing_body: &str,
    lines: &mut [String],
) -> BatchOutcome {
    let mut outcome = BatchOutcome {
        inserted: 0,
        skipped: HashMap::new(),
        rejections: HashMap::new(),
        general_errors: Vec::new(),
    };
    for item in replies {
        let item_line = item
            .get("line")
            .and_then(|v| v.as_u64())
            .and_then(|v| usize::try_from(v).ok());
        if item.get("skip").and_then(|v| v.as_bool()) == Some(true) {
            if let Some(line) = item_line {
                if batch_lines.contains(&line) && wanted.contains(&line) {
                    let reason = item
                        .get("reason")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("无足够可图解技术关系")
                        .to_string();
                    wanted.remove(&line);
                    outcome.skipped.insert(line, reason);
                }
            }
            continue;
        }
        let spec = match serde_json::from_value::<Spec>(item) {
            Ok(spec) => spec,
            Err(err) => {
                if let Some(line) = item_line {
                    if batch_lines.contains(&line) && wanted.contains(&line) {
                        outcome
                            .rejections
                            .insert(line, format!("spec_invalid: {err}"));
                    }
                } else {
                    outcome
                        .general_errors
                        .push(format!("spec_invalid: {err}"));
                }
                continue;
            }
        };
        if !batch_lines.contains(&spec.line) || !wanted.contains(&spec.line) {
            continue;
        }
        if spec.line == 0 || spec.line > lines.len() {
            outcome
                .rejections
                .insert(spec.line, format!("line_out_of_range: 第 {} 行超出正文", spec.line));
            continue;
        }
        let chart = match render_diagram_detailed(&spec) {
            Ok(chart) => chart,
            Err(reason) => {
                outcome.rejections.insert(spec.line, reason);
                continue;
            }
        };
        let key = chart.lines().skip(2).collect::<Vec<_>>().join("\n");
        if existing_body.contains(&key) || !seen.insert(key) {
            outcome
                .rejections
                .insert(spec.line, "duplicate_diagram: 与已有图解重复".into());
            continue;
        }
        wanted.remove(&spec.line);
        outcome.rejections.remove(&spec.line);
        lines[spec.line - 1].insert_str(0, &format!("```mermaid\n{chart}\n```\n\n"));
        outcome.inserted += 1;
    }
    outcome
}

fn log_batch_outcome(
    repair: &HarnessRequest,
    batch: &[Gap],
    wanted: &HashSet<usize>,
    outcome: &BatchOutcome,
    errors_by_key: &mut HashMap<(String, String), String>,
    skipped_keys: &mut HashSet<(String, String)>,
) {
    let mut skip_notes = Vec::new();
    let mut fail_notes = Vec::new();
    for gap in batch {
        let key = (gap.section.clone(), gap.text.clone());
        if let Some(reason) = outcome.skipped.get(&gap.line) {
            skipped_keys.insert(key);
            skip_notes.push(format!("第 {} 行（{reason}）", gap.line));
        } else if wanted.contains(&gap.line) {
            let reason = outcome
                .rejections
                .get(&gap.line)
                .cloned()
                .unwrap_or_else(|| "model_omitted: 模型未返回该行图解".into());
            errors_by_key.insert(key, reason.clone());
            fail_notes.push(format!("第 {} 行：{reason}", gap.line));
        }
    }
    if !skip_notes.is_empty() {
        repair.log("info", &format!("补图显式跳过：{}", skip_notes.join("；")));
    }
    if !fail_notes.is_empty() || !outcome.general_errors.is_empty() {
        let mut parts = fail_notes;
        parts.extend(outcome.general_errors.iter().cloned());
        repair.log("warn", &format!("补图未通过：{}", parts.join("；")));
    }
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
    let mut skipped_keys: HashSet<(String, String)> = HashSet::new();
    let mut errors_by_key: HashMap<(String, String), String> = HashMap::new();
    let missing = |body: &str,
                   skipped: &HashSet<(String, String)>,
                   errors: &HashMap<(String, String), String>|
     -> Result<Vec<Gap>, HarnessError> {
        let mut unchanged: Vec<_> = original.iter().collect();
        let mut gaps = paragraph_gaps(body)?;
        gaps.retain(|gap| {
            if let Some(i) = unchanged
                .iter()
                .position(|old| old.section == gap.section && old.text == gap.text)
            {
                unchanged.swap_remove(i);
                return false;
            }
            !skipped.contains(&(gap.section.clone(), gap.text.clone()))
        });
        for gap in &mut gaps {
            gap.previous_error = errors
                .get(&(gap.section.clone(), gap.text.clone()))
                .cloned();
        }
        Ok(gaps)
    };
    let mut gaps = missing(body, &skipped_keys, &errors_by_key)?;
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
            let outcome = apply_batch_replies(
                replies,
                &batch_lines,
                &mut wanted,
                &mut seen,
                &body,
                &mut lines,
            );
            if outcome.inserted > 0 {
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
            let remaining: Vec<Gap> = batch
                .iter()
                .filter(|g| wanted.contains(&g.line))
                .cloned()
                .collect();
            if truncated && !remaining.is_empty() {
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
                    continue;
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
                            let fallback_outcome = apply_batch_replies(
                                fallback_replies,
                                &fallback_lines,
                                &mut wanted,
                                &mut seen,
                                &body,
                                &mut lines,
                            );
                            if fallback_outcome.inserted > 0 {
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
                            log_batch_outcome(
                                &repair,
                                &remaining,
                                &wanted,
                                &fallback_outcome,
                                &mut errors_by_key,
                                &mut skipped_keys,
                            );
                        }
                        Err(err) if is_max_tokens_error(&err.message) => {
                            log_batch_outcome(
                                &repair,
                                &remaining,
                                &wanted,
                                &outcome,
                                &mut errors_by_key,
                                &mut skipped_keys,
                            );
                        }
                        Err(err) => return Err(err),
                    }
                    continue;
                }
            }
            log_batch_outcome(
                &repair,
                &batch,
                &wanted,
                &outcome,
                &mut errors_by_key,
                &mut skipped_keys,
            );
        }
        body = lines.join("\n");
        gaps = missing(&body, &skipped_keys, &errors_by_key)?;
        if gaps.is_empty() {
            return Ok(format!("{header}\n---\n{body}"));
        }
    }
    let lines = gaps
        .iter()
        .map(|g| g.line.to_string())
        .collect::<Vec<_>>()
        .join("、");
    repair.log(
        "warn",
        &format!("补图后正文第 {lines} 行仍缺少图解，已带警告继续发布"),
    );
    Ok(format!("{header}\n---\n{body}"))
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

    #[test]
    fn exempts_meta_guideposts_and_keeps_technical_step_paragraphs() {
        let chart = "```mermaid\nsequenceDiagram\n  accTitle: 入口\n  A->>B: 请求\n```";
        let tsubunova = "## 核心组件逐一拆解\n\n下面按三个子系统展开：项目语义与执行、修订与交付、接入。每个组件先说明职责和边界，再用图解释关键关系，随后给出源码证据；设计与实践 只保留能直接迁移的一条实践。";
        let zulip = "## 关键机制与设计取舍\n\n下面四个机制最值得迁移。每个机制先给一张图，再给核心代码和边界说明；源码事实与设计推断分开写。";
        let reading_hint = format!(
            "## 系统全景\n\n读图时先看两条入口——MCP 的 stdio 与浏览器的本机 HTTP——如何汇入同一个语义层，再看共享 WASM 内核。\n\n{chart}"
        );
        let tech_steps = "## 组件：Layer 与双画布\n\nNode.draw() 先 drawScene() 再 drawHit()，所以属性变化后两块像素通常一起更新。例外是拖拽或 Transformer 变换期间：shouldDrawHit() 跳过命中图，结束后再补。";
        assert!(paragraph_gaps(tsubunova).unwrap().is_empty());
        assert!(paragraph_gaps(zulip).unwrap().is_empty());
        assert!(paragraph_gaps(&reading_hint).unwrap().is_empty());
        assert_eq!(paragraph_gaps(&tech_steps).unwrap().len(), 1);
    }

    #[test]
    fn render_diagram_detailed_allows_code_punctuation_and_reports_exact_errors() {
        let valid = Spec {
            line: 3,
            title: "调用链 A + B → C".into(),
            kind: "sequence".into(),
            nodes: vec!["drawScene() / 层".into(), "output/mcp: B(1+2)".into()],
            edges: vec![(0, 1, "触发(a, b)：同步".into())],
        };
        assert!(render_diagram_detailed(&valid).is_ok());

        let bad_char = Spec {
            nodes: vec!["A".into(), "B\n```".into()],
            ..Spec {
                line: 3,
                title: "标题".into(),
                kind: "activity".into(),
                nodes: vec![],
                edges: vec![(0, 1, "流转".into())],
            }
        };
        assert!(render_diagram_detailed(&bad_char)
            .unwrap_err()
            .contains("label_bad_char"));

        let oob = Spec {
            line: 3,
            title: "标题".into(),
            kind: "activity".into(),
            nodes: vec!["A".into(), "B".into()],
            edges: vec![(0, 9, "流转".into())],
        };
        assert!(render_diagram_detailed(&oob)
            .unwrap_err()
            .contains("edge_oob"));
        assert!(render_diagram(&oob).is_none());
    }

    #[tokio::test]
    async fn illustrate_feeds_previous_error_honors_skip_and_warns_on_unresolved() {
        let long = "客户端向调度器提交请求。".repeat(14);
        let markdown = format!("---\nslug: test\n---\n\n{long}");
        let logs = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
        let logs_ref = logs.clone();
        let mut req = test_request();
        req.on_log = std::sync::Arc::new(move |level, message| {
            logs_ref
                .lock()
                .unwrap()
                .push((level.to_string(), message.to_string()));
        });
        let seen_prev = std::sync::Arc::new(std::sync::Mutex::new(Option::<String>::None));
        let seen_prev_ref = seen_prev.clone();
        let adapter = FnAdapter(move |req: &HarnessRequest| {
            let gaps: Vec<serde_json::Value> = serde_json::from_str(&req.user_prompt).unwrap();
            let line = gaps[0]["line"].as_u64().unwrap() as usize;
            if let Some(prev) = gaps[0].get("previousError").and_then(|v| v.as_str()) {
                *seen_prev_ref.lock().unwrap() = Some(prev.to_string());
                return Ok(crate::harness::HarnessResult {
                    output_text: "[]".into(),
                    ..Default::default()
                });
            }
            Ok(crate::harness::HarnessResult {
                output_text: serde_json::json!([{
                    "line": line,
                    "kind": "sequence",
                    "title": "标题",
                    "nodes": ["超长节点".repeat(8), "服务端"],
                    "edges": [[0, 1, "提交"]]
                }])
                .to_string(),
                ..Default::default()
            })
        });
        let out = illustrate(&adapter, &req, markdown.clone(), None, "{}")
            .await
            .expect("warn-and-publish should return best markdown");
        assert_eq!(out, markdown);
        assert!(seen_prev
            .lock()
            .unwrap()
            .as_deref()
            .is_some_and(|s| s.contains("label_too_long")));
        assert!(logs
            .lock()
            .unwrap()
            .iter()
            .any(|(l, m)| l == "warn" && m.contains("已带警告继续发布")));

        let skip_logs = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let skip_logs_ref = skip_logs.clone();
        let mut skip_req = test_request();
        skip_req.on_log = std::sync::Arc::new(move |_, m| {
            skip_logs_ref.lock().unwrap().push(m.to_string());
        });
        let skip_calls = std::sync::Arc::new(std::sync::Mutex::new(0usize));
        let skip_calls_ref = skip_calls.clone();
        let skip_adapter = FnAdapter(move |req: &HarnessRequest| {
            *skip_calls_ref.lock().unwrap() += 1;
            let gaps: Vec<serde_json::Value> = serde_json::from_str(&req.user_prompt).unwrap();
            Ok(crate::harness::HarnessResult {
                output_text: serde_json::json!([{
                    "line": gaps[0]["line"],
                    "skip": true,
                    "reason": "纯导览说明"
                }])
                .to_string(),
                ..Default::default()
            })
        });
        let skip_md = "---\nslug: test\n---\n\n## 机制：测试\n\n先说明背景再列出要点。".to_string();
        let skipped_out = illustrate(&skip_adapter, &skip_req, skip_md.clone(), None, "{}")
            .await
            .expect("explicit skip should succeed");
        assert_eq!(skipped_out, skip_md);
        assert_eq!(*skip_calls.lock().unwrap(), 1);
        assert!(skip_logs
            .lock()
            .unwrap()
            .iter()
            .any(|m| m.contains("补图显式跳过") && m.contains("纯导览说明")));
    }
}
