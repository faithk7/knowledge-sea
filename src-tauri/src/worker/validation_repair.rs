use super::paragraph_diagrams::{
    extract_spec_values, render_diagram_detailed, update_repair_checkpoint_markdown, Spec,
};
use crate::content::blocks::{normalize_block_text, text_of};
use crate::content::frontmatter::has_frontmatter_like_block_at_start;
use crate::content::markdown::{is_mechanism_diagram, render_markdown, MechanismDiagrams, RenderContext};
use crate::content::mermaid::validate_mermaid;
use crate::harness::{HarnessError, HarnessRequest, HarnessRunner};
use markdown::{mdast::Node, to_mdast, ParseOptions};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;

const MAX_VALIDATION_REPAIR_ROUNDS: usize = 2;

#[derive(Clone, Serialize)]
struct BrokenMermaid {
    line: usize,
    #[serde(skip_serializing)]
    end_line: usize,
    error: String,
    source: String,
    #[serde(rename = "previousError", skip_serializing_if = "Option::is_none")]
    previous_error: Option<String>,
}

#[derive(Clone, Serialize)]
struct MissingMechanism {
    line: usize,
    section: String,
    text: String,
    #[serde(rename = "previousError", skip_serializing_if = "Option::is_none")]
    previous_error: Option<String>,
}

#[derive(Deserialize)]
struct MermaidFixReply {
    line: usize,
    source: String,
}

fn strip_mermaid_fence(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed
        .strip_prefix("```mermaid")
        .or_else(|| trimmed.strip_prefix("```MERMAID"))
        .or_else(|| trimmed.strip_prefix("```"))
    {
        return rest
            .trim_start_matches(['\r', '\n'])
            .strip_suffix("```")
            .unwrap_or(rest)
            .trim()
            .to_string();
    }
    trimmed.to_string()
}

fn visit_nodes<'a>(node: &'a Node, out: &mut Vec<&'a Node>) {
    out.push(node);
    if let Some(children) = node.children() {
        for child in children {
            visit_nodes(child, out);
        }
    }
}

