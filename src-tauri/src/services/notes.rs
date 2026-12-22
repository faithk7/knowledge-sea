use super::{sha256_hex, validate_body_text, validate_text, ServiceError, ServiceResult};
use crate::app_state::AppState;
use crate::content::blocks::extract_blocks;
use crate::domain::{Job, Note, NoteKind, NoteReply, NoteStatus, ReplyAuthor, SnippetKind, Topic, TopicStatus};
use crate::store::state::NoteAnchorMetadata;
use serde::Deserialize;
use serde_json::json;

pub fn list_notes(
    state: &AppState,
    slug: &str,
) -> ServiceResult<(Vec<Note>, Vec<NoteReply>, Vec<String>)> {
    let notes = state.state.list_notes(Some(slug))?;
    let ids = notes.iter().map(|note| note.id.clone()).collect::<Vec<_>>();
    let replies = state.state.list_replies(&ids)?;
    let content = state.load_content()?;
    let repos = content
        .articles
        .iter()
        .find(|article| article.slug == slug)
        .and_then(|article| article.source.as_ref())
        .map(|source| source.repos.clone())
        .unwrap_or_default();
    Ok((notes, replies, repos))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteInput {
    pub kind: NoteKind,
    pub body: String,
    pub block_id: Option<String>,
    pub quote_exact: Option<String>,
    pub quote_prefix: Option<String>,
    pub quote_suffix: Option<String>,
    pub quote_raw: Option<String>,
    pub snippet_kind: Option<SnippetKind>,
    pub snippet_language: Option<String>,
    pub block_index: Option<i64>,
}

fn optional_text(value: Option<&str>, max_chars: usize, field: &str) -> ServiceResult<Option<String>> {
    value
        .map(|text| validate_text(text, max_chars, field))
        .transpose()
}

fn optional_raw_text(
    value: Option<&str>,
    max_chars: usize,
    field: &str,
) -> ServiceResult<Option<String>> {
    let Some(text) = value else { return Ok(None) };
    if text.chars().count() > max_chars {
        return Err(ServiceError::bad(format!(
            "{field} 长度不能超过 {max_chars}"
        )));
    }
    Ok((!text.is_empty()).then(|| text.to_string()))
}

fn valid_language(value: Option<String>) -> ServiceResult<Option<String>> {
    let Some(value) = value else { return Ok(None) };
    if value.chars().count() > 40
        || value.is_empty()
        || !value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '+' | '-'))
    {
        return Err(ServiceError::bad(
            "snippetLanguage 只能包含字母、数字、下划线、加号和连字符，最长 40 字符",
        ));
    }
    Ok(Some(value.to_ascii_lowercase()))
}

pub fn create_note(state: &AppState, slug: &str, input: NoteInput) -> ServiceResult<Note> {
    let body = validate_body_text(&input.body)?;
    let content = state.load_content()?;
    let Some(article) = content.articles.iter().find(|article| article.slug == slug) else {
        return Err(ServiceError::not_found("文章不存在"));
    };
    let quote_exact = optional_text(input.quote_exact.as_deref(), 2000, "quoteExact")?;
    let quote_raw = optional_raw_text(input.quote_raw.as_deref(), 20_000, "quoteRaw")?;
    if input.block_index.is_some_and(|index| index < 0) {
        return Err(ServiceError::bad("blockIndex 必须大于等于 0"));
    }
    let snippet_language = valid_language(input.snippet_language)?;
    let blocks = extract_blocks(&article.markdown);
    let block = input
        .block_id
        .as_ref()
        .and_then(|block_id| blocks.iter().find(|block| &block.id == block_id));
    if input.block_id.is_some() && block.is_none() && quote_exact.is_none() && quote_raw.is_none() {
        return Err(ServiceError::bad(
            "blockId 在当前文章中不存在，且缺少可迁移的引用文本",
        ));
    }
    let metadata = NoteAnchorMetadata {
        quote_raw,
        snippet_kind: input.snippet_kind,
        snippet_language,
        block_index: input.block_index.or_else(|| {
            block
                .and_then(|block| blocks.iter().position(|candidate| candidate.id == block.id))
                .map(|index| index as i64)
        }),
        anchor_section: block.and_then(|block| block.section.clone()),
        anchor_article_updated_at: if input.block_id.is_some() {
            Some(
                article
                    .updated_at
                    .clone()
                    .unwrap_or_else(|| article.published_at.clone()),
            )
        } else {
            None
        },
    };
    let note = state.state.create_note_with_metadata(
        slug,
        input.kind,
        &body,
        input.block_id.as_deref(),
        quote_exact.as_deref(),
        input.quote_prefix.as_deref(),
        input.quote_suffix.as_deref(),
        None,
        &metadata,
    )?;
    Ok(note)
}

