use crate::content::load::load_content;
use crate::content::publish::{fatal_content_errors, is_nonfatal_stale_cross_article_link_error};
use crate::domain::{Article, ArticleMeta, DomainError, DomainResult};
use crate::store::state::StateStore;
use std::collections::HashSet;
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

pub const PAGE_SIZE: usize = 20;

#[derive(Debug, Clone, Default)]
pub struct SearchQuery {
    pub q: Option<String>,
    pub topics: Vec<String>,
    pub tags: Vec<String>,
    pub starred: bool,
    pub include_notes: bool,
    pub page: Option<usize>,
    pub page_size: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct SearchResults {
    pub items: Vec<ArticleMeta>,
    pub total: usize,
    pub page: usize,
    pub page_count: usize,
}

fn norm(text: &str) -> String {
    text.nfkc().collect::<String>().to_lowercase()
}

fn parse_list(values: &[String], max: usize) -> Vec<String> {
    let mut unique = Vec::new();
    for value in values.iter().map(|v| v.trim()).filter(|v| !v.is_empty()) {
        if !unique.iter().any(|seen| seen == value) {
            unique.push(value.to_string());
        }
        if unique.len() == max {
            break;
        }
    }
    unique
}

pub fn search_server(
    query: &SearchQuery,
    root: &Path,
    state_store: &StateStore,
) -> DomainResult<SearchResults> {
    let content = load_content(root);
    for error in content
        .errors
        .iter()
        .filter(|error| is_nonfatal_stale_cross_article_link_error(error))
    {
        tracing::warn!(error = %error, "搜索时忽略现有文章中的失效站内链接");
    }
    let fatal_errors = fatal_content_errors(&content.errors);
    if !fatal_errors.is_empty() {
        return Err(DomainError::Internal(format!(
            "内容校验失败：\n{}",
            fatal_errors.join("\n")
        )));
    }
    state_store.ensure_search_index(&content.articles)?;

    search_articles(query, &content.articles, state_store)
}

pub(crate) fn search_articles(
    query: &SearchQuery,
    articles: &[Article],
    state_store: &StateStore,
) -> DomainResult<SearchResults> {
    let topics = parse_list(&query.topics, 5);
    let tags = parse_list(&query.tags, 5);
    let starred_slugs = state_store.list_starred_slugs()?;
    let q = query
        .q
        .as_deref()
        .map(str::trim)
        .map(|q| q.chars().take(80).collect::<String>())
        .unwrap_or_default();
    let normalized_q = norm(&q);

    let mut pool: Vec<_> = articles.iter().collect();
    if !topics.is_empty() {
        pool.retain(|article| {
            topics
                .iter()
                .all(|topic| article.topics.iter().any(|candidate| candidate == topic))
        });
    }
    if !tags.is_empty() {
        pool.retain(|article| {
            tags.iter()
                .all(|tag| article.tags.iter().any(|candidate| candidate == tag))
        });
    }
    if query.starred {
        pool.retain(|article| starred_slugs.contains(&article.slug));
    }

    if query.include_notes && normalized_q.is_empty() {
        let annotated: HashSet<_> = state_store
            .list_notes(None)?
            .into_iter()
            .map(|note| note.slug)
            .collect();
        pool.retain(|article| annotated.contains(&article.slug));
    } else if !normalized_q.is_empty() {
        let hits = state_store.fts_lookup(&q)?;
        let article_hit_slugs: HashSet<String> = hits
            .iter()
            .filter(|(kind, _)| kind == "article")
            .map(|(_, id)| id.clone())
            .collect();
        let note_hit_slugs: HashSet<String> = if query.include_notes {
            let note_ids: HashSet<&str> = hits
                .iter()
                .filter(|(kind, _)| kind == "note")
                .map(|(_, id)| id.as_str())
                .collect();
            state_store
                .list_notes(None)?
                .into_iter()
                .filter(|note| note_ids.contains(note.id.as_str()))
                .map(|note| note.slug)
                .collect()
        } else {
            HashSet::new()
        };
        pool.retain(|article| {
            let direct_text = format!(
                "{} {} {} {} {}",
                article.title,
                article.summary,
                article.plain_text,
                article.topics.join(" "),
                article.tags.join(" ")
            );
            let direct = norm(&direct_text).contains(&normalized_q);
            direct
                || article_hit_slugs.contains(&article.slug)
                || note_hit_slugs.contains(&article.slug)
        });
    }

    let page_size = query.page_size.unwrap_or(PAGE_SIZE).clamp(1, 200);
    let total = pool.len();
    let page_count = total.div_ceil(page_size).max(1);
    let page = query.page.unwrap_or(1).clamp(1, page_count);
    let items = pool
        .into_iter()
        .skip((page - 1) * page_size)
        .take(page_size)
        .map(|article| {
            let mut meta = article.to_meta();
            meta.starred = Some(starred_slugs.contains(&article.slug));
            meta
        })
        .collect();
    Ok(SearchResults {
        items,
        total,
        page,
        page_count,
    })
}
