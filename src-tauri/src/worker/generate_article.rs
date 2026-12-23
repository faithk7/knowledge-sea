use super::{domain_err, io_err, prepare_staging, JobContext};
use crate::content::frontmatter::{split_model_frontmatter, strip_markdown_fence};
use crate::content::load::load_content;
use crate::content::publish::{publish_staged_article, with_content_publish_lock, PublishOptions};
use crate::domain::{DomainError, DomainResult, Taxonomy, TaxonomyTerm, TopicStatus};
use crate::harness::{github::fetch_github_repo_topics, prompts, HarnessError, HarnessRequest};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateArticlePayload {
    pub topic_id: String,
    pub title: String,
    pub prompt: String,
    #[serde(default)]
    pub repos: Vec<String>,
    #[serde(default)]
    pub suggested_topics: Vec<String>,
    #[serde(default)]
    pub suggested_tags: Vec<String>,
}

pub(crate) fn stable_job_fingerprint(
    profile: &crate::harness::HarnessProfile,
    job: &crate::domain::Job,
    extra: &[String],
) -> String {
    let mut parts = vec![
        profile.backend.id().to_string(),
        profile.model.clone(),
        job.job_type.clone(),
        job.payload_json.clone(),
    ];
    parts.extend(extra.iter().cloned());
    format!("{:x}", Sha256::digest(parts.join("\0")))
}

pub(crate) fn encode_repair_checkpoint(markdown: &str, new_terms: &[TaxonomyTerm]) -> Result<String, HarnessError> {
    Ok(serde_json::to_string(&json!({ "markdown": markdown, "newTerms": new_terms }))?)
}

pub(crate) fn decode_repair_checkpoint(source: &str) -> Option<(String, Vec<TaxonomyTerm>)> {
    let value: serde_json::Value = serde_json::from_str(source).ok()?;
    let markdown = value.get("markdown")?.as_str()?.to_string();
    let new_terms = serde_json::from_value(value.get("newTerms")?.clone()).ok()?;
    Some((markdown, new_terms))
}

pub fn validate_payload(value: &serde_json::Value) -> Result<GenerateArticlePayload, HarnessError> {
    let payload: GenerateArticlePayload = serde_json::from_value(value.clone())
        .map_err(|e| HarnessError::permanent(format!("generate_article payload 无效：{e}")))?;
    if payload.topic_id.trim().is_empty()
        || payload.title.trim().is_empty()
        || payload.title.chars().count() > 160
        || payload.prompt.trim().is_empty()
        || payload.repos.iter().any(|r| url::Url::parse(r).is_err())
    {
        return Err(HarnessError::permanent("generate_article payload 无效"));
    }
    Ok(payload)
}

pub fn slugify(title: &str) -> String {
    let mut base = String::new();
    let mut dash = false;
    for ch in title.to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            base.push(ch);
            dash = false;
        } else if !dash {
            base.push('-');
            dash = true;
        }
    }
    let base = base
        .trim_matches('-')
        .chars()
        .take(64)
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    if !base.is_empty() {
        return base;
    }
    let digest = Sha256::digest(title.as_bytes());
    format!(
        "generated-{}",
        digest
            .iter()
            .take(5)
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    )
}

pub(crate) fn strip_fence(text: &str) -> String {
    strip_markdown_fence(text)
}

pub(crate) fn split_frontmatter(text: &str) -> (serde_yaml::Value, String) {
    split_model_frontmatter(text)
}

