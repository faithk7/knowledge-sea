use super::generate_article::{
    decode_repair_checkpoint, encode_repair_checkpoint, nonempty_or_none,
    register_new_taxonomy_tags, resolve_tags_with_tiers, resolve_taxonomy_terms, split_frontmatter,
    stable_job_fingerprint, strings_from_yaml, strip_fence, taxonomy_corpus, yaml_document,
};
use super::{domain_err, io_err, prepare_staging, JobContext};
use crate::content::load::load_content;
use crate::content::publish::{publish_staged_article, with_content_publish_lock, PublishOptions};
use crate::domain::{Article, ArticleOrigin, Note, NoteReply, NoteStatus, Taxonomy, TaxonomyTerm};
use crate::harness::{github::fetch_github_repo_topics, prompts, HarnessError, HarnessRequest};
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
    #[serde(default = "default_true", rename = "useDeepWiki", alias = "useDeepwiki")]
    pub use_deepwiki: bool,
    #[serde(default)]
    pub mark_notes_resolved: bool,
    #[serde(default)]
    pub clear_notes: bool,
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

fn notes_and_replies_fingerprint(notes: &[Note], replies: &[NoteReply]) -> String {
    json!({
        "notes": notes.iter().map(|note| json!([
            &note.id, note.kind, note.status, &note.block_id, &note.quote_exact, &note.quote_prefix,
            &note.quote_suffix, &note.quote_raw, &note.snippet_kind, &note.snippet_language,
            &note.block_index, &note.anchor_section, &note.anchor_article_updated_at, &note.body,
            &note.updated_at,
        ])).collect::<Vec<_>>(),
        "replies": replies.iter().map(|reply| json!([
            &reply.id, &reply.note_id, reply.author, &reply.body, &reply.sources_json, &reply.created_at,
        ])).collect::<Vec<_>>(),
    })
    .to_string()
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

pub struct NormalizedRewriteMarkdown {
    pub markdown: String,
    pub new_terms: Vec<TaxonomyTerm>,
}

pub fn normalize_rewrite_markdown_detailed(
    output: &str,
    article: &Article,
    profile_id: &str,
    taxonomy: &Taxonomy,
    citations: &[crate::harness::HarnessCitation],
    github_topics: &[String],
) -> Result<NormalizedRewriteMarkdown, HarnessError> {
    let text = strip_fence(output);
    let (fm, body) = split_frontmatter(&text);
    let model_topics = strings_from_yaml(
        super::generate_article::yaml_get(&fm, "topics").unwrap_or(&serde_yaml::Value::Null),
    );
    let model_tags = strings_from_yaml(
        super::generate_article::yaml_get(&fm, "tags").unwrap_or(&serde_yaml::Value::Null),
    );
    let old_source = article.source.clone().unwrap_or_default();
    let title = nonempty_or_none(super::generate_article::yaml_get(&fm, "title"))
        .unwrap_or_else(|| article.title.clone());
    let summary = nonempty_or_none(super::generate_article::yaml_get(&fm, "summary"))
        .map(|s| s.chars().take(300).collect())
        .unwrap_or_else(|| article.summary.clone());
    let corpus = taxonomy_corpus(&title, &summary, &old_source.repos, &body);
    let topics = resolve_taxonomy_terms(model_topics, &[], &taxonomy.topics, &corpus, 2, 2, true);
    let tag_resolution = resolve_tags_with_tiers(model_tags, &[], github_topics, taxonomy, &corpus);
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
    let normalized = RewriteFrontmatter {
        slug: article.slug.clone(),
        title,
        summary,
        topics,
        tags: tag_resolution.tags,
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
    Ok(NormalizedRewriteMarkdown {
        markdown: yaml_document(&normalized, &body)?,
        new_terms: tag_resolution.new_terms,
    })
}

pub fn normalize_rewrite_markdown(
    output: &str,
    article: &Article,
    profile_id: &str,
    taxonomy: &Taxonomy,
    citations: &[crate::harness::HarnessCitation],
) -> Result<String, HarnessError> {
    Ok(
        normalize_rewrite_markdown_detailed(output, article, profile_id, taxonomy, citations, &[])?
            .markdown,
    )
}

pub async fn execute(
    ctx: &JobContext,
    payload: &RewriteArticlePayload,
) -> Result<serde_json::Value, HarnessError> {
    let content = ctx.load_for_job()?;
    let article_slugs: HashSet<String> = content
        .articles
        .iter()
        .map(|a| a.slug.clone())
        .chain(content.redirects.keys().cloned())
        .collect();
    let article = content
        .articles
        .into_iter()
        .find(|a| a.slug == payload.slug)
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
    let taxonomy = content.taxonomy;
    let staging = prepare_staging(&ctx.root, &ctx.job.id)?;
    let source_repos = article
        .source
        .as_ref()
        .map(|s| s.repos.clone())
        .unwrap_or_default();
    let fingerprint = stable_job_fingerprint(
        &ctx.profile,
        &ctx.job,
        &[article.markdown.clone(), notes_and_replies_fingerprint(&notes, &replies)],
    );
    let repos = if payload.use_deepwiki {
        source_repos.clone()
    } else {
        vec![]
    };
    let mut request = HarnessRequest {
        job_id: ctx.job.id.clone(),
        job_type: ctx.job.job_type.clone(),
        profile: ctx.profile.clone(),
        system_prompt: prompts::rewrite_system_prompt_with_root(&taxonomy, Some(&ctx.root)),
        user_prompt: String::new(),
        article_title: Some(article.title.clone()),
        repos,
        working_dir: Some(staging.clone()),
        draft_store: Some((
            ctx.queue.clone(),
            ctx.job.lease_owner.clone().unwrap_or_default(),
            Some(fingerprint.clone()),
        )),
        workspace_root: Some(ctx.root.clone()),
        cancellation: ctx.cancellation.clone(),
        on_log: ctx.on_log.clone(),
        on_activity: Some(ctx.on_activity.clone()),
    };
    let restored = ctx
        .queue
        .article_draft(&ctx.job.id, &fingerprint)?
        .and_then(|draft| draft.repair_source)
        .and_then(|source| decode_repair_checkpoint(&source));
    let (normalized_markdown, new_terms) = if let Some((markdown, new_terms)) = restored {
        ctx.log("info", "已恢复补图前的完整草稿");
        (markdown, new_terms)
    } else {
        let github_topics = fetch_github_repo_topics(&source_repos, &ctx.cancellation).await;
        request.user_prompt = build_rewrite_context(
            &article,
            &payload.instruction,
            &notes,
            &replies,
            ctx.profile.context_budget_chars,
            payload.use_deepwiki,
            Some(payload.include_replies),
        );
        if !github_topics.is_empty() {
            request.user_prompt.push_str(&format!(
                "\n\nGitHub 仓库 Topics：{}",
                github_topics.join(", ")
            ));
        }
        let result = ctx.adapter.run(&request).await?;
        if ctx.cancellation.is_cancelled() {
            return Err(HarnessError::cancelled());
        }
        let normalized = normalize_rewrite_markdown_detailed(
            &result.output_text,
            &article,
            &ctx.profile.id,
            &taxonomy,
            &result.citations,
            &github_topics,
        )?;
        (normalized.markdown, normalized.new_terms)
    };
    let whole = (payload.instruction.trim().is_empty() && notes.is_empty())
        || regex::Regex::new("(?i)^图解化密集段落$|(?:全文|整篇|全篇)(?:改写|重写|补图)|(?:改写|重写)(?:全文|整篇|全篇)|(?:whole|entire|full) article")
            .unwrap().is_match(payload.instruction.trim());
    let previous = (!whole).then_some(article.markdown.as_str());
    let checkpoint = encode_repair_checkpoint(&normalized_markdown, &new_terms)?;
    let markdown = super::paragraph_diagrams::illustrate(
        ctx.adapter.as_ref(), &request, normalized_markdown, previous, &checkpoint,
    ).await?;
    if ctx.cancellation.is_cancelled() {
        return Err(HarnessError::cancelled());
    }
    let updated_checkpoint = super::paragraph_diagrams::update_repair_checkpoint_markdown(&checkpoint, &markdown);
    let old_origin = article.source.as_ref().and_then(|s| s.origin).unwrap_or(ArticleOrigin::Generated);
    let mechanism_diagrams = (old_origin == ArticleOrigin::Generated).then_some(
        crate::content::markdown::MechanismDiagrams {
            require_section: !source_repos.is_empty(),
        },
    );
    let markdown = super::validation_repair::validate_and_repair(
        ctx.adapter.as_ref(),
        &request,
        &staging,
        &article_slugs,
        mechanism_diagrams,
        markdown,
        &updated_checkpoint,
    )
    .await?;
    if ctx.cancellation.is_cancelled() {
        return Err(HarnessError::cancelled());
    }
    fs::write(staging.join("index.md"), markdown)
        .map_err(|e| io_err("写入暂存文章失败", e))?;
    let state = ctx.state.clone();
    let root = ctx.root.clone();
    let staging_for_publish = staging.clone();
    let overwrite = article.slug.clone();
    let job_id = ctx.job.id.clone();
    let mark_resolved = payload.mark_notes_resolved;
    let published_and_count = with_content_publish_lock(&root, || {
        register_new_taxonomy_tags(&root, &new_terms)?;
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
        let cleared_count = 0usize;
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
        Ok((published, resolved_count, cleared_count))
    })
    .map_err(|error| match error {
        crate::domain::DomainError::BadRequest(message) => HarnessError::permanent(message),
        other => domain_err(other),
    })?;
    let (published, resolved_count, cleared_count) = published_and_count;
    if let Some(path) = &published.backup_path {
        ctx.log("info", &format!("改写前版本已备份：{path}"));
    }
    ctx.log(
        "info",
        &format!("文章已改写发布：/articles/{}/", published.slug),
    );
    Ok(
        json!({"slug": published.slug, "title": published.title, "backupPath": published.backup_path, "resolvedCount": resolved_count, "clearedCount": cleared_count}),
    )
}
