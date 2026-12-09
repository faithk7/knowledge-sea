use super::generate_article::{
    nonempty_or_none, split_frontmatter, strings_from_yaml, strip_fence, yaml_document,
};
use super::{domain_err, find_article, io_err, prepare_staging, taxonomy_summary, JobContext};
use crate::content::load::load_content;
use crate::content::publish::{publish_staged_article, with_content_publish_lock, PublishOptions};
use crate::domain::{Article, ArticleOrigin, NoteStatus, Taxonomy};
use crate::harness::{prompts, HarnessError, HarnessRequest};
use crate::rewrite::build_rewrite_context;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashSet;
use std::fs;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewriteArticlePayload {
    pub slug: String,
    #[serde(default)]
    pub instruction: String,
    #[serde(default)]
    pub note_ids: Vec<String>,
    #[serde(default = "default_true")]
    pub include_replies: bool,
    #[serde(default = "default_true")]
    pub use_deepwiki: bool,
    #[serde(default)]
    pub mark_notes_resolved: bool,
}
fn default_true() -> bool {
    true
}

pub fn validate_payload(value: &serde_json::Value) -> Result<RewriteArticlePayload, HarnessError> {
    let payload: RewriteArticlePayload = serde_json::from_value(value.clone())
        .map_err(|e| HarnessError::permanent(format!("rewrite_article payload 无效：{e}")))?;
    if payload.slug.trim().is_empty()
        || payload.instruction.trim().chars().count() > 20_000
        || payload.note_ids.len() > 100
        || payload.note_ids.iter().any(|id| id.trim().is_empty())
    {
        return Err(HarnessError::permanent("rewrite_article payload 无效"));
    }
    Ok(payload)
}

fn valid_http_urls(values: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter(|v| v.starts_with("http://") || v.starts_with("https://"))
        .filter(|v| seen.insert(v.clone()))
        .take(50)
        .collect()
}

#[derive(Serialize)]
struct RewriteSource {
    origin: ArticleOrigin,
    profile: String,
    repos: Vec<String>,
    references: Vec<String>,
    generated_at: String,
}
#[derive(Serialize)]
struct RewriteFrontmatter {
    slug: String,
    title: String,
    summary: String,
    topics: Vec<String>,
    tags: Vec<String>,
    language: String,
    status: &'static str,
    access: &'static str,
    published_at: String,
    updated_at: String,
    recommended: bool,
    related: Vec<String>,
    source: RewriteSource,
}

pub fn normalize_rewrite_markdown(
    output: &str,
    article: &Article,
    profile_id: &str,
    taxonomy: &Taxonomy,
    citations: &[crate::harness::HarnessCitation],
) -> Result<String, HarnessError> {
    let text = strip_fence(output);
    let (fm, body) = split_frontmatter(&text);
    let valid_topics: HashSet<_> = taxonomy.topics.iter().map(|t| t.id.as_str()).collect();
    let valid_tags: HashSet<_> = taxonomy.tags.iter().map(|t| t.id.as_str()).collect();
    let model_topics: Vec<_> = strings_from_yaml(
        super::generate_article::yaml_get(&fm, "topics").unwrap_or(&serde_yaml::Value::Null),
    )
    .into_iter()
    .filter(|id| valid_topics.contains(id.as_str()))
    .collect();
    let model_tags: Vec<_> = strings_from_yaml(
        super::generate_article::yaml_get(&fm, "tags").unwrap_or(&serde_yaml::Value::Null),
    )
    .into_iter()
    .filter(|id| valid_tags.contains(id.as_str()))
    .collect();
    let old_source = article.source.clone().unwrap_or_default();
    let model_refs = strings_from_yaml(
        super::generate_article::yaml_get(
            super::generate_article::yaml_get(&fm, "source").unwrap_or(&serde_yaml::Value::Null),
            "references",
        )
        .unwrap_or(&serde_yaml::Value::Null),
    );
    let mut reference_seen = HashSet::new();
    let generated_refs = valid_http_urls(
        model_refs
            .into_iter()
            .chain(citations.iter().filter_map(|c| c.url.clone())),
    );
    let references = old_source
        .references
        .iter()
        .cloned()
        .chain(generated_refs)
        .filter(|v| reference_seen.insert(v.clone()))
        .take(50)
        .collect::<Vec<_>>();
    let dedupe = |values: Vec<String>, cap: usize| {
        let mut seen = HashSet::new();
        values
            .into_iter()
            .filter(|v| seen.insert(v.clone()))
            .take(cap)
            .collect::<Vec<_>>()
    };
    let normalized = RewriteFrontmatter {
        slug: article.slug.clone(),
        title: nonempty_or_none(super::generate_article::yaml_get(&fm, "title"))
            .unwrap_or_else(|| article.title.clone()),
        summary: nonempty_or_none(super::generate_article::yaml_get(&fm, "summary"))
            .map(|s| s.chars().take(300).collect())
            .unwrap_or_else(|| article.summary.clone()),
        topics: if model_topics.is_empty() {
            article.topics.clone()
        } else {
            dedupe(model_topics, 3)
        },
        tags: if model_tags.is_empty() {
            article.tags.clone()
        } else {
            dedupe(model_tags, 5)
        },
        language: if super::generate_article::yaml_get(&fm, "language").and_then(|v| v.as_str())
            == Some("en")
        {
            "en".into()
        } else {
            serde_json::to_value(article.language)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_else(|| "zh".into())
        },
        status: "published",
        access: "free",
        published_at: article.published_at.clone(),
        updated_at: crate::store::db::now_iso(),
        recommended: article.recommended,
        related: article.related.clone(),
        source: RewriteSource {
            origin: old_source.origin.unwrap_or(ArticleOrigin::Generated),
            profile: profile_id.to_string(),
            repos: old_source.repos,
            references,
            generated_at: old_source
                .generated_at
                .unwrap_or_else(crate::store::db::now_iso),
        },
    };
    yaml_document(&normalized, &body)
}

