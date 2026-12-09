use crate::content::blocks::{extract_blocks, ContentBlock};
use crate::domain::{Article, Note, NoteReply, ReplyAuthor};

fn char_len(text: &str) -> usize {
    text.chars().count()
}
fn take_chars(text: &str, count: usize) -> String {
    text.chars().take(count).collect()
}
fn tail_chars(text: &str, count: usize) -> String {
    let len = char_len(text);
    text.chars().skip(len.saturating_sub(count)).collect()
}
fn slice_chars(text: &str, start: usize, end: usize) -> String {
    text.chars()
        .skip(start)
        .take(end.saturating_sub(start))
        .collect()
}
fn take(text: &str, budget: usize) -> String {
    if char_len(text) <= budget {
        text.to_string()
    } else {
        format!(
            "{}\n……（已裁剪）",
            take_chars(text, budget.saturating_sub(20))
        )
    }
}

pub(crate) fn resolve_anchor(article: &Article, note: &Note) -> Option<ContentBlock> {
    let blocks = extract_blocks(&article.markdown);
    let exact_candidates: Vec<ContentBlock> = note
        .quote_exact
        .as_ref()
        .map(|quote| {
            blocks
                .iter()
                .filter(|b| b.text.contains(quote))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    if let Some(block) = blocks.iter().find(|b| {
        Some(&b.id) == note.block_id.as_ref()
            && note.quote_exact.as_ref().is_none_or(|q| b.text.contains(q))
    }) {
        return Some(block.clone());
    }
    if let Some(block) = blocks
        .iter()
        .find(|b| Some(&b.id) == note.block_id.as_ref())
    {
        return Some(block.clone());
    }
    if let Some(block) = exact_candidates.iter().find(|b| {
        let Some(quote) = note.quote_exact.as_ref() else {
            return false;
        };
        let Some(index) = b.text.find(quote) else {
            return false;
        };
        let char_index = b.text[..index].chars().count();
        let quote_chars = char_len(quote);
        let prefix_ok = note.quote_prefix.as_ref().is_none_or(|prefix| {
            let before = slice_chars(&b.text, char_index.saturating_sub(32), char_index);
            before.ends_with(&tail_chars(prefix, 32))
        });
        let suffix_ok = note.quote_suffix.as_ref().is_none_or(|suffix| {
            let after = slice_chars(
                &b.text,
                char_index + quote_chars,
                char_index + quote_chars + 32,
            );
            after.starts_with(&take_chars(suffix, 32))
        });
        prefix_ok && suffix_ok
    }) {
        return Some(block.clone());
    }
    exact_candidates.first().cloned()
}

/// 按 TypeScript 版的优先级组装问答上下文；用户问题与线程历史永远不截断。
pub fn build_question_context(
    article: &Article,
    note: &Note,
    replies: &[NoteReply],
    budget_chars: usize,
) -> String {
    let anchored = resolve_anchor(article, note);
    let mut thread = format!("问题：{}", note.body);
    for reply in replies {
        thread.push_str("\n\n");
        thread.push_str(if reply.author == ReplyAuthor::User {
            "用户追问"
        } else {
            "已有回答"
        });
        thread.push('：');
        thread.push_str(&reply.body);
    }
    let fixed = format!("# 用户问题与线程（完整保留）\n{thread}\n\n");
    let mut remaining = budget_chars.saturating_sub(char_len(&fixed));
    let mut parts = vec![fixed];

    let mut add = |title: &str, body: String, priority_size: Option<usize>| {
        let header = format!("\n# {title}\n");
        let body_budget = remaining
            .saturating_sub(char_len(&header) + 1)
            .min(priority_size.unwrap_or_else(|| char_len(&body)));
        if body.is_empty() || body_budget == 0 {
            return;
        }
        let chunk = format!("{header}{}\n", take(&body, body_budget));
        remaining = remaining.saturating_sub(char_len(&chunk));
        parts.push(chunk);
    };

    if let Some(anchored) = anchored {
        add(
            "锚定片段与所属章节",
            format!(
                "章节：{}\n锚定内容：{}\n引用：{}",
                anchored.section.as_deref().unwrap_or("未分节"),
                anchored.text,
                note.quote_exact.as_deref().unwrap_or("")
            ),
            None,
        );
    }
    add(
        "文章元数据",
        format!(
            "标题：{}\n摘要：{}\n主题：{}\n标签：{}\n关联仓库：{}",
            article.title,
            article.summary,
            article.topics.join(", "),
            article.tags.join(", "),
            article
                .source
                .as_ref()
                .map(|s| s.repos.join(", "))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "无".into())
        ),
        None,
    );
    let repos = article
        .source
        .as_ref()
        .map(|s| s.repos.clone())
        .unwrap_or_default();
    if !repos.is_empty() {
        add(
            "DeepWiki 提示",
            format!("可使用 DeepWiki MCP 查询这些仓库：{}", repos.join(", ")),
            None,
        );
    }
    add("文章正文（按预算裁剪）", article.markdown.clone(), None);
    parts.join("\n")
}
