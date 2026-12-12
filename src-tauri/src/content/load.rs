use crate::content::frontmatter::{has_frontmatter_like_block_at_start, leaked_header};
use crate::content::markdown::{html_to_text, render_markdown, Asset, RenderContext};
use crate::content::meta::by_newest;
use crate::content::schema::{
    parse_front_matter, validate_redirects_value, validate_taxonomy_value, ArticleAccess,
    ArticleStatus, FrontMatter,
};
use crate::domain::ArticleHeading;
use crate::domain::{Article, ArticleOrigin, Taxonomy};
use regex::Regex;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

pub type Redirects = BTreeMap<String, String>;

#[derive(Clone, Debug)]
pub struct Content {
    /// Public articles sorted by newest update, then slug.
    pub articles: Vec<Article>,
    pub taxonomy: Taxonomy,
    pub redirects: Redirects,
    /// Content-addressed assets referenced by public articles.
    pub assets: Vec<Asset>,
    pub unpublished_count: usize,
    pub errors: Vec<String>,
}

struct ParsedArticle {
    fm: FrontMatter,
    dir: PathBuf,
    file: PathBuf,
    body: String,
    line_offset: usize,
}

fn read_yaml(path: &Path, errors: &mut Vec<String>, optional: bool) -> Option<serde_yaml::Value> {
    if !path.exists() {
        if !optional {
            errors.push(format!("{}：文件不存在", path.display()));
        }
        return None;
    }
    match fs::read_to_string(path) {
        Ok(text) => match serde_yaml::from_str(&text) {
            Ok(value) => Some(value),
            Err(error) => {
                errors.push(format!("{}：YAML 解析失败：{}", path.display(), error));
                None
            }
        },
        Err(error) => {
            errors.push(format!("{}：YAML 解析失败：{}", path.display(), error));
            None
        }
    }
}

fn parse_with<T, F>(
    parse: F,
    data: Option<serde_yaml::Value>,
    where_: &str,
    errors: &mut Vec<String>,
) -> Option<T>
where
    F: FnOnce(serde_yaml::Value) -> Result<T, Vec<String>>,
{
    let data = data?;
    match parse(data) {
        Ok(value) => Some(value),
        Err(issues) => {
            for issue in issues {
                errors.push(format!("{where_}：{issue}"));
            }
            None
        }
    }
}

pub(crate) struct ArticleRepair {
    pub slug: String,
    pub file: PathBuf,
    pub original: String,
    pub replacement: String,
}

fn recover_article<'a>(
    fm: &FrontMatter,
    yaml: &str,
    body: &'a str,
) -> Option<(FrontMatter, String, &'a str)> {
    if fm.status != ArticleStatus::Published
        || fm.source.as_ref()?.origin != Some(ArticleOrigin::Generated)
    {
        return None;
    }
    let (leak, clean) = leaked_header(body)?;
    let slug = leak["slug"].as_str()?;
    if fm.summary.starts_with(&format!("slug: {slug} title:")) {
        let mut header: serde_yaml::Value = serde_yaml::from_str(yaml).ok()?;
        header["title"] = leak["title"].clone();
        header["summary"] = leak["summary"].clone();
        let yaml = serde_yaml::to_string(&header).ok()?;
        let fixed = parse_front_matter(header).ok()?;
        return Some((fixed, format!("---\n{yaml}---\n\n{clean}"), clean));
    }
    (slug == fm.slug).then(|| (fm.clone(), format!("---\n{yaml}\n---\n\n{clean}"), clean))
}

