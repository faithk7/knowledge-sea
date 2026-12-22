use super::CliContext;
use crate::cli::args::{ArticlePart, ArticlesArgs, ArticlesCommand, SearchArgs};
use crate::cli::client::{encode_path_segment, resolve_backend, Backend};
use crate::cli::output::{emit_raw_string, emit_result, CliError, OutputFormat};
use crate::content::blocks::extract_blocks;
use crate::domain::{Article, ArticleMeta};
use crate::services::articles as articles_svc;
use crate::store::search::SearchQuery;
use serde_json::{json, Value};

pub async fn run_articles(ctx: &CliContext<'_>, args: &ArticlesArgs) -> Result<(), CliError> {
    let backend = resolve_backend(ctx.workspace, ctx.mode).await?;
    match &args.command {
        ArticlesCommand::List {
            topics,
            tags,
            starred,
            notes,
            page,
            page_size,
        } => {
            if !topics.is_empty() || !tags.is_empty() || *starred || *notes || page.is_some() || page_size.is_some() {
                let query = SearchQuery {
                    q: None,
                    topics: topics.clone(),
                    tags: tags.clone(),
                    starred: *starred,
                    include_notes: *notes,
                    page: *page,
                    page_size: *page_size,
                };
                let value = execute_search(&backend, &query).await?;
                let articles = value["items"].clone();
                let out = json!({
                    "ok": true,
                    "articles": articles,
                    "total": value["total"],
                    "page": value["page"],
                    "pageCount": value["pageCount"],
                });
                return emit_result(out, ctx.format, format_article_list, format_article_list_md);
            }
            let (articles, redirects): (Vec<ArticleMeta>, Value) = match &backend {
                Backend::Http { client, .. } => {
                    let data = client.get_json("/api/articles").await?;
                    let articles: Vec<ArticleMeta> = data
                        .get("articles")
                        .cloned()
                        .map(serde_json::from_value)
                        .transpose()?
                        .unwrap_or_default();
                    let redirects = data.get("redirects").cloned().unwrap_or_else(|| json!({}));
                    (articles, redirects)
                }
                Backend::Direct { state, .. } => {
                    let (articles, redirects) = articles_svc::list_articles(state)?;
                    (articles, serde_json::to_value(redirects)?)
                }
            };
            let out = json!({
                "ok": true,
                "articles": articles,
                "total": articles.len(),
                "redirects": redirects,
            });
            emit_result(out, ctx.format, format_article_list, format_article_list_md)
        }
        ArticlesCommand::Get { slug, part } => {
            let data = match &backend {
                Backend::Http { client, .. } => {
                    client
                        .get_json(&format!("/api/articles/{}", encode_path_segment(slug)))
                        .await?
                }
                Backend::Direct { state, .. } => match articles_svc::get_article(state, slug)? {
                    articles_svc::GetArticleResult::Redirect { from, to } => {
                        json!({ "redirect": { "from": from, "to": to } })
                    }
                    articles_svc::GetArticleResult::Found {
                        article,
                        related,
                        starred,
                    } => json!({ "article": article, "related": related, "starred": starred }),
                },
            };
            if data.get("redirect").is_some() {
                let mut out = data;
                if let Some(obj) = out.as_object_mut() {
                    obj.insert("ok".into(), Value::Bool(true));
                }
                return emit_result(
                    out,
                    ctx.format,
                    |v| {
                        format!(
                            "Redirect: {} -> {}",
                            v["redirect"]["from"].as_str().unwrap_or(""),
                            v["redirect"]["to"].as_str().unwrap_or("")
                        )
                    },
                    |v| {
                        format!(
                            "Redirect: `{}` -> `{}`",
                            v["redirect"]["from"].as_str().unwrap_or(""),
                            v["redirect"]["to"].as_str().unwrap_or("")
                        )
                    },
                );
            }
            let article: Article = serde_json::from_value(
                data.get("article")
                    .cloned()
                    .ok_or_else(|| CliError::runtime("响应缺少 article 字段"))?,
            )?;
            let related = data.get("related").cloned().unwrap_or_else(|| json!([]));
            let starred = data.get("starred").and_then(Value::as_bool).unwrap_or(false);

            match part {
                ArticlePart::Full => {
                    if ctx.format == OutputFormat::Md {
                        emit_raw_string(&article.markdown);
                        return Ok(());
                    }
                    emit_result(
                        json!({ "ok": true, "article": article, "related": related, "starred": starred }),
                        ctx.format,
                        |_| format!("{} ({})\n\n{}", article.title, article.slug, article.summary),
                        |_| article.markdown.clone(),
                    )
                }
                ArticlePart::Meta => {
                    let mut meta = articles_svc::article_meta(&article);
                    meta.starred = Some(starred);
                    emit_result(
                        json!({ "ok": true, "meta": meta }),
                        ctx.format,
                        |_| {
                            format!(
                                "{} ({})\nPublished: {}\nTopics: {}\nTags: {}\nStarred: {}",
                                meta.title,
                                meta.slug,
                                meta.published_at,
                                meta.topics.join(", "),
                                meta.tags.join(", "),
                                starred
                            )
                        },
                        |_| format!("# {}\n\n- slug: `{}`\n- published: {}\n- starred: {}", meta.title, meta.slug, meta.published_at, starred),
                    )
                }
                ArticlePart::Markdown => {
                    if matches!(ctx.format, OutputFormat::Md | OutputFormat::Text) {
                        emit_raw_string(&article.markdown);
                        return Ok(());
                    }
                    emit_result(
                        json!({ "ok": true, "slug": article.slug, "markdown": article.markdown }),
                        ctx.format,
                        |_| article.markdown.clone(),
                        |_| article.markdown.clone(),
                    )
                }
                ArticlePart::Plain => {
                    if matches!(ctx.format, OutputFormat::Md | OutputFormat::Text) {
                        emit_raw_string(&article.plain_text);
                        return Ok(());
                    }
                    emit_result(
                        json!({ "ok": true, "slug": article.slug, "plainText": article.plain_text }),
                        ctx.format,
                        |_| article.plain_text.clone(),
                        |_| article.plain_text.clone(),
                    )
                }
                ArticlePart::Html => {
                    if matches!(ctx.format, OutputFormat::Md | OutputFormat::Text) {
                        emit_raw_string(&article.html);
                        return Ok(());
                    }
                    emit_result(
                        json!({ "ok": true, "slug": article.slug, "html": article.html }),
                        ctx.format,
                        |_| article.html.clone(),
                        |_| article.html.clone(),
                    )
                }
                ArticlePart::Headings => emit_result(
                    json!({ "ok": true, "slug": article.slug, "headings": article.headings }),
                    ctx.format,
                    |_| {
                        article
                            .headings
                            .iter()
                            .map(|h| format!("{}{} (#{})", "  ".repeat(h.depth.saturating_sub(1) as usize), h.text, h.id))
                            .collect::<Vec<_>>()
                            .join("\n")
                    },
                    |_| {
                        article
                            .headings
                            .iter()
                            .map(|h| format!("{}{} `{}`", "  ".repeat(h.depth.saturating_sub(1) as usize), h.text, h.id))
                            .collect::<Vec<_>>()
                            .join("\n")
                    },
                ),
                ArticlePart::Blocks => {
                    let blocks = extract_blocks(&article.markdown);
                    emit_result(
                        json!({ "ok": true, "slug": article.slug, "blocks": blocks, "total": blocks.len() }),
                        ctx.format,
                        |_| {
                            blocks
                                .iter()
                                .map(|b| format!("{}  [{}]  {}", b.id, serde_json::to_string(&b.kind).unwrap_or_default().trim_matches('"'), b.text.chars().take(80).collect::<String>()))
                                .collect::<Vec<_>>()
                                .join("\n")
                        },
                        |_| {
                            blocks
                                .iter()
                                .map(|b| format!("- `{}`: {}", b.id, b.text.chars().take(80).collect::<String>()))
                                .collect::<Vec<_>>()
                                .join("\n")
                        },
                    )
                }
                ArticlePart::Related => emit_result(
                    json!({ "ok": true, "slug": article.slug, "related": related }),
                    ctx.format,
                    |v| {
                        v["related"]
                            .as_array()
                            .cloned()
                            .unwrap_or_default()
                            .iter()
                            .map(|a| format!("{}  {}", a["slug"].as_str().unwrap_or(""), a["title"].as_str().unwrap_or("")))
                            .collect::<Vec<_>>()
                            .join("\n")
                    },
                    |v| {
                        v["related"]
                            .as_array()
                            .cloned()
                            .unwrap_or_default()
                            .iter()
                            .map(|a| format!("- `{}` — {}", a["slug"].as_str().unwrap_or(""), a["title"].as_str().unwrap_or("")))
                            .collect::<Vec<_>>()
                            .join("\n")
                    },
                ),
            }
        }
        ArticlesCommand::Star { slug, off } => {
            let starred = !off;
            match &backend {
                Backend::Http { client, .. } => {
                    client
                        .post_json(
                            &format!("/api/articles/{}/star", encode_path_segment(slug)),
                            &json!({ "starred": starred }),
                        )
                        .await?;
                }
                Backend::Direct { state, .. } => {
                    articles_svc::star_article(state, slug, starred)?;
                }
            }
            emit_result(
                json!({ "ok": true, "slug": slug, "starred": starred }),
                ctx.format,
                |_| format!("{slug}: starred={starred}"),
                |_| format!("`{slug}`: starred={starred}"),
            )
        }
        ArticlesCommand::Delete { slug, yes } => {
            if !yes {
                return Err(CliError::confirmation_required(
                    "删除文章需要显式传入 --yes",
                ));
            }
            let result = match &backend {
                Backend::Http { client, .. } => {
                    client
                        .delete_json(&format!("/api/articles/{}", encode_path_segment(slug)))
                        .await?
                }
                Backend::Direct { state, .. } => {
                    serde_json::to_value(articles_svc::delete_article(state, slug)?)?
                }
            };
            let mut out = result;
            if let Some(obj) = out.as_object_mut() {
                obj.entry("ok".to_string()).or_insert(Value::Bool(true));
            }
            emit_result(
                out,
                ctx.format,
                |v| {
                    format!(
                        "Deleted article {} -> {}",
                        slug,
                        v["trashPath"].as_str().unwrap_or("")
                    )
                },
                |v| {
                    format!(
                        "Deleted `{}` -> `{}`",
                        slug,
                        v["trashPath"].as_str().unwrap_or("")
                    )
                },
            )
        }
    }
}