pub(crate) fn strings_from_yaml(value: &serde_yaml::Value) -> Vec<String> {
    value
        .as_sequence()
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}
pub(crate) fn yaml_get<'a>(fm: &'a serde_yaml::Value, key: &str) -> Option<&'a serde_yaml::Value> {
    fm.as_mapping()?
        .get(serde_yaml::Value::String(key.to_string()))
}
pub(crate) fn nonempty_or_none(value: Option<&serde_yaml::Value>) -> Option<String> {
    value
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn normalize_lookup_key(value: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for ch in value.trim().to_lowercase().chars() {
        if ch == '_' || ch.is_whitespace() {
            if !dash {
                out.push('-');
                dash = true;
            }
        } else {
            out.push(ch);
            dash = false;
        }
    }
    out.trim_matches('-').to_string()
}

pub(crate) fn match_taxonomy_terms(values: Vec<String>, terms: &[TaxonomyTerm]) -> Vec<String> {
    let mut lookup = HashMap::<String, String>::new();
    for term in terms {
        for key in [&term.id, &term.label] {
            let normalized = normalize_lookup_key(key);
            if !normalized.is_empty() {
                lookup.entry(normalized).or_insert_with(|| term.id.clone());
            }
        }
    }
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter_map(|value| lookup.get(&normalize_lookup_key(&value)).cloned())
        .filter(|id| seen.insert(id.clone()))
        .collect()
}

fn count_phrase(corpus: &str, phrase: &str) -> usize {
    let needle = phrase.trim().to_lowercase();
    if needle.is_empty() {
        return 0;
    }
    let bounded = needle.is_ascii();
    let mut count = 0usize;
    let mut start = 0usize;
    while let Some(relative) = corpus.get(start..).and_then(|text| text.find(&needle)) {
        let index = start + relative;
        let end = index + needle.len();
        let before = corpus[..index].chars().next_back();
        let after = corpus[end..].chars().next();
        let ascii_boundary = !before.is_some_and(|ch| ch.is_ascii_alphanumeric())
            && !after.is_some_and(|ch| ch.is_ascii_alphanumeric());
        if !bounded || ascii_boundary {
            count += 1;
        }
        start = end;
    }
    count
}

fn score_taxonomy_term(corpus: &str, term: &TaxonomyTerm) -> usize {
    let id = term.id.to_lowercase();
    let spaced_id = id.replace('-', " ");
    count_phrase(corpus, &id) * 3
        + if spaced_id == id {
            0
        } else {
            count_phrase(corpus, &spaced_id) * 3
        }
        + count_phrase(corpus, &term.label) * 2
}

pub(crate) fn infer_taxonomy_terms(
    corpus: &str,
    terms: &[TaxonomyTerm],
    cap: usize,
) -> Vec<String> {
    let mut scored = terms
        .iter()
        .enumerate()
        .map(|(index, term)| (score_taxonomy_term(corpus, term), index, term.id.clone()))
        .filter(|(score, _, _)| *score > 0)
        .collect::<Vec<_>>();
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    scored.into_iter().take(cap).map(|(_, _, id)| id).collect()
}

pub(crate) fn resolve_taxonomy_terms(
    model_values: Vec<String>,
    suggested_values: &[String],
    terms: &[TaxonomyTerm],
    corpus: &str,
    infer_cap: usize,
    cap: usize,
    fallback_first: bool,
) -> Vec<String> {
    let model = match_taxonomy_terms(model_values, terms);
    if !model.is_empty() {
        return model.into_iter().take(cap).collect();
    }
    let suggested = match_taxonomy_terms(suggested_values.to_vec(), terms);
    if !suggested.is_empty() {
        return suggested.into_iter().take(cap).collect();
    }
    let inferred = infer_taxonomy_terms(corpus, terms, infer_cap);
    if !inferred.is_empty() {
        return inferred.into_iter().take(cap).collect();
    }
    if fallback_first {
        terms
            .first()
            .map(|term| vec![term.id.clone()])
            .unwrap_or_default()
    } else {
        Vec::new()
    }
}

pub(crate) fn taxonomy_corpus(title: &str, summary: &str, repos: &[String], body: &str) -> String {
    format!("{title}\n{summary}\n{}\n{body}", repos.join("\n")).to_lowercase()
}

const TAG_STOPWORDS: &[&str] = &[
    "ai",
    "llm",
    "llms",
    "tool",
    "tools",
    "app",
    "apps",
    "demo",
    "example",
    "examples",
    "sample",
    "tutorial",
    "guide",
    "docs",
    "doc",
    "documentation",
    "project",
    "repo",
    "repository",
    "code",
    "open-source",
    "opensource",
    "github",
    "awesome",
    "awesome-list",
    "hacktoberfest",
    "misc",
    "other",
    "test",
    "testing",
    "general",
    "study",
    "notes",
    "article",
    "blog",
    "ghost",
    "ghost-tag",
    "unknown",
    "todo",
    "wip",
    "software",
    "framework",
    "library",
    "dev",
    "developer",
    "development",
    "programming",
];

pub fn normalize_tag_candidate(value: &str) -> Option<String> {
    let mut normalized = String::new();
    let mut last_dash = false;
    for ch in value.trim().to_lowercase().chars() {
        let ch = if ch == '_' || ch.is_whitespace() {
            '-'
        } else {
            ch
        };
        if ch == '-' {
            if !last_dash {
                normalized.push('-');
            }
            last_dash = true;
        } else {
            normalized.push(ch);
            last_dash = false;
        }
    }
    let normalized = normalized.trim_matches('-').to_string();
    (!normalized.is_empty()).then_some(normalized)
}

pub fn is_strong_tag(value: &str, topic_ids: &[String]) -> bool {
    let Some(candidate) = normalize_tag_candidate(value) else {
        return false;
    };
    if candidate.len() < 2 || candidate.len() > 28 || candidate.split('-').count() > 3 {
        return false;
    }
    let format_ok = Regex::new(r"^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$")
        .expect("tag regex")
        .is_match(&candidate);
    if !format_ok {
        return false;
    }
    let mut chars = candidate.chars();
    let version_like = chars.next() == Some('v')
        && chars.next().is_some_and(|ch| ch.is_ascii_digit())
        || candidate
            .chars()
            .next()
            .is_some_and(|ch| ch.is_ascii_digit());
    if version_like || TAG_STOPWORDS.contains(&candidate.as_str()) {
        return false;
    }
    !topic_ids.iter().any(|id| id == &candidate)
}

pub fn format_tag_label(id: &str) -> String {
    id.split('-')
        .map(|segment| match segment {
            "mcp" => "MCP".to_string(),
            "a2a" => "A2A".to_string(),
            "grpc" => "gRPC".to_string(),
            "wasm" => "WASM".to_string(),
            "sdk" => "SDK".to_string(),
            "api" => "API".to_string(),
            "cli" => "CLI".to_string(),
            "ui" => "UI".to_string(),
            "rpc" => "RPC".to_string(),
            "sse" => "SSE".to_string(),
            "cdp" => "CDP".to_string(),
            "llm" => "LLM".to_string(),
            _ => {
                let mut chars = segment.chars();
                chars
                    .next()
                    .map(|first| first.to_uppercase().collect::<String>() + chars.as_str())
                    .unwrap_or_default()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn push_tag(tags: &mut Vec<String>, id: String, cap: usize) -> bool {
    if tags.contains(&id) || tags.len() >= cap {
        return false;
    }
    tags.push(id);
    true
}

#[derive(Clone, Debug, Default)]
pub struct TagResolution {
    pub tags: Vec<String>,
    pub new_terms: Vec<TaxonomyTerm>,
}

pub fn resolve_tags_with_tiers(
    model_tags: Vec<String>,
    suggested_tags: &[String],
    github_topics: &[String],
    taxonomy: &Taxonomy,
    corpus: &str,
) -> TagResolution {
    let mut resolution = TagResolution::default();
    let topic_ids = taxonomy
        .topics
        .iter()
        .map(|term| term.id.clone())
        .collect::<Vec<_>>();
    let existing_tag_ids = taxonomy
        .tags
        .iter()
        .map(|term| term.id.clone())
        .collect::<HashSet<_>>();
    let add_new_term = |id: &str, resolution: &mut TagResolution| {
        if !resolution.new_terms.iter().any(|term| term.id == id) {
            resolution.new_terms.push(TaxonomyTerm {
                id: id.to_string(),
                label: format_tag_label(id),
                description: None,
            });
        }
    };

    let model_matches = match_taxonomy_terms(model_tags.clone(), &taxonomy.tags);
    let suggested_matches = match_taxonomy_terms(suggested_tags.to_vec(), &taxonomy.tags);
    let github_matches = match_taxonomy_terms(github_topics.to_vec(), &taxonomy.tags);
    for id in [
        model_matches.clone(),
        suggested_matches.clone(),
        github_matches,
    ]
    .concat()
    {
        push_tag(&mut resolution.tags, id, 5);
    }
    if model_matches.len() + suggested_matches.len() == 0 {
        for id in infer_taxonomy_terms(corpus, &taxonomy.tags, 3) {
            push_tag(&mut resolution.tags, id, 5);
        }
    }

    for raw in github_topics {
        if resolution.tags.len() >= 5 {
            break;
        }
        let Some(candidate) = normalize_tag_candidate(raw) else {
            continue;
        };
        if resolution.tags.contains(&candidate) || existing_tag_ids.contains(&candidate) {
            continue;
        }
        if is_strong_tag(&candidate, &topic_ids)
            && push_tag(&mut resolution.tags, candidate.clone(), 5)
        {
            add_new_term(&candidate, &mut resolution);
        }
    }

    let mut invented = 0usize;
    for raw in model_tags {
        if resolution.tags.len() >= 5 || invented >= 3 {
            break;
        }
        let Some(candidate) = normalize_tag_candidate(&raw) else {
            continue;
        };
        if resolution.tags.contains(&candidate) || existing_tag_ids.contains(&candidate) {
            continue;
        }
        if is_strong_tag(&candidate, &topic_ids)
            && push_tag(&mut resolution.tags, candidate.clone(), 5)
        {
            add_new_term(&candidate, &mut resolution);
            invented += 1;
        }
    }
    resolution
}

pub fn register_new_taxonomy_tags(
    root: &std::path::Path,
    new_terms: &[TaxonomyTerm],
) -> DomainResult<usize> {
    if new_terms.is_empty() {
        return Ok(0);
    }
    let taxonomy_path = root.join("content/taxonomy.yml");
    let text = fs::read_to_string(&taxonomy_path)?;
    let value: serde_yaml::Value = serde_yaml::from_str(&text).map_err(DomainError::internal)?;
    let mut taxonomy = crate::content::schema::validate_taxonomy_value(&value)
        .map_err(|errors| DomainError::Internal(errors.join("；")))?;
    let mut existing = taxonomy
        .topics
        .iter()
        .chain(taxonomy.tags.iter())
        .map(|term| term.id.clone())
        .collect::<HashSet<_>>();
    let mut additions = Vec::new();
    for term in new_terms {
        if existing.insert(term.id.clone()) {
            additions.push(term.clone());
        }
    }
    if additions.is_empty() {
        return Ok(0);
    }
    let count = additions.len();
    taxonomy.tags.extend(additions);
    let yaml = serde_yaml::to_string(&taxonomy).map_err(DomainError::internal)?;
    let temporary = root
        .join("content")
        .join(format!(".taxonomy.yml.{}.tmp", uuid::Uuid::new_v4()));
    let result = fs::write(&temporary, yaml).and_then(|_| fs::rename(&temporary, &taxonomy_path));
    if let Err(error) = result {
        let _ = fs::remove_file(&temporary);
        return Err(error.into());
    }
    Ok(count)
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
pub(crate) fn yaml_document<T: Serialize>(value: &T, body: &str) -> Result<String, HarnessError> {
    let yaml = serde_yaml::to_string(value).map_err(|e| HarnessError::retryable(e.to_string()))?;
    Ok(format!("---\n{}\n---\n\n{}\n", yaml.trim(), body.trim()))
}

#[derive(Serialize)]
struct GeneratedSource {
    origin: &'static str,
    profile: String,
    repos: Vec<String>,
    references: Vec<String>,
    generated_at: String,
}
#[derive(Serialize)]
struct GeneratedFrontmatter {
    slug: String,
    title: String,
    summary: String,
    topics: Vec<String>,
    tags: Vec<String>,
    language: &'static str,
    status: &'static str,
    access: &'static str,
    published_at: String,
    recommended: bool,
    source: GeneratedSource,
}

pub struct NormalizedGeneratedMarkdown {
    pub markdown: String,
    pub new_terms: Vec<TaxonomyTerm>,
}

fn looks_like_generated_prompt(text: &str) -> bool {
    let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
    normalized.starts_with("请深入分析所关联的 GitHub 仓库")
        || normalized.contains("高密度可视化 + 可复现核心代码")
        || normalized.contains("写一篇面向开发者的")
}

fn strip_inline_markdown(line: &str) -> String {
    let link_re = Regex::new(r"!?\[([^\]]*)\]\([^)]*\)").expect("link regex");
    let code_re = Regex::new(r"`([^`]+)`").expect("code regex");
    let prefix_re = Regex::new(r"^\s*(?:[-*+]\s+|\d+\.\s+|>\s?)").expect("prefix regex");
    let step1 = link_re.replace_all(line, "$1");
    let step2 = code_re.replace_all(&step1, "$1");
    let step3 = prefix_re.replace(&step2, "");
    step3
        .replace(['*', '_', '~'], "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn extract_intro_summary(raw_summary: Option<String>, body: &str, title: &str) -> String {
    if let Some(summary) = raw_summary {
        let cleaned = summary.split_whitespace().collect::<Vec<_>>().join(" ");
        if !cleaned.is_empty() && !looks_like_generated_prompt(&cleaned) {
            return cleaned.chars().take(300).collect();
        }
    }
    let mut in_fence = false;
    let mut sentences = Vec::new();
    for raw_line in body.lines() {
        let line = raw_line.trim();
        if line.starts_with("```") || line.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence
            || line.is_empty()
            || line.starts_with('#')
            || line.starts_with('|')
            || (line.len() >= 3 && line.chars().all(|c| c == '-' || c == '*' || c == '_'))
        {
            continue;
        }
        let plain = strip_inline_markdown(line);
        let char_len = plain.chars().count();
        if char_len < 8 {
            continue;
        }
        if (plain.starts_with("先给结论，")
            || plain.starts_with("先给结论,")
            || plain.starts_with("先给结论。"))
            && char_len <= 24
        {
            continue;
        }
        sentences.push(plain);
        if sentences.join(" ").chars().count() >= 140 {
            break;
        }
    }
    let derived = sentences.join(" ");
    if !derived.is_empty() {
        return derived.chars().take(180).collect();
    }
    title.trim().chars().take(180).collect()
}

pub fn normalize_generated_markdown_detailed(
    output: &str,
    payload: &GenerateArticlePayload,
    profile_id: &str,
    taxonomy: &Taxonomy,
    citations: &[crate::harness::HarnessCitation],
    github_topics: &[String],
) -> Result<NormalizedGeneratedMarkdown, HarnessError> {
    let text = strip_fence(output);
    let (fm, body) = split_frontmatter(&text);
    let title = nonempty_or_none(yaml_get(&fm, "title")).unwrap_or_else(|| payload.title.clone());
    let model_topics =
        strings_from_yaml(yaml_get(&fm, "topics").unwrap_or(&serde_yaml::Value::Null));
    let model_tags = strings_from_yaml(yaml_get(&fm, "tags").unwrap_or(&serde_yaml::Value::Null));
    let summary = extract_intro_summary(nonempty_or_none(yaml_get(&fm, "summary")), &body, &title);
    let corpus = taxonomy_corpus(&title, &summary, &payload.repos, &body);
    let topics = resolve_taxonomy_terms(
        model_topics,
        &payload.suggested_topics,
        &taxonomy.topics,
        &corpus,
        2,
        2,
        true,
    );
    let tag_resolution = resolve_tags_with_tiers(
        model_tags,
        &payload.suggested_tags,
        github_topics,
        taxonomy,
        &corpus,
    );
    let now = crate::store::db::now_iso();
    let normalized = GeneratedFrontmatter {
        slug: nonempty_or_none(yaml_get(&fm, "slug")).unwrap_or_else(|| slugify(&title)),
        title,
        summary,
        topics,
        tags: tag_resolution.tags,
        language: if yaml_get(&fm, "language").and_then(|v| v.as_str()) == Some("en") {
            "en"
        } else {
            "zh"
        },
        status: "published",
        access: "free",
        published_at: nonempty_or_none(yaml_get(&fm, "published_at"))
            .unwrap_or_else(|| now.clone()),
        recommended: false,
        source: GeneratedSource {
            origin: "generated",
            profile: profile_id.to_string(),
            repos: payload.repos.clone(),
            references: valid_http_urls(citations.iter().filter_map(|c| c.url.clone())),
            generated_at: now,
        },
    };
    Ok(NormalizedGeneratedMarkdown {
        markdown: yaml_document(&normalized, &body)?,
        new_terms: tag_resolution.new_terms,
    })
}

pub fn normalize_generated_markdown(
    output: &str,
    payload: &GenerateArticlePayload,
    profile_id: &str,
    taxonomy: &Taxonomy,
    citations: &[crate::harness::HarnessCitation],
) -> Result<String, HarnessError> {
    Ok(normalize_generated_markdown_detailed(
        output,
        payload,
        profile_id,
        taxonomy,
        citations,
        &[],
    )?
    .markdown)
}

pub async fn execute(
    ctx: &JobContext,
    payload: &GenerateArticlePayload,
) -> Result<serde_json::Value, HarnessError> {
    ctx.state
        .update_topic(
            &payload.topic_id,
            Some(TopicStatus::Running),
            None,
            Some(Some(&ctx.job.id)),
        )
        .map_err(domain_err)?;
    let content = ctx.load_for_job()?;
    let article_slugs: HashSet<String> = content
        .articles
        .iter()
        .map(|a| a.slug.clone())
        .chain(content.redirects.keys().cloned())
        .collect();
    let taxonomy = content.taxonomy;
    let staging = prepare_staging(&ctx.root, &ctx.job.id)?;
    let fingerprint = stable_job_fingerprint(&ctx.profile, &ctx.job, &[]);
    let prompt = format!(
        "研究主题：{}\n\n研究要求：\n{}\n\n目标仓库：{}\n建议主题：{}\n建议标签：{}",
        payload.title,
        payload.prompt,
        if payload.repos.is_empty() {
            "无".into()
        } else {
            payload.repos.join(", ")
        },
        if payload.suggested_topics.is_empty() {
            "无".into()
        } else {
            payload.suggested_topics.join(", ")
        },
        if payload.suggested_tags.is_empty() {
            "无".into()
        } else {
            payload.suggested_tags.join(", ")
        },
    );
    let mut request = HarnessRequest {
        job_id: ctx.job.id.clone(),
        job_type: ctx.job.job_type.clone(),
        profile: ctx.profile.clone(),
        system_prompt: prompts::article_system_prompt_with_root(&taxonomy, Some(&ctx.root)),
        user_prompt: prompt,
        article_title: Some(payload.title.clone()),
        repos: payload.repos.clone(),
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
    let normalized = if let Some((markdown, new_terms)) = restored {
        ctx.log("info", "已恢复补图前的完整草稿");
        NormalizedGeneratedMarkdown { markdown, new_terms }
    } else {
        let github_topics = fetch_github_repo_topics(&payload.repos, &ctx.cancellation).await;
        if !github_topics.is_empty() {
            request.user_prompt.push_str(&format!(
                "\nGitHub 仓库 Topics：{}",
                github_topics.join(", ")
            ));
        }
        let result = ctx.adapter.run(&request).await?;
        if ctx.cancellation.is_cancelled() {
            return Err(HarnessError::cancelled());
        }
        normalize_generated_markdown_detailed(
            &result.output_text,
            payload,
            &ctx.profile.id,
            &taxonomy,
            &result.citations,
            &github_topics,
        )?
    };
    let checkpoint = encode_repair_checkpoint(&normalized.markdown, &normalized.new_terms)?;
    let markdown = super::paragraph_diagrams::illustrate(
        ctx.adapter.as_ref(), &request, normalized.markdown.clone(), None, &checkpoint,
    ).await?;
    if ctx.cancellation.is_cancelled() {
        return Err(HarnessError::cancelled());
    }
    let updated_checkpoint = super::paragraph_diagrams::update_repair_checkpoint_markdown(&checkpoint, &markdown);
    let mechanism_diagrams = Some(crate::content::markdown::MechanismDiagrams {
        require_section: !payload.repos.is_empty(),
    });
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
    let published = with_content_publish_lock(&root, || {
        register_new_taxonomy_tags(&root, &normalized.new_terms)?;
        let published =
            publish_staged_article(&staging_for_publish, &root, &PublishOptions::default())?;
        let content = load_content(&root);
        state.sync_search_index(&content.articles)?;
        Ok(published)
    })
    .map_err(|error| match error {
        DomainError::BadRequest(message) => HarnessError::permanent(message),
        other => domain_err(other),
    })?;
    ctx.state
        .update_topic(
            &payload.topic_id,
            Some(TopicStatus::Done),
            Some(Some(&published.slug)),
            Some(Some(&ctx.job.id)),
        )
        .map_err(domain_err)?;
    ctx.log(
        "info",
        &format!("文章已发布：/articles/{}/", published.slug),
    );
    Ok(json!({"slug": published.slug, "title": published.title}))
}