pub async fn execute(
    ctx: &JobContext,
    payload: &RewriteArticlePayload,
) -> Result<serde_json::Value, HarnessError> {
    let article = find_article(&ctx.root, &payload.slug)?
        .ok_or_else(|| HarnessError::retryable(format!("文章不存在：{}", payload.slug)))?;
    let mut seen_ids = HashSet::new();
    let mut notes = Vec::new();
    for id in payload
        .note_ids
        .iter()
        .filter(|id| seen_ids.insert((*id).clone()))
    {
        if let Some(note) = ctx.state.get_note(id).map_err(domain_err)? {
            if note.slug == payload.slug {
                notes.push(note);
            }
        }
    }
    let note_ids = notes.iter().map(|n| n.id.clone()).collect::<Vec<_>>();
    let replies = if payload.include_replies {
        ctx.state.list_replies(&note_ids).map_err(domain_err)?
    } else {
        vec![]
    };
    let taxonomy = taxonomy_summary(&ctx.root);
    let staging = prepare_staging(&ctx.root, &ctx.job.id)?;
    let context = build_rewrite_context(
        &article,
        &payload.instruction,
        &notes,
        &replies,
        ctx.profile.context_budget_chars,
        payload.use_deepwiki,
        Some(payload.include_replies),
    );
    let repos = if payload.use_deepwiki {
        article
            .source
            .as_ref()
            .map(|s| s.repos.clone())
            .unwrap_or_default()
    } else {
        vec![]
    };
    let request = HarnessRequest {
        job_id: ctx.job.id.clone(),
        job_type: ctx.job.job_type.clone(),
        profile: ctx.profile.clone(),
        system_prompt: prompts::rewrite_system_prompt_with_root(&taxonomy, Some(&ctx.root)),
        user_prompt: context,
        article_title: Some(article.title.clone()),
        repos,
        working_dir: Some(staging.clone()),
        workspace_root: Some(ctx.root.clone()),
        cancellation: ctx.cancellation.clone(),
        on_log: ctx.on_log.clone(),
    };
    let result = ctx.adapter.run(&request).await?;
    if ctx.cancellation.is_cancelled() {
        return Err(HarnessError::cancelled());
    }
    let markdown = normalize_rewrite_markdown(
        &result.output_text,
        &article,
        &ctx.profile.id,
        &taxonomy,
        &result.citations,
    )?;
    fs::write(staging.join("index.md"), markdown).map_err(|e| io_err("写入暂存文章失败", e))?;
    let state = ctx.state.clone();
    let root = ctx.root.clone();
    let staging_for_publish = staging.clone();
    let overwrite = article.slug.clone();
    let job_id = ctx.job.id.clone();
    let mark_resolved = payload.mark_notes_resolved;
    let published_and_count = with_content_publish_lock(|| {
        let published = publish_staged_article(
            &staging_for_publish,
            &root,
            &PublishOptions {
                overwrite_slug: Some(overwrite),
                revision_id: Some(job_id),
            },
        )?;
        let content = load_content(&root);
        state.sync_search_index(&content.articles)?;
        let mut resolved_count = 0usize;
        if mark_resolved {
            for note in &notes {
                if state
                    .update_note(&note.id, None, Some(NoteStatus::Resolved))?
                    .is_some()
                {
                    resolved_count += 1;
                }
            }
        }
        Ok((published, resolved_count))
    })
    .map_err(domain_err)?;
    let (published, resolved_count) = published_and_count;
    if let Some(path) = &published.backup_path {
        ctx.log("info", &format!("改写前版本已备份：{path}"));
    }
    ctx.log(
        "info",
        &format!("文章已改写发布：/articles/{}/", published.slug),
    );
    Ok(
        json!({"slug": published.slug, "title": published.title, "backupPath": published.backup_path, "resolvedCount": resolved_count}),
    )
}