fn read_articles(
    articles_dir: &Path,
    errors: &mut Vec<String>,
    repairs: &mut Vec<ArticleRepair>,
) -> Vec<ParsedArticle> {
    if !articles_dir.exists() {
        errors.push(format!("{}：目录不存在", articles_dir.display()));
        return Vec::new();
    }
    let front_matter =
        Regex::new(r"(?s)^---\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n(.*))?$").expect("regex");
    let mut parsed = Vec::new();
    let Ok(entries) = fs::read_dir(articles_dir) else {
        errors.push(format!("{}：目录不存在", articles_dir.display()));
        return Vec::new();
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let dir = entry.path();
        let file_type = entry.file_type().ok();
        if !file_type.is_some_and(|t| t.is_dir()) {
            errors.push(format!(
                "{}：文章必须放在 content/articles/<目录>/index.md，不支持单文件或符号链接",
                dir.display()
            ));
            continue;
        }
        let file = dir.join("index.md");
        let meta = fs::symlink_metadata(&file).ok();
        if !meta.is_some_and(|m| m.file_type().is_file()) {
            errors.push(format!(
                "{}：缺少 index.md（不能是符号链接）",
                dir.display()
            ));
            continue;
        }
        let Ok(raw_text) = fs::read_to_string(&file) else {
            errors.push(format!(
                "{}：缺少 index.md（不能是符号链接）",
                dir.display()
            ));
            continue;
        };
        let text = raw_text.strip_prefix('\u{feff}').unwrap_or(&raw_text);
        let Some(caps) = front_matter.captures(text) else {
            errors.push(format!("{}：缺少以 --- 包围的头部元数据", file.display()));
            continue;
        };
        let yaml_text = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let raw: serde_yaml::Value = match serde_yaml::from_str(yaml_text) {
            Ok(value) => value,
            Err(error) => {
                errors.push(format!(
                    "{}：头部元数据 YAML 解析失败：{}",
                    file.display(),
                    error
                ));
                continue;
            }
        };
        match parse_front_matter(raw) {
            Ok(mut fm) => {
                let mut body = caps.get(2).map(|m| m.as_str()).unwrap_or_default();
                let mut line_offset = yaml_text.split('\n').count() + 2;
                if has_frontmatter_like_block_at_start(body) {
                    if let Some((fixed, replacement, clean)) =
                        recover_article(&fm, yaml_text, body).filter(|_| fm.slug == name)
                    {
                        repairs.push(ArticleRepair {
                            slug: fm.slug.clone(),
                            file: file.clone(),
                            original: raw_text.clone(),
                            replacement,
                        });
                        line_offset += body[..body.len() - clean.len()].lines().count();
                        body = clean;
                        fm = fixed;
                    } else {
                        errors.push(format!(
                            "{}：正文开头疑似残留 YAML frontmatter",
                            file.display()
                        ));
                    }
                }
                parsed.push(ParsedArticle {
                    fm,
                    dir,
                    file,
                    body: body.to_string(),
                    line_offset,
                });
            }
            Err(issues) => {
                for issue in issues {
                    errors.push(format!("{}：{}", file.display(), issue));
                }
            }
        }
    }
    parsed
}

/// Load and validate the complete content library.
pub fn load_content(root: impl AsRef<Path>) -> Content {
    load_with_repairs(root.as_ref(), &mut Vec::new())
}