pub fn update_note(
    state: &AppState,
    id: &str,
    body: Option<&str>,
    status: Option<NoteStatus>,
) -> ServiceResult<Note> {
    let body = body.map(validate_body_text).transpose()?;
    state
        .state
        .update_note(id, body.as_deref(), status)?
        .ok_or_else(|| ServiceError::not_found("笔记不存在"))
}

pub fn delete_note(state: &AppState, id: &str) -> ServiceResult<()> {
    if state.state.delete_note(id)? {
        Ok(())
    } else {
        Err(ServiceError::not_found("笔记不存在"))
    }
}

fn validate_profile(state: &AppState, profile_id: &str) -> ServiceResult<()> {
    if state.profiles()?.profiles.contains_key(profile_id) {
        Ok(())
    } else {
        Err(ServiceError::bad(format!(
            "未知 Harness Profile：{profile_id}"
        )))
    }
}

pub fn ask_note(
    state: &AppState,
    id: &str,
    profile_id: Option<&str>,
) -> ServiceResult<(Job, bool)> {
    if state.state.get_note(id)?.is_none() {
        return Err(ServiceError::not_found("笔记不存在"));
    }
    let profile = profile_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("repo-qa-default");
    validate_profile(state, profile)?;
    let key = sha256_hex(&format!("answer:{id}"));
    let payload = json!({ "noteId": id });
    let (job, deduplicated) = state.queue.enqueue_job(
        "answer_question",
        &payload,
        profile,
        Some(&key),
        None,
        None,
        None,
    )?;
    state
        .state
        .update_note(id, None, Some(NoteStatus::Queued))?;
    Ok((job, deduplicated))
}

pub fn commentary_note(
    state: &AppState,
    id: &str,
    profile_id: Option<&str>,
) -> ServiceResult<(Job, bool)> {
    if state.state.get_note(id)?.is_none() {
        return Err(ServiceError::not_found("笔记不存在"));
    }
    let profile = profile_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("repo-qa-default");
    validate_profile(state, profile)?;
    let key = sha256_hex(&format!("commentary:{id}"));
    let payload = json!({ "noteId": id, "mode": "code_commentary" });
    let (job, deduplicated) = state.queue.enqueue_job(
        "answer_question",
        &payload,
        profile,
        Some(&key),
        None,
        None,
        None,
    )?;
    state
        .state
        .update_note(id, None, Some(NoteStatus::Queued))?;
    Ok((job, deduplicated))
}

fn slice_chars(text: &str, start: usize, end: usize) -> String {
    text.chars()
        .skip(start)
        .take(end.saturating_sub(start))
        .collect()
}

fn take_chars(text: &str, count: usize) -> String {
    text.chars().take(count).collect()
}

fn tail_chars(text: &str, count: usize) -> String {
    let len = text.chars().count();
    text.chars().skip(len.saturating_sub(count)).collect()
}

fn quote_context_matches(
    text: &str,
    quote: &str,
    prefix: Option<&str>,
    suffix: Option<&str>,
) -> bool {
    let Some(index) = text.find(quote) else {
        return false;
    };
    let char_index = text[..index].chars().count();
    let quote_chars = quote.chars().count();
    let before = slice_chars(text, char_index.saturating_sub(32), char_index);
    let after = slice_chars(
        text,
        char_index + quote_chars,
        char_index + quote_chars + 32,
    );
    prefix.is_none_or(|value| before.ends_with(&tail_chars(value, 32)))
        && suffix.is_none_or(|value| after.starts_with(&take_chars(value, 32)))
}

