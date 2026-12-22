use super::{ServiceError, ServiceResult};
use crate::app_state::AppState;
use crate::content::delete::{delete_article_by_slug, DeleteResult};
use crate::content::recommend::RELATED_LIMIT;
use crate::domain::{Article, ArticleMeta, Job, Taxonomy};
use crate::harness::profiles::{BackendConfig, HarnessDefaults, HarnessTools};
use crate::store::search::{SearchQuery, SearchResults};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};

pub fn article_meta(article: &Article) -> ArticleMeta {
    ArticleMeta {
        slug: article.slug.clone(),
        title: article.title.clone(),
        summary: article.summary.clone(),
        topics: article.topics.clone(),
        tags: article.tags.clone(),
        language: article.language,
        published_at: article.published_at.clone(),
        recommended: article.recommended,
        related: article.related.clone(),
        updated_at: article.updated_at.clone(),
        source: article.source.clone(),
        starred: None,
        plain_text: None,
    }
}

pub fn related_from_newest_index(article: &ArticleMeta, index: &[ArticleMeta]) -> Vec<ArticleMeta> {
    let by_slug: HashMap<&str, &ArticleMeta> = index
        .iter()
        .map(|item| (item.slug.as_str(), item))
        .collect();
    let mut chosen = Vec::new();
    let mut chosen_slugs = HashSet::new();
    for slug in &article.related {
        if let Some(candidate) = by_slug.get(slug.as_str()) {
            if candidate.slug != article.slug && chosen_slugs.insert(candidate.slug.clone()) {
                chosen.push((*candidate).clone());
            }
        }
    }

    let shared = |candidate: &ArticleMeta| {
        candidate
            .topics
            .iter()
            .filter(|topic| article.topics.contains(topic))
            .count()
            + candidate
                .tags
                .iter()
                .filter(|tag| article.tags.contains(tag))
                .count()
    };
    let mut filler = index
        .iter()
        .filter(|item| item.slug != article.slug && !chosen_slugs.contains(&item.slug))
        .map(|item| (shared(item), item.clone()))
        .filter(|(score, _)| *score > 0)
        .collect::<Vec<_>>();
    filler.sort_by(|(left, _), (right, _)| right.cmp(left));
    chosen.extend(filler.into_iter().map(|(_, item)| item));
    chosen.truncate(RELATED_LIMIT);
    chosen
}

pub fn list_articles(
    state: &AppState,
) -> ServiceResult<(Vec<ArticleMeta>, crate::content::load::Redirects)> {
    let content = state.load_content()?;
    let starred = state.state.list_starred_slugs()?;
    let articles = content
        .articles
        .iter()
        .map(|article| {
            let mut meta = article_meta(article);
            meta.starred = Some(starred.contains(&article.slug));
            meta
        })
        .collect::<Vec<_>>();
    Ok((articles, content.redirects.clone()))
}

#[derive(Debug, Clone)]
pub enum GetArticleResult {
    Redirect {
        from: String,
        to: String,
    },
    Found {
        article: Article,
        related: Vec<ArticleMeta>,
        starred: bool,
    },
}

pub fn get_article(state: &AppState, slug: &str) -> ServiceResult<GetArticleResult> {
    let content = state.load_content()?;
    if let Some(to) = content.redirects.get(slug) {
        return Ok(GetArticleResult::Redirect {
            from: slug.to_string(),
            to: to.clone(),
        });
    }
    let starred_slugs = state.state.list_starred_slugs()?;
    let index = content
        .articles
        .iter()
        .map(article_meta)
        .collect::<Vec<_>>();
    let Some(article) = content.articles.iter().find(|article| article.slug == slug) else {
        return Err(ServiceError::not_found("文章不存在"));
    };
    let meta = article_meta(article);
    let mut related = related_from_newest_index(&meta, &index);
    for item in &mut related {
        item.starred = Some(starred_slugs.contains(&item.slug));
    }
    let starred = starred_slugs.contains(&article.slug);
    Ok(GetArticleResult::Found {
        article: article.clone(),
        related,
        starred,
    })
}

pub fn delete_article(state: &AppState, slug: &str) -> ServiceResult<DeleteResult> {
    let result = delete_article_by_slug(slug, &state.workspace_root, &state.state, &state.queue)?;
    state.remove_article_from_cache(slug);
    Ok(result)
}

pub fn star_article(state: &AppState, slug: &str, starred: bool) -> ServiceResult<()> {
    let content = state.load_content()?;
    if !content.articles.iter().any(|article| article.slug == slug) {
        return Err(ServiceError::not_found("文章不存在"));
    }
    state.state.set_starred(slug, starred)?;
    Ok(())
}

pub fn rewrite_key(slug: &str) -> String {
    format!("rewrite-in-place:{slug}")
}

pub fn get_rewrite(state: &AppState, slug: &str) -> ServiceResult<Option<Job>> {
    Ok(state.queue.find_active_by_idempotency(&rewrite_key(slug))?)
}