fn find_repair_targets(body: &str, check_mechanisms: bool) -> (Vec<BrokenMermaid>, Vec<MissingMechanism>) {
    let Ok(Node::Root(root)) = to_mdast(body, &ParseOptions::gfm()) else {
        return (Vec::new(), Vec::new());
    };
    let mut all_nodes = Vec::new();
    for child in &root.children {
        visit_nodes(child, &mut all_nodes);
    }
    let mut broken_mermaid = Vec::new();
    for node in all_nodes {
        if let Node::Code(code) = node {
            if code.lang.as_deref() == Some("mermaid") {
                if let Err(err) = validate_mermaid(&code.value) {
                    if let Some(pos) = node.position() {
                        broken_mermaid.push(BrokenMermaid {
                            line: pos.start.line,
                            end_line: pos.end.line,
                            error: err.message,
                            source: code.value.clone(),
                            previous_error: None,
                        });
                    }
                }
            }
        }
    }
    if !check_mechanisms {
        return (broken_mermaid, Vec::new());
    }
    static MECHANISM_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:机制(?:\s*[一二三四五六七八九十\d]+)?|mechanism(?:\s+\d+)?)\s*:\s*\S")
            .expect("mechanism regex")
    });
    struct Section {
        depth: u8,
        title: String,
        line: usize,
        start_idx: usize,
        has_diagram: bool,
    }
    let mut stack: Vec<Section> = Vec::new();
    let mut missing_mechanisms = Vec::new();
    let body_lines: Vec<&str> = body.split('\n').collect();
    let flush = |depth: u8,
                 stack: &mut Vec<Section>,
                 end_line_exclusive: usize,
                 missing: &mut Vec<MissingMechanism>| {
        while stack.last().is_some_and(|s| s.depth >= depth) {
            let section = stack.pop().expect("checked");
            if !section.has_diagram {
                let slice_start = section.start_idx.min(body_lines.len());
                let slice_end = end_line_exclusive.min(body_lines.len()).max(slice_start);
                let excerpt: String = body_lines[slice_start..slice_end]
                    .join("\n")
                    .chars()
                    .take(1500)
                    .collect();
                missing.push(MissingMechanism {
                    line: section.line,
                    section: section.title,
                    text: if excerpt.trim().is_empty() {
                        "请根据章节标题生成对应的机制图解".into()
                    } else {
                        excerpt.trim().to_string()
                    },
                    previous_error: None,
                });
            }
        }
    };
    let broken_lines: HashSet<usize> = broken_mermaid.iter().map(|b| b.line).collect();
    for node in &root.children {
        if let Node::Heading(h) = node {
            let line = node.position().map(|p| p.start.line).unwrap_or(1);
            flush(h.depth, &mut stack, line.saturating_sub(1), &mut missing_mechanisms);
            let title = normalize_block_text(&text_of(node));
            if h.depth >= 2 && MECHANISM_RE.is_match(&title) {
                stack.push(Section {
                    depth: h.depth,
                    title,
                    line,
                    start_idx: node.position().map(|p| p.end.line).unwrap_or(line),
                    has_diagram: false,
                });
            }
        } else if let Some(section) = stack.last_mut() {
            if !section.has_diagram {
                let mut nodes = Vec::new();
                visit_nodes(node, &mut nodes);
                section.has_diagram = nodes.into_iter().any(|n| match n {
                    Node::Code(code) => {
                        is_mechanism_diagram(code)
                            || (code.lang.as_deref() == Some("mermaid")
                                && n.position()
                                    .is_some_and(|p| broken_lines.contains(&p.start.line)))
                    }
                    _ => false,
                });
            }
        }
    }
    flush(1, &mut stack, body_lines.len(), &mut missing_mechanisms);
    (broken_mermaid, missing_mechanisms)
}

fn validate_body(
    staging_dir: &Path,
    line_offset: usize,
    article_slugs: &HashSet<String>,
    mechanism_diagrams: Option<MechanismDiagrams>,
    body: &str,
) -> Vec<String> {
    if has_frontmatter_like_block_at_start(body) {
        return vec!["正文开头疑似残留 YAML frontmatter，拒绝发布".to_string()];
    }
    let mut ctx = RenderContext {
        article_dir: staging_dir.to_path_buf(),
        line_offset,
        article_slugs: article_slugs.clone(),
        errors: Vec::new(),
        assets: Vec::new(),
        headings: None,
        mechanism_diagrams,
    };
    render_markdown(body, &mut ctx);
    ctx.errors
}

