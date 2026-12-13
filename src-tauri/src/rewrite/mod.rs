use crate::domain::{Article, Note, NoteKind, NoteReply, ReplyAuthor};
use crate::qa::resolve_anchor;

fn char_len(text: &str) -> usize {
    text.chars().count()
}
fn take_chars(text: &str, count: usize) -> String {
    text.chars().take(count).collect()
}
fn take(text: &str, budget: usize) -> String {
    if char_len(text) <= budget {
        return text.to_string();
    }
    let suffix = "\n……（已裁剪）";
    let suffix_len = char_len(suffix);
    if budget <= suffix_len {
        return take_chars(text, budget);
    }
    format!("{}{}", take_chars(text, budget - suffix_len), suffix)
}

pub const DEFAULT_REWRITE_INSTRUCTION: &str = "请在不改变文章核心事实与结构的前提下，吸收下列笔记与问答中的澄清、补充和批评，重写出更准确、更易读、图解与代码证据更充分的版本；同时检查并完善文末「## 参考来源」，按「### 目标仓库与核心源码」「### 相关高星 GitHub 仓库」「### 相关深度文章与官方资料」三分组补充经检索核验的高星仓库与深度资料（保留已有核验引用，严禁虚构链接，并同步至 frontmatter 的 source.references）。";

/// 组装改写上下文；改写指令与基础改写指引完整保留，正文在剩余预算内裁剪。
pub fn build_rewrite_context(
    article: &Article,
    instruction: &str,
    notes: &[Note],
    replies: &[NoteReply],
    budget_chars: usize,
    use_deepwiki: bool,
    include_replies: Option<bool>,
) -> String {
    let user_instruction = instruction.trim();
    let instruction = if user_instruction.is_empty() {
        DEFAULT_REWRITE_INSTRUCTION
    } else {
        user_instruction
    };
    let include_replies = include_replies.unwrap_or(true);
    let fixed = format!("# 改写指令（完整保留）\n{instruction}");
    let trailing_guidance =
        if !user_instruction.is_empty() && user_instruction != DEFAULT_REWRITE_INSTRUCTION {
            format!("\n\n# 基础改写指引（始终遵守）\n{DEFAULT_REWRITE_INSTRUCTION}")
        } else {
            String::new()
        };
    let mut remaining = budget_chars
        .saturating_sub(char_len(&fixed))
        .saturating_sub(char_len(&trailing_guidance));
    let mut parts = vec![fixed];

    let mut add = |title: &str, body: String, priority_size: Option<usize>| {
        let header = format!("\n\n# {title}\n");
        let body_budget = remaining
            .saturating_sub(char_len(&header))
            .min(priority_size.unwrap_or_else(|| char_len(&body)));
        if body.is_empty() || body_budget == 0 {
            return;
        }
        let chunk = format!("{header}{}", take(&body, body_budget));
        remaining = remaining.saturating_sub(char_len(&chunk));
        parts.push(chunk);
    };

    if !notes.is_empty() {
        let mut groups: Vec<(String, Vec<String>)> = Vec::new();
        for note in notes {
            let section = resolve_anchor(article, note)
                .and_then(|b| b.section.clone())
                .unwrap_or_else(|| "未分节".into());
            let mut lines = vec![format!(
                "- 类型：{}；状态：{}",
                if note.kind == NoteKind::Question {
                    "问题"
                } else {
                    "笔记"
                },
                serde_json::to_value(note.status)
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_string))
                    .unwrap_or_default()
            )];
            if let Some(quote) = note.quote_raw.as_ref().or(note.quote_exact.as_ref()) {
                lines.push(format!("  引用摘录：{quote}"));
            }
            lines.push(format!(
                "  用户{}：{}",
                if note.kind == NoteKind::Question {
                    "问题"
                } else {
                    "笔记"
                },
                note.body
            ));
            if include_replies {
                for reply in replies.iter().filter(|r| r.note_id == note.id) {
                    lines.push(format!(
                        "  {}：{}",
                        if reply.author == ReplyAuthor::User {
                            "用户追问"
                        } else {
                            "已有回答"
                        },
                        reply.body
                    ));
                }
            }
            if let Some((_, items)) = groups.iter_mut().find(|(name, _)| *name == section) {
                items.push(lines.join("\n"));
            } else {
                groups.push((section, vec![lines.join("\n")]));
            }
        }
        let grouped = groups
            .into_iter()
            .map(|(section, items)| format!("## {section}\n{}", items.join("\n\n")))
            .collect::<Vec<_>>()
            .join("\n\n");
        add("纳入的笔记与问答（按锚定章节分组）", grouped, None);
    }

    let source = article.source.clone().unwrap_or_default();
    add(
        "原文元数据",
        [
            format!("slug：{}", article.slug),
            format!("title：{}", article.title),
            format!("summary：{}", article.summary),
            format!("topics：{}", article.topics.join(", ")),
            format!("tags：{}", article.tags.join(", ")),
            format!("published_at：{}", article.published_at),
            format!(
                "source.repos：{}",
                if source.repos.is_empty() {
                    "无".into()
                } else {
                    source.repos.join(", ")
                }
            ),
            format!(
                "source.references：{}",
                if source.references.is_empty() {
                    "无".into()
                } else {
                    source.references.join(", ")
                }
            ),
        ]
        .join("\n"),
        None,
    );
    if use_deepwiki && !source.repos.is_empty() {
        add(
            "DeepWiki 提示",
            format!(
                "可使用 DeepWiki MCP 查询这些仓库以核对源码事实：{}",
                source.repos.join(", ")
            ),
            None,
        );
    }
    add(
        "原文完整 Markdown（按剩余预算裁剪）",
        article.markdown.clone(),
        None,
    );
    if !trailing_guidance.is_empty() {
        parts.push(trailing_guidance);
    }
    parts.join("")
}