fn default_true() -> bool {
    true
}
fn default_rewrite_profile() -> String {
    "deep-research-default".into()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewriteInput {
    #[serde(default)]
    pub instruction: String,
    #[serde(default)]
    pub note_ids: Vec<String>,
    #[serde(default = "default_true")]
    pub include_replies: bool,
    #[serde(default = "default_true")]
    pub use_deep_wiki: bool,
    #[serde(default)]
    pub mark_notes_resolved: bool,
    #[serde(default)]
    pub clear_notes: bool,
    #[serde(default = "default_rewrite_profile")]
    pub profile_id: String,
}

pub fn enqueue_rewrite(
    state: &AppState,
    slug: &str,
    input: RewriteInput,
) -> ServiceResult<(Job, bool)> {
    let instruction = input.instruction.trim().to_string();
    if instruction.chars().count() > 20_000 {
        return Err(ServiceError::bad("instruction 长度不能超过 20000"));
    }
    if input.note_ids.len() > 100 {
        return Err(ServiceError::bad("noteIds 最多 100 项"));
    }
    let content = state.load_content()?;
    if !content.articles.iter().any(|article| article.slug == slug) {
        return Err(ServiceError::not_found("文章不存在或未发布"));
    }
    let profiles = state.profiles()?;
    if !profiles.profiles.contains_key(&input.profile_id) {
        return Err(ServiceError::bad(format!(
            "未知 Harness Profile：{}",
            input.profile_id
        )));
    }
    let mut seen = HashSet::new();
    let valid_note_ids = input
        .note_ids
        .iter()
        .filter(|id| seen.insert((*id).clone()))
        .filter(|id| {
            state
                .state
                .get_note(id)
                .ok()
                .flatten()
                .is_some_and(|note| note.slug == slug)
        })
        .cloned()
        .collect::<Vec<_>>();
    if instruction.is_empty() && !input.note_ids.is_empty() && valid_note_ids.is_empty() {
        return Err(ServiceError::bad(
            "所选笔记或问答不可用，请重新选择或取消选择",
        ));
    }
    let payload = json!({
        "slug": slug,
        "instruction": instruction,
        "noteIds": valid_note_ids,
        "includeReplies": input.include_replies,
        "useDeepWiki": input.use_deep_wiki,
        "markNotesResolved": input.mark_notes_resolved,
        "clearNotes": input.clear_notes,
    });
    let (job, deduplicated) = state.queue.enqueue_job(
        "rewrite_article",
        &payload,
        &input.profile_id,
        Some(&rewrite_key(slug)),
        None,
        None,
        None,
    )?;
    Ok((job, deduplicated))
}

pub fn search(state: &AppState, query: &SearchQuery) -> ServiceResult<SearchResults> {
    Ok(state.search(query)?)
}

pub fn taxonomy(state: &AppState) -> ServiceResult<Taxonomy> {
    Ok(state.load_content()?.taxonomy.clone())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedBackendSummary {
    pub id: String,
    #[serde(rename = "type")]
    pub backend_type: &'static str,
    pub base_url: String,
    pub api_key_env: String,
    pub api_key_configured: bool,
    pub use_dsh_credentials: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedProfileSummary {
    pub id: String,
    pub adapter: String,
    pub backend: RedactedBackendSummary,
    pub model: String,
    pub timeout_sec: u64,
    pub idle_timeout_sec: Option<u64>,
    pub thinking: bool,
    pub context_budget_chars: usize,
    pub tools: HarnessTools,
    pub defaults: HarnessDefaults,
}

pub fn is_env_configured(name: &str) -> bool {
    std::env::var(name)
        .ok()
        .is_some_and(|value| !value.trim().is_empty())
}

pub fn redact_profile(profile: &crate::harness::HarnessProfile) -> RedactedProfileSummary {
    let api_key_env = profile.backend.api_key_env().to_string();
    let use_dsh_credentials = match &profile.backend {
        BackendConfig::Dsh {
            use_dsh_credentials,
            ..
        } => Some(*use_dsh_credentials),
        _ => None,
    };
    RedactedProfileSummary {
        id: profile.id.clone(),
        adapter: profile.adapter.clone(),
        backend: RedactedBackendSummary {
            id: profile.backend.id().to_string(),
            backend_type: profile.backend.backend_type(),
            base_url: profile.backend.base_url().to_string(),
            api_key_configured: is_env_configured(&api_key_env),
            api_key_env,
            use_dsh_credentials,
        },
        model: profile.model.clone(),
        timeout_sec: profile.timeout_sec,
        idle_timeout_sec: profile.idle_timeout_sec,
        thinking: profile.thinking,
        context_budget_chars: profile.context_budget_chars,
        tools: profile.tools.clone(),
        defaults: profile.defaults.clone(),
    }
}

pub fn list_profiles_redacted(
    workspace_root: &std::path::Path,
) -> ServiceResult<Vec<RedactedProfileSummary>> {
    let profiles = crate::harness::profiles::load_profiles(workspace_root)
        .map_err(|error| ServiceError::internal(error.to_string()))?;
    Ok(profiles.profiles.values().map(redact_profile).collect())
}

pub fn get_profile_redacted(
    workspace_root: &std::path::Path,
    profile_id: &str,
) -> ServiceResult<RedactedProfileSummary> {
    let profiles = crate::harness::profiles::load_profiles(workspace_root)
        .map_err(|error| ServiceError::internal(error.to_string()))?;
    profiles
        .profiles
        .get(profile_id)
        .map(redact_profile)
        .ok_or_else(|| ServiceError::not_found(format!("未知 Harness Profile：{profile_id}")))
}