pub async fn run_search(ctx: &CliContext<'_>, args: &SearchArgs) -> Result<(), CliError> {
    let backend = resolve_backend(ctx.workspace, ctx.mode).await?;
    let query = SearchQuery {
        q: args.query.clone(),
        topics: args.topics.clone(),
        tags: args.tags.clone(),
        starred: args.starred,
        include_notes: args.notes,
        page: args.page,
        page_size: args.page_size,
    };
    let mut value = execute_search(&backend, &query).await?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert("ok".into(), Value::Bool(true));
    }
    emit_result(
        value,
        ctx.format,
        |v| {
            let items = v["items"].as_array().cloned().unwrap_or_default();
            if items.is_empty() {
                return "No matching articles.".into();
            }
            items
                .iter()
                .map(|a| {
                    format!(
                        "{}  {}",
                        a["slug"].as_str().unwrap_or(""),
                        a["title"].as_str().unwrap_or("")
                    )
                })
                .collect::<Vec<_>>()
                .join("\n")
        },
        |v| {
            let items = v["items"].as_array().cloned().unwrap_or_default();
            items
                .iter()
                .map(|a| {
                    format!(
                        "- `{}` — {}",
                        a["slug"].as_str().unwrap_or(""),
                        a["title"].as_str().unwrap_or("")
                    )
                })
                .collect::<Vec<_>>()
                .join("\n")
        },
    )
}