pub fn reanchor_note(state: &AppState, id: &str) -> ServiceResult<Note> {
    let Some(note) = state.state.get_note(id)? else {
        return Err(ServiceError::not_found("笔记不存在"));
    };
    let Some(quote) = note.quote_exact.clone() else {
        return Err(ServiceError::conflict("笔记没有可用于重新锚定的引用文本"));
    };
    let content = state.load_content()?;
    let Some(article) = content
        .articles
        .iter()
        .find(|article| article.slug == note.slug)
    else {
        return Err(ServiceError::not_found("文章不存在"));
    };
    let blocks = extract_blocks(&article.markdown);
    let mut candidates = blocks
        .iter()
        .enumerate()
        .filter(|(_, block)| block.text.contains(&quote))
        .collect::<Vec<_>>();
    if candidates.len() > 1 {
        let contextual = candidates
            .iter()
            .copied()
            .filter(|(_, block)| {
                quote_context_matches(
                    &block.text,
                    &quote,
                    note.quote_prefix.as_deref(),
                    note.quote_suffix.as_deref(),
                )
            })
            .collect::<Vec<_>>();
        if !contextual.is_empty() {
            candidates = contextual;
        }
    }
    if candidates.len() != 1 {
        return Err(ServiceError::conflict(if candidates.is_empty() {
            "当前正文中未找到该引用片段"
        } else {
            "当前正文中存在多个匹配片段，无法安全重新锚定"
        }));
    }
    let (block_index, block) = candidates[0];
    state
        .state
        .update_note_anchor(
            id,
            Some(&block.id),
            Some(block_index as i64),
            block.section.as_deref(),
            Some(
                &article
                    .updated_at
                    .clone()
                    .unwrap_or_else(|| article.published_at.clone()),
            ),
        )?
        .ok_or_else(|| ServiceError::not_found("笔记不存在"))
}

pub fn create_reply(state: &AppState, id: &str, body: &str) -> ServiceResult<NoteReply> {
    let body = validate_body_text(body)?;
    if state.state.get_note(id)?.is_none() {
        return Err(ServiceError::not_found("笔记不存在"));
    }
    Ok(state
        .state
        .create_reply(id, ReplyAuthor::User, &body, None, None)?)
}

fn compact_title_body(body: &str) -> String {
    body.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(70)
        .collect()
}

pub fn promote_note(
    state: &AppState,
    id: &str,
    profile_id: Option<&str>,
) -> ServiceResult<(Option<Topic>, Job, bool)> {
    let Some(note) = state.state.get_note(id)? else {
        return Err(ServiceError::not_found("笔记不存在"));
    };
    let profile = profile_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("deep-research-default");
    validate_profile(state, profile)?;
    let content = state.load_content()?;
    let article = content
        .articles
        .iter()
        .find(|article| article.slug == note.slug);
    let replies = state.state.list_replies(std::slice::from_ref(&id.to_string()))?;
    let thread = std::iter::once(note.body.clone())
        .chain(replies.iter().map(|reply| {
            format!(
                "{}：{}",
                if reply.author == ReplyAuthor::User {
                    "追问"
                } else {
                    "回答"
                },
                reply.body
            )
        }))
        .collect::<Vec<_>>()
        .join("\n\n");
    let title = format!("深入研究：{}", compact_title_body(&note.body));
    let article_title = article
        .map(|article| article.title.as_str())
        .unwrap_or(&note.slug);
    let prompt = format!(
        "来源文章：{article_title}\n\n将以下问答线程扩展成一篇结构完整的深度研究文章。保留问题意识，但补充背景、机制、实践建议和参考来源。\n\n{thread}"
    );
    let key = sha256_hex(&format!("promote:{id}"));
    if let Some(active) = state.queue.find_active_by_idempotency(&key)? {
        let payload: serde_json::Value = serde_json::from_str(&active.payload_json)?;
        let topic = payload
            .get("topicId")
            .and_then(serde_json::Value::as_str)
            .and_then(|topic_id| state.state.get_topic(topic_id).ok().flatten());
        return Ok((topic, active, true));
    }
    let repos = article
        .and_then(|article| article.source.as_ref())
        .map(|source| source.repos.clone())
        .unwrap_or_default();
    let suggested_topics = article
        .map(|article| article.topics.clone())
        .unwrap_or_default();
    let suggested_tags = article
        .map(|article| article.tags.clone())
        .unwrap_or_default();
    let topic = state.state.create_topic(
        &title,
        &prompt,
        &repos,
        profile,
        Some(TopicStatus::Queued),
        &suggested_topics,
        &suggested_tags,
    )?;
    let payload = json!({
        "topicId": topic.id,
        "title": title,
        "prompt": prompt,
        "repos": topic.repos,
        "suggestedTopics": topic.suggested_topics,
        "suggestedTags": topic.suggested_tags,
    });
    let (job, deduplicated) = state.queue.enqueue_job(
        "generate_article",
        &payload,
        &topic.profile_id,
        Some(&key),
        None,
        None,
        None,
    )?;
    let topic = state
        .state
        .update_topic(&topic.id, None, None, Some(Some(&job.id)))?
        .ok_or_else(|| ServiceError::not_found("主题不存在"))?;
    Ok((Some(topic), job, deduplicated))
}