pub(crate) fn load_with_repairs(root: &Path, repairs: &mut Vec<ArticleRepair>) -> Content {
    let mut errors = Vec::new();
    let content_dir = root.join("content");
    let taxonomy = parse_with(
        |value| validate_taxonomy_value(&value),
        read_yaml(&content_dir.join("taxonomy.yml"), &mut errors, false),
        "content/taxonomy.yml",
        &mut errors,
    )
    .unwrap_or_default();
    let redirects = parse_with(
        |value| validate_redirects_value(&value),
        read_yaml(&content_dir.join("redirects.yml"), &mut errors, true)
            .or(Some(serde_yaml::Value::Mapping(Default::default()))),
        "content/redirects.yml",
        &mut errors,
    )
    .unwrap_or_default();

    let topic_ids: HashSet<_> = taxonomy.topics.iter().map(|t| t.id.clone()).collect();
    let tag_ids: HashSet<_> = taxonomy.tags.iter().map(|t| t.id.clone()).collect();
    let mut seen_terms = HashSet::new();
    for term in taxonomy.topics.iter().chain(taxonomy.tags.iter()) {
        if !seen_terms.insert(term.id.clone()) {
            errors.push(format!(
                "content/taxonomy.yml：id「{}」重复（主题与标签的 id 不能相同）",
                term.id
            ));
        }
    }

    let parsed = read_articles(&content_dir.join("articles"), &mut errors, repairs);
    let mut by_slug: HashMap<String, &ParsedArticle> = HashMap::new();
    for p in &parsed {
        if let Some(dup) = by_slug.get(&p.fm.slug) {
            errors.push(format!(
                "{}：slug「{}」与 {} 重复",
                p.file.display(),
                p.fm.slug,
                dup.file.display()
            ));
        } else {
            by_slug.insert(p.fm.slug.clone(), p);
        }
    }

    let mut publishing = Vec::new();
    for p in &parsed {
        for topic in &p.fm.topics {
            if !topic_ids.contains(topic) {
                errors.push(format!(
                    "{}：主题「{}」不在 taxonomy.yml 中",
                    p.file.display(),
                    topic
                ));
            }
        }
        for tag in &p.fm.tags {
            if !tag_ids.contains(tag) {
                errors.push(format!(
                    "{}：标签「{}」不在 taxonomy.yml 中",
                    p.file.display(),
                    tag
                ));
            }
        }
        for related in &p.fm.related {
            if related == &p.fm.slug {
                errors.push(format!("{}：related 不能包含自身", p.file.display()));
            } else if !by_slug.contains_key(related) {
                errors.push(format!(
                    "{}：related 中的文章「{}」不存在",
                    p.file.display(),
                    related
                ));
            }
        }
        if p.fm.status != ArticleStatus::Published {
            continue;
        }
        if p.fm.access != ArticleAccess::Free {
            errors.push(format!(
                "{}：access: {:?} 的文章不能发布（首版只发布 access: free，请改为 free 或设为 draft）",
                p.file.display(),
                match p.fm.access { ArticleAccess::Free => "free", ArticleAccess::Paid => "paid" }
            ));
        } else if p.fm.published_at.is_none() {
            errors.push(format!(
                "{}：已发布文章必须有 published_at",
                p.file.display()
            ));
        } else {
            publishing.push(p);
        }
    }

    let public_slugs: HashSet<_> = publishing.iter().map(|p| p.fm.slug.clone()).collect();
    for (from, to) in &redirects {
        if public_slugs.contains(from) {
            errors.push(format!(
                "content/redirects.yml：{from} 仍是公开文章，不能作为重定向来源"
            ));
        }
        if !public_slugs.contains(to) {
            errors.push(format!(
                "content/redirects.yml：{from} → {to}，目标不是公开文章"
            ));
        }
    }

    let mut assets: HashMap<String, Asset> = HashMap::new();
    let mut articles = Vec::new();
    let article_slugs: HashSet<_> = public_slugs
        .iter()
        .cloned()
        .chain(redirects.keys().cloned())
        .collect();
    for p in publishing {
        let mut ctx = RenderContext {
            article_dir: p.dir.clone(),
            line_offset: p.line_offset,
            article_slugs: article_slugs.clone(),
            errors: Vec::new(),
            assets: Vec::new(),
            headings: Some(Vec::<ArticleHeading>::new()),
            mechanism_diagrams: None,
        };
        let html = render_markdown(&p.body, &mut ctx);
        for error in ctx.errors {
            errors.push(format!("{}：{}", p.file.display(), error));
        }
        for asset in ctx.assets {
            assets.insert(asset.name.clone(), asset);
        }
        articles.push(Article {
            slug: p.fm.slug.clone(),
            title: p.fm.title.clone(),
            summary: p.fm.summary.clone(),
            topics: p.fm.topics.clone(),
            tags: p.fm.tags.clone(),
            language: p.fm.language,
            published_at: p.fm.published_at.clone().unwrap_or_default(),
            recommended: p.fm.recommended,
            related: p.fm.related.clone(),
            updated_at: p.fm.updated_at.clone(),
            source: p.fm.source.clone(),
            plain_text: html_to_text(&html),
            html,
            markdown: p.body.clone(),
            headings: ctx.headings.unwrap_or_default(),
        });
    }
    articles.sort_by(|a, b| {
        let am = crate::domain::ArticleMeta {
            slug: a.slug.clone(),
            title: a.title.clone(),
            summary: a.summary.clone(),
            topics: a.topics.clone(),
            tags: a.tags.clone(),
            language: a.language,
            published_at: a.published_at.clone(),
            recommended: a.recommended,
            related: a.related.clone(),
            updated_at: a.updated_at.clone(),
            source: a.source.clone(),
            starred: None,
            plain_text: None,
        };
        let bm = crate::domain::ArticleMeta {
            slug: b.slug.clone(),
            title: b.title.clone(),
            summary: b.summary.clone(),
            topics: b.topics.clone(),
            tags: b.tags.clone(),
            language: b.language,
            published_at: b.published_at.clone(),
            recommended: b.recommended,
            related: b.related.clone(),
            updated_at: b.updated_at.clone(),
            source: b.source.clone(),
            starred: None,
            plain_text: None,
        };
        by_newest(&am, &bm)
    });
    Content {
        articles,
        taxonomy,
        redirects,
        assets: assets.into_values().collect(),
        unpublished_count: parsed.len() - public_slugs.len(),
        errors,
    }
}