async fn execute_search(backend: &Backend, query: &SearchQuery) -> Result<Value, CliError> {
    match backend {
        Backend::Http { client, .. } => {
            let mut params = url::form_urlencoded::Serializer::new(String::new());
            if let Some(q) = query.q.as_deref().filter(|s| !s.is_empty()) {
                params.append_pair("q", q);
            }
            for topic in &query.topics {
                params.append_pair("topic", topic);
            }
            for tag in &query.tags {
                params.append_pair("tag", tag);
            }
            if query.starred {
                params.append_pair("starred", "1");
            }
            if query.include_notes {
                params.append_pair("notes", "1");
            }
            if let Some(page) = query.page {
                params.append_pair("page", &page.to_string());
            }
            if let Some(page_size) = query.page_size {
                params.append_pair("pageSize", &page_size.to_string());
            }
            let qs = params.finish();
            let path = if qs.is_empty() {
                "/api/search".to_string()
            } else {
                format!("/api/search?{qs}")
            };
            client.get_json(&path).await
        }
        Backend::Direct { state, .. } => {
            let results = articles_svc::search(state, query)?;
            Ok(json!({
                "items": results.items,
                "total": results.total,
                "page": results.page,
                "pageCount": results.page_count,
            }))
        }
    }
}

pub async fn run_taxonomy(ctx: &CliContext<'_>) -> Result<(), CliError> {
    let backend = resolve_backend(ctx.workspace, ctx.mode).await?;
    let taxonomy = match &backend {
        Backend::Http { client, .. } => client.get_json("/api/taxonomy").await?,
        Backend::Direct { state, .. } => serde_json::to_value(articles_svc::taxonomy(state)?)?,
    };
    let mut out = taxonomy;
    if let Some(obj) = out.as_object_mut() {
        obj.insert("ok".into(), Value::Bool(true));
    }
    emit_result(
        out,
        ctx.format,
        |v| {
            let topics = v["topics"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .map(|t| format!("  {} ({})", t["id"].as_str().unwrap_or(""), t["label"].as_str().unwrap_or("")))
                .collect::<Vec<_>>()
                .join("\n");
            let tags = v["tags"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .map(|t| format!("  {} ({})", t["id"].as_str().unwrap_or(""), t["label"].as_str().unwrap_or("")))
                .collect::<Vec<_>>()
                .join("\n");
            format!("Topics:\n{topics}\n\nTags:\n{tags}")
        },
        |v| {
            let topics = v["topics"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .map(|t| format!("- `{}` — {}", t["id"].as_str().unwrap_or(""), t["label"].as_str().unwrap_or("")))
                .collect::<Vec<_>>()
                .join("\n");
            let tags = v["tags"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .map(|t| format!("- `{}` — {}", t["id"].as_str().unwrap_or(""), t["label"].as_str().unwrap_or("")))
                .collect::<Vec<_>>()
                .join("\n");
            format!("## Topics\n{topics}\n\n## Tags\n{tags}")
        },
    )
}

fn format_article_list(v: &Value) -> String {
    let items = v["articles"].as_array().cloned().unwrap_or_default();
    if items.is_empty() {
        return "No articles found.".into();
    }
    items
        .iter()
        .map(|a| {
            let star = if a["starred"].as_bool() == Some(true) { "*" } else { " " };
            format!(
                "{star} {}  {}",
                a["slug"].as_str().unwrap_or(""),
                a["title"].as_str().unwrap_or("")
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn format_article_list_md(v: &Value) -> String {
    let items = v["articles"].as_array().cloned().unwrap_or_default();
    items
        .iter()
        .map(|a| {
            format!(
                "- `{}` — {}",
                a["slug"].as_str().unwrap_or(""),
                a["title"].as_str().unwrap_or("")
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}