pub(super) async fn validate_and_repair(
    adapter: &dyn HarnessRunner,
    request: &HarnessRequest,
    staging_dir: &Path,
    article_slugs: &HashSet<String>,
    mechanism_diagrams: Option<MechanismDiagrams>,
    markdown: String,
    source: &str,
) -> Result<String, HarnessError> {
    let Some((header, initial_body)) = markdown.split_once("\n---\n") else {
        return Err(HarnessError::permanent("缺少正文边界"));
    };
    let line_offset = header.split('\n').count() + 1;
    let mut body = initial_body.to_string();
    let mut errors = validate_body(staging_dir, line_offset, article_slugs, mechanism_diagrams, &body);
    if errors.is_empty() {
        return Ok(markdown);
    }
    let mut current_source = source.to_string();
    if let Some((queue, owner, Some(fingerprint))) = &request.draft_store {
        let _ = queue.save_repair_source(&request.job_id, owner, fingerprint, &current_source);
    }
    let mut mermaid_errors: HashMap<String, String> = HashMap::new();
    let mut mechanism_errors: HashMap<String, String> = HashMap::new();
    for round in 1..=MAX_VALIDATION_REPAIR_ROUNDS {
        if request.cancellation.is_cancelled() {
            return Err(HarnessError::cancelled());
        }
        let (mut broken_mermaid, mut missing_mechanisms) =
            find_repair_targets(&body, mechanism_diagrams.is_some());
        if broken_mermaid.is_empty() && missing_mechanisms.is_empty() {
            break;
        }
        for target in &mut broken_mermaid {
            target.previous_error = mermaid_errors.get(target.source.trim()).cloned();
        }
        for target in &mut missing_mechanisms {
            target.previous_error = mechanism_errors.get(&target.section).cloned();
        }
        let mut lines: Vec<String> = body.split('\n').map(str::to_owned).collect();
        let mut edits: Vec<(usize, usize, String)> = Vec::new();
        let mut changed = false;

        if !broken_mermaid.is_empty() {
            request.log(
                "warn",
                &format!(
                    "第 {round} 轮发布前校验修复：{} 个 Mermaid 代码块未通过校验",
                    broken_mermaid.len()
                ),
            );
            let mut repair = request.clone();
            repair.job_type = "repair_diagrams".into();
            repair.repos.clear();
            repair.draft_store = None;
            repair.system_prompt =
                include_str!("../../../config/prompts/validation-repair.md").into();
            repair.user_prompt = serde_json::to_string(&broken_mermaid)?;
            let result = adapter.run(&repair).await?;
            if request.cancellation.is_cancelled() {
                return Err(HarnessError::cancelled());
            }
            let by_line: HashMap<usize, &BrokenMermaid> =
                broken_mermaid.iter().map(|b| (b.line, b)).collect();
            let mut fixed_lines = HashSet::new();
            for item in extract_spec_values(&result.output_text) {
                let Ok(reply) = serde_json::from_value::<MermaidFixReply>(item) else {
                    continue;
                };
                let Some(target) = by_line.get(&reply.line) else {
                    continue;
                };
                if fixed_lines.contains(&reply.line) {
                    continue;
                }
                let cleaned = strip_mermaid_fence(&reply.source);
                match validate_mermaid(&cleaned) {
                    Ok(_) => {
                        if target.line >= 1 && target.end_line <= lines.len() && target.line <= target.end_line {
                            let opening_line = &lines[target.line - 1];
                            let indent_len = opening_line
                                .bytes()
                                .take_while(|b| *b == b' ' || *b == b'\t')
                                .count();
                            let trimmed_open = &opening_line[indent_len..];
                            if trimmed_open.starts_with('>') {
                                let msg = "blockquote_fence: 引用块内的 Mermaid 围栏跳过自动替换".to_string();
                                mermaid_errors.insert(target.source.trim().to_string(), msg.clone());
                                request.log(
                                    "warn",
                                    &format!("Mermaid 修复跳过（第 {} 行）：{msg}", target.line + line_offset),
                                );
                                continue;
                            }
                            let indent = &opening_line[..indent_len];
                            let indented_body = cleaned
                                .split('\n')
                                .map(|line| {
                                    if line.is_empty() {
                                        String::new()
                                    } else {
                                        format!("{indent}{line}")
                                    }
                                })
                                .collect::<Vec<_>>()
                                .join("\n");
                            edits.push((
                                target.line,
                                target.end_line,
                                format!("{indent}```mermaid\n{indented_body}\n{indent}```"),
                            ));
                            fixed_lines.insert(reply.line);
                            mermaid_errors.remove(target.source.trim());
                            changed = true;
                        }
                    }
                    Err(err) => {
                        mermaid_errors.insert(target.source.trim().to_string(), err.message.clone());
                        request.log(
                            "warn",
                            &format!(
                                "Mermaid 修复未通过（第 {} 行）：{}",
                                target.line + line_offset,
                                err.message
                            ),
                        );
                    }
                }
            }
            for target in &broken_mermaid {
                if !fixed_lines.contains(&target.line)
                    && !mermaid_errors.contains_key(target.source.trim())
                {
                    mermaid_errors.insert(
                        target.source.trim().to_string(),
                        "model_omitted: 模型未返回该 Mermaid 代码块修复结果".into(),
                    );
                }
            }
        }

        if !missing_mechanisms.is_empty() {
            request.log(
                "warn",
                &format!(
                    "第 {round} 轮发布前校验修复：{} 个「机制：」章节缺少图解",
                    missing_mechanisms.len()
                ),
            );
            let mut repair = request.clone();
            repair.job_type = "repair_diagrams".into();
            repair.repos.clear();
            repair.draft_store = None;
            repair.system_prompt =
                include_str!("../../../config/prompts/paragraph-diagrams.md").into();
            repair.user_prompt = serde_json::to_string(&missing_mechanisms)?;
            let result = adapter.run(&repair).await?;
            if request.cancellation.is_cancelled() {
                return Err(HarnessError::cancelled());
            }
            let by_line: HashMap<usize, &MissingMechanism> =
                missing_mechanisms.iter().map(|m| (m.line, m)).collect();
            let mut fixed_lines = HashSet::new();
            for item in extract_spec_values(&result.output_text) {
                let item_line = item
                    .get("line")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| usize::try_from(v).ok());
                let Ok(spec) = serde_json::from_value::<Spec>(item) else {
                    if let Some(line) = item_line {
                        if let Some(target) = by_line.get(&line) {
                            mechanism_errors
                                .insert(target.section.clone(), "spec_invalid: 图解 JSON 无效".into());
                        }
                    }
                    continue;
                };
                let Some(target) = by_line.get(&spec.line) else {
                    continue;
                };
                if fixed_lines.contains(&spec.line) {
                    continue;
                }
                match render_diagram_detailed(&spec) {
                    Ok(chart) => {
                        if target.line >= 1 && target.line <= lines.len() {
                            let heading_line = lines[target.line - 1].clone();
                            edits.push((
                                target.line,
                                target.line,
                                format!("{heading_line}\n\n```mermaid\n{chart}\n```"),
                            ));
                            fixed_lines.insert(spec.line);
                            mechanism_errors.remove(&target.section);
                            changed = true;
                        }
                    }
                    Err(reason) => {
                        mechanism_errors.insert(target.section.clone(), reason.clone());
                        request.log(
                            "warn",
                            &format!("机制图解修复未通过（{}）：{reason}", target.section),
                        );
                    }
                }
            }
            for target in &missing_mechanisms {
                if !fixed_lines.contains(&target.line) && !mechanism_errors.contains_key(&target.section) {
                    mechanism_errors
                        .insert(target.section.clone(), "model_omitted: 模型未返回该机制章节图解".into());
                }
            }
        }

        if changed {
            // Apply from bottom to top so earlier line indices remain valid.
            edits.sort_by(|a, b| b.0.cmp(&a.0));
            for (start_line, end_line, replacement) in edits {
                let start = start_line - 1;
                let end = end_line;
                if start < end && end <= lines.len() {
                    let replacement_lines: Vec<String> =
                        replacement.split('\n').map(str::to_owned).collect();
                    lines.splice(start..end, replacement_lines);
                }
            }
            body = lines.join("\n");
            let updated = format!("{header}\n---\n{body}");
            current_source = update_repair_checkpoint_markdown(&current_source, &updated);
            if let Some((queue, owner, Some(fingerprint))) = &request.draft_store {
                let _ = queue.save_repair_source(&request.job_id, owner, fingerprint, &current_source);
            }
        }

        errors = validate_body(staging_dir, line_offset, article_slugs, mechanism_diagrams, &body);
        if errors.is_empty() {
            return Ok(format!("{header}\n---\n{body}"));
        }
    }
    Err(HarnessError::permanent(format!(
        "Markdown 校验失败：{}",
        errors.join("；")
    )))
}
