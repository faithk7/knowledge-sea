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
    let quote = note.quote_exact.clone().or_else(|| {
        note.quote_raw
            .as_deref()
            .map(crate::content::blocks::normalize_block_text)
            .filter(|value| !value.is_empty())
    });
    if let Some(quote) = quote {
        let exact_candidates = blocks
            .iter()
            .filter(|b| b.text.contains(&quote))
            .cloned()
            .collect::<Vec<_>>();
        if exact_candidates.is_empty() {
            return None;
        }
        if let Some(block) = exact_candidates.iter().find(|b| {
            let Some(index) = b.text.find(&quote) else {
                return false;
            };
            let char_index = b.text[..index].chars().count();
            let quote_chars = char_len(&quote);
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
        if let Some(block) = exact_candidates
            .iter()
            .find(|b| Some(&b.id) == note.block_id.as_ref())
        {
            return Some(block.clone());
        }
        return exact_candidates.first().cloned();
    }
    note.block_id.as_ref().and_then(|block_id| {
        blocks
            .iter()
            .find(|block| &block.id == block_id)
            .cloned()
    })
}

fn enum_kind_name(kind: crate::domain::SnippetKind) -> &'static str {
    match kind {
        crate::domain::SnippetKind::Paragraph => "paragraph",
        crate::domain::SnippetKind::Heading => "heading",
        crate::domain::SnippetKind::Code => "code",
        crate::domain::SnippetKind::Quote => "quote",
        crate::domain::SnippetKind::ListItem => "list-item",
        crate::domain::SnippetKind::Table => "table",
    }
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

    let note_quote = note
        .quote_raw
        .as_deref()
        .or(note.quote_exact.as_deref())
        .unwrap_or("");
    let quote_meta = format!(
        "片段类型：{}\n语言：{}\n锚定章节：{}\n引用片段：\n{}",
        note.snippet_kind
            .map(enum_kind_name)
            .unwrap_or("未标记"),
        note.snippet_language.as_deref().unwrap_or("无"),
        note.anchor_section
            .as_deref()
            .or(anchored.as_ref().and_then(|block| block.section.as_deref()))
            .unwrap_or("未知"),
        note_quote
    );
    if let Some(anchored) = anchored {
        add(
            "锚定片段与所属章节",
            format!(
                "章节：{}\n锚定内容：{}\n{}",
                anchored.section.as_deref().unwrap_or("未分节"),
                anchored.text,
                quote_meta
            ),
            None,
        );
    } else if !note_quote.is_empty() {
        add(
            "历史引用片段（未锚定）",
            format!(
                "注意：该引用片段来自文章先前版本，当前正文未找到精确匹配，请直接基于该片段本身与笔记作答，不要假设它仍存在于当前正文。\n{quote_meta}"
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
