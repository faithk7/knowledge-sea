use super::{domain_err, io_err, prepare_staging, taxonomy_summary, JobContext};
use crate::content::load::load_content;
use crate::content::publish::{publish_staged_article, with_content_publish_lock, PublishOptions};
use crate::domain::{Taxonomy, TaxonomyTerm, TopicStatus};
use crate::harness::{prompts, HarnessError, HarnessRequest};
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
    let trimmed = text.trim();
    let re = Regex::new(r"(?s)^```(?:markdown|md|yaml)?\s*\n(.*?)\n```$").expect("fence regex");
    re.captures(trimmed)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().trim().to_string())
        .unwrap_or_else(|| trimmed.to_string())
}

pub(crate) fn split_frontmatter(text: &str) -> (serde_yaml::Value, String) {
    let re =
        Regex::new(r"(?s)^---\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n(.*))?$").expect("frontmatter regex");
    let Some(caps) = re.captures(text) else {
        return (serde_yaml::Value::Null, text.to_string());
    };
    let yaml = caps.get(1).map(|m| m.as_str()).unwrap_or("");
    let body = caps
        .get(2)
        .map(|m| m.as_str().to_string())
        .unwrap_or_default();
    match serde_yaml::from_str(yaml) {
        Ok(value) => (value, body),
        Err(_) => (serde_yaml::Value::Null, text.to_string()),
    }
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

pub fn normalize_generated_markdown(
    output: &str,
    payload: &GenerateArticlePayload,
    profile_id: &str,
    taxonomy: &Taxonomy,
    citations: &[crate::harness::HarnessCitation],
) -> Result<String, HarnessError> {
    let text = strip_fence(output);
    let (fm, body) = split_frontmatter(&text);
    let title = nonempty_or_none(yaml_get(&fm, "title")).unwrap_or_else(|| payload.title.clone());
    let model_topics =
        strings_from_yaml(yaml_get(&fm, "topics").unwrap_or(&serde_yaml::Value::Null));
    let model_tags = strings_from_yaml(yaml_get(&fm, "tags").unwrap_or(&serde_yaml::Value::Null));
    let summary = nonempty_or_none(yaml_get(&fm, "summary"))
        .map(|s| s.chars().take(300).collect())
        .unwrap_or_else(|| {
            let compressed = payload
                .prompt
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            let fallback: String = compressed.chars().take(180).collect();
            if fallback.is_empty() {
                title.clone()
            } else {
                fallback
            }
        });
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
    let tags = resolve_taxonomy_terms(
        model_tags,
        &payload.suggested_tags,
        &taxonomy.tags,
        &corpus,
        3,
        5,
        false,
    );
    let now = crate::store::db::now_iso();
    let normalized = GeneratedFrontmatter {
        slug: nonempty_or_none(yaml_get(&fm, "slug")).unwrap_or_else(|| slugify(&title)),
        title,
        summary,
        topics,
        tags,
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
    yaml_document(&normalized, &body)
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
    let taxonomy = taxonomy_summary(&ctx.root);
    let staging = prepare_staging(&ctx.root, &ctx.job.id)?;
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
        }
    );
    let request = HarnessRequest {
        job_id: ctx.job.id.clone(),
        job_type: ctx.job.job_type.clone(),
        profile: ctx.profile.clone(),
        system_prompt: prompts::article_system_prompt_with_root(&taxonomy, Some(&ctx.root)),
        user_prompt: prompt,
        article_title: Some(payload.title.clone()),
        repos: payload.repos.clone(),
        working_dir: Some(staging.clone()),
        workspace_root: Some(ctx.root.clone()),
        cancellation: ctx.cancellation.clone(),
        on_log: ctx.on_log.clone(),
    };
    let result = ctx.adapter.run(&request).await?;
    if ctx.cancellation.is_cancelled() {
        return Err(HarnessError::cancelled());
    }
    let markdown = normalize_generated_markdown(
        &result.output_text,
        payload,
        &ctx.profile.id,
        &taxonomy,
        &result.citations,
    )?;
    fs::write(staging.join("index.md"), markdown).map_err(|e| io_err("写入暂存文章失败", e))?;
    let state = ctx.state.clone();
    let root = ctx.root.clone();
    let staging_for_publish = staging.clone();
    let published = with_content_publish_lock(|| {
        let published =
            publish_staged_article(&staging_for_publish, &root, &PublishOptions::default())?;
        let content = load_content(&root);
        state.sync_search_index(&content.articles)?;
        Ok(published)
    })
    .map_err(domain_err)?;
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
