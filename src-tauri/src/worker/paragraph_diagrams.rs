use crate::content::blocks::{normalize_block_text, text_of};
use crate::content::markdown::is_mechanism_diagram;
use crate::content::mermaid::prepare_mermaid;
use crate::harness::{HarnessError, HarnessRequest, HarnessRunner};
use markdown::{mdast::Node, to_mdast, ParseOptions};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::LazyLock;

#[derive(Serialize)]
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
    if let Some((queue, owner, Some(fingerprint))) = &request.draft_store {
        queue.save_repair_source(&request.job_id, owner, fingerprint, source)?;
    }
    let mut body = body.to_string();
    let mut repair = request.clone();
    repair.job_type = "repair_diagrams".into();
    repair.system_prompt = include_str!("../../../config/prompts/paragraph-diagrams.md").into();
    repair.repos.clear();
    repair.draft_store = None;
    for pass in 1..=2 {
        if repair.cancellation.is_cancelled() {
            return Err(HarnessError::cancelled());
        }
        repair.log(
            "info",
            &format!("第 {pass} 轮补图，{} 个段落缺少图解", gaps.len()),
        );
        repair.user_prompt = serde_json::to_string(&gaps)?;
        let result = adapter.run(&repair).await?;
        if repair.cancellation.is_cancelled() {
            return Err(HarnessError::cancelled());
        }
        let output = result.output_text.trim();
        let json = output
            .strip_prefix("```json")
            .or_else(|| output.strip_prefix("```"))
            .and_then(|s| s.strip_suffix("```"))
            .unwrap_or(output);
        let Ok(replies) = serde_json::from_str::<Vec<serde_json::Value>>(json) else {
            continue;
        };
        let mut lines: Vec<_> = body.split('\n').map(str::to_owned).collect();
        let mut wanted: HashSet<_> = gaps.iter().map(|g| g.line).collect();
        let mut seen = HashSet::new();
        for item in replies {
            let Ok(spec) = serde_json::from_value::<Spec>(item) else {
                continue;
            };
            if !wanted.contains(&spec.line) {
                continue;
            }
            let Some(chart) = render_diagram(&spec) else {
                continue;
            };
            let key = chart.lines().skip(2).collect::<Vec<_>>().join("\n");
            if body.contains(&key) || !seen.insert(key) {
                continue;
            }
            wanted.remove(&spec.line);
            lines[spec.line - 1].insert_str(0, &format!("```mermaid\n{chart}\n```\n\n"));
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
}
